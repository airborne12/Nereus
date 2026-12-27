# Nereus 设计规范

适用于 `web/` 的所有页面。数值只在 [web/design/tokens.css](web/design/tokens.css) 里定义一次，本文说明怎么用、为什么这样选。

## 1. 定位

**Nereus 是给 Agent 研发、调优和运维工程师用的调查台：从一个异常追到能证明它的那一步。**

名字来自希腊神话里的海中老人，抓住他不放就能问出真话。界面也按这个意思取舍：结论要能点到证据，证据要能点到原始记录和 SQL。

| 项 | 取舍 |
| --- | --- |
| 用户 | 每天长时间盯着它看的工程师，要快速扫读、比较数字、来回跳转 |
| 首要任务 | 找到异常、比较两次运行、定位到具体的步骤或 span |
| 不是什么 | 不是汇报用的大屏，不是营销页面，也不是聊天工具 |
| 密度 | 高。32px 的行，12px 的数据，先保证一屏能看到足够多的行 |
| 主题 | 浅色和深色同等对待，每个颜色都有两个取值 |
| 设备 | 以桌面为主。手机上能看告警、看会话、做评审 |
| 语气 | 安静。页面上最显眼的应该是异常数据，不是界面本身 |

## 2. 选型：IBM Carbon

**所有数值只来自 Carbon。** 其他五套只借用原则。它们的断点和间距互相冲突，混用会破坏对齐。

选它的理由：它的 productive 字体集专为高密度产品界面设计；24 到 48px 的行高与控件高度正好覆盖日志、表格和表单；间距、尺寸、颜色都有公开的源码值；cool gray 与 Nereus 原来的灰色几乎一致，换过来观感不变。

| 借用自 | 原则 |
| --- | --- |
| Ant Design | 数字右对齐；表格里的时间、状态、操作不换行 |
| Atlassian | 小、中、大三段间距的分工 |
| Material 3 | 单栏变双栏的规则 |
| Fluent 2 | 用留白分组，少用线 |
| Apple HIG | 小字对比度至少 4.5:1；手机点击区域默认 44px，下限 28px |

## 3. 品牌色

**深海青，Carbon teal 60 `#007d79`。** 悬停用 teal 70 `#005d5d`，深色主题的链接和焦点用 teal 30 `#3ddbd9`。

它呼应海神的名字，也避开了这个领域最拥挤的蓝色。下表的 ΔE 是与 teal 60 的色差（OKLab × 100），越大越容易区分：

| 产品 | 颜色 | 与原来的蓝 `#2f6fdb` | 与 teal 60 |
| --- | --- | --- | --- |
| Grafana 操作色 | `#3871dc` | 1 | 17 |
| SigNoz | `#4e74f8` | 6 | 21 |
| Langfuse | `#4f46e5` | 9 | 24 |
| 日志级别 info（现在的取值） | `#0f62fe` | 7 | 23 |

原来的蓝与 Grafana 的操作色几乎相同，又和日志的 info 蓝、图表第一个系列撞色：看到蓝色分不清是能点、是 info，还是一条数据线。其他几家里 ClickStack 是黄色 `#faff69`，Grafana 的标志是橙色。Apache Doris 是绿色 `#11a679`，与 teal 60 的色差是 13，两者放在一起像同一家族，又不会认错。

代价是 teal 离成功状态的绿色较近（ΔE 10），所以有两条硬规则：

- 品牌色只表示三件事：能按、被选中、有焦点。**不表示成功或健康。**
- 状态永远是圆点或图标加文字，不只靠颜色。

**换品牌色**：只改 `tokens.css` 里的 `--color-action`、`--color-action-hover`、`--color-link`、`--color-focus`、`--color-selected`，再跑一次第 12 节的检查。

## 4. 颜色

- 只用 `--color-*`。每个颜色已包含浅色和深色取值。
- 日志级别、span 状态的颜色由 [web/src/lib/colors.ts](web/src/lib/colors.ts) 统一给出，同一个级别在所有图表里是同一个颜色。
- 图表系列按 `--color-series-1` 到 `8` 的顺序取，不跳着用。顺序经过色盲区分度检查，两种主题都通过。
- **数据颜色不用来写字。** 名称用正文颜色，前面放一个色块。
- 轨迹里的角色固定：模型 `--color-model`（紫），工具 `--color-tool`（青蓝），子 Agent `--color-subagent`（洋红）。
- 次要文字用 `--color-text-secondary`。不要用更浅的灰，也不要用 `opacity` 调淡要读的文字。

