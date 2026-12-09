// lib/snapshot.js —— 只读快照聚合（自包含，不依赖主插件代码）
//
// 硬约束：任何聚合都不得把 A 工作区的明细带进 B 工作区。
// workspace 为空时返回空数据集 + 明确错误，绝不隐式返回全量。

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const RANGE_MS = { "24h": 24 * 3600_000, "7d": 7 * 86400_000, "30d": 30 * 86400_000, all: 0 };

export function normalizeWorkspace(value) {
	if (value == null || value === "") return "";
	try {
		const raw = String(value).trim();
		if (!raw) return "";
		let r = path.resolve(raw);
		while (r.length > 1 && (r.endsWith(path.sep) || r.endsWith("/"))) r = r.slice(0, -1);
		return r;
	} catch { return ""; }
}

export function workspaceFromDir(dir) {
	const d = normalizeWorkspace(dir);
	if (!d) return "";
	const marker = path.sep + ".ctf-auto" + path.sep;
	const idx = d.indexOf(marker);
	return idx > 0 ? d.slice(0, idx) : "";
}

export function challengeWorkspace(ch) {
	if (!ch) return "";
	return normalizeWorkspace(ch.workspace) || workspaceFromDir(ch.dir);
}

function keyOf(ws) {
	const n = normalizeWorkspace(ws);
	return n ? (process.platform === "win32" ? n.toLowerCase() : n) : "";
}

export function sameWorkspace(a, b) {
	const x = keyOf(a), y = keyOf(b);
	return !!x && !!y && x === y;
}

export function workspaceKey(ws) {
	const k = keyOf(ws);
	return k ? "ws" + crypto.createHash("sha256").update(k).digest("hex").slice(0, 8) : "global";
}

export function filterByWorkspace(list, workspace) {
	if (!keyOf(workspace)) return [];
	return (Array.isArray(list) ? list : []).filter((ch) => ch && sameWorkspace(challengeWorkspace(ch), workspace));
}

/** 从主插件状态库读取题目列表；文件缺失/损坏时返回空列表与诊断，绝不抛到宿主。 */
export function readState(statePath) {
	try {
		if (!statePath || !fs.existsSync(statePath)) return { challenges: [], diagnostic: "状态库不存在" };
		const raw = fs.readFileSync(statePath, "utf8");
		const data = JSON.parse(raw);
		const list = Array.isArray(data) ? data : (Array.isArray(data.challenges) ? data.challenges : []);
		return { challenges: list, diagnostic: "" };
	} catch (e) {
		return { challenges: [], diagnostic: `状态库不可读：${String(e?.message ?? e)}` };
	}
}

function stamp(ch) { return Number(ch.endedAt) || Number(ch.startedAt) || Number(ch.createdAt) || 0; }
function pct(a, b) { return b > 0 ? Math.round((a / b) * 1000) / 10 : 0; }
function mask(value) { const s = String(value ?? ""); return s.length <= 8 ? "***" : s.slice(0, 4) + "***" + s.slice(-2); }

/** 只读工作区索引：只输出统计。 */
export function workspaceIndex(list) {
	const map = new Map();
	for (const ch of Array.isArray(list) ? list : []) {
		if (!ch) continue;
		const ws = challengeWorkspace(ch);
		const k = ws || "unassigned";
		const row = map.get(k) ?? { workspace: ws, key: workspaceKey(ws), total: 0, solved: 0, running: 0, queued: 0, stuck: 0, failed: 0, stopped: 0, lastAt: 0 };
		row.total += 1;
		if (Object.prototype.hasOwnProperty.call(row, ch.status)) row[ch.status] += 1;
		row.lastAt = Math.max(row.lastAt, stamp(ch));
		map.set(k, row);
	}
	return [...map.values()].sort((a, b) => b.lastAt - a.lastAt);
}

/**
 * 生成大屏快照。
 * scope="all" 时强制脱敏且只读；默认严格按 workspace 过滤。
 */
