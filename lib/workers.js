// lib/workers.js —— 题会话内 worker 派发的纯函数层（无 IO、无宿主依赖）
//
// 执行模型：
//   主会话（用户）→ 题会话（每题一个，cwd = 题目录）→ worker 子智能体（同一题目录，并行子任务）
//   worker 不得继续派生 worker（防止无限递归与费用失控）；所有 worker 只允许操作同一道题。
//
// 本模块只做数据归一化、提示词与权限判定；真正的 startActivation 由 lib/index.js 接线。

export const WORKER_ROLES = ["recon", "solver", "exploit", "verify", "review"];
/** 角色纪律：让异构 worker 各守其职，避免全员重复同一动作。 */
export const WORKER_ROLE_GUIDES = {
	recon: "情报/分诊：只做只读侦察与附件识别，产出目标面、文件类型、协议/版本、可疑线索到 notes.md；不做爆破、不猜 flag。",
	solver: "主攻解题：围绕指定方向提出可证伪假设并做最小验证；把有效事实/死路写入共享图谱，不重复他人活跃方向。",
	exploit: "利用/复现：把已验证假设做成最小可复现脚本或命令，输出必须可重跑并留存产物路径。",
	verify: "独立复核：不轻信他人结论，自己重跑/重算 flag 或关键结论，给出复现命令与输出；不成立就明确否定。",
	review: "结论审查：检查证据是否闭环（题面约束/脚本/输出一致）、是否存在误判或遗漏，提出下一步建议。"
};
export function buildRoleGuide(role) {
	return WORKER_ROLE_GUIDES[WORKER_ROLES.includes(role) ? role : "solver"];
}
export const WORKER_STATUS = ["running", "done", "failed", "timeout", "aborted"];
export const DEFAULT_WORKER_CONCURRENCY = 2;
export const DEFAULT_WORKER_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_WORKER_MAX_TASKS = 4;

