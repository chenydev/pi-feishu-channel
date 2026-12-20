# pi-feishu-channel

**Pi 的飞书 / Lark 通道扩展。** 把 [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) 编码助手接进飞书群聊与私聊，带消息可靠性保证、交互式审批、会话管理与可观测性。

> 定位：**面向生产使用的通道**，把「消息不丢、执行不串、出站必达」放在第一位，体验能力（流式、卡片、命令）作为其上增量。

---

## 特性

### 可靠性（核心）

| 能力 | 说明 |
|---|---|
| **入站不丢** | 消息在去重判定与派发**之前**先落持久化待处理记录；崩溃重启后按待处理记录重放，消除 dedupe/batch/ledger 之间的丢失窗口 |
| **出站必达** | Durable outbox 双通道（实时 + 落盘重投），按 `messageId` 幂等，可安全重试时自动重试，结果不明时保留待核查记录 |
| **写入有序** | 同一消息的实时更新与终态写入严格串行，终态必为该消息**最后一次**写入，不会被迟到的进度覆盖 |
| **无损分片** | 长回答按 grapheme 边界切分，代码围栏跨片补齐、emoji 代理对不会被拆开 |
| **会话隔离** | 每会话独立 agent 与队列，`conversationKey → sessionFile` 持久化指针，重启不丢上下文 |

### 交互

- **引用回复**支持直接引用文本、富文本及可读卡片。只把提取出的文字作为参考交给 Pi，最多 2000 个 UTF-16 码元。第三方卡片若只返回卡片 ID 则提示原文不可用。自发流式卡片通过本地记录恢复，仍需通过飞书可读性检查。

- **工具审批卡**：工具调用前弹卡片（一次性 / 本会话 / 始终 / 拒绝），超时自动失效，防重放；管理员可配置免审批
- **接入 pi-permission-system**：它的「询问」变成飞书审批卡（经它的授权链，需 ≥ 27.0.0），同样支持本会话批准和「始终批准」（按它的规则名记，`/feishu always` 查看与撤销）
- **澄清选择卡**：Agent 可就地提问并给出选项（选项长时正文列全文、按钮只放编号）。提问不阻塞会话：发出后本轮结束，点选项等于发一条回复，也可以直接打字；能在群里 @ 机器人的人都能作答；卡片 24 小时内有效（`clarify.ttlMs`），重启后仍能点
- **流式输出**：内置文本流式（默认）；可选 CardKit 流式卡片（需应用权限，见下）
- **进度与思考**：工具名 + 耗时 + 脱敏命令摘要，工具风暴自动折叠
- **页脚指标**（默认关闭；卡片里是**独立一块**：分割线 + 小号淡色）：
  ```
  本轮 deepseek-flash · 1.8s · in 251 / out 21 · cache 20.5k · <$0.01 / <¥0.01（估算）
  会话 in 67.4k / out 9.4k · cache 514.7k · ctx 2.1%（20.8k/1.0M） · $0.02 / ¥0.13（估算）
  ```
  - **本轮**＝这一轮花的（跨工具多轮累加）；**会话**＝本次聊天累计 + 当前上下文占用
  - 费用 2 位小数；不足一分钱显示 `<$0.01`（不显示假 0）；¥ 由**官方 CNY 价表**推导（不是汇率），需要 `usage.provider: "deepseek"`（默认 `none` 只显示 `$`），模型不在价表内时也只显示 `$`
  - 开关：`footer.showCost` / `showCny` / `showContext` / `showSession`（`showSession:false` 只留本轮）
  - **全局开关**默认关闭。管理员或应用归属人用 `/feishu footer on|off` 修改 `footer.enabled`，所有群聊和私聊立即生效。
    用 `/feishu footer` 查看状态。旧配置中的 `footerByChat` 已忽略，可手动删除。
    页脚只进**出站消息**，不进会话历史/上下文

### 命令

