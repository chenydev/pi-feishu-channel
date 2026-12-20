# 架构

本文说明 pi-feishu-channel 的组成、一条消息的完整路径，以及系统承诺遵守的不变量。
运行时怎么观察这些环节，见 [operations.md](operations.md)。

## 1. 定位

pi-feishu-channel 是一个 [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) 扩展。它把 pi 编码助手接入飞书 / Lark 的群聊和私聊，面向**团队共用**的场景：

- **按会话隔离**：每个群、话题或私聊都有独立的 agent 会话和执行队列；群里也可以按人再隔离。
- **治理**：群策略、准入白名单、管理员审批工具调用、按群预算与用量统计、开通申请。
- **可靠性优先**：消息不丢、执行不串、回复必达，这三点排在流式渲染、卡片等体验能力之前。

## 2. 模块分层

```
src/
  types.ts  pi-types.ts  config.ts  config/     核心类型与配置
  runtime/     运行期状态（BridgeRuntime）、生命周期与组件装配、状态输出、单实例锁、重连监管、
               限流熔断、诊断、用量记录、群开通公共操作
  inbound/     飞书长连接、消息解析、准入、去重与合批、入站流水线
  outbound/    错误统一分类、长文分片、发送、流式通道、持久化 outbox、页脚指标
  approval/    审批模式、工具调用审批检查、权限桥、命令分级、审批卡、pi-permission-system 授权链环节
  session/     pi 会话后端、会话管理器、调度、单轮执行、执行中状态（run-activity）、进度、会话指针
  commands/    命令注册表与分发、按组的命令处理函数、TUI 命令、状态与帮助卡片
  interaction/ 卡片回调路由与核心按钮、平台事件（撤回/入群/欢迎/反馈）、澄清提问
  features/    可选能力插件（默认全部关闭），见下文
  index.ts     扩展入口：把以上各部分接起来，向 pi 注册命令与事件
```

依赖方向自上而下：`types` / `config` 不依赖任何模块；`session` 依赖 `inbound`、`outbound`、`runtime`；
`features/` 只通过 `BridgeRuntime` 与能力上下文访问桥，能力之间互不 import；只有 `index.ts` 依赖全部模块。

- `inbound/transport.ts` 管理长连接和姓名缓存，消息、媒体、成员查询等 REST 操作由 `inbound/transport-rest.ts` 实现。
- `session/conversation-manager.ts` 编排消息执行，`session/session-lifecycle.ts` 处理会话回收、释放、关闭、恢复、重置和撤回取消。
- `interaction/clarification-store.ts` 管理提问状态，`interaction/clarification-cards.ts` 构建卡片并格式化答案。

`inbound/card-text.ts` 按可见元素提取卡片文字。`runtime/card-quotes.ts` 按应用保存已送达的流式回答片段，引用时比对会话键并查询飞书消息。普通引用的短期缓存只在相同会话键下命中，收到撤回事件会清理两种缓存。引用内容在 `session/turn-input.ts` 中标为参考资料。

断连补收由 `runtime/lifecycle.ts` 与 `runtime/history-compensation.ts` 协调。观察模式不占用去重标记。回放模式将授权群的候选消息送回入站流水线，与实时消息共用去重和持久化登记。出站通过 Outbox 保存分片标识和回退路径。无法确认送达且不能安全重试时保留待核查记录，管理员按条核对。

### 可选能力插件

每项默认关闭的能力是一个 `BridgeFeature`（`features/feature.ts`）：`enabled(config)` 为 false 时不创建任何对象、不登记任何东西。
打开时 `setup()` 返回挂接点，由 `FeatureHost` 在每次启动时登记、停止时注销：

| 挂接点 | 用途 | 使用者 |
|---|---|---|
| `commands` / `commandInterceptor` | 斜杠命令、`!<命令>` 这类先于命令解析的输入 | cron、directBash |
| `cardOps` | 卡片按钮 | cardTool、accessRequest |
| `start` / `stop` / `onHeartbeat` | 启动后、停止时、每次状态心跳 | cron、retention、longReply、alerts、appAdminsRefresh |
| `onLifecycleEvent` / `onAdmissionDrop` | 平台事件；没有权限的人找机器人（未放行的群里 @、群名单外的人 @、未放行的人私聊） | docComments、meetingInvite、accessRequest |
| `transcribe` / `replyAsFile` / `sendCard` / `readDoc` | 交给核心组件或子会话工具的实现 | stt、longReply、cardTool、docTools |
| `statusLines` | `/feishu status` 追加的行 | cron |

