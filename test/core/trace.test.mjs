import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
	ARGS_CAP, RESULT_CAP, argsTextOf, resultTextOf, callIdOfResult, isErrorResult,
	classifyOutcome, createTraceStore, createCapture
} from "../../lib/trace.js";

const A = path.resolve(path.sep + "ws", "alpha");
const B = path.resolve(path.sep + "ws", "beta");

function tmpFile() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-trace-"));
	return path.join(dir, "traces.jsonl");
}

test("argsTextOf / resultTextOf：截断与文本抽取", () => {
	assert.equal(argsTextOf({ command: "ls" }).includes('"ls"'), true);
	assert.ok(argsTextOf({ command: "x".repeat(ARGS_CAP * 2) }).length <= ARGS_CAP);
	assert.equal(resultTextOf([{ type: "text", text: "hello" }, { type: "text", text: "world" }]), "hello\nworld");
	assert.equal(resultTextOf({ content: [{ type: "text", text: "nested" }] }), "nested");
	assert.ok(resultTextOf("y".repeat(RESULT_CAP * 2)).length <= RESULT_CAP);
	assert.equal(resultTextOf(null), "");
});

test("callIdOfResult / isErrorResult 两种事件形态", () => {
	assert.equal(callIdOfResult({ data: { message: { source: { callId: "c1" } } } }), "c1");
	assert.equal(callIdOfResult({ data: { message: { content: [{ type: "tool_result", toolCallId: "c2" }] } } }), "c2");
	assert.equal(callIdOfResult({ data: {} }), "");
	assert.equal(isErrorResult({ data: { error: "boom" } }), true);
	assert.equal(isErrorResult({ data: { message: { content: [{ isError: true }] } } }), true);
	assert.equal(isErrorResult({ data: { message: { content: [{ type: "text", text: "ok" }] } } }), false);
});

test("classifyOutcome：error / blocked / empty / ok", () => {
	assert.equal(classifyOutcome({ data: { error: "x" } }, "whatever"), "error");
	assert.equal(classifyOutcome({}, "HTTP 403 Forbidden by WAF"), "blocked");
	assert.equal(classifyOutcome({}, "429 Too Many Requests"), "blocked");
	assert.equal(classifyOutcome({}, "   "), "empty");
	assert.equal(classifyOutcome({}, "flag{ok}"), "ok");
});

test("store：append / search 工作区隔离 / get / recent / 保留上限", () => {
	const file = tmpFile();
	const store = createTraceStore(file, { maxRows: 3, retentionDays: 14 });
	const now = Date.now();
	for (let i = 1; i <= 5; i += 1) {
		store.append({
			id: `tr_${i}`, callId: `c${i}`, ts: new Date(now + i).toISOString(), tsMs: now + i,
			workspace: A, session: "s1", tool: i % 2 ? "bash" : "read",
			args: `cmd-${i}`, result: `res-${i} ${i === 2 ? "WAF blocked" : ""}`, outcome: i === 2 ? "blocked" : "ok", rows: i === 5 ? 4 : 1
		});
	}
	store.append({ id: "tr_b", callId: "cb", ts: new Date(now).toISOString(), tsMs: now, workspace: B, session: "s2", tool: "bash", args: "cmd-b", result: "res-b", outcome: "ok", rows: 1 });
	const searchA = store.search({ workspace: A, limit: 10 });
	assert.equal(searchA.rows.every((r) => r.workspace === A || r.id !== "tr_b"), true);
	assert.equal(searchA.rows.some((r) => r.id === "tr_b"), false, "工作区隔离：看不到 B");
	assert.equal(searchA.total, 4, "rows=4 超过 maxRows=3 被过滤");
	assert.equal(searchA.rows[0].id, "tr_4", "按时间倒序");
	assert.equal(store.search({ workspace: A, query: "waf", limit: 10 }).total, 1);
	assert.equal(store.search({ workspace: A, tool: "bash", limit: 10 }).total >= 1, true);
	assert.equal(store.get({ workspace: A, id: "tr_1" }).args, "cmd-1");
	assert.equal(store.get({ workspace: B, id: "tr_1" }), null, "跨工作区 get 拒绝");
	assert.equal(store.recent({ workspace: A, limit: 2 }).length, 2);
	assert.equal(store.recent({ workspace: A, tool: "read", limit: 10 }).every((r) => r.tool === "read"), true);
});

test("capture：tool/call 与 tool/result 按 callId 配对，只记录 tracked 会话", () => {
	const file = tmpFile();
	const store = createTraceStore(file, {});
	let t = Date.now();
	const capture = createCapture({
		store,
		now: () => t++,
		resolveSession: (sid) => (sid === "s1" ? { tracked: true, workspace: A } : { tracked: false })
	});
	const subject = { id: "s1", header: { cwd: A } };
	capture.onEvent(subject, { type: "tool/call", data: { callId: "call-1", name: "bash", arguments: { command: "curl http://x" } } });
	assert.equal(capture.inflight.size, 1);
	// result 先到（另一 call）无配对 → 丢弃
	capture.onEvent(subject, { type: "tool/result", data: { message: { source: { callId: "ghost" }, content: [{ type: "text", text: "nope" }] } } });
	capture.onEvent(subject, { type: "tool/result", data: { message: { source: { callId: "call-1" }, content: [{ type: "text", text: "200 OK" }] } } });
	assert.equal(capture.inflight.size, 0);
	// 未 tracked 会话不入库
	capture.onEvent({ id: "s2" }, { type: "tool/call", data: { callId: "call-2", name: "read", arguments: {} } });
	capture.onEvent({ id: "s2" }, { type: "tool/result", data: { message: { source: { callId: "call-2" }, content: [{ type: "text", text: "x" }] } } });
	const res = store.search({ workspace: A, limit: 10 });
	assert.equal(res.total, 1);
	assert.equal(res.rows[0].tool, "bash");
	assert.equal(res.rows[0].outcome, "ok");
	const row = store.get({ workspace: A, id: res.rows[0].id });
	assert.match(row.args, /curl http:\/\/x/);
	assert.match(row.result, /200 OK/);
	// 错误结果分类
	capture.onEvent(subject, { type: "tool/call", data: { callId: "call-3", name: "bash", arguments: { command: "fail" } } });
	capture.onEvent(subject, { type: "tool/result", data: { message: { content: [{ toolCallId: "call-3", isError: true, type: "text", text: "boom" }] } } });
	assert.equal(store.search({ workspace: A, query: "boom", limit: 10 }).rows[0].outcome, "error");
});