/**
 * 桥的生命周期：启动、停止、状态心跳、断线补收与受控重连。
 *
 * 启动顺序（任何一步失败都回滚到未启动状态）：
 * 1. 拿单实例锁；
 * 2. 装配可选能力 → 装配核心组件 → 连上飞书、启动发送队列；
 * 3. 空闲会话回收 → 收紧会话文件权限 → 状态心跳 → 启动可选能力；
 * 4. 查询应用归属人与应用管理员 → 日志 `feishu.bridge.features`、`feishu.approval.mode`、`bridge started`。
 *
 * 启动与停止串行执行（`/feishu:restart`、SIGTERM 与 session_shutdown 可能同时到达）。
 */
import { setTimeout as delay } from "node:timers/promises";
import { normalizeApiError } from "../outbound/api-errors.js";
import { globalApprovalMode } from "../approval/mode.js";
import { checkPiPermissionSystem } from "../approval/ps-authorizer.js";
import { loadConfig, resolveAppLockFile, resolvePaths } from "../config.js";
import type { FeatureContext, FeatureHost } from "../features/feature.js";
import { enabledFeatures } from "../features/switches.js";
import { installProcessGuards } from "./process-guards.js";
import { AppLock } from "./app-lock.js";
import { loadAppAdmins } from "./app-admins.js";
import type { BridgeRuntime } from "./bridge-runtime.js";
import { compensateKnownChats } from "./history-compensation.js";
import type { BridgeLogger } from "./logger.js";
import { ReconnectSupervisor } from "./reconnect-supervisor.js";
import { tightenSessionPermissions } from "./retention.js";
import type { StatusReporter } from "./status-reporter.js";

export interface LifecycleDeps {
	rt: BridgeRuntime;
	log: BridgeLogger;
	status: StatusReporter;
	features: FeatureHost;
	/** 可选能力的上下文。 */
	featureContext(): FeatureContext;
	/** 装配核心组件（见 assemble.ts）。 */
	assemble(): Promise<void>;
}

export class BridgeLifecycle {
	private readonly supervisor: ReconnectSupervisor;
	private readonly watchdog: ReturnType<typeof setInterval>;
	private disposed = false;

	constructor(private readonly deps: LifecycleDeps) {
		const { rt, log, status } = deps;
		// 受控重连（指数退避 + 抖动，1s → 60s）；watchdog 每秒巡检，握手宽限期 15s。
		// 细节与 2026-09 重连风暴的根因见 runtime/reconnect-supervisor.ts。
		this.supervisor = new ReconnectSupervisor({
			isActive: () => rt.started && !rt.stopping,
			target: () => rt.transport,
			// getter：supervisor 在 session_start 加载配置之前就构造了
			get selfHealMaxMs() { return rt.config.transport?.selfHealMaxMs; },
			onScheduled: (attempt, delay) => {
				status.setUi("conn", `飞书桥重连中（第 ${attempt} 次）`);
				log.warn("transport reconnect scheduled", { attempts: attempt, delay: Math.round(delay) });
			},
			onError: (err) => {
				rt.lastError = err instanceof Error ? err.message : String(err);
				rt.reportedConnState = "error";
				rt.downSince ??= Date.now();
				log.error("reconnect failed", { error: rt.lastError });
				status.update();
			},
		});
		this.watchdog = setInterval(() => this.supervisor.tick(), 1_000);
		this.watchdog.unref?.();
	}

	/** 重连计数（累计 / 近 5 分钟）。 */
	reconnects(): { total: number; last5m: number } {
		return { total: this.supervisor.totalReconnects, last5m: this.supervisor.reconnectsInWindow() };
	}

	/** 飞书长连接状态变化：恢复连接时补收断线期间的消息。 */
	onConnState(connState: string): void {
		const { rt, status } = this.deps;
		const outageStartedAt = rt.downSince;
		rt.reportedConnState = connState === "connected" ? "connected" : connState === "error" ? "error" : "connecting";
		if (rt.reportedConnState === "connected") {
			rt.downSince = undefined;
			rt.lastError = undefined;
			if (outageStartedAt) void this.compensateMissed(outageStartedAt);
		} else {
			// error（SDK 终态）与 reconnecting（SDK 自动重连中）都算断线：补收窗口从第一次掉线算起
			rt.downSince ??= Date.now();
		}
		status.setUi("conn", connState === "connected" ? "飞书桥已连接" : connState === "reconnecting" ? "飞书桥重连中（SDK）" : `飞书桥 ${connState}`);
		status.update();
	}

