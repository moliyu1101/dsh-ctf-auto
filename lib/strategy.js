// lib/strategy.js —— 比赛策略层（纯函数，无 IO、无宿主依赖）
//
// 对齐上游 dsh-redteam-model 的 ctf-playbook「比赛策略层」：
//   · 调度优先级（分值 / 擅长模块 / 手动置顶）
//   · 卡点让位（已有多次尝试仍无结果的题把槽位让给未测题，之后靠等待时长回归，不会饿死）
//   · 收官纪律（比赛窗口尾部：先收已开题、软题快抢、不开新硬题、未提交对账）
//
// 设计约束：
//   1. 排序只决定「谁先拿到槽位」，不拦截、不停止任何题目；fifo 模式与历史行为完全一致。
//   2. 擅长度与比赛阶段由调用方按题目所属工作区解析（contextOf(challenge)），本模块不做跨工作区聚合。
//   3. 每个得分项都给出可读原因，面板据此解释「为什么它排在前面」。

export const QUEUE_MODES = ["fifo", "value", "smart"];
export const QUEUE_MODE_LABEL = { fifo: "先来先到", value: "分值优先", smart: "智能调度" };
export const PRIORITY_LEVELS = ["high", "normal", "low"];
export const PRIORITY_LABEL = { high: "置顶", normal: "普通", low: "靠后" };
export const PHASES = ["idle", "normal", "endgame", "ended"];
export const PHASE_LABEL = { idle: "未设比赛", normal: "比赛中", endgame: "收官阶段", ended: "已结束" };

/** 未填写开始时间时，默认把结束前 45 分钟视为收官阶段。 */
export const DEFAULT_ENDGAME_LEAD_MS = 45 * 60 * 1000;
export const DEFAULT_ENDGAME_RATIO = 0.15;

const PRIORITY_OFFSET = { high: 10000, normal: 0, low: -10000 };
/** 已用尝试达到该次数仍无结果 → 让位。 */
export const ROTATE_AFTER_ATTEMPTS = 2;

function num(value) { return Number(value) || 0; }
function round(value) { return Math.round(value * 100) / 100; }

/** 比赛窗口归一化；既无名称也无结束时间时视为未设置（返回 null）。 */
export function normalizeContest(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const name = String(raw.name ?? "").trim().slice(0, 80);
	const toMs = (value) => {
		if (value == null || value === "") return 0;
		if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
		const text = String(value).trim();
		if (/^\d+$/.test(text)) return Math.round(Number(text));
		const parsed = Date.parse(text);
		return Number.isFinite(parsed) ? parsed : 0;
	};
	const endsAt = toMs(raw.endsAt ?? raw.endAt ?? raw.end);
	const startsAt = toMs(raw.startsAt ?? raw.startAt ?? raw.start);
	const ratioRaw = num(raw.endgameRatio);
	const endgameRatio = ratioRaw > 0 ? Math.min(0.5, Math.max(0.02, ratioRaw)) : DEFAULT_ENDGAME_RATIO;
	if (!name && !endsAt) return null;
	return {
		name: name || "未命名比赛",
		startsAt: startsAt && endsAt && startsAt >= endsAt ? 0 : startsAt,
		endsAt,
		endgameRatio,
		leadMs: Math.max(60_000, num(raw.endgameLeadMs) || DEFAULT_ENDGAME_LEAD_MS)
	};
}

/** 题目的分值 / 解出人数（平台导入时保留在 challenge.platform）。 */
export function challengeValue(challenge) {
	if (!challenge) return 0;
	const platform = challenge.platform && typeof challenge.platform === "object" ? challenge.platform : {};
	return num(platform.value ?? challenge.value);
}
export function challengeSolves(challenge) {
	const platform = challenge?.platform && typeof challenge.platform === "object" ? challenge.platform : {};
	return platform.solves == null ? null : num(platform.solves);
}
export function challengePriority(challenge) {
	const value = String(challenge?.priority ?? "").trim().toLowerCase();
	return PRIORITY_LEVELS.includes(value) ? value : "normal";
}

/**
 * 比赛阶段。endgame 判定优先用「占全程比例」，没有开始时间时退化为「距结束 N 分钟」。
 * @returns {{phase:string,label:string,remainingMs:number,endsAt:number,name:string,advice:string[]}}
 */
