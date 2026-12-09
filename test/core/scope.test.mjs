import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
	normalizeWorkspace, workspaceFromDir, challengeWorkspace, compareKey, sameWorkspace,
	workspaceKey, filterByWorkspace, canWrite, readonlyWorkspaceIndex, redactChallenge,
	createWorkspaceCache, PANEL_WRITE_ENDPOINTS, PANEL_ID_SCOPED_WRITES
} from "../../lib/scope.js";

const A = path.resolve(path.sep + "ws", "alpha");
const B = path.resolve(path.sep + "ws", "beta");
const dirA = path.join(A, ".ctf-auto", "slug-a");

test("路径规范化与目录回溯", () => {
	assert.equal(normalizeWorkspace(""), "");
	assert.equal(normalizeWorkspace(null), "");
	assert.equal(workspaceFromDir(dirA), A);
	assert.equal(workspaceFromDir(A), "");
	assert.equal(challengeWorkspace({ workspace: B, dir: dirA }), B, "显式 workspace 优先");
	assert.equal(challengeWorkspace({ dir: dirA }), A, "无显式字段时按目录回溯");
	assert.equal(compareKey(""), "");
});

test("严格相等：任一侧为空必须拒绝，不能静默放行", () => {
	assert.equal(sameWorkspace(A, A), true);
	assert.equal(sameWorkspace(A, B), false);
	assert.equal(sameWorkspace("", A), false);
	assert.equal(sameWorkspace(A, ""), false);
	assert.equal(sameWorkspace("", ""), false);
	assert.equal(canWrite(A, A).ok, true);
	assert.equal(canWrite(A, B).ok, false);
	assert.equal(canWrite("", A).ok, false, "请求无工作区上下文时拒绝");
	assert.equal(canWrite(A, "").ok, false, "题目无归属时拒绝（旧数据不得放行）");
	assert.match(canWrite(A, B).reason, /不属于当前工作区/);
});

test("filterByWorkspace 空上下文返回空数组，绝不返回全量", () => {
	const rows = [
		{ id: "a", workspace: A, status: "solved" },
		{ id: "b", workspace: B, status: "running" },
		{ id: "c", dir: dirA, status: "queued" }
	];
	assert.deepEqual(filterByWorkspace(rows, A).map((r) => r.id), ["a", "c"]);
	assert.deepEqual(filterByWorkspace(rows, B).map((r) => r.id), ["b"]);
	assert.deepEqual(filterByWorkspace(rows, ""), []);
	assert.deepEqual(filterByWorkspace(rows, null), []);
});

test("workspaceKey 稳定且与旧命名前缀兼容", () => {
	const key = workspaceKey(A);
	assert.match(key, /^ws[0-9a-f]{8}$/);
	assert.equal(key, workspaceKey(A + path.sep));
	assert.equal(workspaceKey(""), "global");
	assert.notEqual(workspaceKey(A), workspaceKey(B));
});

test("只读全局索引只给统计，不携带题目详情", () => {
	const rows = [
		{ id: "a", workspace: A, status: "solved", createdAt: 10 },
		{ id: "b", workspace: B, status: "running", createdAt: 20 },
		{ id: "c", workspace: B, status: "solved", createdAt: 30 }
	];
	const index = readonlyWorkspaceIndex(rows);
	assert.equal(index.length, 2);
	const beta = index.find((r) => r.workspace === B);
	assert.equal(beta.total, 2);
	assert.equal(beta.solved, 1);
	assert.equal(beta.running, 1);
	assert.equal(index.some((r) => "challenges" in r), false);
	const redacted = redactChallenge({ id: "a", title: "T", flags: [{ value: "FLAG{secret}" }], facts: [{ text: "x" }] });
	assert.equal(redacted.flags, undefined);
	assert.equal(redacted.facts, undefined);
	assert.equal(redacted.statement, undefined);
	assert.equal(redacted.workspace, "");
});

test("会话级缓存按 sessionId 分区，无跨会话回退", () => {
	const cache = createWorkspaceCache();
	cache.remember("s-a", A);
	cache.remember("s-b", B);
	assert.equal(cache.forSession("s-a"), A);
	assert.equal(cache.forSession("s-b"), B);
	assert.equal(cache.forSession("s-c"), "", "未知会话不得回退到其他会话的工作区");
	assert.equal(cache.size(), 2);
	cache.forget("s-a");
	assert.equal(cache.forSession("s-a"), "");
});

test("写端点清单覆盖题目写操作，且带 id 的端点都有归属校验", () => {
	for (const ep of ["challenge.add", "challenge.startAll", "platform.import", "workbench.write", "pipeline.run"]) {
		assert.ok(PANEL_WRITE_ENDPOINTS.has(ep), `缺少写端点 ${ep}`);
	}
	for (const ep of PANEL_ID_SCOPED_WRITES) {
		assert.ok(PANEL_WRITE_ENDPOINTS.has(ep), `归属校验端点 ${ep} 未纳入统一门禁`);
	}
	assert.equal(PANEL_WRITE_ENDPOINTS.has("state.get"), false);
	assert.equal(PANEL_WRITE_ENDPOINTS.has("dashboard.summary"), false);
	assert.equal(PANEL_WRITE_ENDPOINTS.has("scope.check"), false);
});
