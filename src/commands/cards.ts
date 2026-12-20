/**
 * 命令类卡片：帮助、会话列表、欢迎、群放行提示。
 *
 * 按钮统一走 `op: "command"`：点击 = 以点击人身份发送该命令（桥侧构造合成消息走同一个命令处理函数），
 * 因此按钮能做的事不会超过"自己打这条命令"能做的事。
 */
import { COMMANDS, helpSections, type CommandSpec } from "./registry.js";
import type { AccessRequestKind } from "../runtime/access-request.js";

/** 合成命令消息需要的会话上下文（点击回调里拿不到入站消息）。 */
export interface CommandButtonContext {
	chatType: "p2p" | "group" | "topic";
	threadId?: string;
	/** 发起人：按钮只允许发起人或管理员点（群里看得到卡的人不一定是会话主人）。 */
	ownerOpenId?: string;
}

export function commandButton(label: string, command: string, ctx: CommandButtonContext, type: "primary" | "default" | "danger" = "default"): unknown {
	return {
		tag: "button", size: "small", type,
		text: { tag: "plain_text", content: label },
		value: {
			op: "command", command, chatType: ctx.chatType,
			...(ctx.threadId ? { threadId: ctx.threadId } : {}),
			...(ctx.ownerOpenId ? { owner: ctx.ownerOpenId } : {}),
		},
	};
}

/** 按钮每行 3 个等宽（不嵌套 column_set —— 飞书会拒卡）。 */
function buttonRows(buttons: unknown[], perRow = 3): unknown[] {
	const rows: unknown[] = [];
	for (let i = 0; i < buttons.length; i += perRow) {
		const slice = buttons.slice(i, i + perRow);
		const columns = slice.map((button) => ({ tag: "column", width: "weighted", weight: 1, elements: [button] }));
		for (let k = slice.length; k < perRow; k++) columns.push({ tag: "column", width: "weighted", weight: 1, elements: [{ tag: "markdown", content: " " }] as never });
		rows.push({ tag: "column_set", flex_mode: "none", horizontal_spacing: "small", columns });
	}
	return rows;
}

export interface HelpCardInput extends CommandButtonContext {
	isAdmin: boolean;
	piCommands?: Array<{ name: string; description?: string; source?: string }>;
	directBash?: boolean;
}

/** 分组帮助卡。无参命令做成按钮；管理命令只对管理员展示按钮。 */
export function buildHelpCard(input: HelpCardInput, specs: readonly CommandSpec[] = COMMANDS): unknown {
	const elements: unknown[] = [];
	for (const [group, list] of helpSections(specs)) {
		if (!list.length) continue;
		const section: unknown[] = [];
		const lines = list.map((spec) => {
			const aliases = spec.aliases?.length ? `（${spec.aliases.join("、")}）` : "";
			return `\`${spec.usage}\`${aliases}${spec.adminOnly ? " 〔管理员〕" : ""}　${spec.description}`;
		});
		section.push({ tag: "markdown", text_size: "notation", content: lines.join("\n") });
		const buttons = list
			.filter((spec) => spec.button && (!spec.adminOnly || input.isAdmin))
			.map((spec) => commandButton(spec.name, spec.name, input));
		section.push(...buttonRows(buttons));
		const heading = { tag: "markdown", content: `**${group}**` };
		if (group === "运维") {
			elements.push({ tag: "collapsible_panel", expanded: false, header: { title: heading }, elements: section });
		} else {
			elements.push(heading, ...section);
		}
		elements.push({ tag: "hr" });
	}
	const extras = (input.piCommands ?? []).filter((command) => command.source !== "extension").slice(0, 30);
	if (extras.length > 0) {
		elements.push({
			tag: "collapsible_panel",
			expanded: false,
			header: { title: { tag: "markdown", content: `**技能与模板（${extras.length}）**` } },
			elements: [{
				tag: "markdown", text_size: "notation",
				content: extras.map((command) => `\`/${command.name}\`${command.description ? `　${command.description.slice(0, 60)}` : ""}`).join("\n"),
			}],
		});
	}
	elements.push({
		tag: "markdown", text_size: "notation",
		content: [
			"看某个命令的详细用法：`/help <命令>`，如 `/help workspace`。",
			"忙碌时直接发普通消息 = 并入当前任务；要等当前任务结束再做用 `/queue`。",
			...(input.directBash ? ["管理员可以用 `!<命令>` 直接执行命令（不经过模型）。"] : []),
		].join("\n"),
	});
	return {
		schema: "2.0",
		config: { wide_screen_mode: true },
		header: { title: { tag: "plain_text", content: "命令帮助" }, template: "blue" },
		body: { elements },
	};
}

