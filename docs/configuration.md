<!-- 本文件由 npm run docs:config 从 src/config/schema.ts 生成，不要手工修改。 -->

# 配置参考

配置文件是 `<home>/feishu-channel/config.json`。`<home>` 是环境变量 `FEISHU_CHANNEL_HOME` 指定的目录，没有设置时是 pi 的 agent 目录（通常是 `~/.pi/agent`）。
首次部署的最小示例见仓库根目录的 [config.example.json](../config.example.json)。

**自动启动开关不在配置文件里**：只有设了环境变量 `FEISHU_CHANNEL_ENABLED=1` 且以 `pi --mode rpc` 启动的进程才自动连飞书（默认关闭）。
配置文件是本机所有 pi 进程共用的，区分不了哪个进程该连，所以用环境变量。其余进程可以用 `/feishu:start` 手动启动。

- **文件里的字段都是可选的**，没写的取下表的默认值。默认值为「—」的字段表示不设置（对应的功能按说明里的方式处理）。
- **环境变量优先于配置文件**：设置了表中的环境变量时，以环境变量为准（注意 shell 里残留的同名变量会静默覆盖配置文件）。
- **启动时校验**：类型或取值不对时拒绝启动，并一次列出全部问题，例如 `配置无效：config.progress.mode：进度档位「quiet」无效（可选 off/new/all/verbose）`。
- **改了以后**：「改后」列是「热加载」的字段，管理员发 `/feishu config reload` 立即生效（群设定、工具档位、默认工作区只对新会话生效）；是「重启」的文件字段可在 pi 终端执行 `/feishu:restart`，环境变量变更需重启进程或重建容器，reload 不会应用它们，只在回执里列出来。归类在 `src/config/reload.ts`。
- **拼错的字段不会报错**，但 `/feishu doctor` 的 `config_fields` 项会列出来。
- 以 `_` 或 `$` 开头的键当注释用（如 `"_comment"`），不校验。
- 时长字段的单位都是毫秒。

## 应用凭据

