/**
 * 应用归属人与应用管理员定时刷新（`appAdmins.refreshMinutes` > 0，默认关闭）。
 *
 * 默认只在启动时查一次，后台改了要手动 `/feishu admins refresh`。开了之后每隔 N 分钟（最小 10）重新查，
 * 后台加的管理员不用人工干预就能审批。查询失败时保留原来的名单（见 `runtime/app-admins.ts`）。
 * 启动时那一次仍由入口做，这里不在 start 时立即查。
 */
import { formatTimeInZone } from "../config.js";
import { loadAppAdmins } from "../runtime/app-admins.js";
import type { BridgeFeature } from "./feature.js";

/** 最小间隔：开放平台接口有频控，名单也不会分钟级变化。 */
export const MIN_REFRESH_MINUTES = 10;

export function refreshIntervalMs(minutes: number | undefined): number {
	return Math.max(MIN_REFRESH_MINUTES, minutes ?? 0) * 60_000;
}

export const appAdminsRefreshFeature: BridgeFeature = {
	name: "appAdminsRefresh",
	enabled: (config) => (config.appAdmins?.refreshMinutes ?? 0) > 0,
	setup({ rt, log }) {
		let timer: ReturnType<typeof setInterval> | undefined;
		let running = false;
		let lastAt: number | undefined;
		let lastOk: boolean | undefined;
		const intervalMs = refreshIntervalMs(rt.config.appAdmins?.refreshMinutes);
		const refresh = async (): Promise<void> => {
			if (running) return;
			running = true;
			try {
				const result = await loadAppAdmins(rt, log, { keepOnFailure: true });
				lastAt = Date.now();
				lastOk = result.ok;
				// 没变化不记，免得每隔几分钟刷一行；失败由 loadAppAdmins 记 warn
				if (result.added.length > 0 || result.removed.length > 0) {
					log.info("feishu.config.app_admins_refreshed", { trigger: "timer", ok: result.ok, added: result.added.length, removed: result.removed.length, collaboratorsOk: result.collaboratorsOk });
				}
			} finally {
				running = false;
			}
		};
		return {
			start() {
				timer = setInterval(() => { void refresh(); }, intervalMs);
				timer.unref?.();
			},
			stop() {
				if (timer) clearInterval(timer);
				timer = undefined;
			},
			statusLines() {
				const last = lastAt ? `，上次 ${formatTimeInZone(lastAt, rt.config.timezone)}${lastOk ? "" : "（失败，沿用原名单）"}` : "";
				return [`管理员名单：每 ${intervalMs / 60_000} 分钟刷新${last}`];
			},
		};
	},
};