export function contestPhase(contest, now = Date.now()) {
	const c = normalizeContest(contest);
	if (!c || !c.endsAt) {
		return { phase: "idle", label: PHASE_LABEL.idle, remainingMs: 0, endsAt: 0, name: c ? c.name : "", advice: [] };
	}
	const remainingMs = c.endsAt - now;
	if (remainingMs <= 0) {
		return {
			phase: "ended", label: PHASE_LABEL.ended, remainingMs: 0, endsAt: c.endsAt, name: c.name,
			advice: ["比赛已结束：停止开新题，核对已验证 flag 是否全部提交并完成复盘。"]
		};
	}
	let endgame = remainingMs <= c.leadMs;
	let basis = `距结束不足 ${Math.round(c.leadMs / 60000)} 分钟`;
	if (c.startsAt) {
		const total = c.endsAt - c.startsAt;
		if (total > 0) {
			endgame = remainingMs / total <= c.endgameRatio;
			basis = `剩余 ${Math.max(0, Math.round((remainingMs / total) * 100))}%（收官线 ${Math.round(c.endgameRatio * 100)}%）`;
		}
	}
	if (!endgame) return { phase: "normal", label: PHASE_LABEL.normal, remainingMs, endsAt: c.endsAt, name: c.name, advice: [] };
	return {
		phase: "endgame", label: PHASE_LABEL.endgame, remainingMs, endsAt: c.endsAt, name: c.name, basis,
		advice: [
			"未提交对账：核对已验证 flag 是否都已提交到平台。",
			"先收已开题：已有尝试的题优先拿到槽位。",
			"软题快抢：擅长模块里未测的题优先。",
			"不开新硬题：非擅长模块的未测题让位，等下一场比赛。"
		]
	};
}

/**
 * 擅长模块统计：按模块的已解比例，拉普拉斯平滑避免「1 题解出 = 100% 擅长」。
 * @returns {Map<string,{total:number,solved:number,rate:number}>}
 */
export function moduleAffinity(challenges) {
	const map = new Map();
	for (const ch of Array.isArray(challenges) ? challenges : []) {
		if (!ch) continue;
		const key = String(ch.category ?? "").trim().toLowerCase();
		if (!key) continue;
		const row = map.get(key) ?? { total: 0, solved: 0, rate: 0 };
		row.total += 1;
		if (ch.status === "solved") row.solved += 1;
		row.rate = round((row.solved + 1) / (row.total + 2));
		map.set(key, row);
	}
	return map;
}

function resolve(value, challenge) {
	return typeof value === "function" ? value(challenge) : value;
}

/**
 * 单题排队得分与原因。
 * @param {object} challenge
 * @param {object} ctx { mode, now, maxValue, oldestAt, phase, affinity }
 */
