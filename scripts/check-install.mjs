#!/usr/bin/env node
// scripts/check-install.mjs —— 离线安装自检
// 校验 bundle 清单、运行时模块、语法、子插件与文档契约；不联网、不写文件。

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const checks = [];
let failed = 0;

function check(name, fn) {
	try {
		const detail = fn();
		checks.push({ name, ok: true, detail: detail || "ok" });
	} catch (e) {
		failed += 1;
		checks.push({ name, ok: false, detail: String(e?.message ?? e) });
	}
}
function assert(cond, message) { if (!cond) throw new Error(message); }
function exists(rel) {
	const full = path.join(root, rel);
	assert(fs.existsSync(full), `缺少 ${rel}`);
	return full;
}
function syntaxCheck(rel) {
	const full = path.join(root, rel);
	const r = spawnSync(process.execPath, ["--check", full], { encoding: "utf8" });
	assert(r.status === 0, `${rel} 语法错误：${String(r.stderr || "").trim()}`);
	return `${rel} ok`;
}

check("主 bundle 清单", () => {
	const pkg = JSON.parse(fs.readFileSync(exists("package.json"), "utf8"));
	assert(pkg.dsh?.bundle?.patch === "./cordis.patch.yml", "dsh.bundle.patch 声明缺失");
	assert(Array.isArray(pkg.files) && pkg.files.includes("lib/"), "files 未包含 lib/");
	for (const entry of ["lib/", "assets/", "locale/", "docs/", "test/", "scripts/", "plugins/"]) {
		assert(pkg.files.includes(entry), `files 未包含 ${entry}`);
		exists(entry);
	}
	return `${pkg.name}@${pkg.version}`;
});

check("cordis.patch.yml 挂载行", () => {
	const yml = fs.readFileSync(exists("cordis.patch.yml"), "utf8");
	assert(/id:\s*dsh-ctf-auto/.test(yml), "缺少主插件 insert 行");
	assert(/concurrency:/.test(yml), "缺少默认配置");
	return "insert 行存在";
});

check("核心模块存在", () => {
	for (const rel of [
		"lib/index.js", "lib/client.js", "lib/store.js", "lib/orchestrator.js",
		"lib/scope.js", "lib/dashboard.js", "lib/redteam.js", "lib/atlas.js",
		"lib/preset.js", "lib/workbench.js"
	]) exists(rel);
	return "10 个核心模块";
});

check("运行时语法（全部 lib + 子插件）", () => {
	let n = 0;
	for (const file of fs.readdirSync(path.join(root, "lib"))) {
		if (file.endsWith(".js")) { syntaxCheck(path.posix.join("lib", file)); n += 1; }
	}
	for (const file of fs.readdirSync(path.join(root, "plugins", "dsh-ctf-console", "lib"))) {
		if (file.endsWith(".js")) { syntaxCheck(path.posix.join("plugins", "dsh-ctf-console", "lib", file)); n += 1; }
	}
	syntaxCheck("scripts/check-install.mjs");
	return `${n + 1} 个文件通过 node --check`;
});

check("大屏与隔离端点已注册", () => {
	const index = fs.readFileSync(exists("lib/index.js"), "utf8");
	for (const ep of ["dashboard.summary", "dashboard.redteam", "atlas.summary", "atlas.prompt", "scope.check"]) {
		assert(index.includes(`endpoint === "${ep}"`), `缺少 ${ep} 端点`);
	}
	assert(index.includes("PANEL_WRITE_ENDPOINTS.has(endpoint)"), "缺少统一写门禁");
	assert(!index.includes("let lastWorkspace"), "仍存在进程级 lastWorkspace 回退");
	for (const tool of ["ctf_redteam_screen", "ctf_atlas_summary"]) {
		assert(index.includes(`name: "${tool}"`), `缺少只读大屏工具 ${tool}`);
	}
	const client = fs.readFileSync(exists("lib/client.js"), "utf8");
	assert(client.includes('key: "dashboard"'), "大屏标签未注册");
	for (const component of ["function DashboardView", "function OpsView", "function AtlasView", "function DashboardScreen"]) {
		assert(client.includes(component), `缺少 ${component} 组件`);
	}
	for (const ep of ["dashboard.redteam", "atlas.summary", "atlas.prompt"]) {
		assert(client.includes(`request("${ep}"`), `客户端未调用 ${ep}`);
	}
	assert(client.includes("LIVE"), "缺少 LIVE 作战台语义");
	return "5 个端点 + 2 个只读工具 + 4 个视图组件 + 统一门禁";
});

