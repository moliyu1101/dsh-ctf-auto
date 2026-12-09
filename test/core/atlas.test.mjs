import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

import {
	CELL_STATES, STAGES, FORMS, CATEGORIES, FORM_CATEGORIES,
	validateAtlasTaxonomy, atlasPartitionKey, stateOfChallenge, cellsOfChallenge,
	buildAtlas, atlasDispatchPrompt
} from "../../lib/atlas.js";

const A = path.resolve(os.tmpdir(), "dsh-atlas-ws-a");
const B = path.resolve(os.tmpdir(), "dsh-atlas-ws-b");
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

const solved = ch("solved-web", {
	status: "solved",
	attempts: [{ startedAt: NOW - 50_000, endedAt: NOW - 10_000, status: "completed" }],
	flags: [{ value: "FLAG{atlas-found}", verified: true, method: "platform", evidence: "Accepted", recordedAt: NOW - 9_000 }],
	writeupPath: "/tmp/writeup.md"
});
const stuck = ch("stuck-pwn", {
	title: "B-only-pwn",
	category: "pwn",
	status: "stuck",
	workspace: B,
	attempts: [{ startedAt: NOW - 40_000, endedAt: NOW - 20_000, status: "completed" }]
});

function cellOf(atlas, key) {
	for (const col of atlas.columns) {
		for (const item of col.items) if (item.key === key) return item;
	}
	return null;
}

test("图谱类目自检通过，阶段带/形态/主类结构完整", () => {
	assert.deepEqual(validateAtlasTaxonomy(), []);
	assert.equal(CELL_STATES.length, 4);
	assert.deepEqual(CELL_STATES, ["tested-found", "tested-clear", "na", "budget-stop"]);
	assert.equal(STAGES.length, 4);
	assert.equal(FORMS[0].id, "all");
	assert.ok(CATEGORIES.length >= 8);
	for (const [form, cats] of Object.entries(FORM_CATEGORIES)) {
		assert.ok(cats.length > 0, `${form} 无可见主类`);
	}
});

test("题目状态到四态的映射确定且不猜结论", () => {
	assert.equal(stateOfChallenge(solved), "tested-found");
	assert.equal(stateOfChallenge(ch("running", { status: "running" })), "in-progress");
	assert.equal(stateOfChallenge(ch("queued", { status: "queued" })), "in-progress");
	assert.equal(stateOfChallenge(ch("exhausted", { status: "failed", attempts: [{}] })), "budget-stop");
	assert.equal(stateOfChallenge(ch("tried", { status: "stuck", attempts: [{}] })), "tested-clear");
	assert.equal(stateOfChallenge(ch("fresh", { status: "stopped" })), "untested");
	assert.equal(stateOfChallenge(ch("na", { atlas: { state: "na" } })), "na");
	assert.equal(stateOfChallenge(ch("bogus", { status: "stopped", atlas: { state: "not-a-state" } })), "untested");
});

test("显式覆盖标记（含 N/A 与原因）可点亮格子", () => {
	const marked = ch("marked", {
		atlas: { state: "tested-clear", marks: [{ key: "strategy/hint-ev", state: "na", reason: "本场无 hint 机制" }] }
	});
	const keys = cellsOfChallenge(marked).map((c) => c.key);
	assert.ok(keys.includes("mod-core/web"));
	assert.ok(keys.includes("strategy/hint-ev"));
	const mark = cellsOfChallenge(marked).find((c) => c.key === "strategy/hint-ev");
	assert.equal(mark.state, "na");
	assert.match(mark.reason, /hint/);
});

test("已解题点亮金格，阶段带推进到 flag 验证与复盘", () => {
	const atlas = buildAtlas({ challenges: [solved], workspace: A, now: NOW });
	assert.equal(atlas.ok, true);
	assert.equal(atlas.title, "AttackAtlas · CTF 解题");
	assert.equal(atlas.challenges, 1);
	assert.equal(cellOf(atlas, "mod-core/web").state, "tested-found");
	assert.equal(cellOf(atlas, "discipline/flag-real").state, "tested-found");
	assert.equal(cellOf(atlas, "ledger-writeup/flag-gate").state, "tested-found");
	assert.equal(cellOf(atlas, "ledger-writeup/writeup").state, "tested-found");
	assert.equal(cellOf(atlas, "mod-core/pwn").state, "untested", "未测格子保持暗格");
	assert.equal(atlas.stages[0].state, "done");
	assert.equal(atlas.stages[2].state, "done");
	assert.equal(atlas.stages[3].state, "done");
	assert.ok(atlas.kpi.found >= 4);
	assert.ok(atlas.kpi.coverage > 0 && atlas.kpi.coverage < 100);
});