发 `/help` 得到日常命令和折叠的运维帮助（无参命令可一键点击），`/help <命令>`（如 `/help workspace`）看单个命令的详细用法；输错命令会提示最接近的那个。

| 命令 | 作用 |
|---|---|
| `/new` `/new force` | 开新会话（有排队任务时默认拒绝，`force` 显式取消）；回执带"恢复上一个会话"按钮 |
| `/stop` | 中止当前任务（已排队的保留） |
| `/progress` | 查看当前任务做到哪了：运行多久、正在执行的工具和最近输出（不打断任务，不经过模型） |
| `/steer <内容>` | 注入当前任务；忙碌时直接发普通消息也等价于 steer（工具执行中要等这一步结束才交给模型，执行超过 1 分钟时会先回一句正在做什么） |
| `/queue <内容>` `/queue list` `/queue clear` | 排为独立任务 / 查看 / 清空队列 |
| `/retry` `/undo` | 重新生成上一轮 / 撤销上一轮（只回退对话，不回滚副作用） |
| `/fork [#N]` | 从第 N 条用户消息处分叉新会话 |
| `/compact [说明]` | 压缩上下文 |
| `/reload` | 当前会话重新加载扩展、技能、提示模板（装完新技能后用；对话历史不变），回执列出新增 / 移除的技能 |
| `/sessions` `/name` `/resume` | 浏览（卡片，一键恢复）、重命名、恢复历史会话；群里全群共用时也列出切换前各人的个人会话，本人或管理员可恢复 |
| `/export [html\|md\|summary]` | 把当前会话导出成文件发到当前聊天 |
| `/model` `/models` `/thinking` | 切换模型（模糊匹配、最近使用、`-g` 设全局）与思考强度 |
| `/workspace [别名]` | 查看 / 切换当前会话的工作区（只能切到登记过的别名；切换仅管理员） |
| `/workspace add <别名> <绝对路径>` `/workspace rm <别名>` `/workspace default <别名>\|reset` | 运行中增删工作区、设置新会话的默认工作区，立即写入配置，不用重启（管理员） |
| `/cron add "<表达式>" <任务>` `list` `rm` `pause` `resume` | 启用 `cron.enabled` 后发 `/cron` 查看当前聊天或话题的任务。管理员或应用归属人可管理，详见 `/help cron` |
| `!<命令>` | 管理员直接执行 shell 命令（需 `directBash.enabled`） |
| `/feishu status` `/feishu doctor` `/feishu export` | 状态、可解释诊断、脱敏诊断包导出 |
| `/feishu approvals [off\|builtin\|pi-permission-system\|reset] [-g]` | 查看审批策略；管理员可切换审批模式（只改本会话，`-g` 写入配置） |
| `/feishu usage [week]` | 本会话用量 + 账户余额（`usage.provider`）；`week` = 近 7 天按天/按人汇总 |
| `/feishu budget [<美元>\|off]` | 本群每日费用上限（管理员；超限后拒绝新任务） |
| `/feishu prompt [show\|set <内容>\|clear]` | 本群提示词；私聊里设置的是个人提示词 |
| `/feishu policy` `/feishu footer [on\|off]` `/feishu always [revoke <规则名>]` | 群策略、页脚开关、「始终批准」规则（管理员） |
| `/feishu dropstats` | 准入丢弃按原因计数，附带放行提示 —— 回答「为什么有的消息没被处理」（管理员） |
| `/feishu outbox [list\|retry <id\|all>\|confirm <id>]` | 查看死信、重投或确认已送达，批量重投跳过待核查条目（管理员） |
| `/feishu admins [refresh]` | 查看管理员名单；后台改了应用归属人或应用管理员后 `refresh` 重新查询，不用重启（管理员；终端里是 `/feishu:admins`） |
| `/feishu config reload` | 改完 `config.json` 后重新读取，能热加载的字段立即生效，要重启的列出来（管理员） |

### 触发与准入