## 5. 布局与断点

| 起始宽度 | 导航 | 内容 |
| --- | --- | --- |
| 320px | 48px 图标栏 | 单栏；筛选面板收起；控件高 48px |
| 42rem (672px) | 48px 图标栏 | 筛选面板出现；控件高 32px |
| 66rem (1056px) | 224px 导航 | 列表和详情并排 |
| 82rem (1312px) | 224px | 显示次要列 |

- 更宽的屏幕上表格继续变宽，文字和表单不变宽（`--layout-text`、`--layout-page`）。
- 页面左右边距在所有宽度下都是 `--page-inset`（16px）。标题、工具栏、筛选栏、表格首列共用这条线。这是 Carbon 在 md 到 xlg 的页边距。
- 列表页是白底，表格铺满到边缘，首列文字对齐 `--page-inset`。
- 仪表盘用 12 列，因为图块的位置按 12 列存在数据库里。
- 媒体查询写 `@media (width >= 66rem)`，照抄上表的 rem 值。窄容器里的表格用 `@container`。
- 表格变窄时先隐藏次要列，隐藏的内容要能在详情里看到。不要缩小字号。
- 页面不能横向滚动。必须横向滚动的内容放在自己的滚动容器里。

## 6. 间距

| token | px | 用途 |
| --- | --- | --- |
| `--spacing-01` `02` `03` | 2, 4, 8 | 组件内部：图标与文字、标签与输入框、相邻按钮 |
| `--spacing-04` `05` `06` | 12, 16, 24 | 组件之间：面板内边距、筛选栏到表格、相邻字段组 |
| `--spacing-07` `08` `09` | 32, 40, 48 | 区块之间 |
| `--spacing-10` 到 `13` | 64 到 160 | 很少用到 |

- 里面的间距不能大于外面的间距。标题离自己的内容要比离上一个区块近。
- 间距由父容器的 `gap` 控制。
- 分组先用留白，不够再用底色，最后才用线。不要在面板里再套面板。

## 7. 组件尺寸

| 对象 | token | 桌面 | 手机 |
| --- | --- | --- | --- |
| 按钮、输入框、下拉框 | `--control-height` | 32 | 48 |
| 工具栏里的次要按钮、图标按钮、标签 | `--control-height-compact` | 24 | 32 |
| 表格行 | `--row-height` | 32 | 48 |
| 日志等高密度行 | `--row-height-dense` | 24 | 32 |

- 同一行的控件用同一种高度。
- 主要操作用 `--control-height`，手机上才有 48px。次要操作可以用紧凑高度。
- 点击区域下限：手机 28px，桌面 24px。
- 勾选框要包在 `<label>` 里，整个标签都能点。
- 按钮文字不换行。放不下时先缩短文字。
- 图标用 16px（`--icon-sm`）。
- 圆角：控件 4px，面板和弹窗 8px，圆点和头像用 `--radius-full`。
- 1px 和 2px 的边框、分隔线可以直接写。

## 8. 文字

**要读的用 14px，要扫的用 12px，中间没有别的字号。**

| 角色 | token | 字号 / 行高 |
| --- | --- | --- |
| 页面标题 h1，每页一个 | `--type-page` | 20 / 28，手机 16 / 24 |
| 面板、弹窗标题 | `--type-heading-01` | 14 / 20 加粗 |
| 对话、说明、表单 | `--type-body` | 14 / 20 |
| 按钮、导航、单行文字 | `--type-body-compact` | 14 / 18 |
| 表格、图例、时间等扫读的数据 | `--type-label` | 12 / 16 |
| 日志、ID、SQL、代码 | `--type-code` | 12 / 16 |
| 图块上的单个大数字 | `--type-figure` | 28 / 36 |
| 手机上的输入框 | `--control-type` | 16 / 24，避免 iOS 自动放大 |