启动桥需要同时设置下面两个环境变量。Pod 从 Secret 注入，`config.json` 使用可写卷以保留运行中的修改。见 [Pod 部署与旧配置迁移](operations.md#14-pod-部署与旧配置迁移)。
两个变量都会去除首尾空白。任一项为空时，桥无法启动，配置写回会保留旧凭据。只有两个变量都未设置时才兼容读取旧文件中的 `appId` 和 `appSecret`。更新 Secret 后需重建 Pod。

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `appId` | string | `""` | `FEISHU_APP_ID` | 重启 | 飞书应用的 App ID（`cli_` 开头） |
| `appSecret` | string | `""` | `FEISHU_APP_SECRET` | 重启 | 飞书应用的 App Secret |

## 顶层字段

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `domain` | "feishu" \| "lark" | `"feishu"` | `FEISHU_DOMAIN` | 重启 | `feishu`（飞书）或 `lark`（Lark 国际版） |
| `timezone` | string | `"Asia/Shanghai"` | `FEISHU_TIMEZONE` | 重启 | 面向用户显示时间用的时区（IANA 名，如 `Asia/Shanghai`）。优先级：环境变量 > 本字段 > 容器的 `TZ` > `Asia/Shanghai`；无效值会被跳过，不会导致启动失败 |
| `groupPolicy` | "open" \| "mention" \| "disabled" \| "allowlist" \| "blacklist" \| "admin_only" | `"mention"` | `FEISHU_GROUP_POLICY` | 热加载 | 群策略。通过准入名单后，`mention` 和 `open` 都由 `requireMention` 决定是否需要 @。另有 `disabled`、`allowlist`、`blacklist` 和 `admin_only` |
| `groupPolicyByChat` | { [id]: "open" \| "mention" \| "disabled" \| "allowlist" \| "blacklist" \| "admin_only" } | `{}` | `FEISHU_GROUP_POLICY_BY_CHAT`（JSON） | 热加载 | 旧版群策略覆盖，优先于 `groupRules`。新配置请用 `groupRules` |
| `groupRules` | { [id]: 对象 } | `{}` | `FEISHU_GROUP_RULES`（JSON） | 热加载 | 按群的完整规则（群 id → 规则），字段见下表 |
| `defaultGroupPolicy` | "open" \| "mention" \| "disabled" \| "allowlist" \| "blacklist" \| "admin_only" | — |  | 热加载 | 兼容旧版的默认群策略，优先于 `groupPolicy`。新配置只用 `groupPolicy` |
| `allowChats` | string[] | `[]` | `FEISHU_ALLOW_CHATS`（逗号分隔） | 热加载 | 允许使用机器人的群 id。**空数组 = 拒绝所有群** |
| `allowUsers` | string[] | `[]` | `FEISHU_ALLOW_USERS`（逗号分隔） | 热加载 | 允许私聊机器人的用户 open_id。**空数组 = 拒绝所有私聊**；管理员与应用归属人始终可以私聊 |
| `allowUsersAllGroups` | string[] | `[]` | `FEISHU_ALLOW_USERS_ALL_GROUPS`（逗号分隔） | 热加载 | 在所有群里都能使用机器人的用户 open_id，不受 `allowChats` 和群名单限制，群里其他人照旧。不放开私聊；群策略 `disabled` / `admin_only` / `blacklist` 仍然生效 |
| `adminBypassMention` | boolean | `false` |  | 热加载 | 管理员与应用归属人在群里是否可以不 @ 机器人直接触发 |
| `admins` | string[] | `[]` | `FEISHU_ADMINS`（逗号分隔） | 热加载 | 管理员 open_id。管理员不受群策略限制（是否仍需 @ 见 `adminBypassMention`），可以审批工具调用、执行管理命令。应用归属人与应用管理员启动时自动识别，不用写进来 |
| `allowBots` | string[] | `[]` |  | 热加载 | 允许触发机器人的其它机器人或应用：`app_id`（`cli_` 开头，换应用也不变，推荐）、机器人的 open_id（换应用后会变），或特殊值 `"mentions"`（任何 @ 了本机器人的机器人都放行）。空数组 = 拒绝所有机器人发的消息 |
| `runIdleTimeoutMs` | number | `600000`（10 分钟） |  | 重启 | 等模型回复时，连续多久没有任何输出就中止这一轮（毫秒；0 = 不限制）。工具执行中按 `runToolIdleTimeoutMs` |
| `runToolIdleTimeoutMs` | number | `3600000`（1 小时） |  | 重启 | 工具执行中（如 bash 跑构建、测试），连续多久没有输出就中止这一轮（毫秒；0 = 不限制） |
| `runMaxDurationMs` | number | `0` |  | 重启 | 一轮任务的总时长上限（毫秒；0 = 不限制） |
| `ignoreAtAll` | boolean | `true` |  | 热加载 | 忽略「@所有人」。设为 false 时，@所有人 等同于 @ 本机器人（仍受群策略和白名单约束） |
| `groupAlsoOnReply` | boolean | `false` | `FEISHU_GROUP_ALSO_ON_REPLY` | 热加载 | `mention` 策略下，回复机器人发出的消息时不用再 @。只认进程内记住的最近 `lastSentCacheSize` 条机器人消息，重启后清空；对整个实例生效，不分群和人 |
| `groupSessionsPerUser` | boolean | `false` |  | 热加载 | 设为 true 时群里每个人各用一个独立会话；默认全群共用一个会话。单个群用 `groupRules.<id>.sessionsPerUser` 覆盖。话题里始终共用该话题的会话 |
| `requireMention` | boolean | `true` | `FEISHU_REQUIRE_MENTION` | 热加载 | 群里是否必须 @ 机器人才触发 |
| `queueNotice` | boolean | `true` |  | 热加载 | 忙碌时排队的消息回复一次「已排队」（同一会话 10 秒内只提示一次）；工具执行超过 1 分钟时收到的消息回复一次正在做什么（5 分钟内只提示一次） |
| `userPrompts` | { [id]: string } | — |  | 热加载 | 私聊的个人提示词（open_id → 提示词）；在私聊里用 `/feishu prompt set` 设置 |
| `statusHeartbeatMs` | number | `30000`（30 秒） |  | 重启 | `status.json` 的刷新间隔（毫秒；0 = 不定时刷新） |
| `sessionDir` | string | `"sessions/feishu"` |  | 重启 | 保留字段，目前不生效：会话文件固定在运行时目录的 `sessions/` 下 |
| `debug` | boolean | `false` | `FEISHU_DEBUG` | 热加载 | 输出调试日志 |
| `lastSentCacheSize` | number | `64` |  | 重启 | 记住最近多少条机器人发出的消息（判断「是不是在回复机器人」） |
| `quotedFetchTtlMs` | number | `300000`（5 分钟） |  | 热加载 | 被回复消息原文的缓存时间（毫秒） |
| `dedupCacheSize` | number | `4096` |  | 重启 | 消息去重记录的容量 |
| `dedupTtlMs` | number | `86400000`（24 小时） |  | 重启 | 消息去重记录的保留时间（毫秒） |
| `maxActiveSessions` | number | `8` |  | 热加载 | 同时运行的会话上限，超出的排队等待 |

## `groupRules.<id>`：groupRules 里每一项的字段

不设的字段沿用对应的全局设置。

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `groupRules.<id>.policy` | "open" \| "mention" \| "disabled" \| "allowlist" \| "blacklist" \| "admin_only" | — |  | 热加载 | 这个群的触发策略，取值同 `groupPolicy` |
| `groupRules.<id>.allowlist` | string[] | — |  | 热加载 | `allowlist` 策略下允许触发的用户 open_id（**空名单 = 谁都不允许**，与 allowChats / allowUsers 一致） |
| `groupRules.<id>.blacklist` | string[] | — |  | 热加载 | `blacklist` 策略下不允许触发的用户 open_id |
| `groupRules.<id>.requireMention` | boolean | — |  | 热加载 | 这个群是否必须 @ 机器人才触发 |
| `groupRules.<id>.prompt` | string | — |  | 热加载 | 这个群的设定（会话开始时告诉 agent 一次，之后留在会话历史里） |
| `groupRules.<id>.tools` | "readonly" \| "standard" \| "full" \| string[] | — |  | 热加载 | 这个群里 agent 可用的工具：`readonly`（只读工具：read/grep/find/ls/网页搜索等）、`standard`（除 bash 以外的全部工具）、`full`（全部工具），或工具名数组 |
| `groupRules.<id>.dailyBudgetUsd` | number | — |  | 热加载 | 这个群每天的费用上限（美元）。用尽后当天不再接新任务（进行中的不打断）；也可以用 `/feishu budget` 设置 |
| `groupRules.<id>.sessionsPerUser` | boolean | — |  | 热加载 | 这个群里每个人各用一个独立会话（`true`）还是全群共用一个（`false`）；不设时跟随 `groupSessionsPerUser`。几个人在同一个群里各做各的事时设为 `true` |

## `historyRecovery`：断线恢复后检查最近 5 分钟的消息，每群最多 3 页，每页 50 条

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `historyRecovery.mode` | "off" \| "observe" \| "replay" | `"off"` |  | 重启 | 关闭、仅观察缺口或回放明确 @ 机器人的群文本 |
| `historyRecovery.chatIds` | string[] | `[]` |  | 重启 | 指定最多 20 个已知且在 allowChats 中的群，空列表不补收 |

## `batch`：连续消息合并

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `batch.enabled` | boolean | `true` |  | 热加载 | 把同一个人短时间内连发的多条消息合并成一轮处理 |
| `batch.textWindowMs` | number | `3000`（3 秒） |  | 热加载 | 合并窗口（毫秒）：第一条消息之后这么久内的消息会被合并 |
| `batch.debounceMs` | number | `800` |  | 热加载 | 最后一条消息之后再等多久（毫秒）才开始处理 |
| `batch.media` | boolean | `false` |  | 热加载 | 图片、文件也参与合并 |
| `batch.maxMessages` | number | `8` |  | 热加载 | 一批最多合并多少条消息 |
| `batch.maxChars` | number | `12000` |  | 热加载 | 一批最多合并多少字 |

## `forwarding`：转发消息

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `forwarding.acceptMergeForward` | boolean | `true` |  | 热加载 | 接受「合并转发」的聊天记录，展开后交给 agent |

## `approval`：工具审批。详见 [approval.md](approval.md)

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `approval.autoApprove` | string[] | `[]` |  | 热加载 | 不需要审批的工具名 |
| `approval.timeoutMs` | number | `300000`（5 分钟） |  | 热加载 | 审批卡的有效期（毫秒），超时视为拒绝 |
| `approval.adminSkipApproval` | boolean | `false` |  | 热加载 | 管理员与应用归属人发起的工具调用不用审批 |
| `approval.mode` | "off" \| "builtin" \| "pi-permission-system" | `"off"` | `FEISHU_CHANNEL_APPROVAL_MODE` | 热加载 | 工具调用要不要审批：`off` 不审批，直接放行；`builtin` 内置审批（命令分级 + 免审工具 + 飞书审批卡）；`pi-permission-system` 交给 pi-permission-system 插件（插件没装上时退回 `builtin`；要它的「询问」弹审批卡，还需在它的配置里写 `"authorizerChain": ["feishu-channel"]`，版本 ≥ 27.0.0）。管理员可用 `/feishu approvals <模式>` 只改当前会话，加 `-g` 写回这里。详见 [approval.md](approval.md) |
| `approval.commandPolicy.enabled` | boolean | `true` |  | 热加载 | 按 bash 命令分级：只读命令免审批，危险命令直接拒绝，其余弹审批卡 |
| `approval.commandPolicy.extraReadOnly` | string[] | — |  | 热加载 | 额外当作只读的命令名（按命令名匹配，如 `jq`） |
| `approval.commandPolicy.extraDangerous` | string[] | — |  | 热加载 | 额外当作危险的命令名（直接拒绝） |
| `approval.plugin.alwaysApprove` | boolean | `true` | `FEISHU_PS_ALWAYS` | 重启 | 审批卡上提供「始终批准」：按 pi-permission-system 的规则名记住，以后命中同一规则直接放行。撤销用 `/feishu always revoke` |

## `reaction`：处理状态表情

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `reaction.enabled` | boolean | `true` |  | 热加载 | 处理消息时在原消息上加表情 |

<details>
<summary>高级配置（可沿用默认值）</summary>

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `reaction.processingEmoji` | string | `"Typing"` |  | 热加载 | 处理中加在原消息上的表情 |
| `reaction.failureEmoji` | string | `"CrossMark"` |  | 热加载 | 处理失败时加的表情；空字符串 = 不加 |
| `reaction.steerEmoji` | string | `"JIAYI"` |  | 热加载 | 忙碌时被并入当前任务的消息加的表情；空字符串 = 用 `processingEmoji` |
| `reaction.doneEmoji` | string | `"DONE"` |  | 热加载 | 处理完成后加的表情（替换处理中 / 并入表情，`/stop` 中止的不加）；空字符串 = 不加，处理完只撤掉处理中表情 |

</details>

## `longReply`：超长回答转文件（可选能力，默认关闭）

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `longReply.asFile` | boolean | `false` |  | 重启 | 超长回答只发开头，全文作为 .md 附件发送。附件写在 `exports/reply-*.md`，每 6 小时回收一次：只留最近 200 份，24 小时内的不删 |
| `longReply.thresholdChars` | number | `6000` |  | 重启 | 超过多少字算超长 |
| `longReply.previewChars` | number | `1500` |  | 重启 | 正文里保留的开头字数 |

## `directBash`：直接执行命令（可选能力，默认关闭）

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `directBash.enabled` | boolean | `false` |  | 重启 | 管理员发 `!<命令>` 直接在宿主执行，不经过模型；同样经过 bash 命令分级，全部写审计日志 |
| `directBash.timeoutMs` | number | `60000`（1 分钟） |  | 重启 | 命令超时（毫秒） |
| `directBash.allowAsk` | boolean | `false` |  | 重启 | 分级为「需要审批」的命令也直接执行（默认拒绝） |
| `directBash.p2pOnly` | boolean | `false` |  | 重启 | 只在私聊里可用 |

## `cron`：定时任务（可选能力，默认关闭）

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `cron.enabled` | boolean | `false` |  | 重启 | 定时任务（只有管理员能增删） |

<details>
<summary>高级配置（可沿用默认值）</summary>

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `cron.catchUp` | "skip" \| "once" | `"skip"` |  | 重启 | 停机期间错过的触发：`skip` 跳过（下次执行时注明错过了几次）；`once` 补跑一次 |
| `cron.maxJobs` | number | `20` |  | 重启 | 最多多少个定时任务 |

</details>

## `rateLimit`：按人限流（默认关闭）

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `rateLimit.perUserPerMinute` | number | `0` |  | 热加载 | 同一个人每分钟最多几条消息；0 = 不限（默认）。超出的消息直接丢弃，不回话（看 `/feishu dropstats` 的 `rate_limited`）。桥命令（`/stop`、`/new`、`/feishu …`）不计数也不拦 |

## `metrics`：探活与指标端点（可选能力，默认关闭）

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `metrics.enabled` | boolean | `false` |  | 重启 | 开一个只读 HTTP 端点：`/healthz`（探活，503 = 断线或心跳停了）与 `/metrics`（Prometheus 文本格式）。端点没有鉴权，默认只绑 127.0.0.1 |
| `metrics.host` | string | `"127.0.0.1"` |  | 重启 | 监听地址（容器里要暴露给外部探针就设成 `0.0.0.0`） |
| `metrics.port` | number | `8787` |  | 重启 | 监听端口（0 = 由系统分配，一般不需要） |

## `alerts`：告警（可选能力，默认关闭）

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `alerts.enabled` | boolean | `false` |  | 重启 | 出问题时私聊管理员：断线、连接抖动、消息永久发送失败、审批积压（带冷却和恢复通知） |
| `alerts.disconnectMs` | number | `120000`（2 分钟） |  | 重启 | 断线超过多久告警（毫秒） |
| `alerts.reconnectsIn5m` | number | `10` |  | 重启 | 5 分钟内重连超过多少次告警 |
| `alerts.pendingApprovals` | number | `5` |  | 重启 | 待审批超过多少条告警 |
| `alerts.cooldownMs` | number | `1800000`（30 分钟） |  | 重启 | 同类告警的最短间隔（毫秒） |
| `alerts.recipients` | string[] | — |  | 重启 | 接收告警的 open_id；不设时发给全部管理员 |

## `onboarding`：入群与开通

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `onboarding.welcome` | boolean | `true` |  | 热加载 | 机器人被拉进已放行的群时发欢迎消息 |
| `onboarding.notifyAdmins` | boolean | `true` |  | 热加载 | 未放行的群里有人 @ 机器人时提示管理员 |
| `onboarding.accessRequest` | boolean | `false` |  | 重启 | 开通申请：未放行的群里有人 @ 机器人、群名单外的人 @ 机器人、未放行的人私聊机器人时，把申请发给能审批的人（在群里弹审批卡，或私聊应用归属人），审批后通知申请人（可选能力，默认关闭） |
| `onboarding.accessRequestCooldownMs` | number | `3600000`（1 小时） |  | 重启 | 同一项申请（同一个群 / 同一个人）两次发出的最短间隔（毫秒） |
| `onboarding.accessRequestMaxPerHour` | number | `10` |  | 重启 | 每小时最多发出几次开通申请（所有群和私聊合计；0 = 不限） |
| `onboarding.accessApprovers` | "owner" \| "owner_admins" \| "all" | `"owner_admins"` |  | 热加载 | 谁能审批开通申请：`owner` 只有应用归属人；`owner_admins` 加上应用管理员；`all` 再加上 `admins` |

## `feedback`：回复反馈

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `feedback.enabled` | boolean | `true` |  | 热加载 | 统计用户对回复点的 👍 / 👎（只记计数） |

## `clarify`：澄清提问（feishu_ask）

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `clarify.ttlMs` | number | `86400000`（24 小时） |  | 重启 | `feishu_ask` 提问卡片的有效期（毫秒；0 = 不设上限）。同一会话发出新提问或 /new 时旧卡也会失效 |
| `clarify.waitMs` | number | `60000`（1 分钟） |  | 热加载 | `feishu_ask` 发出卡片后等用户作答多久（毫秒；0 = 不等，纯异步）。等到就作为工具结果返回，模型在同一轮继续；超时只告诉模型「还没答」，卡片保持可点。模型可用 `waitSeconds` 按次覆盖（最多 10 分钟，本字段更大时以本字段为准）；都会短于 `runToolIdleTimeoutMs` |
| `clarify.panels` | boolean | `true` |  | 热加载 | 把每道题收进可折叠面板（飞书客户端 ≥ 7.9；低版本会显示「升级客户端」占位，此时改成 `false` 用平铺布局） |

## `cardTool`：agent 自定义卡片（可选能力，默认关闭）

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `cardTool.enabled` | boolean | `false` |  | 重启 | 给 agent 一个 `feishu_card` 工具，用来发自定义交互卡片 |

## `stt`：语音消息转写（可选能力，默认关闭）

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `stt.provider` | "off" \| "openai" | `"off"` |  | 重启 | `openai` = 调用 OpenAI 兼容的 `/audio/transcriptions` 接口 |
| `stt.endpoint` | string | — |  | 重启 | 转写接口的地址 |
| `stt.model` | string | — |  | 重启 | 转写模型名 |
| `stt.apiKeyEnv` | string | — |  | 重启 | 存放 API key 的环境变量名（key 本身不写进配置） |
| `stt.maxBytes` | number | `20971520` |  | 重启 | 语音文件大小上限（字节） |

## `retention`：会话归档

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `retention.sessionDays` | number | `0` |  | 重启 | 超过这个天数的会话文件压缩归档；0 = 不归档（可选能力，默认关闭） |

## `docComments`：云文档评论（可选能力，默认关闭）

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `docComments.enabled` | boolean | `false` |  | 重启 | 在云文档评论里 @ 机器人，机器人在评论区回复。需要订阅 `drive.notice.comment_add_v1` 事件与云文档评论权限 |
| `docComments.allowUsers` | string[] | — |  | 重启 | 除管理员外，还有谁可以在评论里 @ 机器人 |
| `docComments.tools` | "readonly" \| "standard" \| "full" \| string[] | `"readonly"` |  | 重启 | 评论区里 agent 可用的工具：`readonly`（只读工具：read/grep/find/ls/网页搜索等）、`standard`（除 bash 以外的全部工具）、`full`（全部工具），或工具名数组。评论区没有审批卡，缺省只读 |

## `meetingInvite`：会议邀请（可选能力，默认关闭）

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `meetingInvite.enabled` | boolean | `false` |  | 重启 | 机器人被邀请进会议时，在邀请人的私聊里开一轮任务（只响应允许私聊的人） |

## `docTools`：云文档读取（可选能力，默认关闭）

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `docTools.enabled` | boolean | `false` |  | 重启 | 给 agent 一个 `feishu_doc_read` 工具，读取云文档的纯文本 |
| `docTools.maxChars` | number | `30000` |  | 重启 | 单次最多读取多少字 |

## `streamingCard`：流式卡片（默认关闭）

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `streamingCard.continuation` | boolean | `false` |  | 热加载 | 超长回答分卡续发。仅在流式卡片启用时生效，关闭时仍按原方式回退全文。 |
| `streamingCard.enabled` | boolean | `false` | `FEISHU_STREAMING_CARD` | 热加载 | 用流式卡片展示处理过程和最终回答；卡片写不进去时改发普通消息（卡片失败不影响交付）。需要 `cardkit:card:write` 权限 |
| `streamingCard.throttleMs` | number | `1000`（1 秒） |  | 热加载 | 卡片更新的最短间隔（毫秒） |

<details>
<summary>高级配置（可沿用默认值）</summary>

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `streamingCard.printFrequencyMs` | number | `50` |  | 热加载 | 打字机效果：每次上屏的间隔（毫秒）。飞书平台默认 70，越小越快 |
| `streamingCard.printStep` | number | `50` |  | 热加载 | 打字机效果：每次上屏的字数。飞书平台默认 1（500 字要播 35 秒） |

</details>

## `footer`：回答页脚

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `footer.enabled` | boolean | `false` |  | 热加载 | 全局开关，控制所有群聊与私聊是否在最终回答末尾显示页脚（模型、耗时、token、上下文、费用） |
| `footer.showCost` | boolean | `true` |  | 热加载 | 页脚显示费用（美元） |
| `footer.showCny` | boolean | `true` |  | 热加载 | 页脚显示折算的人民币 |
| `footer.showContext` | boolean | `true` |  | 热加载 | 页脚显示上下文占用 |
| `footer.showSession` | boolean | `true` |  | 热加载 | 页脚显示会话编号 |

## `usage`：用量报告（`/feishu usage`）

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `usage.balanceTtlMs` | number | `300000`（5 分钟） |  | 热加载 | 账户余额查询结果的缓存时间（毫秒） |
| `usage.snapshots` | boolean | `true` |  | 热加载 | 记录余额快照，用来估算消耗速度 |
| `usage.provider` | "deepseek" \| "none" | `"none"` |  | 热加载 | 账户余额从哪里查：`none` 不查余额，页脚也不折算人民币；`deepseek` 查 DeepSeek 余额，页脚按它的价表折算人民币 |

## `sessionLifecycle`：空闲会话回收

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `sessionLifecycle.idleTtlMs` | number | `1800000`（30 分钟） |  | 重启 | 会话空闲多久后释放内存（毫秒）。会话文件保留，下一条消息会自动恢复 |
| `sessionLifecycle.maxResidentSessions` | number | `32` |  | 重启 | 内存里最多保留多少个会话 |
| `sessionLifecycle.sweepIntervalMs` | number | `60000`（1 分钟） |  | 重启 | 空闲检查的间隔（毫秒） |

## `progress`：处理进度

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `progress.mode` | "off" \| "new" \| "all" \| "verbose" | `"new"` | `FEISHU_PROGRESS_MODE` | 热加载 | 处理过程的展示：`off` 不展示；`new` 只在换了工具时加一行；`all` 每次工具调用加一行；`verbose` 同 `all`，参数预览更长 |
| `progress.showThinking` | boolean | `false` |  | 热加载 | 展示模型的思考过程 |
| `progress.previewChars` | number | `40` |  | 热加载 | 每行参数预览的长度（至少 4） |
| `progress.keepOnFinish` | boolean | `true` |  | 热加载 | 回答完成后保留进度消息；设为 false 时撤回 |

<details>
<summary>高级配置（可沿用默认值）</summary>

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `progress.maxLines` | number | `6` |  | 热加载 | 进度消息最多显示多少行（至少 1） |

</details>

## `workspaces`：工作区

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `workspaces.aliases` | { [id]: string } | `{}` |  | 热加载 | 工作区别名（别名 → 目录）。只能切换到这里列出的目录；空 = 不允许切换工作区。管理员可在运行中用 `/workspace add <别名> <绝对路径>` / `/workspace rm <别名>` 增删 |
| `workspaces.default` | string | — |  | 热加载 | 新会话默认使用的工作区别名（必须在 `aliases` 里）；不设 = pi 进程的启动目录。可用 `/workspace default <别名>\|reset` 修改 |

## `agentContext`：给 agent 的上下文

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `agentContext.sender` | "shared" \| "always" \| "off" | `"shared"` |  | 热加载 | 在消息前加 `[发言人：张三]`：`shared` 只在多人共用的会话里加；`always` 群聊都加；`off` 不加 |
| `agentContext.mentions` | boolean | `true` |  | 热加载 | 消息里 @ 了别人时，告诉 agent 被 @ 的人是谁（姓名和 open_id） |

## `transport`：长连接

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `transport.sdkAutoReconnect` | boolean | `true` |  | 重启 | 断线后先交给飞书 SDK 自动重连，超时仍未恢复才整体重建连接；设为 false 时完全由本扩展重连（排障用） |
| `transport.selfHealMaxMs` | number | `300000`（5 分钟） |  | 重启 | SDK 自动重连超过多久仍未恢复就整体重建（毫秒） |

## `appAdmins`：应用归属人与应用管理员

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `appAdmins.refreshMinutes` | number | `0` |  | 重启 | 定时重新查询应用归属人和应用管理员的间隔（分钟，最小 10）；0 = 只在启动时查，后台改了用 `/feishu admins refresh`（可选能力，默认关闭） |

## 运行时字段

下面的字段在启动时从开放平台查询得到，不需要写进配置文件（写了会被查询结果覆盖）。

| 字段 | 类型 | 默认 | 环境变量 | 改后 | 说明 |
|---|---|---|---|---|---|
| `botOpenId` | string | — |  | — | 机器人自己的 open_id。启动时从开放平台查询并覆盖，不用填 |
| `botUserId` | string | — |  | — | 机器人自己的 user_id。启动时查询，不用填 |
| `botName` | string | — |  | — | 机器人名称。启动时查询，不用填 |
| `implicitAdmins` | string[] | — |  | — | 启动时查询得到的应用归属人等隐式管理员。不要手写，也不会写回文件 |
| `appOwnerId` | string | — |  | — | 启动时查询得到的应用归属人 open_id |
| `appAdminIds` | string[] | — |  | — | 启动时查询得到的应用管理员 open_id |
