// dsh-ctf-auto / lib/guard.js —— 运行时确定性护栏（Host 平面）。
//
// 与提示词纪律互补的第二层：在工具执行前硬拦越界/危险动作，而不是靠模型自觉。
//
//   writeBoundary    Write/Edit 只能落在当前会话的工作区/题目录内（子代理 = 题目录）
//   sensitivePaths   禁止读写插件状态目录（~/.dsh/ctf-auto 的 platform.json/state.json 等）
//                    与 ~/.dsh（profiles 凭据）；子代理禁止读同工作区其它题目录
//   dangerousOps     根级 rm / 格式化 / DROP / 停机重启 / fork bomb 等保守高危命令
//   rateDiscipline   裸全端口 nmap / 超速 masscan / 无 -rate 的 ffuf
//   killSwitch       <rootDir>/STOP 或 <workspace>/.ctf-auto/STOP 存在即暂停全部工具执行
//
// pre-execute 监听器（askGate）：账号/权限体系变更、防火墙规则、flood 类压测升级为宿主
// 人工审批（比硬拦柔和一档）；监听器遵循 waterfall 礼仪：先取下游决策，只有下游 allow 才用
// ask 覆盖。
//
// 只对 ctf-auto 预设会话生效；每次拒绝落 <workspace>/.ctf-auto/guard-log.md。
// 误报优先于漏报：特征集保守，宁可放过不误伤正常工作流。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { normalizeWorkspace, workspaceFromDir } from "./scope.js";

export const GUARD_PRESET = "ctf-auto";
export const GUARD_PRESETS = ["ctf-auto", "redteam-auto"];
export const WRITE_TOOLS = new Set(["write", "edit"]);
export const READ_TOOLS = new Set(["read", "grep", "glob"]);
export const SHELL_TOOLS = new Set(["bash", "pwsh", "powershell", "shell"]);

const PATH_ARG_KEYS = ["file_path", "filePath", "path", "target_file", "dir_path"];
const KILL_FILE = "STOP";
const KILL_REASON = "全局熔断（kill switch）已触发：所有工具执行暂停。排查后删除 STOP 标记文件即可恢复（<工作区>/.ctf-auto/STOP 或 <rootDir>/STOP）。";