	start(): Promise<string> {
		return this.serialize(() => this.startUnlocked());
	}

	stop(): Promise<string> {
		return this.serialize(() => this.stopUnlocked());
	}

	restart(): Promise<string> {
		return this.serialize(async () => {
			const { rt } = this.deps;
			try {
				this.readRestartConfig();
			} catch (error) {
				return `重启失败，配置未应用：${error instanceof Error ? error.message : String(error)}`;
			}
			// 避免把旧会话的排队任务留在账本里，也不在变更准入后跨权限重放。
			if (rt.started && (rt.convManager?.cacheSizes().pendingRecords || rt.pipeline?.hasInboundWork())) {
				return "仍有待处理消息，原桥继续运行。请等任务结束后重启。";
			}
			const previous = rt.config;
			const wasStarted = rt.started;
			if (wasStarted) await this.stopUnlocked();
			let result: string;
			try {
				// 在途管理命令可能于停桥收尾期间写配置。使用停完后磁盘上的最终版本。
				rt.config = this.readRestartConfig();
				result = await this.startUnlocked(true);
			} catch (error) {
				result = `重启失败，配置未应用：${error instanceof Error ? error.message : String(error)}`;
			}
			if (result === "started") return result;
			rt.config = previous;
			if (!wasStarted || this.disposed) return result;
			const restored = await this.startUnlocked(true);
			return restored === "started" ? `${result}。已恢复原配置运行。` : `${result}。恢复原配置也失败：${restored}`;
		});
	}

	private readRestartConfig(): BridgeRuntime["config"] {
		const { rt } = this.deps;
		const config = loadConfig(rt.homeDir);
		if (!config.appId || !config.appSecret) {
			throw new Error("缺少飞书应用凭据，请同时设置 FEISHU_APP_ID 和 FEISHU_APP_SECRET");
		}
		if (rt.config.appId && (config.appId !== rt.config.appId || config.domain !== rt.config.domain)) {
			throw new Error("当前运行目录已有应用配置。切换 appId 或 domain 时，请使用独立的 FEISHU_CHANNEL_HOME 启动 Pi");
		}
		return config;
	}

	/** pi 会话结束：停止重连巡检并停桥。 */
	async dispose(): Promise<void> {
		this.disposed = true;
		this.deps.rt.stopping = true;
		this.supervisor.cancel();
		clearInterval(this.watchdog);
		await this.stop();
	}

	private serialize<T>(operation: () => Promise<T>): Promise<T> {
		const { rt } = this.deps;
		const run = rt.lifecycleTail.then(operation, operation);
		rt.lifecycleTail = run.then(() => undefined, () => undefined);
		return run;
	}

