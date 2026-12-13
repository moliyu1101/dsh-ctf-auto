import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { apply } from "../../lib/index.js";

/** 起一个真实面板 HTTP 端点，两个工作区各有一道题。 */
async function makeBoard(t, withAgents = true) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-ws-isolation-"));
	const wsA = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-ws-iso-a-"));
	const wsB = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-ws-iso-b-"));
	const agentA = { id: "main-a", session: { header: { cwd: wsA, origin: "root" } } };
	const agentB = { id: "main-b", session: { header: { cwd: wsB, origin: "root" } } };
	const tools = new Map();
	const disposers = [];
	let handler = null;
	const ctx = {
		effect(fn) {
			const dispose = fn();
			if (typeof dispose === "function") disposers.push(dispose);
		},
		webServer: { register(row) { handler = row.handler; return () => {}; } },
		tools: { register(tool) { tools.set(tool.name, tool); } },
		get(name) {
			if (name !== "agents" || !withAgents) return undefined;
			return {
				roots: () => [agentA, agentB],
				get: (id) => (id === agentA.id ? agentA : id === agentB.id ? agentB : undefined)
			};
		}
	};
	apply(ctx, { rootDir: root, solverPreset: "ctf-solver" });
	const createdA = await tools.get("ctf_solve_start").execute({ title: "A-only", statement: "A" }, { agent: agentA });
	const createdB = await tools.get("ctf_solve_start").execute({ title: "B-only", statement: "B" }, { agent: agentB });
	assert.ok(createdA.ok && createdB.ok, "两个工作区都应能独立建题");

	const server = http.createServer((req, res) => handler(req, res));
	await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", (err) => err ? reject(err) : resolve()));
	t.after(() => {
		server.close();
		for (const dispose of disposers.reverse()) {
			try { dispose(); } catch { /* ignore */ }
		}
	});
	const base = `http://127.0.0.1:${server.address().port}/dsh-ctf-auto`;
	const csrf = (await (await fetch(`${base}/csrf`)).json()).token;
	async function post(endpoint, payload = {}) {
		const res = await fetch(`${base}/${endpoint}`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-dsh-csrf": csrf },
			body: JSON.stringify(payload)
		});
		return { status: res.status, body: await res.json() };
	}
	return { post, createdA, createdB, wsA, wsB, agentA, agentB, tools };
}

test("大屏按会话工作区聚合，不泄露其他工作区明细", async (t) => {
	const { post, wsA, wsB, agentA, agentB, createdA, createdB } = await makeBoard(t);
	const a = await post("dashboard.summary", { sessionId: agentA.id });
	assert.equal(a.body.ok, true);
	assert.equal(a.body.workspace, wsA);
	assert.equal(a.body.scope, "workspace");
	assert.equal(a.body.kpi.total, 1);
	assert.equal(a.body.queue.some((q) => q.id === createdB.id), false);
	assert.equal(a.body.workspaces.length, 2, "只读索引仍列出两个工作区，但只有统计");

	const b = await post("dashboard.summary", { sessionId: agentB.id });
	assert.equal(b.body.workspace, wsB);
	assert.equal(b.body.kpi.total, 1);
	assert.notEqual(b.body.workspaceKey, a.body.workspaceKey);

	const all = await post("dashboard.summary", { sessionId: agentA.id, scope: "all" });
	assert.equal(all.body.scope, "readonly-all");
	assert.equal(all.body.redact, true);
	assert.equal(all.body.kpi.total, 2);
	assert.equal(all.body.ledger.every((row) => row.flag === "" || !row.flag.includes("FLAG{")), true);
});

test("隔离自检报告本区/其他区/无归属题数量", async (t) => {
	const { post, agentA, agentB } = await makeBoard(t);
	const a = await post("scope.check", { sessionId: agentA.id });
	assert.equal(a.body.ok, true);
	assert.equal(a.body.counts.total, 2);
	assert.equal(a.body.counts.mine, 1);
	assert.equal(a.body.counts.foreign, 1);
	assert.equal(a.body.counts.unassigned, 0);
	assert.equal(a.body.policy.strict, true);
	assert.equal(a.body.policy.sessionScopedCache, true);
	assert.equal(a.body.checks.find((c) => c.id === "workspace-resolved").ok, true);
	const b = await post("scope.check", { sessionId: agentB.id });
	assert.equal(b.body.counts.mine, 1);
	assert.notEqual(b.body.workspaceKey, a.body.workspaceKey);
});