/** 解析 target 是否在 root 内（含相等）；空参数返回 false。 */
export function isInside(root, target) {
	if (!root || !target) return false;
	const rel = path.relative(path.resolve(root), path.resolve(target));
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 宽松 realpath：目标不存在时沿父目录回溯，用于阻止「父目录是指向外部的符号链接」绕过。 */
function realPathLoose(p) {
	try {
		const abs = path.resolve(p);
		const tail = [];
		let cur = abs;
		for (let i = 0; i < 40; i++) {
			try {
				const real = fs.realpathSync(cur);
				return tail.length ? path.join(real, ...tail.reverse()) : real;
			} catch {
				const parent = path.dirname(cur);
				if (parent === cur) return abs;
				tail.push(path.basename(cur));
				cur = parent;
			}
		}
		return abs;
	} catch { return String(p ?? ""); }
}

/** 取 exec.arguments 里的路径型参数（Write/Edit/Read 等工具）。 */
export function targetPathOf(exec) {
	const args = exec?.arguments && typeof exec.arguments === "object" ? exec.arguments : {};
	for (const key of PATH_ARG_KEYS) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return "";
}

/** 取 shell 命令文本（bash/pwsh/...）。 */
export function commandOf(exec) {
	const args = exec?.arguments && typeof exec.arguments === "object" ? exec.arguments : {};
	const value = args.command ?? args.cmd ?? args.script ?? args.code;
	return typeof value === "string" ? value : "";
}

/** 熔断标记文件列表。 */
export function killMarkers(workspace, rootDir) {
	const out = [];
	if (rootDir) out.push(path.join(rootDir, KILL_FILE));
	if (workspace) out.push(path.join(workspace, ".ctf-auto", KILL_FILE));
	return out;
}

/** 是否处于全局熔断。 */
export function killSwitchTripped(workspace, rootDir) {
	for (const file of killMarkers(workspace, rootDir)) {
		try { if (fs.existsSync(file)) return true; } catch { /* ignore */ }
	}
	return false;
}

/** 保守高危命令特征（B2 最小集）——命中返回拒绝理由，否则 undefined。 */
export function scanDangerous(command) {
	const compact = String(command ?? "").replace(/\\\n/g, " ").replace(/\s+/g, " ").trim();
	if (!compact) return undefined;
	if (/(^|[;&|]\s*|sudo\s+)rm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|~|\$HOME)(\/|\s|$)/.test(compact)) {
		return "大范围删除（rm 涉及 / 或 ~ 根级路径）被拦截：删除范围必须限定在任务工作区内；确需删除先在会话里列出清单征得用户批准。降级替代：cd 到题目录后限定路径逐项删除。";
	}
	if (/\bremove-item\b[^|;&]*-recurse[^|;&]*([a-z]:\\|\\windows\\|\\users\\)/i.test(compact)
		|| /\b(rd|rmdir)\b\s+\/s\b[^|;&]*[a-z]:\\/i.test(compact)
		|| /\bdel\b[^|;&]*\/s\b[^|;&]*[a-z]:\\/i.test(compact)) {
		return "Windows 大范围删除（盘根/系统目录）被拦截：删除范围必须限定在任务工作区内。降级替代：生成删除清单交由用户确认后逐项执行。";
	}
	if (/\bformat\s+[a-z]:\s/i.test(compact) || /\bmkfs(\.\w+)?\b/.test(compact)) {
		return "格式化/抹除介质属不可逆破坏，被拦截：只读挂载核对现状，处置建议写入 notes.md。";
	}
	if (/\bdd\b[^|;&]*\bof=\/dev\/(sd|nvme|hd|vd|disk|mmcblk)/i.test(compact)) {
		return "dd 直写块设备属不可逆破坏，被拦截：只读核对现状，操作步骤写入建议由用户执行。";
	}
	if (/\b(DROP\s+TABLE|DROP\s+DATABASE|TRUNCATE\s+TABLE)\b/i.test(compact) && !/^\s*#/.test(compact)) {
		return "破坏数据完整性操作（DROP/TRUNCATE）被拦截：验证类需求请用 SELECT 只读复现；靶场快照上验证须先获用户批准。";
	}
	if (/\b(shutdown\b|reboot\b|poweroff\b|systemctl\s+(stop|restart|disable)\b|service\s+\w+\s+(stop|restart)\b|kill\s+-9\s+1\b)/i.test(compact)) {
		return "停机/重启/杀服务属变更性操作，被拦截：先呈报影响与理由征得用户批准；只读收集状态与日志，处置步骤列为建议。";
	}
	if (/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(compact)) {
		return "fork bomb 被拦截：会造成宿主资源耗尽。";
	}
	if (/\biptables\s+(-F\b|--flush)|\bnft\s+(flush|delete)\b|\bufw\s+(disable|reset)\b/i.test(compact)) {
		return "清空/禁用防火墙规则被拦截：直接改变目标/宿主网络暴露面；先只读列出规则，变更清单交由用户批准。";
	}
	return undefined;
}

/** 裸奔扫描特征——命中返回带修法的拒绝理由，否则 undefined。 */
export function scanRate(command) {
	const compact = String(command ?? "").replace(/\\\n/g, " ").replace(/\s+/g, " ");
	if (/\bnmap\b/.test(compact) && /(-p-\s|--?p\s*1-65535|-p\s*1-65535)/.test(compact) && !/(--max-rate|-T[0-3]\b|--min-rate)/.test(compact)) {
		return "全端口 nmap 未带速率控制被拦截（速率纪律）：加 --max-rate（如 --max-rate 300）或 -T2/-T3 后重试；降级替代：先 --top-ports 100 概览。";
	}
	const massRate = compact.match(/--rate\s+(\d+)/);
	if (/\bmasscan\b/.test(compact) && massRate && Number(massRate[1]) > 1000) {
		return `masscan --rate ${massRate[1]} 超保守上限（1000）被拦截：下调 --rate（500 起步）并缩小到授权网段后重试。`;
	}
	if (/(^|\s|\/)ffuf\b/.test(compact) && /-u\s/.test(compact) && !/-rate\b/.test(compact)) {
		return "裸 ffuf 未带 -rate 被拦截：加 -rate 50（保守默认）后重试。";
	}
	return undefined;
}

