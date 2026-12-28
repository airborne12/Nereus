"""Nereus Agent Trajectory & OpenTelemetry GenAI SDK for Python.

Zero external runtime dependencies: emits standard OTLP/HTTP JSON spans with full
context-window capture, compaction markers, 1-line OpenAI & Anthropic wrappers,
and automatic trace_id propagation when opentelemetry-api is active.
"""
from __future__ import annotations

import atexit
import contextlib
import contextvars
import functools
import inspect
import json
import os
import queue
import secrets
import threading
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, Iterator, List, Optional, TypeVar

__version__ = "0.2.0"
F = TypeVar("F", bound=Callable[..., Any])

_ctx_var: contextvars.ContextVar[Optional[Dict[str, Any]]] = contextvars.ContextVar(
    "nereus_context", default=None
)


def _hex_id(nbytes: int) -> str:
    return secrets.token_hex(nbytes)


def _now_ns() -> int:
    return time.time_ns()


def _host_otel_context() -> Optional[Dict[str, str]]:
    try:
        from opentelemetry import trace as otel_trace  # type: ignore

        span = otel_trace.get_current_span()
        sc = span.get_span_context() if span else None
        if sc and getattr(sc, "is_valid", False):
            return {
                "trace_id": f"{sc.trace_id:032x}",
                "span_id": f"{sc.span_id:016x}",
            }
    except Exception:
        pass
    return None


