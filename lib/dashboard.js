// lib/dashboard.js —— 作战大屏聚合层（纯函数，无 IO、无宿主依赖）
//
// 输入必须是「已经按工作区过滤好」的题目列表；本模块不再自行放宽作用域。
// 全局视图（scope=all）只接受脱敏后的统计行，不会重新展开明细。

import { challengeWorkspace, readonlyWorkspaceIndex, sameWorkspace, workspaceKey } from "./scope.js";

const RANGE_MS = { "24h": 24 * 3600 * 1000, "7d": 7 * 86400 * 1000, "30d": 30 * 86400 * 1000, all: 0 };
const STATUS_LABEL = {
	queued: "排队", running: "运行中", solved: "已解", stuck: "卡住",
	failed: "失败", stopped: "已停止"
};

function num(value) { return Number(value) || 0; }
function stamp(ch) { return num(ch.endedAt) || num(ch.startedAt) || num(ch.createdAt); }

function inRange(ch, range, now) {
	const span = RANGE_MS[range] ?? 0;
	if (!span) return true;
	const at = stamp(ch);
	return at > 0 && at >= now - span;
}

function pct(part, total) { return total > 0 ? Math.round((part / total) * 1000) / 10 : 0; }

function maskFlag(value) {
	const s = String(value ?? "");
	if (s.length <= 8) return "***";
	return s.slice(0, 4) + "***" + s.slice(-2);
}

/**
 * 生成大屏快照。
 * @param {object} options
 * @param {Array}  options.challenges   已按工作区过滤的题目（完整对象）
 * @param {string} options.workspace    当前工作区绝对路径
 * @param {string} options.range        24h | 7d | 30d | all
 * @param {boolean} options.redact      true 时脱敏 flag 与证据（全局只读视图必须为 true）
 * @param {number}  options.now         注入时间，便于单测
 * @param {Array}   options.allChallenges 全量题目，仅用于生成「工作区索引」只读统计
 */
