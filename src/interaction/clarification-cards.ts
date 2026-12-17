/**
 * 澄清/选择提问（`feishu_ask`）的卡片构建与答案格式化（CardKit 2.0）。
 *
 * 与 `clarification-store.ts` 的记录存储分离：这里全是纯函数（提问卡、只读结果卡、
 * 无卡片权限时的文本回退、进入会话的标准答案文案），不读写磁盘也不持有等待器。
 */
import type { ClarificationAnswer, ClarificationQuestion, ClarificationRecord } from "./clarification-store.js";

/**
 * 选项超过这个长度就不放进按钮：飞书按钮只显示一行，长了会被截断，看不出选的是什么。
 * 手机上整行按钮大约能放 14 个汉字。
 */
const BUTTON_LABEL_MAX = 14;

/** 复选框的 `name`：`q1__opt0`。位置而不是文本当键 —— 选项文本可以有空格/标点/超长。 */
export function checkboxName(questionId: string, optionIndex: number): string {
	return `${questionId}__opt${optionIndex}`;
}

/** 题目列表（旧记录没有 `questions` 时按单题还原）。 */
export function questionsOfRecord(record: ClarificationRecord): ClarificationQuestion[] {
	if (record.questions?.length) return record.questions;
	return [{ id: "q1", question: record.question, options: record.options }];
}

/**
 * 勾选式单选：选项是复选框，点一下就走 `clarify`（和按钮卡同一条路径：立即作答 + 卡片转只读）。
 * 飞书没有单选按钮组件，这是最接近「radio」的形态 —— 表现上就是「勾一个」，不用再点提交。
 */
function buildRadioCard(pending: ClarificationRecord): unknown {
	const only = questionsOfRecord(pending)[0]!;
	const recommended = new Set(only.recommended ?? []);
	const elements: unknown[] = [
		// 单题不再加「需要你确认」这种套话：问题本身就是标题
		{ tag: "markdown", content: `**${pending.question}**` },
		...(only.reason ? [{ tag: "markdown", content: `<font color='grey'>💡 ${only.reason}</font>` }] : []),
		...pending.options.map((option, index) => ({
			tag: "checker",
			name: checkboxName("q1", index),
			checked: false,
			// 勾上就回调：没有提交按钮，点一下即答
			behaviors: [{ type: "callback", value: { op: "clarify", clarificationId: pending.id, token: pending.token, choice: option } }],
			text: { tag: "plain_text", content: recommended.has(index) ? `⭐ ${option}（推荐）` : option },
		})),
	];
	return { schema: "2.0", body: { elements } };
}

/**
 * 卡片的形态判定：`true` = 点一下即答（整行按钮 / 勾选式单选），`false` = 表单（一次提交）。
 *
 * 用途：等待超时后要重绘卡片提示「等待已结束」。表单卡里可能已经勾了一半、填了一半，
 * 重绘会把用户没提交的输入清掉 —— 所以只在原子卡上重绘。
 */
export function isAtomicClarificationCard(record: ClarificationRecord): boolean {
	const questions = record.questions?.length ? record.questions : [{ id: "q1", question: record.question, options: record.options }];
	return !(questions.length > 1 || questions.some((question) => question.multiSelect || question.allowOther));
}

/** 超时之后才作答的答案：标明是「补充」，模型据此决定纠正还是接着做。 */
export function lateAnswerNote(record: ClarificationRecord, text: string): string {
	return record.timedOutAt
		? `（补充作答：当时没等到这个答案，没有按任何选项继续）\n${text}`
		: text;
}

export function buildClarificationCard(pending: ClarificationRecord, options: { note?: string } = {}): unknown {
	const card = buildClarificationCardInner(pending) as { body?: { elements?: unknown[] } };
	if (options.note) {
		card.body ??= {};
		card.body.elements ??= [];
		card.body.elements.unshift({ tag: "markdown", content: `<font color='grey'>${options.note}</font>` });
	}
	return card;
}