test("矩阵只由本工作区题目推导，其他工作区题目不会点亮格子", () => {
	const mine = buildAtlas({ challenges: [solved], workspace: A, now: NOW });
	const mixed = buildAtlas({ challenges: [solved, stuck], workspace: A, now: NOW });
	assert.deepEqual(mixed.kpi, mine.kpi, "混入 B 工作区题目后 KPI 不得变化");
	const statesOf = (a) => a.columns.map((c) => c.items.map((i) => i.state));
	assert.deepEqual(statesOf(mixed), statesOf(mine), "B 工作区题目不得改变任何格子状态");
	for (const col of mixed.columns) {
		for (const item of col.items) {
			for (const ref of item.refs) {
				assert.equal(ref.workspace, A, "格子引用不得携带其他工作区题目");
			}
		}
	}
	assert.equal(cellOf(mixed, "mod-core/pwn").state, "untested");
});

test("无工作区上下文时全部格子保持暗格", () => {
	const atlas = buildAtlas({ challenges: [solved], workspace: "", now: NOW });
	assert.equal(atlas.challenges, 0);
	assert.equal(atlas.kpi.found, 0);
	assert.equal(atlas.kpi.coverage, 0);
	assert.ok(atlas.kpi.total > 0, "类目骨架仍应输出，便于空态渲染");
});

test("目标分账键按 (workspace, session, target) 三键隔离", () => {
	const k1 = atlasPartitionKey(A, "session-1", "target-x");
	const k2 = atlasPartitionKey(B, "session-1", "target-x");
	const k3 = atlasPartitionKey(A, "session-2", "target-x");
	const k4 = atlasPartitionKey(A, "session-1", "target-y");
	assert.notEqual(k1, k2, "不同工作区不得共账");
	assert.notEqual(k1, k3, "不同会话不得共账");
	assert.notEqual(k1, k4, "不同目标不得共账");
	assert.equal(k1, atlasPartitionKey(A, "session-1", "target-x"), "同键必须稳定");
	assert.notEqual(k1, atlasPartitionKey("", "session-1", "target-x"));
});

test("赛制形态过滤只显示该形态的主类", () => {
	const awd = buildAtlas({ challenges: [solved], workspace: A, form: "awd", now: NOW });
	const ids = awd.columns.map((c) => c.id);
	assert.ok(ids.includes("card-awd"));
	assert.equal(ids.includes("card-jeopardy"), false);
	assert.equal(ids.includes("card-koth"), false);
	assert.equal(awd.form, "awd");
	const all = buildAtlas({ challenges: [solved], workspace: A, form: "all", now: NOW });
	assert.ok(all.columns.length > awd.columns.length);
	const bad = buildAtlas({ challenges: [], workspace: A, form: "not-a-form", now: NOW });
	assert.equal(bad.form, "all", "非法形态回退到全部");
});

test("全局只读视图：格子引用清空，其他工作区只给统计索引", () => {
	const atlas = buildAtlas({
		challenges: [solved], allChallenges: [solved, stuck],
		workspace: A, redact: true, now: NOW
	});
	assert.equal(atlas.readonly, true);
	assert.equal(atlas.scope, "readonly-all");
	assert.equal(atlas.targets.length, 2);
	assert.equal(atlas.targets.filter((t) => t.current).length, 1);
	for (const col of atlas.columns) {
		for (const item of col.items) assert.deepEqual(item.refs, [], "只读视图不得输出题目引用");
	}
	assert.equal(JSON.stringify(atlas).includes("B-only-pwn"), false);
	assert.equal(cellOf(atlas, "mod-core/web").state, "tested-found", "本工作区格子状态仍可见");
	assert.equal(cellOf(atlas, "mod-core/pwn").state, "untested", "其他工作区格子不得合并");
});

test("双击派单指令包含格子、目标与工作区，且不写状态", () => {
	const prompt = atlasDispatchPrompt({ column: "mod-core", item: "web", target: "target-x", workspace: A });
	assert.match(prompt, /mod-core\/web/);
	assert.match(prompt, /target-x/);
	assert.match(prompt, /禁止跨工作区/);
	assert.equal(atlasDispatchPrompt({ column: "nope", item: "nope" }), "");
});
