/**
 * 管理类命令：诊断包导出、群策略、页脚、审批模式、「始终批准」规则、提示词、费用上限、重新读取配置、管理员名单。
 * 需要管理员的命令在各自的处理函数里校验（帮助里的 adminOnly 只是标注）。
 */
import type { CommandHandler } from "../dispatch.js";
import type { CommandServices } from "./services.js";
import { formatTimeInZone, resolvePaths, saveChatPolicy, saveConfigFields } from "../../config.js";
import { reloadConfig } from "../../config/reload.js";
import { roleOf, sortByRole, roleLabel, type AdminRole } from "../../runtime/admin-roles.js";
import { loadAppAdmins } from "../../runtime/app-admins.js";
import { effectiveAdmins, ruleForChat } from "../../inbound/admit.js";
import { buildDiagnosticsBundle, writeDiagnosticsBundle } from "../../runtime/diagnostics.js";
import { runDoctor } from "../../runtime/doctor.js";
import { APPROVAL_MODE_LABEL, effectiveApprovalMode, globalApprovalMode, parseApprovalMode } from "../../approval/mode.js";
import { PS_LINK_NAME, PS_MIN_VERSION, piPermissionSystemInstalled, psConfigFile, psLinkStatus } from "../../approval/pi-permission-system.js";
import { loadPsConfig, summarizeApprovalPolicy } from "../../approval/policy-summary.js";
import { buildConversationKey, groupSessionsPerUser } from "../../session/conversation-key.js";
import type { FeishuInboundMessage, GroupPolicy } from "../../types.js";
import { splitGlobalFlag } from "./model.js";

