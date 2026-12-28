# 把 Agent 轨迹接入 Nereus

从左侧 **Data sources**（或首页右上角 **Connect**）进入。Nereus 提供四种产品化接入方式，既能一行代码采集支撑“上下文窗口 X 光 / 压缩失忆追踪 / 跨步序列风险诊断 / DPO 数据集导出”的高保真轨迹，也能零代码兼容现有 OpenTelemetry 生态：

| 场景 | 推荐接入方式 | 核心能力 |
| --- | --- | --- |
| 自研 Python / Node.js Agent 应用 | **Python & JS SDK** | 1 行 `wrap_openai` / `wrap_anthropic` + `@observe`，自动捕获完整上下文窗口、Prefix Cache、TTFT、压缩事件并透传进程内 OTel `trace_id` |
| 已有 OpenTelemetry / 主流 Agent 框架 | **OpenTelemetry (OTLP)** | 原生接收 `/api/otlp/v1/traces`（支持 Protobuf 与 JSON），零代码兼容 OTel `gen_ai.*`、OpenLLMetry、OpenInference (Phoenix / LangGraph)、Vercel AI SDK 与 Claude Code 原生遥测 |
| 研发电脑上的 Claude Code / Codex / Gemini | **Coding Agents CLI** | 增量同步本地会话树、子代理与记忆库（支持记忆过期漂移检测） |
| 临时排查一份导出的对话日志 | **Upload files** | 浏览器本机脱敏预览、确认后入库，无需安装任何工具 |

---

## 1. 使用 Python / Node.js SDK（推荐自研应用）

在 **Data sources → Python & JS SDK** 创建一把专用 **Agent key**（以 `nereus_agent_` 开头），设置环境变量 `NEREUS_API_KEY` 与 `NEREUS_URL`。也可以在页面直接点击 **Send sample trace now** 一键验证端到端链路。

### Python SDK（零外部运行时依赖）

```bash
pip install "$NEREUS_URL/sdk/nereus-python.tar.gz"
```

```python
from openai import OpenAI
from nereus import observe, record_compaction, wrap_openai

client = wrap_openai(OpenAI())  # 自动采集每次调用的完整上下文窗口、缓存命中与耗时

@observe(kind="tool")
def lookup_order(order_id: str) -> str:
    return "Out for delivery"

@observe(session_id="prod-order-1042", user_id="u_42")
def handle_order(question: str) -> str:
    status = lookup_order("1042")
    res = client.chat.completions.create(
        model="gpt-4.1",
        messages=[{"role": "user", "content": f"{question}\nTool: {status}"}],
    )
    return res.choices[0].message.content or ""
```

- 同时支持 `wrap_openai`（同步 / `AsyncOpenAI`）与 `wrap_anthropic`（同步 / `AsyncAnthropic`）。
- 若宿主进程已启用 `opentelemetry-api`（如 FastAPI / SQLAlchemy OTel 埋点），SDK 会自动继承当前活跃的 `trace_id` 与 `span_id`，在会话步骤内原地展开后端微服务 Span。
- 自定义 Agent 执行上下文摘要压缩时，调用一行 `record_compaction(pre_tokens=..., post_tokens=...)` 即可激活 **Context X-Ray** 失忆约束定位。

### Node.js / TypeScript SDK

```bash
npm install "$NEREUS_URL/sdk/nereus-sdk.tgz"
```

```ts
import OpenAI from 'openai';
import { observe, wrapOpenAI } from '@nereus/sdk';

const client = wrapOpenAI(new OpenAI());

const lookupOrder = observe({ name: 'lookup_order', kind: 'tool' }, async (orderId: string) => {
  return `Order ${orderId}: Out for delivery`;
});

export const handleOrder = observe({ name: 'order_assistant', sessionId: 'prod-order-1042' }, async (q: string) => {
  const status = await lookupOrder('1042');
  const res = await client.chat.completions.create({
    model: 'gpt-4.1',
    messages: [{ role: 'user', content: `${q}\nTool: ${status}` }],
  });
  return res.choices[0]?.message?.content ?? '';
});
```

---

## 2. 兼容现有 OpenTelemetry (OTLP) 生态

Nereus 原生实现了 OTLP/HTTP 接收端点（同时支持默认的 `application/x-protobuf` 与 `application/json`，支持 `gzip`）：

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT="$NEREUS_URL/api/otlp"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer $NEREUS_API_KEY"
```

- **同库全栈汇聚**：发往该端点的所有 Span 会同步写入 Doris `otel_traces`，其中携带 GenAI / OpenInference / OpenLLMetry 属性的 Span 会自动实时重构为 Nereus 会话树、工具调用、上下文窗口差异与安全序列扫描。
- **开箱兼容框架**：OpenLLMetry (`traceloop-sdk`)、OpenInference (`openinference-instrumentation-*`)、Vercel AI SDK (`experimental_telemetry`)、LiteLLM OTel Callback，以及 Claude Code 原生遥测（`CLAUDE_CODE_ENABLE_TELEMETRY=1`）。
- 会话标识自动按 `gen_ai.conversation.id`、`session.id`、`langfuse.session.id`、`ai.telemetry.metadata.sessionId` 或根 `trace_id` 归并；同一会话分多批流式上报时会自动增量合并整棵轨迹树。

---

## 3. 同步本地 Coding Agents（Claude Code / Codex / Gemini）

```bash
export NEREUS_URL='http://127.0.0.1:18890'
curl -fsS "$NEREUS_URL/sdk/nereus-ship.mjs" -o nereus-ship.mjs
printf 'Agent key: ' && read -rs NEREUS_INGEST_KEY && export NEREUS_INGEST_KEY && printf '\n'
node nereus-ship.mjs --check
node nereus-ship.mjs --sample --environment development
node nereus-ship.mjs --source claude --since 24h --environment development --watch 30
```

- `--source claude | codex | gemini` 或 `--auto` 增量扫描本地会话与子代理，超大 JSONL 自动在本机流式去重压缩后上传。
- 需要追踪 Agent 记忆有效性漂移时，显式加 `--memories` 同步项目记忆快照。

---

## 4. 浏览器离线上传与直接 REST JSON 上报

- **Upload files**：拖入 `.jsonl` / `.json` 或选择 Claude 项目目录，先在本地 **Inspect before sending** 检查脱敏后的内容，再点 **Check files → Import**。
- **REST JSON 接口**（适用于无 OTel 环境的一次性快照上报）：

```bash
printf 'Authorization: Bearer %s\n' "$NEREUS_INGEST_KEY" | \
  curl -sS --max-time 60 "$NEREUS_URL/api/ingest/agents" \
    -H @- -H 'Content-Type: application/json' \
    --data-binary '{
      "sessionId": "staging-orders-run-1042",
      "serviceName": "order-assistant",
      "environment": "staging",
      "messages": [
        {"role":"user","content":"Where is order 1042?"},
        {"role":"assistant","model":"example-model","tool_calls":[
          {"id":"order-lookup","type":"function","function":{"name":"lookup_order","arguments":"{\"order_id\":\"1042\"}"}}
        ]},
        {"role":"tool","tool_call_id":"order-lookup","content":"Out for delivery"},
        {"role":"assistant","model":"example-model","content":"Your order should arrive today."}
      ]
    }'
```