- 群策略：`open` / `mention` / `disabled` / `allowlist` / `blacklist` / `admin_only`，支持每群覆盖
- 管理员语义分两层：**策略层**豁免（`admin_only` 等），**@ 层**默认不豁免（`adminBypassMention`）
- 应用**归属人和应用管理员自动成为管理员**（启动时查询；协作者里的开发者、运营不算）（后台改了用 `/feishu admins refresh` 刷新，换应用后重启自动刷新，不写配置文件）
- `allowBots` 白名单：允许自定义机器人 / webhook 驱动
- `ignoreAtAll`：默认过滤 `@所有人`

---

## 快速开始

### 1) 用 pi 从 git 安装（推荐）

```bash
# 装到用户级设置（~/.pi/agent/settings.json）
pi install git:github.com/chenydev/pi-feishu-channel

# 生产建议钉到 tag 或具体 commit（tag 见仓库 Releases / git tag）
pi install git:github.com/chenydev/pi-feishu-channel@v0.3.0
pi install git:github.com/chenydev/pi-feishu-channel@<commit-sha>

# 装到项目级设置（.pi/settings.json，可随仓库共享）
pi install -l git:github.com/chenydev/pi-feishu-channel
```

- pi 会把仓库 clone 到 `~/.pi/agent/git/github.com/chenydev/pi-feishu-channel`（项目级为
  `.pi/git/...`），并自动在 clone 里执行 `npm install`。
  - `@larksuiteoapi/node-sdk`（飞书 SDK）是运行依赖；
  - `@earendil-works/pi-coding-agent` 声明为 peer，但 **npm 7+ 会自动把 peer 一起装进 clone**
    （实测 `pi install` 后 clone 的 `node_modules` 里有它）—— 本扩展在建子会话时会动态
    `import` 它（`src/session/pi-session-backend.ts`），所以这份拷贝不是多余的。
- 仓库里的 `package.json` 声明了 `pi.extensions: ["./src/index.ts"]`，安装后 pi 启动时
  自动加载本扩展（WS 长连接 daemon、`/feishu` 命令、审批卡、工具进度都在这条扩展里）。
- 同时声明了 `pi.skills: ["./skills"]`，附带运维 skill `feishu-channel-ops`：问 agent 怎么改配置、为什么消息没反应时，
  它会按这份速查排查（也可以用 `/skill:feishu-channel-ops` 主动加载）。
- 只想跑一次、不写设置：`pi -e git:github.com/chenydev/pi-feishu-channel`。
- 看装了什么：`pi list`；卸载：`pi remove git:github.com/chenydev/pi-feishu-channel`。

### 2) 更新

git 源是**按 ref 钉住**的：`pi update --extensions` / `pi update --all` 不会把它挪到更新的
ref，只会把已有的 clone 对齐到设置里写的 ref。要升级就显式指到新 ref：

```bash
pi install git:github.com/chenydev/pi-feishu-channel@<new-tag-or-commit>
```

### 3) 准备配置

```bash
mkdir -p ~/.pi/agent/feishu-channel
cp <clone-or-repo>/config.example.json ~/.pi/agent/feishu-channel/config.json
chmod 600 ~/.pi/agent/feishu-channel/config.json
# 把 allowChats 限定为测试群
```

配置目录默认取 pi 的 agent 目录（`pi.getAgentDir()`，通常 `~/.pi/agent`）；
可用 `FEISHU_CHANNEL_HOME` 改写（容器里就是显式设成 pi 的配置目录）。