- 写 `font: var(--type-label)`，不要单独写 `font-size` 或 `line-height`。字重只用 400 和 600。
- 小号大写标题加 `letter-spacing: var(--tracking-caps)`。
- 页面放不下可见标题时，用 `.sr-only` 的 h1。弹窗标题是 h2，弹窗里的小标题是 h3。
- 文字列的宽度用 `ch`，整段文字不超过 `--layout-text`。

## 9. 层级与对齐

- 先用位置和留白区分主次，再用字号和字重，最后才用颜色。
- 每个视图最多一个实心主按钮。取消、清空、返回都不是主操作。弹窗的操作放在右下角，主按钮在最右。
- 左边缘要么完全对齐，要么明显缩进，不要差 1 到 3px。
- 文字左对齐。需要比较的数字右对齐，表头跟随列对齐：列配置写 `num`，或加 `.num` 类。
- 省略的文字要有 `title` 或展开方式。

## 10. 状态与证据

- 每个数字都应该能点到它对应的列表，每条结论都应该能点到那一步。
- 生成的 SQL 随时可看，入口固定在页面右上角。
- 空状态说明原因和下一步，不只写"没有数据"。
- 加载时保留已有内容，不要整页闪白。

## 11. 例外

- 确实需要原始数值时，在同一行或上一行写 `design-ignore: 理由`。没有理由不生效。
- 渲染结果不受控时，在外层加 `data-design-ignore="理由"`，渲染检查会跳过它。
- 需要新 token 时，加到 `web/design/tokens.css` 并在本文说明用途。

现有例外：

| 位置 | 理由 |
| --- | --- |
| Runtime 页的直方图柱子 | 柱宽等于时间片宽度，窄屏上会小于 24px；上方的时间选择器能做同样的事 |
| 分段按钮的 `margin-left: -1px` | 相邻按钮共用一条边框 |
| 搜索结果表的 20rem 容器断点 | 只有 320px 的手机放不下状态列，其他手机放得下 |
| 浏览器会话回放 | 录制的页面画在白底上，不随主题变化 |

## 12. 检查

```bash
cd web
npm run design:lint     # 有没有写死的数值，约 1 秒
npm run design:check    # 渲染各页面并截图，浅色和深色、手机和桌面
npm run design:check -- /alerts --widths 390,672,1312   # 只看一页
```

`design:check` 默认启动一个临时演示环境，需要 Doris 和 PostgreSQL，与浏览器测试相同。已有服务在运行时，设 `NEREUS_URL`、`NEREUS_EMAIL`、`NEREUS_PASSWORD` 直接检查它。截图在 `.design-check/`。

完整流程见 [frontend-design-spec](.claude/skills/frontend-design-spec/SKILL.md)：读规范、改页面、两个检查、逐张看截图、修到通过。用 Claude Code 修改 `web/src` 时，静态检查会在每次保存后自动运行。

## 13. 来源

2026-12-26 读取。

- Carbon：[间距](https://carbondesignsystem.com/elements/spacing/overview/)、[2x 栅格](https://carbondesignsystem.com/elements/2x-grid/overview/)、[字体](https://carbondesignsystem.com/elements/typography/type-sets/)、[表格](https://carbondesignsystem.com/components/data-table/style/)。数值取自 `@carbon/layout` 11.65.0、`@carbon/type` 11.73.0、`@carbon/themes` 11.88.0 和 `@carbon/colors`。
- 其他：[Ant Design](https://ant.design/docs/spec/data-display)、[Atlassian](https://atlassian.design/foundations/spacing)、[Fluent 2](https://fluent2.microsoft.design/layout)、[Material 3](https://m3.material.io/foundations/layout/breakpoints/overview)、[Apple HIG](https://developer.apple.com/design/human-interface-guidelines/accessibility)。
- 同类产品的颜色读自各自的官方开源仓库：Grafana、SigNoz、Langfuse、ClickStack (HyperDX)、Arize Phoenix、Apache Doris 官网。

与 Carbon 不同的地方：

- 圆角：Carbon 组件多为直角，这里控件用 4px、面板用 8px，数值取自它的圆角刻度。
- 字距：Carbon 给小字号加的字距是为 IBM Plex 设计的，这里不加。
- 页边距：Carbon 在 1584px 以上用 24px，这里固定 16px，让表格、标题和工具栏在任何宽度都对齐。
