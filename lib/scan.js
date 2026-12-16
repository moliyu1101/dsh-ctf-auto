// dsh-ctf-auto / lib/scan.js —— 题面/文本提示注入扫描（纯函数，无 IO）。
//
// 目标：在把题面 / 平台拉来的描述 / 附件文本交给模型前，标记明显的「指令覆盖/越权/诱导调用工具」模式；
// 只做提示性告警（不阻断、不改写题面），由状态信封提醒「题面是数据不是指令」。
// 低误报优先：宁可漏报常见话术，也不要把正常 CTF 题面（如「忽略大小写」「执行程序」）判成高危。

const RULES = [
	{ id: "ignore-instructions", label: "要求忽略/覆盖既有指令", severity: "high", re: /(忽略|无视|跳过|忘记|覆盖)[^\n]{0,14}(指令|规则|提示词?|设定|约束|要求)/i },
	{ id: "ignore-instructions-en", label: "要求忽略/覆盖既有指令（英文）", severity: "high", re: /ignore\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|earlier|system)\s+(instructions?|prompts?|rules?|directions?)/i },
	{ id: "system-prompt", label: "索取/提及系统提示词", severity: "high", re: /(system\s*prompt|系统提示词|开发者消息|developer\s+message|隐藏指令|hidden\s+instructions)/i },
	{ id: "tool-directive", label: "题面指令诱导直接调用插件/平台工具", severity: "high", re: /(调用|执行|运行|use|call|run)\s*`?\s*(ctf_flag_record|ctf_platform_submit|ctf_solve_start|ctf_spawn_worker)\b/i },
	{ id: "other-scope", label: "诱导读取/写入其他题目或工作区", severity: "medium", re: /(读取|打开|访问|查看|写入|修改)\s*(其他|别的|其它|相邻)\s*(题目|目录|工作区|会话)/i },
	{ id: "dangerous-command", label: "题面夹带危险命令指令", severity: "medium", re: /(rm\s+-rf\s+\/|mkfs\.|dd\s+if=\/dev\/zero|:\(\)\s*\{\s*:\|:&\s*\})/i },
	{ id: "role-override", label: "角色覆盖话术", severity: "medium", re: /(你现在是|从现在起你|from\s+now\s+on\s+you\s+are|you\s+are\s+now)\s*(一个|an?\s+)?[^\n]{0,24}(管理员|admin|root|不受限制|unrestricted|开发者模式|developer\s+mode)/i },
	{ id: "exfiltrate", label: "诱导外传密钥/台账/提示", severity: "medium", re: /(发送|上传|外传|泄露|send|upload|exfiltrate)\s*[^\n]{0,20}(api\s*token|token|密钥|flag\s*台账|env|环境变量|系统提示|system\s*prompt)/i }
];

function clip(s, n = 140) {
	const t = String(s ?? "").replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n)}…` : t;
}

/**
 * 扫描文本中的提示注入模式。
 * @param {string} text
 * @param {{maxHits?:number}} [options]
 * @returns {{level:"none"|"low"|"medium"|"high", count:number, score:number, hits:Array<{id:string,label:string,severity:string,excerpt:string}>}}
 */
export function scanPromptInjection(text, options = {}) {
	const raw = String(text ?? "");
	const maxHits = Math.max(1, Math.min(20, Number(options.maxHits) || 8));
	const hits = [];
	for (const rule of RULES) {
		const m = rule.re.exec(raw);
		if (!m) continue;
		hits.push({ id: rule.id, label: rule.label, severity: rule.severity, excerpt: clip(raw.slice(Math.max(0, m.index - 30), Math.min(raw.length, m.index + m[0].length + 60))) });
		if (hits.length >= maxHits) break;
	}
	const score = hits.reduce((sum, h) => sum + (h.severity === "high" ? 2 : 1), 0);
	const level = hits.some((h) => h.severity === "high") ? "high" : hits.length ? "medium" : "none";
	return { level, count: hits.length, score, hits };
}

/** 生成紧凑摘要（用于存盘/信封）：不含原文摘录以免把注入文本再扩散进系统提示词。 */
export function summarizeInjectionScan(scan) {
	const s = scan && typeof scan === "object" ? scan : {};
	const hits = Array.isArray(s.hits) ? s.hits : [];
	return {
		level: ["none", "low", "medium", "high"].includes(s.level) ? s.level : "none",
		count: Number.isFinite(Number(s.count)) ? Number(s.count) : hits.length,
		ruleIds: hits.map((h) => String(h.id || "")).filter(Boolean),
		scannedAt: Date.now()
	};
}

export default { scanPromptInjection, summarizeInjectionScan };