启动前为 pi 进程设置 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`。Pod 从 Kubernetes Secret 注入这两个变量，运行配置使用可写卷。见 [Pod 部署与旧配置迁移](docs/operations.md#14-pod-部署与旧配置迁移)。

> 从 `pi-feishu-bridge` 升级：旧目录 `feishu-bridge/` 会在首次启动时自动改名为 `feishu-channel/`，
> 原位置留一个软链接（日志 `feishu.config.migrated`）；旧环境变量 `FEISHU_BRIDGE_*` 仍然识别，
> 但每次启动告警一次（`feishu.config.deprecated_env`），请改成对应的 `FEISHU_CHANNEL_*`。

### 4) 启动

可在 pi 终端执行 `/feishu:doctor` 检查配置，即使桥尚未连接。飞书内用 `/feishu doctor` 查看异常，管理员可查看修复提示。权限探测只读应用信息，不会自动申请权限。


```bash
FEISHU_CHANNEL_ENABLED=1 pi --mode rpc --provider <provider> --model <model>
```

扩展随 pi 进程加载，但**只有设了 `FEISHU_CHANNEL_ENABLED=1` 的 RPC 进程才自动连飞书**（默认关闭）。
同一个应用只能有一条长连接，这样本机的 TUI、`pi -p`、编辑器插件拉起的 pi 都不会和部署的实例抢连接；
确实要在 TUI 里连，用 `/feishu:start`（`/feishu:stop` 断开）。容器部署把这个变量写进容器环境。
审批的几种工作方式见 [docs/approval.md](docs/approval.md)。

依赖：`@larksuiteoapi/node-sdk`
peer：`@earendil-works/pi-coding-agent`（`pi install` 的 `npm install` 会一并装进 clone；本扩展用它创建子会话）

### 飞书应用所需权限

| 权限 | 用途 |
|---|---|
| `im:message` `im:message:send_as_bot` | 收发消息 |
| `im:message.reaction:write` | 处理中表情 |
| [获取会话历史消息](https://open.feishu.cn/document/server-docs/im-v1/message/list) | 可选补收。机器人需在目标群内，并具备相应的群消息读取权限 |
| `im:chat:readonly` | 群信息 |
| `im:chat.members:read` | **可选**：判断审批人在不在群里，在就在群里弹放行卡（缺失时改为私聊归属人，日志 `feishu.transport.chat_members_failed`） |
| `cardkit:card:write` | **可选**：CardKit 流式卡片（未授权时自动降级为文本） |
| `application:application:readonly` | **可选**：启动时查询应用归属人和应用管理员，自动当作管理员（查不到时只有 `admins` 生效，日志 `feishu.config.app_owner_hydrate_failed` / `app_collaborators_hydrate_failed`） |

订阅事件：`im.message.receive_v1`；卡片交互需订阅 `card.action.trigger`。

---

## 配置

配置文件是 `$FEISHU_CHANNEL_HOME/feishu-channel/config.json`（`FEISHU_CHANNEL_HOME` 未设时取 pi 的 agent 目录，即默认 `~/.pi/agent/feishu-channel/config.json`），
首次部署的最小示例见 `config.example.json`。**每个字段的类型、默认值、对应的环境变量和含义见 [docs/configuration.md](docs/configuration.md)**（由 schema 生成）。

- 环境变量优先于配置文件 —— 注意 shell 里残留的同名变量会静默覆盖配置文件；
- 启动时校验配置，类型或取值不对时拒绝启动并列出全部问题；拼错的字段不报错，`/feishu doctor` 的 `config_fields` 项会列出来；
- 改完配置后管理员发 `/feishu config reload`：「改后」列是「热加载」的字段立即生效，文件中标为「重启」的字段可在 pi 终端执行 `/feishu:restart`，环境变量变更需重启进程；
- 准入是默认拒绝的：`allowChats` 为空时不响应任何群，`allowUsers` 为空时只有管理员能私聊。
  `allowUsersAllGroups` 里的人在所有群都能用（包括没放行的群），不放开私聊。

**时区**：在容器里运行时，基础镜像通常是 UTC，需要给容器设置 `TZ`（例如 `Asia/Shanghai`），或设置 `timezone` / `FEISHU_TIMEZONE`。
用 compose 时，改环境变量要 `docker compose up -d` 重建容器才生效，`restart` 不行。
⚠️ **`docker logs --timestamps` 的时间戳永远是 UTC** —— 那是 Docker 守护进程加的，容器 `TZ` 影响不了它。

### 可选能力（默认全部关闭）

| 能力 | 打开方式 |
|---|---|
| 断连补收（升级后默认关闭） | `historyRecovery.mode` 先用 `observe` 再用 `replay`，配合 `historyRecovery.chatIds` 指定已放行群，见[部署步骤](docs/operations.md#15-升级后启用断连补收) |
| 工具审批：工具调用前弹审批卡，或交给 pi-permission-system 判定 | `approval.mode`（见下文「工具审批」） |
| 超长回答转文件：只发开头，全文作为 .md 附件 | `longReply.asFile` |
| 直接执行命令：管理员发 `!<命令>`，不经过模型，全部写审计日志 | `directBash.enabled` |
| 定时任务 | `cron.enabled` |
| 告警：断线、连接抖动、消息永久发送失败、审批积压时私聊管理员 | `alerts.enabled` |
| agent 自定义卡片工具 `feishu_card` | `cardTool.enabled` |
| 语音消息转写 | `stt.provider: "openai"` |
| 会话文件按天归档 | `retention.sessionDays` |
| 云文档评论里 @ 机器人，在评论区回复 | `docComments.enabled` |
| 会议邀请：在邀请人私聊里开一轮任务 | `meetingInvite.enabled` |
| 开通申请：未放行的群里 @、群名单外的人 @、未放行的人私聊时，把申请卡发给能审批的人；审批人可放行此群、加入本群名单、全局放行此人（所有群）或放行私聊 | `onboarding.accessRequest` |
| 云文档读取工具 `feishu_doc_read` | `docTools.enabled` |
| 定时刷新应用归属人和应用管理员：后台加的管理员不用手动 `/feishu admins refresh` | `appAdmins.refreshMinutes`（分钟，最小 10） |
| 长回答续卡 | 同时开启 `streamingCard.enabled` 和 `streamingCard.continuation`。超过 8000 个 UTF-16 码元时按页投递，默认关闭续卡 |
| 流式卡片展示处理过程 | `streamingCard.enabled` |
| 群里回复机器人的消息时不用再 @ | `groupAlsoOnReply` |
| 按人限流：同一个人每分钟超过上限的消息直接丢弃（桥命令不受限） | `rateLimit.perUserPerMinute` |
| 探活与指标：只读 HTTP 端点 `/healthz`（503 = 断线或心跳停了）与 `/metrics`（Prometheus），无鉴权、默认只绑 127.0.0.1 | `metrics.enabled` |

当前打开了哪些，看启动日志 `feishu.bridge.features`、`status.json` 的 `features` 字段或 `/feishu doctor`。变更记录见 `CHANGELOG.md`。

### 工具审批

默认关闭，工具调用直接放行。`approval.mode` 可选：`off`（关闭）、`builtin`（内置：bash 命令分级 + 审批卡）、
`pi-permission-system`（交给 pi-permission-system；在它的配置里写 `"authorizerChain": ["feishu-channel"]` 后，它的「询问」变成审批卡）。
管理员可以在会话里用 `/feishu approvals <模式>` 临时切换当前会话，加 `-g` 写入配置。详见 [docs/approval.md](docs/approval.md)。

---

## 架构

```
飞书 WS 事件 ──▶ 准入（策略/白名单/去重）
                   │
                   ▼
              待处理记录（先持久化，再派发）      ← 崩溃可重放
                   │
                   ▼
              会话路由（conversationKey → 独立 agent + 队列）
                   │
                   ▼
              Pi Agent（工具调用经审批门控）
                   │
                   ▼
              出站通道（串行写入 + durable outbox）──▶ 飞书
