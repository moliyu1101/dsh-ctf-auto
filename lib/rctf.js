// dsh-ctf-auto / lib/rctf.js —— rCTF 平台客户端（v1/v2 兼容，纯 Node，可注入 fetchImpl 便于离线测试）。
//
// 契约与 ctfd.js / platform-generic.js 对齐：
//   normalizeBaseUrl(url) -> string
//   createRctfClient({ baseUrl, token, fetchImpl, timeoutMs })
//     .me() / .listChallenges() / .getChallenge(id, seed) / .submit(id, flag) / .download(url, {maxBytes})
// 鉴权：Authorization: Bearer <token>；提交固定走 v1 `POST /api/v1/challs/:id/submit`（rCTF 仅 v1 提供提交）。
// 响应包装：{ kind, message, data }；kind 映射见下方 mapSubmitKind。

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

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

function absoluteUrl(url, baseUrl) {
	const raw = String(url ?? "").trim();
	if (!raw) return "";
	if (/^https?:\/\//i.test(raw)) return raw;
	if (raw.startsWith("//")) { try { return `${new URL(baseUrl).protocol}${raw}`; } catch { return `https:${raw}`; } }
	if (raw.startsWith("/")) { try { return `${new URL(baseUrl).origin}${raw}`; } catch { return raw; } }
	try { return new URL(raw, `${baseUrl}/`).toString(); } catch { return raw; }
}

export function mapSubmitKind(kind, httpStatus = 200) {
	const k = String(kind ?? "").trim();
	if (k === "goodFlag") return { status: "correct", message: "flag 正确" };
	if (k === "badAlreadySolvedChallenge") return { status: "already_solved", message: "题目已解（badAlreadySolvedChallenge）" };
	if (k === "badFlag") return { status: "incorrect", message: "flag 错误" };
	if (k === "badRateLimit") return { status: "rate_limited", message: "提交过快（badRateLimit）" };
	if (k === "badToken") return { status: "error", message: "token 无效（badToken）" };
	if (k === "badNotStarted") return { status: "error", message: "比赛未开始（badNotStarted）" };
	if (k === "badEnded") return { status: "error", message: "比赛已结束（badEnded）" };
	if (k === "badChallenge") return { status: "error", message: "题目不存在（badChallenge）" };
	if (k === "badPerms") return { status: "error", message: "无权限（badPerms）" };
	if (k) return { status: /^good/i.test(k) ? "correct" : "error", message: k };
	if (httpStatus === 429) return { status: "rate_limited", message: "提交过快（429）" };
	return { status: "error", message: `未知回显（HTTP ${httpStatus}）` };
}

function normalizeFiles(rawFiles, baseUrl) {
	if (!Array.isArray(rawFiles)) return [];
	return rawFiles.map((f) => {
		if (typeof f === "string") return { name: f.split("/").pop() || "file.bin", url: absoluteUrl(f, baseUrl) };
		if (!isPlainObject(f)) return null;
		const url = absoluteUrl(f.url ?? f.path ?? "", baseUrl);
		if (!url) return null;
		return { name: String(f.name || url.split("/").pop() || "file.bin"), url };
	}).filter(Boolean);
}

function normalizeChallenge(raw, baseUrl) {
	const item = isPlainObject(raw) ? raw : {};
	const yourScore = Number(item.yourScore);
	return {
		id: String(item.id ?? ""),
		name: String(item.name ?? item.title ?? ""),
		category: String(item.category ?? ""),
		value: item.points == null && item.value == null ? null : Number(item.points ?? item.value),
		solves: item.solves == null ? null : Number(item.solves),
		solvedByMe: item.solved === true || item.solvedByMe === true || (Number.isFinite(yourScore) && yourScore > 0),
		description: String(item.description ?? ""),
		connectionInfo: String(item.connectionInfo ?? item.connection_info ?? ""),
		files: normalizeFiles(item.files, baseUrl),
		raw: item
	};
}

export function createRctfClient(options = {}) {
	const opts = isPlainObject(options) ? options : {};
	const baseUrl = normalizeBaseUrl(opts.baseUrl);
	const token = typeof opts.token === "string" ? opts.token.trim() : "";
	const fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
	const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS);
	const maxBytesDefault = Number.isFinite(Number(opts.maxBytes)) ? Number(opts.maxBytes) : DEFAULT_MAX_DOWNLOAD_BYTES;

	async function request(pathname, init = {}) {
		if (!fetchImpl) return { ok: false, error: "当前环境没有可用的 fetch" };
		if (!baseUrl) return { ok: false, error: "平台地址为空" };
		const url = `${baseUrl}${pathname.startsWith("/") ? pathname : "/" + pathname}`;
		const controller = new AbortController();
		const timer = setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, timeoutMs);
		if (typeof timer.unref === "function") timer.unref();
		try {
			const headers = { Accept: "application/json", ...(isPlainObject(init.headers) ? init.headers : {}) };
			if (token && !headers.Authorization) headers.Authorization = `Bearer ${token}`;
			let body;
			if (init.body !== undefined) {
				headers["Content-Type"] = "application/json";
				body = JSON.stringify(init.body);
			}
			const response = await fetchImpl(url, { method: init.method || "GET", headers, body, redirect: "follow", signal: controller.signal });
			const status = Number(response && response.status) || 0;
			let text = "";
			try { text = typeof response.text === "function" ? await response.text() : String(response?.text ?? ""); } catch { text = ""; }
			let payload = null;
			try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
			if (status >= 400 || (payload && typeof payload.kind === "string" && /^bad/i.test(payload.kind))) {
				const kind = payload && typeof payload.kind === "string" ? payload.kind : "";
				const msg = (payload && (payload.message || payload.error)) || clipText(text, 300) || `HTTP ${status}`;
				return { ok: false, status, kind, error: String(msg).slice(0, 400), payload };
			}
			if (!payload) return { ok: false, status, error: `响应不是 JSON（HTTP ${status}）` };
			return { ok: true, status, payload };
		} catch (error) {
			return { ok: false, status: 0, error: String((error && error.message) || error) };
		} finally {
			clearTimeout(timer);
		}
	}

	async function listChallenges() {
		let res = await request("/api/v2/challs");
		if (!res.ok && res.status === 404) res = await request("/api/v1/challs");
		if (!res.ok) return res;
		const data = res.payload && res.payload.data;
		const items = Array.isArray(data) ? data : Array.isArray(res.payload?.challenges) ? res.payload.challenges : [];
		return { ok: true, status: res.status, data: items.filter(isPlainObject).map((item) => normalizeChallenge(item, baseUrl)) };
	}

	async function getChallenge(id, seed) {
		// rCTF 列表已含 description/files；直接用列表种子补全，若没有则回列表查询。
		if (isPlainObject(seed) && (seed.description || seed.name)) return { ok: true, status: 200, data: normalizeChallenge(seed, baseUrl) };
		const list = await listChallenges();
		if (!list.ok) return list;
		const found = list.data.find((c) => String(c.id) === String(id));
		if (!found) return { ok: false, error: `rCTF 题目不存在：${id}` };
		return { ok: true, status: 200, data: found };
	}

	async function submit(challengeId, flag) {
		const res = await request(`/api/v1/challs/${encodeURIComponent(String(challengeId ?? ""))}/submit`, { method: "POST", body: { flag: String(flag ?? "") } });
		if (!res.ok) {
			const mapped = mapSubmitKind(res.kind, res.status);
			if (res.kind) return { ok: true, status: mapped.status, message: res.error || mapped.message, httpStatus: res.status, data: { status: mapped.status, message: res.error || mapped.message, rawKind: res.kind } };
			return res;
		}
		const kind = String(res.payload?.kind ?? "");
		const mapped = mapSubmitKind(kind, res.status);
		const message = String(res.payload?.message ?? mapped.message);
		return { ok: true, status: mapped.status, message, httpStatus: res.status, data: { status: mapped.status, message, rawKind: kind } };
	}

	async function me() {
		const list = await listChallenges();
		if (!list.ok) return list;
		return { ok: true, status: 200, data: { name: "rctf", challenges: list.data.length } };
	}

	async function download(url, { maxBytes } = {}) {
		if (!fetchImpl) return { ok: false, error: "当前环境没有可用的 fetch" };
		const target = absoluteUrl(url, baseUrl);
		if (!target) return { ok: false, error: "附件地址为空" };
		let origin = "";
		try { origin = new URL(baseUrl).origin; } catch { origin = ""; }
		try { if (origin && new URL(target).origin !== origin) return { ok: false, error: "附件地址不在平台同源内" }; } catch { /* ignore */ }
		const limit = Math.min(Number(maxBytes) > 0 ? Number(maxBytes) : maxBytesDefault, maxBytesDefault);
		const controller = new AbortController();
		const timer = setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, timeoutMs);
		if (typeof timer.unref === "function") timer.unref();
		try {
			const headers = token ? { Authorization: `Bearer ${token}` } : {};
			const response = await fetchImpl(target, { method: "GET", headers, redirect: "follow", signal: controller.signal });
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

	return { baseUrl, tokenSet: !!token, timeoutMs, mode: "rctf", me, listChallenges, getChallenge, submit, download };
}

export default { normalizeBaseUrl, mapSubmitKind, createRctfClient };