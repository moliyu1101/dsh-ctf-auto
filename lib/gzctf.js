// dsh-ctf-auto / lib/gzctf.js —— GZ::CTF 平台客户端（纯 Node，可注入 fetchImpl 便于离线测试）。
//
// 契约与 ctfd.js / platform-generic.js 对齐：
//   normalizeBaseUrl(url) -> string
//   createGzctfClient({ baseUrl, token, profile, fetchImpl, timeoutMs, pollIntervalMs, maxPolls })
//     .me() / .listChallenges() / .getChallenge(id, seed) / .submit(id, flag) / .download(url, {maxBytes})
// 地址：接受 `https://host/game/<gameId>`（推荐）或 `https://host` + profile.gameId；API 基址取 origin。
// 鉴权：Authorization: Bearer <token>（GZCTF 登录 JWT）；如 profile.cookie=true 改发 Cookie: .AspNetCore.Cookies=<token>。
// 接口：
//   GET  /api/Game/{gameId}/Details                      → { challenges: { 分类: [ChallengeInfo] } }
//   GET  /api/Game/{gameId}/Challenges/{challengeId}     → ChallengeDetailModel
//   POST /api/Game/{gameId}/Challenges/{challengeId}     body {flag} → submitId（数字）
//   GET  /api/Game/{gameId}/Challenges/{challengeId}/Status/{submitId} → AnswerResult
// AnswerResult 映射：1=Accepted / 3=AlreadySubmitted / 2=WrongAnswer / 5=CheatDetected / 0=FlagSubmitted（待判）/ 4=NotFound。

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const ANSWER_RESULT = { 0: "pending", 1: "correct", 2: "incorrect", 3: "already_solved", 4: "error", 5: "incorrect" };

function isPlainObject(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
function clipText(s, n = 400) { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n)}…` : t; }

export function normalizeBaseUrl(url) {
	if (typeof url !== "string") return "";
	let value = url.trim();
	if (!value) return "";
	if (value.startsWith("//")) value = `https:${value}`;
	if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) value = `https://${value}`;
	let parsed;
	try { parsed = new URL(value); } catch { return ""; }
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
	if (!parsed.hostname) return "";
	return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
}

/** 从 baseUrl（`/game/123`）或 profile 里解析比赛 ID 与 API 基址。 */
export function resolveGzctfTarget(baseUrl, profile = {}) {
	const normalized = normalizeBaseUrl(baseUrl);
	let origin = normalized;
	let gameId = String((profile && (profile.gameId ?? profile.game_id ?? profile.game)) ?? "").trim();
	if (normalized) {
		try {
			const u = new URL(normalized);
			origin = `${u.protocol}//${u.host}`;
			const m = /\/game\/(\d+)/i.exec(u.pathname);
			if (m && !gameId) gameId = m[1];
		} catch { /* ignore */ }
	}
	return { origin, gameId: /^\d+$/.test(gameId) ? gameId : gameId };
}

export function mapAnswerResult(value) {
	if (typeof value === "boolean") return value ? "correct" : "incorrect";
	const s = String(value ?? "").trim();
	if (/^[0-9]+$/.test(s)) return ANSWER_RESULT[Number(s)] || "error";
	if (/^(Accepted|Correct)$/i.test(s)) return "correct";
	if (/^AlreadySubmitted$/i.test(s)) return "already_solved";
	if (/^(WrongAnswer|CheatDetected|Incorrect|Failed)$/i.test(s)) return "incorrect";
	if (/^FlagSubmitted$/i.test(s)) return "pending";
	if (/^NotFound$/i.test(s)) return "error";
	return "error";
}