function buildClarificationCardInner(pending: ClarificationRecord): unknown {
	const questions = pending.questions?.length ? pending.questions : [{ id: "q1", question: pending.question, options: pending.options }];
	const form = questions.length > 1 || questions.some((question) => question.multiSelect || question.allowOther);
	if (form) return buildFormCard(pending, questions, { panels: pending.panels !== false });
	// 勾选式单选：选项长到放不进按钮（> BUTTON_LABEL_MAX）时直接平铺复选框 ——
	// 原来是「编号列表 + 选 1/选 2」，既丑又要来回对照。`radio` 参数可强制走这个形态。
	const numbered = pending.options.some((option) => option.length > BUTTON_LABEL_MAX);
	if (pending.radio || numbered) return buildRadioCard(pending);
	const only = questions[0]!;
	const recommended = new Set(only.recommended ?? []);
	const buttons = pending.options.map((option, index) => ({
		tag: "button",
		// 整行按钮只吃纯文本：推荐直接写在文案里（⭐ + 「推荐」）
		text: { tag: "plain_text", content: recommended.has(index) ? `⭐ ${option}（推荐）` : option },
		type: recommended.has(index) || (recommended.size === 0 && index === 0) ? "primary" : "default",
		width: "fill",
		value: { op: "clarify", clarificationId: pending.id, token: pending.token, choice: option },
	}));
	const question = { tag: "markdown", content: `**需要你确认**\n\n${pending.question}` };
	const reason = only.reason ? { tag: "markdown", content: `<font color='grey'>💡 ${only.reason}</font>` } : undefined;
	return { schema: "2.0", body: { elements: [question, ...(reason ? [reason] : []), ...buttons] } };
}

/**
 * 一卡多题（或需要多选/自填）的表单卡。
 *
 * 为什么用 `form` + 提交按钮而不是「点一下就改卡」：一次点击把所有控件值一次性回传
 * （`action.form_value`），既不烧卡片编辑配额，也不会在手机上闪。
 * 单题、单选、选项都短时仍走上面的「整行按钮」快路径 —— 那是最少点击的形态。
 */
function buildFormCard(pending: ClarificationRecord, questions: ClarificationQuestion[], options: { panels?: boolean } = {}): unknown {
	const usePanels = options.panels ?? true;
	const elements: unknown[] = [{ tag: "markdown", content: questions.length > 1 ? `**需要你确认**（${questions.length} 题）` : "**需要你确认**" }];
	const controls: unknown[] = [];
	for (const [index, question] of questions.entries()) {
		// 单选也走复选框：下拉在长选项下很难看（选项文字被截进一个窄框），平铺勾选更直观。
		// 代价是复选框互不联动，单选靠标题提示 + 提交时的服务端校验（提示会说清勾了哪几个）。
		const recommended = new Set(question.recommended ?? []);
		const body: unknown[] = question.options.map((option, optionIndex) => ({
			tag: "checker", name: checkboxName(question.id, optionIndex), checked: false,
			// 复选框只吃纯文本：推荐标记直接写进文案（⭐ + 「推荐」），理由写在题目下面一行
			text: { tag: "plain_text", content: recommended.has(optionIndex) ? `⭐ ${option}（推荐）` : option },
		}));
		// 每题都带一个自填框：用户想补充的往往不在选项里，少一次「另发一条消息」。
		body.push({
			tag: "input", name: `${question.id}__other`,
			placeholder: { tag: "plain_text", content: "其他（可直接填写）" },
		});
		const title = `${questions.length > 1 ? `Q${index + 1} · ` : ""}${question.question}${question.multiSelect ? "（多选）" : "（单选 · 只勾一个）"}`;
		// 题目之间用分割线隔开：折叠面板收起时边界很淡，多题容易连成一片
		if (index > 0) controls.push({ tag: "hr" });
		// 推荐理由放进表单元素里（放在复选框之前），老客户端也能看到
		if (question.reason) body.unshift({ tag: "markdown", content: `<font color='grey'>💡 ${question.reason}</font>` });
		controls.push(usePanels
			? {
				tag: "collapsible_panel", expanded: true, vertical_spacing: "8px",
				header: { title: { tag: "markdown", content: title }, vertical_align: "center" },
				elements: body,
			}
			: { tag: "markdown", content: `**${title}**` });
		if (!usePanels) controls.push(...body);
	}
	controls.push({ tag: "markdown", content: "<font color='grey'>每题至少勾一项或自填；标「单选」的只能勾一个</font>" });
	controls.push({
		tag: "column_set", flex_mode: "none", horizontal_spacing: "small",
		columns: [
			{
				tag: "column", width: "weighted", weight: 1, elements: [{
					tag: "button", name: "submit", type: "primary", width: "fill",
					// 表单里的按钮认 `form_action_type`（不写 behaviors）；value 带身份，回调缺 form_value 时也能定位
					form_action_type: "submit",
					text: { tag: "plain_text", content: "提交" },
					value: { op: "clarify_submit", clarificationId: pending.id, token: pending.token },
				}],
			},
			{
				tag: "column", width: "weighted", weight: 1, elements: [{
					tag: "button", name: "reset", type: "default", width: "fill",
					form_action_type: "reset",
					text: { tag: "plain_text", content: "重置" },
				}],
			},
		],
	});
	elements.push({ tag: "form", name: "clarify_form", elements: controls });
	return { schema: "2.0", body: { elements } };
}

