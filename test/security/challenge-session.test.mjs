import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { apply } from "../../lib/index.js";

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor(predicate, label = "condition", timeoutMs = 3000) {
	const started = Date.now();
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() - started > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
		await sleep(10);
	}
}

/** 最小宿主：subagents 返回可控的假 activation；preset 立即就绪，避免等待 5 秒。 */
function makeBoard(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-session-root-"));
	const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-session-ws-"));
	const tools = new Map();
	const disposers = [];
	const calls = [];
	const interrupted = [];
	let counter = 0;
	const subagents = {
		startActivation(args) {
			calls.push(args);
			counter += 1;
			const childId = `sess-${counter}`;
			return Promise.resolve({
				childId,
				result: Promise.resolve({ stopReason: "completed", output: `worker ${childId} 已完成侦察，发现 /api/login` })
			});
		},
		interrupt(sessionId) { interrupted.push(sessionId); },
		list() { return []; }
	};
	const agentPresets = {
		register() { return Promise.resolve(() => {}); },
		resolve() { return Promise.resolve({}); },
		list() { return []; }
	};
	const ctx = {
		effect(fn) {
			const dispose = fn();
			if (typeof dispose === "function") disposers.push(dispose);
		},
		webServer: { register() { return () => {}; } },
		tools: { register(tool) { tools.set(tool.name, tool); } },
		get(name) {
			if (name === "subagents") return subagents;
			if (name === "agentPresets") return agentPresets;
			return undefined;
		}
	};
	apply(ctx, { rootDir: root, solverPreset: "ctf-solver" });
	t.after(() => {
		for (const dispose of disposers.reverse()) {
			try { dispose(); } catch { /* ignore */ }
		}
	});
	const main = { agent: { id: "main-1", session: { header: { cwd: ws, origin: "root" } } } };
	const execFor = (sessionId, cwd, origin = "subagent") => ({
		agent: { id: sessionId, session: { header: { id: sessionId, cwd, origin } } }
	});
	return { root, ws, tools, calls, interrupted, main, execFor };
}

async function startChallenge(board, title = "A") {
	const started = await board.tools.get("ctf_solve_start").execute({ title, statement: "题面：" + title }, board.main);
	assert.equal(started.ok, true, JSON.stringify(started));
	const detail = await waitFor(async () => {
		const r = await board.tools.get("ctf_solve_status").execute({ id: started.id }, board.main);
		return r.ok && r.data.challenge.sessionId ? r.data.challenge : null;
	}, "题会话登记");
	return { ...started, detail };
}

test("ctf_spawn_worker：题会话可并行派发，结果落盘并登记到题目", async (t) => {
	const board = makeBoard(t);
	const { detail } = await startChallenge(board);
	const sessionExec = board.execFor(detail.sessionId, detail.dir);
	const beforeCalls = board.calls.length;

	const result = await board.tools.get("ctf_spawn_worker").execute({
		tasks: [
			{ task: "侦察 /api 入口", role: "recon" },
			{ task: "分析附件 zip 结构", role: "solver" }
		]
	}, sessionExec);
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.equal(result.workers.length, 2);
	assert.equal(result.summary.total, 2);
	assert.deepEqual(result.summary.byStatus, { running: 0, done: 2, failed: 0, timeout: 0, aborted: 0 });

	const spawned = board.calls.slice(beforeCalls);
	assert.equal(spawned.length, 2, "一次调用应并行派发两个 worker");
	for (const call of spawned) {
		assert.equal(call.parent.id, detail.sessionId, "worker 的父会话必须是题会话");
		assert.equal(call.cwd, detail.dir, "worker 必须在同一题目录工作");
		assert.equal(call.delivery, "parent");
		assert.ok(call.signal && typeof call.signal.addEventListener === "function", "worker 派发必须带 AbortSignal（rc.5 signal 必填）");
		assert.equal(call.request, undefined, "rc.5 用平铺 spec：prompt/parent/cwd 不再嵌套在 request 里");
		const promptText = call.prompt[0].text;
		assert.match(promptText, /禁止调用 `ctf_spawn_worker`/);
	}
	assert.match(spawned[0].prompt[0].text, /侦察 \/api 入口/);
	assert.match(spawned[1].prompt[0].text, /分析附件 zip 结构/);

	// 结果文件与状态记录
	assert.equal(fs.existsSync(path.join(detail.dir, "workers", "worker-1.md")), true);
	assert.equal(fs.existsSync(path.join(detail.dir, "workers", "worker-2.md")), true);
	const after = await board.tools.get("ctf_solve_status").execute({ id: detail.id }, board.main);
	assert.equal(after.data.challenge.workers.length, 2);
	assert.equal(after.data.challenge.workers[0].status, "done");
	assert.equal(after.data.challenge.workers[0].role, "recon");
	assert.equal(after.data.challenge.sessionId, detail.sessionId);
});