export interface SessionsCardEntry {
	selector: string;
	name: string;
	when: string;
	count: string;
	isCurrent: boolean;
}

/** 会话列表卡。每行一个"恢复"按钮（当前会话不给）。 */
export function buildSessionsCard(entries: SessionsCardEntry[], ctx: CommandButtonContext, footer: string): unknown {
	const elements: unknown[] = [];
	for (const entry of entries) {
		elements.push({
			tag: "column_set", flex_mode: "none", horizontal_spacing: "small",
			columns: [
				{
					tag: "column", width: "weighted", weight: 4,
					elements: [{ tag: "markdown", content: `**${entry.selector}** ${entry.name}${entry.isCurrent ? "　·　当前" : ""}\n<font color='grey'>${entry.when} · ${entry.count}</font>` }],
				},
				{
					tag: "column", width: "weighted", weight: 1, vertical_align: "center",
					elements: entry.isCurrent ? [{ tag: "markdown", content: " " }] : [commandButton("恢复", `/resume ${entry.selector}`, ctx, "primary")],
				},
			],
		});
	}
	elements.push({ tag: "hr" });
	elements.push({ tag: "markdown", text_size: "notation", content: footer });
	return {
		schema: "2.0",
		config: { wide_screen_mode: true },
		header: { title: { tag: "plain_text", content: "本会话历史" }, template: "blue" },
		body: { elements },
	};
}

/** /new 回执卡：带上一个会话的名字和"恢复"按钮（误操作能找回）。 */
export function buildNewSessionCard(text: string, previous: { name?: string; selector: string } | undefined, ctx: CommandButtonContext): unknown {
	const elements: unknown[] = [{ tag: "markdown", content: text }];
	if (previous) {
		elements.push({ tag: "hr" });
		elements.push({
			tag: "column_set", flex_mode: "none", horizontal_spacing: "small",
			columns: [
				{ tag: "column", width: "weighted", weight: 3, elements: [{ tag: "markdown", content: `上一个会话：**${previous.name || "未命名会话"}**` }] },
				{ tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [commandButton("恢复", `/resume ${previous.selector}`, ctx)] },
			],
		});
	}
	return { schema: "2.0", config: { wide_screen_mode: true }, body: { elements } };
}

/** 入群欢迎卡。 */
export function buildWelcomeCard(input: { botName?: string; trigger: string; ctx: CommandButtonContext }): unknown {
	return {
		schema: "2.0",
		config: { wide_screen_mode: true },
		header: { title: { tag: "plain_text", content: `👋 ${input.botName ?? "机器人"} 来了` }, template: "green" },
		body: {
			elements: [
				{ tag: "markdown", content: `我可以读写代码、执行命令、查资料，并把结果发回这里。\n**触发方式**：${input.trigger}` },
				...buttonRows([commandButton("/help", "/help", input.ctx, "primary"), commandButton("/model", "/model", input.ctx)]),
			],
		},
	};
}

