// dsh-ctf-auto / lib/engagement.js —— 红队全场景框架核心（engagement / scope / finding / evidence）。
//
// 领域模型 v2（CTF → 红队）：
//   engagement  授权项目（客户、模式、授权目标/排除项、时间窗、规则）
//   finding     发现（标题/严重级别/分类/资产/状态 open|verified|rejected）
//   evidence    证据账本（sha256 + prevHash 哈希链，防静默篡改）
//
// 四道宿主真值门（不靠模型自觉）：
//   G-SCOPE     登记 finding 前必须 scopeCheck 通过（未声明范围 / 排除项 / 时间窗外一律拒绝）
//   G-EVIDENCE  verify 必须关联 ≥1 条非占位证据（content 长度 ≥ 12 且非占位词）
//   G-REVIEW    verify 必须有复核人 + ≥12 字复核意见（锚定证据，不查模型自报）
//   G-REPORT    报告/收口必须有已验证 finding、证据链完整、无 open finding
//
// 纯函数 + JSON 文件存储，无宿主依赖，便于单测。

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const ENGAGEMENT_MODES = ["pentest", "code-audit", "ad", "binary", "cloud", "forensics-ir", "osint", "ctf", "redteam"];
export const SEVERITIES = ["critical", "high", "medium", "low", "info"];
export const FINDING_STATUSES = ["open", "verified", "rejected"];
export const EVIDENCE_KINDS = ["command", "output", "file", "http", "note"];
export const MAX_EVIDENCE_CHARS = 16 * 1024;
export const MIN_REVIEW_NOTE_CHARS = 12;
export const MIN_EVIDENCE_CHARS = 12;
export const REDTEAM_PRESET_ID = "redteam-auto";
const PLACEHOLDER_RE = /^(todo|tbd|test|n\/a|na|none|null|-+|待补充|待补|占位|placeholder|xxx+)$/i;
const GENESIS = "GENESIS";

