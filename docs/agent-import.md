# 把第一条 Agent 会话送进 Nereus

从左侧 **Data sources** 进入，也可以在 Overview、Sessions 或 Memories 点 **Import**。先选一条自己知道结果的任务。导入后检查用户问题、工具输入和返回值、最终回复是否符合预期。即使任务执行失败，完整记录下失败经过也算接入成功。

| 手里的数据 | 选择 | 首次验收 |
| --- | --- | --- |
| 一份导出的 JSON 或 JSONL，或一个 Claude 项目目录 | **Upload files** | 本地检查脱敏结果，核对事件与分支，确认后打开会话 |
| 在研发电脑上持续产生的 Claude Code、Codex 或 Gemini 记录 | **Sync a workstation** | 下载独立客户端，用合成样例验证写入，再核对文件清单 |
| 已有后端服务，能拿到每次运行的对话和工具调用 | **Connect an app** | 运行页面生成的 curl、Python 或 Node.js 样例，再换成自己的请求 |

**先体验，不用交出工作记录。** 空工作区首页点 **Preview sample**。有数据的工作区在 **Upload files** 点 **Try a sample session**。展开 **Inspect before sending**，查看订单 1042 的合成对话。点 **Check files** 后服务端只做校验。管理员再点 **Import 1 session → Open session**，应该能找到 `lookup_order` 的调用和回复。普通成员可以预检和阅读已有会话。三条接入路径使用同一个含四条消息的样例。样例写入后会参与统计，默认服务名为 `nereus-example`，会话标题带 `Sample`。建议在测试环境验收。

## 选择可信的接入方式

- 登录用户的权限在服务端检查。管理员可落库、管理密钥和确认替换。成员可以从浏览器预检。拿到专用 Agent 密钥的程序可以独立写入，请只给需要上报的后端或工作站。
- 每个发送端分别创建一把 **Agent** 密钥，例如 `orders · staging`。密钥以 `nereus_agent_` 开头，创建时保存到密钥管理器。它不能读取会话详情、导入历史或管理账户。公开网页用的 `nereus_ingest_` 密钥只接收浏览器 SDK 数据。
- 远程接入使用 HTTPS。不要把密钥放进聊天、前端脚本、URL、命令行参数或代码仓库。共用展示环境只用合成数据。默认脱敏覆盖常见密钥、口令字段、Bearer 令牌、嵌套工具参数等，仍可能遗漏个人信息、业务机密和非标准凭据。
- **Team settings → Ingestion keys → Rotate** 会立即使旧密钥失效，保留该写入方更新原会话和记忆的权限。提前安排客户端切换时间。在 **Revoke** 后新建的密钥拥有独立身份。环境名用于筛选，同一团队的成员仍可阅读不同环境的轨迹。

## 从文件开始

1. 如需按服务和环境排查，先展开 **Import options**，填写 **Service** 和 **Environment**。这两个标签应用于本批文件。选择文件或拖入多个文件。导入 Claude Code 父子会话时优先用 **Choose folder** 选原始项目目录。保留 `<session>.jsonl`、`<session>/subagents/agent-*.jsonl` 和可选的同名 `.meta.json`。单独选择同名子代理时，浏览器可能无法识别其父会话。
2. 显示 **On device** 时文件仍在本机。可以展开各文件的 **Inspect before sending**，切换主会话与子代理，检查实际将发送的文本。对混入的无关文件、编码问题、错误行和找不到父会话的文件，按行移除或修复重选。
3. 点 **Check files** 才会把通过本地检查的内容发送给服务器解析。核对标题、会话 ID、时间、消息数、事件数、分支数与脱敏数。这一步不会保存会话。
4. 只勾选要保存的会话。**Already imported** 可以直接打开。**ID in use** 需要先看当前版本，确认后单独选择替换。替换覆盖整棵树，旧版本评审保留在历史中，不能继续作为新版本的训练批准。
5. 写入途中可以选择 **Stop after current file**。如果网络中断，页面会尝试按请求查回执，已经确认的会话无需重发。**Unconfirmed** 表示没有查到结果。**Retry uploads** 只重试失败或待确认的项目。扫描失败时，已保存的会话仍可打开，点 **Run risk scan** 单独重试。离开页面会清空本地待导入队列。返回后按接收时间在 **Recent activity** 查已保存的会话。

支持 UTF-8 编码的 Claude Code JSONL、Codex CLI JSONL、Gemini CLI JSON、OpenAI / ChatML 对话和 Nereus 中立格式。每个主文件表示一条会话。浏览器每批最多选 512 个文件、512 MiB 的源文件，本地待预览内容合计最多 128 MiB。大目录建议用 CLI 分批同步。