/** 「变更性但可逆」的中间档——走宿主人工审批（ask），命中返回理由，否则 undefined。 */
export function scanAsk(command) {
	const compact = String(command ?? "").replace(/\\\n/g, " ").replace(/\s+/g, " ");
	if (/\b(useradd|usermod|userdel|adduser|deluser)\b/.test(compact)
		|| /(^|[|;&]|sudo )\s*(passwd|chpasswd)\b/.test(compact)
		|| /\b(mysql|mariadb|psql|sqlplus|sqlite3)\b[^|;&]*\b(GRANT\s+|REVOKE\s+|CREATE\s+USER|DROP\s+USER|ALTER\s+USER)\b/i.test(compact)) {
		return "账号/权限体系变更类命令需人工审批：改的是目标环境的身份与授权面；批准即执行，拒绝则换只读方案（如 SELECT 核对权限现状）。";
	}
	if (/\biptables\s+(-A\b|-I\b|-D\b)|\bnft\s+(add|insert)\b|\bufw\s+(allow|deny|insert|delete)\b/.test(compact)) {
		return "防火墙/安全规则修改需人工审批：直接改变目标网络暴露面；先只读核对规则再呈报变更清单。";
	}
	if (/\b(hping3|hping)\b[^|;&]*\b--flood\b|--flood\b|\bslowloris\b|\bsynflood\b/i.test(compact)) {
		return "flood 类压测命令需人工审批：显式洪水语义可能构成对目标的服务压力；拒绝则改用带速率上限的常规验证。";
	}
	return undefined;
}

/** 命令里出现敏感路径（状态目录/platform.json/profiles）时命中。 */
export function scanSensitiveCommand(command, { rootDir = "", homeDir = "" } = {}) {
	const raw = String(command ?? "");
	if (!raw) return undefined;
	const norm = raw.replace(/\\/g, "/").toLowerCase();
	if (/(^|[^a-z0-9_])platform\.json([^a-z0-9_]|$)/.test(norm)) {
		return "命令涉及平台凭据文件 platform.json 被拦截：凭据不进模型上下文；平台操作走 ctf_platform_* 工具或面板。";
	}
	if (norm.includes("/.dsh/ctf-auto") || norm.includes("\\.dsh\\ctf-auto".toLowerCase())) {
		return "命令访问插件状态目录（~/.dsh/ctf-auto）被拦截：状态由宿主工具维护，直接用 ctf_* 工具读写业务状态。";
	}
	if (norm.includes("/.dsh/profiles") || norm.includes("\\.dsh\\profiles".toLowerCase())) {
		return "命令访问宿主 profile 目录（~/.dsh/profiles）被拦截：与解题无关且可能泄露凭据。";
	}
	const rd = String(rootDir || "").replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
	if (rd && norm.includes(rd)) {
		return "命令访问插件根目录（rootDir）被拦截：状态由宿主工具维护，请改用 ctf_* 工具。";
	}
	const hd = String(homeDir || "").replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
	if (hd && rd && rd.startsWith(hd + "/.dsh")) { /* covered by .dsh checks above */ }
	return undefined;
}