当前打开了哪些能力：启动日志 `feishu.bridge.features`、`status.json` 的 `features`、`/feishu doctor` 的 `features` 项。

## 3. 一条消息的路径

每轮输出绑定会话对象、活动任务和原聊天或话题。重置时先撤销旧轮次的输出资格，旧进度按原消息 ID 清理，迟到的清理不能删除新任务。启用续卡后，按容量合并短段和完整代码块，Outbox 一次性登记全部页面后才结束首卡的流式写入权。登记失败时用同一去重键尝试普通消息，两次失败都保留待处理记录。登记成功后，首段更新原卡，其余段按顺序发送。首卡更新被拒时保留待核查记录，避免重复发送已有前缀。后续页明确内容拒绝只降级当前页，结果不明沿用待核查流程。


```
飞书 WS 事件
  │  inbound/transport       解析事件；立即 ACK，按 chat 串行在后台处理
  ▼
入站流水线 inbound/pipeline
  │  1. 去重（dedupe-store）       平台重投的同一 message_id 只处理一次
  │  2. 合批（pipeline-utils）     短时间内的连续消息合成一轮
  │  3. 准入（admit）              群策略 / 白名单 / @ 判定 / bot 过滤 —— 除去重外唯一的丢弃点
  │  4. 待处理记录（pending-store）  先持久化，再派发：崩溃后可以重放
  │  5. 回复解析                   拉取被回复消息的原文
  ▼
会话管理 session/conversation-manager
  │  conversationKey → 独立 agent 会话 + 队列；同一个 key 同时最多一轮在执行
  │  忙碌时：新消息并入当前轮（steer）或排队；工具执行超过 1 分钟时先回一句正在做什么
  │  /progress 直接读执行中这一轮的状态（session/run-activity），不经过模型
  ▼
单轮执行 session/run-executor
  │  pi agent 执行；工具调用经过审批检查（approval/）
  │  空闲超时分两段：工具执行中按 runToolIdleTimeoutMs（60 分钟），等模型时按 runIdleTimeoutMs（10 分钟）
  │  进度消息、流式卡片走流式更新通道（outbound/live-channel、streaming-card）
  ▼
最终回复 outbound/outbox → sender
  │  先写入持久化 outbox，再发送；失败按错误类别重试、降级或回退
  ▼
飞书
```

## 4. 不变量

下面每一条都有测试覆盖。改动相关代码时，先找到对应的测试。

| # | 不变量 | 主要实现 | 主要测试 |
|---|---|---|---|
| 1 | **先持久化后确认**：入站消息进入内存批次前先写待处理记录；最终回复先写 outbox 再发送 | `pending-store`、`outbox` | `intake-persistence`、`outbox` |
| 2 | **一个会话键**：合批、会话、outbox 通道、审批都使用同一个 `conversationKey` | `conversation-key` | `conversation-manager` |
| 3 | **同 key 串行**：一个会话同时最多一轮在执行；超时的轮次被取消后，下一轮才能开始 | `scheduler`、`run-executor` | `scheduler`、`scheduler-fairness` |
| 4 | **流式更新通道不承载正确性**：流式编辑失败不影响最终回复；最终回复（含失败说明）由 outbox 确认送达，或由流式卡片的收尾写入确认（写不进卡片就回到 outbox） | `live-channel`、`streaming-card` | `live-final-ordering`、`streaming-card` |
| 5 | **ID 优先**：@ 判定两侧都有同层 ID 时，ID 不同即不匹配，不能再用名字推翻判定 | `normalize` | `normalize`、`admit` |
| 6 | **不静默丢弃**：除去重和准入外，所有拒绝、溢出和永久失败都记录原因和关联 ID | 各模块日志 | `pipeline`、`outbox` |
| 7 | **审批跟随执行**：一轮结束或会话重置时，未决审批立即失效，旧卡片不能再授予权限 | `permission-bridge` | `permission-run-lifecycle` |
| 8 | **默认拒绝**：白名单为空表示全部拒绝；没有管理员时审批卡无人可点 | `admit`、`permission-bridge` | `admit`、`permission-bridge` |

## 5. 会话模型