export function adminCommands(svc: CommandServices): Record<string, CommandHandler> {
	return {
		"/feishu export": async ({ msg, isAdmin, reply }) => {
			if (!isAdmin) { reply("仅管理员或应用归属人可导出诊断包"); return; }
			try {
				const bundle = buildDiagnosticsBundle({
					config: svc.rt.config, context: svc.diagnosticsContext(),
					checks: runDoctor({ config: svc.rt.config, paths: resolvePaths(svc.rt.homeDir), transport: svc.rt.transport, diagnostics: svc.diagnosticsContext() }),
					redactPaths: [svc.rt.homeDir, resolvePaths(svc.rt.homeDir).sessionDir, process.cwd()],
				});
				const dir = writeDiagnosticsBundle(svc.rt.homeDir, bundle);
				// 同时以文件形式私聊发给操作的管理员（不必再登录宿主机取）
				const sent = await sendDiagnosticsToAdmin(svc, msg.senderId, bundle);
				reply(`已导出脱敏诊断包：${dir}/（0600，仅含计数与枚举；不含密钥、正文与绝对路径）${sent ? "\n已私聊发送给你。" : ""}`);
			} catch (error) {
				reply(`诊断包导出失败：${error instanceof Error ? error.message.slice(0, 120) : "未知错误"}`);
			}
		},
		"/feishu outbox": ({ args, isAdmin, reply }) => {
			// 死信只活在日志里等于不可运维：管理员要能看见并重投
			if (!isAdmin) { reply("仅管理员或应用归属人可查看或重投发送失败的条目"); return; }
			const outbox = svc.rt.outbox;
			if (!outbox) { reply("outbox 未启用（没有持久投递队列）"); return; }
			const sub = (args[0] ?? "list").toLowerCase();
			if (sub === "list") {
				const failed = outbox.failed(10);
				const total = outbox.stats().failed;
				if (failed.length === 0) { reply("没有发送失败的条目。"); return; }
				reply([
					`发送失败：共 ${total} 条（列出最近 ${failed.length} 条）`,
					...failed.map((entry) => `- ${entry.id.slice(0, 8)} · ${entry.kind} → ${entry.chatId} · 尝试 ${entry.attempts} 次 · ${outboxErrorHint(entry.lastError)}`),
					"重投：/feishu outbox retry <id 前缀|all>（all 跳过待核查）",
					"待核查请先检查原会话，已送达用 /feishu outbox confirm <id 前缀>，未送达才按 ID 重投。",
				].join("\n"));
				return;
			}
			if (sub === "confirm") {
				const id = args[1]?.toLowerCase();
				reply(id && outbox.confirmDelivered(id) ? "已确认送达，不会重投。" : "确认失败，请检查待核查条目的唯一 ID 前缀（至少 8 位）和存储状态。");
				return;
			}
			if (sub === "retry") {
				const target = args[1]?.toLowerCase();
				if (!target) { reply("用法：/feishu outbox retry <id 前缀|all>"); return; }
				const count = target === "all" ? outbox.retryFailed() : outbox.retryFailed([target]);
				reply(count > 0 ? `已重新排队 ${count} 条（失败原因仍在时会再次失败，看日志 feishu.outbox.failed）。` : "没有匹配的失败条目（先 /feishu outbox list 看 id 前缀）。");
				return;
			}
			reply("用法：/feishu outbox list | /feishu outbox retry <id 前缀|all> | /feishu outbox confirm <id 前缀>");
		},
		"/feishu policy": ({ msg, args, isAdmin, reply }) => {
			if (!isAdmin) { reply("仅管理员或应用归属人可修改群策略"); return; }
			if (msg.chatType === "p2p") { reply("群策略只能在群聊或话题中修改"); return; }
			const policy = args[0] as GroupPolicy | undefined;
			if (!policy || !VALID_POLICIES.includes(policy)) { reply(`用法：/feishu policy <${VALID_POLICIES.join("|")}>`); return; }
			const result = setChatPolicy(svc, msg.chatId, policy);
			if (!result.ok) { reply(chatPolicyWriteError(result.reason)); return; }
			const migration = chatPolicyMigration(result.legacy, policy);
			// allowlist / blacklist 靠 groupRules 里的名单生效，名单为空时策略等于全拒 / 全放：
			// 回执只说「已设置」会让人以为限制已生效。
			const rule = ruleForChat(svc.rt.config, msg.chatId);
			if (policy === "allowlist" && (rule?.allowlist?.length ?? 0) === 0) {
				reply(`已设置本群策略：allowlist\n注意：名单为空 = 现在**谁都触发不了**（管理员除外）。加人：config.json 的 groupRules["${msg.chatId}"].allowlist${migration}`);
				return;
			}
			if (policy === "blacklist" && (rule?.blacklist?.length ?? 0) === 0) {
				reply(`已设置本群策略：blacklist\n注意：名单为空 = 现在**谁都能触发**（等于不按名单限制）。加人：config.json 的 groupRules["${msg.chatId}"].blacklist${migration}`);
				return;
			}
			reply(`已设置本群策略：${policy}${migration}`);
		},
		"/feishu config": async ({ msg, args, isAdmin, reply }) => {
			if (!isAdmin) { reply("仅管理员或应用归属人可重新读取配置"); return; }
			if (args[0]?.toLowerCase() !== "reload") { reply("用法：/feishu config reload"); return; }
			reply(await configReloadCommand(svc, msg.senderId));
		},
		"/feishu admins": async ({ msg, args, isAdmin, reply }) => {
			if (!isAdmin) { reply("仅管理员或应用归属人可查看或刷新管理员名单"); return; }
			reply(await appAdminsCommand(svc, args, { prefix: "/feishu admins", operator: msg.senderId }));
		},
		"/feishu footer": ({ msg, rest, isAdmin, reply }) => {
			reply(footerCommand(svc, msg, rest, isAdmin));
		},
		"/feishu approvals": ({ msg, rest, isAdmin, reply }) => {
			reply(approvalsCommand(svc, msg, rest, isAdmin));
		},
		"/feishu always": ({ msg, args, isAdmin, reply }) => {
			// 「始终批准」是持久放行：必须能看、能撤，否则一次点击就等于永久放开一部分审批。
			reply(isAdmin ? alwaysApprovedCommand(svc, args, { prefix: "/feishu always", operator: msg.senderId }) : "仅管理员或应用归属人可查看或撤销「始终批准」规则");
		},
		"/feishu prompt": ({ msg, args, rest, isAdmin, reply }) => {
			reply(handlePromptCommand(svc, msg, args, rest, isAdmin));
		},
		"/feishu budget": ({ msg, args, isAdmin, reply }) => {
			const current = svc.rt.convManager?.budgetStatus(msg.chatId);
			const action = args[0]?.toLowerCase();
			if (!action) {
				reply(current?.limit
					? `本群每日费用上限：$${current.limit}；今日已用 $${current.spent.toFixed(4)}。\n用法：/feishu budget <美元> 设置；/feishu budget off 取消（管理员）。`
					: `本群未设每日费用上限；今日已用 $${(current?.spent ?? 0).toFixed(4)}。\n用法：/feishu budget <美元>（管理员）。`);
				return;
			}
			if (!isAdmin) { reply("仅管理员或应用归属人可设置费用上限"); return; }
			const value = action === "off" ? undefined : Number.parseFloat(action.replace(/^\$/, ""));
			if (value !== undefined && (!Number.isFinite(value) || value <= 0)) { reply("用法：/feishu budget <大于 0 的美元数> | off"); return; }
			const previous = svc.rt.config.groupRules[msg.chatId];
			const next = { ...(previous ?? {}) };
			if (value === undefined) delete next.dailyBudgetUsd;
			else next.dailyBudgetUsd = value;
			svc.rt.config.groupRules[msg.chatId] = next;
			if (saveConfigFields(svc.rt.homeDir, svc.rt.config, [`groupRules.${msg.chatId}.dailyBudgetUsd`])) {
				svc.log.info("feishu.budget.set", { chatId: msg.chatId, value: value ?? null, operator: msg.senderId });
				reply(value === undefined ? "已取消本群每日费用上限。" : `已设置本群每日费用上限：$${value}（超限后新任务暂停到次日，80% 时提醒一次）。`);
			} else {
				if (previous === undefined) delete svc.rt.config.groupRules[msg.chatId];
				else svc.rt.config.groupRules[msg.chatId] = previous;
				reply("预算落盘失败，运行态未修改");
			}
		},
	};
}