```

关键不变式（均有测试覆盖）：

1. 消息进入内存批次之前必先落待处理记录
2. 同一消息的写入严格串行，终态最后落地
3. 审批状态与 run 生命周期一致，run 结束即失效
4. 卡片链路故障**不阻塞**最终交付（自动降级为文本）

---

## 测试

```bash
npm test          # 600+ 个用例（含飞书假服务端的平台约束集成测试）
npm run lint      # tsc 未使用变量检查 + biome lint
npm run check     # lint + test（CI 同款）
```

覆盖：入站持久化与重放、出站顺序与幂等、分片边界、会话指针、审批生命周期、限速预算、调度公平性、卡片降级路径，以及端到端可靠性矩阵。

---

## 参考与致谢

本项目在设计过程中参考了以下公开实现与思路：

| 项目 | 参考点 |
|---|---|
| [**pi-feishu-link**](https://www.npmjs.com/package/pi-feishu-link) | **最初的接入基础**（本项目的前身）。沿用了 `@larksuiteoapi/node-sdk` 的 WS 长连方式、`message_update` 事件通道累积回复文本的做法，以及「处理中表情 → 撤回」的交互惯例 |
| [**hermes-agent**](https://github.com/NousResearch/hermes-agent) | 飞书网关的行为模型：群策略与每群规则（`group_rules` / `default_group_policy`）、`allow_bots`（含 `mentions`）、@ 触发的两层准入、群内按用户隔离会话、频道提示词（`channel_prompts`）、工具进度展示档位（`display.tool_progress`）、审批卡的文案与配色、重启后续发未完成消息（`resume_pending`） |
| [**pi-feishu**](https://www.npmjs.com/package/pi-feishu) | 飞书侧消息召回/去重的处理思路 |
| [**ax-feishu-bridge**](https://www.npmjs.com/package/ax-feishu-bridge) | 会话管理与会话浏览类命令的产品形态 |
| [**@tunglam/pi-lark-cli**](https://www.npmjs.com/package/@tunglam/pi-lark-cli) | 飞书技能的集成方式（技能包与 CLI 版本配对） |

另有若干**内部产品**在交互模型上给了重要启发（@ 触发的两层模型、回复引用的注入格式、工具审批的卡片形态），因其非公开，此处不列名。

**本项目的差异化**：上述实现多把重心放在「连接与体验」，本项目把重心放在**消息可靠性**（入站待处理记录、出站必达、写入有序、审批生命周期）与**可验收性**（每条不变式都有对应测试与真实环境验收记录）。

依赖与许可：飞书 SDK 为 MIT；本项目沿用其上游许可约束。

---

## 飞书 CardKit 平台约束（本项目已处理）

以下是流式卡片接口的平台行为，本项目已在实现中规避，列出供二次开发参考：

- **打字机速度需要显式指定**：平台默认是「每次 1 字、间隔 70ms」，500 字要播 35 秒 —— 现象是「服务端早已推完、桌面端还在慢慢吐」。本项目建卡时总会传 `streaming_config.print_step` / `print_frequency_ms`（默认 50 字 / 50ms），可用 `streamingCard.printStep` / `streamingCard.printFrequencyMs` 调整。
- **卡片写入不能并发**：并发会让 `sequence` 乱序，飞书侧最终渲染为空白卡片。本项目对同一卡片的写入严格串行，排队期间的新内容合并为一次写入。
- **`streaming_mode` 不可置 `false`**：置 `false` 后 `/content` 接口不可用（卡片会停在初始文案）。本项目建卡固定为 `true`，收尾也不关闭。注意它只影响该接口 —— 整组件替换（`PUT /cards/{id}/elements/{eid}`）仍然可用。
- **流式模式约 10 分钟后自动关闭**：从建卡算起，之后第一次写 `/content` 返回 `200850 card streaming timeout`，再写返回 `300309 streaming mode is closed`。本项目撞到时改用整组件替换继续写（没有打字机效果），长任务的答案和中止说明仍写进卡片。
- **`partial_strategy` 字段不存在**：`/content` 的请求契约只有 `uuid` / `content` / `sequence`。

---

## 许可

MIT
