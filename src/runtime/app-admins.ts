/**
 * 应用归属人（owner/creator）与应用管理员：启动时从开放平台查询，填入配置作为隐式管理员。
 * 自己驱动 agent 时不必手工维护 open_id，且换应用后自动刷新（open_id 是按应用视角生成的）。
 * 注意：这些人只豁免群策略层；群内 @ 仍按 adminBypassMention（默认 false）判定。
 *
 * 应用的协作者分三种角色（协作者接口的 `type`）：管理员 `administrator`、开发者 `developer`、运营 `operator`。
 * 只有管理员算隐式管理员 —— 开发者、运营能改代码或看数据，不代表能批准工具调用、放行群；
 * `type` 缺失或不认识的同样不算（宁可少认，漏掉的人可以写进 config.admins）。
 *
 * 后台改了归属人或应用管理员后，用 `/feishu admins refresh`（终端 `/feishu:admins refresh`）重新查询，不用重启。
 * 刷新（`keepOnFailure`）查询失败时保留原来的名单：一次接口抖动不该把所有人的管理员身份清掉。
 */
import type { BridgeRuntime } from "./bridge-runtime.js";
import type { BridgeLogger } from "./logger.js";

/** 协作者里算作应用管理员的角色。 */
const APP_ADMIN_TYPE = "administrator";

/**
 * 协作者列表最多翻多少页（每页 50）。
 *
 * 原来只读第一页：协作者超过 50 人时，第 51 位之后的管理员不算隐式管理员 ——
 * 他们在群里点审批卡会被拒（回「仅管理员」），而配置里往往没写 `admins`。
 * 上限只是防呆（接口异常时把 page_token 一直吐回来），1000 人足够覆盖任何团队。
 */
const MAX_COLLABORATOR_PAGES = 20;

export interface AppAdminsResult {
	ok: boolean;
	/** 协作者列表是否查到（失败时应用管理员沿用旧值或为空）。 */
	collaboratorsOk: boolean;
	/** 和查询前相比新增 / 移除的隐式管理员。 */
	added: string[];
	removed: string[];
	error?: string;
}

export async function loadAppAdmins(rt: BridgeRuntime, log: BridgeLogger, opts: { keepOnFailure?: boolean } = {}): Promise<AppAdminsResult> {
	const previous = rt.config.implicitAdmins ?? [];
	if (!rt.transport) return { ok: false, collaboratorsOk: false, added: [], removed: [], error: "飞书桥未启动" };
	let collaboratorsOk = true;
	try {
		const info = await rt.transport?.rawRequest({
			url: `/open-apis/application/v6/applications/${rt.config.appId}`,
			method: "GET",
			params: { lang: "zh_cn" },
		});
		// 刷新时接口返回错误码（缺权限等）按失败处理，否则会把归属人当成"没有"清掉
		if (opts.keepOnFailure) assertOk(info, "查询应用信息");
		const app = ((info as { data?: { app?: Record<string, unknown> } })?.data?.app ?? {}) as Record<string, unknown>;
		const ownerId = ((app.owner as { owner_id?: string } | undefined)?.owner_id)
			?? (typeof app.creator_id === "string" ? app.creator_id : undefined);

		// 协作者列表（可能也含归属人）。该接口可能因权限不足而失败，此时退化为仅有归属人，不影响启动。
		let appAdminIds: string[] = [];
		const excluded: Record<string, number> = {};
		try {
			let pageToken: string | undefined;
			let pages = 0;
			for (;;) {
				const collab = await rt.transport?.rawRequest({
					url: `/open-apis/application/v6/applications/${rt.config.appId}/collaborators`,
					method: "GET",
					params: { user_id_type: "open_id", page_size: 50, ...(pageToken ? { page_token: pageToken } : {}) },
				});
				if (opts.keepOnFailure) assertOk(collab, "查询应用协作者");
				const data = ((collab as { data?: Record<string, unknown> })?.data ?? {}) as Record<string, unknown>;
				const list = (data.collaborators ?? []) as Array<Record<string, unknown>>;
				pages += 1;
				for (const item of list) {
					const id = typeof item.user_id === "string" ? item.user_id : undefined;
					if (!id) continue;
					if (item.type === APP_ADMIN_TYPE) appAdminIds.push(id);
					else {
						const type = typeof item.type === "string" && item.type ? item.type : "unknown";
						excluded[type] = (excluded[type] ?? 0) + 1;
					}
				}
				const next = typeof data.page_token === "string" && data.page_token ? data.page_token : undefined;
				if (data.has_more !== true || !next || next === pageToken) break;
				if (pages >= MAX_COLLABORATOR_PAGES) {
					log.warn("feishu.config.app_collaborators_page_limit", {
						pages, hint: `协作者超过 ${pages * 50} 人，未继续翻页；漏掉的管理员请写进 config.admins`,
					});
					break;
				}
				pageToken = next;
			}
		} catch (collabError) {
			collaboratorsOk = false;
			// 刷新时保留上次查到的应用管理员（只是协作者接口失败，归属人照常更新）
			if (opts.keepOnFailure) appAdminIds = [...(rt.config.appAdminIds ?? [])];
			log.warn("feishu.config.app_collaborators_hydrate_failed", {
				error: collabError instanceof Error ? collabError.message : String(collabError),
				hint: opts.keepOnFailure ? "查询应用协作者失败，应用管理员保留上次的名单" : "查询应用协作者失败，只认应用归属人；其他管理员请写进 config.admins",
			});
		}

		// 角色分开记：展示时要区分"应用归属人"与"应用管理员"（列表里也可能含归属人，去掉）
		appAdminIds = [...new Set(appAdminIds)].filter((id) => id !== ownerId);
		rt.config.appOwnerId = ownerId;
		rt.config.appAdminIds = appAdminIds;
		const hydrated = [...new Set([ownerId, ...appAdminIds].filter((v): v is string => Boolean(v)))];
		rt.config.implicitAdmins = hydrated;
		log.info("feishu.config.app_owner_hydrated", {
			hasOwner: Boolean(ownerId),
			appAdminCount: appAdminIds.length,
			// 被排除的协作者，按角色计数（developer / operator / unknown）
			excludedCollaborators: excluded,
			totalImplicitAdmins: hydrated.length,
			adminBypassMention: rt.config.adminBypassMention === true,
		});
		if (excluded.unknown) {
			log.warn("feishu.config.app_collaborator_type_unknown", {
				count: excluded.unknown,
				hint: "协作者接口没有返回可识别的角色，这些人不算管理员；需要时写进 config.admins",
			});
		}
		return {
			ok: true, collaboratorsOk,
			added: hydrated.filter((id) => !previous.includes(id)),
			removed: previous.filter((id) => !hydrated.includes(id)),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log.warn("feishu.config.app_owner_hydrate_failed", {
			error: message,
			hint: opts.keepOnFailure
				? "刷新应用归属人失败，保留原来的名单"
				: "缺少 application:application:readonly 权限时无法查询应用归属人；管理员仍按 config.admins 生效",
		});
		if (!opts.keepOnFailure) rt.config.implicitAdmins = [];
		return { ok: false, collaboratorsOk: false, added: [], removed: [], error: message };
	}
}

function assertOk(response: unknown, what: string): void {
	const { code, msg } = (response ?? {}) as { code?: number; msg?: string };
	if (code) throw new Error(`${what}失败：code=${code}${msg ? ` ${msg}` : ""}`);
}