/** 可设置的群策略。 */
/**
 * 死信的一条原因说明：与 `feishu.outbox.failed` 的 errorClass + 平台错误码对应。
 * 常见的是「机器人不在群里」「编辑次数用尽」「媒体文件没了」—— 这类重投也没用，先修根因。
 */
function outboxErrorHint(error: string | undefined): string {
	if (!error) return "未知原因";
	if (/230002|not in chat|permission|forbidden|403/i.test(error)) return "机器人在该会话没有发言权限";
	if (/230072|edited/i.test(error)) return "消息编辑次数已达上限";
	if (/ENOENT|no such file/i.test(error)) return "附件文件已不存在";
	return error.slice(0, 60);
}

export const VALID_POLICIES: readonly GroupPolicy[] = ["open", "mention", "disabled", "allowlist", "blacklist", "admin_only"];

/** 设置单群策略（飞书与 TUI 共用；落盘失败回滚运行态 —— 两边语义一致）。 */
export function setChatPolicy(svc: Pick<CommandServices, "rt">, chatId: string, policy: GroupPolicy): ReturnType<typeof saveChatPolicy> {
	const { rt } = svc;
	const result = saveChatPolicy(rt.homeDir, chatId, policy);
	if (result.ok) {
		delete rt.config.groupPolicyByChat[chatId];
		rt.config.groupRules = { ...rt.config.groupRules, [chatId]: { ...rt.config.groupRules[chatId], policy } };
	}
	return result;
}

export function chatPolicyWriteError(reason: "env" | "write"): string {
	return reason === "env" ? "环境变量管理该群策略，请更新环境变量后重启" : "策略落盘失败，运行态未修改";
}

