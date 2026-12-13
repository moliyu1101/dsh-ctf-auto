import test from "node:test";
import assert from "node:assert/strict";

import {
	normalizeContest, contestPhase, moduleAffinity, rankQueue, pickNext,
	scoreQueued, challengeValue, challengeSolves, challengePriority
} from "../../lib/strategy.js";

const T0 = 1_770_000_000_000;
const MIN = 60_000;
const NOW = T0 + 60 * MIN;

function ch(id, patch = {}) {
	return {
		id, title: id, status: "queued", category: "misc", createdAt: T0, attempts: [],
		...patch
	};
}
const ids = (rows) => rows.map((row) => row.id);
const reasonsOf = (rows, id) => rows.find((row) => row.id === id).reasons.map((reason) => reason.key);

/** 固定夹具：B 分值最高且无人解出；A 属擅长模块；C 已试两次且无分值；D 全无加权。 */
function fixture() {
	return [
		ch("A", { category: "web", createdAt: T0, platform: { value: 100, solves: 5 } }),
		ch("B", { category: "crypto", createdAt: T0 + 1 * MIN, platform: { value: 500, solves: 0 } }),
		ch("C", { category: "pwn", createdAt: T0 + 2 * MIN, attempts: [{}, {}] }),
		ch("D", { category: "misc", createdAt: T0 + 3 * MIN })
	];
}
const AFFINITY = moduleAffinity([
	{ category: "web", status: "solved" }, { category: "web", status: "solved" },
	{ category: "web", status: "stuck" }, { category: "web", status: "stopped" }
]);
const SMART = { mode: "smart", now: NOW, affinity: AFFINITY };

test("比赛窗口归一：空值不建窗口，时间字符串与数字都可用，比例有上下限", () => {
	assert.equal(normalizeContest(null), null);
	assert.equal(normalizeContest({}), null);
	assert.equal(normalizeContest({ name: "   " }), null);
	const iso = normalizeContest({ name: "校赛", endsAt: "2026-12-31T12:00:00+08:00", endgameRatio: 0.9 });
	assert.equal(iso.name, "校赛");
	assert.equal(Number.isFinite(iso.endsAt), true);
	assert.equal(iso.endgameRatio, 0.5, "收官比例上限 50%");
	assert.equal(normalizeContest({ endsAt: 123 }).endgameRatio, 0.15, "默认收官比例 15%");
	const lateStart = normalizeContest({ endsAt: 200, startsAt: 300 });
	assert.equal(lateStart.startsAt, 0, "开始时间晚于结束时间时丢弃开始时间");
});

test("比赛阶段：未设 / 比赛中 / 收官 / 已结束", () => {
	assert.equal(contestPhase(null, NOW).phase, "idle");
	assert.equal(contestPhase({ name: "只有名字" }, NOW).phase, "idle", "无结束时间不做阶段判定");

	const normal = contestPhase({ name: "a", endsAt: NOW + 10 * 60 * MIN }, NOW);
	assert.equal(normal.phase, "normal");
	assert.equal(normal.remainingMs, 10 * 60 * MIN);
	assert.deepEqual(normal.advice, []);

	// 没有开始时间：距结束不足 45 分钟即收官
	const lead = contestPhase({ name: "a", endsAt: NOW + 30 * MIN }, NOW);
	assert.equal(lead.phase, "endgame");
	assert.ok(lead.advice.some((line) => /未提交对账/.test(line)));

	// 有开始时间：按剩余比例判定
	const ratio = contestPhase({ name: "a", startsAt: NOW - 8 * 60 * MIN, endsAt: NOW + 60 * MIN }, NOW);
	assert.equal(ratio.phase, "endgame", "剩余 1/9 ≈ 11% 已低于 15% 收官线");
	assert.match(ratio.basis, /剩余 11%/);
	const early = contestPhase({ name: "a", startsAt: NOW - 60 * MIN, endsAt: NOW + 8 * 60 * MIN }, NOW);
	assert.equal(early.phase, "normal");

	const ended = contestPhase({ name: "a", endsAt: NOW - MIN }, NOW);
	assert.equal(ended.phase, "ended");
	assert.equal(ended.remainingMs, 0);
});

test("擅长模块使用平滑解出率，单题解出不会被当成 100% 擅长", () => {
	const map = moduleAffinity([{ category: "web", status: "solved" }, { category: "pwn", status: "stuck" }, { category: "pwn", status: "failed" }]);
	assert.equal(map.get("web").rate, 0.67);
	assert.equal(map.get("pwn").rate, 0.25, "(0+1)/(2+2)");
	assert.equal(map.has(""), false, "无模块的题不参与统计");
});

test("fifo：保持入队顺序，手动优先级仍然生效", () => {
	const list = fixture();
	assert.deepEqual(ids(rankQueue(list, { mode: "fifo", now: NOW })), ["A", "B", "C", "D"]);
	list[3].priority = "high";
	assert.deepEqual(ids(rankQueue(list, { mode: "fifo", now: NOW })), ["D", "A", "B", "C"]);
	list[0].priority = "low";
	assert.deepEqual(ids(rankQueue(list, { mode: "fifo", now: NOW })), ["D", "B", "C", "A"]);
	assert.equal(rankQueue(list, { mode: "not-a-mode", now: NOW })[0].id, "D", "非法模式回退为 fifo");
});

