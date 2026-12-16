// dsh-ctf-auto / lib/trace.js —— 过程留痕 trace（Host 平面）。
//
// 监听 ctx.on("session/event") 的 tool/call 与 tool/result，配对 callId 后按工作区落
// <rootDir>/traces.jsonl（单行 JSON）。只记录 preset 为 ctf-auto 的会话；参数截断到
// 8KB、结果截断到 32KB，防止大输出撑爆磁盘；读取时按 rows 字段过滤掉过期/超量记录。
//
// 对外三个纯查询（index.js 注册为 ctf_trace_search / ctf_trace_get / ctf_trace_recent）
// 都按「当前工作区」强制过滤（工作区隔离）。

import fs from "node:fs";
import path from "node:path";

export const ARGS_CAP = 8 * 1024;
export const RESULT_CAP = 32 * 1024;
export const DEFAULT_MAX_ROWS = 50000;
export const DEFAULT_RETENTION_DAYS = 14;

const BLOCKED_RE = /\b(403|forbidden|waf|blocked|rate.?limit|429|too many requests|captcha|denied)\b/i;
const ERROR_RE = /\b(error|exception|command not found|no such file|permission denied|traceback|timeout|timed out|failed)\b/i;

const truncate = (value, cap) => {
	const text = String(value ?? "");
	return text.length > cap ? `${text.slice(0, Math.max(0, cap - 12))}\n…（已截断）` : text;
};

export function argsTextOf(args) {
	if (args === undefined || args === null) return "";
	if (typeof args === "string") return truncate(args, ARGS_CAP);
	try {
		const pretty = JSON.stringify(args, null, 2);
		return truncate(typeof pretty === "string" ? pretty : String(args), ARGS_CAP);
	} catch {
		return truncate(String(args), ARGS_CAP);
	}
}

export function resultTextOf(content) {
	const out = [];
	const walk = (node, depth) => {
		if (node === undefined || node === null || depth > 6) return;
		if (typeof node === "string") { out.push(node); return; }
		if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return; }
		if (typeof node === "object") {
			if (node.type === "text" && typeof node.text === "string") { out.push(node.text); return; }
			if (typeof node.text === "string" && typeof node.type !== "string") { out.push(node.text); return; }
			if (node.content !== undefined) { walk(node.content, depth + 1); return; }
			if (typeof node.output === "string") { out.push(node.output); return; }
			if (typeof node.message === "string") { out.push(node.message); return; }
		}
	};
	walk(content, 0);
	return truncate(out.join("\n"), RESULT_CAP);
}

export function callIdOfResult(event) {
	const data = event?.data ?? {};
	const fromSource = data?.message?.source?.callId;
	if (typeof fromSource === "string" && fromSource) return fromSource;
	const content = data?.message?.content;
	if (Array.isArray(content)) {
		for (const block of content) {
			if (block && typeof block.toolCallId === "string" && block.toolCallId) return block.toolCallId;
			if (block && typeof block.callId === "string" && block.callId) return block.callId;
		}
	}
	if (typeof data?.callId === "string" && data.callId) return data.callId;
	if (typeof data?.toolCallId === "string" && data.toolCallId) return data.toolCallId;
	return "";
}

export function isErrorResult(event) {
	const data = event?.data ?? {};
	if (data.error !== undefined && data.error !== null && data.error !== false) return true;
	if (data.isError === true) return true;
	const content = data?.message?.content;
	if (Array.isArray(content)) {
		for (const block of content) if (block && block.isError === true) return true;
	}
	return false;
}

/** 结果分类：error | blocked | empty | ok */
export function classifyOutcome(event, text = "") {
	if (isErrorResult(event)) return "error";
	const value = String(text ?? "");
	if (BLOCKED_RE.test(value)) return "blocked";
	if (!value.trim()) return "empty";
	return "ok";
}