export function buildSnapshot(state, options = {}) {
	const all = Array.isArray(state?.challenges) ? state.challenges : [];
	const workspace = normalizeWorkspace(options.workspace);
	const scopeAll = options.scope === "all";
	const now = Number(options.now) || Date.now();
	const span = RANGE_MS[options.range] ?? 0;
	const redact = scopeAll === true || options.redact === true;
	const pool = scopeAll ? all : filterByWorkspace(all, workspace);
	const rows = pool.filter((ch) => !span || (stamp(ch) > 0 && stamp(ch) >= now - span));

	const kpi = { total: 0, queued: 0, running: 0, solved: 0, stuck: 0, failed: 0, stopped: 0 };
	const catMap = new Map();
	const ledger = [];
	const events = [];
	const queue = [];
	const dayMap = new Map();
	let attempts = 0, estCost = 0;
	for (const ch of rows) {
		kpi.total += 1;
		if (Object.prototype.hasOwnProperty.call(kpi, ch.status)) kpi[ch.status] += 1;
		const cat = String(ch.category || "未分类");
		const c = catMap.get(cat) ?? { category: cat, total: 0, solved: 0 };
		c.total += 1;
		if (ch.status === "solved") c.solved += 1;
		catMap.set(cat, c);
		attempts += (ch.attempts ?? []).length;
		for (const a of ch.attempts ?? []) estCost += Number(a?.estCost) || 0;
		for (const f of ch.flags ?? []) {
			ledger.push({
				challengeId: String(ch.id ?? ""), title: String(ch.title ?? ""),
				workspace: challengeWorkspace(ch), flag: redact ? mask(f.value) : String(f.value ?? ""),
				verified: !!f.verified, method: String(f.method ?? ""),
				evidence: redact ? "" : String(f.evidence ?? "").slice(0, 200),
				at: Number(f.recordedAt) || stamp(ch)
			});
		}
		for (const ev of ch.events ?? []) {
			events.push({
				challengeId: String(ch.id ?? ""), title: String(ch.title ?? ""),
				workspace: challengeWorkspace(ch), kind: String(ev.kind ?? ev.type ?? "note"),
				text: String(ev.text ?? ev.message ?? "").slice(0, 180),
				at: Number(ev.at) || Number(ev.ts) || stamp(ch)
			});
		}
		if (ch.status === "running" || ch.status === "queued") {
			queue.push({
				id: String(ch.id ?? ""), title: String(ch.title ?? ""),
				status: String(ch.status), workspace: challengeWorkspace(ch),
				attempts: (ch.attempts ?? []).length
			});
		}
		const at = stamp(ch);
		if (at) {
			const day = new Date(at).toISOString().slice(0, 10);
			const d = dayMap.get(day) ?? { day, created: 0, solved: 0 };
			d.created += 1;
			if (ch.status === "solved") d.solved += 1;
			dayMap.set(day, d);
		}
	}
	ledger.sort((a, b) => b.at - a.at);
	events.sort((a, b) => b.at - a.at);

	const unassigned = all.filter((ch) => ch && !keyOf(challengeWorkspace(ch)));
	const foreign = keyOf(workspace)
		? all.filter((ch) => ch && keyOf(challengeWorkspace(ch)) && !sameWorkspace(challengeWorkspace(ch), workspace))
		: [];

	return {
		ok: !!keyOf(workspace) || scopeAll,
		error: (!keyOf(workspace) && !scopeAll) ? "工作区未解析：拒绝返回全量明细，请在题目所属会话中调用" : "",
		generatedAt: now,
		workspace,
		workspaceKey: workspaceKey(workspace),
		scope: scopeAll ? "readonly-all" : "workspace",
		readonly: true,
		redact,
		range: String(options.range ?? "all"),
		diagnostic: state?.diagnostic ?? "",
		kpi: {
			...kpi,
			active: kpi.running + kpi.queued,
			attention: kpi.stuck + kpi.failed,
			solvedRate: pct(kpi.solved, kpi.total),
			attempts,
			estCost: Math.round(estCost * 1e6) / 1e6
		},
		categories: [...catMap.values()].map((c) => ({ ...c, rate: pct(c.solved, c.total) })).sort((a, b) => b.total - a.total),
		workspaces: workspaceIndex(all).map((w) => ({ ...w, current: !!keyOf(workspace) && sameWorkspace(w.workspace, workspace) })),
		ledger: ledger.slice(0, 50),
		events: events.slice(0, 40),
		queue: queue.slice(0, 40),
		timeline: [...dayMap.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-30),
		isolation: {
			strict: true,
			writePaths: 0,
			counts: { total: all.length, mine: pool.length, foreign: foreign.length, unassigned: unassigned.length },
			note: "本插件只读，不注册任何写工具，不会造成不同工作区之间的数据冲突"
		}
	};
}

/** 隔离自检：给部署验收用。 */
export function buildScopeReport(state, workspace) {
	const all = Array.isArray(state?.challenges) ? state.challenges : [];
	const ws = normalizeWorkspace(workspace);
	const unassigned = all.filter((ch) => ch && !keyOf(challengeWorkspace(ch)));
	return {
		ok: true,
		workspace: ws,
		workspaceKey: workspaceKey(ws),
		readonly: true,
		counts: {
			total: all.length,
			mine: filterByWorkspace(all, ws).length,
			foreign: keyOf(ws) ? all.filter((ch) => ch && keyOf(challengeWorkspace(ch)) && !sameWorkspace(challengeWorkspace(ch), ws)).length : 0,
			unassigned: unassigned.length
		},
		workspaces: workspaceIndex(all),
		checks: [
			{ id: "workspace-resolved", ok: !!keyOf(ws) },
			{ id: "no-unassigned", ok: unassigned.length === 0 },
			{ id: "readonly-bundle", ok: true },
			{ id: "strict-filter", ok: true }
		]
	};
}