export function buildDashboard({
	challenges = [], workspace = "", range = "all", redact = false,
	now = Date.now(), allChallenges = null, schedule = null, config = null
} = {}) {
	const list = (Array.isArray(challenges) ? challenges : []).filter(Boolean);
	const scoped = list.filter((ch) => inRange(ch, range, now));
	const stats = { total: 0, queued: 0, running: 0, solved: 0, stuck: 0, failed: 0, stopped: 0 };
	for (const ch of scoped) {
		stats.total += 1;
		if (Object.prototype.hasOwnProperty.call(stats, ch.status)) stats[ch.status] += 1;
	}

	const catMap = new Map();
	for (const ch of scoped) {
		const category = String(ch.category || "未分类");
		const row = catMap.get(category) ?? { category, total: 0, solved: 0, running: 0, failed: 0, stuck: 0 };
		row.total += 1;
		if (Object.prototype.hasOwnProperty.call(row, ch.status)) row[ch.status] += 1;
		catMap.set(category, row);
	}
	const categories = [...catMap.values()]
		.map((row) => ({ ...row, rate: pct(row.solved, row.total) }))
		.sort((a, b) => b.total - a.total || a.category.localeCompare(b.category));

	const status = Object.keys(STATUS_LABEL)
		.map((key) => ({ key, label: STATUS_LABEL[key], count: stats[key] ?? 0, rate: pct(stats[key] ?? 0, stats.total) }))
		.filter((row) => row.count > 0 || row.key === "solved" || row.key === "running");

	const durations = [];
	let attempts = 0;
	let promptChars = 0, outputChars = 0, estTokens = 0, estCost = 0;
	for (const ch of scoped) {
		for (const attempt of ch.attempts ?? []) {
			if (!attempt) continue;
			attempts += 1;
			if (num(attempt.endedAt) >= num(attempt.startedAt) && num(attempt.startedAt) > 0) {
				durations.push(num(attempt.endedAt) - num(attempt.startedAt));
			}
			promptChars += num(attempt.promptChars);
			outputChars += num(attempt.outputChars);
			estTokens += num(attempt.estTokens);
			estCost += num(attempt.estCost);
		}
	}
	const timing = {
		attempts,
		totalMs: durations.reduce((a, b) => a + b, 0),
		avgMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 0,
		maxMs: durations.length ? Math.max(...durations) : 0
	};
	const usage = { promptChars, outputChars, estTokens, estCost: Math.round(estCost * 1e6) / 1e6 };

	const ledger = [];
	const events = [];
	for (const ch of scoped) {
		const ws = challengeWorkspace(ch);
		for (const flag of ch.flags ?? []) {
			if (!flag) continue;
			ledger.push({
				challengeId: String(ch.id ?? ""),
				title: String(ch.title ?? ""),
				category: String(ch.category ?? ""),
				workspace: ws,
				flag: redact ? maskFlag(flag.value) : String(flag.value ?? ""),
				verified: !!flag.verified,
				method: String(flag.method ?? ""),
				evidence: redact ? "" : String(flag.evidence ?? "").slice(0, 240),
				at: num(flag.recordedAt) || stamp(ch)
			});
		}
		for (const ev of ch.events ?? []) {
			if (!ev) continue;
			events.push({
				challengeId: String(ch.id ?? ""),
				title: String(ch.title ?? ""),
				workspace: ws,
				kind: String(ev.kind ?? ev.type ?? "note"),
				text: String(ev.text ?? ev.message ?? "").slice(0, 200),
				at: num(ev.at) || num(ev.ts) || stamp(ch)
			});
		}
	}
	ledger.sort((a, b) => b.at - a.at);
	events.sort((a, b) => b.at - a.at);

	const queue = scoped
		.filter((ch) => ch.status === "running" || ch.status === "queued")
		.map((ch) => ({
			id: String(ch.id ?? ""),
			title: String(ch.title ?? ""),
			category: String(ch.category ?? ""),
			status: String(ch.status ?? ""),
			workspace: challengeWorkspace(ch),
			attempts: (ch.attempts ?? []).length,
			elapsedMs: ch.status === "running" && num(ch.startedAt) > 0 ? Math.max(0, now - num(ch.startedAt)) : 0
		}))
		.sort((a, b) => (a.status === b.status ? b.elapsedMs - a.elapsedMs : (a.status === "running" ? -1 : 1)));

	const dayMap = new Map();
	for (const ch of scoped) {
		const at = stamp(ch);
		if (!at) continue;
		const day = new Date(at).toISOString().slice(0, 10);
		const row = dayMap.get(day) ?? { day, created: 0, solved: 0 };
		row.created += 1;
		if (ch.status === "solved") row.solved += 1;
		dayMap.set(day, row);
	}
	const timeline = [...dayMap.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-30);

	// 全工作区视图只给统计索引，绝不展开其他工作区的明细。
	const indexSource = Array.isArray(allChallenges) ? allChallenges : list;
	const workspaces = readonlyWorkspaceIndex(indexSource).map((row) => ({
		...row,
		current: !!workspace && sameWorkspace(row.workspace, workspace)
	}));

	return {
		ok: true,
		generatedAt: now,
		workspace,
		workspaceKey: workspaceKey(workspace),
		scope: redact ? "readonly-all" : "workspace",
		range,
		redact,
		kpi: {
			...stats,
			active: stats.running + stats.queued,
			attention: stats.stuck + stats.failed,
			solvedRate: pct(stats.solved, stats.total),
			avgMs: timing.avgMs,
			estCost: usage.estCost,
			lastAt: scoped.reduce((max, ch) => Math.max(max, stamp(ch)), 0)
		},
		status,
		categories,
		workspaces,
		ledger: ledger.slice(0, 50),
		events: events.slice(0, 40),
		queue: queue.slice(0, 40),
		timeline,
		timing,
		usage,
		schedule: schedule ?? null,
		config: config ?? null
	};
}

export const DASHBOARD_RANGES = Object.keys(RANGE_MS);