test("批量开始的候选池只含本工作区题目", async (t) => {
	const { post, agentB, createdA, createdB } = await makeBoard(t);
	const r = await post("challenge.startAll", { sessionId: agentB.id, dryRun: true });
	assert.equal(r.body.ok, true);
	assert.equal((r.body.candidates || []).some((c) => c.id === createdA.id), false, "A 题不得进入 B 工作区候选池");
	assert.equal((r.body.denied || []).some((d) => d.id === createdB.id), false, "B 题不应被判为越权");
});

test("跨工作区写端点一律被统一门禁拒绝，只读端点不受影响", async (t) => {
	const board = await makeBoard(t, false);
	// 无 agents 服务时宿主仍可能从驱动缓存解析出最后一个工作区；
	// 无论解析到哪个区，A 题都不允许被来自其他工作区的写请求改动。
	for (const endpoint of ["challenge.start", "workbench.write", "challenge.retry", "flag.record"]) {
		const r = await board.post(endpoint, { id: board.createdA.id });
		assert.equal(r.body.ok, false, `${endpoint} 应被拒绝`);
		assert.match(r.body.error, /工作区隔离/, `${endpoint} 应由统一门禁拒绝`);
	}
	const read = await board.post("state.get", {});
	assert.equal(read.body.ok, true, "只读端点不受写门禁影响");
	const dash = await board.post("dashboard.summary", {});
	assert.equal(dash.body.ok, true, "大屏只读端点不受写门禁影响");
	const check = await board.post("scope.check", {});
	assert.equal(check.body.ok, true, "隔离自检端点不受写门禁影响");
	const imp = await board.post("platform.import", {});
	assert.equal(imp.body.ok, false, "平台未配置时导入不得成功，也不得落到其他工作区");
});

