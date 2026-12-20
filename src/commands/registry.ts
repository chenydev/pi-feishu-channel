/**
 * 命令注册表：命令元数据的唯一来源。
 *
 * 帮助文本（纯文本与卡片）、别名解析、"你是不是想用 …"的纠错都从这里生成 ——
 * 帮助列表、分发和别名如果各写一份，早晚会不一致。
 * 处理函数不在这里：它们依赖桥的运行态（transport/outbox/会话管理器），由 index 按名字挂上。
 */

export type CommandGroup = "对话" | "模型" | "会话" | "管理";

export interface CommandSpec {
	/** 规范名（小写）。子命令形态写成 `/feishu status`。 */
	name: string;
	/** 别名（小写，完整形态，如 `/clear`、`/q`）。 */
	aliases?: string[];
	/** 用法（给人看）。 */
	usage: string;
	description: string;
	group: CommandGroup;
	/** 仅管理员（帮助里标注；真正的校验在处理函数里）。 */
	adminOnly?: boolean;
	/** 帮助卡片上做成按钮（点击等同于发送该命令；只适合无参命令）。 */
	button?: boolean;
	/** 详细用法，每行一条；`/help <命令>` 时展示。子命令多、一行说不清的命令才写。 */
	details?: string[];
}

export const COMMANDS: readonly CommandSpec[] = [
	// ---- 对话 ----
	{ name: "/new", aliases: ["/clear", "/reset"], usage: "/new [force]", description: "开新会话（旧会话进历史，可 /resume 回去）", group: "对话", button: true },
	{ name: "/stop", usage: "/stop", description: "中止当前任务；已排队的后续任务保留", group: "对话", button: true },
	{
		name: "/progress", usage: "/progress", description: "查看当前任务做到哪了（不打断任务，不经过模型）", group: "对话", button: true,
		details: [
			"任务执行中随时可以发，立即回复：已运行多久、正在执行哪个工具及其最近几行输出、待并入和排队的消息数。",
			"问进度用它，不要直接发「做到哪了」：普通消息在工具执行中要等这一步结束才交给模型，还会被当成新指令插进任务。",
			"自己的会话空闲时，列出这个群里别人正在执行的任务（只有人和时长）。",
		],
	},
	{ name: "/steer", usage: "/steer <内容>", description: "注入当前任务（空闲时直接开始）", group: "对话" },
	{ name: "/queue", aliases: ["/q"], usage: "/queue <内容> | list | clear", description: "排队为独立任务；list 查看、clear 清空队列", group: "对话" },
	{ name: "/retry", usage: "/retry", description: "用同一条消息重新生成上一轮回答（换模型后再试很方便）", group: "对话", button: true },
	{ name: "/undo", usage: "/undo", description: "撤销最近一轮对话（只回退对话，不回滚已执行的副作用）", group: "对话" },
	{ name: "/compact", usage: "/compact [说明]", description: "压缩当前会话上下文", group: "对话" },
	// ---- 模型 ----
	{ name: "/model", aliases: ["/m"], usage: "/model [片段|provider/model] [-g]", description: "查看或切换模型（支持模糊匹配；-g 设为全局默认）", group: "模型", button: true },
	{ name: "/models", usage: "/models [页]", description: "列出可用模型", group: "模型", button: true },
	{ name: "/thinking", usage: "/thinking [等级] [-g]", description: "查看或设置思考等级", group: "模型" },
	// ---- 会话 ----
	{ name: "/sessions", usage: "/sessions [页]", description: "浏览本会话历史（卡片，可一键恢复）", group: "会话", button: true },
	{ name: "/resume", usage: "/resume <#N>", description: "恢复历史会话", group: "会话" },
	{ name: "/name", usage: "/name <名称>", description: "重命名当前会话", group: "会话" },
	{ name: "/fork", usage: "/fork [#N]", description: "从第 N 条用户消息处分叉出新会话", group: "会话" },
	{ name: "/export", usage: "/export [html|md|summary]", description: "把当前会话导出成文件发到这里", group: "会话" },
	{
		name: "/reload", usage: "/reload", description: "重新加载扩展、技能、提示模板（装完新技能后用；对话历史不变）", group: "会话", button: true,
		details: [
			"只作用于当前会话；其他会话在下一次新建（/new、切工作区、被回收后再发消息）时才会用上新内容",
			"扩展、技能、提示模板、AGENTS.md 等上下文文件一起重新读（pi 只能整体重载）",
			"有任务在跑或在排队时不能重载，先 /stop 或等它结束",
			"回执里列出新增 / 移除的技能和加载失败的条目",
			"扩展会收到一次关闭再启动：pi-permission-system 的「本会话批准」会清空",
		],
	},
	{
		name: "/workspace", usage: "/workspace [别名] | add <别名> <绝对路径> | rm <别名> | default <别名>|reset", description: "查看（任何人）/切换、增删、设默认（管理员）受控工作区", group: "会话",
		details: [
			"/workspace：查看当前工作区和登记过的别名（任何人）",
			"/workspace <别名>：把当前会话切到该工作区，下一条消息在新目录里开新会话，旧会话可 /resume 回去；有任务在跑时先 /stop（管理员）",
			"/workspace add <别名> <绝对路径>：登记目录，路径可以用 ~/ 开头；别名已存在时先 rm 再 add（管理员）",
			"/workspace rm <别名>：删除登记，正在用它的会话不受影响；默认工作区要先改掉默认才能删（管理员）",
			"/workspace default <别名>|reset：设置 / 清除新会话的默认工作区，reset 后用 pi 的启动目录（管理员）",
			"只能切到登记过的目录；增删和默认值立即写入 config.json，不用重启；pi 进程的 cwd 不会变",
		],
	},
	{
		name: "/cron", usage: '/cron list · /cron add "0 9 * * 1-5" 汇总告警',
		description: "查看定时任务，管理员可创建", group: "会话",
		details: [
			"直接发 /cron 或 /cron list 查看当前聊天的任务、时区和下次执行时间。",
			'管理员用 /cron add "<分 时 日 月 周>" <任务> 创建，示例为工作日 9 点。',
			"管理员用 /cron pause <id> 暂停，/cron resume <id> 恢复，/cron rm <id> 删除。",
		],
	},
	// ---- 管理 ----
	{ name: "/help", aliases: ["/h", "/?", "/commands", "/feishu help"], usage: "/help [命令]", description: "本帮助；带命令名看该命令的详细用法", group: "管理" },
	{ name: "/feishu status", usage: "/feishu status", description: "连接、会话、队列、outbox 状态", group: "管理", button: true },
	{ name: "/feishu usage", usage: "/feishu usage [week]", description: "用量与费用（week = 近 7 天汇总）", group: "管理", button: true },
	{ name: "/feishu doctor", usage: "/feishu doctor [full]", description: "可解释诊断（默认只列异常项）", group: "管理" },
	{ name: "/feishu outbox", usage: "/feishu outbox [list|retry <id|all>|confirm <id>]", description: "查看 / 重投发送失败的条目", group: "管理", adminOnly: true },
	{ name: "/feishu dropstats", usage: "/feishu dropstats", description: "准入丢弃按原因计数（为什么消息没被处理）", group: "管理", adminOnly: true },
	{ name: "/feishu approvals", usage: "/feishu approvals [off|builtin|pi-permission-system|reset] [-g]", description: "查看审批策略；管理员可切换审批模式（只改本会话；-g 写入配置）", group: "管理" },
	{ name: "/feishu export", usage: "/feishu export", description: "导出脱敏诊断包（发到管理员私聊）", group: "管理", adminOnly: true },
	{ name: "/feishu policy", usage: "/feishu policy <策略>", description: "设置当前群策略", group: "管理", adminOnly: true },
	{
		name: "/feishu config", usage: "/feishu config reload", description: "重新读取 config.json，能热加载的改动立即生效", group: "管理", adminOnly: true,
		details: [
			"改完 config.json 后发这条，不用重启；回执列出已生效的字段和要重启才生效的字段",
			"准入、会话模式、流式卡片、进度、页脚、审批、工作区等每次用到才读的字段立即生效",
			"应用凭据、超时、缓存容量、定时器间隔、可选能力的开关要重启；这些改动不会应用，只在回执里列出",
			"文件有错误时不应用任何改动，回执里给出出错的字段",
		],
	},
	{ name: "/feishu admins", usage: "/feishu admins [refresh]", description: "查看管理员名单；refresh 重新查询应用归属人和应用管理员（后台改了不用重启）", group: "管理", adminOnly: true },
	{ name: "/feishu footer", usage: "/feishu footer [on|off]", description: "开关全局页脚（默认关）", group: "管理", adminOnly: true },
	{ name: "/feishu always", usage: "/feishu always [revoke <规则名>]", description: "查看/撤销「始终批准」规则", group: "管理", adminOnly: true },
	{ name: "/feishu prompt", usage: "/feishu prompt [show|set <内容>|clear]", description: "查看/设置本群（或私聊个人）提示词", group: "管理" },
	{ name: "/feishu budget", usage: "/feishu budget [<美元>|off]", description: "查看/设置本群每日费用上限", group: "管理", adminOnly: true },
];

