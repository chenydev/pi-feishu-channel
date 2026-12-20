import { accessApproverHint, accessApproverPolicy, accessApprovers, roleCounts } from "./admin-roles.js";
import { accessSync, constants, existsSync, openSync, closeSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { BridgeConfig } from "../types.js";
import type { ConfigPaths } from "../config.js";
import { effectiveAdmins } from "../inbound/admit.js";
import { existsSync as fileExists, statSync } from "node:fs";
import { unknownConfigFields } from "../config/schema.js";
import { enabledFeatures } from "../features/switches.js";
import { describeApprovalMode, globalApprovalMode } from "../approval/mode.js";
import { PS_LINK_NAME, PS_MIN_VERSION, type PsLinkStatus } from "../approval/pi-permission-system.js";
import { loadJsonFile, resolveConfig } from "../config.js";
import { applyReloadConfig } from "../config/reload.js";
import { assertApiOk, normalizeApiError } from "../outbound/api-errors.js";

export interface DoctorCheck { name: string; ok: boolean; detail: string }

const hasCredentials = (config: BridgeConfig) => Boolean(config.appId?.trim() && config.appSecret?.trim());

/** 使用现有应用客户端只读查询应用元数据。结果只证明该 API 的可用性。 */
export async function probeAppPermission(config: BridgeConfig, transport?: {
	rawRequest(opts: { url: string; method: string; params?: { lang: string } }): Promise<unknown>;
}): Promise<DoctorCheck> {
	const name = "app_read_scope";
	if (!transport || !hasCredentials(config)) return { name, ok: false, detail: "未验证，请先配置凭据并启动飞书桥。" };
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), 3_000); });
		const response = assertApiOk(await Promise.race([transport.rawRequest({
			url: `/open-apis/application/v6/applications/${config.appId}`, method: "GET", params: { lang: "zh_cn" },
		}), deadline]), "doctor app read") as { data?: { app?: unknown } };
		if (!response.data?.app || typeof response.data.app !== "object") {
			return { name, ok: false, detail: "未验证，应用查询响应缺少应用信息。请检查应用状态。" };
		}
		return { name, ok: true, detail: "已验证应用信息读取（application:application:readonly）。" };
	} catch (error) {
		const kind = normalizeApiError(error).errorClass;
		return {
			name, ok: false,
			detail: kind === "permission"
				? "应用信息查询被拒绝，请检查 application:application:readonly 与应用可用范围。也可在 admins 显式配置管理员。"
				: kind === "auth"
					? "应用信息查询鉴权失败，请检查当前应用凭据和 Secret 是否已轮换。"
					: "未验证，应用信息查询失败或超时，请检查网络和应用状态后重试。",
		};
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function writable(path: string): boolean {
	const probe = join(path, `.feishu-doctor-${process.pid}-${randomUUID()}.tmp`);
	try {
		accessSync(path, constants.W_OK);
		const fd = openSync(probe, "wx", 0o600);
		closeSync(fd);
		unlinkSync(probe);
		return true;
	} catch {
		try { unlinkSync(probe); } catch { /* best effort */ }
		return false;
	}
}

export function runDoctor(input: {
	config: BridgeConfig;
	paths: ConfigPaths;
	transport?: { isRunning(): boolean; isConnected(): boolean; getBotIdentity(): { openId?: string } };
	appPermission?: DoctorCheck;
	/** 诊断上下文（缺省时相关项写「未验证」，而不是假通过）。 */
	diagnostics?: {
		lastErrorClass?: string;
		outbox?: { pending: number; failed: number; oldestAgeMs?: number };
		pendingApprovals?: number;
		/** 进程级兜底拦下的未处理 rejection 数。 */
		unhandledRejections?: number;
		budget?: { open: boolean; resumeAt?: number; failures: number };
		piVersion?: string;
		/** 近 5 分钟重连次数（≥10 视为抖动）。 */
		reconnectsLast5m?: number;
		/** 心跳间隔（0 = 关闭；status.json 的 mtime 判据据此给出）。 */
		statusHeartbeatMs?: number;
		now?: number;
		/**
		 * pi-permission-system 授权链环节（全局模式为 pi-permission-system 时才有）。
		 * 环节没生效时 PS 的「询问」一律被拒绝，而桥这边看不到任何调用，所以要在这里说清。
		 */
		psLink?: PsLinkStatus & {
			/** 已挂上环节的会话数。 */
			registered: number;
			/** 「始终批准」规则数 + 规则名（便于发现"谁把审批放开了"）；功能关闭时缺省。 */
			alwaysApproved?: { count: number; patterns: string[] };
		};
	};
}): DoctorCheck[] {
	const outboxParent = dirname(input.paths.outboxFile);
	const diag = input.diagnostics;
	const backlogLines: DoctorCheck[] = [];
	if (diag?.outbox) {
		const { pending, failed, oldestAgeMs } = diag.outbox;
		backlogLines.push({
			name: "backlog",
			ok: failed === 0,
			detail: `pending ${pending} / failed ${failed} / oldest ${Math.round((oldestAgeMs ?? 0) / 1000)}s`,
		});
	}
	if (diag) {
		backlogLines.push({
			name: "error_state",
			ok: !diag.lastErrorClass,
			detail: diag.lastErrorClass ? `最近错误类别：${diag.lastErrorClass}` : "无未处理错误",
		});
		if (diag.budget) {
			backlogLines.push({
				name: "rate_budget",
				ok: !diag.budget.open,
				detail: diag.budget.open
					? `限流冷却中（连续失败 ${diag.budget.failures}，恢复约 ${Math.max(0, Math.round((diag.budget.resumeAt ?? 0) - Date.now()) / 1000)}s；final/审批不受影响）`
					: `正常（连续失败 ${diag.budget.failures}）`,
			});
		}
		backlogLines.push({
			name: "pending_work",
			ok: (diag.pendingApprovals ?? 0) === 0,
			detail: diag.pendingApprovals ? `${diag.pendingApprovals} 个审批等待处理` : "无待审批",
		});
		// 兜底拦下的 rejection：> 0 说明某处漏了 await。兜底让桥继续跑，但这条必须一直亮着
		const leaked = diag.unhandledRejections ?? 0;
		backlogLines.push({
			name: "unhandled_rejection",
			ok: leaked === 0,
			detail: leaked === 0 ? "无" : `${leaked} 次未处理的 rejection（已记日志并继续运行；查 feishu.process.unhandled_rejection）`,
		});
	}
	const psLines: DoctorCheck[] = [];
	if (diag?.psLink) {
		const link = diag.psLink;
		const problems = [
			!link.installed ? "未安装（会退回内置审批）" : undefined,
			link.installed && !link.versionOk ? `版本 ${link.version} 过低（需要 ≥ ${PS_MIN_VERSION}）` : undefined,
			link.installed && !link.inChain ? `authorizerChain 里没有 ${PS_LINK_NAME}（它的「询问」会被一律拒绝）` : undefined,
		].filter(Boolean);
		psLines.push({
			name: "ps_link",
			ok: problems.length === 0,
			detail: problems.length > 0
				? `pi-permission-system：${problems.join("；")}`
				: `pi-permission-system ${link.version} · authorizerChain 已包含 ${PS_LINK_NAME} · 已挂到 ${link.registered} 个会话`,
		});
		if (link.alwaysApproved) {
			const a = link.alwaysApproved;
			psLines.push({
				name: "ps_always_approved",
				ok: true,
				detail: a.count === 0
					? "「始终批准」已开启，当前无放行规则"
					: `「始终批准」放行 ${a.count} 条规则：${a.patterns.slice(0, 3).join("、")}${a.count > 3 ? " …" : ""}`,
			});
		}
	}

	// status.json 心跳新鲜度 —— 健康的桥每 30s 刷一次，mtime 超过 3 个周期就是桥停了（或卡住了）
	const statusLines: DoctorCheck[] = [];
	const heartbeat = diag?.statusHeartbeatMs ?? 30_000;
	if (diag && heartbeat > 0 && fileExists(input.paths.statusFile)) {
		try {
			const ageMs = (diag.now ?? Date.now()) - statSync(input.paths.statusFile).mtimeMs;
			const limit = Math.max(90_000, heartbeat * 3);
			statusLines.push({ name: "status_heartbeat", ok: ageMs <= limit, detail: `status.json ${Math.round(ageMs / 1000)}s 前更新（判据 ≤ ${Math.round(limit / 1000)}s）` });
		} catch { /* 读不到就不报 */ }
	}
	if (diag?.reconnectsLast5m !== undefined) {
		statusLines.push({
			name: "connection_stability",
			ok: diag.reconnectsLast5m < 10,
			detail: diag.reconnectsLast5m >= 10 ? `连接抖动：近 5 分钟重连 ${diag.reconnectsLast5m} 次` : `近 5 分钟重连 ${diag.reconnectsLast5m} 次`,
		});
	}
	// 配置字段、有效性、凭据、待重启项全部依据同一份文件快照。
	let readSucceeded = false;
	try {
		const file = loadJsonFile<Partial<BridgeConfig>>(input.paths.configFile);
		readSucceeded = true;
		if (file !== undefined) {
			const unknown = unknownConfigFields(file);
			statusLines.push({
				name: "config_fields",
				ok: unknown.length === 0,
				detail: unknown.length ? `存在 ${unknown.length} 个未知字段，请对照配置参考检查 config.json 中的拼写或旧字段。` : "全部字段可识别",
			});
			const simple = file?.groupPolicyByChat;
			const rules = file?.groupRules;
			const conflicts = simple && typeof simple === "object"
				? Object.keys(simple).filter((key) => rules?.[key]?.policy !== undefined && rules[key].policy !== simple[key]).length : 0;
			const globalConflict = file?.defaultGroupPolicy !== undefined && file.groupPolicy !== undefined && file.defaultGroupPolicy !== file.groupPolicy;
			statusLines.push({
				name: "legacy_config", ok: !conflicts && !globalConflict,
				detail: conflicts || globalConflict
					? `存在 ${conflicts} 处群策略冲突${globalConflict ? "及全局默认策略冲突" : ""}。旧字段仍优先，请备份后统一 groupPolicy 与 groupRules，并核对准入。`
					: "未发现旧群策略冲突",
			});
		}
		const next = resolveConfig(file);
		statusLines.push({
			name: "config_validity", ok: true, detail: "配置文件及环境变量校验通过。",
		}, {
			name: "config_credentials", ok: hasCredentials(next),
			detail: hasCredentials(next) ? "当前部署凭据已配置" : "当前部署凭据缺失或为空白，请同时检查 FEISHU_APP_ID 与 FEISHU_APP_SECRET。",
		});
		if (input.transport?.isRunning()) {
			const delta = applyReloadConfig(structuredClone(input.config), next);
			statusLines.push({
				name: "config_pending_restart", ok: delta.restartRequired.length === 0,
				detail: delta.restartRequired.length
					? `需重启生效：${delta.restartRequired.join("、")}。${delta.restartRequired.some((key) => key === "appId" || key === "domain") ? "切换应用或域名须使用独立 FEISHU_CHANNEL_HOME。" : "请执行 /feishu:restart，环境变量变更须重启进程或 Pod。"}`
					: "无待重启字段",
			});
		}
	} catch {
		if (!readSucceeded) statusLines.push({ name: "config_fields", ok: false, detail: "config.json 无法读取或不是合法 JSON" });
		statusLines.push({ name: "config_validity", ok: false, detail: "配置文件或环境变量校验失败，请在本机根据配置参考修正；未应用新配置。" });
	}

	return [
		...psLines,
		...statusLines,
		{ name: "credentials", ok: hasCredentials(input.config), detail: hasCredentials(input.config) ? "已配置" : "缺少飞书应用凭据，请检查 FEISHU_APP_ID 和 FEISHU_APP_SECRET" },
		{ name: "transport", ok: Boolean(input.transport?.isConnected()), detail: input.transport?.isConnected() ? "WS 已连接" : input.transport?.isRunning() ? "运行中但未连接，请检查网络与应用长连接设置" : "未启动，请执行 /feishu:start" },
		{ name: "bot_identity", ok: Boolean(input.transport?.getBotIdentity().openId), detail: input.transport?.getBotIdentity().openId ? "已获取" : "未取得 open_id" },
		{ name: "session_dir", ok: existsSync(input.paths.sessionDir) && writable(input.paths.sessionDir), detail: input.paths.sessionDir },
		{ name: "outbox_dir", ok: existsSync(outboxParent) && writable(outboxParent), detail: outboxParent },
		// 必须看「有效管理员」= 显式 admins + 启动时从开放平台查到的归属人/应用管理员。
		// 只看 config.admins 会误报：admins 常常是空的（本来就靠启动时自动查到的归属人），
		// 而判定链全部走 effectiveAdmins —— 只看 admins 会谎报"审批将默认拒绝"，
		// 实际审批卡是点得动的。
		(() => {
			const effective = effectiveAdmins(input.config);
			const counts = roleCounts(input.config, effective);
			return {
				name: "permissions",
				ok: effective.length > 0,
				detail: effective.length > 0
					? `可审批 ${effective.length} 人：应用归属人 ${counts.owner} · 应用管理员 ${counts.app_admin} · 管理员（config.admins）${counts.admin}`
					: "没有任何管理员（显式与隐式都为空）—— 审批卡将无人能点（默认拒绝）。"
						+ "请确认能查到应用归属人（需要 application:application:readonly scope），或在 config.json 的 admins 里显式配置。",
			};
		})(),
		// 开通申请开启时：按 accessApprovers 必须至少有一个能审批的人，否则申请无人可批
		...(input.config.onboarding?.accessRequest ? [(() => {
			const policy = accessApproverPolicy(input.config.onboarding?.accessApprovers);
			const approvers = accessApprovers(input.config, effectiveAdmins(input.config), policy);
			return {
				name: "access_approvers",
				ok: approvers.length > 0,
				detail: approvers.length > 0
					? `群开通审批：${accessApproverHint(policy)}（${approvers.length} 人）`
					: `群开通审批策略为「${accessApproverHint(policy)}」，但没有符合的人 —— 开通申请无人可批。检查是否查到了应用归属人，或放宽 onboarding.accessApprovers`,
			};
		})()] : []),
		// 权限范围在未实际探测前写「未验证」，不假装通过，也不自动发送测试消息
		{ name: "feishu_scopes", ok: false, detail: "未验证（需要真实调用才能确认租户权限；本诊断不会发送测试消息）" },
		...(input.appPermission ? [input.appPermission] : []),
		// 信息项，不判对错：列出打开了哪些默认关闭的能力
		(() => {
			const features = enabledFeatures(input.config);
			return { name: "features", ok: true, detail: features.length ? `已启用：${features.join("、")}` : "无（全部为默认关闭）" };
		})(),
		// 信息项：全局审批模式（会话里的临时设置看 /feishu approvals）
		(() => {
			const approval = globalApprovalMode(input.config);
			return { name: "approval_mode", ok: true, detail: `全局：${describeApprovalMode(approval)}${approval.mode === "off" ? "，工具调用全部直接放行" : ""}` };
		})(),
		{ name: "runtime", ok: true, detail: input.diagnostics?.piVersion ? `Pi ${input.diagnostics.piVersion}` : "Pi 版本未提供" },
		...backlogLines,
	];
}

/**
 * 诊断报告。
 *
 * `detail: false` 是给**非管理员**看的：检查项的 detail 里有宿主绝对路径、配置字段名、
 * 放行规则名（`session_dir`、`ps_always_approved` 等），不该给群里任何被准入的人看到。
 * 结论（哪项异常）仍然给，附一句「详情请管理员看」。
 */
export function formatDoctor(checks: DoctorCheck[], options: { detail?: boolean; onlyProblems?: boolean } = {}): string {
	// 结论版：只列异常项。19 项全绿时一条「全部正常」比刷屏更有用；
	// 有异常时也先看异常，完整清单再发 `/feishu doctor full`。
	if (options.onlyProblems) {
		const failed = checks.filter((check) => !check.ok);
		if (failed.length === 0) return `飞书桥诊断：${checks.length} 项检查全部正常 ✅`;
		return [
			`飞书桥诊断：${checks.length} 项检查，${failed.length} 项异常`,
			...failed.map((check) => `${options.detail === false ? "❌" : "❌"} ${check.name}${options.detail === false ? "" : `: ${check.detail}`}`),
			"完整清单：/feishu doctor full",
		].join("\n");
	}
	if (options.detail === false) {
		const failed = checks.filter((check) => !check.ok);
		return [
			"飞书桥诊断：",
			...checks.map((check) => `${check.ok ? "✅" : "❌"} ${check.name}`),
			...(failed.length > 0 ? [`\n有 ${failed.length} 项异常，详情请管理员发送 /feishu doctor`] : []),
		].join("\n");
	}
	return ["飞书桥诊断：", ...checks.map((check) => `${check.ok ? "✅" : "❌"} ${check.name}: ${check.detail}`)].join("\n");
}