test("value：分值高者优先，同分先入队者优先", () => {
	const rows = rankQueue(fixture(), { mode: "value", now: NOW });
	assert.deepEqual(ids(rows), ["B", "A", "C", "D"]);
	assert.deepEqual(reasonsOf(rows, "B"), ["value"], "分值模式不做擅长度与让位加权");
});

test("smart：分值 / 首通 / 擅长模块 / 等待时长共同决定顺序", () => {
	const rows = rankQueue(fixture(), SMART);
	assert.deepEqual(ids(rows), ["B", "A", "D", "C"]);
	const by = Object.fromEntries(rows.map((row) => [row.id, row]));
	assert.equal(by.B.score, 55.83, "40 分值 + 6 首通 + 9.83 等待");
	assert.ok(reasonsOf(rows, "B").includes("first-blood"));
	assert.equal(by.A.score, 28, "8 分值 + 10 擅长（解出率 50%）+ 10 等待");
	assert.deepEqual(reasonsOf(rows, "A"), ["value", "affinity", "wait"]);
	assert.deepEqual(reasonsOf(rows, "C"), ["rotate", "wait"], "两次尝试无结果 → 卡点让位");
	assert.equal(by.C.score, -5.33);
});

test("smart：卡点让位只在已有多次尝试时发生，新题不受影响", () => {
	const fresh = ch("C", { category: "pwn", createdAt: T0 + 2 * MIN });
	const other = ch("D", { category: "misc", createdAt: T0 + 3 * MIN });
	assert.deepEqual(ids(rankQueue([other, fresh], SMART)), ["C", "D"], "都未尝试时先入队者在前");
	assert.deepEqual(ids(rankQueue([other, fixture()[2]], SMART)), ["D", "C"], "C 已试两次后让位给新题");
});

test("smart：等待时长保证低分题不会饿死", () => {
	const old = ch("OLD", { createdAt: T0 });
	const recent = ch("RECENT", { createdAt: T0 + 50 * MIN });
	assert.deepEqual(ids(rankQueue([recent, old], SMART)), ["OLD", "RECENT"]);
});

test("smart：收官阶段先收已开题，非擅长模块的新题让位", () => {
	const open = ch("OPEN", { category: "pwn", createdAt: T0, attempts: [{}] });
	const soft = ch("SOFT", { category: "web", createdAt: T0 + MIN });
	const hard = ch("HARD", { category: "misc", createdAt: T0 + 2 * MIN });
	const normal = rankQueue([soft, hard, open], SMART);
	assert.deepEqual(ids(normal), ["SOFT", "OPEN", "HARD"]);
	const endgame = rankQueue([soft, hard, open], { ...SMART, phase: "endgame" });
	assert.equal(endgame[0].id, "OPEN", "收官：先收已开题");
	assert.ok(reasonsOf(endgame, "OPEN").includes("endgame-open"));
	assert.ok(reasonsOf(endgame, "SOFT").includes("endgame-soft"));
	assert.ok(reasonsOf(endgame, "HARD").includes("endgame-hard"));
});

test("手动优先级压过一切自动加权", () => {
	const list = fixture();
	list[3].priority = "high";
	assert.equal(rankQueue(list, SMART)[0].id, "D");
	list[1].priority = "low";
	assert.equal(rankQueue(list, SMART).at(-1).id, "B", "分值最高的题被手动靠后");
	assert.equal(challengePriority({ priority: "HIGH" }), "high");
	assert.equal(challengePriority({ priority: "weird" }), "normal");
});

test("比赛阶段按题目所属工作区解析，不同工作区互不影响", () => {
	const list = [ch("X", { workspace: "A", createdAt: T0 }), ch("Y", { workspace: "B", createdAt: T0, attempts: [{}] })];
	const rows = rankQueue(list, {
		mode: "smart", now: NOW,
		contextOf: (c) => (c.workspace === "B" ? { phase: "endgame" } : { phase: "normal" })
	});
	assert.equal(rows[0].id, "Y", "只有 B 工作区处于收官阶段");
	assert.deepEqual(reasonsOf(rows, "X"), ["wait"], "A 工作区不在收官阶段，只有等待时长加权");
});

test("pickNext 跳过不满足槽位约束的题，并保持 fifo 兼容", () => {
	const list = fixture();
	assert.equal(pickNext(list, SMART).id, "B");
	assert.equal(pickNext(list, SMART, (c) => c.id !== "B").id, "A", "B 被靶机串行约束跳过后取下一个");
	assert.equal(pickNext(list, { mode: "fifo", now: NOW }).id, "A");
	assert.equal(pickNext(list, SMART, () => false), undefined);
	assert.equal(pickNext([], SMART), undefined);
	assert.deepEqual(rankQueue([], SMART), []);
});

test("平台分值与解出人数读取；非法数据按无值处理", () => {
	assert.equal(challengeValue(ch("a", { platform: { value: 300 } })), 300);
	assert.equal(challengeValue(ch("b", { value: 120 })), 120, "未带平台信息时回退到题目自身分值");
	assert.equal(challengeValue(ch("c", { platform: { value: "abc" } })), 0);
	assert.equal(challengeSolves(ch("d", { platform: { solves: 0 } })), 0, "0 人解出必须与「未知」区分");
	assert.equal(challengeSolves(ch("e")), null);
	assert.equal(scoreQueued(null, SMART).score, 0);
});
