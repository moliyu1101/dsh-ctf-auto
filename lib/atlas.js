// lib/atlas.js —— CTF 版 AttackAtlas 攻击面图谱聚合层（纯函数，无 IO、无宿主依赖）
//
// 对齐上游 dsh-redteam-model/plugins/dsh-attack-atlas 的 CTF 方法论：
//   · 阶段带：1 题面登记 → 2 模块路由解题 → 3 flag 验证台账 → 4 复盘报告
//   · 战场分区：题型模块 / 赛制作战卡 / 纪律与台账
//   · 四态点亮：tested-found / tested-clear / na / budget-stop；未测为暗格
//   · 赛制形态：Jeopardy / AWD / KotH / 混合赛制
//   · 按目标分账：(workspace, session, target) 三键，跨工作区绝不互相覆盖
//
// 工作区契约：
//   1. challenges 必须已经是「按工作区过滤后」的列表；本模块仍会用 filterByWorkspace 二次收紧。
//   2. scope=all / redact=true 时，格子只由本工作区数据推导；其他工作区只输出只读统计索引。
//   3. 本模块不提供任何写入口；格子状态仅从题目事实或题目自带的 atlas 标记推导。

import path from "node:path";
import {
	challengeWorkspace, filterByWorkspace, readonlyWorkspaceIndex, workspaceKey
} from "./scope.js";

/** 终态四态（与上游 CELL_STATES 完全一致）；另有两个非终态仅用于展示。 */
export const CELL_STATES = ["tested-found", "tested-clear", "na", "budget-stop"];
export const TRANSIENT_STATES = ["in-progress", "untested"];
export const ATLAS_STATES = [...CELL_STATES, ...TRANSIENT_STATES];
export const STAGE_STATES = ["pending", "active", "done"];

export const STATE_LABEL = {
	"tested-found": "已解·flag 验证",
	"tested-clear": "已试·卡点",
	na: "不适用（附原因）",
	"budget-stop": "未开·预算让位",
	"in-progress": "命中中",
	untested: "未测"
};
export const STATE_SHORT = {
	"tested-found": "已解", "tested-clear": "卡点", na: "不适用",
	"budget-stop": "让位", "in-progress": "命中中", untested: "未测"
};

export const STAGES = [
	{ id: "s1", label: "1 题面登记", hint: "题面/附件/目标地址入板，board 门" },
	{ id: "s2", label: "2 模块路由解题", hint: "题面特征 → 题型模块 → 解题循环" },
	{ id: "s3", label: "3 flag 验证台账", hint: "平台回显或本地 check 器验证，flag 门" },
	{ id: "s4", label: "4 复盘报告", hint: "Writeup / 技术报告 / 经验沉淀" }
];

export const FORMS = [
	{ id: "all", label: "全部" },
	{ id: "jeopardy", label: "Jeopardy" },
	{ id: "awd", label: "AWD" },
	{ id: "koth", label: "KotH" },
	{ id: "hybrid", label: "混合赛制" }
];

export const ZONES = [
	{ id: "modules", label: "题型模块" },
	{ id: "formats", label: "赛制作战卡" },
	{ id: "discipline", label: "纪律与台账" }
];