const sha256 = (value) => crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
const rid = (prefix) => `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
const nowMs = () => Date.now();
const text = (v) => String(v ?? "").trim();
const clone = (v) => JSON.parse(JSON.stringify(v));

export function normalizeSeverity(value) {
	const v = text(value).toLowerCase();
	return SEVERITIES.includes(v) ? v : "info";
}
export function normalizeMode(value) {
	const v = text(value).toLowerCase();
	return ENGAGEMENT_MODES.includes(v) ? v : "pentest";
}
export function normalizeEvidenceKind(value) {
	const v = text(value).toLowerCase();
	return EVIDENCE_KINDS.includes(v) ? v : "note";
}

// ── 资产范围匹配（G-SCOPE 核心）────────────────────────────────────────────

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
function ipv4ToInt(ip) {
	const m = IPV4_RE.exec(ip);
	if (!m) return null;
	const parts = m.slice(1).map(Number);
	if (parts.some((n) => n > 255)) return null;
	return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}
function cidrMatch(ip, cidr) {
	const [base, bitsRaw] = cidr.split("/");
	const bits = Number(bitsRaw);
	const a = ipv4ToInt(ip);
	const b = ipv4ToInt(base);
	if (a === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
	if (bits === 0) return true;
	const mask = bits === 32 ? 0xffffffff : (~((1 << (32 - bits)) - 1)) >>> 0;
	return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

/** 资产归一：识别本地路径 / URL / host / IP。 */
export function parseAsset(raw) {
	const s = text(raw);
	if (!s) return { kind: "empty", raw: "" };
	if (/^(https?|ftp|ws|wss):\/\//i.test(s)) {
		try {
			const u = new URL(s);
			return { kind: "url", raw: s, host: u.hostname.toLowerCase(), port: u.port || "", p: u.pathname.replace(/\/+$/, "") || "/" };
		} catch { return { kind: "unknown", raw: s, lower: s.toLowerCase() }; }
	}
	if (IPV4_RE.test(s)) return { kind: "ip", raw: s, ip: s };
	if (/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(s)) return { kind: "cidr", raw: s, cidr: s };
	if (/^[a-z]:[\\/]/i.test(s) || s.startsWith("/") || s.startsWith("~/") || s.startsWith("./") || s.includes("\\")) {
		return { kind: "path", raw: s, lower: s.replace(/\\/g, "/").replace(/\/+$/, "") };
	}
	// 带路径的裸 host/relative，如 app.example.com/api 或 src/app.py
	if (s.includes("/")) {
		const [head, ...rest] = s.split("/");
		if (IPV4_RE.test(head) || head.includes(".")) return { kind: "url", raw: s, host: head.toLowerCase(), port: "", p: `/${rest.join("/")}`.replace(/\/+$/, "") || "/" };
		return { kind: "path", raw: s, lower: s.replace(/\\/g, "/").replace(/\/+$/, "") };
	}
	return { kind: "host", raw: s, host: s.toLowerCase() };
}

function hostMatches(host, target) {
	const t = String(target || "").toLowerCase().replace(/\.$/, "");
	const h = String(host || "").toLowerCase().replace(/\.$/, "");
	if (!t || !h) return false;
	if (t.startsWith("*.")) return h.endsWith(t.slice(1)) && h.length > t.length - 1;
	if (t.startsWith(".")) return h === t.slice(1) || h.endsWith(t);
	return h === t || h.endsWith(`.${t}`);
}

function pathMatches(assetPath, targetPath, workspace) {
	const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
	const abs = (p) => {
		let v = p;
		if (v.startsWith("~/")) { try { v = path.join(process.env.HOME || process.env.USERPROFILE || "", v.slice(2)); } catch { /* keep */ } }
		if (!path.isAbsolute(v) && workspace) v = path.resolve(workspace, v);
		return path.resolve(v);
	};
	try {
		const rel = path.relative(abs(targetPath), abs(assetPath));
		return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
	} catch { return norm(assetPath).startsWith(norm(targetPath)); }
}

/** 单个 target 是否覆盖 asset。返回 true/false。 */
export function assetMatchesTarget(asset, targetRaw, workspace = "") {
	const a = parseAsset(asset);
	const t = parseAsset(targetRaw);
	if (a.kind === "empty" || t.kind === "empty") return false;
	// 路径型
	if (t.kind === "path" || (a.kind === "path" && t.kind === "host" && t.raw === ".")) {
		return a.kind === "path" ? pathMatches(a.raw, t.raw, workspace) : false;
	}
	// CIDR / IP
	if (t.kind === "cidr" || t.kind === "ip") {
		const cidr = t.kind === "cidr" ? t.cidr : `${t.ip}/32`;
		if (a.kind === "ip") return cidrMatch(a.ip, cidr);
		if (a.kind === "url" && IPV4_RE.test(a.host)) return cidrMatch(a.host, cidr);
		return false;
	}
	// host / url / 裸 domain
	if (a.kind === "url" || a.kind === "host" || a.kind === "ip") {
		const ahost = a.kind === "url" ? a.host : (a.host || a.ip);
		const thost = t.kind === "url" ? t.host : (t.host || t.ip);
		if (!hostMatches(ahost, thost)) return false;
		// target 带路径约束时，asset 至少需是同源 URL 且路径前缀匹配
		if (t.kind === "url" && t.p && t.p !== "/") {
			if (a.kind === "host" || !a.p) return true; // 主机级资产视为覆盖
			return a.p === t.p || a.p.startsWith(`${t.p}/`);
		}
		return true;
	}
	// 相对路径 target（如 "src"）对文件资产
	if (a.kind === "path") return pathMatches(a.raw, t.raw, workspace);
	return false;
}

/**
 * G-SCOPE：检查资产是否在授权范围内（排除项优先）。
 * @returns {{ok:boolean, inScope:boolean, matched:string, reason:string}}
 */
export function assetInScope(engagement, asset, now = nowMs()) {
	const ok = (matched) => ({ ok: true, inScope: true, matched, reason: "" });
	const no = (reason, matched = "") => ({ ok: false, inScope: false, matched, reason });
	const raw = text(asset);
	if (!raw) return no("G-SCOPE：缺少资产标识（asset）");
	if (raw.includes("*")) return no("G-SCOPE：资产必须是具体资产（域名/IP/URL/路径），不能使用通配符");
	const scope = engagement?.scope ?? {};
	const targets = Array.isArray(scope.targets) ? scope.targets.map((t) => (typeof t === "string" ? t : t?.value)).filter(Boolean) : [];
	const exclusions = Array.isArray(scope.exclusions) ? scope.exclusions.filter(Boolean) : [];
	if (!targets.length) return no("G-SCOPE：未声明授权目标（scope.targets 为空），拒绝任何资产操作");
	for (const ex of exclusions) {
		if (assetMatchesTarget(raw, ex, engagement?.workspace || "")) return no(`G-SCOPE：资产命中排除项 ${ex}，禁止操作`, ex);
	}
	for (const t of targets) {
		if (assetMatchesTarget(raw, t, engagement?.workspace || "")) {
			if (scope.startsAt && now < Number(scope.startsAt)) return no("G-SCOPE：授权时间窗尚未开始", t);
			if (scope.endsAt && now > Number(scope.endsAt)) return no("G-SCOPE：已超出授权时间窗", t);
			return ok(t);
		}
	}
	return no("G-SCOPE：资产不在授权范围内（scope.targets 未覆盖）");
}

// ── 证据 / 复核门 ────────────────────────────────────────────────────────

export function isPlaceholderEvidence(value) {
	const v = text(value);
	return !v || PLACEHOLDER_RE.test(v) || v.length < MIN_EVIDENCE_CHARS;
}

/** 哈希链：hash = sha256(prevHash | sha256(content + "\n" + source)) */
export function evidenceDigest(content, source = "") {
	return sha256(`${content}\n${source}`);
}
export function evidenceChainHash(prevHash, digest) {
	return sha256(`${prevHash}|${digest}`);
}

/** 校验整条证据链是否完整。 */
export function verifyEvidenceChain(engagement) {
	const list = Array.isArray(engagement?.evidence) ? engagement.evidence : [];
	let prev = GENESIS;
	for (let i = 0; i < list.length; i += 1) {
		const ev = list[i];
		const digest = evidenceDigest(ev?.content ?? "", ev?.source ?? "");
		if (ev?.sha256 !== digest) return { ok: false, brokenAt: ev?.id ?? `#${i}`, reason: "证据内容与摘要不符（疑似被篡改）" };
		const expect = evidenceChainHash(prev, digest);
		if (ev?.prevHash !== prev || ev?.hash !== expect) return { ok: false, brokenAt: ev?.id ?? `#${i}`, reason: "证据链断开（prevHash/hash 不匹配）" };
		prev = ev.hash;
	}
	return { ok: true, brokenAt: "", reason: "" };
}