### 导入一份很长的会话

- 直接选主文件，包含 Claude Code 子代理时选原项目文件夹。对于超过 32 MiB 的 Claude Code 或 Codex JSONL 会话树，浏览器和 CLI 会逐行检查原文件，再在本机整理。CLI 每棵树最多读取 512 MiB，单行最多 64 MiB。浏览器可用 **Cancel reading** 取消本轮选择。检查失败时不会保存半条会话。
- 本地整理保留用户与助手消息、工具调用及返回、用量、压缩事件、子代理及可解析的请求引用。会跳过重复的工具输出、界面事件、历史副本和不用于展示的二进制内容。截图与文档可显示为类型占位符。请保留原始文件供日后核对。浏览器显示原始大小和整理后的文本大小，**Inspect before sending** 展示待发送内容。常见凭据掩码无法覆盖所有敏感信息。
- 浏览器会在支持时为大请求启用 gzip。每个请求仍须满足传输不超过 32 MiB、解压后不超过 64 MiB 的限制，外层 JSON 编码也计入。分批选择文件只影响批次大小。单条会话仍然超限时请保留源文件，勿在任意行切断父子关系和工具返回。
- Claude Code 的空请求消息会占用上下文位置。缺失引用时上下文可能只有部分可还原。Codex 没有请求上下文日志时，页面标注为推断。**Check files** 会提示缺少返回的调用和没有匹配调用的返回。Codex 的一次工具调用可能运行多条命令，导入提示单独列出命令失败数。工具失败数取自外层工具结果，两者可能不同。
- 在 Codex 会话页点 **failed commands**，可依次查看出现命令失败的对话轮次。每轮按相邻用户输入间记录的命令完成事件统计，包含中途恢复的任务。没有外层调用 ID 时，无法把失败归到某个工具。首条用户输入前的失败只在导入时提示。

## 从研发电脑同步

在 **Sync a workstation** 选择环境并创建密钥。页面会生成带当前服务器地址和本次接入标识的命令。需要 Node.js 20 或更高版本，无需克隆仓库、安装 npm 依赖或接触数据库。按页面复制时保持标签页打开，观察右侧状态。以下独立示例的结果可在 **Recent activity** 找到。

```bash
# Bash 或 Zsh。换成自己的可信服务器地址。
export NEREUS_URL='https://nereus.example.com'
curl -fsS "$NEREUS_URL/sdk/nereus-ship.mjs" -o nereus-ship.mjs
node nereus-ship.mjs --help
printf 'Agent key: ' && read -rs NEREUS_INGEST_KEY && export NEREUS_INGEST_KEY && printf '\n'
node nereus-ship.mjs --check
node nereus-ship.mjs --sample --environment development
```

`--check` 检查身份和表是否可访问，不读取本地轨迹。`--sample` 实际写入一条合成会话并打印链接。点 `lookup_order`，核对订单号 1042 和工具返回的派送状态。它们均可单独运行。首次尝试可以只给出一个主文件的路径，CLI 会自动带上同一目录树中的 Claude Code 子代理。

```bash
node nereus-ship.mjs --dry-run "/path/to/session.jsonl"
node nereus-ship.mjs --environment development "/path/to/session.jsonl"
```

需要持续同步时再扩大范围。

```bash
node nereus-ship.mjs --source codex --since 24h --dry-run
node nereus-ship.mjs --source codex --since 24h --environment development --limit 1
node nereus-ship.mjs --source codex --since 24h --environment development --watch 30
```

