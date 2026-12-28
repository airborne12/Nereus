// Nereus Agent Trajectory SDK (@nereus/sdk)
// Zero-dependency OTLP/HTTP GenAI tracer with 1-line OpenAI & Anthropic wrappers,
// automatic context-window tracking, compaction markers, and host OpenTelemetry bridge.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

const contextStorage = new AsyncLocalStorage();

function hexId(bytes) {
  return randomBytes(bytes).toString('hex');
}

function nowNano() {
  return BigInt(Date.now()) * 1_000_000n;
}

function activeHostOtelSpanContext() {
  try {
    const api = globalThis[Symbol.for('opentelemetry.js.api.1')];
    const activeCtx = api?.context?.active?.();
    const span = api?.trace?.getSpan?.(activeCtx);
    const sc = span?.spanContext?.();
    if (sc && typeof sc.traceId === 'string' && sc.traceId.length === 32 && sc.traceId !== '00000000000000000000000000000000') {
      return { traceId: sc.traceId, spanId: sc.spanId };
    }
  } catch { /* host OTel not active */ }
  return null;
}

function toOtlpAttrValue(v) {
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  }
  if (Array.isArray(v)) {
    if (v.some((item) => item !== null && typeof item === 'object')) {
      return { stringValue: JSON.stringify(v) };
    }
    return { arrayValue: { values: v.map((item) => toOtlpAttrValue(item ?? '')) } };
  }
  if (v && typeof v === 'object') {
    return { stringValue: JSON.stringify(v) };
  }
  return { stringValue: String(v ?? '') };
}

function toOtlpAttributes(record) {
  const out = [];
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || value === null) continue;
    out.push({ key, value: toOtlpAttrValue(value) });
  }
  return out;
}

export class NereusClient {
  constructor(options = {}) {
    const env = typeof process !== 'undefined' && process.env ? process.env : {};
    this.apiKey = options.apiKey ?? env.NEREUS_API_KEY ?? env.NEREUS_INGEST_KEY ?? '';
    const rawUrl = options.baseUrl ?? env.NEREUS_URL ?? 'http://127.0.0.1:18890';
    this.baseUrl = String(rawUrl).replace(/\/+$/, '');
    this.serviceName = options.serviceName ?? env.OTEL_SERVICE_NAME ?? env.NEREUS_SERVICE_NAME ?? 'agent-app';
    this.environment = options.environment ?? env.NEREUS_ENVIRONMENT ?? 'development';
    this.setupId = options.setupId ?? env.NEREUS_SETUP_ID ?? undefined;
    this.flushIntervalMs = options.flushIntervalMs ?? 500;
    this.maxBatchSize = options.maxBatchSize ?? 64;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this._queue = [];
    this._timer = null;
    this._inflight = new Set();

    if (typeof process !== 'undefined' && typeof process.once === 'function') {
      process.once('beforeExit', () => { void this.flush(); });
    }
  }

  configure(options = {}) {
    if (options.apiKey !== undefined) this.apiKey = options.apiKey;
    if (options.baseUrl !== undefined) this.baseUrl = String(options.baseUrl).replace(/\/+$/, '');
    if (options.serviceName !== undefined) this.serviceName = options.serviceName;
    if (options.environment !== undefined) this.environment = options.environment;
    if (options.setupId !== undefined) this.setupId = options.setupId;
    if (options.fetch !== undefined) this.fetchImpl = options.fetch;
    return this;
  }

  currentContext() {
    return contextStorage.getStore() ?? null;
  }

  _enqueue(span) {
    this._queue.push(span);
    if (this._queue.length >= this.maxBatchSize) {
      void this.flush();
    } else if (!this._timer && this.flushIntervalMs > 0) {
      this._timer = setTimeout(() => {
        this._timer = null;
        void this.flush();
      }, this.flushIntervalMs);
      if (typeof this._timer?.unref === 'function') this._timer.unref();
    }
  }

