import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createStore } from "../../lib/store.js";
import { createOrchestrator } from "../../lib/orchestrator.js";

const BASE_TIME = 1700000000000;

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitFor(predicate, label = "condition", timeoutMs = 3000) {
	const startedAt = Date.now();
	for (;;) {
		if (predicate()) return;
		if (Date.now() - startedAt > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
		await sleep(5);
	}
}

/** 最小夹具：spawn 返回一个由测试手动完成的句柄；时钟可控。 */
function makeOrch(t, options = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-orch-priority-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const clock = { t: BASE_TIME };
	const now = () => clock.t;
	const store = createStore(path.join(dir, "state.json"), { rootDir: path.join(dir, "root"), now });
	const calls = [];
	const spawn = (request) => {
		calls.push(request);
		let resolveDone;
		const done = new Promise((resolve) => { resolveDone = resolve; });
		return { sessionId: `sess-${calls.length}`, done, interrupt() {}, resolve: (v) => resolveDone(v) };
	};
	const logs = [];
	const logger = { info: (...a) => logs.push(a), warn: (...a) => logs.push(a), error: (...a) => logs.push(a) };
	const orchestrator = createOrchestrator({
		store,
		spawn,
		config: { concurrency: 1, timeoutMs: 600000, maxAttempts: 1, autoRetry: false, ...options.config },
		now,
		logger,
		strategyContext: options.strategyContext,
	});
	const add = (title, patch = {}) => store.addChallenge({
		title, statement: "solve it", ...patch
	});
	return { clock, store, calls, orchestrator, add, logs };
}

test("fifo：按入队顺序派发，与历史行为一致", async (t) => {
	const ctx = makeOrch(t, { config: { queueMode: "fifo" } });
	const a = ctx.add("A", { platform: { value: 10 } });
	const b = ctx.add("B", { platform: { value: 900 } });
	ctx.orchestrator.start(a.id);
	ctx.orchestrator.start(b.id);
	await waitFor(() => ctx.calls.length === 1, "first spawn");
	assert.equal(ctx.store.get(a.id).status, "running", "先入队的 A 先派发");
	assert.equal(ctx.store.get(b.id).status, "queued");
	assert.equal(ctx.orchestrator.snapshot().queueMode, "fifo");
	ctx.orchestrator.close();
});

test("smart：分值更高且无人解出的题先拿到槽位", async (t) => {
	const ctx = makeOrch(t, { config: { queueMode: "smart" } });
	const a = ctx.add("A", { platform: { value: 10, solves: 40 } });
	const b = ctx.add("B", { platform: { value: 900, solves: 0 } });
	ctx.orchestrator.start(a.id);
	ctx.orchestrator.start(b.id);
	await waitFor(() => ctx.calls.length === 1, "first spawn");
	assert.equal(ctx.store.get(b.id).status, "running", "B 应先于 A 派发");
	assert.equal(ctx.store.get(a.id).status, "queued");
	ctx.orchestrator.close();
});

test("手动置顶压过自动加权，靶机串行约束仍然生效", async (t) => {
	const ctx = makeOrch(t, { config: { queueMode: "smart" } });
	const a = ctx.add("A", { platform: { value: 10 } });
	ctx.store.update(a.id, { priority: "high" });
	const b = ctx.add("B", { platform: { value: 900, solves: 0 } });
	ctx.orchestrator.start(a.id);
	ctx.orchestrator.start(b.id);
	await waitFor(() => ctx.calls.length === 1, "first spawn");
	assert.equal(ctx.store.get(a.id).status, "running", "置顶题先派发");
	assert.equal(ctx.store.get(b.id).status, "queued");
	ctx.orchestrator.close();
});

test("策略上下文回调抛错不会打断选队", async (t) => {
	const ctx = makeOrch(t, {
		config: { queueMode: "smart" },
		strategyContext: () => { throw new Error("boom"); }
	});
	const a = ctx.add("A", { platform: { value: 10 } });
	const b = ctx.add("B", { platform: { value: 900 } });
	ctx.orchestrator.start(a.id);
	ctx.orchestrator.start(b.id);
	await waitFor(() => ctx.calls.length === 1, "first spawn");
	assert.equal(ctx.store.get(b.id).status, "running", "回调抛错时仍按分值排序");
	assert.equal(ctx.logs.some((row) => String(row[0]).includes("pick queued failed")), false, "选队不应因回调抛错而中断");
	ctx.orchestrator.close();
});

test("setStrategyContext 可运行时挂载；非法 queueMode 回退 fifo", async (t) => {
	const ctx = makeOrch(t, { config: { queueMode: "not-a-mode" } });
	assert.equal(ctx.orchestrator.config.queueMode, "fifo");
	const a = ctx.add("A", { platform: { value: 10 } });
	const b = ctx.add("B", { platform: { value: 900 } });
	ctx.orchestrator.setConfig({ queueMode: "value" });
	ctx.orchestrator.start(a.id);
	ctx.orchestrator.start(b.id);
	await waitFor(() => ctx.calls.length === 1, "first spawn");
	assert.equal(ctx.store.get(b.id).status, "running");
	assert.deepEqual(ctx.orchestrator.setStrategyContext(() => ({})), { ok: true, attached: true });
	ctx.orchestrator.close();
});

test("snapshot 按工作区过滤并给出排队名次与原因", (t) => {
	const ctx = makeOrch(t, { config: { queueMode: "smart" } });
	const wsA = path.resolve(os.tmpdir(), "ctf-priority-ws-a");
	const wsB = path.resolve(os.tmpdir(), "ctf-priority-ws-b");
	const mine = ctx.add("mine", { platform: { value: 500, solves: 0 } });
	const theirs = ctx.add("theirs", { platform: { value: 100 } });
	// addChallenge 只接受固定字段，归属与优先级通过 update 写入。
	ctx.store.update(mine.id, { workspace: wsA });
	ctx.store.update(theirs.id, { workspace: wsB });
	const all = ctx.orchestrator.snapshot();
	assert.equal(all.queued.length, 2);
	assert.equal(all.queueModeLabel, "智能调度");

	const own = ctx.orchestrator.snapshot({ filter: (ch) => ch.workspace === wsA });
	assert.equal(own.queued.length, 1);
	assert.equal(own.queued[0].id, mine.id);
	assert.equal(own.queued[0].position, 1, "过滤后名次从 1 重新编号");
	assert.equal(own.queuedCount, 1);
	assert.equal(JSON.stringify(own).includes(theirs.title), false, "不得输出其他工作区题名");
	assert.ok(Array.isArray(own.queued[0].reasons));
	assert.equal(own.queued[0].value, 500);
	assert.equal(own.queued[0].priority, "normal");
	ctx.orchestrator.close();
});