function isPlainObject(value) {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
function num(value) { return Number(value) || 0; }
function clip(value, max) {
	const text = String(value ?? "");
	return text.length > max ? text.slice(0, max) : text;
}

/** worker 记录归一化：落盘前统一字段，避免旧数据/半写入破坏读路径。 */
export function normalizeWorker(raw) {
	if (!isPlainObject(raw)) return null;
	const status = WORKER_STATUS.includes(raw.status) ? raw.status : "failed";
	return {
		n: Math.max(1, Math.floor(num(raw.n) || 1)),
		id: String(raw.id ?? ""),
		sessionId: String(raw.sessionId ?? ""),
		task: clip(raw.task, 1200),
		role: WORKER_ROLES.includes(raw.role) ? raw.role : "solver",
		status,
		startedAt: num(raw.startedAt) || 0,
		endedAt: num(raw.endedAt) || 0,
		summary: clip(raw.summary, 2000),
		outputPath: String(raw.outputPath ?? ""),
		error: clip(raw.error, 500)
	};
}

export function normalizeWorkers(list) {
	if (!Array.isArray(list)) return [];
	return list.map(normalizeWorker).filter(Boolean).slice(0, 50);
}

/**
 * 派发权限判定。只有「题会话本身」可以派生 worker；worker 不得递归派生。
 * @param {object} challenge
 * @param {string} sessionId 当前调用工具的子会话 id
 * @param {Set<string>|Array<string>} workerSessions 已知 worker 会话 id
 * @param {number} activeWorkers 当前正在运行的 worker 数
 * @param {number} concurrency 并发上限
 */
export function canDispatchWorker(challenge, sessionId, workerSessions = new Set(), activeWorkers = 0, concurrency = DEFAULT_WORKER_CONCURRENCY) {
	if (!isPlainObject(challenge)) return { ok: false, reason: "无法定位当前题目" };
	const sid = String(sessionId ?? "").trim();
	if (!sid) return { ok: false, reason: "无法解析当前题会话 id" };
	const workers = workerSessions instanceof Set ? workerSessions : new Set(workerSessions.map(String));
	if (workers.has(sid)) return { ok: false, reason: "worker 子智能体不能再派生 worker（防止无限递归）" };
	// 兼容旧数据：题会话 id 未登记时，当前解题子会话视为题会话并即时登记。
	const owner = String(challenge.sessionId ?? "").trim();
	if (owner && owner !== sid) {
		return { ok: false, reason: `只有本题会话（${owner}）可以派发 worker` };
	}
	const cap = Math.max(1, Math.floor(num(concurrency) || DEFAULT_WORKER_CONCURRENCY));
	if (num(activeWorkers) >= cap) {
		return { ok: false, reason: `并发上限已满（${num(activeWorkers)}/${cap}）；请等待已有 worker 完成` };
	}
	return { ok: true };
}

/** 单次调用的任务数量与内容归一化。 */
export function normalizeWorkerTasks(tasks, maxTasks = DEFAULT_WORKER_MAX_TASKS) {
	const raw = Array.isArray(tasks) ? tasks : [tasks];
	const cap = Math.max(1, Math.min(8, Math.floor(num(maxTasks) || DEFAULT_WORKER_MAX_TASKS)));
	const out = [];
	for (const item of raw) {
		if (out.length >= cap) break;
		if (!isPlainObject(item) && typeof item !== "string") continue;
		const task = typeof item === "string" ? item : String(item.task ?? "");
		const text = task.trim();
		if (!text) continue;
		out.push({
			task: text.slice(0, 1200),
			role: WORKER_ROLES.includes(item?.role) ? item.role : "solver",
			label: clip(item?.label || text.slice(0, 40), 80)
		});
	}
	return out;
}

/** worker 提示词：单一子任务、同题目录、禁止再派生、结果写盘（纯文本，参数由调用方注入）。 */
export function buildWorkerPrompt({ challenge = {}, task = "", role = "solver", n = 1, outputPath = "", graphDigest = "" } = {}) {
	const ch = isPlainObject(challenge) ? challenge : {};
	const lines = [
		"# CTF 并行 worker：单一子任务",
		"",
		`题目：${String(ch.title ?? "未命名题目")}`,
		`题 id：${String(ch.id ?? "")}`,
		`模块：${String(ch.category ?? "未分类")}`,
		`目标：${String(ch.target ?? "题面内说明")}`,
		`题目录：${String(ch.dir ?? "<题目录>")}`,
		"",
		`## 你的唯一任务（第 ${Math.max(1, Math.floor(num(n) || 1))} 号 worker / 角色 ${role}）`,
		String(task || "未完成指定").trim(),
		"",
		`角色纪律（${role}）：${buildRoleGuide(role)}`,
		"",
		"## 硬约束",
		"- 只做上述子任务，不要尝试独立完成整题，也不要与其他 worker 重复同一路径。",
		"- **禁止调用 `ctf_spawn_worker`**：worker 不得再派生子智能体。",
		"- 只在当前题目录内读写文件；不得访问其他题目的目录或工作区。",
		"- 不得猜测或伪造 flag；任何结论都要给出可复现命令与独立验证。",
		"- 把发现写入 `notes.md`（追加，不覆盖他人内容）；详细结果写入 " + (outputPath || `workers/${n}.md`),
		"- 共享解题图谱：开工前先 `ctf_graph_query` 看别人在试什么；开始一个方向先 `ctf_graph_post`（type=intent）占租约，避免重复；结束后 `ctf_graph_release`。",
		"- 最后返回简明摘要：已做什么、关键发现、失败路径、下一步建议、是否发现可验证 flag（值只在验证后给出）。",
		"",
		...(graphDigest ? [String(graphDigest), ""] : []),
		"## 题面",
		String(ch.statement ?? "").trim().slice(0, 6000) || "（题面为空，以题目目录内文件为准）"
	];
	return `${lines.join("\n")}\n`;
}

/** 题会话 prompt 的 swarm 段：仅 workerMode=on 时由 buildAttemptPrompt 注入。 */
export function buildSwarmSection(config = {}) {
	const cfg = isPlainObject(config) ? config : {};
	const concurrency = Math.max(1, Math.floor(num(cfg.workerConcurrency) || DEFAULT_WORKER_CONCURRENCY));
	const timeoutMin = Math.round((num(cfg.workerTimeoutMs) || DEFAULT_WORKER_TIMEOUT_MS) / 60000);
	return [
		"## 6b. 并行 worker（本题会话）",
		"",
		"本会话是这道题的专属会话，可以在会话内调用 `ctf_spawn_worker` 并行派发多个 worker 子智能体加快解题。",
		`- 一次可提交多个互不重叠的子任务（如 Web 侦察 / 附件分析 / 加密识别 / 独立复核）；当前上限 ${concurrency} 个并发，单个 worker 超时 ${timeoutMin} 分钟。`,
		"- 每个 worker 只做一件事、共用本题目录，结果由它写入 `workers/` 并回报摘要；**你负责汇总、独立验证并调用 `ctf_flag_record`**。",
		"- worker 不得再派生 worker；不要把整题原样丢给一个 worker，拆成互补的子任务才有收益。",
		"- 共享解题图谱：派发前用 `ctf_graph_post` 登记 route/intent；worker 开工前会读图谱摘要，避免重复方向；worker 的结果用 `ctf_graph_post` 落 fact 并把已判死的路径标 dead。",
		"- DSH 原生子智能体：宿主还暴露 `subagent` / `subagent_fork` / `workflow` / `ralph`（见 ctf-orchestration 技能）；需要面板可见、受并发/超时约束的结构化并行优先用 `ctf_spawn_worker`，开放式换角度或独立复核可用原生 `subagent`（结论同样必须独立验证后再 `ctf_flag_record`）。",
		"- 派发前先写下自己的判断与任务分工；worker 的结论同样是待验证材料，不能直接采信。",
		""
	].join("\n");
}

/** 汇总 worker 结果，供题会话与面板展示；不输出完整 payload，避免 prompt 膨胀。 */
export function summarizeWorkers(workers) {
	const list = normalizeWorkers(workers);
	const byStatus = {};
	for (const status of WORKER_STATUS) byStatus[status] = 0;
	for (const worker of list) byStatus[worker.status] += 1;
	return {
		total: list.length,
		active: byStatus.running,
		byStatus,
		rows: list.map((worker) => ({
			n: worker.n, id: worker.id, role: worker.role, status: worker.status,
			task: worker.task.slice(0, 120),
			summary: worker.summary.slice(0, 320),
			outputPath: worker.outputPath,
			error: worker.error
		}))
	};
}

export default {
	WORKER_ROLES, WORKER_ROLE_GUIDES, WORKER_STATUS, normalizeWorker, normalizeWorkers, canDispatchWorker,
	normalizeWorkerTasks, buildWorkerPrompt, buildRoleGuide, buildSwarmSection, summarizeWorkers
};
