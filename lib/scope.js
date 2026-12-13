// lib/scope.js —— 工作区作用域的唯一权威（纯函数，零副作用）
//
// 设计契约：
//   1. 工作区 = 会话 cwd 的规范化绝对路径；题目归属优先取 challenge.workspace，
//      否则从 `<ws>/.ctf-auto/<slug>` 目录回溯。
//   2. 任何「写」判定都要求双方工作区均非空且严格相等；空值一律拒绝，绝不静默放行。
//   3. 全局只读视图只允许输出统计与脱敏摘要，不输出题目详情/flag 值/证据正文。
//   4. 不持有进程级「最近一次工作区」状态；会话级缓存由调用方按 sessionId 维护。

import path from "node:path";
import crypto from "node:crypto";

const SEP = path.sep;
const MARKER = SEP + ".ctf-auto" + SEP;

/** 规范化为绝对路径；空值/非法值统一返回 ""。 */
export function normalizeWorkspace(value) {
	if (value == null || value === "") return "";
	try {
		const raw = String(value).trim();
		if (!raw) return "";
		let resolved = path.resolve(raw);
		while (resolved.length > 1 && (resolved.endsWith(SEP) || resolved.endsWith("/"))) {
			resolved = resolved.slice(0, -1);
		}
		return resolved;
	} catch { return ""; }
}

/** 从题目目录回溯到工作区根；不在 .ctf-auto 之下时返回 ""。 */
export function workspaceFromDir(dir) {
	const d = normalizeWorkspace(dir);
	if (!d) return "";
	const idx = d.indexOf(MARKER);
	return idx > 0 ? d.slice(0, idx) : "";
}

/** 题目的工作区归属；显式字段优先，其次按目录回溯。 */
export function challengeWorkspace(challenge) {
	if (!challenge) return "";
	const explicit = normalizeWorkspace(challenge.workspace);
	return explicit || workspaceFromDir(challenge.dir);
}

/** 比较用键（Windows 大小写不敏感），空值返回 ""。 */
export function compareKey(workspace) {
	const normalized = normalizeWorkspace(workspace);
	if (!normalized) return "";
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** 严格相等：两侧都必须非空。 */
export function sameWorkspace(a, b) {
	const x = compareKey(a);
	const y = compareKey(b);
	return !!x && !!y && x === y;
}

/** 稳定的分区键；保持 8 位十六进制以兼容既有 report/writeup 文件命名。 */
export function workspaceKey(workspace) {
	const key = compareKey(workspace);
	if (!key) return "global";
	return "ws" + crypto.createHash("sha256").update(key).digest("hex").slice(0, 8);
}

/** 严格过滤：无工作区上下文时返回空数组（不返回全量，避免隐式越权）。 */
export function filterByWorkspace(list, workspace) {
	if (!compareKey(workspace)) return [];
	const rows = Array.isArray(list) ? list : [];
	return rows.filter((ch) => ch && sameWorkspace(challengeWorkspace(ch), workspace));
}

/** 写权限判定：任一工作区缺失或不一致都拒绝。 */
export function canWrite(expectedWorkspace, targetWorkspace) {
	if (!compareKey(expectedWorkspace)) {
		return { ok: false, reason: "请求缺少工作区上下文；请在题目所属会话中操作" };
	}
	if (!compareKey(targetWorkspace)) {
		return { ok: false, reason: "题目缺少工作区归属（旧数据需先归位），拒绝跨工作区写入" };
	}
	if (!sameWorkspace(expectedWorkspace, targetWorkspace)) {
		return { ok: false, reason: "该题目不属于当前工作区；全部工作区视图只允许只读查看" };
	}
	return { ok: true };
}

/**
 * 只读全局索引：只输出每个工作区的聚合统计，绝不携带题目详情。
 * 用于「全部工作区」视图，保证不同工作区之间不会互相污染可写数据。
 */
export function readonlyWorkspaceIndex(list) {
	const rows = Array.isArray(list) ? list : [];
	const map = new Map();
	for (const ch of rows) {
		if (!ch) continue;
		const ws = challengeWorkspace(ch);
		const key = ws || "unassigned";
		const row = map.get(key) ?? {
			workspace: ws,
			key: workspaceKey(ws),
			total: 0, solved: 0, running: 0, queued: 0, stuck: 0, failed: 0, stopped: 0,
			lastAt: 0
		};
		row.total += 1;
		if (Object.prototype.hasOwnProperty.call(row, ch.status)) row[ch.status] += 1;
		const at = Number(ch.endedAt ?? ch.startedAt ?? ch.createdAt ?? 0) || 0;
		row.lastAt = Math.max(row.lastAt, at);
		map.set(key, row);
	}
	return [...map.values()].sort((a, b) => b.lastAt - a.lastAt);
}

/** 脱敏摘要：用于全局只读视图，丢弃 flag 值与证据正文。 */
export function redactChallenge(challenge) {
	if (!challenge) return null;
	return {
		id: String(challenge.id ?? ""),
		title: String(challenge.title ?? ""),
		category: String(challenge.category ?? ""),
		status: String(challenge.status ?? ""),
		workspace: challengeWorkspace(challenge),
		createdAt: Number(challenge.createdAt ?? 0) || 0,
		startedAt: Number(challenge.startedAt ?? 0) || 0,
		endedAt: Number(challenge.endedAt ?? 0) || 0,
		attempts: Array.isArray(challenge.attempts) ? challenge.attempts.length : 0,
		verified: Array.isArray(challenge.flags) && challenge.flags.some((f) => f && f.verified),
		statement: undefined,
		notes: undefined,
		facts: undefined,
		events: undefined,
		flags: undefined,
		files: undefined
	};
}

/** 会话级工作区缓存：替代进程级 lastWorkspace，杜绝跨会话串扰。 */
export function createWorkspaceCache() {
	const bySession = new Map();
	return {
		remember(sessionId, workspace) {
			const sid = String(sessionId ?? "").trim();
			const ws = normalizeWorkspace(workspace);
			if (sid && ws) bySession.set(sid, ws);
			return ws;
		},
		forSession(sessionId) {
			const sid = String(sessionId ?? "").trim();
			return sid ? (bySession.get(sid) ?? "") : "";
		},
		forget(sessionId) { bySession.delete(String(sessionId ?? "").trim()); },
		size() { return bySession.size; }
	};
}

/** 会写题目状态或题目目录的面板端点：统一走工作区门禁。 */
export const PANEL_WRITE_ENDPOINTS = new Set([
	"challenge.add", "challenge.start", "challenge.stop", "challenge.startAll", "challenge.stopAll",
	"challenge.retry", "challenge.remove", "challenge.refresh", "challenge.classify",
	"challenge.removeFlag", "challenge.priority", "flag.record", "flag.review", "workbench.write",
	"platform.import", "platform.submit", "platform.env", "triage.run", "writeup.pack",
	"pipeline.run", "target.probe", "wsl.run",
	// 按会话批量移除题目：会话 id 来自请求方，必须逐题校验归属
	"session.remove",
	// 每工作区比赛窗口（<ws>/.ctf-auto/contest.json）
	"contest.set"
]);

/** 带题目 id 的写端点：额外校验题目归属。 */
export const PANEL_ID_SCOPED_WRITES = new Set([
	"challenge.start", "challenge.stop", "challenge.retry", "challenge.remove",
	"challenge.refresh", "challenge.removeFlag", "challenge.priority", "flag.record", "flag.review",
	"workbench.write", "platform.submit", "platform.env", "triage.run",
	"writeup.pack", "target.probe"
]);
