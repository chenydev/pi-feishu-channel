/**
 * 定时任务。
 *
 * - 表达式：标准 5 段（分 时 日 月 周），支持 `*`、`*\/n`、`a-b`、`a-b/n`、列表 `,`，以及
 *   `@hourly` / `@daily` / `@weekly` / `@monthly` 简写；按 `config.timezone` 的本地时间解释。
 *   不引入 croner：只需要 5 段语义，自己实现 ~100 行，少一个依赖面。
 * - 幂等：触发前先把"计划触发时刻"写进 `cron-jobs.json`（lastPlannedAt），再投递 ——
 *   进程在投递途中崩溃，重启后看到已记录的计划时刻就不会重复触发（宁可漏一次，不重复执行）。
 * - 错过的触发（停机期间）：默认跳过，并在下一次执行时注明"错过了 N 次"；`catchUp: "once"` 时补跑一次。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteJson } from "./atomic-file.js";
import { randomUUID } from "node:crypto";

interface CronFields {
	minute: Set<number>;
	hour: Set<number>;
	dom: Set<number>;
	month: Set<number>;
	dow: Set<number>;
	domAny: boolean;
	dowAny: boolean;
}

const ALIASES: Record<string, string> = {
	"@hourly": "0 * * * *",
	"@daily": "0 0 * * *",
	"@midnight": "0 0 * * *",
	"@weekly": "0 0 * * 0",
	"@monthly": "0 0 1 * *",
};

function parseField(raw: string, min: number, max: number, name: string): Set<number> {
	const out = new Set<number>();
	for (const part of raw.split(",")) {
		const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part.trim());
		if (!match) throw new Error(`${name} 字段非法：${part}`);
		const step = match[4] ? Number.parseInt(match[4], 10) : 1;
		if (step < 1) throw new Error(`${name} 步长非法：${part}`);
		let from = min;
		let to = max;
		if (match[1] !== "*") {
			from = Number.parseInt(match[2], 10);
			to = match[3] !== undefined ? Number.parseInt(match[3], 10) : (match[4] ? max : from);
		}
		if (from < min || to > max || from > to) throw new Error(`${name} 超出范围 ${min}-${max}：${part}`);
		for (let value = from; value <= to; value += step) out.add(value);
	}
	return out;
}

export function parseCron(expression: string): CronFields {
	const expr = ALIASES[expression.trim().toLowerCase()] ?? expression.trim();
	const parts = expr.split(/\s+/);
	if (parts.length !== 5) throw new Error("需要 5 段：分 时 日 月 周（例如 \"0 9 * * 1-5\"）");
	const dow = parseField(parts[4], 0, 7, "周");
	if (dow.has(7)) { dow.delete(7); dow.add(0); }
	return {
		minute: parseField(parts[0], 0, 59, "分"),
		hour: parseField(parts[1], 0, 23, "时"),
		dom: parseField(parts[2], 1, 31, "日"),
		month: parseField(parts[3], 1, 12, "月"),
		dow,
		domAny: parts[2] === "*",
		dowAny: parts[4] === "*",
	};
}

interface LocalTime { year: number; month: number; day: number; hour: number; minute: number; weekday: number }

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const formatters = new Map<string, Intl.DateTimeFormat>();

function localTime(timestamp: number, timeZone?: string): LocalTime {
	const key = timeZone ?? "";
	let fmt = formatters.get(key);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat("en-US", {
			timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short",
		});
		formatters.set(key, fmt);
	}
	const parts = fmt.formatToParts(new Date(timestamp));
	const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "0";
	return {
		year: Number(get("year")), month: Number(get("month")), day: Number(get("day")),
		hour: Number(get("hour")) % 24, minute: Number(get("minute")), weekday: WEEKDAYS[get("weekday")] ?? 0,
	};
}

function dayMatches(fields: CronFields, t: LocalTime): boolean {
	if (!fields.month.has(t.month)) return false;
	const dom = fields.dom.has(t.day);
	const dow = fields.dow.has(t.weekday);
	// 标准 cron：日与周都受限时取"或"，只限一个时取那一个
	if (!fields.domAny && !fields.dowAny) return dom || dow;
	if (!fields.domAny) return dom;
	if (!fields.dowAny) return dow;
	return true;
}

/** 严格晚于 `after` 的下一个触发时刻（整分钟，epoch ms）；一年内找不到返回 undefined。 */
export function nextFire(fields: CronFields, after: number, timeZone?: string): number | undefined {
	let t = Math.floor(after / 60_000) * 60_000 + 60_000;
	const limit = after + 366 * 86_400_000;
	while (t <= limit) {
		const local = localTime(t, timeZone);
		if (!dayMatches(fields, local)) {
			// 跳到本地次日 0 点附近（按分钟数估算；夏令时偏差由后续逐分钟校正吸收）
			t += ((23 - local.hour) * 60 + (60 - local.minute)) * 60_000;
			continue;
		}
		if (!fields.hour.has(local.hour)) {
			t += (60 - local.minute) * 60_000;
			continue;
		}
		if (!fields.minute.has(local.minute)) {
			t += 60_000;
			continue;
		}
		return t;
	}
	return undefined;
}