function absoluteUrl(url, origin) {
	const raw = String(url ?? "").trim();
	if (!raw) return "";
	if (/^https?:\/\//i.test(raw)) return raw;
	if (raw.startsWith("//")) { try { return `${new URL(origin).protocol}${raw}`; } catch { return `https:${raw}`; } }
	if (raw.startsWith("/")) return `${origin}${raw}`;
	return `${origin}/${raw}`;
}

function normalizeAttachments(raw, origin) {
	const list = Array.isArray(raw) ? raw : [];
	return list.map((f) => {
		if (typeof f === "string") return { name: f.split("/").pop() || "file.bin", url: absoluteUrl(f, origin) };
		if (!isPlainObject(f)) return null;
		const url = absoluteUrl(f.url ?? f.path ?? "", origin);
		if (!url) return null;
		return { name: String(f.name || url.split("/").pop() || "file.bin"), url };
	}).filter(Boolean);
}

function normalizeChallenge(raw, category, origin) {
	const item = isPlainObject(raw) ? raw : {};
	const id = item.id ?? item.challengeId ?? item.challenge_id;
	const solvedByMe = typeof item.solved === "boolean" ? item.solved : item.solvedByMe === true || item.isSolved === true;
	const score = item.score ?? item.value ?? item.points;
	return {
		id: String(id ?? ""),
		name: String(item.title ?? item.name ?? ""),
		category: String(item.category ?? category ?? ""),
		value: score == null || !Number.isFinite(Number(score)) ? null : Number(score),
		solves: typeof item.solvedCount === "number" ? item.solvedCount : typeof item.solveCount === "number" ? item.solveCount : null,
		solvedByMe,
		description: String(item.description ?? ""),
		connectionInfo: String(item.context ?? item.connectionInfo ?? ""),
		files: normalizeAttachments(item.attachments ?? item.files, origin),
		raw: item
	};
}

/** 把 /Details 的 challenges（可能是 分类→数组 的字典，也可能直接是数组）拍平成题目数组。 */
export function flattenChallenges(payload, origin) {
	const root = isPlainObject(payload) ? payload : {};
	const container = root.challenges ?? root.data?.challenges ?? root;
	const out = [];
	if (Array.isArray(container)) {
		for (const item of container) { const n = normalizeChallenge(item, "", origin); if (n.id) out.push(n); }
		return out;
	}
	if (isPlainObject(container)) {
		for (const [category, list] of Object.entries(container)) {
			if (!Array.isArray(list)) continue;
			for (const item of list) { const n = normalizeChallenge(item, category, origin); if (n.id) out.push(n); }
		}
	}
	return out;
}

export function createGzctfClient(options = {}) {
	const opts = isPlainObject(options) ? options : {};
	const normalized = normalizeBaseUrl(opts.baseUrl);
	const profile = isPlainObject(opts.profile) ? opts.profile : {};
	const { origin, gameId } = resolveGzctfTarget(normalized, profile);
	const baseUrl = normalized;
	const token = typeof opts.token === "string" ? opts.token.trim() : "";
	const fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
	const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS);
	const pollIntervalMs = Math.max(0, Number(opts.pollIntervalMs) || 300);
	const maxPolls = Math.max(1, Math.min(20, Number(opts.maxPolls) || 8));
	const maxBytesDefault = Number.isFinite(Number(opts.maxBytes)) ? Number(opts.maxBytes) : DEFAULT_MAX_DOWNLOAD_BYTES;
	const cookieAuth = profile.cookie === true || profile.authMode === "cookie";

	function authHeaders() {
		if (!token) return {};
		if (cookieAuth) return { Cookie: `.AspNetCore.Cookies=${token}` };
		const custom = String(profile.authHeader || "").trim();
		return custom ? { [custom]: `${profile.authPrefix ?? "Bearer "}${token}` } : { Authorization: `Bearer ${token}` };
	}

	async function request(pathname, init = {}) {
		if (!fetchImpl) return { ok: false, error: "当前环境没有可用的 fetch" };
		if (!origin) return { ok: false, error: "平台地址为空" };
		if (!gameId) return { ok: false, error: "GZCTF 需要比赛地址（形如 https://host/game/<id>）或 profile.gameId" };
		const url = `${origin}${pathname.startsWith("/") ? pathname : "/" + pathname}`;
		const controller = new AbortController();
		const timer = setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, timeoutMs);
		if (typeof timer.unref === "function") timer.unref();
		try {
			const headers = { Accept: "application/json", ...authHeaders(), ...(isPlainObject(init.headers) ? init.headers : {}) };
			let body;
			if (init.body !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(init.body); }
			const response = await fetchImpl(url, { method: init.method || "GET", headers, body, redirect: "follow", signal: controller.signal });
			const status = Number(response && response.status) || 0;
			let text = "";
			try { text = typeof response.text === "function" ? await response.text() : String(response?.text ?? ""); } catch { text = ""; }
			let payload = null;
			try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
			if (status >= 400) {
				const msg = (payload && (payload.title || payload.message || payload.detail || payload.error)) || clipText(text, 300) || `HTTP ${status}`;
				return { ok: false, status, error: String(msg).slice(0, 400), payload };
			}
			return { ok: true, status, payload };
		} catch (error) {
			return { ok: false, status: 0, error: String((error && error.message) || error) };
		} finally {
			clearTimeout(timer);
		}
	}

	async function listChallenges() {
		let res = await request(`/api/Game/${encodeURIComponent(gameId)}/Details`);
		if (!res.ok && res.status === 404) res = await request(`/api/Game/${encodeURIComponent(gameId)}/Challenges`);
		if (!res.ok) return res;
		// /Details 可能是直接对象，也可能包在 {data:...} 里
		const payload = isPlainObject(res.payload) && res.payload.challenges === undefined && isPlainObject(res.payload.data) ? res.payload.data : res.payload;
		const items = flattenChallenges(payload, origin);
		return { ok: true, status: res.status, data: items };
	}

	async function getChallenge(id, seed) {
		const res = await request(`/api/Game/${encodeURIComponent(gameId)}/Challenges/${encodeURIComponent(String(id ?? ""))}`);
		if (res.ok && isPlainObject(res.payload)) {
			const payload = res.payload.data ?? res.payload;
			const detail = normalizeChallenge(payload, seed?.category ?? "", origin);
			const merged = { ...(isPlainObject(seed) ? seed : {}), ...detail, files: detail.files.length ? detail.files : (seed?.files ?? []) };
			return { ok: true, status: res.status, data: merged };
		}
		if (isPlainObject(seed) && seed.name) return { ok: true, status: 404, data: seed };
		return res.ok ? { ok: false, error: "GZCTF 详情响应为空" } : res;
	}

	async function waitStatus(challengeId, submitId) {
		let last = "pending";
		for (let i = 0; i < maxPolls; i += 1) {
			if (i > 0 && pollIntervalMs > 0) await new Promise((r) => setTimeout(r, pollIntervalMs));
			const res = await request(`/api/Game/${encodeURIComponent(gameId)}/Challenges/${encodeURIComponent(String(challengeId))}/Status/${encodeURIComponent(String(submitId))}`);
			if (!res.ok) return { status: "error", message: res.error || "状态查询失败" };
			const raw = res.payload && typeof res.payload === "object" && "result" in res.payload ? res.payload.result : res.payload && typeof res.payload === "object" && "status" in res.payload ? res.payload.status : res.payload;
			last = mapAnswerResult(raw);
			if (last !== "pending") return { status: last, message: `AnswerResult=${String(raw)}` };
		}
		return { status: last, message: "提交已入队但未在轮询窗口内判定" };
	}

	async function submit(challengeId, flag) {
		const res = await request(`/api/Game/${encodeURIComponent(gameId)}/Challenges/${encodeURIComponent(String(challengeId ?? ""))}`, { method: "POST", body: { flag: String(flag ?? "") } });
		if (!res.ok) return res;
		const raw = res.payload;
		// 有的部署直接返回结果枚举，有的返回 submitId 需要轮询 Status
		const directStatus = isPlainObject(raw) ? (raw.status ?? raw.result) : undefined;
		if (directStatus !== undefined && directStatus !== null && !(typeof directStatus === "number" && Number.isInteger(directStatus) && raw && isPlainObject(raw))) {
			const mapped = mapAnswerResult(directStatus);
			if (mapped !== "pending") return { ok: true, status: mapped, message: String(raw.message ?? `AnswerResult=${String(directStatus)}`), httpStatus: res.status, data: { status: mapped, message: String(raw.message ?? ""), rawStatus: directStatus } };
		}
		let submitId = raw;
		if (isPlainObject(raw)) submitId = raw.id ?? raw.submitId ?? raw.submit_id ?? raw.data;
		if (typeof submitId !== "number" && !/^\d+$/.test(String(submitId ?? ""))) {
			if (raw === null || raw === undefined || raw === "") return { ok: true, status: "pending", message: "已提交，平台未返回 submitId", httpStatus: res.status, data: { status: "pending", message: "未返回 submitId", rawStatus: raw } };
			const mapped = mapAnswerResult(raw);
			return { ok: true, status: mapped, message: `AnswerResult=${String(raw)}`, httpStatus: res.status, data: { status: mapped, message: "", rawStatus: raw } };
		}
		const polled = await waitStatus(challengeId, submitId);
		return { ok: true, status: polled.status, message: polled.message, httpStatus: res.status, data: { status: polled.status, message: polled.message, submitId } };
	}

	async function me() {
		const list = await listChallenges();
		if (!list.ok) return list;
		return { ok: true, status: 200, data: { name: "gzctf", gameId, challenges: list.data.length } };
	}

	async function download(url, { maxBytes } = {}) {
		if (!fetchImpl) return { ok: false, error: "当前环境没有可用的 fetch" };
		const target = absoluteUrl(url, origin);
		if (!target) return { ok: false, error: "附件地址为空" };
		try { if (origin && new URL(target).origin !== new URL(origin).origin) return { ok: false, error: "附件地址不在平台同源内" }; } catch { /* ignore */ }
		const limit = Math.min(Number(maxBytes) > 0 ? Number(maxBytes) : maxBytesDefault, maxBytesDefault);
		const controller = new AbortController();
		const timer = setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, timeoutMs);
		if (typeof timer.unref === "function") timer.unref();
		try {
			const response = await fetchImpl(target, { method: "GET", headers: authHeaders(), redirect: "follow", signal: controller.signal });
			const status = Number(response && response.status) || 0;
			if (status >= 400) return { ok: false, status, error: `附件下载失败（HTTP ${status}）` };
			const buf = Buffer.from(await response.arrayBuffer());
			if (buf.length > limit) return { ok: false, error: `附件超过大小上限（${buf.length} > ${limit}）` };
			let filename = target.split("/").pop() || "file.bin";
			try { filename = decodeURIComponent(filename.split("?")[0]); } catch { /* ignore */ }
			return { ok: true, status, bytes: buf, filename };
		} catch (error) {
			return { ok: false, error: String((error && error.message) || error) };
		} finally {
			clearTimeout(timer);
		}
	}

	return { baseUrl, origin, gameId, tokenSet: !!token, timeoutMs, mode: "gzctf", me, listChallenges, getChallenge, submit, download };
}

export default { normalizeBaseUrl, resolveGzctfTarget, mapAnswerResult, flattenChallenges, createGzctfClient };