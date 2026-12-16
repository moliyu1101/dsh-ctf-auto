import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
	assetInScope, parseAsset, verifyEvidenceChain, buildEngagementReport, reportGate,
	createEngagementStore, ENGAGEMENT_MODES, SEVERITIES, REDTEAM_PRESET_ID
} from "../../lib/engagement.js";
import { buildRedteamPresetDefinition, REDTEAM_PRESET_ID as PRESET_RT_ID } from "../../lib/preset.js";

const WS = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-rt-ws-"));
const T0 = Date.now();

function newStore(t) {
	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ctf-rt-store-")), "engagements.json");
	const store = createEngagementStore(file);
	t.after(() => { try { fs.rmSync(path.dirname(file), { recursive: true, force: true }); } catch { /* ignore */ } });
	return { store, file };
}

test("parseAsset 与 assetInScope：域名/通配/子域/CIDR/URL 路径/本地路径/排除项/时间窗", () => {
	assert.equal(parseAsset("https://app.example.com/login").host, "app.example.com");
	assert.equal(parseAsset("10.0.0.5").kind, "ip");
	assert.equal(parseAsset("src/app.py").kind, "path");

	const eng = {
		workspace: WS,
		scope: {
			targets: [{ value: "*.example.com" }, { value: "10.0.0.0/24" }, { value: "https://api.corp.test/v1" }, { value: path.join(WS, "proj") }],
			exclusions: ["evil.example.com", "10.0.0.99"],
			startsAt: T0 - 60000, endsAt: T0 + 600000
		}
	};
	assert.equal(assetInScope(eng, "app.example.com").inScope, true);
	assert.equal(assetInScope(eng, "*.example.com").inScope, false, "带 * 的资产本身不算 host");
	assert.equal(assetInScope(eng, "https://app.example.com/login").inScope, true);
	assert.equal(assetInScope(eng, "evil.example.com").inScope, false, "排除项优先");
	assert.equal(assetInScope(eng, "10.0.0.5").inScope, true);
	assert.equal(assetInScope(eng, "10.0.0.99").inScope, false);
	assert.equal(assetInScope(eng, "10.0.1.5").inScope, false, "CIDR 外");
	assert.equal(assetInScope(eng, "https://api.corp.test/v1/users").inScope, true);
	assert.equal(assetInScope(eng, "https://api.corp.test/v2/users").inScope, false, "路径前缀外");
	assert.equal(assetInScope(eng, path.join(WS, "proj", "src", "a.py")).inScope, true);
	assert.equal(assetInScope(eng, path.join(WS, "proj2", "a.py")).inScope, false);
	assert.equal(assetInScope(eng, "").inScope, false);
	const noScope = { workspace: WS, scope: { targets: [], exclusions: [] } };
	assert.match(assetInScope(noScope, "example.com").reason, /未声明授权目标/);
	const expired = { workspace: WS, scope: { targets: ["example.com"], startsAt: T0 - 10000, endsAt: T0 - 5000 } };
	assert.match(assetInScope(expired, "example.com").reason, /时间窗/);
	const future = { workspace: WS, scope: { targets: ["example.com"], startsAt: T0 + 100000 } };
	assert.match(assetInScope(future, "example.com").reason, /尚未开始/);
});