	private async startUnlocked(waitForReady = false): Promise<string> {
		const { rt, log, status, features } = this.deps;
		if (this.disposed) return "启动失败：Pi 会话正在关闭";
		if (rt.started) return "already";
		if (!rt.config.appId || !rt.config.appSecret) {
			const message = "缺少飞书应用凭据，请同时设置 FEISHU_APP_ID 和 FEISHU_APP_SECRET";
			log.warn(message);
			status.setUi("bridge", message);
			return `启动失败：${message}`;
		}
		try {
			rt.appLock = AppLock.acquire(resolveAppLockFile(rt.homeDir, rt.config.appId), rt.config.appId);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			rt.lastError = message;
			rt.reportedConnState = "error";
			// 锁由其他实例持有时不能覆盖 owner 的共享 status.json。
			status.setUi("bridge", `飞书桥启动失败: ${message.slice(0, 60)}`);
			return `启动失败：${message}`;
		}
		rt.started = true;
		rt.stopping = false;
		// 进程级兜底：漏 await 的路径不该把整个桥带走（计数进 status，doctor 会报警）
		rt.processGuards?.dispose();
		rt.processGuards = installProcessGuards(log);
		rt.reportedConnState = "connecting";
		rt.lastError = undefined;
		rt.status.startedAt = Date.now();
		status.update();
		try {
			await features.setup(this.deps.featureContext());
			await this.deps.assemble();
			await rt.transport!.start();
			if (waitForReady) await this.waitForReady();
			rt.outbox!.start();
			// 空闲会话回收巡检（无 active run/排队/审批且超 TTL 才回收句柄）
			rt.convManager?.startLifecycle();
			// 会话文件权限；status 心跳（含可选能力的心跳挂接点，如告警）
			this.tightenSessions();
			this.startHeartbeat();
			// 可选能力（定时任务等）在连接与发送队列就绪后启动
			await features.start();
			await loadAppAdmins(rt, log);
			status.setUi("conn", rt.transport?.isConnected() ? "飞书桥已连接" : "飞书桥启动中…");
			status.setUi("bridge", "飞书桥已启动");
			log.info("feishu.bridge.features", { enabled: enabledFeatures(rt.config) });
			log.info("feishu.approval.mode", globalApprovalMode(rt.config));
			checkPiPermissionSystem(rt, log);
			log.info("bridge started", { bot: rt.transport?.getBotIdentity() });
			status.update();
			return "started";
		} catch (err) {
			// 此时长连接、发送队列或定时任务可能已启动，必须先收尾再释放锁。
			await this.stopUnlocked();
			const msg = err instanceof Error ? err.message : String(err);
			rt.lastError = msg;
			rt.reportedConnState = "error";
			log.error("bridge start failed", { error: msg });
			status.setUi("bridge", `飞书桥启动失败: ${msg.slice(0, 60)}`);
			status.update();
			return `启动失败：${msg}`;
		}
	}

	private async waitForReady(): Promise<void> {
		const { rt } = this.deps;
		// 与重连监管的握手宽限期一致。SDK 的 start 只发起连接，ready 才表示握手完成。
		const deadline = performance.now() + 15_000;
		while (!rt.transport?.isConnected()) {
			if (this.disposed) throw new Error("Pi 会话正在关闭");
			if (rt.reportedConnState === "error") throw new Error(rt.lastError ?? "飞书长连接握手失败");
			if (performance.now() >= deadline) throw new Error("等待飞书长连接握手超时");
			await delay(50);
		}
	}