/** 未放行群被 @ 或被拉进群 → 私聊管理员的放行卡。 */
export function buildAllowChatCard(input: { chatId: string; chatName?: string; reason: string; operatorName?: string }): unknown {
	return {
		schema: "2.0",
		config: { wide_screen_mode: true },
		header: { title: { tag: "plain_text", content: "群未放行" }, template: "orange" },
		body: {
			elements: [
				{
					tag: "markdown",
					content: [
						`群：**${input.chatName ?? "未知群"}**（\`${input.chatId}\`）`,
						`情况：${input.reason}${input.operatorName ? `（${input.operatorName}）` : ""}`,
						"该群不在 `allowChats` 中，机器人不会响应。",
					].join("\n"),
				},
				{
					tag: "button", type: "primary", size: "medium",
					text: { tag: "plain_text", content: "放行此群" },
					value: { op: "chat.allow", chatId: input.chatId },
				},
			],
		},
	};
}

/**
 * 未放行的群里直接弹的「放行此群」卡（审批人就在群里时用，不再私聊）：
 * - `self`：拉机器人进群 / @ 机器人的人自己就能审批 → @ 他点一下；
 * - 否则：@ 群里能审批的人，说明是谁拉进来的。
 * 只有「放行此群」一个按钮（「暂不放行」属于可选能力「开通申请」）。
 */
export function buildChatAllowPromptCard(input: {
	chatId: string;
	/** 触发的人：拉机器人进群的人，或在群里 @ 机器人的人。 */
	operatorId?: string;
	/** 触发的人本身有审批权。 */
	self: boolean;
	/** 审批人描述（"应用管理员 <at>"）；self 时不用。 */
	approverLabel?: string;
	/** 谁能点（"应用归属人或应用管理员"）。 */
	approverHint: string;
	/** bot_added = 刚被拉进群；mention = 在群里 @ 了机器人。 */
	trigger: "bot_added" | "mention";
}): unknown {
	const op = input.operatorId ? at(input.operatorId) : "有人";
	const lead = input.trigger === "bot_added" ? `${op} 把我拉进了本群` : `${op} @ 了我`;
	const content = input.self
		? [`${lead}，本群还没有开通。点「放行此群」即可开通。`]
		: [`${lead}，本群还没有开通，开通后群里 @ 我即可使用。`, `请 ${input.approverLabel ?? "管理员"} 审批（${input.approverHint}可操作）。`];
	return {
		schema: "2.0",
		config: { wide_screen_mode: true },
		header: { title: { tag: "plain_text", content: "本群尚未开通" }, template: "orange" },
		body: {
			elements: [
				{ tag: "markdown", content: content.join("\n") },
				{
					tag: "button", type: "primary", size: "medium",
					text: { tag: "plain_text", content: "放行此群" },
					// self 时不带 requester：放行回告里不必再 @ 一遍放行人自己
					value: { op: "chat.allow", chatId: input.chatId, ...(!input.self && input.operatorId ? { requester: input.operatorId } : {}) },
				},
			],
		},
	};
}

function at(openId: string): string {
	return `<at id=${openId}></at>`;
}

export interface AccessRequestCardInput {
	/** 申请类型（缺省 chat）：未放行的群 / 群名单外的人 / 私聊。 */
	kind?: AccessRequestKind;
	/** group = 发在该群里（回复申请人的消息）；dm = 私聊审批人。 */
	mode: "group" | "dm";
	/** 申请发生的会话（私聊申请时是申请人的私聊会话，用来回告他）。 */
	chatId: string;
	chatName?: string;
	requesterId: string;
	approvers: string[];
	/** 带角色的审批人描述（"应用归属人 <at> 、应用管理员 <at>"）；缺省只列 @。 */
	approverLabel?: string;
	/** 谁能点（"仅应用归属人"）；缺省不写。 */
	approverHint?: string;
}

/** 「全局放行此人」的效果说明（卡片里写清楚，免得审批人以为连私聊也放开了）。 */
const ALL_GROUPS_NOTE = "「全局放行此人」：他在所有群里 @ 机器人都能用（写入 `allowUsersAllGroups`），群里其他人照旧，私聊不放开。";

