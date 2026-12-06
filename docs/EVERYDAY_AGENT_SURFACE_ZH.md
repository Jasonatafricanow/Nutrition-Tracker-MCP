# Nutrition Tracker — 日常 Agent 功能收缩（v5.5）

## 决策

这次不是「把几十个 MCP 工具包装成两个」：v5.4 已经只有两个默认工具，
但 `nutrition_query` 仍有 12 个 `view`，`nutrition_execute` 仍有 18 个 `operation`。

本轮从真实用户任务出发，缩短**普通生活记录模式**可以调用的业务意图。
保留原始引擎，因为数据库模型、审计、幂等、照片预览/确认和专业视图已经有既有消费者。

| 层级 | v5.4 默认 | v5.5 默认 everyday | 兼容方式 |
| --- | --- | --- | --- |
| MCP 工具个数 | 2 | 2 | `MCP_TOOL_SURFACE=compact` |
| 查询意图 | 12 | **3** | `MCP_TOOL_SURFACE=compact` |
| 写入意图 | 18 | **5** | `MCP_TOOL_SURFACE=compact` |
| 原引擎工具定义 | 28 | 28（未删） | `MCP_TOOL_SURFACE=full` |
| 数据库迁移 | 无 | **不需要** | 引擎/数据原封不动 |

默认使用 `MCP_TOOL_SURFACE=everyday`。迁移中已使用旧 `nutrition_query`/`nutrition_execute` 操作名的 Agent，可临时设置 `MCP_TOOL_SURFACE=compact`，之后更新其 Agent Prompt。
`full` 是原有低层工具，主要留给专业操作与回归，不要普通对话默认开启。

## 三种读取

1. `nutrition_query({view:"summary",period:"today",memberId?})`：今天的个人/家庭营养与健康概况。
   `focus:"food"|"health"|"daily"` 选择关注点，防止信息泛滥。
2. `nutrition_query({view:"summary",period:"7d"|"30d",memberId?})`：保留现有专业报告计算，
   **仅统计有数据的日期**，绝不将缺测当成零。家庭模式指定具体成员。
3. `nutrition_query({view:"meals",memberId?,date?})`：准确定位历史餐食，用于纠错。
4. `nutrition_query({view:"foods",memberId?,queries:["米饭","鸡胸"]})`：
   每次可批量查 1–6 个**本地食材**，不能虚构 `foodId`。

上面虽然有四种示例，但只对应三个 `view`：`summary` / `meals` / `foods`。

`barcode`、`family_recipes`、`templates`、`nutrition_detail`、
`health_history` 及 `capabilities` 均不进入 everyday 查询目录；
在 `compact` 专业兼容模式依然能调用。照片预览在写入的 `photo_stage` 结果中返回，不需要额外读工具。

## 五种写入

1. **`meal`**：统一文本估算和严格称量的用户意图。
   默认 `source:"text"` → 原有 `log_estimated_meal`，如用户明确提供称重与核验食材 ID，
   使用 `source:"measured"` → 原有 `log_meal_items`。原始 provenance、幂等和原子交易不变。
   禁止 `source:"photo"`。
2. **`correct`**：按 `foodName` 修正最近无歧义餐食；或按 `mealId+expectedRevision`
   修改指定历史记录。继续保留版本审计；不唯一时拒绝，不猜。
3. **`health`**：体重、睡眠等人工报数送原 `log_morning_checkin`；
   有 `kind` 的家庭血压/症状等交由已有 `health_observation`。
   设备自动同步仍用原 Webhook，不让 Agent 逐条转发。
4. **`photo_stage`**：视觉 Agent 完成来源标注的食品种类和份量估计，
   仅暂存草稿并返回简短预览，不入账。
5. **`photo_confirm`**：只有用户确认了预览，才能传入当前 `draftId`、
   `confirmationEvidence`、`requestId` 和全部决策原子入账。

以下不再占用普通 Agent 的操作枚举：
`template_save` / `template_log` / `supplement` / `plan` / `profile` /
`intake_complete` / `food_add` / `acknowledge` / `photo_discard` / `advanced`，
以及单独的 `meal`/`quick_meal`、`correction`/`recent_correction` 分歧。

这不是删除数据功能：Dashboard、旧模式和底层原引擎保持可用。
未来只有真实使用指标和明确产品需求支持时才删除引擎实现，避免破坏资料与升级链。

## 验收边界

保留接口契约与回归测试，重点验证：默认 3 查 / 5 写的真实 MCP 枚举、
`compact` 和 `full` 的兼容、来源与食材 ID 校验、照片确认前不可入账、
请求幂等、历史修订审计、家庭成员归属和缺失记录不按零计。

**功能收缩是架构与产品边界决策，不额外开展 Token/成功率 A/B 评测。**
如果后续出现实际调用错误，直接按错误案例修正标准契约或确定性路由。

**产品边界：**普通家庭/个人长期低摩擦生活观察。专业训练、补剂、
外部食材入库、TDEE 校准是主动选用的专业功能，而不是默认 Agent 每次必须掌握的行为。

## 功能包回收（2026-12-06）

v5.5 之后，11-15 到 11-23 陆续加了菜谱/计划、食品库、冰箱、菜单、菜谱库、药箱、症状时间线、运动，
日常面从 3 查 5 写涨回 **13 查 16 写**（展开 action 后约 33 个动作），两个工具的说明从约 6k 字符涨到约 12k，
工作流 Prompt 约 10k；只开 kitchen 范围的远程机器人也会收到药箱和照片的说明。每个功能单独看都有真实需求，
但**每轮对话都要为全部功能付费**，正好是 v5.5 想避免的情况。

处理方式与 v5.5 一致：不删引擎、不删数据，只收缩 Agent **看得到**的部分。

| | 加功能包前 | 默认（core） | `all` |
| --- | --- | --- | --- |
| 查询意图 | 13 | **3** | 13 |
| 写入意图 | 16 | **6** | 16 |
| 两个工具定义（JSON 字符） | ~11.8k | **~4.1k** | ~11.8k |
| 工作流 Prompt（字符） | ~10.5k | **~3.2k** | ~10.5k |

- 核心比 v5.5 多一个 `photo_discard`：草稿需要一个由用户明确要求的关闭途径，单独拿掉会让草稿永远挂着。
- 其余功能分成 `plan` / `library` / `kitchen` / `meds` / `workouts` 五个包，由部署者用 `NUTRITION_EVERYDAY_PACKS` 打开，见 [Agent 调用契约](AGENT_CONTRACT_ZH.md)。
- 工具说明和工作流按意图拆成片段，只拼接已打开的部分；仅被某些意图使用的参数字段也随之隐藏。
- 带 scope 的远程客户端只看到自己的 scope（以前只是调用时拒绝，说明照发）。
- **升级注意**：已经在用冰箱/药箱等功能的部署，升级后要设置 `NUTRITION_EVERYDAY_PACKS`（例如 `all`，或只开实际在用的包），否则这些功能会从 Agent 侧消失（面板仍可用）。

**新增规则：** 以后新加的日常意图默认进一个可选包，不进 core。要进 core，需要说明为什么普通记录每天都离不开它。
