import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { buildDashboard, DASHBOARD_RANGES } from "../../lib/dashboard.js";

const A = path.resolve(path.sep + "ws", "alpha");
const B = path.resolve(path.sep + "ws", "beta");
const NOW = 1_800_000_000_000;

function challenge(id, workspace, status, extra = {}) {
	return {
		id, title: "题-" + id, category: "web", status, workspace,
		createdAt: NOW - 3600_000, startedAt: NOW - 3000_000, endedAt: status === "solved" ? NOW - 1000 : 0,
		attempts: [{ startedAt: NOW - 3000_000, endedAt: NOW - 2000_000, promptChars: 100, outputChars: 50, estTokens: 40, estCost: 0.01 }],
		flags: status === "solved" ? [{ value: "FLAG{" + id + "}", verified: true, method: "platform", evidence: "Accepted", recordedAt: NOW - 1000 }] : [],
		events: [{ kind: "solved", text: "done", at: NOW - 1000 }],
		...extra
	};
}

test("大屏只聚合传入的题目列表，不自行放宽作用域", () => {
	const mine = [challenge("a1", A, "solved"), challenge("a2", A, "running")];
	const all = [...mine, challenge("b1", B, "solved")];
	const d = buildDashboard({ challenges: mine, allChallenges: all, workspace: A, now: NOW });
	assert.equal(d.kpi.total, 2);
	assert.equal(d.kpi.solved, 1);
	assert.equal(d.kpi.running, 1);
	assert.equal(d.kpi.solvedRate, 50);
	assert.equal(d.scope, "workspace");
	assert.equal(d.workspaceKey.startsWith("ws"), true);
	assert.equal(d.ledger.length, 1);
	assert.equal(d.ledger[0].challengeId, "a1");
	assert.equal(d.events.every((e) => e.workspace === A), true);
	assert.equal(d.queue.some((q) => q.id === "a2"), true);
	// 索引含两个工作区，但只是统计
	assert.equal(d.workspaces.length, 2);
	assert.equal(d.workspaces.find((w) => w.workspace === A).current, true);
	assert.equal(d.workspaces.find((w) => w.workspace === B).current, false);
	assert.equal("challenges" in d, false);
});

test("聚合索引视图强制脱敏 flag 与证据", () => {
	const all = [challenge("a1", A, "solved"), challenge("b1", B, "solved")];
	const d = buildDashboard({ challenges: all, allChallenges: all, workspace: A, redact: true, now: NOW });
	assert.equal(d.scope, "readonly-all");
	assert.equal(d.redact, true);
	assert.equal(d.ledger.length, 2);
	for (const row of d.ledger) {
		assert.ok(!row.flag.includes("a1") && !row.flag.includes("b1"), "flag 值必须脱敏");
		assert.equal(row.evidence, "");
	}
});

test("时间范围、模块分布、趋势与成本统计", () => {
	const old = challenge("old", A, "solved", { createdAt: NOW - 10 * 86400_000, startedAt: NOW - 10 * 86400_000, endedAt: NOW - 10 * 86400_000 });
	const fresh = challenge("new", A, "stuck", { category: "crypto" });
	const rows = [old, fresh];
	const d24 = buildDashboard({ challenges: rows, allChallenges: rows, workspace: A, range: "24h", now: NOW });
	const dAll = buildDashboard({ challenges: rows, allChallenges: rows, workspace: A, range: "all", now: NOW });
	assert.equal(d24.kpi.total, 1);
	assert.equal(dAll.kpi.total, 2);
	assert.equal(dAll.timing.attempts, 2);
	assert.equal(dAll.timing.avgMs, 1000_000);
	assert.equal(dAll.usage.estTokens, 80);
	assert.equal(dAll.categories.length, 2);
	assert.ok(dAll.timeline.length >= 1);
	assert.deepEqual(DASHBOARD_RANGES, ["24h", "7d", "30d", "all"]);
});

test("空数据与非法范围不会抛错", () => {
	const d = buildDashboard({ challenges: [], allChallenges: [], workspace: "", range: "nonsense", now: NOW });
	assert.equal(d.ok, true);
	assert.equal(d.kpi.total, 0);
	assert.equal(d.kpi.solvedRate, 0);
	assert.equal(d.workspaceKey, "global");
	assert.deepEqual(d.categories, []);
	assert.deepEqual(d.queue, []);
});