/** G-EVIDENCE + G-REVIEW：校验一条 finding 是否满足验证条件。 */
export function findingGate(engagement, finding, input = {}) {
	const evList = Array.isArray(engagement?.evidence) ? engagement.evidence : [];
	const byId = new Map(evList.map((e) => [e.id, e]));
	const ids = Array.isArray(input.evidenceIds) && input.evidenceIds.length
		? input.evidenceIds
		: (Array.isArray(finding?.evidenceIds) ? finding.evidenceIds : []);
	if (!ids.length) return { ok: false, error: "G-EVIDENCE：验证 finding 必须关联至少 1 条证据（evidenceIds 为空）" };
	const evidence = [];
	for (const id of ids) {
		const ev = byId.get(String(id));
		if (!ev) return { ok: false, error: `G-EVIDENCE：证据不存在或不属于该项目：${id}` };
		if (isPlaceholderEvidence(ev.content)) return { ok: false, error: `G-EVIDENCE：证据 ${id} 为空/占位/过短（需 ≥${MIN_EVIDENCE_CHARS} 字实质内容）` };
		evidence.push(ev);
	}
	const chain = verifyEvidenceChain(engagement);
	if (!chain.ok) return { ok: false, error: `G-EVIDENCE：证据链校验失败（${chain.brokenAt}：${chain.reason}）` };
	const reviewer = text(input.reviewer);
	const note = text(input.note);
	if (!reviewer) return { ok: false, error: "G-REVIEW：缺少复核人（reviewer）" };
	if (note.length < MIN_REVIEW_NOTE_CHARS) return { ok: false, error: `G-REVIEW：复核意见过短（需 ≥${MIN_REVIEW_NOTE_CHARS} 字，锚定证据而非一句「通过」）` };
	return { ok: true, evidence, evidenceIds: evidence.map((e) => e.id), reviewer, note };
}

