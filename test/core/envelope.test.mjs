import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { ENVELOPE_TAG, ENVELOPE_MAX_CHARS, buildEnvelopeText, createEnvelopeController, formatRemaining } from "../../lib/envelope.js";

const WS = path.resolve(path.sep + "ws", "alpha");
const MIN = 60_000;
const NOW = 1_770_000_000_000;

function challenge(patch = {}) {
	return {
		id: "c1", title: "ez-web", category: "web", status: "running", workspace: WS,
		flags: [{ value: "flag{a}", verified: true }], attempts: [{}, {}], maxAttempts: 3,
		...patch
	};
}

const contestEndgame = { name: "秋季赛", startsAt: NOW - 80 * MIN, endsAt: NOW + 20 * MIN, endgameRatio: 0.2, endgameLeadMs: 10 * MIN };
const contestNormal = { name: "秋季赛", startsAt: NOW - 10 * MIN, endsAt: NOW + 3 * 60 * MIN, endgameRatio: 0.2, endgameLeadMs: 10 * MIN };

test("formatRemaining 输出小时/分钟", () => {
	assert.equal(formatRemaining(0), "0m");
	assert.equal(formatRemaining(90_000), "1m");
	assert.equal(formatRemaining(45 * MIN), "45m");
	assert.equal(formatRemaining(125 * MIN), "2h5m");
});

test("信封包含工作区/比赛阶段/题板计数/当前题/规则", () => {
	const text = buildEnvelopeText({
		workspace: WS,
		challenges: [challenge(), challenge({ id: "c2", status: "queued" }), challenge({ id: "c3", status: "solved" }), challenge({ id: "c4", status: "stuck", flags: [], attempts: [] })],
		contest: contestEndgame,
		challenge: challenge(),
		now: NOW
	});
	assert.ok(text.startsWith(`<${ENVELOPE_TAG}>`) && text.includes(`</${ENVELOPE_TAG}>`));
	assert.match(text, /工作区：alpha/);
	assert.match(text, /阶段：endgame/);
	assert.match(text, /剩余 20m/);
	assert.match(text, /收官提醒：/);
	assert.match(text, /共 4 题（运行 1 · 排队 1 · 已解 1 · 卡住 1）/);
	assert.match(text, /当前题：ez-web\[web\]｜解题中｜已验证 flag 1\/1｜尝试 2\/3/);
	assert.match(text, /规则：未验证 flag 不提交/);
	assert.equal(text.includes("{"), false, "花括号已转全角，避免 prompt 模板插值");
});

test("无比赛 / 比赛结束 / 无当前题 分支", () => {
	const idle = buildEnvelopeText({ workspace: WS, challenges: [], contest: null, challenge: null, now: NOW });
	assert.match(idle, /比赛：未设置/);
	const ended = buildEnvelopeText({ workspace: WS, challenges: [], contest: { name: "x", startsAt: NOW - 2 * 60 * MIN, endsAt: NOW - MIN }, now: NOW });
	assert.match(ended, /阶段：ended/);
	assert.match(ended, /已结束/);
	const normal = buildEnvelopeText({ workspace: WS, challenges: [], contest: contestNormal, now: NOW });
	assert.match(normal, /阶段：normal/);
	assert.equal(buildEnvelopeText({ workspace: "" }), "");
});

test("长度上限：输出不超过 maxChars 且仍闭合标签", () => {
	const many = Array.from({ length: 40 }, (_, i) => challenge({ id: `c${i}`, title: `非常非常长的题目名称-${i}`.repeat(3), status: i % 2 ? "stuck" : "running" }));
	const text = buildEnvelopeText({ workspace: WS, challenges: many, contest: contestEndgame, challenge: many[0], now: NOW, maxChars: 300 });
	assert.ok(text.length <= 300, `length=${text.length}`);
	assert.ok(text.includes(`</${ENVELOPE_TAG}>`));
	const text2 = buildEnvelopeText({ workspace: WS, challenges: many, contest: contestEndgame, challenge: many[0], now: NOW, maxChars: ENVELOPE_MAX_CHARS });
	assert.ok(text2.length <= ENVELOPE_MAX_CHARS);
});

test("控制器：仅 preset 命中时投递；文本不变不重复记账；状态变化 rev 递增", () => {
	const injections = [];
	let state = { status: "running" };
	const controller = createEnvelopeController({
		presetId: "ctf-auto",
		maxChars: 1200,
		now: () => NOW,
		resolvePreset: (agent) => agent.preset,
		snapshotOf: (agent) => ({ workspace: WS, challenges: [{ ...challenge(), status: state.status }], contest: contestNormal, challenge: { ...challenge(), status: state.status } }),
		onInjection: (record) => injections.push(record)
	});
	assert.equal(controller.text({ id: "a", preset: "other" }), "");
	assert.equal(injections.length, 0);
	const first = controller.text({ id: "a", preset: "ctf-auto" });
	assert.ok(first.includes(ENVELOPE_TAG));
	assert.equal(injections.length, 1);
	assert.equal(injections[0].rev, 1);
	const second = controller.text({ id: "a", preset: "ctf-auto" });
	assert.equal(second, first);
	assert.equal(injections.length, 1, "同文本不重复记账");
	state = { status: "stuck" };
	const third = controller.text({ id: "a", preset: "ctf-auto" });
	assert.notEqual(third, first);
	assert.equal(injections.length, 2);
	assert.equal(injections[1].rev, 2);
	// 不同 agent 独立计数
	controller.text({ id: "b", preset: "ctf-auto" });
	assert.equal(injections.length, 3);
	assert.equal(injections[2].rev, 1);
});