test("全流程四道门：G-SCOPE → G-EVIDENCE → G-REVIEW → G-REPORT", (t) => {
	const { store } = newStore(t);
	const created = store.create({ workspace: WS, name: "Acme 渗透", client: "Acme", mode: "pentest", targets: ["app.acme.test", "10.1.0.0/16"], exclusions: ["10.1.0.1"], endsAt: T0 + 3600000 });
	assert.equal(created.ok, true);
	const eng = created.engagement;
	assert.equal(eng.mode, "pentest");
	assert.ok(ENGAGEMENT_MODES.includes(eng.mode));

	// G-SCOPE
	const out = store.addFinding(eng.id, { title: "越界", asset: "other.test", severity: "high" });
	assert.equal(out.ok, false);
	assert.match(out.error, /G-SCOPE/);
	const excluded = store.addFinding(eng.id, { title: "排除项", asset: "10.1.0.1" });
	assert.equal(excluded.ok, false);
	const added = store.addFinding(eng.id, { title: "SQL 注入", asset: "https://app.acme.test/login", severity: "high", category: "sqli", summary: "登录接口存在报错注入" });
	assert.equal(added.ok, true);
	const f = added.finding;
	assert.equal(f.status, "open");
	assert.equal(f.scopeMatched, "app.acme.test");

	// G-EVIDENCE：无证据
	const noEv = store.verifyFinding(eng.id, f.id, { reviewer: "张三", note: "已复现，响应中出现数据库报错信息" });
	assert.equal(noEv.ok, false);
	assert.match(noEv.error, /G-EVIDENCE/);
	// 占位证据（不关联 finding，显式引用来测 G-EVIDENCE）
	const badEv = store.addEvidence(eng.id, { kind: "output", content: "todo" });
	assert.equal(badEv.ok, true);
	const badVerify = store.verifyFinding(eng.id, f.id, { evidenceIds: [badEv.evidence.id], reviewer: "张三", note: "已复现，响应中出现数据库报错信息" });
	assert.equal(badVerify.ok, false);
	assert.match(badVerify.error, /占位/);
	// 真实证据
	const ev = store.addEvidence(eng.id, { findingId: f.id, kind: "command", source: "curl -X POST /login", content: "sqlmap identified: parameter 'user' is 'MySQL >= 5.0 AND error-based'" });
	assert.equal(ev.ok, true);
	assert.match(ev.evidence.sha256, /^[0-9a-f]{64}$/);
	// G-REVIEW：意见太短
	const shortNote = store.verifyFinding(eng.id, f.id, { reviewer: "张三", note: "通过" });
	assert.equal(shortNote.ok, false);
	assert.match(shortNote.error, /G-REVIEW/);
	// 通过（使用 finding 已关联的证据）
	const verified = store.verifyFinding(eng.id, f.id, { reviewer: "张三", note: "复现成功：sqlmap 输出确认 user 参数存在报错注入" });
	assert.equal(verified.ok, true);
	assert.equal(verified.finding.status, "verified");
	assert.equal(verified.finding.evidenceIds.length, 1);

	// 报告门：还有 open finding 时拒绝
	const second = store.addFinding(eng.id, { title: "待复核", asset: "10.1.2.3", severity: "low" }).finding;
	const gate1 = reportGate(store.get(eng.id));
	assert.equal(gate1.ok, false);
	assert.match(gate1.error, /未复核/);
	// 驳回必须写原因
	assert.equal(store.rejectFinding(eng.id, second.id, "x").ok, false);
	assert.equal(store.rejectFinding(eng.id, second.id, "误报：响应为正常 404").ok, true);

	// 生成报告
	const report = buildEngagementReport(store.get(eng.id));
	assert.equal(report.ok, true);
	assert.match(report.markdown, /# Acme 渗透 —— 红队评估报告/);
	assert.match(report.markdown, /SQL 注入/);
	assert.match(report.markdown, /高危/);
	assert.match(report.markdown, /已驳回项/);
	assert.match(report.markdown, /哈希链校验：通过/);
	assert.equal(report.summary.verified, 1);
	assert.equal(report.summary.evidence, 2);

	// 收口：没生成报告记录时拒绝
	assert.equal(store.close(eng.id).ok, false);
	store.markReport(eng.id, { path: "/tmp/report.md", sha256: "abc" });
	const closed = store.close(eng.id);
	assert.equal(closed.ok, true);
	assert.equal(closed.engagement.status, "closed");

	// 篡改证据 → 链校验失败 + 报告门拒绝
	const tampered = store.get(eng.id);
	tampered.evidence[1].content += " (modified)";
	const chain = verifyEvidenceChain(tampered);
	assert.equal(chain.ok, false);
	assert.equal(buildEngagementReport(tampered).ok, false);
});

test("工作区隔离：resolve 不跨工作区；缺省取最近 active", (t) => {
	const { store } = newStore(t);
	const a = store.create({ workspace: WS, name: "A", targets: ["a.test"] }).engagement;
	assert.equal(store.resolve(WS, a.id).ok, true);
	assert.equal(store.resolve(path.join(WS, "other"), a.id).ok, false);
	assert.match(store.resolve(path.join(WS, "other"), "").error, /没有 engagement/);
	assert.equal(store.resolve(WS, "").engagement.id, a.id);
	store.close(a.id); // 无报告 → 失败，仍 active
	assert.equal(store.get(a.id).status, "active");
});

test("redteam-auto preset 定义：独立 id、persona 含红队纪律", () => {
	assert.equal(REDTEAM_PRESET_ID, "redteam-auto");
	const built = buildRedteamPresetDefinition({ skillSourceDir: "", platform: "linux" });
	assert.equal(built.definition.id, PRESET_RT_ID);
	assert.equal(built.definition.id, "redteam-auto");
	assert.match(built.definition.name, /红队/);
	const persona = built.definition.plugins.find((p) => p.id === "persona");
	assert.match(persona.config.prefix, /rt_engagement_create/);
	assert.match(persona.config.prefix, /G-SCOPE|证据/);
	assert.ok(Array.isArray(SEVERITIES) && SEVERITIES.includes("critical"));
});