/** 允许直接以 `!` 开头执行命令的前缀，不属于斜杠命令表，但帮助里要提到。 */
export const DIRECT_BASH_PREFIX = "!";

export interface ResolvedCommand {
	spec: CommandSpec;
	/** 命令名之后的参数（按空白切分）。 */
	args: string[];
	/** 命令名之后的原始文本（保留空白与引号，/cron 这类需要）。 */
	rest: string;
}

function lookupTable(specs: readonly CommandSpec[]): Map<string, CommandSpec> {
	const table = new Map<string, CommandSpec>();
	for (const spec of specs) {
		table.set(spec.name, spec);
		for (const alias of spec.aliases ?? []) table.set(alias, spec);
	}
	return table;
}

const DEFAULT_TABLE = lookupTable(COMMANDS);

/**
 * 解析一条文本。先试两段式（`/feishu status`），再试一段式（`/new`）。
 * 不是桥命令返回 undefined（调用方决定交给 Pi 还是纠错）。
 */
export function resolveCommand(text: string, specs: readonly CommandSpec[] = COMMANDS): ResolvedCommand | undefined {
	const trimmed = text.trim();
	if (!trimmed.startsWith("/")) return undefined;
	const table = specs === COMMANDS ? DEFAULT_TABLE : lookupTable(specs);
	const match = /^(\S+)(?:\s+(\S+))?/.exec(trimmed);
	if (!match) return undefined;
	const first = match[1].toLowerCase();
	const second = match[2]?.toLowerCase();
	if (second) {
		const two = table.get(`${first} ${second}`);
		if (two) {
			const rest = trimmed.slice(match[0].length).trim();
			return { spec: two, args: rest ? rest.split(/\s+/) : [], rest };
		}
	}
	const one = table.get(first);
	if (!one) return undefined;
	const rest = trimmed.slice(match[1].length).trim();
	return { spec: one, args: rest ? rest.split(/\s+/) : [], rest };
}