// ── 存储 ─────────────────────────────────────────────────────────────────

export function createEngagementStore(file) {
	let state = { version: 1, engagements: {} };
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		if (parsed && typeof parsed === "object" && parsed.engagements && typeof parsed.engagements === "object") state = { version: 1, engagements: parsed.engagements };
	} catch { /* 首次或损坏 → 空状态 */ }

	function save() {
		try {
			fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
			const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
			fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
			fs.renameSync(tmp, file);
		} catch { /* 持久化失败不抛出（下次写重试） */ }
	}
	const list = () => Object.values(state.engagements);
	const get = (id) => state.engagements[String(id ?? "")] ?? null;
	const log = (eng, kind, msg) => { eng.events = Array.isArray(eng.events) ? eng.events : []; eng.events.push({ at: nowMs(), kind, text: String(msg).slice(0, 300) }); };

	/** 在工作区隔离下解析 engagement：显式 id 必须属于该工作区；缺省取最近 active。 */
	function resolve(workspace, id = "", { activeOnly = false } = {}) {
		const ws = String(workspace ?? "");
		if (id) {
			const eng = get(id);
			if (!eng) return { ok: false, error: `engagement 不存在：${id}` };
			if (ws && String(eng.workspace || "") !== ws) return { ok: false, error: "工作区隔离：该 engagement 不属于当前工作区" };
			if (activeOnly && eng.status !== "active") return { ok: false, error: `engagement 已收口（${eng.status}）` };
			return { ok: true, engagement: eng };
		}
		const mine = list().filter((e) => String(e.workspace || "") === ws).sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
		const pick = mine.find((e) => e.status === "active") || mine[0] || null;
		if (!pick) return { ok: false, error: "当前工作区没有 engagement：先用 rt_engagement_create 创建并声明授权范围" };
		if (activeOnly && pick.status !== "active") return { ok: false, error: `最近 engagement 已收口（${pick.status}）` };
		return { ok: true, engagement: pick };
	}

	return {
		state, file, save, list, get, resolve, log,
		create({ workspace = "", name = "", client = "", mode = "pentest", targets = [], exclusions = [], startsAt = null, endsAt = null, rules = "" } = {}) {
			const ws = String(workspace ?? "");
			if (!ws) return { ok: false, error: "缺少工作区：无法创建 engagement" };
			const title = text(name);
			if (!title) return { ok: false, error: "engagement 名称不能为空" };
			const normTargets = (Array.isArray(targets) ? targets : [targets]).map((t) => text(t)).filter(Boolean).map((value) => ({ value, note: "" }));
			const normEx = (Array.isArray(exclusions) ? exclusions : [exclusions]).map((t) => text(t)).filter(Boolean);
			const eng = {
				id: rid("eng"), workspace: ws, name: title, client: text(client), mode: normalizeMode(mode), status: "active",
				scope: { targets: normTargets, exclusions: normEx, startsAt: startsAt == null || startsAt === "" ? null : Number(startsAt) || null, endsAt: endsAt == null || endsAt === "" ? null : Number(endsAt) || null, rules: text(rules) },
				findings: [], evidence: [], events: [], report: null,
				createdAt: nowMs(), updatedAt: nowMs()
			};
			log(eng, "create", `创建 engagement「${title}」（模式 ${eng.mode}，授权目标 ${normTargets.length} 个）`);
			state.engagements[eng.id] = eng;
			save();
			return { ok: true, engagement: eng };
		},
		updateScope(id, patch = {}) {
			const eng = get(id);
			if (!eng) return { ok: false, error: `engagement 不存在：${id}` };
			const scope = { ...eng.scope };
			if (Array.isArray(patch.targets)) scope.targets = patch.targets.map((t) => text(t)).filter(Boolean).map((value) => ({ value, note: "" }));
			if (Array.isArray(patch.exclusions)) scope.exclusions = patch.exclusions.map((t) => text(t)).filter(Boolean);
			if (patch.rules !== undefined) scope.rules = text(patch.rules);
			if (patch.startsAt !== undefined) scope.startsAt = patch.startsAt == null || patch.startsAt === "" ? null : Number(patch.startsAt) || null;
			if (patch.endsAt !== undefined) scope.endsAt = patch.endsAt == null || patch.endsAt === "" ? null : Number(patch.endsAt) || null;
			eng.scope = scope; eng.updatedAt = nowMs();
			log(eng, "scope", "更新授权范围");
			save();
			return { ok: true, engagement: eng };
		},
		addEvidence(engId, input = {}) {
			const eng = get(engId);
			if (!eng) return { ok: false, error: `engagement 不存在：${engId}` };
			const contentRaw = String(input.content ?? "");
			if (!text(contentRaw)) return { ok: false, error: "证据内容不能为空（content）" };
			const content = contentRaw.length > MAX_EVIDENCE_CHARS ? contentRaw.slice(0, MAX_EVIDENCE_CHARS) : contentRaw;
			const source = text(input.source);
			const summary = text(input.summary) || content.replace(/\s+/g, " ").slice(0, 120);
			const findingId = text(input.findingId);
			if (findingId && !(eng.findings || []).some((f) => f.id === findingId)) return { ok: false, error: `finding 不存在：${findingId}` };
			const prevHash = eng.evidence.length ? eng.evidence[eng.evidence.length - 1].hash : GENESIS;
			const digest = evidenceDigest(content, source);
			const ev = {
				id: rid("ev"), seq: eng.evidence.length + 1, at: nowMs(), findingId,
				kind: normalizeEvidenceKind(input.kind), summary, source, content, sha256: digest, prevHash, hash: evidenceChainHash(prevHash, digest)
			};
			eng.evidence.push(ev);
			if (findingId) {
				const f = eng.findings.find((x) => x.id === findingId);
				if (f) { f.evidenceIds = Array.isArray(f.evidenceIds) ? f.evidenceIds : []; if (!f.evidenceIds.includes(ev.id)) f.evidenceIds.push(ev.id); f.updatedAt = nowMs(); }
			}
			eng.updatedAt = nowMs();
			log(eng, "evidence", `新增证据 ${ev.id}（${ev.kind}，sha256 ${ev.sha256.slice(0, 12)}…）`);
			save();
			return { ok: true, evidence: ev };
		},
		addFinding(engId, input = {}, now = nowMs()) {
			const eng = get(engId);
			if (!eng) return { ok: false, error: `engagement 不存在：${engId}` };
			if (eng.status !== "active") return { ok: false, error: `engagement 已收口（${eng.status}），不能再登记 finding` };
			const title = text(input.title);
			const asset = text(input.asset);
			if (!title) return { ok: false, error: "finding 标题不能为空（title）" };
			const verdict = assetInScope(eng, asset, now);
			if (!verdict.ok) return { ok: false, error: verdict.reason };
			const finding = {
				id: rid("f"), at: now, updatedAt: now, title, severity: normalizeSeverity(input.severity),
				category: text(input.category) || "general", asset, summary: text(input.summary),
				status: "open", evidenceIds: [], reviewNote: "", reviewer: "", verifiedAt: null, rejectReason: "",
				scopeMatched: verdict.matched
			};
			eng.findings.push(finding);
			eng.updatedAt = now;
			log(eng, "finding", `登记 finding ${finding.id}「${title}」（${finding.severity}/${finding.category} @ ${asset}）`);
			save();
			return { ok: true, finding };
		},
		verifyFinding(engId, findingId, input = {}, now = nowMs()) {
			const eng = get(engId);
			if (!eng) return { ok: false, error: `engagement 不存在：${engId}` };
			if (eng.status !== "active") return { ok: false, error: `engagement 已收口（${eng.status}）` };
			const finding = (eng.findings || []).find((f) => f.id === findingId);
			if (!finding) return { ok: false, error: `finding 不存在：${findingId}` };
			const gate = findingGate(eng, finding, input);
			if (!gate.ok) return { ok: false, error: gate.error };
			// 证据需归属本 finding（显式 evidenceIds 会被绑定）
			for (const id of gate.evidenceIds) {
				const ev = eng.evidence.find((e) => e.id === id);
				if (ev && !ev.findingId) ev.findingId = finding.id;
			}
			finding.evidenceIds = gate.evidenceIds;
			finding.status = "verified";
			finding.reviewer = gate.reviewer;
			finding.reviewNote = gate.note;
			finding.verifiedAt = now;
			finding.updatedAt = now;
			eng.updatedAt = now;
			log(eng, "verify", `验证 finding ${finding.id}（复核人 ${gate.reviewer}，证据 ${gate.evidenceIds.length} 条）`);
			save();
			return { ok: true, finding };
		},
		rejectFinding(engId, findingId, reason = "", now = nowMs()) {
			const eng = get(engId);
			if (!eng) return { ok: false, error: `engagement 不存在：${engId}` };
			const finding = (eng.findings || []).find((f) => f.id === findingId);
			if (!finding) return { ok: false, error: `finding 不存在：${findingId}` };
			const why = text(reason);
			if (why.length < 4) return { ok: false, error: "驳回 finding 必须给出原因（≥4 字）" };
			finding.status = "rejected";
			finding.rejectReason = why;
			finding.updatedAt = now;
			eng.updatedAt = now;
			log(eng, "reject", `驳回 finding ${finding.id}：${why}`);
			save();
			return { ok: true, finding };
		},
		markReport(engId, info = {}) {
			const eng = get(engId);
			if (!eng) return { ok: false, error: `engagement 不存在：${engId}` };
			eng.report = { at: nowMs(), path: text(info.path), sha256: text(info.sha256) };
			eng.updatedAt = nowMs();
			log(eng, "report", `生成报告 ${info.path || ""}`);
			save();
			return { ok: true, report: eng.report };
		},
		close(engId, now = nowMs()) {
			const eng = get(engId);
			if (!eng) return { ok: false, error: `engagement 不存在：${engId}` };
			const gate = reportGate(eng);
			if (!gate.ok) return { ok: false, error: gate.error };
			if (!eng.report || !eng.report.path) return { ok: false, error: "G-REPORT：尚未生成报告（先调用 rt_report_generate）" };
			eng.status = "closed";
			eng.closedAt = now;
			eng.updatedAt = now;
			log(eng, "close", "项目收口");
			save();
			return { ok: true, engagement: eng };
		}
	};
}