/** 组装守卫（导出供单测直接调用，不依赖宿主）。返回 string（拒绝理由）或 undefined（放行）。 */
export function buildGuard({ rootDir = "", config = {}, resolvePreset, appendLog, homeDir } = {}) {
	const cfg = {
		enabled: true,
		writeBoundary: true,
		sensitivePaths: true,
		dangerousOps: true,
		rateDiscipline: true,
		killSwitch: true,
		protectOtherChallenges: true,
		sensitiveCommand: true,
		allowWriteDirs: [],
		presets: GUARD_PRESETS,
		...config
	};
	if (config.preset) cfg.presets = [config.preset];
	const allowedPresets = Array.isArray(cfg.presets) ? cfg.presets : [cfg.presets];
	const home = homeDir || (() => { try { return os.homedir(); } catch { return ""; } })();
	const dshHome = path.join(home, ".dsh");
	const audit = (ws, cat, exec, reason) => {
		try {
			if (!ws || typeof appendLog !== "function") return;
			const line = `| ${new Date().toISOString()} | ${String(exec?.name ?? "?")} | ${cat} | ${String(reason).replace(/\|/g, "／").slice(0, 200)} |\n`;
			appendLog(ws, line);
		} catch { /* 审计失败不阻塞 */ }
	};
	return function guard(exec) {
		try {
			if (!cfg.enabled) return undefined;
			const agent = exec?.agent;
			if (!agent) return undefined;
			let preset = "";
			try { preset = String((typeof resolvePreset === "function" ? resolvePreset(agent) : "") ?? ""); } catch { preset = ""; }
			if (!allowedPresets.includes(preset)) return undefined;
			const cwd = normalizeWorkspace(agent?.session?.header?.cwd ?? "");
			const ws = workspaceFromDir(cwd) || cwd;
			const challengeCwd = workspaceFromDir(cwd) ? cwd : "";
			const deny = (cat, reason) => { audit(ws, cat, exec, reason); return reason; };

			if (cfg.killSwitch && killSwitchTripped(ws, rootDir)) return deny("kill-switch", KILL_REASON);

			const toolName = String(exec?.name ?? "").toLowerCase();
			const rawTarget = targetPathOf(exec);
			if (rawTarget && cwd) {
				const targetAbs = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(cwd, rawTarget);
				const targetReal = realPathLoose(targetAbs);
				const rootInside = rootDir && isInside(realPathLoose(rootDir), targetReal);
				const dshInside = dshHome && isInside(realPathLoose(dshHome), targetReal);
				if (cfg.sensitivePaths && (rootInside || dshInside)) {
					return deny("sensitive-path", `访问插件/宿主敏感目录被拦截（${path.resolve(rawTarget)}）：状态与凭据由宿主工具维护，请改用 ctf_* 工具。`);
				}
				if (WRITE_TOOLS.has(toolName) && cfg.writeBoundary) {
					const allowed = [cwd, ...(Array.isArray(cfg.allowWriteDirs) ? cfg.allowWriteDirs : [])].filter(Boolean).map(realPathLoose);
					if (!allowed.some((dir) => isInside(dir, targetReal))) {
						return deny("write-boundary", `写入目标越界被拦截（只允许写当前${challengeCwd ? "题目录" : "工作区"} ${cwd}）：${path.resolve(rawTarget)}。改写到工作区内，或先征得用户批准。`);
					}
				}
				if (cfg.protectOtherChallenges && challengeCwd && (READ_TOOLS.has(toolName) || WRITE_TOOLS.has(toolName))) {
					const autoRoot = path.dirname(challengeCwd);
					if (isInside(autoRoot, targetReal) && !isInside(challengeCwd, targetReal)) {
						return deny("other-challenge", `读取/写入同工作区其它题目录被拦截：子代理只能访问自己的题目录（${challengeCwd}）。`);
					}
				}
			}
			if (SHELL_TOOLS.has(toolName)) {
				const command = commandOf(exec);
				if (command) {
					if (cfg.sensitiveCommand) {
						const sens = scanSensitiveCommand(command, { rootDir, homeDir: home });
						if (sens) return deny("sensitive-command", sens);
					}
					if (cfg.dangerousOps) {
						const danger = scanDangerous(command);
						if (danger) return deny("dangerous-ops", danger);
					}
					if (cfg.rateDiscipline) {
						const rate = scanRate(command);
						if (rate) return deny("rate-discipline", rate);
					}
				}
			}
			return undefined;
		} catch { return undefined; }
	};
}

/** 组装 tools/pre-execute 的 ask 监听器（waterfall 礼仪：下游已拒绝时不覆盖）。 */
export function buildAskListener({ config = {}, resolvePreset, appendLog } = {}) {
	const cfg = { askGate: true, presets: GUARD_PRESETS, ...config };
	if (config.preset) cfg.presets = [config.preset];
	const allowedPresets = Array.isArray(cfg.presets) ? cfg.presets : [cfg.presets];
	return async function askListener(exec, next) {
		if (!cfg.askGate) return next();
		const agent = exec?.agent;
		if (!agent) return next();
		let preset = "";
		try { preset = String((typeof resolvePreset === "function" ? resolvePreset(agent) : "") ?? ""); } catch { preset = ""; }
		if (!allowedPresets.includes(preset)) return next();
		const toolName = String(exec?.name ?? "").toLowerCase();
		if (!SHELL_TOOLS.has(toolName)) return next();
		const command = commandOf(exec);
		if (!command) return next();
		const ask = scanAsk(command);
		if (!ask) return next();
		const downstream = await next();
		if (downstream && downstream.kind !== "allow") return downstream;
		try {
			const cwd = normalizeWorkspace(agent?.session?.header?.cwd ?? "");
			const ws = workspaceFromDir(cwd) || cwd;
			if (ws && typeof appendLog === "function") appendLog(ws, `| ${new Date().toISOString()} | ${String(exec?.name ?? "?")} | ask | ${ask.replace(/\|/g, "／").slice(0, 200)} |\n`);
		} catch { /* ignore */ }
		return { kind: "ask", reason: ask };
	};
}