/** Damerau 简化版编辑距离（插入/删除/替换/相邻交换）。 */
export function editDistance(a: string, b: string): number {
	const rows = a.length + 1;
	const cols = b.length + 1;
	const d: number[][] = Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
	for (let i = 1; i < rows; i++) {
		for (let j = 1; j < cols; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
		}
	}
	return d[a.length][b.length];
}

/**
 * 对"像是打错的桥命令"给出建议（编辑距离 ≤ 2，且命令名至少 4 个字符避免误伤 `/x`）。
 * `known` 是 Pi 自己的命令/模板/技能名（带 `/`）：命中的不纠错，照常交给 Pi。
 */
export function suggestCommand(text: string, known: ReadonlySet<string> = new Set(), specs: readonly CommandSpec[] = COMMANDS): string | undefined {
	const match = /^(\/[^\s]+)(?:\s+(\S+))?/.exec(text.trim());
	if (!match) return undefined;
	const token = match[1].toLowerCase();
	if (token.length < 4 || known.has(token) || token.includes(":")) return undefined;
	const second = match[2]?.toLowerCase();
	let best: { name: string; distance: number } | undefined;
	for (const spec of specs) {
		for (const candidate of [spec.name, ...(spec.aliases ?? [])]) {
			const [head, sub] = candidate.split(" ");
			let distance: number;
			if (sub) {
				if (!second) continue;
				distance = editDistance(token, head) + editDistance(second, sub);
			} else {
				distance = editDistance(token, head);
			}
			if (distance > 0 && distance <= 2 && (!best || distance < best.distance)) best = { name: spec.name, distance };
		}
	}
	return best?.name;
}

