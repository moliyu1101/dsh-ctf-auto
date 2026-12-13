// lib/redteam.js —— REDTEAM 任务台账作战大屏聚合层（纯函数，无 IO、无宿主依赖）
//
// 对齐上游 dsh-redteam-model/plugins/dsh-redteam-results 的作战大屏契约：
//   LIVE 跨会话全局 · 实时时钟 · 成果统计卡 · 模式成果分布 · 任务流水 · 风险等级占比。
// 本插件的「模式」= CTF 题型模块，「成果」= flag / 已解题目，「风险」= 卡点优先级。
//
// 工作区契约：
//   1. 默认只聚合当前工作区的明细；其他工作区只输出只读统计索引。
//   2. scope=all 时任务流水改为工作区级聚合行，不展开其他工作区的题目名/flag/证据。
//   3. 本模块不写任何状态；LIVE 只是「轮询刷新」语义，不代表后台新增写入。

import path from "node:path";
import { buildDashboard } from "./dashboard.js";
import { filterByWorkspace, readonlyWorkspaceIndex, workspaceKey } from "./scope.js";
import { contestPhase } from "./strategy.js";

export const LIVE_TICK_MS = 15000;

function num(v) { return Number(v) || 0; }
function pct(part, total) { return total > 0 ? Math.round((part / total) * 1000) / 10 : 0; }
function basename(ws) {
	if (!ws) return "未归属目标";
	try { return path.basename(String(ws)) || String(ws); } catch { return String(ws); }
}

/**
 * 生成 LIVE 作战大屏快照。
 * @param {object} o 与 buildDashboard 同构，额外接受 sessionId / scopeAll
 */
export function buildRedteamScreen({
	challenges = [], allChallenges = null, workspace = "", range = "all",
	now = Date.now(), redact = false, scopeAll = false, sessionId = "", config = null, contest = null
} = {}) {
	const raw = Array.isArray(challenges) ? challenges.filter(Boolean) : [];
	const all = Array.isArray(allChallenges) ? allChallenges.filter(Boolean) : raw;
	const mine = filterByWorkspace(raw, workspace);
	// 全局视图的 KPI 允许聚合统计，但明细永远只来自本工作区。
	const aggregate = scopeAll ? all : mine;
	const d = buildDashboard({
		challenges: aggregate,
		allChallenges: all,
		workspace,
		range,
		redact: redact || scopeAll,
		now,
		config
	});

	const kpi = d.kpi ?? {};
	const ledger = d.ledger ?? [];
	const flagsTotal = ledger.length;
	const verified = ledger.filter((f) => f.verified).length;
	const candidates = flagsTotal - verified;
	const attention = num(kpi.attention);
	const active = num(kpi.active);

	// 模式成果分布（题型模块 → 成果数 / 已解数 / 占比）。
	const modeDistribution = (d.categories ?? []).map((row) => ({
		key: row.category,
		label: row.category || "未分类",
		total: row.total,
		solved: row.solved,
		running: row.running,
		stuck: row.stuck + row.failed,
		rate: row.rate,
		share: pct(row.total, kpi.total)
	})).sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));

	// 风险等级占比（红 = 卡住/失败，橙 = 待验证候选 flag，蓝 = 进行中，灰 = 排队，绿 = 已收口）。
	const riskRows = [
		{ key: "high", label: "高 · 卡点/失败", count: attention, tone: "high" },
		{ key: "pending", label: "中 · 待验证 flag", count: candidates, tone: "pending" },
		{ key: "running", label: "中 · 解题中", count: active, tone: "running" },
		{ key: "queued", label: "低 · 排队", count: num(kpi.queued), tone: "queued" },
		{ key: "closed", label: "已收口 · 已解", count: num(kpi.solved), tone: "closed" }
	];
	const riskTotal = riskRows.reduce((n, r) => n + r.count, 0);
	const riskShare = riskRows.map((row) => ({ ...row, rate: pct(row.count, riskTotal) }));

	// 任务流水：本工作区 = 题目级明细；全局 = 工作区级聚合（不泄露其他工作区题目细节）。
	let taskFlow;
	if (scopeAll) {
		taskFlow = readonlyWorkspaceIndex(all).map((row) => ({
			kind: "workspace",
			title: basename(row.workspace),
			detail: `${row.total} 题 · 已解 ${row.solved} · 活跃 ${num(row.running) + num(row.queued)}`,
			at: row.lastAt,
			tone: row.current ?? false,
			readonly: true
		})).sort((a, b) => b.at - a.at).slice(0, 20);
	} else {
		const fromEvents = (d.events ?? []).map((ev) => ({
			kind: ev.kind, title: ev.title, detail: ev.text,
			at: ev.at, tone: ev.kind === "error" || ev.kind === "stuck" ? "high" : "running",
			readonly: false
		}));
		const fromFlags = ledger.map((f) => ({
			kind: f.verified ? "flag-verified" : "flag-candidate",
			title: f.title,
			detail: f.verified ? "flag 已验证" : "候选 flag 待验证",
			at: f.at, tone: f.verified ? "closed" : "pending", readonly: false
		}));
		taskFlow = [...fromEvents, ...fromFlags]
			.sort((a, b) => num(b.at) - num(a.at))
			.slice(0, 30);
	}

	const workspaces = (d.workspaces ?? []).map((row) => ({
		...row,
		label: basename(row.workspace),
		share: pct(row.total, kpi.total)
	}));

	return {
		ok: true,
		live: true,
		tickMs: LIVE_TICK_MS,
		generatedAt: now,
		clock: new Date(now).toISOString(),
		workspace,
		workspaceKey: workspaceKey(workspace),
		sessionId: String(sessionId ?? ""),
		scope: scopeAll || redact ? "readonly-all" : "workspace",
		readonly: scopeAll || redact === true,
		range,
		title: "CTF 任务台账作战大屏",
		subtitle: "GLOBAL LEDGER · 跨会话/跨工作区只读聚合",
		overview: {
			challenges: num(kpi.total),
			findings: flagsTotal,
			verified,
			candidates,
			attention,
			active,
			solved: num(kpi.solved),
			solvedRate: num(kpi.solvedRate),
			sessions: workspaces.length,
			estCost: num(kpi.estCost)
		},
		modeDistribution,
		riskShare,
		taskFlow,
		statusChips: d.status ?? [],
		queue: d.queue ?? [],
		timeline: d.timeline ?? [],
		workspaces,
		usage: d.usage ?? {},
		timing: d.timing ?? {},
		config: config ?? null,
		// 比赛窗口只属于当前工作区；跨工作区聚合视图不带任何比赛信息
		contest: scopeAll || redact
			? { name: "", phase: "idle", label: "", remainingMs: 0, advice: [] }
			: contestPhase(contest, now),
		policy: {
			strictWorkspace: true,
			sessionScopedCache: true,
			globalView: "readonly",
			dispatchGate: "canWrite"
		},
		note: scopeAll
			? "LIVE · 跨工作区全局：任务流水按工作区聚合，flag/证据一律脱敏，不提供跨区写入口。"
			: "LIVE · 本工作区：明细仅来自当前会话 cwd，其他工作区只显示只读统计索引。"
	};
}