// ── G-REPORT：报告门 + Markdown 生成 ───────────────────────────────────────

export function reportGate(engagement) {
	if (!engagement) return { ok: false, error: "G-REPORT：engagement 不存在" };
	const findings = Array.isArray(engagement.findings) ? engagement.findings : [];
	const open = findings.filter((f) => f.status === "open");
	if (open.length) return { ok: false, error: `G-REPORT：还有 ${open.length} 条 finding 未复核（open），先 verify 或 reject：${open.map((f) => f.id).join(", ")}` };
	const verified = findings.filter((f) => f.status === "verified");
	if (!verified.length) return { ok: false, error: "G-REPORT：没有已验证 finding（verified），不能出报告" };
	const chain = verifyEvidenceChain(engagement);
	if (!chain.ok) return { ok: false, error: `G-REPORT：证据链校验失败（${chain.brokenAt}：${chain.reason}）` };
	const byId = new Map((engagement.evidence || []).map((e) => [e.id, e]));
	for (const f of verified) {
		const ids = Array.isArray(f.evidenceIds) ? f.evidenceIds : [];
		if (!ids.length) return { ok: false, error: `G-REPORT：已验证 finding ${f.id} 没有关联证据` };
		for (const id of ids) {
			const ev = byId.get(id);
			if (!ev) return { ok: false, error: `G-REPORT：finding ${f.id} 引用的证据 ${id} 不存在` };
			if (isPlaceholderEvidence(ev.content)) return { ok: false, error: `G-REPORT：finding ${f.id} 的证据 ${id} 为占位/过短` };
		}
		if (!text(f.reviewer) || text(f.reviewNote).length < MIN_REVIEW_NOTE_CHARS) return { ok: false, error: `G-REPORT：finding ${f.id} 缺少复核人/复核意见` };
	}
	return { ok: true, verified };
}