/** 卡片和纯文本共享顺序。仅影响展示，命令权限由各处理函数校验。 */
export function helpSections(specs: readonly CommandSpec[]) {
	const daily: CommandSpec[] = [];
	const operations: CommandSpec[] = [];
	for (const spec of specs) {
		const ops = spec.group === "管理" && spec.name !== "/help" && spec.name !== "/feishu usage";
		(ops ? operations : daily).push(spec);
	}
	return [["日常", daily], ["运维", operations]] as const;
}

/** 纯文本帮助（卡片发不出去时的降级）。 */
export function formatHelpText(specs: readonly CommandSpec[] = COMMANDS, extras: { piCommands?: Array<{ name: string; description?: string }> } = {}): string {
	const lines: string[] = ["可用命令："];
	for (const [group, list] of helpSections(specs)) {
		if (!list.length) continue;
		lines.push("", `【${group}】`);
		for (const spec of list) {
			const aliases = spec.aliases?.length ? `（别名 ${spec.aliases.join("、")}）` : "";
			lines.push(`${spec.usage}${aliases}${spec.adminOnly ? " 〔管理员〕" : ""}`, `  ${spec.description}`);
		}
	}
	if (extras.piCommands?.length) {
		lines.push("", "【技能与模板】");
		for (const command of extras.piCommands.slice(0, 30)) lines.push(`/${command.name}${command.description ? ` — ${command.description.slice(0, 60)}` : ""}`);
	}
	lines.push("", "看某个命令的详细用法：/help <命令>，如 /help workspace。", "忙碌时直接发送普通消息 = 注入当前任务；要等当前任务结束再做用 /queue。");
	return lines.join("\n");
}

/**
 * `/help <命令>` 的单条帮助。命令名可以不带 `/`，也可以用别名或两段式（`/help feishu approvals`）。
 * 不认识的命令给出最接近的建议。
 */
export function formatCommandHelp(query: string, specs: readonly CommandSpec[] = COMMANDS): string {
	const name = `/${query.trim().replace(/^\/+/, "").replace(/\s+/g, " ").toLowerCase()}`;
	const spec = resolveCommand(name, specs)?.spec;
	if (!spec) {
		const suggestion = suggestCommand(name, new Set(), specs);
		return `没有这个命令：${name}${suggestion ? `，是否想看 /help ${suggestion.slice(1)}？` : "。"}发 /help 查看全部命令`;
	}
	const aliases = spec.aliases?.length ? `（别名 ${spec.aliases.join("、")}）` : "";
	return [
		`${spec.usage}${aliases}${spec.adminOnly ? " 〔管理员〕" : ""}`,
		spec.description,
		...(spec.details?.length ? ["", ...spec.details.map((line) => `· ${line}`)] : []),
	].join("\n");
}