- `--dry-run` 完全离线，展示候选文件、子代理数、源文件大小、脱敏次数和预计请求大小。`compact JSONL` 代表已在本机整理。它无法知道服务器已收到了哪些版本。正式上报先批量核对游标，`--limit` 限制每轮尝试的变更会话数，最新修改的排在前面。`--watch 30` 每 30 秒执行一轮，按 Ctrl+C 退出。
- `--source claude` 扫描 `~/.claude/projects/`，`--source codex` 扫描 `~/.codex/sessions/`，`--source gemini` 扫描 `~/.gemini/tmp/*/chats/`。若只想发一个项目，直接传单个文件或目录路径替代 `--source`。`--auto` 显式选择全部三个客户端。`--hook` 单独从标准输入读取含 `transcript_path` 的 JSON 事件。
- 默认开启本地脱敏、gzip 和风险扫描。父文件、子代理或其元数据有变化时同步整棵树。相同密钥会更新自己之前同步的会话。`--force` 重新检查游标匹配的内容，也不能接管其他写入方的会话。
- **记忆单独授权**。在页面勾选 **Include memory stores**，或在 `--source claude`、`--source gemini` 或 `--auto` 后显式加 `--memories`。从 Memories 跳转也需勾选授权。先加 `--dry-run` 核对范围。它会上报所选客户端全部项目的完整快照，独立于轨迹的 `--since` 和 `--limit`。Claude 采集项目 `memory/*.md` 条目，跳过索引 `MEMORY.md`。Gemini 从全局 `GEMINI.md` 读取新增记忆段落。默认所有者为 `user@host`，可用 `--owner` 更换显示前缀。项目名也会进入作用域。
- 同一密钥、客户端、作用域内，本次快照缺少的旧条目可能被标记移除。客户端会跳过缺失的存储目录，HTTP 空快照必须显式传 `confirmEmpty: true`。不同 Agent 密钥使用各自的记忆作用域。轮换保留原作用域。
- 命令完成后可用 `unset NEREUS_INGEST_KEY` 清除当前终端变量。长驻进程从所在系统的机密配置加载变量。仓库内的 `npm --prefix server run ship -- …` 使用相同客户端逻辑。

## 从应用后端上报

在 **Connect an app** 直接复制带有当前环境和 `setupId` 的示例。在 **Sample received** 打开会话，检查订单号、`lookup_order` 的返回值和最终回复。改接应用时替换示例 ID、标题、服务名和消息。每次运行结束后提交一份完整快照。应用应在任务执行之外处理重试，并在源端先移除无权收集的字段。运行下面的例子前，按上节设置地址和环境变量，密钥只通过标准输入提供给 curl。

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

成功响应包含 `ok`、`status`、`session`、`revision`、`messages`、`events`、`branches`、`risks` 和 `warnings`。首次接收应为 `imported`，原样重试应为 `unchanged`。请检查 HTTP 状态和响应中的 `ok`。在 **Sessions** 按服务、环境或运行时筛选，在 **Open session** 核对模型回复和工具调用。

- 一个请求只选择 `messages`、`raw`、`jsonl`、`lines` 或 `branches` 中的一种。`raw` 是文件文本。`format` 默认 `auto`，可选 `claude-jsonl`、`codex-jsonl`、`gemini-json`、`openai-json` 或 `neutral`。中立格式的结构定义见 [CaptureRecord 与 SessionRecord](../server/src/semantics/trajectory/model.ts)。
- 为每次运行分配稳定且全局唯一的 `sessionId`，重试时复用。限 1 至 128 个 ASCII 字母、数字、点、横线、下划线或冒号。避免路径、密钥和个人信息。建议包含环境和服务前缀。时间用带时区的 ISO 8601 字符串。提供 `startTime`、消息的 `timestamp`、`model` 和 `usage` 能提高耗时、成本分析的可信度。缺少时间时页面会提示，接收时间不能代表真实运行时间。
- 在助手消息或工具调用中保留真实 `trace_id`。后端 spans 和日志继续由 OpenTelemetry Collector 写入同一 Doris 库。这里接收会话 JSON，不能直接把 OTLP exporter 的地址指到会话接口。
- `POST /api/ingest/agents/validate` 使用同一份负载进行试算，返回 `new`、`unchanged` 或 `conflict`。若必须修订已有快照，先确认 `replaceable`，再在原请求加上 `force: true` 和 `expectedRevision`，值取自预检的 `currentRevision`。期间有其他写入会返回 409。禁止用无条件覆盖处理重试。
- `POST /api/ingest/agents/check` 接收 `{"cursors":{"session-id":"local-version"}}`，每批最多 2,000 个游标。`POST /api/ingest/agents/verify` 用 `{}` 验证访问。`POST /api/ingest/agents/memories` 接收 `stores` 数组，各项含 `agent`、`scope` 和 `files`，文件含 `path`、`content` 与可选 `mtimeMs`。快照按存储分别写入，遇到 `ok: false` 时核对 `failed` 和 `held`。

## 排查收不到数据

**Connection status** 只展示当前页面生成的 `setupId`、接入方式和环境对应的请求。**Access verified** 表示密钥和基础表检查通过。**Sample received** 或 **Session received** 表示服务器已接收会话，可以直接打开。页面定时检查约 10 分钟，之后可点刷新。重新打开页面会生成新的接入标识。