check("REDTEAM 大屏与图谱聚合层", () => {
	const atlas = fs.readFileSync(exists("lib/atlas.js"), "utf8");
	const redteam = fs.readFileSync(exists("lib/redteam.js"), "utf8");
	assert(atlas.includes("export function buildAtlas"), "缺少 buildAtlas");
	assert(atlas.includes("atlasPartitionKey"), "缺少目标分账键");
	assert(atlas.includes("CELL_STATES"), "缺少四态定义");
	assert(atlas.includes("filterByWorkspace"), "图谱未二次收紧工作区");
	assert(redteam.includes("export function buildRedteamScreen"), "缺少 buildRedteamScreen");
	assert(redteam.includes("LIVE_TICK_MS"), "缺少 LIVE 轮询节奏");
	for (const rel of ["test/core/atlas.test.mjs", "test/core/redteam.test.mjs", "test/core/client-redteam.test.mjs"]) exists(rel);
	return "图谱四态 / 阶段带 / 目标分账 + LIVE 作战台 + 客户端冒烟 + 单测";
});

check("工作区隔离契约", () => {
	const scope = fs.readFileSync(exists("lib/scope.js"), "utf8");
	assert(scope.includes("export function canWrite"), "缺少 canWrite");
	assert(scope.includes("createWorkspaceCache"), "缺少会话级缓存");
	assert(scope.includes("PANEL_WRITE_ENDPOINTS"), "缺少写端点清单");
	return "canWrite / session cache / write gate";
});

check("独立控制台子 bundle", () => {
	const dir = path.join(root, "plugins", "dsh-ctf-console");
	const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
	assert(pkg.dsh?.bundle?.patch === "./cordis.patch.yml", "子 bundle 未声明 patch");
	assert(pkg.main === "./lib/index.js", "子 bundle main 不正确");
	for (const rel of ["cordis.patch.yml", "lib/index.js", "lib/snapshot.js", "test/run.mjs", "README.md"]) {
		assert(fs.existsSync(path.join(dir, rel)), `子 bundle 缺少 ${rel}`);
	}
	const r = spawnSync(process.execPath, ["test/run.mjs"], { cwd: dir, encoding: "utf8" });
	assert(r.status === 0, `子 bundle 测试失败：${String(r.stderr || r.stdout || "").slice(-400)}`);
	return `${pkg.name}@${pkg.version}，测试通过`;
});

check("资源与语言包", () => {
	for (const rel of ["assets/cards", "assets/roles", "assets/scripts", "locale/zh.json", "locale/en.json", "icon.svg"]) exists(rel);
	for (const rel of ["locale/zh.json", "locale/en.json"]) {
		JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));
	}
	return "cards / roles / scripts / zh / en";
});

check("文档契约", () => {
	const readme = fs.readFileSync(exists("README.md"), "utf8");
	for (const keyword of ["大屏", "工作区隔离", "dsh-ctf-console", "scope.check", "AttackAtlas", "作战台"]) {
		assert(readme.includes(keyword), `README 缺少「${keyword}」`);
	}
	return "README 覆盖三类大屏 / 隔离 / 子插件";
});

const width = Math.max(...checks.map((c) => c.name.length));
console.log("dsh-ctf-auto 安装自检\n");
for (const c of checks) {
	console.log(`  ${c.ok ? "PASS" : "FAIL"}  ${c.name.padEnd(width)}  ${c.detail}`);
}
console.log(`\n${checks.length - failed}/${checks.length} 项通过`);
process.exit(failed > 0 ? 1 : 0);