/** 无卡片权限时的文本回退文案（用户直接回复文字即可）。 */
export function clarificationTextFallback(record: Pick<ClarificationRecord, "question" | "options" | "questions">): string {
	const questions = record.questions?.length ? record.questions : [{ id: "q1", question: record.question, options: record.options, multiSelect: false }];
	const blocks = questions.map((question, index) => {
		const head = questions.length > 1 ? `${index + 1}. ${question.question}${question.multiSelect ? "（可多选）" : ""}` : question.question;
		const recommended = new Set(question.recommended ?? []);
		const lines = question.options.map((option, optionIndex) => `   ${optionIndex + 1}. ${recommended.has(optionIndex) ? `⭐ ${option}（推荐）` : option}`);
		// 没法打按钮的形态也要能看出「建议选哪个」，否则用户只能凭感觉
		if (recommended.size > 0 && question.reason) lines.push(`   💡 ${question.reason}`);
		return [head, ...lines].join("\n");
	});
	return `**需要你确认**\n\n${blocks.join("\n\n")}\n\n（直接回复选项编号或文字即可）`;
}

/**
 * 作答后的卡片：**留在原地变只读**，不再换成一段结果摘要。
 *
 * 原来的做法是把整张卡替换成「谁选了什么」的两行摘要 —— 提问本身和没选的选项一起消失，
 * 群里回看时看不出「当时问的是什么、还给了哪些选项」。现在保留原结构：
 * 问题、全部选项（选中的打勾）、自填内容，只是复选框禁用、按钮撤掉。
 */
export function buildAnsweredCard(input: {
	questions: ClarificationQuestion[];
	answers: ClarificationAnswer[];
	operatorOpenId: string;
	/** 用折叠面板收纳（与提问卡保持一致；单题或显式关闭时平铺）。 */
	panels?: boolean;
	/** 未作答就收场时的头部文案（默认「✅ 已作答」）。 */
	headline?: string;
	/** 未作答时标题里的摘要（默认「（未答）」）。 */
	unansweredSummary?: string;
}): unknown {
	const { questions, answers, operatorOpenId } = input;
	const answeredAt = new Map(answers.map((answer) => [answer.question, answer]));
	const usePanels = (input.panels ?? true) && questions.length > 1;
	const elements: unknown[] = [{
		tag: "markdown",
		content: `<at id=${operatorOpenId}></at> ${input.headline ?? "✅ 已作答"}`,
	}];
	for (const [index, question] of questions.entries()) {
		const answer = answeredAt.get(question.question);
		const picked = new Set(answer?.choices ?? []);
		const recommended = new Set(question.recommended ?? []);
		const checked = question.options.map((option, optionIndex) => ({
			tag: "checker",
			// 同一个 name 重绘不会触发回调（没有 form、没有 behaviors），只用来保持结构一致
			name: checkboxName(question.id, optionIndex),
			checked: picked.has(option),
			disabled: true,
			text: { tag: "plain_text", content: recommended.has(optionIndex) ? `⭐ ${option}（推荐）` : option },
		}));
		const body: unknown[] = [...checked];
		if (answer?.other) {
			// 输入框不能只读，改成一行灰字（保留用户当时填的内容）
			body.push({ tag: "markdown", content: `<font color='grey'>其他：${answer.other}</font>` });
		}
		const summary = answer ? formatAnswer(answer) : (input.unansweredSummary ?? "（未答）");
		const title = `${questions.length > 1 ? `Q${index + 1} · ` : ""}${question.question}${question.multiSelect ? "（多选）" : "（单选）"}`;
		if (index > 0) elements.push({ tag: "hr" });
		elements.push(usePanels
			? {
				// 收起：群里回看时先看到「答了什么」，想看全部选项再点开
				tag: "collapsible_panel", expanded: false, vertical_spacing: "8px",
				header: { title: { tag: "markdown", content: `${title} —— ✅ ${summary}` } },
				elements: body,
			}
			: { tag: "markdown", content: `**${title}** —— ✅ ${summary}` });
		if (!usePanels) elements.push(...body);
	}
	return { schema: "2.0", body: { elements } };
}