def _to_plain(obj: Any) -> Any:
    if obj is None or isinstance(obj, (str, int, float, bool)):
        return obj
    if isinstance(obj, dict):
        return {str(k): _to_plain(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_to_plain(x) for x in obj]
    if hasattr(obj, "model_dump"):
        try:
            return _to_plain(obj.model_dump())
        except Exception:
            pass
    if hasattr(obj, "to_dict"):
        try:
            return _to_plain(obj.to_dict())
        except Exception:
            pass
    if hasattr(obj, "__dict__"):
        return {str(k): _to_plain(v) for k, v in vars(obj).items() if not str(k).startswith("_")}
    return str(obj)


def _otlp_val(v: Any) -> Dict[str, Any]:
    if isinstance(v, bool):
        return {"boolValue": v}
    if isinstance(v, int):
        return {"intValue": str(v)}
    if isinstance(v, float):
        return {"doubleValue": v}
    if isinstance(v, list):
        if any(isinstance(x, (dict, list)) for x in v):
            return {"stringValue": json.dumps(v, ensure_ascii=False)}
        return {"arrayValue": {"values": [_otlp_val(x if x is not None else "") for x in v]}}
    if isinstance(v, dict):
        return {"stringValue": json.dumps(v, ensure_ascii=False)}
    return {"stringValue": str(v)}


def _otlp_attrs(attrs: Dict[str, Any]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for k, v in attrs.items():
        if v is None:
            continue
        out.append({"key": k, "value": _otlp_val(_to_plain(v))})
    return out


class NereusClient:
    def __init__(
        self,
        *,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        service_name: Optional[str] = None,
        environment: Optional[str] = None,
        setup_id: Optional[str] = None,
        max_batch_size: int = 64,
        flush_interval: float = 0.5,
    ) -> None:
        self.api_key = api_key or os.environ.get("NEREUS_API_KEY") or os.environ.get("NEREUS_INGEST_KEY") or ""
        raw_url = base_url or os.environ.get("NEREUS_URL") or "http://127.0.0.1:18890"
        self.base_url = raw_url.rstrip("/")
        self.service_name = (
            service_name
            or os.environ.get("OTEL_SERVICE_NAME")
            or os.environ.get("NEREUS_SERVICE_NAME")
            or "agent-app"
        )
        self.environment = environment or os.environ.get("NEREUS_ENVIRONMENT") or "development"
        self.setup_id = setup_id or os.environ.get("NEREUS_SETUP_ID") or None
        self.max_batch_size = max_batch_size
        self.flush_interval = flush_interval
        self._q: "queue.Queue[Optional[Dict[str, Any]]]" = queue.Queue()
        self._lock = threading.Lock()
        self._worker_started = False
        atexit.register(self.flush)

    def configure(
        self,
        *,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        service_name: Optional[str] = None,
        environment: Optional[str] = None,
        setup_id: Optional[str] = None,
    ) -> "NereusClient":
        if api_key is not None:
            self.api_key = api_key
        if base_url is not None:
            self.base_url = base_url.rstrip("/")
        if service_name is not None:
            self.service_name = service_name
        if environment is not None:
            self.environment = environment
        if setup_id is not None:
            self.setup_id = setup_id
        return self

    def _ensure_worker(self) -> None:
        if self._worker_started:
            return
        with self._lock:
            if self._worker_started:
                return
            t = threading.Thread(target=self._loop, name="nereus-otlp-exporter", daemon=True)
            t.start()
            self._worker_started = True

    def _loop(self) -> None:
        batch: List[Dict[str, Any]] = []
        while True:
            try:
                item = self._q.get(timeout=self.flush_interval)
                if item is None:
                    if batch:
                        self._send_batch(batch)
                        batch = []
                    self._q.task_done()
                    continue
                batch.append(item)
                self._q.task_done()
                if len(batch) >= self.max_batch_size:
                    self._send_batch(batch)
                    batch = []
            except queue.Empty:
                if batch:
                    self._send_batch(batch)
                    batch = []

    def _enqueue(self, span: Dict[str, Any]) -> None:
        self._ensure_worker()
        self._q.put(span)

    def flush(self, timeout: float = 5.0) -> None:
        if not self._worker_started:
            return
        self._q.put(None)
        deadline = time.monotonic() + timeout
        while self._q.unfinished_tasks > 0 and time.monotonic() < deadline:
            time.sleep(0.02)

    def _send_batch(self, spans: List[Dict[str, Any]]) -> None:
        if not spans:
            return
        payload = {
            "resourceSpans": [
                {
                    "resource": {
                        "attributes": _otlp_attrs(
                            {
                                "service.name": self.service_name,
                                "deployment.environment": self.environment,
                                "nereus.runtime": "nereus-sdk-python",
                                "nereus.setup_id": self.setup_id,
                            }
                        )
                    },
                    "scopeSpans": [
                        {
                            "scope": {"name": "nereus-sdk-python", "version": __version__},
                            "spans": spans,
                        }
                    ],
                }
            ]
        }
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "X-Nereus-SDK": f"python/{__version__}",
        }
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        if self.environment:
            headers["X-Nereus-Environment"] = self.environment
        if self.setup_id:
            headers["X-Nereus-Setup-Id"] = self.setup_id

        url = f"{self.base_url}/api/otlp/v1/traces"
        for _ in range(2):
            req = urllib.request.Request(url, data=data, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=15) as resp:
                    resp.read()
                    if 200 <= resp.status < 300:
                        return
            except urllib.error.HTTPError as e:
                if 400 <= e.code < 500 and e.code != 429:
                    return
            except Exception:
                pass

    @contextlib.contextmanager
    def session(
        self,
        session_id: Optional[str] = None,
        *,
        user_id: Optional[str] = None,
        title: Optional[str] = None,
        trace_id: Optional[str] = None,
        tool_call_id: Optional[str] = None,
    ) -> Iterator[Dict[str, Any]]:
        parent = _ctx_var.get()
        host = _host_otel_context()
        ctx = {
            "session_id": session_id or (parent or {}).get("session_id") or f"sess-{_hex_id(8)}",
            "trace_id": trace_id or (host or {}).get("trace_id") or (parent or {}).get("trace_id") or _hex_id(16),
            "parent_span_id": (host or {}).get("span_id") or (parent or {}).get("parent_span_id") or "",
            "user_id": user_id or (parent or {}).get("user_id"),
            "title": title or (parent or {}).get("title"),
            "tool_call_id": tool_call_id or (parent or {}).get("tool_call_id"),
        }
        token = _ctx_var.set(ctx)
        try:
            yield ctx
        finally:
            _ctx_var.reset(token)

    def observe(
        self,
        fn: Optional[F] = None,
        *,
        name: Optional[str] = None,
        kind: str = "agent",
        session_id: Optional[str] = None,
        user_id: Optional[str] = None,
        title: Optional[str] = None,
        tool_call_id: Optional[str] = None,
        spawn_tool_call_id: Optional[str] = None,
    ) -> Any:
        def decorator(func: F) -> F:
            span_name = name or func.__name__

            def _prepare(args: Any, kwargs: Any) -> Any:
                parent = _ctx_var.get()
                host = _host_otel_context()
                sid = session_id or (parent or {}).get("session_id") or f"sess-{_hex_id(8)}"
                tid = (host or {}).get("trace_id") or (parent or {}).get("trace_id") or _hex_id(16)
                pspan = (host or {}).get("span_id") or (parent or {}).get("parent_span_id") or ""
                spid = _hex_id(8)
                op_name = "execute_tool" if kind == "tool" else "invoke_agent"
                tc_id = tool_call_id or (parent or {}).get("tool_call_id") or f"call-{spid}"
                attrs: Dict[str, Any] = {
                    "nereus.session.id": sid,
                    "gen_ai.conversation.id": sid,
                    "gen_ai.operation.name": op_name,
                    "user.id": user_id or (parent or {}).get("user_id"),
                    "nereus.session.title": title or (parent or {}).get("title"),
                    "nereus.branch.kind": "subagent" if kind == "subagent" else None,
                    "nereus.spawn_tool_call_id": spawn_tool_call_id or (parent or {}).get("tool_call_id"),
                }
                if kind == "tool":
                    attrs["gen_ai.tool.name"] = span_name
                    attrs["gen_ai.tool.call.id"] = tc_id
                    try:
                        sig = inspect.signature(func)
                        bound = sig.bind_partial(*args, **kwargs)
                        attrs["gen_ai.tool.call.arguments"] = dict(bound.arguments)
                    except Exception:
                        attrs["gen_ai.tool.call.arguments"] = {"args": list(args), **kwargs}
                else:
                    attrs["gen_ai.agent.name"] = span_name
                child_ctx = {
                    "session_id": sid,
                    "trace_id": tid,
                    "parent_span_id": spid,
                    "user_id": attrs["user.id"],
                    "title": attrs["nereus.session.title"],
                    "tool_call_id": tc_id if kind == "tool" else (parent or {}).get("tool_call_id"),
                }
                return tid, spid, pspan, attrs, child_ctx

            def _finish(
                tid: str,
                spid: str,
                pspan: str,
                start_ns: int,
                attrs: Dict[str, Any],
                result: Any,
                err: Optional[BaseException],
            ) -> None:
                end_ns = max(start_ns, _now_ns())
                if kind == "tool":
                    if err is None:
                        attrs["nereus.tool.result"] = (
                            result if isinstance(result, str) else json.dumps(_to_plain(result), ensure_ascii=False)
                        )
                    else:
                        attrs["nereus.tool.result"] = str(err)
                        attrs["nereus.tool.is_error"] = True
                self._enqueue(
                    {
                        "traceId": tid,
                        "spanId": spid,
                        "parentSpanId": pspan,
                        "name": span_name,
                        "kind": 1,
                        "startTimeUnixNano": str(start_ns),
                        "endTimeUnixNano": str(end_ns),
                        "attributes": _otlp_attrs(attrs),
                        "status": {"code": 2, "message": str(err)} if err else {"code": 1},
                    }
                )

            if inspect.iscoroutinefunction(func):

                @functools.wraps(func)
                async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
                    tid, spid, pspan, attrs, child_ctx = _prepare(args, kwargs)
                    start_ns = _now_ns()
                    token = _ctx_var.set(child_ctx)
                    try:
                        res = await func(*args, **kwargs)
                        _finish(tid, spid, pspan, start_ns, attrs, res, None)
                        return res
                    except BaseException as exc:
                        _finish(tid, spid, pspan, start_ns, attrs, None, exc)
                        raise
                    finally:
                        _ctx_var.reset(token)

                return async_wrapper  # type: ignore

            @functools.wraps(func)
            def sync_wrapper(*args: Any, **kwargs: Any) -> Any:
                tid, spid, pspan, attrs, child_ctx = _prepare(args, kwargs)
                start_ns = _now_ns()
                token = _ctx_var.set(child_ctx)
                try:
                    res = func(*args, **kwargs)
                    _finish(tid, spid, pspan, start_ns, attrs, res, None)
                    return res
                except BaseException as exc:
                    _finish(tid, spid, pspan, start_ns, attrs, None, exc)
                    raise
                finally:
                    _ctx_var.reset(token)

            return sync_wrapper  # type: ignore

        if fn is not None:
            return decorator(fn)
        return decorator

    def record_compaction(
        self,
        *,
        session_id: Optional[str] = None,
        pre_tokens: Optional[int] = None,
        post_tokens: Optional[int] = None,
        trigger: str = "auto",
    ) -> None:
        ctx = _ctx_var.get() or {}
        sid = session_id or ctx.get("session_id") or f"sess-{_hex_id(8)}"
        tid = ctx.get("trace_id") or _hex_id(16)
        now = str(_now_ns())
        self._enqueue(
            {
                "traceId": tid,
                "spanId": _hex_id(8),
                "parentSpanId": ctx.get("parent_span_id") or "",
                "name": "context.compaction",
                "kind": 1,
                "startTimeUnixNano": now,
                "endTimeUnixNano": now,
                "attributes": _otlp_attrs(
                    {
                        "nereus.session.id": sid,
                        "gen_ai.conversation.id": sid,
                        "nereus.span.kind": "compaction",
                        "nereus.compaction": True,
                        "nereus.compaction.trigger": trigger,
                        "nereus.compaction.pre_tokens": pre_tokens,
                        "nereus.compaction.post_tokens": post_tokens,
                    }
                ),
                "status": {"code": 1},
            }
        )

    def wrap_openai(self, client: Any, *, session_id: Optional[str] = None, user_id: Optional[str] = None) -> Any:
        completions = getattr(getattr(client, "chat", None), "completions", None)
        orig_create = getattr(completions, "create", None)
        if orig_create is None:
            return client

        def _record(kwargs: Dict[str, Any], resp_plain: Optional[Dict[str, Any]], start_ns: int, err: Optional[BaseException]) -> None:
            end_ns = max(start_ns, _now_ns())
            ctx = _ctx_var.get() or {}
            host = _host_otel_context() or {}
            sid = session_id or ctx.get("session_id") or f"sess-{_hex_id(8)}"
            tid = host.get("trace_id") or ctx.get("trace_id") or _hex_id(16)
            pspan = host.get("span_id") or ctx.get("parent_span_id") or ""
            model = (resp_plain or {}).get("model") or kwargs.get("model") or "openai"
            choices = (resp_plain or {}).get("choices") or []
            first_choice = choices[0] if choices else {}
            out_msg = first_choice.get("message") or {"role": "assistant", "content": ""}
            usage = (resp_plain or {}).get("usage") or {}
            details = usage.get("prompt_tokens_details") or {}
            cached = int(details.get("cached_tokens") or 0)
            prompt_tok = usage.get("prompt_tokens")
            uncached_in = max(0, int(prompt_tok) - cached) if prompt_tok is not None else None

            self._enqueue(
                {
                    "traceId": tid,
                    "spanId": _hex_id(8),
                    "parentSpanId": pspan,
                    "name": f"chat {model}",
                    "kind": 3,
                    "startTimeUnixNano": str(start_ns),
                    "endTimeUnixNano": str(end_ns),
                    "attributes": _otlp_attrs(
                        {
                            "nereus.session.id": sid,
                            "gen_ai.conversation.id": sid,
                            "gen_ai.system": "openai",
                            "gen_ai.operation.name": "chat",
                            "gen_ai.request.model": kwargs.get("model"),
                            "gen_ai.response.model": model,
                            "gen_ai.response.id": (resp_plain or {}).get("id"),
                            "gen_ai.response.finish_reason": first_choice.get("finish_reason"),
                            "nereus.usage.uncached_input": True,
                            "gen_ai.usage.input_tokens": uncached_in,
                            "gen_ai.usage.output_tokens": usage.get("completion_tokens"),
                            "gen_ai.usage.cache_read.input_tokens": cached,
                            "nereus.tools": kwargs.get("tools"),
                            "nereus.input.messages": kwargs.get("messages") or [],
                            "nereus.output.messages": [] if err else [out_msg],
                            "user.id": user_id or ctx.get("user_id") or kwargs.get("user"),
                            "nereus.session.title": ctx.get("title"),
                        }
                    ),
                    "status": {"code": 2, "message": str(err)} if err else {"code": 1},
                }
            )

        if inspect.iscoroutinefunction(orig_create):

            @functools.wraps(orig_create)
            async def async_create(*args: Any, **kwargs: Any) -> Any:
                start_ns = _now_ns()
                try:
                    res = await orig_create(*args, **kwargs)
                    _record(kwargs, _to_plain(res), start_ns, None)
                    return res
                except BaseException as exc:
                    _record(kwargs, None, start_ns, exc)
                    raise

            setattr(completions, "create", async_create)
        else:

            @functools.wraps(orig_create)
            def sync_create(*args: Any, **kwargs: Any) -> Any:
                start_ns = _now_ns()
                try:
                    res = orig_create(*args, **kwargs)
                    _record(kwargs, _to_plain(res), start_ns, None)
                    return res
                except BaseException as exc:
                    _record(kwargs, None, start_ns, exc)
                    raise

            setattr(completions, "create", sync_create)
        return client

    def wrap_anthropic(self, client: Any, *, session_id: Optional[str] = None, user_id: Optional[str] = None) -> Any:
        messages_api = getattr(client, "messages", None)
        orig_create = getattr(messages_api, "create", None)
        if orig_create is None:
            return client

        def _record(kwargs: Dict[str, Any], resp_plain: Optional[Dict[str, Any]], start_ns: int, err: Optional[BaseException]) -> None:
            end_ns = max(start_ns, _now_ns())
            ctx = _ctx_var.get() or {}
            host = _host_otel_context() or {}
            sid = session_id or ctx.get("session_id") or f"sess-{_hex_id(8)}"
            tid = host.get("trace_id") or ctx.get("trace_id") or _hex_id(16)
            pspan = host.get("span_id") or ctx.get("parent_span_id") or ""
            model = (resp_plain or {}).get("model") or kwargs.get("model") or "claude"
            sys_raw = kwargs.get("system")
            sys_txt = (
                sys_raw
                if isinstance(sys_raw, str)
                else "\n".join(b.get("text", "") for b in sys_raw if isinstance(b, dict))
                if isinstance(sys_raw, list)
                else None
            )
            usage = (resp_plain or {}).get("usage") or {}

            self._enqueue(
                {
                    "traceId": tid,
                    "spanId": _hex_id(8),
                    "parentSpanId": pspan,
                    "name": f"messages {model}",
                    "kind": 3,
                    "startTimeUnixNano": str(start_ns),
                    "endTimeUnixNano": str(end_ns),
                    "attributes": _otlp_attrs(
                        {
                            "nereus.session.id": sid,
                            "gen_ai.conversation.id": sid,
                            "gen_ai.system": "anthropic",
                            "gen_ai.operation.name": "chat",
                            "gen_ai.request.model": kwargs.get("model"),
                            "gen_ai.response.model": model,
                            "gen_ai.response.id": (resp_plain or {}).get("id"),
                            "gen_ai.response.finish_reason": (resp_plain or {}).get("stop_reason"),
                            "gen_ai.usage.input_tokens": usage.get("input_tokens"),
                            "gen_ai.usage.output_tokens": usage.get("output_tokens"),
                            "gen_ai.usage.cache_read.input_tokens": usage.get("cache_read_input_tokens") or 0,
                            "gen_ai.usage.cache_creation.input_tokens": usage.get("cache_creation_input_tokens") or 0,
                            "nereus.system_prompt": sys_txt,
                            "nereus.tools": kwargs.get("tools"),
                            "nereus.input.messages": kwargs.get("messages") or [],
                            "nereus.output.messages": [] if err else [{"role": "assistant", "content": (resp_plain or {}).get("content") or []}],
                            "user.id": user_id or ctx.get("user_id"),
                            "nereus.session.title": ctx.get("title"),
                        }
                    ),
                    "status": {"code": 2, "message": str(err)} if err else {"code": 1},
                }
            )

        if inspect.iscoroutinefunction(orig_create):

            @functools.wraps(orig_create)
            async def async_create(*args: Any, **kwargs: Any) -> Any:
                start_ns = _now_ns()
                try:
                    res = await orig_create(*args, **kwargs)
                    _record(kwargs, _to_plain(res), start_ns, None)
                    return res
                except BaseException as exc:
                    _record(kwargs, None, start_ns, exc)
                    raise

            setattr(messages_api, "create", async_create)
        else:

            @functools.wraps(orig_create)
            def sync_create(*args: Any, **kwargs: Any) -> Any:
                start_ns = _now_ns()
                try:
                    res = orig_create(*args, **kwargs)
                    _record(kwargs, _to_plain(res), start_ns, None)
                    return res
                except BaseException as exc:
                    _record(kwargs, None, start_ns, exc)
                    raise

            setattr(messages_api, "create", sync_create)
        return client


nereus = NereusClient()
configure = nereus.configure
session = nereus.session
observe = nereus.observe
wrap_openai = nereus.wrap_openai
wrap_anthropic = nereus.wrap_anthropic
record_compaction = nereus.record_compaction
flush = nereus.flush

__all__ = [
    "NereusClient",
    "nereus",
    "configure",
    "session",
    "observe",
    "wrap_openai",
    "wrap_anthropic",
    "record_compaction",
    "flush",
]
