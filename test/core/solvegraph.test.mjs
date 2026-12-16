import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createSolveGraphStore, GRAPH_TYPES } from "../../lib/solvegraph.js";
import { buildWorkerPrompt } from "../../lib/workers.js";
import { apply } from "../../lib/index.js";

function tmpStore(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-graph-"));
	t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
	return createSolveGraphStore(path.join(dir, "graphs"));
}

test("solvegraph：六类节点写入、查询过滤与 evidence 路径校验", (t) => {
	const g = tmpStore(t);
	const cid = "c1";
	assert.ok(GRAPH_TYPES.includes("intent"));
	assert.equal(g.post(cid, { type: "fact", text: "题目给了 RSA 公钥 n/e 与密文" }).ok, true);
	assert.equal(g.post(cid, { type: "fact", text: "" }).ok, false);
	const intent = g.post(cid, { type: "intent", text: "尝试低指数攻击 e=3", owner: "w1" }, { author: "w1" });
	assert.equal(intent.ok, true);
	assert.equal(intent.entry.status, "active");
	assert.ok(intent.entry.leaseUntil > Date.now());
	assert.equal(g.post(cid, { type: "route", text: "Wiener 连分数攻击", state: "open" }).ok, true);
	assert.equal(g.post(cid, { type: "route", text: "共模攻击", state: "dead" }).ok, true);
	assert.equal(g.post(cid, { type: "route", text: "路径状态非法", state: "bogus" }).entry.state, "open");
	assert.equal(g.post(cid, { type: "evidence", path: "artifacts/out.txt", note: "明文" }).ok, true);
	assert.equal(g.post(cid, { type: "evidence", path: "/etc/passwd" }).ok, false);
	assert.equal(g.post(cid, { type: "evidence", path: "../other/flag" }).ok, false);
	assert.equal(g.post(cid, { type: "flag_candidate", value: "flag{test}" }).ok, true);
	assert.equal(g.post(cid, { type: "platform_verdict", platformStatus: "incorrect", accepted: false, flag: "flag{test}", message: "wrong" }).ok, true);
	assert.equal(g.post(cid, { type: "unknown", text: "x" }).ok, false);

	assert.equal(g.query(cid, { type: "fact" }).total, 1);
	assert.equal(g.query(cid, { type: "route", status: "dead" }).total, 1);
	assert.equal(g.query(cid, { q: "低指数" }).total, 1);
	assert.equal(g.query(cid, { type: "flag_candidate", status: "candidate" }).total, 1);
	assert.equal(g.query(cid, { type: "platform_verdict", status: "rejected" }).total, 1);
	assert.equal(g.query(cid, { limit: 2 }).rows.length, 2);
	assert.ok(g.query(cid, { limit: 2 }).rows[0].seq > g.query(cid, { limit: 2 }).rows[1].seq, "按时间倒序");
});

test("solvegraph：intent 冲突/续租/释放权限/租约过期", (t) => {
	const g = tmpStore(t);
	const cid = "c2";
	const t0 = 1_800_000_000_000;
	const a = g.post(cid, { type: "intent", text: "试 SQL 注入 login 接口", owner: "w1" }, { now: t0 });
	assert.equal(a.conflict, false);
	// 同方向、不同 owner → 冲突，不插入新节点
	const b = g.post(cid, { type: "intent", text: "试  sql 注入   login 接口", owner: "w2" }, { now: t0 + 1000 });
	assert.equal(b.ok, true);
	assert.equal(b.conflict, true);
	assert.equal(b.entry.id, a.entry.id);
	assert.equal(g.query(cid, { type: "intent" }, t0 + 1000).total, 1);
	// 同 owner 重发 → 续租
	const renewed = g.post(cid, { type: "intent", text: "试 SQL 注入 login 接口", owner: "w1", ttlSec: 60 }, { now: t0 + 2000 });
	assert.equal(renewed.renewed, true);
	assert.equal(renewed.entry.leaseUntil, t0 + 2000 + 60000);
	// 释放权限：非 owner 拒绝；owner 成功
	assert.equal(g.release(cid, a.entry.id, { author: "w2", result: "x", now: t0 + 3000 }).ok, false);
	const done = g.release(cid, a.entry.id, { author: "w1", result: "登录框无注入点，转 XSS", now: t0 + 3000 });
	assert.equal(done.ok, true);
	assert.equal(done.entry.status, "done");
	assert.match(done.entry.result, /XSS/);
	// 过期：新 intent 租约 30s，时间推进后查询自动标记 expired
	const c = g.post(cid, { type: "intent", text: "试 JWT 弱密钥", owner: "w3", ttlSec: 30 }, { now: t0 });
	assert.equal(c.entry.status, "active");
	const q = g.query(cid, { type: "intent", status: "expired" }, t0 + 31000);
	assert.equal(q.total, 1);
	assert.equal(q.rows[0].id, c.entry.id);
	// 过期后同方向可再次 claim
	const d = g.post(cid, { type: "intent", text: "试 JWT 弱密钥", owner: "w2" }, { now: t0 + 32000 });
	assert.equal(d.conflict, false);
});

