// dsh-ctf-auto / lib/solvegraph.js —— 共享解题图谱（CTF  swarm 黑板）。
//
// 借鉴 muteki 的 Shared Solve Graph / blackboard 协议，按 CTF 解题语义收窄为六类节点：
//   fact            已知事实（结论/指纹/约束）
//   intent          进行中的解题方向（带 owner + 租约，避免并行 worker 重复同一路径）
//   route           候选攻击路径（open / active / dead / solved）
//   evidence        产物引用（题目录内相对路径，可附摘要）
//   flag_candidate  候选 flag 与验证状态
//   platform_verdict 平台提交回显（correct / incorrect / already_solved 等）
//
// 存储：每个题目一个 JSON 文件 <dir>/<challengeId>.json，无宿主依赖，便于单测。
// 读取时自动把租约过期的 intent 标记为 expired（不改 owner/result）。

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const GRAPH_TYPES = ["fact", "intent", "route", "evidence", "flag_candidate", "platform_verdict"];
export const GRAPH_ROUTE_STATES = ["open", "active", "dead", "solved"];
export const DEFAULT_INTENT_TTL_SEC = 300;
export const MIN_INTENT_TTL_SEC = 30;
export const MAX_INTENT_TTL_SEC = 3600;
const MAX_TEXT_CHARS = 2000;

let seqCounter = 0;
const rid = () => `g-${Date.now().toString(36)}-${(++seqCounter).toString(36)}${crypto.randomBytes(2).toString("hex")}`;
const textOf = (v) => String(v ?? "").trim();
const clip = (v, n) => (String(v ?? "").length > n ? String(v).slice(0, n) : String(v ?? ""));
const normKey = (v) => textOf(v).toLowerCase().replace(/\s+/g, " ");

function safeFile(dir, challengeId) {
	const id = String(challengeId ?? "").replace(/[^a-zA-Z0-9._-]/g, "_");
	return path.join(dir, `${id}.json`);
}

