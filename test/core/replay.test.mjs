import test from "node:test";
import assert from "node:assert/strict";

import { buildReplay, renderReplayMarkdown, renderWriteupDraft } from "../../lib/replay.js";

const base = Date.parse("2026-12-16T10:00:00.000Z");
const challenge = {
	id: "c1",
	title: "baby-web",
	category: "web",
	status: "solved",
	statement: "题目描述 flag{...}\n平台题号：1（https://x）",
	createdAt: base,
	startedAt: base,
	endedAt: base + 600000,
	expectedFlags: 1,
	events: [
		{ at: base, kind: "queued", text: "已入队" },
		{ at: base + 5000, kind: "attempt-start", text: "第 1 次尝试开始", attempt: 1 },
		{ at: base + 300000, kind: "flag", text: "已验证 flag flag{win}" }
	],
	attempts: [
		{ n: 1, angle: "recon-first", startedAt: base + 5000, endedAt: base + 300000, status: "completed", summary: "SQLi 拿 flag", failedPaths: ["默认口令登录"] }
	],
	flags: [
		{ value: "flag{win}", verified: true, method: "manual", evidence: "sqlmap 输出", recordedAt: base + 290000 },
		{ value: "flag{maybe}", verified: false, method: "subagent", recordedAt: base + 250000 }
	],
	facts: [{ at: base + 60000, text: "登录点存在 SQL 注入", kind: "finding", source: "attempt#1" }]
};
const graphEntries = [
	{ at: base + 10000, type: "route", state: "dead", text: "默认口令爆破", note: "无果" },
	{ at: base + 70000, type: "route", state: "solved", text: "登录点 SQL 注入" },
	{ at: base + 80000, type: "evidence", path: "artifacts/sqli.txt", note: "回显" },
	{ at: base + 310000, type: "platform_verdict", platformStatus: "correct", message: "ok", accepted: true }
];
const traceRows = [
	{ id: "t1", ts: new Date(base + 20000).toISOString(), tool: "bash", outcome: "error", args: "sqlmap -u x", result: "connection refused" },
	{ id: "t2", ts: new Date(base + 40000).toISOString(), tool: "read", outcome: "ok", args: "files/a", result: "ok" },
	{ id: "t3", ts: new Date(base + 50000).toISOString(), tool: "bash", outcome: "ok", args: "curl", result: "200" }
];

test("复盘回放：合并事件/尝试/flag/图谱/trace，排序、计数与工具统计正确", () => {
	const replay = buildReplay({ challenge, graphEntries, traceRows, now: base + 700000 });
	assert.equal(replay.summary.title, "baby-web");
	assert.equal(replay.summary.durationMs, 600000);
	assert.equal(replay.summary.durationText, "10m0s");
	assert.equal(replay.summary.flagVerified, 1);
	assert.equal(replay.summary.expectedFlags, 1);
	assert.deepEqual(replay.summary.verifiedFlags, ["flag{win}"]);
	assert.ok(replay.summary.candidateFlags.includes("flag{maybe}"));
	assert.equal(replay.summary.deadRouteCount, 1);
	assert.equal(replay.summary.solvedRouteCount, 1);
	const kinds = replay.timeline.map((t) => t.kind);
	assert.ok(kinds.includes("route"));
	assert.ok(kinds.includes("tool-error"));
	assert.ok(!kinds.includes("tool-ok"), "非错误 trace 不逐条刷屏");
	assert.equal(replay.summary.toolSeries.find((x) => x.tool === "bash")?.count, 2);
	for (let i = 1; i < replay.timeline.length; i += 1) assert.ok(replay.timeline[i - 1].at <= replay.timeline[i].at, "时间线应按时间升序");
	assert.ok(replay.failedPaths.includes("默认口令登录"));
	assert.equal(replay.routes.dead[0].text, "默认口令爆破");
});

test("复盘渲染：markdown 复盘含概要与时间线，writeup 草稿含题目/步骤/flag 且清洗平台辅助信息", () => {
	const replay = buildReplay({ challenge, graphEntries, traceRows, now: base + 700000 });
	const md = renderReplayMarkdown(replay);
	assert.match(md, /复盘回放：baby-web/);
	assert.match(md, /已验证 1\/1/);
	assert.match(md, /默认口令爆破/);
	const wu = renderWriteupDraft(replay, challenge);
	assert.match(wu, /## 题目/);
	assert.match(wu, /## 解题过程/);
	assert.match(wu, /flag\{win\}/);
	assert.ok(!wu.includes("平台题号：1"), "writeup 题目段应清洗编排层辅助信息");
	assert.match(wu, /走过的弯路/);
});