  async flush() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    while (this._queue.length > 0) {
      const batch = this._queue.splice(0, this.maxBatchSize);
      const task = this._sendBatch(batch).finally(() => this._inflight.delete(task));
      this._inflight.add(task);
    }
    if (this._inflight.size > 0) {
      await Promise.allSettled([...this._inflight]);
    }
  }

  async _sendBatch(spans) {
    if (!spans.length || !this.fetchImpl) return;
    const payload = {
      resourceSpans: [{
        resource: {
          attributes: toOtlpAttributes({
            'service.name': this.serviceName,
            'deployment.environment': this.environment,
            'nereus.runtime': 'nereus-sdk-js',
            'nereus.setup_id': this.setupId,
          }),
        },
        scopeSpans: [{
          scope: { name: 'nereus-sdk-js', version: '0.2.0' },
          spans,
        }],
      }],
    };
    const headers = {
      'Content-Type': 'application/json',
      'X-Nereus-SDK': 'js/0.2.0',
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (this.environment) headers['X-Nereus-Environment'] = this.environment;
    if (this.setupId) headers['X-Nereus-Setup-Id'] = this.setupId;

    const endpoint = `${this.baseUrl}/api/otlp/v1/traces`;
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        });
        if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) return;
        lastErr = new Error(`Nereus OTLP HTTP ${res.status}`);
      } catch (e) {
        lastErr = e;
      }
    }
    void lastErr;
  }

  withSession(meta, fn) {
    const parent = this.currentContext();
    const host = activeHostOtelSpanContext();
    const sessionId = meta?.sessionId ?? parent?.sessionId ?? `sess-${hexId(8)}`;
    const traceId = meta?.traceId ?? host?.traceId ?? parent?.traceId ?? hexId(16);
    const next = {
      sessionId,
      traceId,
      parentSpanId: host?.spanId ?? parent?.parentSpanId ?? '',
      userId: meta?.userId ?? parent?.userId ?? undefined,
      title: meta?.title ?? parent?.title ?? undefined,
      toolCallId: meta?.toolCallId ?? undefined,
    };
    return contextStorage.run(next, () => fn(next));
  }

  observe(optionsOrFn, maybeFn) {
    const opts = typeof optionsOrFn === 'function' ? {} : (optionsOrFn ?? {});
    const fn = typeof optionsOrFn === 'function' ? optionsOrFn : maybeFn;
    if (typeof fn !== 'function') throw new TypeError('observe requires a function');

    const kind = opts.kind ?? 'agent';
    const spanName = opts.name ?? (fn.name || kind);
    const self = this;

    return function observedWrapper(...args) {
      const parent = self.currentContext();
      const host = activeHostOtelSpanContext();
      const sessionId = opts.sessionId ?? parent?.sessionId ?? `sess-${hexId(8)}`;
      const traceId = host?.traceId ?? parent?.traceId ?? hexId(16);
      const parentSpanId = host?.spanId ?? parent?.parentSpanId ?? '';
      const spanId = hexId(8);
      const startNs = nowNano();

      const opName = kind === 'tool' ? 'execute_tool' : 'invoke_agent';
      const baseAttrs = {
        'nereus.session.id': sessionId,
        'gen_ai.conversation.id': sessionId,
        'gen_ai.operation.name': opName,
        'user.id': opts.userId ?? parent?.userId,
        'nereus.session.title': opts.title ?? parent?.title,
        'nereus.branch.kind': kind === 'subagent' ? 'subagent' : undefined,
        'nereus.spawn_tool_call_id': opts.spawnToolCallId ?? parent?.toolCallId,
      };
      if (kind === 'tool') {
        baseAttrs['gen_ai.tool.name'] = spanName;
        baseAttrs['gen_ai.tool.call.id'] = opts.toolCallId ?? parent?.toolCallId ?? `call-${spanId}`;
        baseAttrs['gen_ai.tool.call.arguments'] = args.length === 1 ? args[0] : args;
      } else {
        baseAttrs['gen_ai.agent.name'] = spanName;
      }

      const finish = (result, error) => {
        const endNs = nowNano();
        const attrs = { ...baseAttrs };
        if (kind === 'tool' && !error) {
          attrs['nereus.tool.result'] = typeof result === 'string' ? result : JSON.stringify(result ?? 'OK');
        } else if (kind === 'tool' && error) {
          attrs['nereus.tool.result'] = String(error?.message ?? error);
          attrs['nereus.tool.is_error'] = true;
        }
        self._enqueue({
          traceId,
          spanId,
          parentSpanId,
          name: spanName,
          kind: 1,
          startTimeUnixNano: startNs.toString(),
          endTimeUnixNano: (endNs >= startNs ? endNs : startNs).toString(),
          attributes: toOtlpAttributes(attrs),
          status: error ? { code: 2, message: String(error?.message ?? error) } : { code: 1 },
        });
      };

      const childCtx = {
        sessionId,
        traceId,
        parentSpanId: spanId,
        userId: opts.userId ?? parent?.userId,
        title: opts.title ?? parent?.title,
        toolCallId: kind === 'tool' ? baseAttrs['gen_ai.tool.call.id'] : parent?.toolCallId,
      };

      return contextStorage.run(childCtx, () => {
        try {
          const out = fn.apply(this, args);
          if (out && typeof out.then === 'function') {
            return out.then(
              (val) => { finish(val, null); return val; },
              (err) => { finish(null, err); throw err; },
            );
          }
          finish(out, null);
          return out;
        } catch (err) {
          finish(null, err);
          throw err;
        }
      });
    };
  }

  recordCompaction({ sessionId, preTokens, postTokens, trigger = 'auto' } = {}) {
    const ctx = this.currentContext();
    const sid = sessionId ?? ctx?.sessionId ?? `sess-${hexId(8)}`;
    const traceId = ctx?.traceId ?? hexId(16);
    const ts = nowNano().toString();
    this._enqueue({
      traceId,
      spanId: hexId(8),
      parentSpanId: ctx?.parentSpanId ?? '',
      name: 'context.compaction',
      kind: 1,
      startTimeUnixNano: ts,
      endTimeUnixNano: ts,
      attributes: toOtlpAttributes({
        'nereus.session.id': sid,
        'gen_ai.conversation.id': sid,
        'nereus.span.kind': 'compaction',
        'nereus.compaction': true,
        'nereus.compaction.trigger': trigger,
        'nereus.compaction.pre_tokens': preTokens,
        'nereus.compaction.post_tokens': postTokens,
      }),
      status: { code: 1 },
    });
  }

  wrapOpenAI(client, options = {}) {
    const self = this;
    const recordCall = (params, response, startNs, firstChunkNs, error) => {
      const endNs = nowNano();
      const ctx = self.currentContext();
      const host = activeHostOtelSpanContext();
      const sessionId = options.sessionId ?? ctx?.sessionId ?? `sess-${hexId(8)}`;
      const traceId = host?.traceId ?? ctx?.traceId ?? hexId(16);
      const parentSpanId = host?.spanId ?? ctx?.parentSpanId ?? '';
      const model = response?.model ?? params?.model ?? 'openai';
      const choice = response?.choices?.[0];
      const outMsg = choice?.message ?? { role: 'assistant', content: '' };
      const usage = response?.usage;
      const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
      const promptTokens = usage?.prompt_tokens != null ? Math.max(0, usage.prompt_tokens - cached) : undefined;
      const ttftUs = firstChunkNs ? Number((firstChunkNs - startNs) / 1000n) : undefined;

      self._enqueue({
        traceId,
        spanId: hexId(8),
        parentSpanId,
        name: `chat ${model}`,
        kind: 3,
        startTimeUnixNano: startNs.toString(),
        endTimeUnixNano: (endNs >= startNs ? endNs : startNs).toString(),
        attributes: toOtlpAttributes({
          'nereus.session.id': sessionId,
          'gen_ai.conversation.id': sessionId,
          'gen_ai.system': 'openai',
          'gen_ai.operation.name': 'chat',
          'gen_ai.request.model': params?.model,
          'gen_ai.response.model': response?.model ?? params?.model,
          'gen_ai.response.id': response?.id,
          'gen_ai.response.finish_reason': choice?.finish_reason,
          'nereus.usage.uncached_input': true,
          'gen_ai.usage.input_tokens': promptTokens,
          'gen_ai.usage.output_tokens': usage?.completion_tokens,
          'gen_ai.usage.cache_read.input_tokens': cached,
          'nereus.ttft_us': ttftUs,
          'nereus.tools': params?.tools,
          'nereus.input.messages': params?.messages ?? [],
          'nereus.output.messages': error ? [] : [outMsg],
          'user.id': options.userId ?? ctx?.userId ?? params?.user,
          'nereus.session.title': options.title ?? ctx?.title,
        }),
        status: error ? { code: 2, message: String(error?.message ?? error) } : { code: 1 },
      });
    };

    const wrapStream = (stream, params, startNs) => {
      let firstChunkNs = null;
      let content = '';
      let model = params?.model;
      let id = undefined;
      let finishReason = null;
      let usage = null;
      const toolCallsMap = new Map();

      return {
        [Symbol.asyncIterator]: async function* () {
          try {
            for await (const chunk of stream) {
              if (!firstChunkNs) firstChunkNs = nowNano();
              if (chunk?.id) id = chunk.id;
              if (chunk?.model) model = chunk.model;
              if (chunk?.usage) usage = chunk.usage;
              const c = chunk?.choices?.[0];
              if (c?.finish_reason) finishReason = c.finish_reason;
              const delta = c?.delta;
              if (delta?.content) content += delta.content;
              if (Array.isArray(delta?.tool_calls)) {
                for (const tc of delta.tool_calls) {
                  const idx = tc.index ?? 0;
                  const cur = toolCallsMap.get(idx) ?? { id: tc.id ?? `call_${idx}`, type: 'function', function: { name: '', arguments: '' } };
                  if (tc.id) cur.id = tc.id;
                  if (tc.function?.name) cur.function.name += tc.function.name;
                  if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
                  toolCallsMap.set(idx, cur);
                }
              }
              yield chunk;
            }
            const tool_calls = toolCallsMap.size ? [...toolCallsMap.values()] : undefined;
            recordCall(params, {
              id, model, usage,
              choices: [{ finish_reason: finishReason, message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) } }],
            }, startNs, firstChunkNs, null);
          } catch (err) {
            recordCall(params, null, startNs, firstChunkNs, err);
            throw err;
          }
        },
      };
    };

    if (client?.chat?.completions?.create) {
      const origCreate = client.chat.completions.create.bind(client.chat.completions);
      client.chat.completions.create = async function wrappedOpenAICreate(params, ...rest) {
        const startNs = nowNano();
        try {
          const res = await origCreate(params, ...rest);
          if (params?.stream && res && typeof res[Symbol.asyncIterator] === 'function') {
            return wrapStream(res, params, startNs);
          }
          recordCall(params, res, startNs, null, null);
          return res;
        } catch (err) {
          recordCall(params, null, startNs, null, err);
          throw err;
        }
      };
    }
    return client;
  }

  wrapAnthropic(client, options = {}) {
    const self = this;
    const recordCall = (params, response, startNs, firstChunkNs, error) => {
      const endNs = nowNano();
      const ctx = self.currentContext();
      const host = activeHostOtelSpanContext();
      const sessionId = options.sessionId ?? ctx?.sessionId ?? `sess-${hexId(8)}`;
      const traceId = host?.traceId ?? ctx?.traceId ?? hexId(16);
      const parentSpanId = host?.spanId ?? ctx?.parentSpanId ?? '';
      const model = response?.model ?? params?.model ?? 'claude';
      const sys = typeof params?.system === 'string'
        ? params.system
        : Array.isArray(params?.system)
          ? params.system.map((b) => b?.text ?? '').join('\n')
          : undefined;
      const usage = response?.usage;
      const ttftUs = firstChunkNs ? Number((firstChunkNs - startNs) / 1000n) : undefined;

      self._enqueue({
        traceId,
        spanId: hexId(8),
        parentSpanId,
        name: `messages ${model}`,
        kind: 3,
        startTimeUnixNano: startNs.toString(),
        endTimeUnixNano: (endNs >= startNs ? endNs : startNs).toString(),
        attributes: toOtlpAttributes({
          'nereus.session.id': sessionId,
          'gen_ai.conversation.id': sessionId,
          'gen_ai.system': 'anthropic',
          'gen_ai.operation.name': 'chat',
          'gen_ai.request.model': params?.model,
          'gen_ai.response.model': response?.model ?? params?.model,
          'gen_ai.response.id': response?.id,
          'gen_ai.response.finish_reason': response?.stop_reason,
          'gen_ai.usage.input_tokens': usage?.input_tokens,
          'gen_ai.usage.output_tokens': usage?.output_tokens,
          'gen_ai.usage.cache_read.input_tokens': usage?.cache_read_input_tokens ?? 0,
          'gen_ai.usage.cache_creation.input_tokens': usage?.cache_creation_input_tokens ?? 0,
          'nereus.ttft_us': ttftUs,
          'nereus.system_prompt': sys,
          'nereus.tools': params?.tools,
          'nereus.input.messages': params?.messages ?? [],
          'nereus.output.messages': error ? [] : [{ role: 'assistant', content: response?.content ?? [] }],
          'user.id': options.userId ?? ctx?.userId,
          'nereus.session.title': options.title ?? ctx?.title,
        }),
        status: error ? { code: 2, message: String(error?.message ?? error) } : { code: 1 },
      });
    };

    if (client?.messages?.create) {
      const origCreate = client.messages.create.bind(client.messages);
      client.messages.create = async function wrappedAnthropicCreate(params, ...rest) {
        const startNs = nowNano();
        try {
          const res = await origCreate(params, ...rest);
          recordCall(params, res, startNs, null, null);
          return res;
        } catch (err) {
          recordCall(params, null, startNs, null, err);
          throw err;
        }
      };
    }
    return client;
  }
}

export const nereus = new NereusClient();
export const initNereus = (options) => nereus.configure(options);
export const withSession = (meta, fn) => nereus.withSession(meta, fn);
export const observe = (optionsOrFn, maybeFn) => nereus.observe(optionsOrFn, maybeFn);
export const wrapOpenAI = (client, options) => nereus.wrapOpenAI(client, options);
export const wrapAnthropic = (client, options) => nereus.wrapAnthropic(client, options);
export const recordCompaction = (options) => nereus.recordCompaction(options);
export const flush = () => nereus.flush();