function normalizeEvidencePath(p) {
	const raw = textOf(p).replace(/\\/g, "/");
	if (!raw) return { ok: false, error: "evidence 需要题目录内相对路径（path）" };
	if (raw.startsWith("/") || /^[a-zA-Z]:\//.test(raw) || raw.includes("..")) return { ok: false, error: "evidence 路径必须是题目录内相对路径（不得绝对路径或包含 ..）" };
	return { ok: true, path: raw.replace(/^\.\//, "") };
}

/** 文件读写存储。 */
export function createSolveGraphStore(dir) {
	function read(challengeId) {
		try {
			const parsed = JSON.parse(fs.readFileSync(safeFile(dir, challengeId), "utf8"));
			if (parsed && Array.isArray(parsed.entries)) return { version: 1, challengeId: String(challengeId), seq: Number(parsed.seq) || 0, entries: parsed.entries };
		} catch { /* 首次或损坏 */ }
		return { version: 1, challengeId: String(challengeId), seq: 0, entries: [] };
	}
	function write(challengeId, state) {
		try {
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			const file = safeFile(dir, challengeId);
			const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
			fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
			fs.renameSync(tmp, file);
		} catch { /* 持久化失败不阻塞 */ }
	}
	function expire(state, now) {
		let changed = false;
		for (const e of state.entries) {
			if (e && e.type === "intent" && e.status === "active" && Number(e.leaseUntil) > 0 && now > Number(e.leaseUntil)) {
				e.status = "expired";
				e.expiredAt = now;
				changed = true;
			}
		}
		return changed;
	}

	const store = {
		read,
		/**
		 * 追加一条图谱节点。
		 * @param {string} challengeId
		 * @param {object} input {type,text,author,owner,ttlSec,state,path,note,value,verified,platformStatus,message,evidence?}
		 * @param {{author?:string,now?:number}} opts
		 */
		post(challengeId, input = {}, opts = {}) {
			const cid = String(challengeId ?? "");
			if (!cid) return { ok: false, error: "缺少 challengeId" };
			const now = Number(opts.now) || Date.now();
			const type = textOf(input.type);
			if (!GRAPH_TYPES.includes(type)) return { ok: false, error: `未知节点类型：${type || "(空)"}（允许 ${GRAPH_TYPES.join("/")}）` };
			const author = clip(textOf(input.author) || textOf(opts.author) || "host", 80);
			const state = read(cid);
			if (expire(state, now)) write(cid, state);
			const entry = { id: rid(), seq: state.seq + 1, at: now, type, author };

			if (type === "fact") {
				entry.text = clip(textOf(input.text), MAX_TEXT_CHARS);
				if (!entry.text) return { ok: false, error: "fact 需要 text" };
				if (input.source) entry.source = clip(textOf(input.source), 200);
			} else if (type === "intent") {
				const text = clip(textOf(input.text), MAX_TEXT_CHARS);
				if (!text) return { ok: false, error: "intent 需要 text（要尝试的解题方向）" };
				const owner = clip(textOf(input.owner) || textOf(opts.author) || "unknown", 80);
				const ttlSec = Math.min(MAX_INTENT_TTL_SEC, Math.max(MIN_INTENT_TTL_SEC, Math.floor(Number(input.ttlSec) || DEFAULT_INTENT_TTL_SEC)));
				const key = normKey(text);
				const existing = state.entries.find((e) => e && e.type === "intent" && e.status === "active" && normKey(e.text) === key);
				if (existing) {
					if (existing.owner === owner) {
						existing.leaseUntil = now + ttlSec * 1000;
						existing.updatedAt = now;
						write(cid, state);
						return { ok: true, entry: existing, renewed: true, conflict: false };
					}
					return { ok: true, entry: existing, conflict: true, existing };
				}
				entry.text = text;
				entry.owner = owner;
				entry.status = "active";
				entry.ttlSec = ttlSec;
				entry.leaseUntil = now + ttlSec * 1000;
			} else if (type === "route") {
				const text = clip(textOf(input.text), MAX_TEXT_CHARS);
				if (!text) return { ok: false, error: "route 需要 text（候选攻击路径）" };
				const routeState = GRAPH_ROUTE_STATES.includes(input.state) ? input.state : "open";
				entry.text = text;
				entry.state = routeState;
				if (input.note) entry.note = clip(textOf(input.note), 500);
			} else if (type === "evidence") {
				const checked = normalizeEvidencePath(input.path);
				if (!checked.ok) return checked;
				entry.path = checked.path;
				entry.note = clip(textOf(input.note), 500);
				if (input.sha256) entry.sha256 = clip(textOf(input.sha256), 128);
			} else if (type === "flag_candidate") {
				const value = clip(textOf(input.value ?? input.flag), 300);
				if (!value) return { ok: false, error: "flag_candidate 需要 value" };
				entry.value = value;
				entry.verified = input.verified === true;
				if (input.method) entry.method = clip(textOf(input.method), 40);
				if (input.evidence) entry.evidence = clip(textOf(input.evidence), 500);
			} else if (type === "platform_verdict") {
				const status = clip(textOf(input.platformStatus ?? input.status), 60) || "unknown";
				entry.platformStatus = status;
				entry.message = clip(textOf(input.message), 300);
				if (input.flag) entry.flag = clip(textOf(input.flag), 300);
				entry.accepted = input.accepted === true;
			}

			state.entries.push(entry);
			state.seq += 1;
			write(cid, state);
			return type === "intent" ? { ok: true, entry, conflict: false, renewed: false } : { ok: true, entry };
		},
		/** 结束/释放一个 intent（仅 owner 或 host 可释放）。 */
		release(challengeId, entryId, { author = "", result = "", now = Date.now() } = {}) {
			const cid = String(challengeId ?? "");
			const state = read(cid);
			const entry = state.entries.find((e) => e && e.id === String(entryId ?? ""));
			if (!entry) return { ok: false, error: `图谱节点不存在：${entryId}` };
			if (entry.type !== "intent") return { ok: false, error: "只有 intent 节点可以释放" };
			const who = textOf(author) || "host";
			if (entry.owner && entry.owner !== who && who !== "host" && who !== "main") return { ok: false, error: `只有 owner（${entry.owner}）或宿主可以释放该 intent` };
			entry.status = "done";
			entry.result = clip(textOf(result), 1000);
			entry.releasedAt = now;
			entry.updatedAt = now;
			write(cid, state);
			return { ok: true, entry };
		},
		query(challengeId, { type = "", status = "", q = "", limit = 30 } = {}, now = Date.now()) {
			const state = read(challengeId);
			if (expire(state, now)) write(challengeId, state);
			const tf = textOf(type);
			const sf = textOf(status);
			const qn = normKey(q);
			let rows = state.entries.filter((e) => {
				if (!e) return false;
				if (tf && e.type !== tf) return false;
				if (sf) {
					const st = e.type === "intent" ? e.status : e.type === "route" ? e.state : e.type === "flag_candidate" ? (e.verified ? "verified" : "candidate") : e.accepted === true ? "accepted" : e.accepted === false ? "rejected" : "";
					if (st !== sf) return false;
				}
				if (qn) {
					const hay = normKey(`${e.text ?? ""} ${e.value ?? ""} ${e.path ?? ""} ${e.note ?? ""} ${e.owner ?? ""} ${e.message ?? ""}`);
					if (!hay.includes(qn)) return false;
				}
				return true;
			});
			rows = rows.sort((a, b) => Number(b.seq) - Number(a.seq));
			const lim = Math.min(100, Math.max(1, Math.floor(Number(limit) || 30)));
			return { ok: true, total: rows.length, rows: rows.slice(0, lim) };
		},
		/** 注入 worker/题会话 prompt 的紧凑摘要。 */
		digest(challengeId, maxChars = 1200, now = Date.now()) {
			const state = read(challengeId);
			if (expire(state, now)) write(challengeId, state);
			const entries = state.entries;
			if (!entries.length) return "";
			const by = (type) => entries.filter((e) => e && e.type === type);
			const facts = by("fact");
			const intents = by("intent");
			const routes = by("route");
			const evidence = by("evidence");
			const flags = by("flag_candidate");
			const active = intents.filter((e) => e.status === "active");
			const done = intents.filter((e) => e.status === "done");
			const expired = intents.filter((e) => e.status === "expired");
			const openRoutes = routes.filter((e) => e.state === "open" || e.state === "active");
			const solvedRoutes = routes.filter((e) => e.state === "solved");
			const deadRoutes = routes.filter((e) => e.state === "dead");
			const verifiedFlags = flags.filter((e) => e.verified);
			const lines = [];
			lines.push(`## 共享解题图谱（宿主维护 · 题目 ${challengeId}）`);
			lines.push(`计数：事实 ${facts.length}｜方向 active ${active.length}/done ${done.length}/expired ${expired.length}｜路径 open ${openRoutes.length}/dead ${deadRoutes.length}/solved ${solvedRoutes.length}｜证据 ${evidence.length}｜flag候选 ${flags.length}（已验证 ${verifiedFlags.length}）`);
			if (active.length) {
				lines.push("活跃方向（勿重复他人正在尝试的方向，先 claim 或换路）：");
				for (const e of active.slice(-8)) {
					const left = Math.max(0, Math.ceil((Number(e.leaseUntil) - now) / 1000));
					lines.push(`- [${e.owner}] ${clip(e.text, 160)}（租约剩 ${left}s，id ${e.id}）`);
				}
			}
			if (openRoutes.length) {
				lines.push("开放路径：");
				for (const e of openRoutes.slice(-8)) lines.push(`- (${e.state}) ${clip(e.text, 160)}`);
			}
			if (solvedRoutes.length) {
				lines.push("已跑通路径：");
				for (const e of solvedRoutes.slice(-4)) lines.push(`- ${clip(e.text, 160)}`);
			}
			if (deadRoutes.length) {
				lines.push("已判死路径（勿重试）：");
				for (const e of deadRoutes.slice(-6)) lines.push(`- ${clip(e.text, 140)}`);
			}
			const recentFacts = facts.slice(-8);
			if (recentFacts.length) {
				lines.push("最近事实：");
				for (const e of recentFacts) lines.push(`- ${clip(e.text, 180)}`);
			}
			if (evidence.length) {
				lines.push("产物引用：");
				for (const e of evidence.slice(-6)) lines.push(`- ${e.path}${e.note ? `（${clip(e.note, 80)}）` : ""}`);
			}
			const text = lines.join("\n");
			return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 12))}\n…（已截断）` : text;
		},
		clear(challengeId) {
			try { fs.rmSync(safeFile(dir, challengeId), { force: true }); } catch { /* ignore */ }
		}
	};
	return store;
}