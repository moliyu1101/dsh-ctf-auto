// dsh-ctf-auto / lib/replay.js —— 复盘回放与 writeup 草稿（纯函数，无 IO）。
//
// 把四处时间线合成一条可读回放：
//   题目事件 challenge.events / 尝试 challenge.attempts / flag 台账 challenge.flags / 事实 facts
//   共享解题图谱 graphEntries（route/intent/evidence/flag_candidate/platform_verdict）
//   过程留痕 traceRows（仅取 error/blocked 关键行 + 工具计数，避免刷屏）
// 输出：结构化 replay（工具 ctf_replay 返回）+ markdown 复盘 / writeup 草稿。

import { cleanStatement } from "./writeup.js";

function isPlainObject(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
function num(v, fallback = 0) { const n = Number(v); return Number.isFinite(n) ? n : fallback; }
function clip(s, n) { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n)}…` : t; }
function fmtTime(ms) {
	const n = num(ms, 0);
	if (!n) return "--:--:--";
	const d = new Date(n);
	if (Number.isNaN(d.getTime())) return "--:--:--";
	const p = (x) => String(x).padStart(2, "0");
	return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fmtDuration(ms) {
	const s = Math.max(0, Math.round(num(ms, 0) / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${s % 60}s`;
	return `${Math.floor(m / 60)}h${m % 60}m`;
}
function fmtDate(ms) {
	const n = num(ms, 0);
	if (!n) return new Date().toISOString();
	try { return new Date(n).toISOString().replace("T", " ").slice(0, 19) + "Z"; } catch { return new Date().toISOString(); }
}

/**
 * 合成复盘时间线。
 * @param {{challenge?:object, graphEntries?:Array, traceRows?:Array, now?:number}} input
 */