test("REDTEAM 作战台与 AttackAtlas 图谱只读端点遵守工作区隔离", async (t) => {
	const { post, wsA, wsB, agentA, agentB } = await makeBoard(t);

	const opsA = await post("dashboard.redteam", { sessionId: agentA.id });
	assert.equal(opsA.body.ok, true);
	assert.equal(opsA.body.live, true);
	assert.equal(opsA.body.workspace, wsA);
	assert.equal(opsA.body.scope, "workspace");
	assert.equal(opsA.body.overview.challenges, 1, "作战台只聚合本工作区题目");
	assert.equal(JSON.stringify(opsA.body.taskFlow).includes("B-only"), false);

	const opsB = await post("dashboard.redteam", { sessionId: agentB.id });
	assert.equal(opsB.body.workspace, wsB);
	assert.notEqual(opsB.body.workspaceKey, opsA.body.workspaceKey);

	const opsAll = await post("dashboard.redteam", { sessionId: agentA.id, scope: "all" });
	assert.equal(opsAll.body.readonly, true);
	assert.equal(opsAll.body.scope, "readonly-all");
	assert.equal(opsAll.body.overview.challenges, 2, "全局视图允许聚合统计");
	assert.equal(opsAll.body.taskFlow.every((r) => r.kind === "workspace"), true, "全局流水只给工作区级聚合行");
	assert.equal(JSON.stringify(opsAll.body.taskFlow).includes("B-only"), false, "不得展开其他工作区题目名");

	const atlasA = await post("atlas.summary", { sessionId: agentA.id, form: "awd" });
	assert.equal(atlasA.body.ok, true);
	assert.equal(atlasA.body.challenges, 1);
	assert.equal(atlasA.body.form, "awd");
	assert.equal(atlasA.body.columns.some((c) => c.id === "card-jeopardy"), false);
	assert.match(atlasA.body.partitionKey, /^ws[0-9a-f]{8}\//);
	assert.equal(atlasA.body.kpi.untested > 0, true);
	for (const col of atlasA.body.columns) {
		for (const item of col.items) {
			for (const ref of item.refs) assert.equal(ref.workspace, wsA, "格子不得引用其他工作区题目");
		}
	}

	const atlasB = await post("atlas.summary", { sessionId: agentB.id });
	assert.notEqual(atlasB.body.partitionKey, atlasA.body.partitionKey, "不同工作区/会话不得共用图谱分账键");
	assert.equal(atlasB.body.challenges, 1);

	const atlasAll = await post("atlas.summary", { sessionId: agentA.id, scope: "all" });
	assert.equal(atlasAll.body.readonly, true);
	assert.equal(atlasAll.body.scope, "readonly-all");
	assert.equal(atlasAll.body.challenges, 1, "全局视图不得把其他工作区题目合并进格子");
	assert.equal(atlasAll.body.targets.length, 2);
	for (const col of atlasAll.body.columns) {
		for (const item of col.items) assert.deepEqual(item.refs, [], "只读视图清空格子引用");
	}

	const prompt = await post("atlas.prompt", { sessionId: agentA.id, column: "mod-core", item: "web" });
	assert.equal(prompt.body.ok, true);
	assert.equal(prompt.body.readonly, true);
	assert.match(prompt.body.prompt, /mod-core\/web/);
	assert.equal(prompt.body.writeGate, "challenge.add", "派单登记仍必须走统一写门禁");
});

test("派单链路的越权写入一律拒绝，只读图谱不受写门禁影响", async (t) => {
	const board = await makeBoard(t);
	// 用 B 会话尝试改写 A 工作区题目：统一门禁 + 题目归属双重拒绝。
	const r = await board.post("flag.record", {
		sessionId: board.agentB.id, id: board.createdA.id,
		flag: "FLAG{cross-workspace-write}", verified: true
	});
	assert.equal(r.body.ok, false);
	assert.match(r.body.error, /工作区隔离/);
	const ro = await board.post("atlas.summary", { sessionId: board.agentB.id });
	assert.equal(ro.body.ok, true, "图谱只读端点不受写门禁影响");
	assert.equal(ro.body.challenges, 1);
});

test("调度快照只返回本工作区队列，策略与擅长模块也按工作区解析", async (t) => {
	const { post, wsA, agentA, agentB, createdA, createdB } = await makeBoard(t);
	const a = await post("schedule.summary", { sessionId: agentA.id });
	assert.equal(a.body.ok, true);
	assert.equal(a.body.workspace, wsA);
	assert.equal(a.body.stats.total, 1);
	const allIds = JSON.stringify(a.body.snapshot);
	assert.equal(allIds.includes(createdB.id), false, "A 的调度页不得出现 B 的题目 id");
	assert.equal(allIds.includes("B-only"), false, "A 的调度页不得出现 B 的题名");
	assert.ok(a.body.snapshot.queueMode);
	assert.ok(Array.isArray(a.body.strategy.modes));
	assert.equal(a.body.strategy.phase.phase, "idle");
	// 平滑算法对「有题但未解出」的模块也会给出统计，断言只含本工作区结构、不含其他工作区信息
	assert.equal(JSON.stringify(a.body.strategy.affinity).includes("B-only"), false);
	for (const row of a.body.strategy.affinity) {
		assert.ok(row.rate > 0 && row.rate <= 1);
		assert.ok(row.total >= row.solved);
	}

	const b = await post("schedule.summary", { sessionId: agentB.id });
	assert.equal(b.body.snapshot.queued.some((row) => row.id === createdA.id), false);
	assert.equal(b.body.stats.total, 1);
});

test("session.remove：空会话拒绝、本区可删、跨区目标不得删除", async (t) => {
	// 空会话 id 不能匹配「未绑定驱动」的全部题目
	{
		const board = await makeBoard(t);
		const empty = await board.post("session.remove", { sessionId: "" });
		assert.equal(empty.body.ok, false);
		assert.match(empty.body.error, /sessionId/);
	}
	// 合法路径：只删目标会话（B）自己的题，不碰 A 的题
	{
		const board = await makeBoard(t);
		const own = await board.post("session.remove", { sessionId: board.agentB.id, deleteFiles: false });
		assert.equal(own.body.ok, true);
		assert.deepEqual(own.body.ids, [board.createdB.id]);
		const state = await board.post("state.get", { sessionId: board.agentB.id, scope: "all" });
		const ids = state.body.challenges.map((c) => c.id);
		assert.equal(ids.includes(board.createdA.id), true);
		assert.equal(ids.includes(board.createdB.id), false);
	}
	// 工作区不可解析时统一门禁拒绝：A 题不得被无上下文请求删除
	{
		const board = await makeBoard(t, false);
		const cross = await board.post("session.remove", { sessionId: board.agentA.id, deleteFiles: false });
		assert.equal(cross.body.ok, false);
		assert.match(cross.body.error, /工作区隔离/);
		const state = await board.post("state.get", { sessionId: board.agentB.id, scope: "all" });
		assert.equal(state.body.challenges.some((c) => c.id === board.createdA.id), true);
	}
});

test("比赛窗口按工作区隔离，优先级写端点受统一门禁约束", async (t) => {
	const { post, agentA, agentB, createdA } = await makeBoard(t);
	const endsAt = Date.now() + 30 * 60_000;
	const set = await post("contest.set", { sessionId: agentA.id, contest: { name: "A校赛", endsAt } });
	assert.equal(set.body.ok, true);
	assert.equal(set.body.contest.name, "A校赛");
	assert.equal(set.body.phase.phase, "endgame", "距结束 30 分钟进入收官阶段");

	const fromA = await post("contest.get", { sessionId: agentA.id });
	assert.equal(fromA.body.contest.name, "A校赛");
	const fromB = await post("contest.get", { sessionId: agentB.id });
	assert.equal(fromB.body.contest, null, "B 工作区不得看到 A 的比赛窗口");
	assert.equal(fromB.body.phase.phase, "idle");

	// 优先级写端点：本工作区可改，其他工作区题目必须被门禁拒绝。
	const own = await post("challenge.priority", { sessionId: agentA.id, id: createdA.id, priority: "high" });
	assert.equal(own.body.ok, true);
	const detail = await post("challenge.get", { sessionId: agentA.id, id: createdA.id });
	assert.equal(detail.body.challenge.priority, "high");
	const boardB = await makeBoard(t);
	const foreign = await boardB.post("challenge.priority", { sessionId: boardB.agentB.id, id: createdA.id, priority: "high" });
	assert.equal(foreign.body.ok, false, "不同工作区不能改题的调度优先级");

	const invalid = await post("challenge.priority", { sessionId: agentA.id, id: createdA.id, priority: "bogus" });
	assert.equal(invalid.body.ok, false);
	assert.match(invalid.body.error, /priority/);

	const cleared = await post("contest.set", { sessionId: agentA.id, clear: true });
	assert.equal(cleared.body.contest, null);
	assert.equal((await post("contest.get", { sessionId: agentA.id })).body.contest, null);
});

test("全部工作区视图标记只读且 flag 台账脱敏", async (t) => {
	const { post, agentA, createdA, tools } = await makeBoard(t);
	await tools.get("ctf_flag_record").execute(
		{ id: createdA.id, flag: "FLAG{should-not-leak}", evidence: "Accepted from platform", verified: true, method: "platform" },
		{ agent: { session: { header: { cwd: path.dirname(path.dirname(createdA.dir)), origin: "root" } } } }
	);
	const r = await post("state.get", { sessionId: agentA.id, scope: "all" });
	assert.equal(r.body.ok, true);
	assert.equal(r.body.readonly, true);
	assert.equal(r.body.workspaces.length >= 1, true);
	for (const row of r.body.aggregates.ledger ?? []) {
		assert.equal(row.flag, "", "全局视图不得输出 flag 值");
		assert.equal(row.evidence, "", "全局视图不得输出证据正文");
	}
});