export function chatPolicyMigration(legacy: GroupPolicy | undefined, policy: GroupPolicy): string {
	return legacy === undefined ? "" : `\n旧群覆盖已备份，策略 ${legacy} → ${policy}。`;
}

/**
 * 「始终批准」查看/撤销 —— 飞书 `/feishu always` 与 TUI `/feishu:always` 共用一份逻辑，
 * 不要各写一份（文案与撤销语义会不一致）。身份校验由调用方负责。
 */
export function alwaysApprovedCommand(svc: Pick<CommandServices, "rt" | "log">, args: string[], opts: { prefix: string; operator?: string }): string {
	if (!svc.rt.alwaysApproved) return "「始终批准」已关闭（approval.plugin.alwaysApprove）";
	if (args[0]?.toLowerCase() === "revoke") {
		const pattern = args.slice(1).join(" ").trim();
		if (!pattern) return `用法：${opts.prefix} revoke <规则名>（规则名见 ${opts.prefix}）`;
		const removed = svc.rt.alwaysApproved.remove(pattern);
		svc.log.info("feishu.approval.always_revoked", { pattern, removed, operator: opts.operator ?? "tui" });
		return removed ? `已撤销规则「${pattern}」—— 下次同类请求会重新弹卡。` : `没有找到规则「${pattern}」。`;
	}
	const rules = svc.rt.alwaysApproved.list();
	if (rules.length === 0) return "当前没有「始终批准」的规则（所有 ask 都会弹卡）。";
	const lines = rules.map((rule) => `· ${rule.pattern}（${formatTimeInZone(rule.approvedAt, svc.rt.config.timezone)}${rule.approvedBy ? ` · ${rule.approvedBy}` : ""}）`);
	return [`「始终批准」规则共 ${rules.length} 条：`, ...lines, `用 ${opts.prefix} revoke <规则名> 撤销。`].join("\n");
}

/**
 * 管理员名单查看 / 刷新 —— 飞书 `/feishu admins` 与 TUI `/feishu:admins` 共用。身份校验由调用方负责。
 * `refresh` 重新查询应用归属人与应用管理员（后台改了不用重启）；查询失败时保留原来的名单。
 */
export async function appAdminsCommand(svc: Pick<CommandServices, "rt" | "log">, args: string[], opts: { prefix: string; operator?: string }): Promise<string> {
	const { rt, log } = svc;
	const sub = args[0]?.toLowerCase();
	if (sub && sub !== "refresh") return `用法：${opts.prefix} [refresh]`;
	const name = async (id: string) => {
		const resolved = await rt.transport?.resolveUserName(id).catch(() => undefined);
		return resolved ? `${resolved}（${id}）` : id;
	};
	const describe = async (ids: string[]) => (await Promise.all(sortByRole(rt.config, ids).map(async (id) => `${roleLabel(roleOf(rt.config, id) ?? "admin")} ${await name(id)}`))).join("、");
	const head: string[] = [];
	if (sub === "refresh") {
		const result = await loadAppAdmins(rt, log, { keepOnFailure: true });
		log.info("feishu.config.app_admins_refreshed", { trigger: "command", ok: result.ok, added: result.added.length, removed: result.removed.length, collaboratorsOk: result.collaboratorsOk, operator: opts.operator ?? "tui" });
		if (!result.ok) head.push(`刷新失败：${result.error ?? "未知错误"}。保留原来的名单（需要 application:application:readonly 权限）。`);
		else {
			if (result.added.length === 0 && result.removed.length === 0) head.push("已刷新，应用归属人和应用管理员没有变化。");
			else {
				head.push("已刷新：");
				if (result.added.length) head.push(`· 新增：${await describe(result.added)}`);
				if (result.removed.length) head.push(`· 移除：${(await Promise.all(result.removed.map(name))).join("、")}`);
			}
			if (!result.collaboratorsOk) head.push("查询应用协作者失败，应用管理员保留上次的名单。");
		}
	}
	const groups: Record<AdminRole, string[]> = { owner: [], app_admin: [], admin: [] };
	for (const id of effectiveAdmins(rt.config)) groups[roleOf(rt.config, id) ?? "admin"].push(id);
	const line = async (role: AdminRole, extra = "") => `${roleLabel(role)}${extra}：${groups[role].length ? (await Promise.all(groups[role].map(name))).join("、") : "无"}`;
	const lines = [...head, await line("owner"), await line("app_admin"), await line("admin", "（config.admins）")];
	if (sub !== "refresh") lines.push(`应用归属人和应用管理员在启动时查询；后台改了之后用 ${opts.prefix} refresh 刷新，不用重启。`);
	return lines.join("\n");
}

