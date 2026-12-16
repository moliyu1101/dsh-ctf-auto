import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { inferFlagHints } from "../../lib/flagcheck.js";
import { buildEnvelopeText } from "../../lib/envelope.js";
import { apply } from "../../lib/index.js";

test("inferFlagHints：前缀/格式/单 flag 与多 flag 线索", () => {
	const single = inferFlagHints("请提交 flag{...} 形式的答案，flag 在首页源码里。");
	assert.equal(single.expectedFlags, 1);
	assert.equal(single.multi, false);
	assert.ok(single.prefixes.includes("flag"));
	assert.equal(single.formatHint, "flag{...}");

	assert.equal(inferFlagHints("").expectedFlags, 1);
	assert.equal(inferFlagHints("").formatHint, "");

	const count = inferFlagHints("本题共有 2 个 flag，格式为 DASCTF{...}。");
	assert.equal(count.expectedFlags, 2);
	assert.equal(count.multi, true);
	assert.ok(count.prefixes.includes("DASCTF"));
	assert.equal(count.formatHint, "DASCTF{...}");
	assert.ok(count.reasons.length > 0);

	assert.equal(inferFlagHints("This challenge has 3 flags hidden in the binary").expectedFlags, 3);
	assert.equal(inferFlagHints("flag1 在前端，flag2 在管理后台").expectedFlags, 2);
	assert.equal(inferFlagHints("本题有多个 flag，请全部找出").expectedFlags, 2);
	assert.equal(inferFlagHints("格式：CTF{[a-z]+}").formatHint, "CTF{...}");
});

test("信封：多 flag 题显示期望数量", () => {
	const text = buildEnvelopeText({
		workspace: path.resolve("/ws/a"),
		challenges: [],
		challenge: { id: "c1", title: "T", status: "running", expectedFlags: 2, flags: [{ value: "flag{a}", verified: true }], attempts: [] },
		now: 1_800_000_000_000
	});
	assert.match(text, /已验证 flag 1\/2（多 flag，期望 2）/);
});

test("多 flag 题：逐条验证累计，集齐才置已解并写 flag.json", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-mf-root-"));
	const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-mf-ws-"));
	const tools = new Map();
	const disposers = [];
	const ctx = {
		effect(fn) { const d = fn(); if (typeof d === "function") disposers.push(d); },
		get() { return undefined; },
		webServer: { register() { return () => {}; } },
		tools: { register(tool) { tools.set(tool.name, tool); } }
	};
	apply(ctx, { rootDir: root });
	t.after(() => { for (const d of disposers.reverse()) { try { d(); } catch { /* ignore */ } } });
	const exec = { agent: { id: "main-1", session: { header: { cwd: ws } } } };

	const started = await tools.get("ctf_solve_start").execute({
		title: "Two Parts", statement: "本题共有 2 个 flag，格式为 flag{...}。flag1 在前端，flag2 在后台。"
	}, exec);
	assert.equal(started.ok, true);
	const id = started.id;
	const ev = "本地运行 solve.py 复现并输出该 flag，校验脚本通过";

	const r1 = await tools.get("ctf_flag_record").execute({ id, flag: "flag{part1}", verified: true, evidence: ev }, exec);
	assert.equal(r1.ok, true);
	assert.equal(r1.verified, true, JSON.stringify(r1));
	assert.equal(r1.expectedFlags, 2);
	assert.equal(r1.verifiedCount, 1);
	assert.equal(r1.complete, false);
	assert.notEqual(r1.status, "solved");
	assert.equal(fs.existsSync(path.join(started.dir, "flag.json")), false, "未集齐不写 flag.json");

	const r2 = await tools.get("ctf_flag_record").execute({ id, flag: "flag{part2}", verified: true, evidence: ev }, exec);
	assert.equal(r2.complete, true);
	assert.equal(r2.verifiedCount, 2);
	assert.equal(r2.status, "solved");
	assert.equal(fs.existsSync(path.join(started.dir, "flag.json")), true, "集齐写 flag.json");

	// 显式 expectedFlags 覆盖题面推断
	const explicit = await tools.get("ctf_solve_start").execute({ title: "NoHint", statement: "没有线索的题面", expectedFlags: 2 }, exec);
	const ex = await tools.get("ctf_flag_record").execute({ id: explicit.id, flag: "flag{only1}", verified: true, evidence: ev }, exec);
	assert.equal(ex.complete, false);
	assert.equal(ex.expectedFlags, 2);
});