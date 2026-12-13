import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createStore } from "../../lib/store.js";
import { buildAttemptPrompt } from "../../lib/prompt.js";
import {
	normalizeWorker, normalizeWorkers, canDispatchWorker, normalizeWorkerTasks,
	buildWorkerPrompt, buildSwarmSection, summarizeWorkers, WORKER_STATUS
} from "../../lib/workers.js";

const CH = {
	id: "c-1", title: "Baby Web", category: "web", dir: "C:\\ws\\.ctf-auto\\baby-web",
	statement: "flask 应用，有 /upload 上传 zip", target: "http://127.0.0.1:8080/",
	sessionId: "session-challenge-1", status: "running", workers: []
};

test("worker 记录归一化：状态白名单、字段裁剪与上限", () => {
	assert.equal(normalizeWorker(null), null);
	assert.equal(normalizeWorker({ status: "weird" }).status, "failed");
	assert.equal(normalizeWorker({ status: "running", task: "x".repeat(5000) }).task.length, 1200);
	assert.equal(normalizeWorkers([null, {}, { status: "done", n: 2 }]).length, 2);
	assert.equal(normalizeWorkers(Array.from({ length: 80 }, () => ({ status: "done" }))).length, 50);
	assert.deepEqual(WORKER_STATUS, ["running", "done", "failed", "timeout", "aborted"]);
});

test("派发权限：题会话可派，worker 不可递归，非题会话与其他 session 拒绝", () => {
	assert.deepEqual(canDispatchWorker(CH, "session-challenge-1"), { ok: true });
	assert.equal(canDispatchWorker(CH, "session-challenge-1", new Set(["worker-1"])).ok, true, "题会话本身不在 worker 集合内");
	assert.match(canDispatchWorker(CH, "worker-1", new Set(["worker-1"])).reason, /不能再派生/);
	assert.match(canDispatchWorker(CH, "other-session").reason, /只有本题会话/);
	assert.match(canDispatchWorker(null, "session-challenge-1").reason, /定位当前题目/);
	assert.match(canDispatchWorker(CH, "").reason, /题会话 id/);
});

test("派发权限：并发上限与旧数据兼容", () => {
	assert.match(canDispatchWorker(CH, "session-challenge-1", new Set(), 2, 2).reason, /并发上限/);
	assert.equal(canDispatchWorker(CH, "session-challenge-1", new Set(), 1, 2).ok, true);
	const legacy = { ...CH, sessionId: "" };
	assert.equal(canDispatchWorker(legacy, "first-solver-session").ok, true, "旧题未登记 sessionId 时当前解题会话视为题会话");
});

test("任务归一化：字符串与对象都支持，首尾空任务过滤，数量受上限约束", () => {
	const tasks = normalizeWorkerTasks(["侦察入口", { task: "分析附件", role: "recon" }, "   ", { task: "" }], 2);
	assert.equal(tasks.length, 2);
	assert.equal(tasks[0].task, "侦察入口");
	assert.equal(tasks[0].role, "solver");
	assert.equal(tasks[1].role, "recon");
	assert.deepEqual(normalizeWorkerTasks([], 4), []);
});

test("worker 提示词：单一子任务、同题目录、禁止再派生，不含其他题目信息", () => {
	const prompt = buildWorkerPrompt({ challenge: CH, task: "只做 SQLi 参数探测", role: "recon", n: 3, outputPath: "workers/worker-3.md" });
	assert.match(prompt, /只做 SQLi 参数探测/);
	assert.match(prompt, /第 3 号 worker/);
	assert.match(prompt, /禁止调用 `ctf_spawn_worker`/);
	assert.match(prompt, /workers\/worker-3\.md/);
	assert.match(prompt, /127\.0\.0\.1:8080/);
	assert.equal(prompt.includes("Baby Web"), true);
});

test("swarm 段默认注入，workerMode=off 时由调用方跳过", () => {
	const section = buildSwarmSection({ workerConcurrency: 3, workerTimeoutMs: 8 * 60000 });
	assert.match(section, /ctf_spawn_worker/);
	assert.match(section, /上限 3 个并发/);
	assert.match(section, /超时 8 分钟/);
	assert.match(section, /不得再派生/);
	const promptOn = buildAttemptPrompt({ challenge: CH, attempt: { n: 1 }, config: {} });
	assert.match(promptOn, /并行 worker/);
	const promptOff = buildAttemptPrompt({ challenge: CH, attempt: { n: 1 }, config: { workerMode: "off" } });
	assert.equal(promptOff.includes("并行 worker"), false);
});

test("worker 汇总只输出摘要，不把完整输出塞进题会话上下文", () => {
	const workers = [
		{ id: "w1", n: 1, status: "done", task: "侦察", summary: "发现 /api", outputPath: "workers/worker-1.md", role: "recon" },
		{ id: "w2", n: 2, status: "running", task: "分析", summary: "", outputPath: "workers/worker-2.md", role: "solver" }
	];
	const summary = summarizeWorkers(workers);
	assert.equal(summary.total, 2);
	assert.equal(summary.active, 1);
	assert.equal(summary.byStatus.done, 1);
	assert.equal(summary.rows[0].summary, "发现 /api");
	assert.equal(summary.rows[0].task.length <= 120, true);
});

test("题会话 id 与 worker 记录随状态库原子持久化并在重载后保留", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-worker-store-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const statePath = path.join(dir, "state.json");
	const store = createStore(statePath, { rootDir: path.join(dir, "root") });
	const ch = store.addChallenge({ title: "persist test", statement: "x" });
	store.update(ch.id, {
		sessionId: "session-challenge-1",
		workers: [{ n: 1, id: "w1", sessionId: "worker-1", task: "侦察", status: "done", summary: "ok" }]
	});
	store.save();
	const reloaded = createStore(statePath, { rootDir: path.join(dir, "root") });
	const restored = reloaded.get(ch.id);
	assert.equal(restored.sessionId, "session-challenge-1");
	assert.equal(restored.workers.length, 1);
	assert.equal(restored.workers[0].status, "done");
	assert.equal(restored.workers[0].role, "solver", "重载后补齐默认角色");
});