/** `/feishu prompt [show|set <内容>|clear]` —— 群里改本群设定（管理员），私聊改个人偏好（本人）。 */
function handlePromptCommand(svc: CommandServices, msg: FeishuInboundMessage, args: string[], rest: string, isAdmin: boolean): string {
	const personal = msg.chatType === "p2p";
	const action = args[0]?.toLowerCase() ?? "show";
	const current = personal ? svc.rt.config.userPrompts?.[msg.senderId] : svc.rt.config.groupRules[msg.chatId]?.prompt;
	const scope = personal ? "你的个人提示词" : "本群提示词";
	if (action === "show") {
		return current
			? `${scope}：\n${current}\n\n/feishu prompt set <内容> 修改；/feishu prompt clear 清除。`
			: `${scope}未设置。/feishu prompt set <内容> 设置（${personal ? "只影响你的私聊" : "管理员；会话首轮注入，/new 后对新会话生效"}）。`;
	}
	if (action !== "set" && action !== "clear") return "用法：/feishu prompt [show|set <内容>|clear]";
	if (!personal && !isAdmin) return "仅管理员或应用归属人可修改本群提示词";
	const text = action === "set" ? rest.replace(/^set\s*/i, "").trim() : "";
	if (action === "set" && !text) return "用法：/feishu prompt set <内容>";
	if (text.length > 2_000) return "提示词过长（最多 2000 字）";
	if (personal) {
		const previous = svc.rt.config.userPrompts?.[msg.senderId];
		const next = { ...(svc.rt.config.userPrompts ?? {}) };
		if (text) next[msg.senderId] = text;
		else delete next[msg.senderId];
		svc.rt.config.userPrompts = next;
		if (!saveConfigFields(svc.rt.homeDir, svc.rt.config, [`userPrompts.${msg.senderId}`])) {
			if (previous === undefined) delete svc.rt.config.userPrompts[msg.senderId];
			else svc.rt.config.userPrompts[msg.senderId] = previous;
			return "提示词落盘失败，运行态未修改";
		}
	} else {
		const previous = svc.rt.config.groupRules[msg.chatId];
		const next = { ...(previous ?? {}) };
		if (text) next.prompt = text;
		else delete next.prompt;
		svc.rt.config.groupRules[msg.chatId] = next;
		if (!saveConfigFields(svc.rt.homeDir, svc.rt.config, [`groupRules.${msg.chatId}.prompt`])) {
			if (previous === undefined) delete svc.rt.config.groupRules[msg.chatId];
			else svc.rt.config.groupRules[msg.chatId] = previous;
			return "提示词落盘失败，运行态未修改";
		}
	}
	svc.log.info("feishu.prompt.updated", { scope: personal ? "user" : "chat", chatId: msg.chatId, operator: msg.senderId, cleared: !text });
	return text ? `已更新${scope}（下一轮起生效）。` : `已清除${scope}。`;
}

/**
 * `/feishu config reload`：重新读取 config.json，能热加载的字段立即生效，其余列出来提示重启。
 * 哪些字段能热加载见 config/reload.ts 的 RELOAD_RULES。
 */
