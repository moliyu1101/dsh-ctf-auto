import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { apply } from "../../lib/index.js";

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor(predicate, label = "condition", timeoutMs = 4000) {
	const started = Date.now();
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() - started > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
		await sleep(15);
	}
}

/**
 * DSH 0.2.2-rc.5 形态的最小宿主：
 * - agents 只有 get()/list()（没有 roots()）
 * - subagents 只有 startActivation/getProvider（没有 list()，注册表是内部 Map）
 * - sendMessage 的 options.signal 必填（manager 里直接 options.signal.throwIfAborted()）
 * - startActivation 的 spec 是平铺字段：provider/label/prompt/parent/cwd/agentPreset/signal/delivery
 */
function makeRc5Host(t, options = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-rc5-root-"));
	const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-rc5-ws-"));
	const tools = new Map();
	const disposers = [];
	const calls = [];
	const sent = [];
	let counter = 0;

	const rootAgent = { id: "root-1", session: { header: { id: "root-1", cwd: ws, createdAt: Date.now() } } };
	const childAgent = { id: "child-1", session: { header: { id: "child-1", cwd: ws, origin: "subagent", createdAt: Date.now() } } };
	const live = new Map([[rootAgent.id, rootAgent], [childAgent.id, childAgent]]);
	const agents = {
		get(id) { return live.get(String(id)); },
		list() { return [...live.values()]; }
	};

	const providers = new Map([["spawn", { name: "spawn" }], ["fork", { name: "fork" }]]);
	const subagents = {
		startActivation(spec) {
			calls.push(spec);
			counter += 1;
			const childId = `sess-${counter}`;
			const result = options.pendingResult
				? new Promise(() => {})
				: Promise.resolve({ stopReason: "completed", output: [{ type: "text", text: `worker ${childId} done` }] });
			return Promise.resolve({ childId, result });
		},
		interrupt() {},
		getProvider(name) { return providers.get(name); },
		providers,
		sendMessage(sender, target, content, sendOptions) {
			// 模拟 rc.5 manager：没有 signal 直接 TypeError
			sendOptions.signal.throwIfAborted();
			sent.push({ sender, target, content });
			return Promise.resolve("msg-1");
		}
	};
	const agentPresets = {
		register() { return Promise.resolve(() => {}); },
		resolve() { return Promise.resolve({}); },
		list() { return [{ id: "ctf-auto", name: "CTF 自动解题" }]; },
		composedPreset() { return ""; }
	};
	const ctx = {
		effect(fn) {
			const dispose = fn();
			if (typeof dispose === "function") disposers.push(dispose);
		},
		webServer: { register() { return () => {}; } },
		tools: { register(tool) { tools.set(tool.name, tool); } },
		get(name) {
			if (name === "agents") return agents;
			if (name === "subagents") return subagents;
			if (name === "agentPresets") return agentPresets;
			return undefined;
		}
	};
	apply(ctx, { rootDir: root, solverPreset: "ctf-auto", timeoutMs: 600000, ...(options.config ?? {}) });
	t.after(() => {
		for (const dispose of disposers.reverse()) {
			try { dispose(); } catch { /* ignore */ }
		}
	});
	const exec = { agent: rootAgent, sessionId: rootAgent.id };
	return { root, ws, tools, calls, sent, rootAgent, childAgent, exec };
}

test("rc.5 宿主形态：providers 与活跃 root 会话可读出（无 roots()/list()）", async (t) => {
	const host = makeRc5Host(t);
	const doctor = host.tools.get("ctf_solve_doctor");
	assert.ok(doctor, "缺 ctf_solve_doctor");
	const res = await doctor.execute({}, host.exec);
	assert.equal(res.ok, true, JSON.stringify(res));
	assert.deepEqual(res.data.subagents.providers, ["spawn", "fork"], "应从注册表 Map 读出 provider 列表");
	const ids = (res.data.sessions ?? []).map((s) => s.id);
	assert.deepEqual(ids, ["root-1"], "活跃会话只应列 live root，subagent 子会话应被过滤");
});

test("rc.5 宿主形态：startActivation 平铺 spec（parent/prompt/signal 必填，无嵌套 request）", async (t) => {
	const host = makeRc5Host(t);
	const started = await host.tools.get("ctf_solve_start").execute({ title: "A", statement: "题面 A" }, host.exec);
	assert.equal(started.ok, true, JSON.stringify(started));
	const spec = await waitFor(() => host.calls[0], "startActivation 被调用");
	assert.equal(spec.provider, "spawn");
	assert.ok(spec.label, "label 必填");
	assert.equal(spec.parent, host.rootAgent, "parent 必须是 live root Agent 本体");
	assert.equal(spec.cwd, started.dir, "cwd 指向题目录");
	assert.equal(spec.delivery, "parent");
	assert.equal(spec.agentPreset, "ctf-auto");
	assert.ok(Array.isArray(spec.prompt) && spec.prompt[0]?.type === "text", "prompt 必须是 ContentBlock[]");
	assert.ok(spec.signal && typeof spec.signal.addEventListener === "function", "signal 必填（AbortSignal）");
	assert.equal(spec.request, undefined, "rc.5 不接受嵌套 request（旧形态会让宿主读 spec.parent.id 直接崩）");
});

test("rc.5 宿主形态：wrapup 注入收尾消息时 sendMessage 带 options.signal", async (t) => {
	const host = makeRc5Host(t, { pendingResult: true, config: { timeoutMs: 400, wrapupRatio: 0.5, wrapupGraceMs: 0 } });
	const started = await host.tools.get("ctf_solve_start").execute({ title: "B", statement: "题面 B" }, host.exec);
	assert.equal(started.ok, true, JSON.stringify(started));
	await waitFor(() => host.calls[0], "startActivation 被调用");
	await waitFor(() => host.sent.length > 0, "wrapup 收尾消息应在预算过半后注入");
	assert.equal(host.sent[0].sender, host.rootAgent);
	assert.match(host.sent[0].content[0].text, /收尾|wrapup|结束|总结/i);
	try { host.tools.get("ctf_solve_stop").execute({ id: started.id }, host.exec); } catch { /* ignore */ }
});
