# Nereus 全栈 Agent 轨迹诊断与进化仓：设计原理与演示指南

“12 个测试全部通过”不等于“修好了退款计算”；“单条会话回放”也不足以支撑每天数千次运行的 Agent 研发、算法调优与生产运维。

Nereus 基于 **Apache Doris** 将 **Agent 认知层轨迹（Context / Reasoning / Tool / Memory / Judgment）** 与 **系统运行层遥测（`otel_traces` / `otel_logs` / `otel_metrics` / `rum_sessions`）** 统一在同一列存与倒排索引数据仓内，围绕以下三大自然闭环组织工作台：

1. **自动化优先，人工做校准与放大（Agent 研发）**：
   - 顶部 **Version & Prompt Cohorts 回归矩阵** 直接对比不同版本（如 `v2.1.320` vs `v2.1.322`、不同 `prompt_hash` 或模型）的通过率、疑似退化率、安全风险与 **Prefix Cache 命中率**；
   - 未人工复核的会话自动计算 **Automated Triage（`Auto · Flagged` / `Auto · Unrecovered error` / `Auto · Recovered` / `Auto · Clean`）**，无需人工逐单打标即可优先排查最高危退化；
   - 在具体步骤查清证据后，既可以人工提交 **Review task** 校准结论，也可以一键点 **Mine similar sequence** 或 **Draft Judge from call** 将单次洞察放大为全仓序列规则或 LLM Judge。
2. **记忆生命周期验证 + 在线 MCP 出口 + 规模化数据集构建器（Agent 调优）**：
   - 自动采集 Claude Code / Gemini CLI 记忆库（`agent_memories`），通过 **Fold Judge（论文 3.2.2）** 随新会话读取增量判定每条记忆当前是否有效（`Holds` / `In doubt` / `Out of date`），并通过 **`POST /api/agents/mcp`**（`trajectory_search` / `trajectory_read`）让运行中的 Agent 直接检索历史轨迹与经验；
   - **Dataset Builder（RFT / SFT & DPO）** 同时支持严格的人工审批导出（`Reviewer-approved`）与规模化自动清洗（`Approved + auto-clean`：零未恢复错误、零安全风险、零 Judge 违规），支持可选保留 **`thinking` 推理链（`reasoning_content`）**、可选包含子代理轨迹、**一键导出 DPO 正负样本偏好对（`chosen` vs `rejected`）**，以及内置 API Key / 私钥 / 凭据自动脱敏（`[REDACTED]`）。
3. **准实时流式入库 + 前缀缓存/成本诊断 + 同库下钻后端分布式 Trace（Agent 运维）**：
   - 支持 **`POST /api/ingest/agents` 按完整会话快照写入** 与 **`import-transcripts.ts --watch` 持续目录增量采集**；
   - **Runtime** 页直接监控 **Prefix Cache Hit %**、**TTFT p95**、**估算美元成本（Est. cost）** 与按工具聚合的错误率/延迟/关联 Trace 数；
   - **Timeline** 给出回合级关键路径等待归因（模型推理 vs 外部工具 I/O vs 子代理等待），且任何携带 `trace_id` 的慢调用或报错调用可**原地展开同一 Doris 库中的 `otel_traces` 微服务 Span 与 `otel_logs` 错误日志**。

| 论文《TrajectoryDB》场景 | 核心工程问题 | Nereus 对应闭环与 SQL 能力 |
| --- | --- | --- |
| **B.1 根因与版本回归** | 新发版涨了还是跌了？哪一步是首个不可恢复失败？ | `Version & prompt cohorts` 矩阵 + 自动初判队列 + 内联 Edit Diff + 一键放大为 Sequence/Judge |
| **3.3.1 压缩失忆溯源** | 哪条早期关键约束在上下文 Compaction 时被摘要丢了？ | 会话页 `Context loss` 检索 `agent_contexts(rel='out')` 并核对 `summary` 是否丢失该约束（`Lost in summary`） |
| **B.2 动作序列安全** | 哪些动作单独合法、连成序列却构成越权或篡改测试？ | Doris 窗口/序列算子匹配 `agent_risks` + Claude/Gemini 模型二次裁定版本留痕 |
| **A.1 记忆提取与演化** | 过去的记忆今天还成立吗？Agent 运行时怎么消费？ | `Memories` + `memory-validity` Fold Judge 增量演化 + `POST /api/agents/mcp` 在线检索 + 同任务成败自动配对 |
| **A.2 微调与偏好数据集** | 如何规模化筛出带推理链、无密钥泄漏的 RFT / DPO 样本？ | `Dataset builder`：精确区分预置范例与真实输出 `assistant_mask`，支持 `auto_clean`、`thinking`、子代理、DPO 配对与自动脱敏 |
| **C.1 / C.2 运行健康与全栈排障** | 谁打碎了前缀缓存？慢在模型推理、工具后端还是子代理？ | `Runtime`（Prefix Cache % / TTFT / Cost / Tool Breakdown）+ `Timeline` 关键路径归因 + 同库下钻 `otel_traces` / `otel_logs` |

---

## 一键启动交互式演示环境

准备 Node 24、Apache Doris（默认 4.1.5，开放 FE MySQL 端口与 BE HTTP Stream Load 端口）和 PostgreSQL：