	private async stopUnlocked(): Promise<string> {
		const { rt, status, features } = this.deps;
		rt.stopping = true;
		// 摘掉进程级兜底：桥停了之后不该再替别的东西吞 rejection
		rt.processGuards?.dispose();
		rt.processGuards = undefined;
		rt.unhandledRejections = 0;
		this.supervisor.cancel();
		this.stopHeartbeat();
		await features.stop();
		try {
			rt.permissionBridge?.shutdown();
			// 入站在后台处理，先给在途消息一个有时限的收尾窗口（写进待处理记录后重启可恢复）
			try {
				await Promise.race([rt.transport?.drainInbound(), new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
			} catch { /* best effort */ }
			try { await rt.pipeline?.stop(); } catch { /* best effort */ }
			// 先停空闲回收巡检，避免关闭过程中回收句柄
			rt.convManager?.stopLifecycle();
			try { await rt.convManager?.shutdown(); } catch { /* best effort */ }
			try { await rt.outbox?.stop(); } catch { /* best effort */ }
			try {
				await rt.transport?.stop();
			} catch {
				/* ignore */
			}
		} finally {
			rt.started = false;
			rt.reportedConnState = "disconnected";
			rt.downSince = undefined;
			rt.compensationPromise = undefined;
			rt.appLock?.release();
			rt.appLock = undefined;
			rt.transport = undefined;
			rt.pipeline = undefined;
			rt.convManager = undefined;
			rt.outbox = undefined;
			rt.permissionBridge = undefined;
			status.update();
			status.setUi("bridge", "飞书桥已停止");
		}
		return "stopped";
	}

	/** 多次重连串行处理。只在本次装配的 transport 和 pipeline 仍有效时提交。 */
	private async compensateMissed(outageStartedAt: number): Promise<void> {
		const { rt, log, status } = this.deps;
		const { pipeline, transport, knownChats } = rt;
		const recovery = rt.config.historyRecovery;
		const mode = recovery?.mode;
		if (!pipeline || !transport || !knownChats || (mode !== "observe" && mode !== "replay")) return;
		const current = () => !rt.stopping && rt.pipeline === pipeline && rt.transport === transport;
		const eligible = (id: string) => current() && knownChats.has(id) && rt.config.allowChats.includes(id);
		const endTime = Date.now();
		const work = (rt.compensationPromise ?? Promise.resolve()).then(async () => {
			if (!current()) return;
			const chatIds = [...new Set(recovery?.chatIds)].slice(0, 20).filter(eligible);
			const botId = transport.getBotIdentity().openId;
			const counts = { gap: 0, duplicate: 0, skipped: 0, replayed: 0, retries: 0 };
			const start = Math.max(outageStartedAt, endTime - 300_000);
			const result = await compensateKnownChats({
				chatIds, outageStartedAt, now: endTime, maxWindowMs: 300_000, maxPerChat: 50,
				list: async (chatId, from, to, limit, token) => {
					// 同一时间窗和页令牌最多重试一次。权限错误和长时间限流不重试。
					for (let attempt = 0; ; attempt++) {
						if (!eligible(chatId)) throw new Error("history recovery cancelled");
						try {
							return await transport.listChatHistory(chatId, from, to, limit, token);
						} catch (error) {
							const api = normalizeApiError(error);
							if (attempt || !api.retryable || (api.retryAfterMs ?? 0) > 2000) throw error;
							counts.retries++;
							await new Promise((resolve) => setTimeout(resolve, Math.max(200, api.retryAfterMs ?? 0)));
						}
					}
				},
				handle: async (msg) => {
					if (!eligible(msg.chatId) || !botId || !msg.messageId || !msg.senderId || msg.senderId === botId ||
						msg.isBot || msg.chatType !== "group" || msg.msgType !== "text" || !msg.text.trim() ||
						!Number.isFinite(msg.ts) || msg.ts < start || msg.ts > endTime || /^[!/]/.test(msg.text.trimStart()) ||
						!msg.mentions.some((ref) => ref.isSelf && ref.id?.open_id === botId)) {
						counts.skipped++;
						return false;
					}
					const outcome = await pipeline.recoverHistory(msg, mode);
					counts[outcome]++;
					return outcome === "replayed";
				},
				onSkipped: (n) => { counts.skipped += n; },
				onError: () => log.warn("feishu.history_recovery.failed", { mode }),
			});
			if (!current()) return;
			rt.compensatedMessages += result.recovered;
			rt.compensationErrors += result.errors;
			rt.compensationTruncated += result.truncatedChats + (result.windowTruncated ? 1 : 0);
			log.info("feishu.history_recovery.summary", { mode, chats: chatIds.length, ...counts, ...result });
			status.update();
		}).catch(() => log.warn("feishu.history_recovery.failed", { mode }));
		rt.compensationPromise = work;
		await work;
		if (rt.compensationPromise === work) rt.compensationPromise = undefined;
	}

	/** 心跳 —— 定期刷新 status.json（健康但空闲的桥 mtime 也不会停），再调用可选能力的心跳挂接点。 */
	private startHeartbeat(): void {
		const { rt, status, features } = this.deps;
		const interval = rt.config.statusHeartbeatMs ?? 30_000;
		if (rt.heartbeatTimer || interval <= 0) return;
		rt.heartbeatTimer = setInterval(() => {
			status.update();
			void features.heartbeat();
		}, interval);
		rt.heartbeatTimer.unref?.();
	}

	private stopHeartbeat(): void {
		const { rt } = this.deps;
		if (rt.heartbeatTimer) clearInterval(rt.heartbeatTimer);
		rt.heartbeatTimer = undefined;
	}

	/** 启动时收紧会话文件权限（历史会话的归档由可选能力 retention 负责）。 */
	private tightenSessions(): void {
		const { rt, log } = this.deps;
		try {
			const tightened = tightenSessionPermissions(resolvePaths(rt.homeDir).sessionDir);
			if (tightened > 0) log.info("feishu.retention", { tightened, archived: 0 });
		} catch (error) {
			log.warn("feishu.retention_failed", { error: error instanceof Error ? error.message : String(error) });
		}
	}
}