**Recent activity** 按服务端接收时间显示最近 30 天内符合条件的最新 50 条记录。可按来源或 **Needs attention** 筛选。管理员还可选择指定 Agent 密钥，确认最近一次收到会话的时间。接入记录保留来源、环境、会话 ID、计数和错误分类等信息，不写入会话正文、文件路径、密钥值和原始异常。拒绝认证的请求不会出现在团队记录中。`GET /api/agents/imports` 使用登录账户或用户 API 密钥，可传 `channel`、`environment`、`setupId`、`attention=1` 或管理员专用的 `keyId`。

| 看到什么 | 如何处理 |
| --- | --- |
| 认证失败，HTTP 401 或 403 | 核对目标服务、密钥种类与是否已轮换。浏览器写入需要管理员权限 |
| 文件有问题，HTTP 400 或 415 | 核对 UTF-8、错误行、请求体结构和 `Content-Type: application/json`。使用 gzip 时加 `Content-Encoding: gzip` |
| 同 ID 冲突或正在写入，HTTP 409 | 先重新预检，核对写入方和最新版本。不同任务使用新 ID |
| 请求过大，HTTP 413 | 线上请求最多 32 MiB，gzip 解压后最多 64 MiB。检查反向代理限制，按完整会话拆批 |
| 超时、HTTP 429 或 5xx | 保留本地原件，按原 ID 和内容有限次退避重试。若持续失败，检查服务账户权限、暂存表和 BE HTTP 可达性 |
| 已保存但扫描失败 | 本次写入已经完成。重发同一请求或点 **Run risk scan**，无需替换会话 |
| 上传成功却在 Overview 看不到 | 在 Recent activity 打开会话。Overview 按任务的最后活动时间筛选，历史文件可能早于当前窗口。工作区为空时页面会引导添加数据 |
| 客户端显示成功，收件历史缺失 | 查看响应里的 `recorded` 与 `warnings`，通过会话链接核对实际写入。收件历史暂时不可用不会撤销已提交的会话 |

## 升级与验收

1. 暂停旧版本写入程序。先按[升级说明](../schema/upgrades/README.md)在目标库创建五张 `agent_import_*` 暂存表，并核对它们与对应正式表的列顺序和类型。按 [README](../README.md#security) 授权，配置 API 的 `DORIS_BE_HTTP_URL` 和 PostgreSQL。暂存表与正式表按同等敏感程度保护。
2. 启动新 API。服务自动执行 [PostgreSQL 迁移 007](../server/migrations/007_agent_imports.sql)。旧的 `nereus_ingest_` 可能已被嵌入公开页面，继续仅供浏览器 SDK 使用。曾拿它上传轨迹的发送端需要重新创建私有 Agent 密钥，更新变量并下载新版 CLI。历史会话可读，旧写入方的 ID 不会自动转让。需要修订旧会话时由管理员核对后显式确认替换。
3. 用 `--check` 检查访问，用 `--sample` 检查真实写入。验证同一合成会话连续发两次只有一份，修改消息后会提示冲突。选一个历史会话，核对工具结果、分支、敏感字段和会话开始时间。记忆同步另选测试作用域。
4. 在代理配置 HTTPS、请求大小和并发限制。服务先把每棵树分批写进暂存表，再在一个 [Doris DML 事务](https://doris.apache.org/docs/4.x/data-operate/transaction/) 内检查行数、替换和清理。每棵会话树独立提交。崩溃后残留的暂存行会在对应表后续写入时清理超过一天的批次。定期检查低频表和保留策略，避免长期残留。
5. 轨迹、评审、记忆和接入记录的保存周期各自独立。接入记录在查询时限定 30 天，后续写入触发过期清理。生产上线前按团队要求验证个人信息处理、备份、恢复和实际流量。切勿让旧版直连程序和新版客户端同时更新同一会话。

## 为什么分三条路径

[Elastic 的文件导入](https://www.elastic.co/docs/manage-data/ingest/upload-data-files)把文件检查放在导入确认之前。Nereus 进一步把第一步放在本机，让客户能看到即将发送的内容。[Grafana 的数据源配置](https://grafana.com/docs/learning-paths/grafana-cloud-onboarding/install-data-source/)提供独立的连接检查，[Langfuse 的首条 Trace 指南](https://langfuse.com/docs/observability/get-started)引导用户实际发送并查看记录。这两次验证分别回答“凭据能不能用”和“能不能用这批数据排查问题”。

[Datadog 的集成指引](https://docs.datadoghq.com/getting_started/integrations/)把安装步骤和数据是否到达联系起来。[Langfuse 的环境标记](https://langfuse.com/docs/observability/features/environments)便于区分同一产品的不同运行环境。因此，Nereus 同时保留了本次接入状态、跨接入的接收历史，以及按服务和环境检索实际会话的入口。