const SEV_LABEL = { critical: "严重", high: "高危", medium: "中危", low: "低危", info: "信息" };
const esc = (v) => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/** 生成 Markdown 报告（G-REPORT 通过后调用）。 */
export function buildEngagementReport(engagement) {
	const gate = reportGate(engagement);
	if (!gate.ok) return { ok: false, error: gate.error };
	const verified = gate.verified;
	const rejected = (engagement.findings || []).filter((f) => f.status === "rejected");
	const scope = engagement.scope || {};
	const targets = (scope.targets || []).map((t) => (typeof t === "string" ? t : t.value));
	const evById = new Map((engagement.evidence || []).map((e) => [e.id, e]));
	const countBy = (sev) => verified.filter((f) => f.severity === sev).length;
	const lines = [];
	lines.push(`# ${engagement.name} —— 红队评估报告`);
	lines.push("");
	lines.push(`- 客户：${engagement.client || "（未填写）"}`);
	lines.push(`- 模式：${engagement.mode}`);
	lines.push(`- 项目 ID：${engagement.id}`);
	lines.push(`- 授权目标：${targets.length ? targets.join("、") : "（无）"}`);
	lines.push(`- 排除项：${(scope.exclusions || []).length ? scope.exclusions.join("、") : "无"}`);
	if (scope.startsAt || scope.endsAt) {
		lines.push(`- 授权时间窗：${scope.startsAt ? new Date(scope.startsAt).toISOString() : "不限"} ~ ${scope.endsAt ? new Date(scope.endsAt).toISOString() : "不限"}`);
	}
	if (scope.rules) lines.push(`- 交战规则：${scope.rules}`);
	lines.push(`- 报告时间：${new Date().toISOString()}`);
	lines.push("");
	lines.push("## 风险摘要");
	lines.push("");
	lines.push("| 级别 | 数量 |");
	lines.push("|---|---|");
	for (const sev of SEVERITIES) lines.push(`| ${SEV_LABEL[sev]}（${sev}） | ${countBy(sev)} |`);
	lines.push(`| 合计（已验证） | ${verified.length} |`);
	lines.push(`| 已驳回 | ${rejected.length} |`);
	lines.push("");
	lines.push("## 发现列表");
	lines.push("");
	lines.push("| ID | 级别 | 分类 | 资产 | 标题 | 证据数 |");
	lines.push("|---|---|---|---|---|---|");
	for (const f of verified) lines.push(`| ${f.id} | ${SEV_LABEL[f.severity] || f.severity} | ${esc(f.category)} | ${esc(f.asset)} | ${esc(f.title)} | ${(f.evidenceIds || []).length} |`);
	lines.push("");
	lines.push("## 发现详情");
	for (const f of verified) {
		lines.push("");
		lines.push(`### [${f.severity.toUpperCase()}] ${f.title}（${f.id}）`);
		lines.push("");
		lines.push(`- 资产：${f.asset}`);
		lines.push(`- 分类：${f.category}`);
		if (f.summary) lines.push(`- 描述：${f.summary}`);
		lines.push(`- 复核：${f.reviewer}（${f.verifiedAt ? new Date(f.verifiedAt).toISOString() : ""}）—— ${f.reviewNote}`);
		lines.push("");
		lines.push("证据：");
		for (const id of f.evidenceIds || []) {
			const ev = evById.get(id);
			if (!ev) continue;
			lines.push(`- ${ev.id}（${ev.kind}，seq ${ev.seq}，sha256 \`${String(ev.sha256).slice(0, 16)}…\`）：${esc(ev.summary)}${ev.source ? `（来源：${esc(ev.source)}）` : ""}`);
		}
	}
	if (rejected.length) {
		lines.push("");
		lines.push("## 已驳回项（不计入结论）");
		for (const f of rejected) lines.push(`- ${f.id}「${f.title}」@ ${f.asset}：${f.rejectReason}`);
	}
	lines.push("");
	lines.push("## 证据链完整性");
	lines.push("");
	const chain = verifyEvidenceChain(engagement);
	lines.push(`- 证据总数：${(engagement.evidence || []).length} 条；哈希链校验：${chain.ok ? "通过" : `失败（${chain.brokenAt}）`}`);
	lines.push("");
	lines.push("> 本报告仅包含四道宿主真值门（G-SCOPE / G-EVIDENCE / G-REVIEW / G-REPORT）校验通过的发现；所有操作限于授权范围与时间窗内。");
	lines.push("");
	return { ok: true, markdown: lines.join("\n"), summary: { verified: verified.length, rejected: rejected.length, evidence: (engagement.evidence || []).length } };
}