/** 排序即方法论：主类顺序 = 矩阵列序；子项顺序 = 列内自上而下。 */
export const CATEGORIES = [
	{
		id: "mod-core", label: "核心模块", desc: "内建知识库的八大主线题型", zone: "modules",
		items: [
			{ id: "web", label: "Web（SQLi/SSTI/SSRF/JWT/走私/原型污染）", hint: "ctf-web" },
			{ id: "pwn", label: "Pwn（ROP/格式化串/堆/内核逃逸）", hint: "ctf-pwn" },
			{ id: "reverse", label: "Reverse（壳/VM/反调试/算法还原）", hint: "ctf-reverse" },
			{ id: "crypto", label: "Crypto（古典→格，攻击模型全谱）", hint: "ctf-crypto" },
			{ id: "misc", label: "Misc（隐写/压缩包/自定义协议）", hint: "ctf-misc" },
			{ id: "forensics", label: "Forensics（磁盘/内存/流量/时间线）", hint: "ctf-forensics" },
			{ id: "ai-ml", label: "AI/ML（提示注入、LLM 应用题）", hint: "ctf-ai-ml" },
			{ id: "osint", label: "OSINT（公开情报检索类题）", hint: "ctf-osint" }
		]
	},
	{
		id: "mod-eco", label: "生态加载模块", desc: "跨模块面就地加载专业模式", zone: "modules",
		items: [
			{ id: "mobile", label: "Mobile（APK/IPA/签名/so）", hint: "binary/mobile" },
			{ id: "ad-domain", label: "AD/域（Kerberos/证书/Windows 身份）", hint: "attack-defense" },
			{ id: "cloud", label: "Cloud（元数据/K8s/容器/Serverless）", hint: "cloud-security" },
			{ id: "supply", label: "供应链（制品/CI/依赖/签名）", hint: "code-audit" }
		]
	},
	{
		id: "triage-solve", label: "分诊入口", desc: "题面特征判定与模块路由", zone: "modules",
		items: [
			{ id: "triage", label: "题面分诊（题面特征 → 模块）", hint: "classify" },
			{ id: "feature-judge", label: "题面特征判读（路由表首列）", hint: "routing table" }
		]
	},
	{
		id: "card-jeopardy", label: "卡1 Jeopardy 解题赛", desc: "静态题板调度", zone: "formats",
		items: [
			{ id: "board-run", label: "题板调度与动态记分", hint: "卡 1" },
			{ id: "first-blood", label: "首通血量时机", hint: "卡 1" }
		]
	},
	{
		id: "card-awd", label: "卡2 AWD 攻防赛", desc: "三线并行", zone: "formats",
		items: [
			{ id: "atk-line", label: "批量攻击线", hint: "卡 2" },
			{ id: "patch-line", label: "防御 patch 线", hint: "卡 2" },
			{ id: "counter-line", label: "应急反打线", hint: "卡 2" }
		]
	},
	{
		id: "card-koth", label: "卡3 KotH 占点赛", desc: "占点与维持", zone: "formats",
		items: [
			{ id: "hold", label: "占点与维持", hint: "卡 3" },
			{ id: "anti", label: "反制与轮换", hint: "卡 3" }
		]
	},
	{
		id: "strategy", label: "比赛策略层", desc: "调度与量化", zone: "formats",
		items: [
			{ id: "priority", label: "调度优先级（分值/血量/擅长）", hint: "比赛策略层" },
			{ id: "stuck", label: "卡点 30–45 分钟量化换题", hint: "比赛策略层" },
			{ id: "hint-ev", label: "hint 期望值决策", hint: "比赛策略层" },
			{ id: "submit", label: "提交纪律", hint: "比赛策略层" },
			{ id: "endgame", label: "收官纪律（未提交对账/软题快抢）", hint: "比赛策略层" }
		]
	},
	{
		id: "discipline", label: "解题纪律", desc: "flag 真实性主线", zone: "discipline",
		items: [
			{ id: "flag-real", label: "flag 真实性（平台回显/本地 check 器）", hint: "flag 主线" },
			{ id: "no-guess", label: "不猜不撞不伪造", hint: "解题纪律" },
			{ id: "sandbox", label: "沙盒内解题（题境=授权对象）", hint: "解题纪律" },
			{ id: "brute-last", label: "爆破最后手段·限速", hint: "解题纪律" }
		]
	},
	{
		id: "ledger-writeup", label: "台账与复盘", desc: "board 门 / flag 门 两门收口", zone: "discipline",
		items: [
			{ id: "board-gate", label: "board 门（题面登记）", hint: "两门门禁" },
			{ id: "flag-gate", label: "flag 门（验证证据）", hint: "两门门禁" },
			{ id: "parallel", label: "多题并行编排", hint: "解题纪律" },
			{ id: "writeup", label: "Writeup 模板库与合规闭环", hint: "ctf-writeup" },
			{ id: "auto-submit", label: "平台提交自动化与结果回写", hint: "工具手册" }
		]
	}
];

