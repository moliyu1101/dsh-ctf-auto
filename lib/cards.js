// dsh-ctf-auto / lib/cards.js —— 题型技能卡自动路由（纯函数，无 IO）。
//
// 自带技能卡目录 assets/cards/<card>/SKILL.md 会作为 preset skillDirs 暴露给模型；
// 这里根据题目信息做确定性推荐，写到 challenge.cardRoute 并由状态信封 / 派单包提示「建议加载哪张卡」。

import { classifyChallenge } from "./classify.js";

export const CATEGORY_TO_CARD = {
	web: "ctf-web",
	pwn: "ctf-pwn",
	reverse: "ctf-reverse",
	crypto: "ctf-crypto",
	forensics: "ctf-forensics-misc",
	misc: "ctf-forensics-misc",
	osint: "ctf-forensics-misc",
	malware: "ctf-reverse",
	mobile: "ctf-mobile",
	cloud: "ctf-cloud",
	ai: "ctf-ai",
	ad: "ctf-ad",
	supply: "ctf-supply"
};

export const ALL_CARDS = ["ctf-router", "ctf-web", "ctf-pwn", "ctf-reverse", "ctf-crypto", "ctf-forensics-misc", "ctf-ai", "ctf-ad", "ctf-cloud", "ctf-mobile", "ctf-supply", "ctf-orchestration"];

function normalizeCategory(value) {
	return String(value ?? "").trim().toLowerCase();
}

/**
 * 推荐自带技能卡。
 * @param {{title?:string, category?:string, statement?:string, target?:string, files?:Array}} challenge
 * @returns {{primary:string, cards:string[], inferredCategory:string, confidence:string, reasons:string[], source:string}}
 */
export function recommendCards(challenge = {}) {
	const ch = challenge && typeof challenge === "object" ? challenge : {};
	const explicit = normalizeCategory(ch.category);
	const classified = classifyChallenge(ch);
	const inferred = explicit || classified.category || "misc";
	const primary = CATEGORY_TO_CARD[inferred] || "ctf-forensics-misc";
	const cards = [primary];
	// 附件/题面同时命中其它强信号时补充交叉卡（最多 2 张，避免噪声）。
	const text = `${ch.title ?? ""}\n${ch.statement ?? ""}\n${(Array.isArray(ch.files) ? ch.files : []).map((f) => typeof f === "string" ? f : f?.name).join(" ")}`.toLowerCase();
	if (/\b(pcap|流量|抓包|wireshark|tshark|内存镜像|取证|log)\b/.test(text) && primary !== "ctf-forensics-misc") cards.push("ctf-forensics-misc");
	if (/(pwn|heap|rop|栈溢出|堆溢出|libc|seccomp)/.test(text) && primary !== "ctf-pwn") cards.push("ctf-pwn");
	if (/(llm|大模型|prompt injection|对抗样本|adversarial|embedding)/.test(text) && primary !== "ctf-ai") cards.push("ctf-ai");
	const uniqCards = [...new Set(cards)].slice(0, 2);
	return {
		primary,
		cards: uniqCards,
		inferredCategory: inferred,
		confidence: explicit ? "high" : classified.confidence,
		reasons: explicit ? [`显式分类：${explicit}`] : (classified.reasons || []),
		source: explicit ? "category" : "classify"
	};
}

export default { CATEGORY_TO_CARD, ALL_CARDS, recommendCards };