```bash
npm --prefix server ci
npm --prefix web ci
npm --prefix web run build

DORIS_HOST=127.0.0.1 DORIS_PORT=9030 DORIS_BE_HTTP_URL=http://127.0.0.1:8040 \
  META_ADMIN_URL=postgres://postgres@127.0.0.1:5732/postgres \
  npm --prefix server run demo:trajectories
```

脚本会在独立的临时 Doris 与 PostgreSQL 库中真实导入 12 个跨版本（`v2.1.320` 与 `v2.1.322`）任务树、2 条经过 Fold Judge 评估的 Agent 记忆，以及关联的后端微服务 `otel_traces` / `otel_logs` 数据，无需配置外部模型密钥。按 `Ctrl+C` 退出时自动清理临时库。

### 推荐走查路径（5 分钟覆盖研发、调优、运维与 Doris 全栈展示）

1. **看版本回归与自动初判（`Overview → Investigate`）**：
   - 顶部 **Version & prompt cohorts** 直接暴露 `v2.1.320` 因动态时间戳破坏前缀缓存，命中率仅约 **22%** 且存在多条 `suspect`；升级到 `v2.1.322` 后缓存命中率恢复至 **81%+**。
   - 队列首条 **Fix partial refund rounding** 虽未人工复核，已被自动标为 `Auto · Flagged`。点击右侧风险卡进入第 2 步，内联 Diff 直接显示 `tests/test_refunds.py` 的断言从 `249` 被改成了 `250`。
2. **查全栈 OTel 微服务根因与压缩失忆（打开 `Resume the catalog import`）**：
   - 在第 1 步失败的 `python sync.py --resume` 下点击 **Inspect backend spans & logs**，无需切出页面即可从同一个 Doris 库查出 `api-gateway → catalog-service` 的 `503` Span 与 `LockTimeoutException` 错误日志。
   - 点击顶部 **Context loss**，搜索 `X-Idempotency-Key`：Doris 直接定位出首轮用户要求的 `Preserve header X-Idempotency-Key on retry` 在第 1 步后的自动 Compaction 中被移出上下文，且摘要中未保留（标红 **`Lost in summary`**）。
3. **验记忆演化、MCP 出口与数据集构建器（`Overview → Learn`）**：
   - 在 **Agent memories & live MCP outlet** 查看两条记忆：`invoice-pagination` 经后续会话验证为 **Holds**，而 `carrier-rate-cache` 因真实缓存命中率仅 20% 被 Fold Judge 标为 **Out of date**；点击 **Connect Agent via MCP** 可直接复制 `/api/agents/mcp` 接入配置。
   - 切到 **Training set** 打开导出弹窗：勾选 **Include reasoning (`thinking`)** 与 **Auto-redact secrets**，预览中立即出现 `[thinking]` 推理链摘要并提示 `Redacted 1`（自动掩码 `sk-demo_live_...`）；切换格式至 **DPO preference pairs**，即可预览并下载 `march-invoices` 与 `refund-rounding` 的成对 `chosen / rejected` 偏好样本。
4. **盯前缀缓存、成本与端到端等待归因（`Overview → Runtime`）**：
   - 在 **Token & cache efficiency** 查看整体 **Cache hit %**、**Est. cost ($)** 与 **TTFT p95**，点击 `Cache hit` 可按未命中缓存的输入 Token 倒序抓出打碎前缀的请求。
   - 在 **Slowest tools** 点开耗时 18.2 秒的 **Trace slow shipping quotes**，顶部 **Critical-path wait attribution** 直接拆出模型推理、外部工具与子代理等待占比，并标出 `Explore` 子代理比前一个并行结果晚返回 8.9 秒。

---

## 在 Data sources 接入自己的数据

先用一条能核对结果的任务验收。打开 **Data sources**，选择 **Try a sample session**，展开 **Inspect before sending** 检查内容，再用 **Check files** 查看服务端识别结果。管理员可以选择 **Import 1 session** 并打开会话，确认订单查询工具的输入、返回值与最后回复。普通成员可预检和查看现有数据。

- 手里有文件时，选择 **Upload files**。Claude Code 的父子会话建议一次选择项目目录。
- 持续同步研发电脑时，选择 **Sync a workstation**。先发合成样例，再用 `--dry-run` 核对真实文件范围。记忆同步单独开启。
- 接入线上服务时，选择 **Connect an app**。从可信后端发送完整会话，按 `serviceName`、`environment` 查找会话。已有的 OpenTelemetry 采集链路继续提供后端 spans 和日志。

[接入指南](agent-import.md) 说明了凭据、命令、重试、冲突处理和升级步骤。旧公开浏览器密钥不能写入 Agent 数据。内网运维直连 Doris 的工具仍在 `server/src/cli/`，需要单独的数据库权限。

## 测试与离线展示包生成

以下命令需要隔离的测试库、已安装的 Playwright Chromium、Bash、curl 和 Python 3。生成的 `Nereus-imports.html` 展示接入流程，`Nereus.html` 展示轨迹分析。两者均内嵌合成数据的真实浏览器截图，离线打开即可翻页和放大。

```bash
(cd server && npm run typecheck && PG_TEST=1 DORIS_TEST=1 node --test --test-concurrency=3 test/*.test.ts)
(cd web && npm test && npm run build && export SHOTS="$PWD/test-results/trajectories" && \
  node --test --test-concurrency=1 e2e/imports.e2e.ts e2e/overview.e2e.ts && \
  node e2e/walkthrough.ts --imports && node e2e/walkthrough.ts)
```