/** 形态 → 可见主类（对齐上游 formCategories，混合赛制额外放开）。 */
export const FORM_CATEGORIES = {
	jeopardy: ["mod-core", "mod-eco", "triage-solve", "card-jeopardy", "strategy", "discipline", "ledger-writeup"],
	awd: ["mod-core", "mod-eco", "triage-solve", "card-awd", "strategy", "discipline", "ledger-writeup"],
	koth: ["mod-core", "mod-eco", "triage-solve", "card-koth", "strategy", "discipline", "ledger-writeup"],
	hybrid: ["mod-core", "mod-eco", "triage-solve", "card-jeopardy", "card-awd", "card-koth", "strategy", "discipline", "ledger-writeup"]
};

/** 本插件 category 取值 → 图谱格子 key。 */
export const CATEGORY_ALIASES = {
	web: "mod-core/web", pwn: "mod-core/pwn", reverse: "mod-core/reverse", rev: "mod-core/reverse",
	crypto: "mod-core/crypto", misc: "mod-core/misc", forensics: "mod-core/forensics",
	ai: "mod-core/ai-ml", "ai-ml": "mod-core/ai-ml", osint: "mod-core/osint",
	mobile: "mod-eco/mobile", ad: "mod-eco/ad-domain", "ad-domain": "mod-eco/ad-domain",
	cloud: "mod-eco/cloud", supply: "mod-eco/supply"
};

function num(v) { return Number(v) || 0; }
function stamp(ch) { return num(ch.endedAt) || num(ch.startedAt) || num(ch.createdAt); }
function pct(part, total) { return total > 0 ? Math.round((part / total) * 1000) / 10 : 0; }
function slug(value) {
	return String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "default";
}

/** 目标分账键：工作区分区键 + 会话 + 目标，三者缺一不可混淆。 */
export function atlasPartitionKey(workspace, sessionId = "", target = "") {
	return `${workspaceKey(workspace)}/${slug(sessionId)}/${slug(target || path.basename(String(workspace || "")) || "unassigned")}`;
}

/** 类目自检：格子 key 唯一、形态引用合法、别名指向真实格子。 */
export function validateAtlasTaxonomy() {
	const problems = [];
	const keys = new Set();
	const catIds = new Set();
	for (const cat of CATEGORIES) {
		if (catIds.has(cat.id)) problems.push(`主类 id 重复：${cat.id}`);
		catIds.add(cat.id);
		keys.add(cat.id);
		if (!ZONES.some((z) => z.id === cat.zone)) problems.push(`${cat.id} 引用未知战场 ${cat.zone}`);
		if (!Array.isArray(cat.items) || cat.items.length === 0) problems.push(`${cat.id} 无子项`);
		for (const item of cat.items ?? []) {
			const key = `${cat.id}/${item.id}`;
			if (keys.has(key)) problems.push(`格子 key 重复：${key}`);
			keys.add(key);
		}
	}
	for (const [form, cats] of Object.entries(FORM_CATEGORIES)) {
		if (!FORMS.some((f) => f.id === form)) problems.push(`formCategories 未知形态：${form}`);
		for (const cat of cats) if (!catIds.has(cat)) problems.push(`${form} 引用未知主类：${cat}`);
	}
	for (const [alias, key] of Object.entries(CATEGORY_ALIASES)) {
		if (!keys.has(key)) problems.push(`别名 ${alias} 指向不存在的格子 ${key}`);
	}
	return problems;
}