/** 查找已经到期的最新触发点。仅在前向扫描命中上限时调用。 */
function latestFire(fields: CronFields, now: number, lowerBound: number, timeZone?: string): number {
	for (let t = Math.floor(now / 60_000) * 60_000; t > lowerBound;) {
		const local = localTime(t, timeZone);
		if (dayMatches(fields, local) && fields.hour.has(local.hour) && fields.minute.has(local.minute)) return t;
		t -= (dayMatches(fields, local) && fields.hour.has(local.hour) ? 1 : local.minute + 1) * 60_000;
	}
	return lowerBound;
}

export interface CronJob {
	id: string;
	expression: string;
	text: string;
	chatId: string;
	chatType: "p2p" | "group" | "topic";
	threadId?: string;
	/** 创建人（合成消息的发送者；审批、发言人都按他算）。 */
	creatorId: string;
	createdAt: number;
	enabled: boolean;
	/** 最近一次已处理（触发或按错过跳过）的计划时刻。 */
	lastPlannedAt?: number;
	/** 待在下一次执行时说明的错过次数。 */
	missed?: number;
	/** 错过次数扫描达上限，仅记录已知下界。 */
	missedTruncated?: boolean;
	runs?: number;
}

interface CronCheckpoint {
	generation: string;
	lastPlannedAt: number;
	missed: number;
	missedTruncated?: boolean;
	runs?: number;
}

export interface CronFire {
	job: CronJob;
	plannedAt: number;
	missed: number;
	missedTruncated?: boolean;
}

export class CronScheduler {
	private jobs: CronJob[] = [];
	private generation = "legacy";
	private readonly checkpointFiles = new Set<string>();
	private timer?: ReturnType<typeof setInterval>;
	private ticking?: Promise<number>;
	private stopped = false;

	constructor(private readonly opts: {
		file?: string;
		timeZone?: () => string | undefined;
		now?: () => number;
		catchUp?: () => "skip" | "once";
		onFire: (fire: CronFire) => Promise<void>;
		log?: (level: "debug" | "info" | "warn" | "error", msg: string, meta?: unknown) => void;
		tickMs?: number;
		/** 晚于计划时刻多久算"错过"（默认 2 分钟：tick 间隔 + 容错）。 */
		graceMs?: number;
	}) {
		this.load();
	}

	private now(): number {
		return this.opts.now?.() ?? Date.now();
	}

