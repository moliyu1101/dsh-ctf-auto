import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

import { buildRedteamScreen, LIVE_TICK_MS } from "../../lib/redteam.js";

const A = path.resolve(os.tmpdir(), "dsh-redteam-ws-a");
const B = path.resolve(os.tmpdir(), "dsh-redteam-ws-b");
const NOW = 1_770_000_000_000;

function ch(id, patch = {}) {
	return {
		id,
		title: "题目 " + id,
		category: "web",
		status: "queued",
		workspace: A,
		createdAt: NOW - 60_000,
		startedAt: 0,
		endedAt: 0,
		attempts: [],
		flags: [],
		events: [],
		...patch
	};
}

const webSolved = ch("web-solved", {
	status: "solved",
	attempts: [{ startedAt: NOW - 50_000, endedAt: NOW - 10_000, status: "completed", promptChars: 100, outputChars: 200, estTokens: 30, estCost: 0.02 }],
	flags: [{ value: "FLAG{redteam-ok}", verified: true, method: "platform", evidence: "Accepted", recordedAt: NOW - 9_000 }],
	events: [{ kind: "flag", text: "flag 已验证", at: NOW - 9_000 }]
});
const cryptoStuck = ch("crypto-stuck", {
	title: "密码卡点题",
	category: "crypto",
	status: "stuck",
	attempts: [{ startedAt: NOW - 40_000, endedAt: NOW - 20_000, status: "completed" }],
	events: [{ kind: "stuck", text: "格基约简失败", at: NOW - 20_000 }]
});
const foreign = ch("foreign-only", {
	title: "B-WORKSPACE-SECRET-TITLE",
	category: "pwn",
	status: "solved",
	workspace: B,
	flags: [{ value: "FLAG{foreign-secret}", verified: true, method: "platform", recordedAt: NOW - 8_000 }],
	events: [{ kind: "flag", text: "B 区验证通过", at: NOW - 8_000 }]
});

test("LIVE 作战大屏输出统计卡、模块分布、风险占比与任务流水", () => {
	const s = buildRedteamScreen({ challenges: [webSolved, cryptoStuck], allChallenges: [webSolved, cryptoStuck, foreign], workspace: A, now: NOW });
	assert.equal(s.ok, true);
	assert.equal(s.live, true);
	assert.equal(s.tickMs, LIVE_TICK_MS);
	assert.equal(s.clock, new Date(NOW).toISOString());
	assert.equal(s.scope, "workspace");
	assert.equal(s.readonly, false);
	assert.equal(s.overview.challenges, 2);
	assert.equal(s.overview.verified, 1);
	assert.equal(s.overview.candidates, 0);
	assert.equal(s.overview.attention, 1);
	assert.equal(s.overview.solvedRate, 50);
	assert.equal(s.overview.sessions, 2);
	assert.equal(s.modeDistribution.length, 2);
	assert.equal(s.modeDistribution[0].total, 1);
	assert.equal(s.riskShare.length, 5);
	assert.ok(Math.abs(s.riskShare.reduce((n, r) => n + r.rate, 0) - 100) < 0.5, "风险占比合计应为 100%");
	assert.ok(s.taskFlow.length >= 3, "任务流水应含事件与 flag 登记");
	assert.ok(s.taskFlow.some((r) => r.kind === "flag-verified"));
	assert.equal(s.policy.strictWorkspace, true);
	assert.equal(s.policy.dispatchGate, "canWrite");
});

test("跨会话全局视图：任务流水按工作区聚合，不展开其他工作区明细", () => {
	const s = buildRedteamScreen({
		challenges: [webSolved, cryptoStuck, foreign],
		allChallenges: [webSolved, cryptoStuck, foreign],
		workspace: A, scopeAll: true, now: NOW, sessionId: "session-a"
	});
	assert.equal(s.scope, "readonly-all");
	assert.equal(s.readonly, true);
	assert.equal(s.overview.challenges, 3, "全局 KPI 允许聚合统计");
	assert.ok(s.taskFlow.length >= 2);
	assert.equal(s.taskFlow.every((r) => r.kind === "workspace"), true, "全局流水只给工作区级聚合行");
	assert.equal(s.taskFlow.every((r) => r.readonly === true), true);
	const text = JSON.stringify(s);
	assert.equal(text.includes("B-WORKSPACE-SECRET-TITLE"), false, "不得泄露其他工作区题目名");
	assert.equal(text.includes("FLAG{foreign-secret}"), false, "不得泄露其他工作区 flag");
	assert.equal(text.includes("格基约简失败"), false, "不得展开其他工作区事件正文");
});

test("本工作区视图的明细可见，其他工作区只出现在只读索引", () => {
	const s = buildRedteamScreen({ challenges: [webSolved, cryptoStuck], allChallenges: [webSolved, cryptoStuck, foreign], workspace: A, now: NOW });
	assert.ok(JSON.stringify(s.taskFlow).includes("密码卡点题"));
	assert.ok(s.workspaces.some((w) => w.workspace === B));
	assert.equal(s.workspaces.find((w) => w.workspace === B).total, 1);
	assert.equal(JSON.stringify(s).includes("FLAG{foreign-secret}"), false);
});

test("显式 redact 同样强制只读且 flag 不进入流水", () => {
	const s = buildRedteamScreen({
		challenges: [webSolved], allChallenges: [webSolved, foreign],
		workspace: A, redact: true, now: NOW
	});
	assert.equal(s.readonly, true);
	assert.equal(s.scope, "readonly-all");
	assert.equal(JSON.stringify(s.taskFlow).includes("FLAG{redteam-ok}"), false);
});

test("时间范围与空数据不抛错", () => {
	const empty = buildRedteamScreen({ challenges: [], allChallenges: [], workspace: A, now: NOW });
	assert.equal(empty.ok, true);
	assert.equal(empty.overview.challenges, 0);
	assert.equal(empty.modeDistribution.length, 0);
	assert.equal(empty.taskFlow.length, 0);
	const old = ch("old", { createdAt: NOW - 40 * 86400_000, status: "solved", flags: [{ value: "FLAG{old}", verified: true, recordedAt: NOW - 40 * 86400_000 }] });
	const s24 = buildRedteamScreen({ challenges: [old], workspace: A, range: "24h", now: NOW });
	assert.equal(s24.overview.challenges, 0);
	const sAll = buildRedteamScreen({ challenges: [old], workspace: A, range: "all", now: NOW });
	assert.equal(sAll.overview.challenges, 1);
	assert.equal(sAll.range, "all");
});
