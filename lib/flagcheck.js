// dsh-ctf-auto / lib/flagcheck.js —— flag 格式/证据校验（纯函数），用于收紧 verified 门槛。
//
// verified=true 之前必须过两道闸：flag 形态像 flag（可配置正则）+ evidence 非空且不是占位词。
// 只做「形态与证据文本」校验，绝不代替真实复现；真实复现仍由子代理/平台回显完成。

export const DEFAULT_FLAG_PATTERNS = [
	"^[A-Za-z0-9_]{2,40}\\{[^}\\n]{1,200}\\}$"
];

const PLACEHOLDER_EVIDENCE = [
	"todo", "tbd", "待补", "待验证", "猜测", "应该", "可能", "大概", "推测", "无", "none", "n/a", "na", "-", "——"
];

function asList(value, fallback) {
	if (Array.isArray(value)) {
		const list = value.map((item) => String(item || "").trim()).filter(Boolean);
		if (list.length > 0) return list;
	}
	if (typeof value === "string" && value.trim()) return [value.trim()];
	return fallback.slice();
}

/** 编译正则列表；坏正则忽略并记入 invalid。 */
export function compilePatterns(patterns) {
	const sources = asList(patterns, DEFAULT_FLAG_PATTERNS);
	const compiled = [];
	const invalid = [];
	for (const source of sources) {
		try {
			compiled.push(new RegExp(source));
		} catch {
			invalid.push(source);
		}
	}
	return { compiled, invalid };
}

/**
 * 校验一条 flag 是否满足 verified 门槛。
 * @param {string} flag
 * @param {{patterns?:string[], evidence?:string, minEvidenceChars?:number}} options
 * @returns {{ok:boolean, code:"ok"|"empty"|"format"|"multi-line"|"evidence"|"placeholder-evidence", message:string}}
 */
export function validateVerifiedFlag(flag, options = {}) {
	const opts = options && typeof options === "object" ? options : {};
	const value = String(flag == null ? "" : flag).trim();
	if (!value) return { ok: false, code: "empty", message: "flag 为空" };
	if (/[\r\n]/.test(value)) return { ok: false, code: "multi-line", message: "flag 不能包含换行" };
	if (value.length > 300) return { ok: false, code: "format", message: "flag 过长（>300 字符）" };
	const { compiled } = compilePatterns(opts.patterns);
	const matched = compiled.some((re) => re.test(value));
	if (!matched) return { ok: false, code: "format", message: "flag 不符合配置的格式（flagPatterns）" };
	const evidence = String(opts.evidence == null ? "" : opts.evidence).trim();
	const minChars = Math.max(0, Number(opts.minEvidenceChars) || 12);
	const lower = evidence.toLowerCase();
	if (PLACEHOLDER_EVIDENCE.includes(lower)) {
		return { ok: false, code: "placeholder-evidence", message: "evidence 是占位词，需要真实复现命令/输出" };
	}
	if (evidence.length < minChars) {
		return { ok: false, code: "evidence", message: `evidence 太短（至少 ${minChars} 字符，写复现命令+关键输出）` };
	}
	return { ok: true, code: "ok", message: "flag 形态与证据通过门槛" };
}

/**
 * 从题面/标题推断 flag 形态与期望数量（纯函数）。
 * 只做保守提示：识别样例 flag{...} 的前缀、显式「N 个 flag / 多个 flag / flag1+flag2」线索。
 * @param {string} text
 * @returns {{expectedFlags:number, prefixes:string[], formatHint:string, multi:boolean, reasons:string[]}}
 */
export function inferFlagHints(text) {
	const raw = String(text == null ? "" : text);
	const prefixCounts = new Map();
	const bump = (prefix) => { if (prefix) prefixCounts.set(prefix, (prefixCounts.get(prefix) || 0) + 1); };
	// 具体样例或模板：flag{...} / CTF{xxx} / flag{[a-z]+} 等
	for (const m of raw.matchAll(/(?<![A-Za-z0-9_])([A-Za-z][A-Za-z0-9_]{1,30})\{[^}\n]{0,120}\}/g)) bump(m[1]);
	// 「flag 格式：xxx{」「格式为 xxx{」
	for (const m of raw.matchAll(/(?:flag\s*(?:格式|形式|样式|format)|格式)\s*(?:[:：=]|为|是)?\s*([A-Za-z][A-Za-z0-9_]{1,30})\s*\{/gi)) bump(m[1]);
	const prefixes = [...prefixCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([p]) => p);
	let expectedFlags = 1;
	const reasons = [];
	const countPatterns = [
		/(?:共|一共|总共|包含|有)\s*(\d+)\s*个?\s*flags?/i,
		/(\d+)\s*个\s*flags?/i,
		/\b(\d+)\s*flags?\b/i,
		/flags?\s*(?:数量|个数|count)\s*[:：=]?\s*(\d+)/i
	];
	for (const re of countPatterns) {
		const m = re.exec(raw);
		if (!m) continue;
		const n = Number(m[1]);
		if (Number.isInteger(n) && n >= 1 && n <= 20) { expectedFlags = Math.max(expectedFlags, n); reasons.push(`题面线索「${m[0].trim()}」`); break; }
	}
	if (expectedFlags === 1) {
		if (/多个\s*flags?|多\s*flags?|若干\s*flags?|multiple\s+flags?/i.test(raw)) { expectedFlags = 2; reasons.push("出现「多个 flag」提示，按至少 2 个计"); }
		else if (/\bflag\s*1\b[\s\S]{0,120}\bflag\s*2\b/i.test(raw)) { expectedFlags = 2; reasons.push("出现 flag1 / flag2 线索"); }
	}
	return {
		expectedFlags,
		prefixes,
		formatHint: prefixes.length ? `${prefixes[0]}{...}` : "",
		multi: expectedFlags > 1,
		reasons
	};
}

export default { DEFAULT_FLAG_PATTERNS, compilePatterns, validateVerifiedFlag, inferFlagHints };