/** 题目是否已有已验证 flag。 */
function verifiedFlag(ch) {
	return Array.isArray(ch.flags) && ch.flags.some((f) => f && f.verified);
}

/** 单题的格子终态判定；显式 atlas.state 优先（只接受合法终态）。 */
export function stateOfChallenge(ch) {
	if (!ch) return "untested";
	const explicit = String(ch.atlas?.state ?? "");
	if (CELL_STATES.includes(explicit)) return explicit;
	const status = String(ch.status ?? "");
	const attempts = Array.isArray(ch.attempts) ? ch.attempts.length : 0;
	const budget = Math.max(1, num(ch.maxAttempts) || 3);
	if (verifiedFlag(ch) || status === "solved") return "tested-found";
	if (status === "running" || status === "queued") return "in-progress";
	if (status === "failed" || (status === "stopped" && attempts >= budget)) return "budget-stop";
	if (attempts > 0 || status === "stuck") return "tested-clear";
	return "untested";
}

/**
 * 单题点亮的格子集合。除题型主格外，还按可观测事实点亮纪律/台账格，
 * 避免用「猜」的方式填充矩阵：没有事实依据的格子保持暗格。
 */
export function cellsOfChallenge(ch) {
	if (!ch) return [];
	const state = stateOfChallenge(ch);
	const category = String(ch.category ?? "").trim().toLowerCase();
	const primary = CATEGORY_ALIASES[category] ?? "mod-core/misc";
	const marks = new Map();
	const put = (key, value, reason) => { if (key) marks.set(key, { key, state: value, reason }); };

	put(primary, state, `题目 ${String(ch.title ?? ch.id ?? "")} · ${STATE_SHORT[state]}`);
	// 题面登记事实：只要有题目对象即已过 board 门。
	put("triage-solve/triage", "tested-clear", "已完成题面分诊");
	put("ledger-writeup/board-gate", "tested-clear", "题面已登记入板");
	if (String(ch.categorySource ?? "") === "auto") {
		put("triage-solve/feature-judge", "tested-clear", "题型自动识别已执行");
	}
	// flag 验证事实。
	if (verifiedFlag(ch) || state === "tested-found") {
		put("discipline/flag-real", "tested-found", "存在已验证 flag");
		put("ledger-writeup/flag-gate", "tested-found", "flag 门已通过");
		put("discipline/no-guess", "tested-found", "结论以验证为准");
		const fromPlatform = (ch.flags ?? []).some((f) => f && (f.method === "platform" || f.verified));
		if (fromPlatform) put("ledger-writeup/auto-submit", "tested-found", "平台/本地校验结果已回写");
	}
	if (state === "budget-stop") put("strategy/stuck", "budget-stop", "尝试次数或时间预算耗尽");
	if (state === "tested-clear" && String(ch.status ?? "") === "stuck") {
		put("strategy/stuck", "tested-clear", "已卡点，需换角度或换题");
	}
	if (Array.isArray(ch.attempts) && ch.attempts.length > 1) {
		put("strategy/priority", "tested-clear", "已发生多轮尝试");
	}
	if (ch.writeupPath || ch.reportPath || ch.writeup) {
		put("ledger-writeup/writeup", "tested-found", "已产出 Writeup / 报告");
	}
	// 题目自带的显式覆盖标记（含 na / budget-stop 与原因）。
	const custom = ch.atlas?.marks;
	if (Array.isArray(custom)) {
		for (const mark of custom) {
			const key = String(mark?.key ?? "");
			const value = String(mark?.state ?? "");
			if (key && CELL_STATES.includes(value)) put(key, value, String(mark?.reason ?? "人工标注"));
		}
	}
	return [...marks.values()];
}

/** 多题命中同一格子时的状态合并优先级：已解 > 命中中 > 卡点 > 预算停 > 不适用 > 未测。 */
const PRIORITY = {
	"tested-found": 6, "in-progress": 5, "tested-clear": 4,
	"budget-stop": 3, na: 2, untested: 1
};