/** 点击后卡片留在原地变只读（单题：沿用提问卡的按钮顺序）。 */
export function buildClarificationResultCard(question: string, choice: string, operatorOpenId: string, options?: string[]): unknown {
	const list = options ?? [];
	return buildAnsweredCard({
		questions: [{ id: "q1", question, options: list.includes(choice) ? list : [choice, ...list] }],
		answers: [{ question, choices: [choice] }],
		operatorOpenId,
	});
}

/** 去掉卡片上给选项加的展示装饰（⭐ 前缀、「（推荐）」后缀），匹配时只看选项原文。 */
export function stripChoiceDecoration(text: string): string {
	return String(text ?? "")
		.replace(/^[⭐✓\s]+/u, "")
		.replace(/\s*（推荐）\s*$/u, "")
		.replace(/\s*\(Recommended\)\s*$/iu, "")
		.trim();
}

/** 一题答案的展示文本：「登录、下单（自填：只跑冒烟）」。 */
export function formatAnswer(answer: ClarificationAnswer): string {
	const picked = answer.choices.join("、");
	if (answer.other) return picked ? `${picked}（自填：${answer.other}）` : `自填：${answer.other}`;
	return picked;
}

/** 作答后要重绘的卡片：把记录里的题目（含没选的选项）连同答案一起交给 `buildAnsweredCard`。 */
export function answeredCardFor(record: ClarificationRecord, answers: ClarificationAnswer[], operatorOpenId: string): unknown {
	return buildAnsweredCard({
		questions: questionsOfRecord(record),
		answers,
		operatorOpenId,
		panels: record.panels !== false,
	});
}

/**
 * 用户回 `skip` 后的卡片：保留题目与全部选项（只读），头部写明「已跳过」。
 *
 * 记录已经作废，不重绘的话卡片看着还能点，点下去只会得到「已过期」。
 */
export function skippedCardFor(record: ClarificationRecord, byOpenId?: string): unknown {
	const who = byOpenId ?? record.askerId ?? "";
	return buildAnsweredCard({
		questions: questionsOfRecord(record),
		answers: [],
		operatorOpenId: who,
		panels: record.panels !== false,
		headline: "⏭ 已跳过（回复了 skip，这条提问不再生效）",
		unansweredSummary: "未作答",
	});
}

/** 点击选项后进入会话的消息正文（模型据此继续）。 */
export function clarificationAnswerText(question: string, choice: string): string {
	return `[选择] ${choice}\n（回答你的提问：${question}）`;
}

/**
 * 表单提交后进入会话的消息正文：一题时沿用 `[选择] X` 的形态（模型对它的理解已被
 * 提示词对齐），多题时逐题列出，模型一眼能读到「哪一题答了什么」。
 */
export function clarificationAnswersText(answers: ClarificationAnswer[]): string {
	if (answers.length === 1) {
		const [answer] = answers;
		const text = formatAnswer(answer!);
		return clarificationAnswerText(answer!.question, text);
	}
	const label = (question: string): string => question.replace(/[？?：:\s]+$/u, "");
	const lines = answers.map((answer) => `- ${label(answer.question)}：${formatAnswer(answer)}`);
	return `[选择] 共 ${answers.length} 题\n${lines.join("\n")}\n（以上是用户对提问的作答）`;
}