export function buildReplay(input = {}) {
	const ch = isPlainObject(input.challenge) ? input.challenge : {};
	const entries = Array.isArray(input.graphEntries) ? input.graphEntries : [];
	const traceRows = Array.isArray(input.traceRows) ? input.traceRows : [];
	const now = num(input.now, Date.now());
	const timeline = [];
	const push = (at, source, kind, text, extra = {}) => {
		const t = num(at, 0);
		if (!text) return;
		timeline.push({ at: t, time: fmtTime(t), source, kind, text: String(text), ...extra });
	};

	for (const ev of Array.isArray(ch.events) ? ch.events : []) {
		if (!isPlainObject(ev)) continue;
		push(ev.at, "event", String(ev.kind || "note"), String(ev.text || ""), ev.attempt != null ? { attempt: ev.attempt } : {});
	}
	for (const a of Array.isArray(ch.attempts) ? ch.attempts : []) {
		if (!isPlainObject(a)) continue;
		if (a.startedAt) push(a.startedAt, "attempt", "attempt-start", `第 ${a.n} 次尝试开始（角度 ${a.angle || "?"}）`, { attempt: a.n });
		if (a.endedAt) push(a.endedAt, "attempt", `attempt-${a.status || "completed"}`, `第 ${a.n} 次尝试结束：${a.status || ""}${a.summary ? ` — ${clip(a.summary, 200)}` : ""}${a.stopReason ? `（${clip(a.stopReason, 120)}）` : ""}`, { attempt: a.n });
	}
	for (const f of Array.isArray(ch.flags) ? ch.flags : []) {
		if (!isPlainObject(f)) continue;
		const status = f.verified ? "已验证" : f.platformRejected ? "平台已拒" : "待验证";
		push(f.recordedAt, "flag", "flag", `flag ${status}：${f.value}${f.method ? `（${f.method}）` : ""}${f.evidence ? ` — ${clip(f.evidence, 160)}` : ""}`);
	}
	for (const f of Array.isArray(ch.facts) ? ch.facts : []) {
		if (!isPlainObject(f)) continue;
		push(f.at, "fact", `fact-${f.kind || "note"}`, clip(f.text, 260));
	}
	for (const e of entries) {
		if (!isPlainObject(e)) continue;
		const at = e.at || e.releasedAt || e.updatedAt;
		if (e.type === "route") push(at, "graph", "route", `路径[${e.state || "open"}]：${clip(e.text, 240)}${e.note ? `（${clip(e.note, 100)}）` : ""}`);
		else if (e.type === "intent") push(at, "graph", "intent", `方向[${e.status || "active"}] @${e.owner || "?"}：${clip(e.text, 240)}${e.result ? ` → ${clip(e.result, 120)}` : ""}`);
		else if (e.type === "evidence") push(at, "graph", "evidence", `产物引用：${e.path}${e.note ? `（${clip(e.note, 100)}）` : ""}`);
		else if (e.type === "platform_verdict") push(at, "graph", "platform_verdict", `平台回显[${e.platformStatus || "?"}]${e.accepted ? " 接受" : " 未接受"}${e.message ? `：${clip(e.message, 120)}` : ""}`);
		else if (e.type === "flag_candidate") push(at, "graph", "flag_candidate", `候选 flag（${e.verified ? "已验证" : "未验证"}）：${e.value || ""}`);
		else if (e.type === "fact") push(at, "graph", "fact", clip(e.text, 260));
	}
	const toolCounts = {};
	for (const row of traceRows) {
		if (!isPlainObject(row)) continue;
		const tool = String(row.tool || "unknown");
		toolCounts[tool] = (toolCounts[tool] || 0) + 1;
		const outcome = String(row.outcome || "");
		if (outcome === "error" || outcome === "blocked") {
			push(Date.parse(row.ts) || 0, "trace", `tool-${outcome}`, `${tool} ${outcome}：${clip(row.args || row.argsPreview || "", 120)} → ${clip(row.result || row.resultPreview || "", 160)}`, { traceId: row.id || row.callId || "" });
		}
	}
	timeline.sort((a, b) => num(a.at) - num(b.at));
	const primedTimeline = timeline.filter((t) => t.at > 0);

	const startedAt = num(ch.startedAt) || num(ch.createdAt) || primedTimeline[0]?.at || 0;
	const endedAt = num(ch.endedAt) || (ch.status === "solved" ? primedTimeline.at(-1)?.at || now : now);
	const routes = entries.filter((e) => e && e.type === "route").map((e) => ({ state: e.state || "open", text: String(e.text || ""), note: String(e.note || "") }));
	const deadRoutes = routes.filter((r) => r.state === "dead");
	const openRoutes = routes.filter((r) => r.state === "open" || r.state === "active");
	const solvedRoutes = routes.filter((r) => r.state === "solved");
	const verifiedFlags = (Array.isArray(ch.flags) ? ch.flags : []).filter((f) => f && f.verified === true).map((f) => f.value);
	const candidates = (Array.isArray(ch.flags) ? ch.flags : []).filter((f) => f && f.verified !== true).map((f) => f.value);
	const evidence = entries.filter((e) => e && e.type === "evidence").map((e) => ({ path: e.path, note: e.note || "" }));
	const attempts = Array.isArray(ch.attempts) ? ch.attempts : [];
	const failedPaths = [...new Set(attempts.flatMap((a) => (Array.isArray(a?.failedPaths) ? a.failedPaths : [])).map((p) => String(p || "").trim()).filter(Boolean))];
	const toolSeries = Object.entries(toolCounts).sort((a, b) => b[1] - a[1]).map(([tool, count]) => ({ tool, count }));
	const summary = {
		title: String(ch.title || "未命名题目"),
		category: String(ch.category || ""),
		status: String(ch.status || ""),
		startedAt,
		endedAt,
		durationMs: Math.max(0, endedAt - startedAt),
		durationText: fmtDuration(Math.max(0, endedAt - startedAt)),
		attemptCount: attempts.length,
		eventCount: primedTimeline.length,
		traceCount: traceRows.length,
		flagVerified: verifiedFlags.length,
		expectedFlags: Math.max(1, num(ch.expectedFlags, 1)),
		verifiedFlags,
		candidateFlags: candidates,
		deadRouteCount: deadRoutes.length,
		openRouteCount: openRoutes.length,
		solvedRouteCount: solvedRoutes.length,
		toolSeries
	};
	return {
		summary,
		timeline: primedTimeline.map((t) => ({ at: t.at, time: t.time, source: t.source, kind: t.kind, text: t.text, ...(t.attempt != null ? { attempt: t.attempt } : {}), ...(t.traceId ? { traceId: t.traceId } : {}) })),
		routes: { dead: deadRoutes, open: openRoutes, solved: solvedRoutes },
		failedPaths,
		facts: (Array.isArray(ch.facts) ? ch.facts : []).slice(-30).map((f) => ({ at: f.at, text: String(f.text || ""), source: String(f.source || "") })),
		evidence,
		flags: { verified: verifiedFlags, candidates }
	};
}

