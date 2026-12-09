// plugins/dsh-ctf-console —— 作战大屏只读扩展（宿主平面）
//
// 设计要点：
//   * 只读：不注册写工具、不修改主插件状态库、不写题目目录。
//   * 隔离：工作区未解析时拒绝返回全量明细；跨工作区只给统计索引且 flag 脱敏。
//   * 解耦：自包含聚合逻辑，可直接读取主插件 state.json，不需要同进程调用主插件 API。

import os from "node:os";
import path from "node:path";
import {
	readState, buildSnapshot, buildScopeReport, workspaceIndex,
	normalizeWorkspace, workspaceFromDir
} from "./snapshot.js";

const ROUTE = "/dsh-ctf-console";
const str = (description) => ({ type: "string", description });

function tool({ name, description, parameters, execute }) {
	return {
		name,
		description,
		parameters: { type: "object", properties: parameters ?? {}, required: [], additionalProperties: false },
		output: {
			schema: { type: "object", additionalProperties: true },
			render: (_args, value) => JSON.stringify(value ?? {})
		},
		async execute(args, exec) { return execute(args ?? {}, exec); }
	};
}

function workspaceOfExec(exec) {
	try {
		const cwd = normalizeWorkspace(exec?.agent?.session?.header?.cwd ?? "");
		return workspaceFromDir(cwd) || cwd;
	} catch { return ""; }
}

export function apply(ctx, config = {}) {
	const cfg = { statePath: "", defaultRange: "all", ...(config ?? {}) };
	const statePath = cfg.statePath ? path.resolve(String(cfg.statePath)) : path.join(os.homedir(), ".dsh", "ctf-auto", "state.json");
	const load = () => readState(statePath);

	const tools = [
		tool({
			name: "ctf_console_snapshot",
			description: "读取 CTF 作战大屏只读快照：KPI、模块分布、调度队列、事件流与脱敏 flag 台账。默认只返回当前会话工作区的数据；scope=all 为跨工作区只读聚合。",
			parameters: {
				workspace: str("工作区绝对路径；留空时从当前会话 cwd 推断"),
				range: str("时间范围：24h / 7d / 30d / all"),
				scope: str("workspace（默认，严格本区）| all（只读聚合，flag 脱敏）")
			},
			execute(args, exec) {
				return buildSnapshot(load(), {
					workspace: args.workspace || workspaceOfExec(exec),
					range: args.range || cfg.defaultRange,
					scope: args.scope || "workspace"
				});
			}
		}),
		tool({
			name: "ctf_console_workspaces",
			description: "列出所有工作区的只读统计索引（题数/已解/活跃/最近时间），不含任何题目明细；用于确认不同工作区互不串扰。",
			parameters: {},
			execute() {
				const state = load();
				return {
					ok: true, readonly: true, statePath,
					diagnostic: state.diagnostic,
					workspaces: workspaceIndex(state.challenges)
				};
			}
		}),
		tool({
			name: "ctf_console_scope_check",
			description: "工作区隔离自检：本区/其他区/无归属题目计数与四项策略检查；只读，不改变任何状态。",
			parameters: { workspace: str("工作区绝对路径；留空时从当前会话 cwd 推断") },
			execute(args, exec) {
				return buildScopeReport(load(), args.workspace || workspaceOfExec(exec));
			}
		})
	];

	ctx.effect(() => {
		for (const item of tools) ctx.tools.register(item);
		return () => {};
	}, "dsh-ctf-console: tools");

	ctx.effect(() => ctx.webServer.register({
		kind: "prefix",
		path: ROUTE,
		handler: async (req, res) => {
			const send = (code, body) => {
				res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
				res.end(JSON.stringify(body));
			};
			if (req.method !== "GET") return send(405, { ok: false, error: "只读端点仅支持 GET" });
			let url;
			try { url = new URL(req.url, "http://localhost"); } catch { return send(400, { ok: false, error: "bad request" }); }
			const sub = url.pathname.slice(ROUTE.length).replace(/^\/+/, "");
			const workspace = url.searchParams.get("workspace") ?? "";
			const range = url.searchParams.get("range") ?? cfg.defaultRange;
			const scope = url.searchParams.get("scope") ?? "workspace";
			const state = load();
			if (sub === "" || sub === "health") {
				return send(200, { ok: true, readonly: true, statePath, writeTools: 0, tools: tools.map((t) => t.name) });
			}
			if (sub === "snapshot") return send(200, buildSnapshot(state, { workspace, range, scope }));
			if (sub === "workspaces") return send(200, { ok: true, readonly: true, diagnostic: state.diagnostic, workspaces: workspaceIndex(state.challenges) });
			if (sub === "scope") return send(200, buildScopeReport(state, workspace));
			return send(404, { ok: false, error: "unknown endpoint" });
		}
	}), "dsh-ctf-console: web");
}

export const TOOL_NAMES = ["ctf_console_snapshot", "ctf_console_workspaces", "ctf_console_scope_check"];
export default apply;
