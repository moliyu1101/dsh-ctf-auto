import test from "node:test";
import assert from "node:assert/strict";
import { distillCard, normalizeCard, scoreMemory, memoryFreshness, rankMemories, buildMemoryPromptSection, tokenize, extractTech } from "../../lib/memory.js";

const NOTES = [
	"# Baby Python — 解题记录",
	"",
	"目标：http://1.2.3.4:8080/",
	"",
	"## 1. 侦察",
	"- 首页 openresty，flask session 三段式，提示 become admin。",
	"- POST /upload 需要 zip。",
	"",
	"## 2. 关键突破：zip 符号链接 → 任意文件读取",
	"构造 zip 里的 symlink 条目，目标端 unzip 保留符号链接，cat 跟随链接输出内容。",
	"",
	"```bash",
	"python scripts/readfile.py /proc/self/environ",
	"```",
	"",
	"## 3. 结论",
	"FLAG=CTF2{abc}",
	"",
	"## 已失败路径",
	"- 会话 SECRET_KEY 爆破未命中",
	"- 常见路径全 404"
].join("\n");

const CH = {
	id: "c-1",
	slug: "baby-python",
	title: "Baby Python",
	category: "web",
	statement: "flask 应用，有 /upload 上传 zip，需要 become admin",
	target: "http://1.2.3.4:8080/",
	workspace: "C:/ws",
	facts: [{ text: "[结论] zip 符号链接可任意文件读取" }],
	flags: [{ value: "CTF2{abc}", verified: true, method: "local-check" }]
};

test("memory: distillCard 抽出技法/入口/步骤/命令/坑", () => {
	const card = distillCard(CH, { notes: NOTES });
	assert.equal(card.title, "Baby Python");
	assert.ok(card.tech.includes("zip-symlink"), JSON.stringify(card.tech));
	assert.ok(card.tech.includes("file-read"));
	assert.ok(card.tech.includes("flask-session"));
	assert.equal(card.entry, "http://1.2.3.4:8080/");
	assert.ok(card.steps.length >= 2);
	assert.ok(card.commands.some((c) => c.startsWith("python scripts/readfile.py")));
	assert.ok(card.pitfalls.some((p) => p.includes("SECRET_KEY")));
	assert.equal(card.flagPattern.includes("{"), true);
	assert.ok(!card.flagPattern.includes("abc"), "打法卡不应存原始 flag");
	assert.equal(card.used, 0);
	assert.equal(card.usedOk, 0);
});

test("memory: scoreMemory 相似题高分、无关题低分", () => {
	const card = distillCard(CH, { notes: NOTES });
	const similar = scoreMemory(card, {
		id: "c-2",
		title: "Baby Flask Again",
		category: "web",
		statement: "flask upload zip symlink 任意文件读取，become admin"
	});
	const unrelated = scoreMemory(card, {
		id: "c-3",
		title: "RSA 签到",
		category: "crypto",
		statement: "给 n e c，求明文"
	});
	assert.ok(similar > 0.2, "similar=" + similar);
	assert.ok(similar > unrelated, similar + " vs " + unrelated);
});

test("memory: rankMemories 过滤自身/阈值/排序/limit", () => {
	const card = distillCard(CH, { notes: NOTES });
	const other = { ...card, id: "mem-other", sourceChallengeId: "c-9", title: "Unrelated", category: "crypto", tech: [], steps: [], commands: [], pitfalls: [], entry: "", summary: "" };
	const target = { id: "c-2", title: "Baby Flask", category: "web", statement: "flask zip symlink 任意文件读取" };
	const ranked = rankMemories([card, other], target, { limit: 2 });
	assert.equal(ranked.length, 1);
	assert.equal(ranked[0].sourceChallengeId, "c-1");
	const self = rankMemories([card], { ...target, id: "c-1" });
	assert.deepEqual(self, []);
});

test("memory: buildMemoryPromptSection 生成注入片段与告警", () => {
	const card = distillCard(CH, { notes: NOTES });
	const section = buildMemoryPromptSection([{ ...card, score: 0.62 }]);
	assert.match(section, /相似题记忆/);
	assert.match(section, /相似度 0\.62/);
	assert.match(section, /不得直接采信历史 flag/);
	assert.match(section, /zip-symlink/);
	assert.equal(buildMemoryPromptSection([]), "");
	assert.equal(buildMemoryPromptSection(null), "");
});

