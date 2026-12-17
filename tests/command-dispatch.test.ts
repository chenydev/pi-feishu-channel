/**
 * 命令分发（commands/dispatch.ts）与各组处理函数（commands/handlers/）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CommandConflictError, CommandDispatcher, type CommandReplier } from "../src/commands/dispatch.js";
import { adminCommands } from "../src/commands/handlers/admin.js";
import { infoCommands } from "../src/commands/handlers/info.js";
import { modelCommands } from "../src/commands/handlers/model.js";
import { sessionCommands } from "../src/commands/handlers/session.js";
import type { CommandServices } from "../src/commands/handlers/services.js";
import { COMMANDS } from "../src/commands/registry.js";
import type { ConversationManager } from "../src/session/conversation-manager.js";
import { BridgeRuntime } from "../src/runtime/bridge-runtime.js";
import type { UsageProvider } from "../src/outbound/usage-provider.js";
import { DEFAULT_CONFIG, type FeishuInboundMessage } from "../src/types.js";

function setup(opts: { cardOk?: boolean; convManager?: Partial<ConversationManager> } = {}) {
	const home = mkdtempSync(join(tmpdir(), "cmd-dispatch-"));
	const rt = new BridgeRuntime();
	rt.homeDir = home;
	rt.config = structuredClone({ ...DEFAULT_CONFIG, admins: ["ou_admin"] });
	if (opts.convManager) rt.convManager = opts.convManager as ConversationManager;
	const logs: Array<{ msg: string; meta: unknown }> = [];
	const push = (msg: string, meta?: unknown) => { logs.push({ msg, meta }); };
	const log = { debug: push, info: push, warn: push, error: push };
	const replies: string[] = [];
	const cards: string[] = [];
	const replier = (): CommandReplier => ({
		reply: (text) => { replies.push(text); },
		trySendCard: async (_card, what) => { cards.push(what); return opts.cardOk ?? false; },
	});
	const svc: CommandServices = {
		rt, log,
		piCommands: () => [{ name: "review", source: "prompt" }],
		statusText: () => "STATUS",
		diagnosticsContext: () => ({}) as ReturnType<CommandServices["diagnosticsContext"]>,
		usageProvider: () => ({}) as UsageProvider,
	};
	const dispatcher = new CommandDispatcher({ log, isAdmin: (msg) => rt.config.admins.includes(msg.senderId), replier, piCommands: svc.piCommands })
		.register("info", infoCommands(svc))
		.register("admin", adminCommands(svc))
		.register("session", sessionCommands(svc))
		.register("model", modelCommands(svc));
	const send = (text: string, over: Partial<FeishuInboundMessage> = {}) => dispatcher.dispatch({
		messageId: "om_1", chatId: "oc_g", chatType: "group", senderId: "ou_user", isBot: false, msgType: "text",
		text, mentions: [], resources: [], raw: undefined, ts: Date.now(), ...over,
	} as FeishuInboundMessage);
	const savedConfig = () => JSON.parse(readFileSync(join(home, "feishu-channel", "config.json"), "utf8"));
	return { rt, dispatcher, send, replies, cards, logs, savedConfig, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

test("命令分发：注册表里的命令除 /cron（随定时任务能力登记）外都有处理函数", () => {
	const { dispatcher, cleanup } = setup();
	try {
		const handled = new Set(Object.keys(dispatcher.commands()));
		const missing = COMMANDS.map((spec) => spec.name).filter((name) => !handled.has(name));
		assert.deepEqual(missing, ["/cron"]);
	} finally { cleanup(); }
});

test("命令分发：登记注册表外的命令名、重复登记同一命令都在启动时报错", () => {
	const { dispatcher, logs, cleanup } = setup();
	try {
		assert.throws(() => dispatcher.register("x", { "/nope": () => undefined }), /不在注册表里/);
		assert.throws(() => dispatcher.register("x", { "/new": () => undefined }), (error: unknown) => error instanceof CommandConflictError && error.owners[0] === "session");
		assert.ok(logs.some((l) => l.msg === "feishu.command.handler_conflict"));
	} finally { cleanup(); }
});

test("命令分发：普通消息不处理；打错的命令给纠错提示；pi 自己的命令不误伤", async () => {
	const { send, replies, cleanup } = setup();
	try {
		assert.equal(await send("你好"), false);
		assert.equal(await send("/hlep"), true);
		assert.match(replies[0], /是否想用 \/help/);
		assert.equal(await send("/review"), false, "pi 的命令交给会话");
	} finally { cleanup(); }
});

test("命令分发：别名解析到规范名并记录 feishu.command", async () => {
	const { send, replies, logs, cleanup } = setup({ convManager: { stopConversation: async () => false } as Partial<ConversationManager> });
	try {
		await send("/stop");
		assert.equal(replies[0], "当前没有正在执行的任务");
		await send("/h");
		assert.ok(logs.filter((l) => l.msg === "feishu.command").map((l) => (l.meta as { command: string }).command).includes("/help"));
	} finally { cleanup(); }
});

test("命令分发：/reload 由桥处理，重载当前会话", async () => {
	const calls: string[] = [];
	const { send, replies, cleanup } = setup({
		convManager: { reloadConversation: async (msg: FeishuInboundMessage) => { calls.push(msg.text); return "已重新加载"; } } as Partial<ConversationManager>,
	});
	try {
		assert.equal(await send("/reload"), true, "由桥处理，不交给 pi");
		assert.deepEqual(calls, ["/reload"]);
		assert.deepEqual(replies, ["已重新加载"]);
	} finally { cleanup(); }
});

test("命令分发：拦截器先于命令解析", async () => {
	const { dispatcher, send, replies, cleanup } = setup();
	try {
		dispatcher.intercept("bang", (msg) => { if (!msg.text.startsWith("!")) return false; replies.push("intercepted"); return true; });
		assert.equal(await send("!ls"), true);
		assert.deepEqual(replies, ["intercepted"]);
	} finally { cleanup(); }
});

test("查看类命令：/help 卡片发送失败时退回文本", async () => {
	const { send, replies, cards, cleanup } = setup({ cardOk: false });
	try {
		await send("/help");
		assert.deepEqual(cards, ["help"]);
		assert.match(replies[0], /\/new/);
		assert.match(replies[0], /\/help <命令>/);
	} finally { cleanup(); }
});

test("查看类命令：/help <命令> 回复该命令的详细用法；命令名可带 / 、用别名或两段式，打错时给建议", async () => {
	const { send, replies, cards, cleanup } = setup({ cardOk: true });
	try {
		await send("/help workspace");
		assert.deepEqual(cards, [], "单条帮助发文本，不发卡片");
		assert.match(replies.at(-1) ?? "", /^\/workspace \[别名\]/);
		assert.match(replies.at(-1) ?? "", /· \/workspace add <别名> <绝对路径>：登记目录/);
		assert.match(replies.at(-1) ?? "", /· \/workspace default <别名>\|reset：/);
		await send("/help /q");
		assert.match(replies.at(-1) ?? "", /^\/queue <内容> \| list \| clear（别名 \/q）\n排队/);
		assert.doesNotMatch(replies.at(-1) ?? "", /·/, "没写 details 的命令只有用法和描述");
		await send("/help feishu approvals");
		assert.match(replies.at(-1) ?? "", /^\/feishu approvals \[off/);
		await send("/help workspce");
		assert.match(replies.at(-1) ?? "", /没有这个命令：\/workspce，是否想看 \/help workspace？/);
		await send("/help");
		assert.deepEqual(cards, ["help"]);
	} finally { cleanup(); }
});

test("管理类命令：群策略只有管理员能改，改动写入配置文件；私聊里不能改", async () => {
	const { send, replies, rt, savedConfig, cleanup } = setup();
	try {
		await send("/feishu policy admin_only");
		assert.equal(replies.at(-1), "仅管理员或应用归属人可修改群策略");
		await send("/feishu policy admin_only", { chatType: "p2p", senderId: "ou_admin" });
		assert.equal(replies.at(-1), "群策略只能在群聊或话题中修改");
		await send("/feishu policy bogus", { senderId: "ou_admin" });
		assert.match(replies.at(-1) ?? "", /^用法/);
		await send("/feishu policy admin_only", { senderId: "ou_admin" });
		assert.equal(replies.at(-1), "已设置本群策略：admin_only");
		assert.equal(rt.config.groupRules.oc_g?.policy, "admin_only");
		assert.equal(savedConfig().groupRules.oc_g.policy, "admin_only");
	} finally { cleanup(); }
});

test("管理类命令：费用上限的设置与取消", async () => {
	const { send, replies, rt, cleanup } = setup({ convManager: { budgetStatus: () => ({ spent: 0, limit: undefined }) } as unknown as Partial<ConversationManager> });
	try {
		await send("/feishu budget 5");
		assert.equal(replies.at(-1), "仅管理员或应用归属人可设置费用上限");
		await send("/feishu budget -1", { senderId: "ou_admin" });
		assert.match(replies.at(-1) ?? "", /^用法/);
		await send("/feishu budget 5", { senderId: "ou_admin" });
		assert.equal(rt.config.groupRules.oc_g?.dailyBudgetUsd, 5);
		await send("/feishu budget off", { senderId: "ou_admin" });
		assert.equal(rt.config.groupRules.oc_g?.dailyBudgetUsd, undefined);
	} finally { cleanup(); }
});

test("管理类命令：私聊改个人提示词不需要管理员，群提示词需要", async () => {
	const { send, replies, rt, cleanup } = setup();
	try {
		await send("/feishu prompt set 用中文回答", { chatType: "p2p" });
		assert.equal(rt.config.userPrompts?.ou_user, "用中文回答");
		await send("/feishu prompt set 群设定");
		assert.equal(replies.at(-1), "仅管理员或应用归属人可修改本群提示词");
	} finally { cleanup(); }
});

test("会话类命令：多人共用的会话导出需要非管理员确认", async () => {
	const exported: string[] = [];
	const { send, replies, rt, cleanup } = setup({ convManager: { exportConversation: async (_m: unknown, f: string) => { exported.push(f); return "ok"; } } as unknown as Partial<ConversationManager> });
	try {
		rt.config.groupSessionsPerUser = false; // 群里所有人共用一个会话
		await send("/export md");
		assert.match(replies.at(-1) ?? "", /确认导出请发送 \/export md confirm/);
		await send("/export md confirm");
		await send("/export md", { chatType: "p2p", chatId: "oc_dm" });
		assert.deepEqual(exported, ["md", "md"]);
	} finally { cleanup(); }
});

test("模型类命令：/model -g 对非管理员只提示需要管理员", async () => {
	const { send, replies, cleanup } = setup({ convManager: { commands: { modelConversation: async () => "已切换模型：p/m" } } as unknown as Partial<ConversationManager> });
	try {
		await send("/model p/m -g");
		assert.equal(replies.at(-1), "已切换模型：p/m\n（--global/-g 需要管理员或应用归属人）");
	} finally { cleanup(); }
});

test("/feishu policy：切到 allowlist / blacklist 但名单为空时必须说清实际效果", async () => {
	const { send, replies, rt, cleanup } = setup();
	try {
		await send("/feishu policy allowlist", { senderId: "ou_admin" });
		assert.match(replies.at(-1) ?? "", /已设置本群策略：allowlist/);
		assert.match(replies.at(-1) ?? "", /谁都触发不了/, "空名单 = 全拒，回执不能只说已设置");
		assert.equal(rt.config.groupRules.oc_g?.policy, "allowlist");

		await send("/feishu policy blacklist", { senderId: "ou_admin" });
		assert.match(replies.at(-1) ?? "", /谁都能触发/, "空黑名单 = 全放");

		await send("/feishu policy open", { senderId: "ou_admin" });
		assert.equal(replies.at(-1), "已设置本群策略：open", "无名单依赖的策略照旧简洁");
	} finally { cleanup(); }
});

test("/feishu dropstats：管理员看到按原因的丢弃分布，其他人只看一句拒绝", async () => {
	const { rt, send, replies, cleanup } = setup();
	try {
		rt.pipeline = {
			getStats: () => ({
				total: 10, duplicate: 1, batched: 0, dropped: 4, dispatched: 5, recovered: 0,
				dropsByReason: { bots_disabled: 3, bot_not_mentioned: 1 },
			}),
		} as never;
		await send("/feishu dropstats", { senderId: "ou_admin" });
		assert.match(replies.at(-1) ?? "", /丢弃 4 \/ 共收到 10/);
		assert.match(replies.at(-1) ?? "", /bots_disabled: 3（发送者是 bot 但不在 allowBots/);
		assert.match(replies.at(-1) ?? "", /bot_not_mentioned: 1/);

		await send("/feishu dropstats", { senderId: "ou_user" });
		assert.equal(replies.at(-1), "仅管理员或应用归属人可查看丢弃统计");
	} finally { cleanup(); }
});

test("/feishu outbox：列出失败条目并按 id 前缀重投；无匹配时明确回执", async () => {
	const { rt, send, replies, cleanup } = setup();
	try {
		let retried: string[] | undefined;
		rt.outbox = {
			stats: () => ({ failed: 2 }),
			failed: () => ([
				{ id: "abcd1234-0000", dedupeKey: "k1:final", laneKey: "l", kind: "final", attempts: 5, lastError: "230002 bot not in chat", updatedAt: 1, chatId: "oc_g" },
				{ id: "efgh5678-0000", dedupeKey: "k2:final", laneKey: "l", kind: "final", attempts: 5, lastError: "ENOENT", updatedAt: 2, chatId: "oc_g" },
			]),
			retryFailed: (ids?: string[]) => { retried = ids; return 1; },
		} as never;

		await send("/feishu outbox list", { senderId: "ou_admin" });
		assert.match(replies.at(-1) ?? "", /发送失败：共 2 条/);
		assert.match(replies.at(-1) ?? "", /abcd1234 .* 机器人在该会话没有发言权限/);
		assert.match(replies.at(-1) ?? "", /efgh5678 .* 附件文件已不存在/);

		await send("/feishu outbox retry efgh", { senderId: "ou_admin" });
		assert.deepEqual(retried, ["efgh"]);
		assert.match(replies.at(-1) ?? "", /已重新排队 1 条/);

		await send("/feishu outbox retry all", { senderId: "ou_admin" });
		assert.equal(retried, undefined, "all 走的是不带参数的重投");

		await send("/feishu outbox list", { senderId: "ou_user" });
		assert.equal(replies.at(-1), "仅管理员或应用归属人可查看或重投发送失败的条目");
	} finally { cleanup(); }
});
