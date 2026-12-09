import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	buildSnapshot, buildScopeReport, workspaceIndex, filterByWorkspace,
	normalizeWorkspace, workspaceKey, readState
} from "../lib/snapshot.js";
import { apply, TOOL_NAMES } from "../lib/index.js";

const A = path.resolve(path.sep + "ws", "alpha");
const B = path.resolve(path.sep + "ws", "beta");
const NOW = 1_800_000_000_000;

function challenge(id, workspace, status) {
	return {
		id, title: "题-" + id, category: "web", status, workspace,
		createdAt: NOW - 3600_000,
		attempts: [{ estCost: 0.02 }],
		flags: status === "solved" ? [{ value: "FLAG{" + id + "}", verified: true, evidence: "Accepted", recordedAt: NOW - 1000 }] : [],
		events: [{ kind: "solved", text: "ok", at: NOW - 1000 }]
	};
}
const state = { challenges: [challenge("a1", A, "solved"), challenge("a2", A, "running"), challenge("b1", B, "solved")] };

test("严格过滤：空工作区不返回全量", () => {
	assert.deepEqual(filterByWorkspace(state.challenges, ""), []);
	assert.equal(filterByWorkspace(state.challenges, A).length, 2);
	assert.equal(normalizeWorkspace(""), "");
	assert.notEqual(workspaceKey(A), workspaceKey(B));
});

test("本工作区快照不含其他区明细", () => {
	const snap = buildSnapshot(state, { workspace: A, now: NOW });
	assert.equal(snap.ok, true);
	assert.equal(snap.readonly, true);
	assert.equal(snap.kpi.total, 2);
	assert.equal(snap.kpi.solved, 1);
	assert.equal(snap.ledger.every((r) => r.workspace === A), true);
	assert.equal(snap.queue.every((r) => r.workspace === A), true);
	assert.equal(snap.workspaces.length, 2, "只读索引仍列出两个工作区");
	assert.equal(snap.isolation.writePaths, 0);
	assert.equal(snap.isolation.counts.foreign, 1);
});

test("工作区未解析时拒绝返回明细", () => {
	const snap = buildSnapshot(state, { workspace: "", now: NOW });
	assert.equal(snap.ok, false);
	assert.match(snap.error, /拒绝返回全量明细/);
	assert.equal(snap.kpi.total, 0);
});

test("聚合索引视图强制脱敏", () => {
	const snap = buildSnapshot(state, { workspace: A, scope: "all", now: NOW });
	assert.equal(snap.scope, "readonly-all");
	assert.equal(snap.redact, true);
	assert.equal(snap.kpi.total, 3);
	assert.equal(snap.ledger.every((r) => !r.flag.includes("a1") && !r.flag.includes("b1")), true);
	assert.equal(snap.ledger.every((r) => r.evidence === ""), true);
});

test("隔离自检与工作区索引只给统计", () => {
	const report = buildScopeReport(state, A);
	assert.equal(report.counts.mine, 2);
	assert.equal(report.counts.foreign, 1);
	assert.equal(report.checks.find((c) => c.id === "readonly-bundle").ok, true);
	for (const row of workspaceIndex(state.challenges)) {
		assert.equal("challenges" in row, false);
		assert.equal("ledger" in row, false);
	}
});

test("状态库缺失/损坏时容错返回诊断", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-console-state-"));
	assert.equal(readState(path.join(dir, "missing.json")).challenges.length, 0);
	fs.writeFileSync(path.join(dir, "broken.json"), "{not json", "utf8");
	assert.match(readState(path.join(dir, "broken.json")).diagnostic, /不可读/);
});

test("apply 只注册只读工具与 GET 路由", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-console-apply-"));
	const statePath = path.join(dir, "state.json");
	fs.writeFileSync(statePath, JSON.stringify(state), "utf8");
	const tools = new Map();
	let route = null;
	const disposers = [];
	const ctx = {
		effect(fn) { const d = fn(); if (typeof d === "function") disposers.push(d); },
		tools: { register(t) { tools.set(t.name, t); } },
		webServer: { register(row) { route = row; return () => {}; } }
	};
	apply(ctx, { statePath });
	assert.deepEqual([...tools.keys()].sort(), [...TOOL_NAMES].sort());
	assert.equal(route.path, "/dsh-ctf-console");
	const exec = { agent: { session: { header: { cwd: A } } } };
	const snap = await tools.get("ctf_console_snapshot").execute({}, exec);
	assert.equal(snap.kpi.total, 2);
	const ws = await tools.get("ctf_console_workspaces").execute({}, exec);
	assert.equal(ws.workspaces.length, 2);
	const check = await tools.get("ctf_console_scope_check").execute({}, exec);
	assert.equal(check.counts.mine, 2);
	for (const d of disposers.reverse()) { try { d(); } catch { /* ignore */ } }
});