test("solvegraph.digest：包含活跃方向/已死路径/事实，且受 maxChars 限制", (t) => {
	const g = tmpStore(t);
	const cid = "c3";
	assert.equal(g.digest(cid, 1200), "", "空图谱返回空串");
	g.post(cid, { type: "fact", text: "服务端返回 Server: nginx/1.18" });
	g.post(cid, { type: "intent", text: "扫描备份文件", owner: "w1" });
	g.post(cid, { type: "route", text: "目录爆破", state: "dead" });
	g.post(cid, { type: "route", text: "备份文件下载", state: "open" });
	const d = g.digest(cid, 1200);
	assert.match(d, /共享解题图谱/);
	assert.match(d, /\[w1\] 扫描备份文件/);
	assert.match(d, /已判死路径/);
	assert.match(d, /目录爆破/);
	assert.match(d, /Server: nginx/);
	const short = g.digest(cid, 220);
	assert.ok(short.length <= 220, `length=${short.length}`);
});

test("buildWorkerPrompt 注入图谱摘要", () => {
	const base = buildWorkerPrompt({ challenge: { id: "c1", title: "T", dir: "/x" }, task: "看路由", n: 2 });
	assert.match(base, /ctf_graph_query/);
	assert.equal(base.includes("共享解题图谱（宿主维护"), false);
	const withGraph = buildWorkerPrompt({ challenge: { id: "c1", title: "T", dir: "/x" }, task: "看路由", n: 2, graphDigest: "## 共享解题图谱（宿主维护 · 题目 c1）\n- 活跃方向" });
	assert.match(withGraph, /共享解题图谱（宿主维护/);
	assert.match(withGraph, /## 题面/);
});

test("index 接线：ctf_graph_* 工具可读写图谱，recordFlag 自动写入 flag_candidate", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-graph-root-"));
	const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-graph-ws-"));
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
	const started = await tools.get("ctf_solve_start").execute({ title: "Graph", statement: "test" }, exec);
	assert.equal(started.ok, true);
	const id = started.id;

	const posted = await tools.get("ctf_graph_post").execute({ id, type: "intent", text: "尝试弱口令爆破" }, exec);
	assert.equal(posted.ok, true);
	assert.equal(posted.conflict, false);
	const conflict = await tools.get("ctf_graph_post").execute({ id, type: "intent", text: "尝试弱口令爆破", owner: "worker-x" }, exec);
	assert.equal(conflict.conflict, true);
	const fact = await tools.get("ctf_graph_post").execute({ id, type: "fact", text: "登录口无验证码" }, exec);
	assert.equal(fact.ok, true);
	const route = await tools.get("ctf_graph_post").execute({ id, type: "route", text: "admin/admin", state: "dead" }, exec);
	assert.equal(route.ok, true);
	// recordFlag 自动写入 flag_candidate
	const rec = await tools.get("ctf_flag_record").execute({ id, flag: "flag{x}", verified: false, evidence: "not yet" }, exec);
	assert.equal(rec.ok, true);
	const flags = await tools.get("ctf_graph_query").execute({ id, type: "flag_candidate" }, exec);
	assert.equal(flags.total, 1);
	assert.equal(flags.rows[0].value, "flag{x}");
	// digest + release
	const digest = await tools.get("ctf_graph_digest").execute({ id }, exec);
	assert.equal(digest.ok, true);
	assert.match(digest.digest, /admin\/admin/);
	const rel = await tools.get("ctf_graph_release").execute({ id, entryId: posted.entry.id, result: "无弱口令，转 JWT" }, exec);
	assert.equal(rel.ok, true);
	assert.equal(rel.entry.status, "done");
	// 跨工作区访问被拒
	const other = { agent: { id: "main-2", session: { header: { cwd: path.join(ws, "other") } } } };
	const denied = await tools.get("ctf_graph_query").execute({ id }, other);
	assert.equal(denied.ok, false);
});