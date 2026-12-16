import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildPresetDefinition } from "../../lib/preset.js";
import { buildSwarmSection } from "../../lib/workers.js";
import { loadRoleText } from "../../lib/roles.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("ctf-auto 预设挂载 DSH 原生子智能体与工作流派发工具", () => {
	const { definition, skillDirs } = buildPresetDefinition({ skillSourceDir: "", platform: "linux" });
	const delegation = definition.plugins.find((p) => p.id === "delegation");
	assert.ok(delegation, "delegation 组存在");
	const rows = delegation.config;
	const byId = new Map(rows.map((r) => [r.id, r]));
	assert.equal(byId.get("tool-subagent")?.config?.toolName, "subagent");
	assert.equal(byId.get("tool-subagent-fork")?.config?.toolName, "subagent_fork");
	assert.equal(byId.get("tool-subagent-codex")?.config?.toolName, "subagent_codex");
	assert.equal(byId.get("tool-subagent-claude-code")?.config?.toolName, "subagent_claude_code");
	assert.equal(byId.get("tool-subagent-codex")?.config?.provider, "codex");
	assert.equal(byId.get("tool-subagent-claude-code")?.config?.provider, "claude-code");
	assert.ok(byId.get("tool-workflow"), "workflow 工具存在");
	assert.ok(byId.get("tool-ralph"), "ralph 工具存在");
	assert.ok(skillDirs.some((dir) => dir.endsWith(path.join("assets", "cards"))), "自带技能卡目录在技能目录中");
});

test("自带 ctf-orchestration 技能卡与 resident 角色卡指引原生子智能体派发", () => {
	const card = path.join(ROOT, "assets", "cards", "ctf-orchestration", "SKILL.md");
	assert.ok(fs.existsSync(card));
	const text = fs.readFileSync(card, "utf8");
	assert.match(text, /name: ctf-orchestration/);
	for (const token of ["subagent", "subagent_fork", "workflow", "ralph", "ctf_spawn_worker", "ctf_graph_query"]) {
		assert.ok(text.includes(token), `技能卡应提及 ${token}`);
	}
	const resident = loadRoleText("resident");
	assert.match(resident, /子智能体/);
	assert.match(resident, /ctf-orchestration/);
});

test("swarm 段同时提示 DSH 原生子智能体工具", () => {
	const section = buildSwarmSection({});
	assert.match(section, /ctf_spawn_worker/);
	assert.match(section, /subagent_fork/);
	assert.match(section, /workflow/);
	assert.match(section, /ctf-orchestration/);
});