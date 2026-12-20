/**
 * 应用凭据由 env 提供，运行配置从 config.json 加载并按字段写回。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { BridgeConfig, GroupPolicy, ProgressMode } from "./types.js";
import { DEFAULT_CONFIG } from "./types.js";
import { validateFileConfig } from "./config/schema.js";
import { APPROVAL_MODES, approvalModeEnv, parseApprovalMode } from "./approval/mode.js";
import { atomicWriteJson } from "./runtime/atomic-file.js";
import { RUNTIME_DIR_NAME } from "./runtime/identity.js";

export interface ConfigPaths {
	configFile: string;
	statusFile: string;
	sessionDir: string;
	outboxFile: string;
	dedupeFile: string;
	knownChatsFile: string;
	/** 「始终批准」规则表（pi-permission-system 模式）。 */
	alwaysApprovedFile: string;
	/** DeepSeek 余额快照（`/feishu usage` 的消耗速率依据）。 */
	balanceSnapshotsFile: string;
	/** 按天用量（只记计数，不含正文）。 */
	usageDailyFile: string;
	/** 定时任务表。 */
	cronJobsFile: string;
	/** 表情反馈。 */
	feedbackFile: string;
	/** 模型切换历史（/model 卡片按频率排序）。 */
	modelUsageFile: string;
	/** 导出文件目录（会话导出、诊断包附件）。 */
	exportsDir: string;
	/** `feishu_ask` 还能点的提问卡片。 */
	clarificationsFile: string;
}

export function resolvePaths(homeDir: string): ConfigPaths {
	const dir = join(homeDir, RUNTIME_DIR_NAME);
	return {
		configFile: join(dir, "config.json"),
		statusFile: join(dir, "status.json"),
		sessionDir: join(dir, "sessions"),
		outboxFile: join(dir, "outbox.jsonl"),
		dedupeFile: join(dir, "dedupe.jsonl"),
		knownChatsFile: join(dir, "known-chats.json"),
		alwaysApprovedFile: join(dir, "ps-always-approved.json"),
		balanceSnapshotsFile: join(dir, "deepseek-balance-snapshots.jsonl"),
		usageDailyFile: join(dir, "usage-daily.jsonl"),
		cronJobsFile: join(dir, "cron-jobs.json"),
		feedbackFile: join(dir, "feedback.jsonl"),
		modelUsageFile: join(dir, "model-usage.json"),
		clarificationsFile: join(dir, "clarifications.json"),
		exportsDir: join(dir, "exports"),
	};
}

export function resolveAppLockFile(homeDir: string, appId: string): string {
	const safeAppId = appId.replace(/[^a-zA-Z0-9_-]/g, "_");
	const identity = createHash("sha256").update(appId).digest("hex").slice(0, 12);
	return join(homeDir, RUNTIME_DIR_NAME, `bridge-${safeAppId.slice(0, 48)}-${identity}.lock`);
}

function parseGroupPolicy(v: unknown): GroupPolicy | undefined {
	if (v === "open" || v === "mention" || v === "disabled" || v === "allowlist" || v === "blacklist" || v === "admin_only") return v;
	return undefined;
}

function toBool(v: unknown, dflt: boolean): boolean {
	if (typeof v === "boolean") return v;
	if (v === "true" || v === "1" || v === "yes") return true;
	if (v === "false" || v === "0" || v === "no") return false;
	return dflt;
}