| 场景 | conversationKey | 说明 |
|---|---|---|
| 私聊 | `<chatId>` | 一人一会话 |
| 群聊（默认全群共享） | `<chatId>` | 同一个群里所有人共用一份上下文 |
| 群聊（按人隔离） | `<chatId>:u:<openId>` | `groupSessionsPerUser: true`，同一个群里每人一份上下文 |
| 话题 | `<chatId>:t:<threadId>` | 话题内共享，不同话题互不影响 |

单个群用 `groupRules.<id>.sessionsPerUser` 覆盖全局，两个方向都能覆盖（`session/conversation-key.ts` 的 `groupSessionsPerUser()`）。

会话指针（`conversations.jsonl`）记录每个 key 当前的会话文件。`/new` 先写指针再切换运行态，所以重启后不会回到旧上下文。

从按人隔离切到全群共用后，群的 key 从 `<chatId>:u:<openId>` 变成 `<chatId>`，旧指针保留不动。群里的 `/sessions` 会接着列出这些 `<chatId>:u:*` 指针里的会话，
本人或管理员 `/resume` 后，群会话的指针指向那个文件，工作区一起带过来（`session/conversation-commands.ts`）。

## 6. 审批

停止、撤回和强制重置时先使未决审批失效，再等待中止执行。定时任务将空话题 ID 视为无话题。派发前异步写入当前任务进度，重新核对任务与快照版本，巡检结束合并到任务文件。停机时等待已开始写检查点的任务派发完毕，其余任务留待重启。重启只恢复与任务文件版本一致的进度。定时任务沿用创建人身份、当前准入、预算和工具审批，需审批时无人响应按超时拒绝。


审批模式（`approval/mode.ts`）决定本扩展审不审、怎么审：`off`（默认，直接放行）、`builtin`（内置）、`pi-permission-system`（交给 pi-permission-system）。
生效顺序：会话覆盖（`/feishu approvals <模式>`，只在内存里）> 环境变量 `FEISHU_CHANNEL_APPROVAL_MODE` > 配置文件 `approval.mode` > 默认 `off`。

工具调用依次经过：

1. **pi-permission-system**（只要安装了就会执行，不受本扩展的模式影响）：它的 `tool_call` 拦截先于本扩展执行。它判定 deny 时直接拦截；判定 ask 时交给它的授权链，
   本扩展在每个子会话里注册的 `feishu-channel` 环节（`approval/ps-authorizer.ts`）在该会话模式为 `pi-permission-system` 时把它变成飞书审批卡，
   其余情况交还 pi-permission-system（结果是拒绝）。环节要写进 pi-permission-system 配置的 `authorizerChain` 才生效。
2. **审批模式**：`off` 直接放行；`pi-permission-system` 且插件已安装时放行（已由插件判定），插件没装时按 `builtin` 继续。
3. **命令分级**（`builtin`）：只读命令免审，危险命令直接拒绝，其余需要审批。
4. **审批卡**：发给会话，只有管理员（显式配置的管理员 + 应用归属人 / 应用管理员）能点。选项有「批准一次 / 本会话批准 / 始终批准 / 拒绝」；超时按拒绝处理。

## 7. 与 pi 的边界

- 只使用 pi 官方导出的 API；本地类型声明（`src/pi-types.ts`）保持独立的类型检查，
  `tests/pi-api.test.ts` 在编译期核对其中每个成员都真实存在于 pi 的 `ExtensionAPI` 上。
- 自动启动要同时满足：进程设了 `FEISHU_CHANNEL_ENABLED=1`，且 `ctx.mode === "rpc"`（`ctx.mode` 缺失的老版本 pi 只看开关），见 `runtime/autostart.ts`。
  其余进程只注册命令，由 `/feishu:start` 手动启动。SIGTERM 的优雅关闭只在自动启动时挂上，TUI 的信号处理留给 pi。
- pi 的 `ExtensionAPI` 上没有 `getAgentDir` 和 `ui`：agent 目录取自包导出的 `getAgentDir()`（`runtime/agent-dir.ts`），界面取自事件的 `ctx.ui`。
- 与 pi-permission-system 只通过它公开的跨扩展接口交互：监听 `permissions:ready`，按会话取它的服务调用 `registerAuthorizer`（要求 27.0.0 及以上）。
  服务从它发布用的进程级槽位读取，不 import 它的包（本扩展常以本地路径加载，包名解析不到它的安装目录）。
- 每个会话是一个独立的 pi 子会话。子会话加载扩展时会剔除本扩展，否则每个子会话都会再启动一个飞书长连接；同时注入一个内联扩展，提供审批检查、pi-permission-system 授权链环节和文件、通知、提问工具。
