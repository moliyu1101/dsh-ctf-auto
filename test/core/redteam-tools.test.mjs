import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { apply } from "../../lib/index.js";

function makeHost(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-rt-root-"));
	const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-rt-tool-ws-"));
	const tools = new Map();
	const contexts = [];
	const disposers = [];
	const ctx = {
		effect(fn) { const d = fn(); if (typeof d === "function") disposers.push(d); },
		get(name) {
			if (name === "agentPresets") return { composedPreset: () => "redteam-auto" };
			return undefined;
		},
		webServer: { register() { return () => {}; } },
		tools: { register(tool) { tools.set(tool.name, tool); }, guard() {} },
		on() { return () => {}; },
		systemPrompt: { context(def) { contexts.push(def); return () => {}; } }
	};
	apply(ctx, { rootDir: root });
	t.after(() => { for (const d of disposers.reverse()) { try { d(); } catch { /* ignore */ } } });
	return { root, ws, tools, exec: { agent: { id: "rt-1", session: { header: { cwd: ws } }, ctx: {} } } };
}

test("rt_* 工具端到端：创建 → 范围门 → finding → 证据 → 验证 → 报告 → 收口", async (t) => {
	const { ws, tools, exec } = makeHost(t);
	const call = (name, args = {}) => tools.get(name).execute(args, exec);

	const created = await call("rt_engagement_create", { name: "内网评估", client: "Acme", mode: "pentest", targets: ["intranet.acme.test"] });
	assert.equal(created.ok, true);
	const id = created.engagement.id;
	assert.equal(created.engagement.mode, "pentest");

	// G-SCOPE：范围外资产拒绝
	const outOfScope = await call("rt_finding_record", { engagementId: id, title: "外网漏洞", asset: "other.example.com", severity: "high" });
	assert.equal(outOfScope.ok, false);
	assert.match(outOfScope.error, /G-SCOPE/);
	// 范围检查工具
	const checkOut = await call("rt_scope_check", { engagementId: id, asset: "other.example.com" });
	assert.equal(checkOut.ok, true, JSON.stringify(checkOut));
	assert.equal(checkOut.inScope, false);
	const checkIn = await call("rt_scope_check", { engagementId: id, asset: "https://intranet.acme.test/admin" });
	assert.equal(checkIn.inScope, true);

	// 范围更新后可登记
	const upd = await call("rt_engagement_update_scope", { engagementId: id, targets: ["intranet.acme.test", "10.20.0.0/24"], exclusions: ["10.20.0.5"] });
	assert.equal(upd.ok, true);
	assert.equal(upd.engagement.scope.targets.length, 2);
	const rec = await call("rt_finding_record", { engagementId: id, title: "弱口令", asset: "10.20.0.8", severity: "medium", category: "credential", summary: "admin/admin 可登录管理后台" });
	assert.equal(rec.ok, true);
	const findingId = rec.finding.id;

	// G-EVIDENCE + G-REVIEW
	const noEv = await call("rt_finding_verify", { engagementId: id, findingId, reviewer: "李四", note: "登录后台成功并看到管理员页面截图与日志" });
	assert.equal(noEv.ok, false);
	assert.match(noEv.error, /G-EVIDENCE/);
	const ev = await call("rt_evidence_add", { engagementId: id, findingId, kind: "output", source: "curl /admin/login", content: "HTTP 200 Set-Cookie: session=...; dashboard title=管理后台" });
	assert.equal(ev.ok, true);
	const verified = await call("rt_finding_verify", { engagementId: id, findingId, reviewer: "李四", note: "已复跑登录请求，HTTP 200 且返回管理后台页面，证据可复现" });
	assert.equal(verified.ok, true);
	assert.equal(verified.finding.status, "verified");

	// 报告（G-REPORT 通过）写盘 + 收口
	const report = await call("rt_report_generate", { engagementId: id });
	assert.equal(report.ok, true);
	assert.ok(fs.existsSync(report.path));
	assert.match(report.path.replace(/\\/g, "/"), /\.ctf-auto\/redteam\/eng-.*-report\.md$/);
	assert.match(report.markdown, /弱口令/);
	const listed = await call("rt_finding_list", { engagementId: id, status: "verified" });
	assert.equal(listed.rows.length, 1);
	const closed = await call("rt_engagement_close", { engagementId: id });
	assert.equal(closed.ok, true);
	assert.equal(closed.engagement.status, "closed");
	// 收口后禁止再登记
	const afterClose = await call("rt_finding_record", { engagementId: id, title: "新发现", asset: "intranet.acme.test" });
	assert.equal(afterClose.ok, false);
	// list / get
	const list = await call("rt_engagement_list");
	assert.equal(list.rows.length, 1);
	const got = await call("rt_engagement_get", { id });
	assert.equal(got.ok, true);
	assert.equal(got.findings.length, 1);
	assert.equal(got.chainOk, true);
});