function loadJson<T>(file: string): T | undefined {
	if (!existsSync(file)) return undefined;
	try {
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch (error) {
		throw new Error(`invalid JSON config ${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function requireGroupPolicy(value: unknown, source: string): GroupPolicy {
	const policy = parseGroupPolicy(value);
	if (!policy) throw new Error(`invalid group policy at ${source}: ${String(value)}`);
	return policy;
}

const PROGRESS_MODES: readonly ProgressMode[] = ["off", "new", "all", "verbose"];

/** 进度档位：写错就报错，不静默当默认值（否则「我明明配了 off 却还在发」很难查）。 */
function requireProgressMode(value: unknown, source: string): ProgressMode {
	if (typeof value === "string" && (PROGRESS_MODES as readonly string[]).includes(value)) return value as ProgressMode;
	throw new Error(`invalid progress mode at ${source}: ${String(value)}（可选 ${PROGRESS_MODES.join("/")}）`);
}

/** 非负整数收敛；非法（NaN/负数/非数字）时回退默认，避免把消息行数算成 0 行。 */
function clampCount(value: unknown, fallback: number, minimum: number, source: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`invalid number at ${source}: ${String(value)}`);
	return Math.max(minimum, Math.floor(value));
}

function requireStringArray(value: unknown, source: string): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) throw new Error(`invalid string array at ${source}`);
	return value;
}

function validateGroupRule(value: unknown, source: string): import("./types.js").GroupRule {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`invalid group rule at ${source}`);
	const raw = value as Record<string, unknown>;
	if (raw.requireMention !== undefined && typeof raw.requireMention !== "boolean") throw new Error(`invalid boolean at ${source}.requireMention`);
	if (raw.sessionsPerUser !== undefined && typeof raw.sessionsPerUser !== "boolean") throw new Error(`invalid boolean at ${source}.sessionsPerUser`);
	if (raw.prompt !== undefined && typeof raw.prompt !== "string") throw new Error(`invalid string at ${source}.prompt`);
	if (raw.dailyBudgetUsd !== undefined && (typeof raw.dailyBudgetUsd !== "number" || !Number.isFinite(raw.dailyBudgetUsd) || raw.dailyBudgetUsd < 0)) {
		throw new Error(`invalid number at ${source}.dailyBudgetUsd`);
	}
	let tools: import("./types.js").GroupRule["tools"];
	if (raw.tools !== undefined) {
		if (raw.tools === "readonly" || raw.tools === "standard" || raw.tools === "full") tools = raw.tools;
		else tools = requireStringArray(raw.tools, `${source}.tools`);
	}
	return {
		policy: raw.policy === undefined ? undefined : requireGroupPolicy(raw.policy, `${source}.policy`),
		allowlist: requireStringArray(raw.allowlist, `${source}.allowlist`),
		blacklist: requireStringArray(raw.blacklist, `${source}.blacklist`),
		requireMention: raw.requireMention as boolean | undefined,
		...(raw.prompt !== undefined ? { prompt: raw.prompt as string } : {}),
		...(tools !== undefined ? { tools } : {}),
		...(raw.dailyBudgetUsd !== undefined ? { dailyBudgetUsd: raw.dailyBudgetUsd as number } : {}),
		...(raw.sessionsPerUser !== undefined ? { sessionsPerUser: raw.sessionsPerUser as boolean } : {}),
	};
}

/**
 * 判断 IANA 时区名是否可用。
 *
 * `Intl.DateTimeFormat` 遇到未知时区会抛 `RangeError` —— 配置里一个拼错的时区名
 * 不该把整个桥弄挂，所以这里先探测再用。
 */
function isValidTimezone(value: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: value });
		return true;
	} catch {
		return false;
	}
}

/**
 * 解析展示用时区：FEISHU_TIMEZONE > config.json > 容器 TZ > 默认。
 *
 * 三层是有意的：容器 TZ 决定系统级时间（日志、date），config/环境变量让桥的
 * 展示可以被单独覆盖（比如容器是 UTC 但想让用户看到北京时间）。
 * 任何一层给了无效值都跳过，最终兜底到默认值 —— 绝不因为时区配置写错而启动失败。
 */
export function resolveTimezone(
	fileCfg: Pick<Partial<BridgeConfig>, "timezone">,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const candidates = [env.FEISHU_TIMEZONE, fileCfg.timezone, env.TZ, DEFAULT_CONFIG.timezone];
	for (const candidate of candidates) {
		if (typeof candidate !== "string") continue;
		const value = candidate.trim();
		if (value && isValidTimezone(value)) return value;
	}
	return DEFAULT_CONFIG.timezone;
}

/** 按配置时区格式化时间（面向用户的展示用）。时区无效时退回系统默认，绝不抛。 */
export function formatTimeInZone(timestamp: number, timeZone?: string): string {
	try {
		return new Date(timestamp).toLocaleTimeString("zh-CN", {
			timeZone: timeZone ?? DEFAULT_CONFIG.timezone,
			hour12: false,
		});
	} catch {
		return new Date(timestamp).toLocaleTimeString("zh-CN", { hour12: false });
	}
}

/** 两个变量都未设置时才允许读旧文件凭据。只设置一个时也按 env 整组读取。 */
function envAppCredentials(env: NodeJS.ProcessEnv): Pick<BridgeConfig, "appId" | "appSecret"> | undefined {
	const { FEISHU_APP_ID, FEISHU_APP_SECRET } = env;
	if (FEISHU_APP_ID === undefined && FEISHU_APP_SECRET === undefined) return undefined;
	return { appId: FEISHU_APP_ID?.trim() ?? "", appSecret: FEISHU_APP_SECRET?.trim() ?? "" };
}

/**
 * 合并顺序：默认值 < config.json < env。
 * env 键：FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_DOMAIN / FEISHU_GROUP_POLICY /
 * FEISHU_GROUP_POLICY_BY_CHAT(JSON) / FEISHU_ALLOW_CHATS(csv) / FEISHU_ALLOW_USERS(csv) / FEISHU_ALLOW_USERS_ALL_GROUPS(csv) /
 * FEISHU_ADMINS(csv) / FEISHU_GROUP_ALSO_ON_REPLY / FEISHU_REQUIRE_MENTION / FEISHU_DEBUG。
 */
export function loadConfig(homeDir: string, env: NodeJS.ProcessEnv = process.env): BridgeConfig {
	const paths = resolvePaths(homeDir);
	if (existsSync(paths.configFile)) {
		try { chmodSync(paths.configFile, 0o600); } catch { /* 只读文件系统仍由后续读取决定是否可用 */ }
	}
	return resolveConfig(loadJson<unknown>(paths.configFile), env);
}

/** 从已读取的文件内容及环境变量解析配置，不访问文件系统或修改传入对象。 */
export function resolveConfig(file: unknown, env: NodeJS.ProcessEnv = process.env): BridgeConfig {
	const fileCfg = structuredClone(file ?? {}) as Partial<BridgeConfig> & { footerByChat?: unknown };
	delete fileCfg.footerByChat; // 忽略旧版会话覆盖，保留磁盘原值供回滚。
	const credentials = envAppCredentials(env);
	if (credentials) {
		delete fileCfg.appId;
		delete fileCfg.appSecret;
	}
	// 先按 schema 校验整份文件：类型或取值不对就报出完整字段路径，不带着错配置启动
	validateFileConfig(fileCfg);
	const envMode = approvalModeEnv(env);
	if (envMode !== undefined && !parseApprovalMode(envMode)) {
		throw new Error(`配置无效：环境变量 FEISHU_CHANNEL_APPROVAL_MODE「${envMode}」无效（可选 ${APPROVAL_MODES.join("/")}）`);
	}
	const merged: BridgeConfig = {
		...DEFAULT_CONFIG,
		...fileCfg,
		...credentials,
		// 时区要显式解析：env 的 FEISHU_TIMEZONE 优先于配置文件，跨层兜底到容器 TZ。
		timezone: resolveTimezone(fileCfg, env),
		// 旧版配置可能只保存 enabled/textWindowMs；逐字段合并以继承新增字段的默认上限。
		batch: { ...DEFAULT_CONFIG.batch, ...fileCfg.batch },
		forwarding: { ...DEFAULT_CONFIG.forwarding, ...fileCfg.forwarding },
		approval: {
			...DEFAULT_CONFIG.approval,
			...fileCfg.approval,
			commandPolicy: {
				enabled: fileCfg.approval?.commandPolicy?.enabled ?? DEFAULT_CONFIG.approval.commandPolicy?.enabled ?? true,
				extraReadOnly: fileCfg.approval?.commandPolicy?.extraReadOnly ?? DEFAULT_CONFIG.approval.commandPolicy?.extraReadOnly,
				extraDangerous: fileCfg.approval?.commandPolicy?.extraDangerous ?? DEFAULT_CONFIG.approval.commandPolicy?.extraDangerous,
			},
			// 「始终批准」：env FEISHU_PS_ALWAYS=0 可强制关闭
			plugin: {
				alwaysApprove: envAlwaysApprove(env)
					?? fileCfg.approval?.plugin?.alwaysApprove
					?? DEFAULT_CONFIG.approval.plugin?.alwaysApprove
					?? true,
			},
		},
		// 开关优先级：环境变量 FEISHU_STREAMING_CARD=1/true 可强制打开（便于容器里临时实验），
		// 否则读配置；两者都没有则用默认（关）。
		streamingCard: {
			...(fileCfg.streamingCard?.continuation === true ? { continuation: true } : {}),
			enabled: envStreamingCardEnabled(env)
				?? fileCfg.streamingCard?.enabled
				?? DEFAULT_CONFIG.streamingCard?.enabled
				?? false,
			throttleMs: fileCfg.streamingCard?.throttleMs
				?? DEFAULT_CONFIG.streamingCard?.throttleMs
				?? 1000,
			printFrequencyMs: fileCfg.streamingCard?.printFrequencyMs
				?? DEFAULT_CONFIG.streamingCard?.printFrequencyMs
				?? 50,
			printStep: fileCfg.streamingCard?.printStep
				?? DEFAULT_CONFIG.streamingCard?.printStep
				?? 50,
		},
		runIdleTimeoutMs: fileCfg.runIdleTimeoutMs ?? DEFAULT_CONFIG.runIdleTimeoutMs,
		runToolIdleTimeoutMs: fileCfg.runToolIdleTimeoutMs ?? DEFAULT_CONFIG.runToolIdleTimeoutMs,
		runMaxDurationMs: fileCfg.runMaxDurationMs ?? DEFAULT_CONFIG.runMaxDurationMs,
		allowBots: fileCfg.allowBots ?? DEFAULT_CONFIG.allowBots,
		reaction: { ...DEFAULT_CONFIG.reaction, ...fileCfg.reaction },
		footer: { ...DEFAULT_CONFIG.footer, ...fileCfg.footer },
		usage: { ...DEFAULT_CONFIG.usage, ...fileCfg.usage },
		sessionLifecycle: { ...DEFAULT_CONFIG.sessionLifecycle, ...fileCfg.sessionLifecycle },
		progress: { ...DEFAULT_CONFIG.progress, ...fileCfg.progress },
		workspaces: {
			...DEFAULT_CONFIG.workspaces,
			...fileCfg.workspaces,
			aliases: { ...DEFAULT_CONFIG.workspaces?.aliases, ...fileCfg.workspaces?.aliases },
		},
		groupPolicyByChat: { ...(fileCfg.groupPolicyByChat ?? DEFAULT_CONFIG.groupPolicyByChat) },
		groupRules: { ...(fileCfg.groupRules ?? DEFAULT_CONFIG.groupRules) },
	};
	merged.groupPolicy = requireGroupPolicy((fileCfg as Record<string, unknown>).groupPolicy ?? merged.groupPolicy, "config.groupPolicy");
	// 进度档位与数值：非法值直接报错（静默回默认会让「配了 off 却还在发」变成一道谜题）
	merged.progress = {
		mode: requireProgressMode(merged.progress.mode, "config.progress.mode"),
		showThinking: Boolean(merged.progress.showThinking),
		maxLines: clampCount(merged.progress.maxLines, DEFAULT_CONFIG.progress.maxLines, 1, "config.progress.maxLines"),
		previewChars: clampCount(merged.progress.previewChars, DEFAULT_CONFIG.progress.previewChars, 4, "config.progress.previewChars"),
		keepOnFinish: merged.progress.keepOnFinish !== false,
	};
	if (merged.defaultGroupPolicy !== undefined) merged.defaultGroupPolicy = requireGroupPolicy(merged.defaultGroupPolicy, "config.defaultGroupPolicy");
	for (const [chatId, policy] of Object.entries(merged.groupPolicyByChat)) {
		merged.groupPolicyByChat[chatId] = requireGroupPolicy(policy, `config.groupPolicyByChat.${chatId}`);
	}
	for (const [chatId, rule] of Object.entries(merged.groupRules)) {
		merged.groupRules[chatId] = validateGroupRule(rule, `config.groupRules.${chatId}`);
	}

	// ---- env 覆盖 ----
	if (env.FEISHU_DOMAIN === "feishu" || env.FEISHU_DOMAIN === "lark") merged.domain = env.FEISHU_DOMAIN;
	if (env.FEISHU_GROUP_POLICY) {
		merged.groupPolicy = requireGroupPolicy(env.FEISHU_GROUP_POLICY, "FEISHU_GROUP_POLICY");
	}
	if (env.FEISHU_GROUP_POLICY_BY_CHAT) {
		try {
			const parsed = JSON.parse(env.FEISHU_GROUP_POLICY_BY_CHAT) as Record<string, unknown>;
			const clean: Record<string, GroupPolicy> = {};
			for (const [k, v] of Object.entries(parsed)) {
				clean[k] = requireGroupPolicy(v, `FEISHU_GROUP_POLICY_BY_CHAT.${k}`);
			}
			merged.groupPolicyByChat = clean;
		} catch (error) {
			throw new Error(`invalid FEISHU_GROUP_POLICY_BY_CHAT: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const csv = (v: string | undefined): string[] => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
	if (env.FEISHU_GROUP_RULES) {
		try {
			const parsed = JSON.parse(env.FEISHU_GROUP_RULES) as Record<string, unknown>;
			const clean: Record<string, import("./types.js").GroupRule> = {};
			for (const [k, v] of Object.entries(parsed)) clean[k] = validateGroupRule(v, `FEISHU_GROUP_RULES.${k}`);
			merged.groupRules = clean;
		} catch (error) {
			throw new Error(`invalid FEISHU_GROUP_RULES: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (env.FEISHU_ALLOW_CHATS) merged.allowChats = csv(env.FEISHU_ALLOW_CHATS);
	if (env.FEISHU_ALLOW_USERS) merged.allowUsers = csv(env.FEISHU_ALLOW_USERS);
	if (env.FEISHU_ALLOW_USERS_ALL_GROUPS) merged.allowUsersAllGroups = csv(env.FEISHU_ALLOW_USERS_ALL_GROUPS);
	if (env.FEISHU_ADMINS) merged.admins = csv(env.FEISHU_ADMINS);
	if (env.FEISHU_GROUP_ALSO_ON_REPLY) merged.groupAlsoOnReply = toBool(env.FEISHU_GROUP_ALSO_ON_REPLY, merged.groupAlsoOnReply);
	if (env.FEISHU_REQUIRE_MENTION) merged.requireMention = toBool(env.FEISHU_REQUIRE_MENTION, merged.requireMention);
	if (env.FEISHU_DEBUG) merged.debug = toBool(env.FEISHU_DEBUG, merged.debug);
	// 进度档位环境变量开关（对齐 streamingCard 的 FEISHU_STREAMING_CARD 风格）：
	// 排查“群里太吵/看不到执行过程”时不必改配置文件重挂载。
	if (env.FEISHU_PROGRESS_MODE) {
		merged.progress = { ...merged.progress, mode: requireProgressMode(env.FEISHU_PROGRESS_MODE, "FEISHU_PROGRESS_MODE") };
	}
	if (env.FEISHU_HOME_DIR) {
		// 允许测试注入 home
		const alt = resolvePaths(env.FEISHU_HOME_DIR);
		return { ...merged, sessionDir: alt.sessionDir };
	}
	return merged;
}

/**
 * 旧版整份配置保存接口。运行时命令用 saveConfigFields 按字段写回。
 * 失败静默（只读文件系统不阻塞启动）。
 */
export function saveConfig(homeDir: string, cfg: BridgeConfig, env: NodeJS.ProcessEnv = process.env): boolean {
	try {
		const paths = resolvePaths(homeDir);
		mkdirSync(dirname(paths.configFile), { recursive: true });
		const out = withoutEnvCredentials(cfg, loadJson<Partial<BridgeConfig>>(paths.configFile) ?? {}, env);
		atomicWriteJson(paths.configFile, out, { indent: 2, trailingNewline: false });
		return true;
	} catch {
		return false;
	}
}

/**
 * 只把指定字段（点分路径，如 `footer.enabled`、`approval.autoApprove`）写回 config.json，
 * 其余运行配置保持文件原样。Pod 凭据就绪后，写回时清理旧的文件凭据。
 *
 * 为什么不整份写：运行时配置里有补齐的默认值、启动时从开放平台查到的 implicitAdmins、env 覆盖的值。
 * 整份写回会把默认值"冻结"进文件（以后代码里改默认值不再生效），一次 `/feishu footer off` 就够了。
 */
export function saveConfigFields(homeDir: string, cfg: BridgeConfig, fields: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
	try {
		const paths = resolvePaths(homeDir);
		mkdirSync(dirname(paths.configFile), { recursive: true });
		const out = (loadJson<Record<string, unknown>>(paths.configFile) ?? {}) as Record<string, unknown>;
		const credentials = envAppCredentials(env);
		if (credentials?.appId && credentials.appSecret) {
			delete out.appId;
			delete out.appSecret;
		}
		for (const field of fields) {
			const parts = field.split(".");
			if (parts[0] === "appId" || parts[0] === "appSecret") continue;
			let source: unknown = cfg;
			for (const part of parts) source = (source as Record<string, unknown> | undefined)?.[part];
			let target = out;
			for (const part of parts.slice(0, -1)) {
				const next = target[part];
				if (!next || typeof next !== "object" || Array.isArray(next)) target[part] = {};
				target = target[part] as Record<string, unknown>;
			}
			const leaf = parts.at(-1)!;
			if (source === undefined) delete target[leaf];
			else target[leaf] = JSON.parse(JSON.stringify(source));
		}
		atomicWriteJson(paths.configFile, out, { indent: 2, trailingNewline: false });
		return true;
	} catch {
		return false;
	}
}

/** 单群策略编辑同时迁移该群的旧覆盖。备份只包含旧策略及本次命令将替换的策略。 */
export function saveChatPolicy(
	homeDir: string,
	chatId: string,
	policy: GroupPolicy,
	env: NodeJS.ProcessEnv = process.env,
): { ok: true; legacy?: GroupPolicy } | { ok: false; reason: "env" | "write" } {
	try {
		const simpleEnv = env.FEISHU_GROUP_POLICY_BY_CHAT ? JSON.parse(env.FEISHU_GROUP_POLICY_BY_CHAT) : {};
		if (env.FEISHU_GROUP_RULES || Object.hasOwn(simpleEnv, chatId)) return { ok: false, reason: "env" };
		const { configFile } = resolvePaths(homeDir);
		const out = loadJson<Partial<BridgeConfig>>(configFile) ?? {};
		const oldMap = out.groupPolicyByChat ?? {};
		const oldRule = Object.hasOwn(out.groupRules ?? {}, chatId) ? out.groupRules?.[chatId] : undefined;
		const legacy = Object.hasOwn(oldMap, chatId) ? requireGroupPolicy(oldMap[chatId], "groupPolicyByChat") : undefined;
		if (legacy !== undefined) {
			const key = createHash("sha256").update(chatId).digest("hex");
			atomicWriteJson(join(dirname(configFile), "policy-backups", `${key}.json`), {
				legacy,
				previous: oldRule?.policy === undefined ? undefined : requireGroupPolicy(oldRule.policy, "groupRules.policy"),
			});
			delete oldMap[chatId];
			if (Object.keys(oldMap).length === 0) delete out.groupPolicyByChat;
		}
		out.groupRules = { ...out.groupRules, [chatId]: { ...oldRule, policy } };
		const credentials = envAppCredentials(env);
		if (credentials?.appId && credentials.appSecret) {
			delete out.appId;
			delete out.appSecret;
		}
		atomicWriteJson(configFile, out, { indent: 2, trailingNewline: false });
		return { ok: true, legacy };
	} catch {
		return { ok: false, reason: "write" };
	}
}

/**
 * 兼容旧版整份保存接口。env 生效时，文件凭据沿用原值。
 */
function withoutEnvCredentials(cfg: BridgeConfig, fileCfg: Partial<BridgeConfig>, env: NodeJS.ProcessEnv): Partial<BridgeConfig> {
	const out: Partial<BridgeConfig> = { ...cfg };
	// 启动时查询得到的字段绝不写回文件（换应用后必须重新查询）
	delete out.implicitAdmins;
	delete out.appOwnerId;
	delete out.appAdminIds;
	if (envAppCredentials(env)) {
		for (const key of ["appId", "appSecret"] as const) {
			if (fileCfg[key] === undefined) delete out[key];
			else out[key] = fileCfg[key];
		}
	}
	return out;
}

export function loadJsonFile<T>(file: string): T | undefined {
	return loadJson<T>(file);
}

/** `FEISHU_PS_ALWAYS`：`0`/`false` 关闭「始终批准」，`1`/`true` 打开；未设 = 交给配置文件。 */
function envAlwaysApprove(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
	const raw = env.FEISHU_PS_ALWAYS;
	if (raw === undefined || raw === "") return undefined;
	if (raw === "0" || raw.toLowerCase() === "false") return false;
	if (raw === "1" || raw.toLowerCase() === "true") return true;
	return undefined;
}

/** 环境变量开关：FEISHU_STREAMING_CARD=1|true|yes 打开流式卡片；0|false|no 强制关闭；未设置返回 undefined。 */
function envStreamingCardEnabled(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
	const raw = env.FEISHU_STREAMING_CARD;
	if (raw === undefined || raw === "") return undefined;
	const normalized = raw.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(normalized)) return true;
	if (["0", "false", "no", "off"].includes(normalized)) return false;
	return undefined;
}