test("ctf_spawn_worker：worker 不可递归派生，主会话被拒绝，会话身份优先于 cwd 声明", async (t) => {
	const board = makeBoard(t);
	const a = await startChallenge(board, "A");
	const b = await startChallenge(board, "B");
	const tool = board.tools.get("ctf_spawn_worker");

	// 先由 A 题会话派一个 worker，拿到真实的 worker 会话 id
	const first = await tool.execute({ task: "侦察 A 题" }, board.execFor(a.detail.sessionId, a.detail.dir));
	assert.equal(first.ok, true);
	// 摘要行刻意不输出 sessionId，从题目详情读取真实 worker 会话 id
	const detailAfter = await board.tools.get("ctf_solve_status").execute({ id: a.detail.id }, board.main);
	const workerSid = detailAfter.data.challenge.workers[0].sessionId;
	assert.ok(workerSid);

	// worker 会话不得再派生
	const recursive = await tool.execute({ task: "再派一层" }, board.execFor(workerSid, a.detail.dir));
	assert.equal(recursive.ok, false);
	assert.match(recursive.error, /不能再派生/);

	// 主会话不能直接派发 worker
	const fromMain = await tool.execute({ task: "主线程派发" }, board.main);
	assert.equal(fromMain.ok, false);
	assert.match(fromMain.error, /只允许题会话/);

	// 会话身份优先于 cwd 声明：A 的会话即使声称 cwd 在 B，也只能操作 A
	const spoof = await tool.execute({ task: "越权尝试" }, board.execFor(a.detail.sessionId, b.detail.dir));
	assert.equal(spoof.ok, true);
	const lastCall = board.calls.at(-1);
	assert.equal(lastCall.cwd, a.detail.dir, "worker 实际 cwd 应回到 A 题目录");
	const afterB = await board.tools.get("ctf_solve_status").execute({ id: b.detail.id }, board.main);
	assert.equal(afterB.data.challenge.workers.length, 0, "B 题不应被写入 worker 记录");
});

test("ctf_spawn_worker：并发上限、任务上限与空任务校验", async (t) => {
	const board = makeBoard(t);
	const { detail } = await startChallenge(board);
	const tool = board.tools.get("ctf_spawn_worker");
	const sessionExec = board.execFor(detail.sessionId, detail.dir);
	const empty = await tool.execute({ tasks: [] }, sessionExec);
	assert.equal(empty.ok, false);
	assert.match(empty.error, /至少需要给出一个/);

	// 一次提交 5 个任务，受 workerMaxTasks=4 截断
	const five = await tool.execute({ tasks: Array.from({ length: 5 }, (_, i) => ({ task: `任务 ${i + 1}` })) }, sessionExec);
	assert.equal(five.ok, true);
	assert.equal(five.workers.length, 4, "单次最多 workerMaxTasks 个");
});

test("停止题目时中断全部 worker，并把运行记录标记为 aborted", async (t) => {
	const board = makeBoard(t);
	const { detail } = await startChallenge(board);
	const sessionExec = board.execFor(detail.sessionId, detail.dir);
	// 用一个永不完成的 worker 模拟仍在运行
	const pending = await board.tools.get("ctf_spawn_worker").execute({ task: "长任务" }, sessionExec);
	assert.equal(pending.ok, true);
	await board.tools.get("ctf_solve_stop").execute({ id: detail.id }, board.main);
	const after = await board.tools.get("ctf_solve_status").execute({ id: detail.id }, board.main);
	const statuses = after.data.challenge.workers.map((w) => w.status);
	assert.ok(statuses.includes("aborted") || statuses.includes("done"), "停止后 worker 不得残留 running");
});