/** 渲染 markdown 复盘。 */
export function renderReplayMarkdown(replay) {
	const r = isPlainObject(replay) ? replay : {};
	const s = isPlainObject(r.summary) ? r.summary : {};
	const lines = [
		`# 复盘回放：${s.title || "未命名题目"}`,
		"",
		`- 模块：${s.category || "未分类"}｜状态：${s.status || "?"}`,
		`- 用时：${s.durationText || "?"}（${fmtDate(s.startedAt)} → ${fmtDate(s.endedAt)}）`,
		`- 尝试：${s.attemptCount} 次｜时间线：${s.eventCount} 条｜trace：${s.traceCount} 条`,
		`- flag：已验证 ${s.flagVerified}/${s.expectedFlags}${s.verifiedFlags?.length ? `（${s.verifiedFlags.join("、")}）` : ""}${s.candidateFlags?.length ? `；候选待验证：${s.candidateFlags.join("、")}` : ""}`,
		`- 路径：已跑通 ${s.solvedRouteCount} / 开放 ${s.openRouteCount} / 已判死 ${s.deadRouteCount}`
	];
	if (s.toolSeries?.length) lines.push(`- 工具调用：${s.toolSeries.slice(0, 8).map((t) => `${t.tool}×${t.count}`).join("、")}`);
	lines.push("", "## 时间线");
	if (!r.timeline?.length) lines.push("（暂无记录）");
	for (const t of r.timeline || []) lines.push(`- ${t.time} [${t.source}/${t.kind}] ${clip(t.text, 280)}`);
	if (r.failedPaths?.length) {
		lines.push("", "## 已失败路径");
		for (const p of r.failedPaths.slice(-15)) lines.push(`- ${clip(p, 220)}`);
	}
	if (r.routes?.dead?.length) {
		lines.push("", "## 已判死路线");
		for (const x of r.routes.dead.slice(-15)) lines.push(`- ${clip(x.text, 220)}${x.note ? `（${clip(x.note, 100)}）` : ""}`);
	}
	if (r.routes?.open?.length) {
		lines.push("", "## 未收口路线");
		for (const x of r.routes.open.slice(-10)) lines.push(`- [${x.state}] ${clip(x.text, 220)}`);
	}
	if (r.evidence?.length) {
		lines.push("", "## 关键产物");
		for (const e of r.evidence.slice(-12)) lines.push(`- ${e.path}${e.note ? `（${clip(e.note, 100)}）` : ""}`);
	}
	return `${lines.join("\n")}\n`;
}

/** 渲染 writeup 草稿：题目 + 解题过程（压缩时间线）+ flag/证据。 */
export function renderWriteupDraft(replay, challenge = {}) {
	const r = isPlainObject(replay) ? replay : {};
	const s = isPlainObject(r.summary) ? r.summary : {};
	const statement = cleanStatement(String(challenge?.statement ?? ""));
	const lines = [
		`# ${s.title || "未命名题目"} Writeup 草稿`,
		"",
		"## 题目",
		"",
		statement || "（题面为空）",
		"",
		"## 解题过程",
		""
	];
	const steps = (r.timeline || []).filter((t) => ["event", "attempt", "route", "intent", "flag", "platform_verdict", "fact", "evidence"].includes(t.source) || (t.source === "graph" && ["route", "flag_candidate", "platform_verdict", "evidence"].includes(t.kind)));
	if (!steps.length) lines.push("（暂无过程记录）");
	for (const t of steps.slice(-80)) lines.push(`- ${t.time} ${clip(t.text, 260)}`);
	lines.push("", "## Flag", "");
	if (s.verifiedFlags?.length) {
		for (const v of s.verifiedFlags) lines.push(`- \`${v}\`（已验证）`);
	} else lines.push("- （暂无已验证 flag）");
	if (s.candidateFlags?.length) lines.push(`- 待验证候选：${s.candidateFlags.map((v) => `\`${v}\``).join("、")}`);
	if (r.evidence?.length) {
		lines.push("", "## 关键产物", "");
		for (const e of r.evidence.slice(-12)) lines.push(`- \`${e.path}\`${e.note ? `：${clip(e.note, 120)}` : ""}`);
	}
	const pitfalls = [...(r.failedPaths || []), ...((r.routes?.dead || []).map((x) => x.text))].filter(Boolean);
	if (pitfalls.length) {
		lines.push("", "## 走过的弯路", "");
		for (const p of [...new Set(pitfalls)].slice(0, 12)) lines.push(`- ${clip(p, 200)}`);
	}
	return `${lines.join("\n")}\n`;
}

export default { buildReplay, renderReplayMarkdown, renderWriteupDraft };