async function configReloadCommand(svc: CommandServices, operator: string): Promise<string> {
	const { rt, log } = svc;
	// 会话模式的旧值：groupRules 生效时整个换成新对象，留住旧引用就能比较每个群切换前后
	const before = { groupSessionsPerUser: rt.config.groupSessionsPerUser, groupRules: rt.config.groupRules };
	let result: ReturnType<typeof reloadConfig>;
	try {
		result = reloadConfig(rt.homeDir, rt.config);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log.warn("feishu.config.reload_failed", { operator, error: message });
		return `config.json 有错误，没有应用任何改动：\n${message.slice(0, 500)}`;
	}
	const { applied, restartRequired } = result;
	// 用量提供方是懒建的：丢掉旧的，下次用到时按新配置建
	if (applied.includes("usage")) rt.usageProvider = undefined;
	const sessions = applied.includes("groupSessionsPerUser") || applied.includes("groupRules")
		? await rt.convManager?.releaseSessionsForChats((chatId) => groupSessionsPerUser(before, chatId) !== groupSessionsPerUser(rt.config, chatId))
		: undefined;
	log.info("feishu.config.reloaded", {
		operator, applied, restartRequired,
		...(sessions ? { releasedSessions: sessions.released.length, busySessions: sessions.busy } : {}),
	});
	if (applied.length === 0 && restartRequired.length === 0) return "config.json 与运行中的配置一致，没有改动需要应用。";
	const lines: string[] = [];
	if (applied.length) lines.push(`已生效（${applied.length} 项）：${applied.join("、")}`);
	if (restartRequired.length) lines.push(`要重启才生效（${restartRequired.length} 项，未应用）：${restartRequired.join("、")}`);
	if (sessions?.busy.length) lines.push(`会话模式改了的群里有 ${sessions.busy.length} 个会话还在执行，没有释放；任务结束后空闲回收前，切换前后共用同一个会话文件的人，进度和审批可能对不上。下次改会话模式挑没有任务的时候。`);
	if (applied.length) lines.push("群设定、工具档位、默认工作区只对新会话生效；设了环境变量的字段以环境变量为准。");
	return lines.join("\n");
}

/** 诊断包以文件形式私聊给管理员。 */
async function sendDiagnosticsToAdmin(svc: CommandServices, openId: string, bundle: unknown): Promise<boolean> {
	if (!svc.rt.transport) return false;
	try {
		const fileKey = await svc.rt.transport.uploadFile(`feishu-channel-diagnostics-${Date.now()}.json`, Buffer.from(JSON.stringify(bundle, null, 2), "utf8"));
		await svc.rt.transport.sendToUser(openId, "file", { file_key: fileKey });
		return true;
	} catch (error) {
		svc.log.warn("feishu.diagnostics.dm_failed", { error: error instanceof Error ? error.message : String(error) });
		return false;
	}
}

/**
 * `/feishu approvals [off|builtin|pi-permission-system|reset] [-g]`：不带参数查看当前会话生效的审批策略（任何人）；
 * 带模式只改本会话（内存，重启失效）；`-g` 写进 config.json 并清掉本会话的临时设置；`reset` 回到全局设置。
 */