/**
 * 开通申请审批卡：@ 申请人与审批人；按钮只有有审批权的人能点（回调里校验）。
 * 按钮带上申请人和申请类型，审批后要回告他。
 */
export function buildAccessRequestCard(input: AccessRequestCardInput): unknown {
	const kind = input.kind ?? "chat";
	const who = input.approverLabel ?? input.approvers.map(at).join(" ");
	const canClick = input.approverHint ? `（${input.approverHint}可操作）` : "";
	const chatLine = `群：**${input.chatName ?? "未知群"}**（\`${input.chatId}\`）`;
	let content: string[];
	if (kind === "dm") {
		content = [
			`${who}：有人申请私聊机器人`,
			`申请人：${at(input.requesterId)}`,
			"他不在 `allowUsers` 中，放行后可以私聊机器人。",
		];
	} else if (input.mode === "group") {
		content = [
			kind === "chat" ? `${at(input.requesterId)} @ 了机器人，但本群还没有开通。` : `${at(input.requesterId)} @ 了机器人，但不在本群的使用名单里。`,
			`请 ${who} 审批${canClick}。`,
			ALL_GROUPS_NOTE,
		];
	} else {
		content = [
			`${who}：有人申请在群里使用机器人`,
			chatLine,
			`申请人：${at(input.requesterId)}`,
			kind === "chat" ? "该群不在 `allowChats` 中，放行后群里 @ 机器人即可使用。" : "该群只允许名单里的人使用（`groupRules` 的 `allowlist`）。",
			ALL_GROUPS_NOTE,
		];
	}
	const value = { chatId: input.chatId, requester: input.requesterId, kind };
	const button = (label: string, op: string, type: "primary" | "default") => ({
		tag: "column", width: "weighted", weight: 1,
		elements: [{ tag: "button", type, size: "medium", text: { tag: "plain_text", content: label }, value: { op, ...value } }],
	});
	const buttons = kind === "chat"
		? [button("放行此群", "chat.allow", "primary"), button("全局放行此人", "user.allow_all_groups", "default"), button("暂不放行", "chat.deny", "default")]
		: kind === "group_user"
			? [button("加入本群名单", "user.allow_chat", "primary"), button("全局放行此人", "user.allow_all_groups", "default"), button("暂不放行", "user.deny", "default")]
			: [button("放行私聊", "user.allow_dm", "primary"), button("暂不放行", "user.deny", "default")];
	return {
		schema: "2.0",
		config: { wide_screen_mode: true },
		header: { title: { tag: "plain_text", content: kind === "dm" ? "私聊开通申请" : "机器人开通申请" }, template: "orange" },
		body: {
			elements: [
				{ tag: "markdown", content: content.join("\n") },
				{ tag: "column_set", flex_mode: "none", horizontal_spacing: "small", columns: buttons },
			],
		},
	};
}

/** 给申请人的回告（无按钮；群里要 @ 才会有提醒）。标题缺省按群开通写。 */
export function buildAccessNoticeCard(text: string, template: "blue" | "green" | "grey" = "blue", title?: string): unknown {
	return {
		schema: "2.0",
		config: { wide_screen_mode: true },
		header: { title: { tag: "plain_text", content: title ?? (template === "green" ? "本群已开通" : "机器人开通申请") }, template },
		body: { elements: [{ tag: "markdown", content: text }] },
	};
}

/** 把一组 open_id 渲染成 @（卡片 markdown）。 */
export function atList(openIds: string[]): string {
	return openIds.map(at).join(" ");
}

/** 回调后把卡片换成一行结果（按钮失效，避免重复点）。 */
export function buildResultCard(text: string, template: "green" | "grey" | "red" = "green"): unknown {
	return {
		schema: "2.0",
		config: { wide_screen_mode: true },
		header: { title: { tag: "plain_text", content: template === "red" ? "未完成" : "已处理" }, template },
		body: { elements: [{ tag: "markdown", content: text }] },
	};
}
