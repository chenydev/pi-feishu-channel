/**
 * pi 终端界面（TUI）里的 `/feishu:*` 命令：状态、启停、「始终批准」规则、单群策略、管理员名单、debug 日志。
 *
 * TUI 是本地操作（能开 TUI 的人本来就持有进程），不做身份校验；飞书侧的同名命令有管理员校验。
 */
import { resolvePaths, saveConfigFields } from "../config.js";
import { formatDoctor, probeAppPermission, runDoctor } from "../runtime/doctor.js";
import type { ExtensionAPI } from "../pi-types.js";
import type { BridgeRuntime } from "../runtime/bridge-runtime.js";
import type { BridgeLogger } from "../runtime/logger.js";
import type { GroupPolicy } from "../types.js";
import { VALID_POLICIES, alwaysApprovedCommand, appAdminsCommand, chatPolicyMigration, chatPolicyWriteError, setChatPolicy } from "./handlers/admin.js";

export function registerTuiCommands(pi: ExtensionAPI, deps: {
	rt: BridgeRuntime;
	log: BridgeLogger;
	statusText(): string;
	start(): Promise<string>;
	stop(): Promise<string>;
	restart(): Promise<string>;
}): void {
	const { rt, log } = deps;
	pi.registerCommand("feishu:status", {
		description: "飞书桥状态",
		handler: () => deps.statusText(),
	});
	pi.registerCommand("feishu:doctor", {
		description: "检查配置、权限与飞书连接（桥未启动时也可检查）",
		handler: async (_args, ctx) => {
			const appPermission = await probeAppPermission(rt.config, rt.transport);
			const checks = runDoctor({ config: rt.config, paths: resolvePaths(rt.homeDir), transport: rt.transport, appPermission });
			const result = formatDoctor(checks);
			ctx?.ui?.notify(result, checks.some((check) => !check.ok) ? "warning" : "info");
			return result;
		},
	});
	pi.registerCommand("feishu:start", {
		description: "启动飞书桥",
		handler: async () => deps.start(),
	});
	pi.registerCommand("feishu:stop", {
		description: "停止飞书桥",
		handler: async () => deps.stop(),
	});
	pi.registerCommand("feishu:restart", {
		description: "重启飞书桥",
		handler: async () => deps.restart(),
	});
	// 撤销入口：「始终批准」是一条**持久放行**，必须能看、能撤。
	// 没有它，一次点击就等于永久放开一部分审批，而且无人能收回。
	pi.registerCommand("feishu:always", {
		description: "查看/撤销「始终批准」规则：/feishu:always [revoke <规则名>]",
		handler: (_args, _ctx, args: string[]) => alwaysApprovedCommand({ rt, log }, args ?? [], { prefix: "/feishu:always" }),
	});
	pi.registerCommand("feishu:policy", {
		description: "设置单群策略：/feishu:policy <chatId> <open|mention|disabled|allowlist|blacklist|admin_only>",
		handler: (_args, _ctx, args: string[]) => {
			const [chatId, policy] = args;
			if (!chatId || !policy || !VALID_POLICIES.includes(policy as GroupPolicy)) return `用法：/feishu:policy <chatId> <${VALID_POLICIES.join("|")}>`;
			const result = setChatPolicy({ rt }, chatId, policy as GroupPolicy);
			return result.ok
				? `已设置 ${chatId} → ${policy}（已落盘）${chatPolicyMigration(result.legacy, policy as GroupPolicy)}`
				: chatPolicyWriteError(result.reason);
		},
	});
	// 后台换了归属人时，新归属人在飞书里还不被认作管理员，只能在终端刷新
	pi.registerCommand("feishu:admins", {
		description: "查看管理员名单；refresh 重新查询应用归属人和应用管理员：/feishu:admins [refresh]",
		handler: async (_args, _ctx, args: string[]) => appAdminsCommand({ rt, log }, args ?? [], { prefix: "/feishu:admins" }),
	});
	pi.registerCommand("feishu:debug", {
		description: "开关 debug 日志：/feishu:debug on|off",
		handler: (_args, _ctx, args: string[]) => {
			const flag = args[0];
			if (flag !== "on" && flag !== "off") return "用法：/feishu:debug on|off";
			rt.config.debug = flag === "on";
			saveConfigFields(rt.homeDir, rt.config, ["debug"]);
			return `debug = ${rt.config.debug}`;
		},
	});
}