test("memory: tokenize/extractTech 基础行为", () => {
	assert.ok(tokenize("ZIP Symlink 任意文件读取").size > 3);
	assert.ok(extractTech("heap + libc + ROP + seccomp").includes("heap"));
	assert.deepEqual(extractTech(""), []);
});

test("memory v2: 结构化字段/置信度/前置/步骤命令", () => {
	const card = distillCard(CH, { notes: NOTES, notesPath: "C:/ws/notes.md" });
	assert.equal(card.version, 2);
	assert.ok(card.fingerprint.length > 0);
	assert.ok(card.stepDetails.length >= 2);
	assert.ok(card.stepDetails.some((step) => step.command.includes("readfile.py")));
	assert.ok(card.prerequisites.length >= 2);
	assert.ok(card.tooling.includes("unzip") || card.tooling.includes("curl"));
	assert.equal(card.verification.verified, true);
	assert.ok(card.confidence > 0.5);
	assert.equal(card.links.notesPath, "C:/ws/notes.md");
	assert.equal(card.metrics.attempts, 0);
});

test("memory v2: normalizeCard 兼容 v1 并补齐结构", () => {
	const legacy = { id: "mem-old", title: "Old", tech: ["pcap"], steps: ["解包", "重组"], used: 2, usedOk: 1 };
	const card = normalizeCard(legacy);
	assert.equal(card.version, 2);
	assert.equal(card.stepDetails.length, 2);
	assert.equal(card.metrics.successRate, 0.5);
	assert.equal(card.kind, "triage");
	assert.deepEqual(card.prerequisites, []);
});

test("memory 衰减：半衰期使一个半衰期的卡排序分减半，相似度本身不变", () => {
	const now = 1_770_000_000_000;
	const base = distillCard(CH, { notes: NOTES });
	const fresh = normalizeCard({ ...base, id: "fresh", sourceChallengeId: "c-90", updatedAt: now - 86_400_000 });
	const stale = normalizeCard({ ...base, id: "stale", sourceChallengeId: "c-91", updatedAt: now - 180 * 86_400_000 });
	const probe = { id: "c-2", title: "Baby Flask", category: "web", statement: "flask zip symlink 任意文件读取" };

	const off = rankMemories([stale, fresh], probe, { now, halfLifeDays: 0, limit: 5 });
	assert.deepEqual(off.map((c) => c.id), ["stale", "fresh"], "关闭衰减时保持输入顺序");
	assert.equal(off[0].freshness, 1);

	const on = rankMemories([stale, fresh], probe, { now, halfLifeDays: 180, limit: 5 });
	assert.deepEqual(on.map((c) => c.id), ["fresh", "stale"], "旧卡被新卡压过");
	assert.equal(on[1].ageDays, 180);
	assert.equal(on[1].freshness, 0.5);
	assert.equal(on[0].score, on[1].score, "相似度不随时间变化，只有排序分衰减");
	assert.equal(on[1].rankScore, Math.round(on[1].score * 0.5 * 1000) / 1000);
});

test("memory 衰减：下限 40%，无时间戳不衰减，阈值仍按原始相似度", () => {
	const now = 1_770_000_000_000;
	assert.equal(memoryFreshness({ updatedAt: now - 3650 * 86_400_000 }, { now, halfLifeDays: 180 }).factor, 0.4);
	assert.equal(memoryFreshness({}, { now, halfLifeDays: 180 }).factor, 1);
	assert.equal(memoryFreshness({ updatedAt: now }, { now, halfLifeDays: 0 }).factor, 1);

	const base = distillCard(CH, { notes: NOTES });
	const stale = normalizeCard({ ...base, id: "stale", sourceChallengeId: "c-92", updatedAt: now - 500 * 86_400_000 });
	const probe = { id: "c-2", title: "Baby Flask", category: "web", statement: "flask zip symlink 任意文件读取" };
	const ranked = rankMemories([stale], probe, { now, halfLifeDays: 180, minScore: 0.3, limit: 3 });
	assert.equal(ranked.length, 1, "低相关性判定仍用原始相似度，旧卡不会仅因时间被过滤");
	assert.ok(ranked[0].rankScore < ranked[0].score);
});