/** trace 存储（JSONL）。读时过滤 rows <= maxRows 且 ts >= cutoff（保留策略按天）。 */
export function createTraceStore(file, { maxRows = DEFAULT_MAX_ROWS, retentionDays = DEFAULT_RETENTION_DAYS } = {}) {
	const limitRows = Number(maxRows) > 0 ? Number(maxRows) : DEFAULT_MAX_ROWS;
	const days = Number(retentionDays) > 0 ? Number(retentionDays) : DEFAULT_RETENTION_DAYS;
	let cache = null;
	let cacheMtimeMs = -1;

	function load() {
		try {
			const stat = fs.statSync(file);
			if (cache && stat.mtimeMs === cacheMtimeMs) return cache;
			const raw = fs.readFileSync(file, "utf8");
			const cutoff = Date.now() - days * 86400000;
			const rows = [];
			for (const line of raw.split(/\r?\n/)) {
				if (!line.trim()) continue;
				try {
					const row = JSON.parse(line);
					if (!row || typeof row !== "object" || !row.callId) continue;
					if (Number(row.rows) > limitRows) continue;
					if (row.tsMs && row.tsMs < cutoff) continue;
					rows.push(row);
				} catch { /* 跳过坏行 */ }
			}
			cache = rows;
			cacheMtimeMs = stat.mtimeMs;
			return rows;
		} catch {
			cache = [];
			cacheMtimeMs = -1;
			return [];
		}
	}

	return {
		file,
		append(row) {
			try {
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: "utf8", mode: 0o600 });
				cache = null; // 下次读取重新加载（简单一致）
			} catch { /* ignore */ }
		},
		search({ workspace = "", query = "", tool = "", limit = 20, offset = 0 } = {}) {
			const ws = String(workspace ?? "");
			const q = String(query ?? "").trim().toLowerCase();
			const toolFilter = String(tool ?? "").trim().toLowerCase();
			const rows = load().filter((row) => {
				if (ws && row.workspace !== ws) return false;
				if (toolFilter && String(row.tool || "").toLowerCase() !== toolFilter) return false;
				if (q) {
					const hay = `${row.tool ?? ""}\n${row.args ?? ""}\n${row.result ?? ""}`.toLowerCase();
					if (!hay.includes(q)) return false;
				}
				return true;
			}).map((row) => ({
				id: row.id ?? row.callId,
				ts: row.ts,
				workspace: row.workspace,
				session: row.session,
				tool: row.tool,
				outcome: row.outcome,
				argsPreview: String(row.args ?? "").slice(0, 300),
				resultPreview: String(row.result ?? "").slice(0, 300)
			}));
			rows.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
			const off = Math.max(0, Number(offset) || 0);
			const lim = Math.min(100, Math.max(1, Number(limit) || 20));
			return { total: rows.length, rows: rows.slice(off, off + lim) };
		},
		get({ workspace = "", id = "" } = {}) {
			const ws = String(workspace ?? "");
			const target = String(id ?? "").trim();
			if (!target) return null;
			const row = load().find((r) => (r.id === target || r.callId === target) && (!ws || r.workspace === ws));
			if (!row) return null;
			return { ...row, args: String(row.args ?? ""), result: String(row.result ?? "") };
		},
		recent({ workspace = "", tool = "", limit = 20 } = {}) {
			const ws = String(workspace ?? "");
			const toolFilter = String(tool ?? "").trim().toLowerCase();
			const rows = load().filter((row) => (!ws || row.workspace === ws) && (!toolFilter || String(row.tool || "").toLowerCase() === toolFilter));
			rows.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
			const lim = Math.min(100, Math.max(1, Number(limit) || 20));
			return rows.slice(0, lim).map((row) => ({
				id: row.id ?? row.callId,
				ts: row.ts,
				tool: row.tool,
				outcome: row.outcome,
				session: row.session,
				argsPreview: String(row.args ?? "").slice(0, 200),
				resultPreview: String(row.result ?? "").slice(0, 200)
			}));
		},
		reload() { cache = null; cacheMtimeMs = -1; return true; },
		/** 按工作区与时间窗口取完整行（复盘/回放用）；limit 上限 2000。 */
		window({ workspace = "", sinceMs = 0, untilMs = 0, limit = 400 } = {}) {
			const ws = String(workspace ?? "");
			const since = Number(sinceMs) || 0;
			const until = Number(untilMs) || 0;
			const rows = load().filter((row) => {
				if (ws && row.workspace !== ws) return false;
				const t = Date.parse(row.ts);
				if (Number.isFinite(t)) {
					if (since > 0 && t < since) return false;
					if (until > 0 && t > until) return false;
				}
				return true;
			});
			rows.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0));
			const lim = Math.min(2000, Math.max(1, Number(limit) || 400));
			const sliced = rows.length > lim ? rows.slice(rows.length - lim) : rows;
			return { total: rows.length, rows: sliced.map((row) => ({ ...row, args: String(row.args ?? ""), result: String(row.result ?? "") })) };
		}
	};
}

let seq = 0;
const newId = () => `tr_${Date.now().toString(36)}_${(++seq).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/**
 * 事件捕获器：配对 tool/call ↔ tool/result，仅 tracked 会话入库。
 * @param {{store:object, resolveSession:(sessionId:string)=>({tracked:boolean, workspace?:string, cwd?:string}), cap?:number}} deps
 */
export function createCapture({ store, resolveSession, cap = 4096, now = () => Date.now() } = {}) {
	const inflight = new Map();
	const subjectId = (subject) => String(subject?.id ?? subject?.header?.id ?? subject?.session?.id ?? "");
	const wsOf = (subject, info) => String(info?.workspace ?? (subject?.header?.cwd ?? subject?.session?.header?.cwd ?? "") ?? "");

	function onEvent(subject, event) {
		try {
			if (!event || typeof event !== "object") return;
			const type = event.type;
			if (type === "tool/call") {
				const session = subjectId(subject);
				if (!session) return;
				let info = null;
				try { info = typeof resolveSession === "function" ? resolveSession(session) : null; } catch { info = null; }
				if (!info || !info.tracked) return;
				const callId = String(event.data?.callId ?? event.data?.id ?? "");
				if (!callId) return;
				if (inflight.size >= cap) {
					const oldest = inflight.keys().next().value;
					if (oldest !== undefined) inflight.delete(oldest);
				}
				inflight.set(callId, {
					id: newId(),
					callId,
					ts: new Date(now()).toISOString(),
					tsMs: now(),
					workspace: wsOf(subject, info),
					session,
					tool: String(event.data?.name ?? ""),
					args: argsTextOf(event.data?.arguments)
				});
				return;
			}
			if (type === "tool/result") {
				const callId = callIdOfResult(event);
				if (!callId) return;
				const pending = inflight.get(callId);
				if (!pending) return;
				inflight.delete(callId);
				const result = resultTextOf(event.data?.message?.content ?? event.data?.content ?? event.data?.output ?? "");
				const outcome = classifyOutcome(event, result);
				try { store?.append?.({ ...pending, result, outcome }); } catch { /* ignore */ }
				return;
			}
		} catch { /* 事件处理不得影响主链 */ }
	}

	return { onEvent, inflight };
}