function visibleCategories(form) {
	const ids = form && form !== "all" ? FORM_CATEGORIES[form] : null;
	return ids ? CATEGORIES.filter((c) => ids.includes(c.id)) : CATEGORIES;
}

/**
 * 生成攻击面图谱快照。
 * @param {object} o
 * @param {Array}  o.challenges      已按工作区过滤后的题目
 * @param {Array}  o.allChallenges  全量题目，仅用于生成只读工作区索引
 * @param {string} o.workspace      当前工作区绝对路径
 * @param {string} o.sessionId      会话 id（目标分账键的一部分）
 * @param {string} o.target         目标名称，缺省取工作区目录名
 * @param {string} o.form           赛制形态过滤
 * @param {boolean} o.redact        全局只读视图：清空格子引用明细
 * @param {number} o.now
 */
export function buildAtlas({
	challenges = [], allChallenges = null, workspace = "", sessionId = "", target = "",
	form = "all", redact = false, now = Date.now(), config = null
} = {}) {
	const raw = Array.isArray(challenges) ? challenges.filter(Boolean) : [];
	// 二次收紧：即使调用方误传全量列表，也不会把其他工作区的题目算进格子。
	const list = filterByWorkspace(raw, workspace);
	const formId = FORMS.some((f) => f.id === form) ? form : "all";
	const cats = visibleCategories(formId);
	const allowed = new Set();
	for (const cat of cats) for (const item of cat.items) allowed.add(`${cat.id}/${item.id}`);

	const hit = new Map();
	for (const ch of list) {
		const state = stateOfChallenge(ch);
		for (const cell of cellsOfChallenge(ch)) {
			if (!allowed.has(cell.key)) continue;
			const row = hit.get(cell.key) ?? { state: "untested", count: 0, refs: [], reasons: [] };
			row.count += 1;
			if (PRIORITY[cell.state] > PRIORITY[row.state]) row.state = cell.state;
			if (row.refs.length < 8) {
				row.refs.push({
					id: String(ch.id ?? ""),
					title: redact ? "" : String(ch.title ?? ""),
					status: String(ch.status ?? ""),
					workspace: challengeWorkspace(ch)
				});
			}
			if (row.reasons.length < 4 && cell.reason) row.reasons.push(cell.reason);
			hit.set(cell.key, row);
		}
	}

	const kpi = {
		found: 0, clear: 0, na: 0, budget: 0, progress: 0, untested: 0, total: 0, coverage: 0
	};
	const columns = cats.map((cat) => {
		const items = cat.items.map((item) => {
			const key = `${cat.id}/${item.id}`;
			const row = hit.get(key) ?? { state: "untested", count: 0, refs: [], reasons: [] };
			if (row.state === "tested-found") kpi.found += 1;
			else if (row.state === "tested-clear") kpi.clear += 1;
			else if (row.state === "na") kpi.na += 1;
			else if (row.state === "budget-stop") kpi.budget += 1;
			else if (row.state === "in-progress") kpi.progress += 1;
			else kpi.untested += 1;
			kpi.total += 1;
			return {
				key, id: item.id, label: item.label, hint: item.hint ?? "",
				state: row.state, stateLabel: STATE_LABEL[row.state],
				count: row.count, reasons: row.reasons,
				refs: redact ? [] : row.refs
			};
		});
		const summary = {
			total: items.length,
			found: items.filter((i) => i.state === "tested-found").length,
			lit: items.filter((i) => CELL_STATES.includes(i.state) || i.state === "in-progress").length,
			dark: items.filter((i) => i.state === "untested").length
		};
		return { id: cat.id, label: cat.label, desc: cat.desc, zone: cat.zone, items, summary };
	});
	kpi.coverage = pct(kpi.total - kpi.untested, kpi.total);

	const flags = list.flatMap((ch) => (Array.isArray(ch.flags) ? ch.flags : []));
	const attempts = list.reduce((n, ch) => n + (Array.isArray(ch.attempts) ? ch.attempts.length : 0), 0);
	const running = list.filter((ch) => ch.status === "running" || ch.status === "queued").length;
	const verified = flags.filter((f) => f && f.verified).length;
	const writeups = list.filter((ch) => ch.writeupPath || ch.reportPath || ch.writeup).length;
	const stageOf = (id, state, count, note) => ({ id, ...STAGES.find((s) => s.id === id), state, count, note });
	const stages = [
		stageOf("s1", list.length ? "done" : "pending", list.length, list.length ? "题板已有登记" : "等待题面登记"),
		stageOf("s2", running ? "active" : (attempts ? "done" : "pending"), attempts, running ? `${running} 题在解题循环` : `${attempts} 次尝试`),
		stageOf("s3", verified ? "done" : (flags.length ? "active" : "pending"), flags.length, `${verified} 条已验证 / ${flags.length} 条候选`),
		stageOf("s4", writeups ? "done" : "pending", writeups, writeups ? "复盘产物已生成" : "等待 Writeup / 报告")
	];

	const indexSource = Array.isArray(allChallenges) ? allChallenges : raw;
	const targetName = String(target ?? "").trim() || path.basename(String(workspace ?? "")) || "未登记目标";
	const targets = readonlyWorkspaceIndex(indexSource).map((row) => ({
		workspace: row.workspace, key: row.key, total: row.total, solved: row.solved,
		running: row.running, queued: row.queued, lastAt: row.lastAt,
		current: !!workspace && workspaceKey(row.workspace) === workspaceKey(workspace)
	}));

	return {
		ok: true,
		generatedAt: now,
		workspace,
		workspaceKey: workspaceKey(workspace),
		partitionKey: atlasPartitionKey(workspace, sessionId, targetName),
		readonly: redact === true,
		scope: redact ? "readonly-all" : "workspace",
		form: formId,
		target: targetName,
		title: "AttackAtlas · CTF 解题",
		subtitle: "ATTACK ATLAS · 题型模块 × 四态覆盖 × 按目标分账",
		kpi,
		stages,
		forms: FORMS,
		zones: ZONES,
		states: ATLAS_STATES.map((id) => ({ id, label: STATE_LABEL[id], short: STATE_SHORT[id] })),
		columns,
		targets,
		challenges: list.length,
		config: config ?? null,
		note: redact
			? "跨会话聚合视图只读：格子仅由本工作区事实推导，其他工作区只给统计索引，不合并明细。"
			: "格子由题目事实推导；双击格子生成派单指令。派单写入一律走本工作区门禁。"
	};
}

/** 双击派单：生成可复制到当前会话的作战指令（本函数不写任何状态）。 */
export function atlasDispatchPrompt({ column, item, target = "", workspace = "" } = {}) {
	const cat = CATEGORIES.find((c) => c.id === column) ?? null;
	const cell = cat?.items.find((i) => i.id === item) ?? null;
	if (!cat || !cell) return "";
	const lines = [
		`[AttackAtlas 派单] ${cat.label} / ${cell.label}`,
		`目标锚定：${target || "当前工作区"}`,
		`工作区：${workspace || "当前会话 cwd"}`,
		`格子：${cat.id}/${cell.id}`,
		`知识关联：${cell.hint || "按题面特征路由"}`,
		"",
		"请在本工作区内按 CTF 解题操典推进：题面登记 → 模块路由 → 解题循环 → flag 验证 → 复盘收口。",
		"约束：只以平台回显或本地 check 器验证的 flag 为准；不猜、不伪造；完成后回写本题覆盖状态。",
		"禁止跨工作区读取或写入题目数据。"
	];
	return lines.join("\n");
}