	private load(): void {
		const file = this.opts.file;
		if (!file || !existsSync(file)) return;
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as { jobs?: CronJob[]; generation?: string };
			this.generation = parsed.generation ?? "legacy";
			this.jobs = (parsed.jobs ?? []).filter((job) => {
				try { parseCron(job.expression); return typeof job.id === "string" && typeof job.chatId === "string"; } catch { return false; }
			});
			for (const job of this.jobs) {
				const path = this.checkpointPath(job.id);
				if (!path || !existsSync(path)) continue;
				this.checkpointFiles.add(path);
				try {
					const checkpoint = JSON.parse(readFileSync(path, "utf8")) as CronCheckpoint;
					if (checkpoint.generation !== this.generation || !Number.isFinite(checkpoint.lastPlannedAt) ||
						!Number.isInteger(checkpoint.missed) || checkpoint.missed < 0 ||
						(checkpoint.runs !== undefined && (!Number.isInteger(checkpoint.runs) || checkpoint.runs < 0))) {
						throw new Error("invalid cron checkpoint");
					}
					job.lastPlannedAt = checkpoint.lastPlannedAt;
					job.missed = checkpoint.missed;
					job.missedTruncated = checkpoint.missedTruncated;
					job.runs = checkpoint.runs;
				} catch (error) {
					// 无法确认是否已派发时暂停该任务，避免自动重复执行。其他任务仍正常恢复。
					job.enabled = false;
					this.opts.log?.("error", "feishu.cron.checkpoint_failed", { jobId: job.id, error: error instanceof Error ? error.message : String(error) });
				}
			}
		} catch (error) {
			this.opts.log?.("error", "feishu.cron.load_failed", { error: error instanceof Error ? error.message : String(error) });
		}
	}

	private persist(): void {
		const file = this.opts.file;
		if (!file) return;
		const generation = randomUUID();
		atomicWriteJson(file, { jobs: this.jobs, generation }, { indent: 2, trailingNewline: false });
		this.generation = generation;
	}

	private checkpointPath(id: string): string | undefined {
		return this.opts.file ? join(`${this.opts.file}.checkpoints`, `${encodeURIComponent(id)}.${encodeURIComponent(this.generation)}.json`) : undefined;
	}

	/** 派发前只异步写当前任务的进度，等巡检结束再合并到原任务文件。 */
	private async persistCheckpoint(job: CronJob): Promise<void> {
		const file = this.checkpointPath(job.id);
		if (!file || !this.opts.file) return;
		const checkpoint: CronCheckpoint = {
			generation: this.generation, lastPlannedAt: job.lastPlannedAt!, missed: job.missed ?? 0,
			missedTruncated: job.missedTruncated, runs: job.runs,
		};
		await mkdir(`${this.opts.file}.checkpoints`, { recursive: true });
		const tmp = `${file}.${randomUUID()}.tmp`;
		try {
			const handle = await open(tmp, "wx", 0o600);
			try {
				await handle.writeFile(JSON.stringify(checkpoint));
				await handle.sync();
			} finally {
				await handle.close();
			}
			await rename(tmp, file);
			this.checkpointFiles.add(file);
		} catch (error) {
			await rm(tmp, { force: true }).catch(() => {});
			throw error;
		}
	}

	list(chatId?: string): CronJob[] {
		return this.jobs.filter((job) => !chatId || job.chatId === chatId).map((job) => ({ ...job }));
	}

	add(input: Omit<CronJob, "id" | "createdAt" | "enabled">): CronJob {
		parseCron(input.expression);
		const job: CronJob = { ...input, id: randomUUID().slice(0, 8), createdAt: this.now(), enabled: true, lastPlannedAt: this.now() };
		this.jobs.push(job);
		try { this.persist(); } catch (error) { this.jobs.pop(); throw error; }
		return { ...job };
	}

	remove(id: string): boolean {
		const before = this.jobs.length;
		const previous = this.jobs;
		this.jobs = this.jobs.filter((job) => job.id !== id);
		if (this.jobs.length === before) return false;
		try { this.persist(); } catch (error) { this.jobs = previous; throw error; }
		return true;
	}

	setEnabled(id: string, enabled: boolean): boolean {
		const job = this.jobs.find((item) => item.id === id);
		if (!job) return false;
		if (job.enabled === enabled) return true;
		const index = this.jobs.indexOf(job);
		const next = { ...job, enabled };
		// 恢复时从"现在"起算，暂停期间的触发不算错过
		if (enabled) next.lastPlannedAt = this.now();
		this.jobs[index] = next;
		try { this.persist(); } catch (error) { this.jobs[index] = job; throw error; }
		return true;
	}

	/** 下一次触发时刻（展示用）。 */
	nextFor(job: CronJob): number | undefined {
		try { return nextFire(parseCron(job.expression), Math.max(job.lastPlannedAt ?? job.createdAt, this.now()), this.opts.timeZone?.()); } catch { return undefined; }
	}

	start(): void {
		if (this.timer) return;
		this.stopped = false;
		this.timer = setInterval(() => { void this.tick(); }, this.opts.tickMs ?? 20_000);
		this.timer.unref?.();
	}

	/** 已开始写检查点的任务算在途，等其派发完成，后续任务留给下次启动。 */
	async stop(): Promise<void> {
		this.stopped = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		await this.ticking;
	}

	/** 巡检一次（测试可直接调用）。返回本次触发的任务数。 */
	async tick(): Promise<number> {
		if (this.ticking || this.stopped) return 0;
		const current = this.runTick();
		this.ticking = current;
		try { return await current; }
		finally { this.ticking = undefined; }
	}

	private async runTick(): Promise<number> {
		const now = this.now();
		const grace = this.opts.graceMs ?? 120_000;
		const zone = this.opts.timeZone?.();
		let fired = 0;
		let dirty = false;
		// 逐个读取最新任务状态，等待前一个任务派发时允许暂停、恢复或删除后面的任务。
		// 不提前推进后续任务的计划时刻，以免删停之后仍按旧快照执行。
		for (const id of this.jobs.map((job) => job.id)) {
			if (this.stopped) break;
			const job = this.jobs.find((item) => item.id === id);
			if (!job?.enabled) continue;
			const fields = parseCron(job.expression);
			let cursor = job.lastPlannedAt ?? job.createdAt;
			let due: number | undefined;
			let skipped = 0;
			for (let i = 0; i < 10_000; i++) {
				const next = nextFire(fields, cursor, zone);
				if (next === undefined || next > now) break;
				if (due !== undefined) skipped += 1;
				due = next;
				cursor = next;
			}
			if (due === undefined) continue;
			// 极长停机只补跑最新到期的一次。扫描达到上限时记录已知下界并跳过旧积压。
			const truncated = skipped === 9_999 && (nextFire(fields, due, zone) ?? Infinity) <= now;
			if (truncated) {
				due = latestFire(fields, now, due, zone);
				skipped += 1;
			}
			const nextJob = { ...job };
			const late = now - due > grace;
			const catchUp = this.opts.catchUp?.() ?? "skip";
			const skip = late && catchUp === "skip";
			const missed = (job.missed ?? 0) + skipped;
			const missedTruncated = job.missedTruncated === true || truncated;
			nextJob.lastPlannedAt = due;
			// 最后一个到期点也已经"过时"（停机期间错过）：默认跳过，只记次数
			if (skip) {
				nextJob.missed = missed + 1;
				nextJob.missedTruncated = missedTruncated;
			} else {
				nextJob.missed = 0;
				delete nextJob.missedTruncated;
				nextJob.runs = (job.runs ?? 0) + 1;
			}
			// 先落盘计划时刻，再投递：崩溃在投递途中也不会重复触发
			try {
				if (this.opts.file) {
					// 原快照是恢复任务定义的依据，不能对不存在或不可读的定义直接派发。
					if (!existsSync(this.opts.file)) this.persist();
					if (!statSync(this.opts.file).isFile()) throw new Error("invalid cron jobs file");
					// 管理命令可能在异步 I/O 期间生成新快照。旧 generation 的检查点
					// 自动失效。未被修改的任务按新 generation 重试，修改过的任务留给下一次巡检。
					while (this.jobs.includes(job)) {
						const generation = this.generation;
						await this.persistCheckpoint(nextJob);
						if (generation === this.generation) break;
					}
					if (!this.jobs.includes(job)) continue;
				}
			} catch (error) {
				this.opts.log?.("error", "feishu.cron.persist_failed", { error: error instanceof Error ? error.message : String(error) });
				break;
			}
			this.jobs[this.jobs.indexOf(job)] = nextJob;
			dirty = true;
			if (skip) {
				this.opts.log?.("info", "feishu.cron.missed", { jobId: id, missed: skipped + 1 });
				continue;
			}
			const fire = { job: { ...nextJob }, plannedAt: due, missed, ...(missedTruncated ? { missedTruncated: true } : {}) };
			fired += 1;
			try {
				await this.opts.onFire(fire);
				this.opts.log?.("info", "feishu.cron.fired", { jobId: fire.job.id, plannedAt: fire.plannedAt, missed: fire.missed });
			} catch (error) {
				this.opts.log?.("warn", "feishu.cron.fire_failed", { jobId: fire.job.id, error: error instanceof Error ? error.message : String(error) });
			}
		}
		if (dirty && this.opts.file) {
			try {
				this.persist();
				await Promise.all([...this.checkpointFiles].map(async (file) => {
					await rm(file, { force: true });
					this.checkpointFiles.delete(file);
				}));
			} catch (error) {
				// 快照落盘失败时保留检查点，重启仍可恢复已派发任务。
				this.opts.log?.("error", "feishu.cron.persist_failed", { error: error instanceof Error ? error.message : String(error) });
			}
		}
		return fired;
	}
}

/** `/cron add "<表达式>" <任务>` 的参数解析（表达式可以用引号包住，也可以是 @daily 这类简写）。 */
export function parseCronAdd(rest: string): { expression: string; text: string } | undefined {
	const trimmed = rest.trim();
	const quoted = /^["“](.+?)["”]\s+([\s\S]+)$/.exec(trimmed);
	if (quoted) return { expression: quoted[1].trim(), text: quoted[2].trim() };
	const alias = /^(@\w+)\s+([\s\S]+)$/.exec(trimmed);
	if (alias) return { expression: alias[1], text: alias[2].trim() };
	const bare = /^((?:\S+\s+){4}\S+)\s+([\s\S]+)$/.exec(trimmed);
	if (bare) return { expression: bare[1], text: bare[2].trim() };
	return undefined;
}