function approvalsCommand(svc: CommandServices, msg: FeishuInboundMessage, rest: string, isAdmin: boolean): string {
	const { rt, log } = svc;
	const key = buildConversationKey(msg, rt.config);
	const { wantsGlobal, value } = splitGlobalFlag(rest);
	if (!value && !wantsGlobal) {
		return summarizeApprovalPolicy({
			config: rt.config,
			mode: effectiveApprovalMode(rt.config, rt.approvalModeOverrides, key),
			ps: loadPsConfig(psConfigFile()),
			psInstalled: piPermissionSystemInstalled(),
			link: psLinkStatus(),
			...(rt.alwaysApproved ? { alwaysRules: rt.alwaysApproved.list() } : {}),
			pendingApprovals: rt.permissionBridge?.pendingCount() ?? 0,
		});
	}
	const usage = "用法：/feishu approvals [off|builtin|pi-permission-system] [-g]；/feishu approvals reset";
	if (!isAdmin) return "仅管理员或应用归属人可切换审批模式";
	if (value.toLowerCase() === "reset" && !wantsGlobal) {
		const had = rt.approvalModeOverrides.delete(key);
		log.info("feishu.approval.mode_changed", { scope: "session", mode: null, conversationKey: key, operator: msg.senderId });
		const global = globalApprovalMode(rt.config);
		return `${had ? "已清除本会话的临时设置" : "本会话没有临时设置"}，当前按全局：${APPROVAL_MODE_LABEL[global.mode]}`;
	}
	const mode = parseApprovalMode(value);
	if (!mode) return usage;
	const notes: string[] = [];
	if (mode !== "off" && !rt.permissionBridge) notes.push("⚠️ 桥未启动，审批暂不生效");
	if (mode === "pi-permission-system" && !piPermissionSystemInstalled()) notes.push("⚠️ pi-permission-system 未安装，实际按内置审批执行");
	if (mode === "off" && piPermissionSystemInstalled()) notes.push("⚠️ 已安装 pi-permission-system：它的规则仍会独立生效，本扩展关不掉");
	if (mode === "pi-permission-system" && piPermissionSystemInstalled()) {
		const link = psLinkStatus();
		if (!link.versionOk) notes.push(`⚠️ pi-permission-system ${link.version ?? "?"} 版本过低（需要 ≥ ${PS_MIN_VERSION}），它的「询问」不会变成审批卡`);
		else if (!link.inChain) notes.push(`⚠️ pi-permission-system 配置的 authorizerChain 里没有 ${PS_LINK_NAME}，它的「询问」会被直接拒绝`);
	}
	if (!wantsGlobal) {
		rt.approvalModeOverrides.set(key, mode);
		log.info("feishu.approval.mode_changed", { scope: "session", mode, conversationKey: key, operator: msg.senderId });
		return [`本会话审批模式：${APPROVAL_MODE_LABEL[mode]}（临时，重启后失效；加 -g 写入配置）`, ...notes].join("\n");
	}
	const previous = rt.config.approval.mode;
	rt.config.approval.mode = mode;
	if (!saveConfigFields(rt.homeDir, rt.config, ["approval.mode"])) {
		rt.config.approval.mode = previous;
		return "审批模式写入配置失败，运行态未修改";
	}
	rt.approvalModeOverrides.delete(key);
	log.info("feishu.approval.mode_changed", { scope: "global", mode, operator: msg.senderId });
	const effective = globalApprovalMode(rt.config);
	if (effective.source === "env") notes.push(`⚠️ 环境变量 FEISHU_CHANNEL_APPROVAL_MODE 优先，当前实际仍是：${APPROVAL_MODE_LABEL[effective.mode]}`);
	return [`已写入配置：审批模式 ${APPROVAL_MODE_LABEL[mode]}（全局，立即生效；其他会话的临时设置不受影响）`, ...notes].join("\n");
}

function footerCommand(svc: CommandServices, msg: FeishuInboundMessage, rest: string, isAdmin: boolean): string {
	const { rt, log } = svc;
	const { wantsGlobal, value } = splitGlobalFlag(rest);
	const action = value.toLowerCase();
	const usage = "用法：/feishu footer on|off（全局生效，仅管理员或应用归属人可修改）。";
	if (!action && !wantsGlobal) return `全局页脚：${rt.config.footer.enabled ? "开" : "关"}\n${usage}`;
	if (action !== "on" && action !== "off") return usage;
	if (!isAdmin) return "仅管理员或应用归属人可修改页脚设置";

	const enabled = action === "on";
	const previous = rt.config.footer;
	rt.config.footer = { ...previous, enabled };
	if (!saveConfigFields(rt.homeDir, rt.config, ["footer.enabled"])) {
		rt.config.footer = previous;
		return "页脚设置落盘失败，运行态未修改";
	}
	log.info("feishu.footer.toggled", { scope: "global", enabled, operator: msg.senderId });
	return `已${enabled ? "开启" : "关闭"}全局页脚（立即生效）。`;
}
