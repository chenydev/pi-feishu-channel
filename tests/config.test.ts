import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, saveChatPolicy, saveConfig, saveConfigFields, resolvePaths, resolveTimezone, formatTimeInZone } from "../src/config.js";
import { policyForChat, requireMentionForChat } from "../src/inbound/admit.js";
import { DEFAULT_CONFIG } from "../src/types.js";

function withConfigFile(value: unknown, run: (home: string) => void): void {
	const home = mkdtempSync(join(tmpdir(), "pi-feishu-channel-config-"));
	try {
		mkdirSync(join(home, "feishu-channel"), { recursive: true });
		writeFileSync(join(home, "feishu-channel", "config.json"), JSON.stringify(value));
		run(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

test("群策略：旧配置沿用原优先级，单群迁移不改变其他群", () => {
	withConfigFile({
		appSecret: "private-secret",
		groupPolicy: "mention",
		defaultGroupPolicy: "admin_only",
		groupPolicyByChat: { oc_a: "open", oc_b: "disabled" },
		groupRules: { oc_a: { policy: "blacklist", requireMention: true, prompt: "private-prompt" } },
	}, (home) => {
		const before = loadConfig(home, {});
		assert.equal(policyForChat(before, "oc_a"), "open");
		assert.equal(policyForChat(before, "oc_b"), "disabled");
		assert.equal(policyForChat(before), "admin_only");
		assert.equal(requireMentionForChat(before, "oc_a"), true);
		assert.deepEqual(saveChatPolicy(home, "oc_a", "allowlist", {}), { ok: true, legacy: "open" });
		const after = loadConfig(home, {});
		assert.equal(policyForChat(after, "oc_a"), "allowlist");
		assert.equal(policyForChat(after, "oc_b"), "disabled");
		assert.equal(policyForChat(after), "admin_only");
		assert.equal(requireMentionForChat(after, "oc_a"), true);
		assert.equal(after.groupRules.oc_a?.prompt, "private-prompt");
		assert.deepEqual(after.groupPolicyByChat, { oc_b: "disabled" });
		const backupDir = join(dirname(resolvePaths(home).configFile), "policy-backups");
		const [file] = readdirSync(backupDir);
		assert.ok(file);
		assert.deepEqual(JSON.parse(readFileSync(join(backupDir, file), "utf8")), { legacy: "open", previous: "blacklist" });
	});
});

test("群策略：按启动优先级避免写入被环境变量屏蔽的配置", () => {
	withConfigFile({ groupPolicyByChat: { oc_a: "mention" } }, (home) => {
		const env = { FEISHU_GROUP_POLICY_BY_CHAT: JSON.stringify({ oc_a: "disabled" }) };
		assert.equal(policyForChat(loadConfig(home, env), "oc_a"), "disabled");
		assert.deepEqual(saveChatPolicy(home, "oc_a", "allowlist", env), { ok: false, reason: "env" });
		assert.deepEqual(saveChatPolicy(home, "oc_a", "allowlist", { FEISHU_GROUP_RULES: "{}" }), { ok: false, reason: "env" });
		assert.equal(policyForChat(loadConfig(home, {}), "oc_a"), "mention");
		assert.ok(saveChatPolicy(home, "oc_b", "admin_only", env).ok);
		assert.equal(policyForChat(loadConfig(home, env), "oc_b"), "admin_only");
	});
});

test("群策略：迁移备份失败时保留原配置", () => {
	withConfigFile({ groupPolicyByChat: { oc_a: "mention" } }, (home) => {
		const { configFile } = resolvePaths(home);
		const before = readFileSync(configFile, "utf8");
		writeFileSync(join(dirname(configFile), "policy-backups"), "");
		assert.deepEqual(saveChatPolicy(home, "oc_a", "open", {}), { ok: false, reason: "write" });
		assert.equal(readFileSync(configFile, "utf8"), before);
	});
});

test("config：env 支持 blacklist/admin_only 全部策略值", () => {
	const blacklist = loadConfig("/not-used", { FEISHU_GROUP_POLICY: "blacklist" });
	assert.equal(blacklist.groupPolicy, "blacklist");
	const adminOnly = loadConfig("/not-used", {
		FEISHU_GROUP_POLICY: "admin_only",
		FEISHU_GROUP_RULES: JSON.stringify({ oc_admin: { policy: "admin_only" } }),
	});
	assert.equal(adminOnly.groupPolicy, "admin_only");
	assert.equal(adminOnly.groupRules.oc_admin?.policy, "admin_only");
});

test("config：旧文件的部分 batch 配置继承容量默认值", () => {
	withConfigFile({ batch: { enabled: false, textWindowMs: 900 } }, (home) => {
		const cfg = loadConfig(home, {});
		assert.deepEqual(cfg.batch, {
			enabled: false,
			textWindowMs: 900,
			debounceMs: 800,
			media: false,
			maxMessages: 8,
			maxChars: 12_000,
		});
	});
});

test("config：非法策略与损坏 JSON 明确报错", () => {
	const home = mkdtempSync(join(tmpdir(), "feishu-config-invalid-"));
	try {
		assert.throws(() => loadConfig(home, { FEISHU_GROUP_POLICY: "typo" }), /invalid group policy/);
		const paths = resolvePaths(home);
		mkdirSync(dirname(paths.configFile), { recursive: true });
		writeFileSync(paths.configFile, "{broken", "utf8");
		assert.throws(() => loadConfig(home, {}), /invalid JSON config/);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("config：非法 group rule 字段 fail-fast，并收紧已有配置权限", () => {
	assert.throws(
		() => loadConfig("/not-used", { FEISHU_GROUP_RULES: JSON.stringify({ oc: { allowlist: "ou_user" } }) }),
		/invalid string array/,
	);
	withConfigFile({ appSecret: "secret", groupRules: {} }, (home) => {
		const file = resolvePaths(home).configFile;
		writeFileSync(file, JSON.stringify({ appSecret: "secret", groupRules: {} }), { mode: 0o644 });
		loadConfig(home, {});
		assert.equal(statSync(file).mode & 0o777, 0o600);
	});
});

test("config：「始终批准」默认开，配置文件可关，env 优先于文件", () => {
	withConfigFile({}, (home) => {
		assert.equal(loadConfig(home, {}).approval.plugin?.alwaysApprove, true, "默认开（要管理员主动点卡才生效）");
	});
	withConfigFile({ approval: { autoApprove: [], timeoutMs: 1000, plugin: { alwaysApprove: false } } }, (home) => {
		assert.equal(loadConfig(home, {}).approval.plugin?.alwaysApprove, false);
		assert.equal(loadConfig(home, { FEISHU_PS_ALWAYS: "1" }).approval.plugin?.alwaysApprove, true, "env 优先");
	});
});

// ---------------------------------------------------------------- 时区解析 ----
// 背景：容器基础镜像是 UTC，而用户在上海。不显式指定时区时，
// 「最近消息」这类展示会差 8 小时。解析要跨层兜底，且不能被拼错的时区弄挂。

test("时区：FEISHU_TIMEZONE 环境变量优先于配置文件", () => {
	assert.equal(resolveTimezone({ timezone: "UTC" }, { FEISHU_TIMEZONE: "Asia/Shanghai" }), "Asia/Shanghai");
});

test("时区：没有 FEISHU_TIMEZONE 时用配置文件的", () => {
	assert.equal(resolveTimezone({ timezone: "Europe/London" }, {}), "Europe/London");
});

test("时区：配置缺失时跟随容器 TZ", () => {
	assert.equal(resolveTimezone({}, { TZ: "Asia/Tokyo" }), "Asia/Tokyo");
});

test("时区：全都没有时兜底到 Asia/Shanghai", () => {
	assert.equal(resolveTimezone({}, {}), "Asia/Shanghai");
});

test("时区：无效值跳过而不是抛异常（拼错的时区不该把桥弄挂）", () => {
	assert.equal(resolveTimezone({ timezone: "Not/AZone" }, {}), "Asia/Shanghai");
	// 坏值在前、好值在后时应当用好的那个
	assert.equal(resolveTimezone({ timezone: "Bad/Zone" }, { FEISHU_TIMEZONE: "Asia/Shanghai" }), "Asia/Shanghai");
	// 空串同样跳过
	assert.equal(resolveTimezone({ timezone: "   " }, { TZ: "Asia/Shanghai" }), "Asia/Shanghai");
});

test("时区：formatTimeInZone 按指定时区格式化，且无效时区不抛", () => {
	// 2026-01-01T00:00:00Z → 上海是 08:00
	const noon = Date.UTC(2026, 0, 1, 0, 0, 0);
	assert.match(formatTimeInZone(noon, "Asia/Shanghai"), /^08:00/);
	// UTC 下是 00:00
	assert.match(formatTimeInZone(noon, "UTC"), /^00:00/);
	// 无效时区退回系统默认，但不抛
	assert.doesNotThrow(() => formatTimeInZone(noon, "Bad/Zone"));
});

test("页脚默认全局关闭，旧会话设置不再覆盖全局值", () => {
	for (const enabled of [false, true]) {
		withConfigFile({ ...(enabled ? { footer: { enabled } } : {}), footerByChat: { oc_a: !enabled } }, (home) => {
			const cfg = loadConfig(home, {});
			assert.equal(cfg.footer.enabled, enabled);
			assert.equal("footerByChat" in cfg, false);
		});
	}
});

test("进度档位：默认 all，env 可覆盖，非法值报错而不是静默回默认", () => {
	assert.deepEqual(loadConfig("/not-used", {}).progress, DEFAULT_CONFIG.progress, "缺省沿用默认（all + 保留）");

	for (const mode of ["off", "new", "all", "verbose"]) {
		assert.equal(loadConfig("/not-used", { FEISHU_PROGRESS_MODE: mode }).progress.mode, mode);
	}
	// 写错了要让启动失败，否则「我明明配了 off 却还在发」无从排查
	assert.throws(() => loadConfig("/not-used", { FEISHU_PROGRESS_MODE: "quiet" }), /invalid progress mode/);
});

test("进度档位：文件里非法 mode / 数值 / 开关 fail-fast", () => {
	withConfigFile({ progress: { mode: "off", maxLines: 2, previewChars: 12, keepOnFinish: false } }, (home) => {
		const cfg = loadConfig(home, {});
		assert.equal(cfg.progress.mode, "off");
		assert.equal(cfg.progress.maxLines, 2);
		assert.equal(cfg.progress.previewChars, 12);
		assert.equal(cfg.progress.keepOnFinish, false);
	});

	withConfigFile({ progress: { mode: "quiet" } }, (home) => {
		assert.throws(() => loadConfig(home, {}), /config\.progress\.mode：进度档位「quiet」无效（可选 off\/new\/all\/verbose）/);
	});
	withConfigFile({ progress: { maxLines: "很多" } }, (home) => {
		assert.throws(() => loadConfig(home, {}), /config\.progress\.maxLines：必须是数字/);
	});
	withConfigFile({ progress: { maxLines: 0 } }, (home) => {
		assert.equal(loadConfig(home, {}).progress.maxLines, 1, "行数下限收敛到 1，不能配成 0 行");
	});
	withConfigFile({ progress: { previewChars: 0 } }, (home) => {
		assert.equal(loadConfig(home, {}).progress.previewChars, 4, "预览下限收敛到 4");
	});
	withConfigFile({ progress: { keepOnFinish: "yes" } }, (home) => {
		assert.throws(() => loadConfig(home, {}), /config\.progress\.keepOnFinish：必须是 true\/false/, "开关写成字符串要报错，而不是静默当成 true");
	});
});

test("进度档位：env 覆盖优先于文件", () => {
	withConfigFile({ progress: { mode: "off" } }, (home) => {
		assert.equal(loadConfig(home, { FEISHU_PROGRESS_MODE: "all" }).progress.mode, "all");
		assert.equal(loadConfig(home, {}).progress.mode, "off");
	});
});

const fileCredentials = { appId: "cli_file", appSecret: "file-secret" };
const envCredentials = { FEISHU_APP_ID: "cli_env", FEISHU_APP_SECRET: "env-secret" };
const incompleteCredentialEnvs = [
	{ ...envCredentials, FEISHU_APP_ID: " \t" },
	{ ...envCredentials, FEISHU_APP_SECRET: "\n " },
	{ FEISHU_APP_ID: " ", FEISHU_APP_SECRET: " " },
	{ FEISHU_APP_ID: envCredentials.FEISHU_APP_ID },
	{ FEISHU_APP_SECRET: envCredentials.FEISHU_APP_SECRET },
	{ ...envCredentials, FEISHU_APP_SECRET: "" },
	{ ...envCredentials, FEISHU_APP_ID: "" },
	{ FEISHU_APP_ID: "" },
];

test("应用凭据：两个 env 齐全时整组覆盖文件凭据", () => {
	withConfigFile(fileCredentials, (home) => {
		const { appId, appSecret } = loadConfig(home, envCredentials);
		assert.equal(appId, envCredentials.FEISHU_APP_ID, "Pod 注入的 App ID 优先于旧文件");
		assert.equal(appSecret, envCredentials.FEISHU_APP_SECRET, "Pod 注入的 App Secret 与 App ID 同源");
	});
});

test("应用凭据：两个 env 都未设置时读取旧文件", () => {
	withConfigFile(fileCredentials, (home) => {
		const { appId, appSecret } = loadConfig(home, {});
		assert.deepEqual({ appId, appSecret }, fileCredentials, "旧部署可以沿用原文件凭据启动");
	});
});

test("应用凭据：env 缺项或为空时只使用 env", () => {
	withConfigFile(fileCredentials, (home) => {
		for (const env of incompleteCredentialEnvs) {
			const { appId, appSecret } = loadConfig(home, env);
			assert.equal(appId, env.FEISHU_APP_ID?.trim() ?? "", "选择 env 来源后，缺失的 App ID 仍为空");
			assert.equal(appSecret, env.FEISHU_APP_SECRET?.trim() ?? "", "选择 env 来源后，缺失的 App Secret 仍为空");
		}
	});
});

test("应用凭据：env 齐全时，配置写回清理旧凭据并保留其余字段", () => {
	withConfigFile({ ...fileCredentials, allowChats: ["oc_a"], groupPolicy: "mention" }, (home) => {
		const cfg = loadConfig(home, envCredentials);
		cfg.groupPolicy = "open";
		assert.ok(saveConfigFields(home, cfg, ["groupPolicy"], envCredentials), "管理员可写回策略");
		const saved = JSON.parse(readFileSync(resolvePaths(home).configFile, "utf8"));
		assert.deepEqual(saved, { allowChats: ["oc_a"], groupPolicy: "open" }, "写回清理凭据字段并保留现有准入名单");
	});
});

test("应用凭据：env 缺项或为空时，配置写回保留旧凭据", () => {
	for (const env of incompleteCredentialEnvs) {
		withConfigFile({ ...fileCredentials, groupPolicy: "mention" }, (home) => {
			const cfg = loadConfig(home, env);
			cfg.groupPolicy = "open";
			assert.ok(saveConfigFields(home, cfg, ["groupPolicy"], env), "本地配置命令仍能写回策略");
			const saved = JSON.parse(readFileSync(resolvePaths(home).configFile, "utf8"));
			assert.deepEqual(saved, { ...fileCredentials, groupPolicy: "open" }, "保留旧凭据以便撤回不完整的 env 注入");
		});
	}
});

test("config：saveConfig 不把 env 提供的凭据写回文件", () => {
	const env = { FEISHU_APP_ID: "cli_env", FEISHU_APP_SECRET: "env-secret" };
	withConfigFile({ groupPolicy: "mention" }, (home) => {
		const cfg = loadConfig(home, env);
		assert.equal(cfg.appSecret, "env-secret");
		cfg.groupPolicy = "open";
		assert.ok(saveConfig(home, cfg, env));
		const saved = JSON.parse(readFileSync(resolvePaths(home).configFile, "utf8"));
		assert.equal(saved.groupPolicy, "open");
		assert.equal("appId" in saved, false);
		assert.equal("appSecret" in saved, false);
		assert.equal(loadConfig(home, env).appSecret, "env-secret");
	});
});

test("config：env 覆盖凭据时保存保留文件原值；没有 env 时照常写入", () => {
	withConfigFile({ appId: "cli_file", appSecret: "file-secret" }, (home) => {
		const env = { FEISHU_APP_ID: "cli_env", FEISHU_APP_SECRET: "env-secret" };
		assert.ok(saveConfig(home, loadConfig(home, env), env));
		let saved = JSON.parse(readFileSync(resolvePaths(home).configFile, "utf8"));
		assert.equal(saved.appId, "cli_file");
		assert.equal(saved.appSecret, "file-secret");

		const cfg = loadConfig(home, {});
		cfg.appSecret = "rotated";
		assert.ok(saveConfig(home, cfg, {}));
		saved = JSON.parse(readFileSync(resolvePaths(home).configFile, "utf8"));
		assert.equal(saved.appSecret, "rotated");
	});
});

test("配置写回：saveConfigFields 只写指定字段，不把默认值与 implicitAdmins 冻结进文件", () => {
	withConfigFile({ groupPolicy: "mention", customNote: "keep-me" }, (home) => {
		const cfg = loadConfig(home, {});
		cfg.implicitAdmins = ["ou_owner"];
		cfg.footer.enabled = true;
		cfg.approval.autoApprove = ["read"];
		assert.ok(saveConfigFields(home, cfg, ["footer.enabled", "approval.autoApprove"]));
		const saved = JSON.parse(readFileSync(resolvePaths(home).configFile, "utf8"));
		assert.deepEqual(saved.footer, { enabled: true });
		assert.deepEqual(saved.approval, { autoApprove: ["read"] }, "approval 里只出现被改的子字段");
		assert.equal(saved.customNote, "keep-me", "文件里原有的内容保持原样");
		assert.equal("implicitAdmins" in saved, false);
		assert.equal("batch" in saved, false, "默认值不得被冻结进文件");
		assert.deepEqual(loadConfig(home, {}).footer.enabled, true);
	});
});

test("配置写回：全量 saveConfig 也不写启动时查询得到的 implicitAdmins", () => {
	withConfigFile({}, (home) => {
		const cfg = loadConfig(home, {});
		cfg.implicitAdmins = ["ou_owner"];
		assert.ok(saveConfig(home, cfg, {}));
		assert.equal("implicitAdmins" in JSON.parse(readFileSync(resolvePaths(home).configFile, "utf8")), false);
	});
});