export function scoreQueued(challenge, ctx = {}) {
	if (!challenge) return { score: 0, reasons: [], priority: "normal", value: 0 };
	const mode = QUEUE_MODES.includes(ctx.mode) ? ctx.mode : "fifo";
	const now = num(ctx.now) || Date.now();
	const reasons = [];
	let score = 0;
	const priority = challengePriority(challenge);
	if (priority !== "normal") {
		score += PRIORITY_OFFSET[priority];
		reasons.push({ key: "priority", label: `手动${PRIORITY_LABEL[priority]}`, points: PRIORITY_OFFSET[priority] });
	}
	if (mode === "fifo") return { score, reasons, priority, value: challengeValue(challenge) };

	const value = challengeValue(challenge);
	const maxValue = Math.max(1, num(ctx.maxValue));
	const valuePts = value > 0 ? round((40 * value) / maxValue) : 0;
	if (valuePts > 0) {
		score += valuePts;
		reasons.push({ key: "value", label: `分值 ${value}`, points: valuePts });
	}
	// 等待时长：创建得越早分越高（最老的题得满分 10，刚入队的接近 0）。
	// 作用是防止低分题饿死，并让「卡点让位」的题在等待一段时间后自然回到队首。
	const createdAt = num(challenge.createdAt) || now;
	const oldestAt = Math.min(num(ctx.oldestAt) || createdAt, createdAt);
	const span = now - oldestAt;
	const recency = span > 0 ? Math.min(1, Math.max(0, (createdAt - oldestAt) / span)) : 0;
	const waitPts = round(10 * (1 - recency));
	if (mode === "value") return { score: round(score), reasons, priority, value };

	const solves = challengeSolves(challenge);
	if (value > 0 && solves === 0) {
		score += 6;
		reasons.push({ key: "first-blood", label: "尚无人解出 · 首通机会", points: 6 });
	}
	const affinity = resolve(ctx.affinity, challenge);
	const key = String(challenge.category ?? "").trim().toLowerCase();
	const rate = key && affinity instanceof Map && affinity.has(key) ? affinity.get(key).rate : 0;
	if (rate > 0) {
		const pts = round(20 * rate);
		score += pts;
		reasons.push({ key: "affinity", label: `擅长模块（历史解出率 ${Math.round(rate * 100)}%）`, points: pts });
	}
	const attempts = Array.isArray(challenge.attempts) ? challenge.attempts.length : 0;
	const phase = PHASES.includes(ctx.phase) ? ctx.phase : "normal";
	if (phase === "endgame") {
		if (attempts > 0) {
			score += 40;
			reasons.push({ key: "endgame-open", label: "收官：先收已开题", points: 40 });
		} else if (rate >= 0.5) {
			score += 20;
			reasons.push({ key: "endgame-soft", label: "收官：软题快抢", points: 20 });
		} else {
			score -= 20;
			reasons.push({ key: "endgame-hard", label: "收官：不开新硬题", points: -20 });
		}
	} else if (attempts >= ROTATE_AFTER_ATTEMPTS) {
		score -= 15;
		reasons.push({ key: "rotate", label: `卡点让位（已尝试 ${attempts} 次）`, points: -15 });
	}
	score += waitPts;
	if (waitPts >= 5) reasons.push({ key: "wait", label: "等待较久", points: waitPts });
	return { score: round(score), reasons, priority, value, attempts };
}

/**
 * 队列排序：返回带名次、得分与原因的行。输入顺序作为稳定的最终决胜项。
 * @param {Array} challenges
 * @param {object} options { mode, now, phase, affinity, contextOf(challenge) -> { phase, affinity } }
 */
export function rankQueue(challenges, options = {}) {
	const mode = QUEUE_MODES.includes(options.mode) ? options.mode : "fifo";
	const now = num(options.now) || Date.now();
	const list = (Array.isArray(challenges) ? challenges : []).filter(Boolean);
	if (list.length === 0) return [];
	const values = list.map(challengeValue);
	const maxValue = Math.max(0, ...values);
	const createdAts = list.map((c) => num(c.createdAt) || now);
	const oldestAt = Math.min(...createdAts);
	const rows = list.map((challenge, index) => {
		const context = typeof options.contextOf === "function" ? options.contextOf(challenge) || {} : {};
		const scored = scoreQueued(challenge, {
			mode,
			now,
			maxValue,
			oldestAt,
			phase: context.phase ?? options.phase,
			affinity: context.affinity ?? options.affinity
		});
		return { ...scored, id: String(challenge.id ?? ""), index };
	});
	rows.sort((a, b) => {
		if (b.score !== a.score) return b.score - a.score;
		if (mode !== "fifo") {
			// 同分：分值高者优先，其后按等待时长（创建更早者优先）。
			if (b.value !== a.value) return b.value - a.value;
			const ca = createdAts[a.index] ?? 0;
			const cb = createdAts[b.index] ?? 0;
			if (ca !== cb) return ca - cb;
		}
		return a.index - b.index;
	});
	return rows.map((row, position) => ({ ...row, position: position + 1 }));
}

/** 取下一个应拿到槽位的题；不满足 predicate（例如靶机串行约束）的题直接跳过。 */
export function pickNext(challenges, options = {}, predicate) {
	const list = (Array.isArray(challenges) ? challenges : []).filter((c) => c && (typeof predicate !== "function" || predicate(c)));
	if (list.length === 0) return undefined;
	const first = rankQueue(list, options)[0];
	if (!first) return undefined;
	return list.find((c) => String(c.id ?? "") === first.id) ?? undefined;
}

export default {
	QUEUE_MODES, QUEUE_MODE_LABEL, PRIORITY_LEVELS, PRIORITY_LABEL, PHASES, PHASE_LABEL,
	normalizeContest, contestPhase, moduleAffinity, challengeValue, challengeSolves,
	challengePriority, scoreQueued, rankQueue, pickNext
};
