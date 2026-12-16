import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SOURCE = fs.readFileSync(path.join(root, "lib", "client.js"), "utf8");

/** 最小 React 替身：只负责把组件树展开成可遍历的普通对象，不做 DOM。 */
function fakeReact() {
	return {
		createElement(type, props, ...children) {
			return { type, props: props || {}, children: children.filter((c) => c !== null && c !== undefined && c !== false) };
		},
		useState(init) { return [typeof init === "function" ? init() : init, () => {}]; },
		useEffect() {},
		useRef(init) { return { current: init }; }
	};
}

/** 载入 client.js 的模块工厂，并把内部视图组件挂到导出上（仅测试期注入，不改生产源码）。 */
function loadClient() {
	const hook = 'module.exports = { name: "dsh-ctf-auto-client", inject: ["slots"], apply: apply };';
	assert.ok(SOURCE.includes(hook), "客户端导出签名变更，测试钩子需同步更新");
	const patched = SOURCE.replace(
		hook,
		'module.exports = { name: "dsh-ctf-auto-client", inject: ["slots"], apply: apply, __views: { OpsView, AtlasView, DashboardScreen, DashboardView, DASH_MODES } };'
	);
	let factory = null;
	const win = { __ModuleLoader__: { load(spec) { factory = spec.factory; } } };
	const react = fakeReact();
	new Function("window", "require", patched)(win, react);
	assert.equal(typeof factory, "function", "模块工厂未注册");
	// 工厂参数 require 是宿主注入的函数：require("react") 返回 React 对象。
	return { mod: factory(() => react), react };
}

/** 递归调用函数组件，捕获渲染期异常；限制深度/节点数防止无限展开。 */
function render(node, depth = 0, counter = { n: 0 }) {
	if (node == null || node === false || node === true) return;
	if (++counter.n > 20000) throw new Error("组件树异常膨胀");
	if (depth > 40) return;
	if (Array.isArray(node)) { for (const x of node) render(x, depth + 1, counter); return; }
	if (typeof node !== "object") return;
	if (typeof node.type === "function") {
		const props = Object.assign({}, node.props);
		if (node.children.length === 1) props.children = node.children[0];
		else if (node.children.length > 1) props.children = node.children;
		render(node.type(props), depth + 1, counter);
		return;
	}
	render(node.children, depth + 1, counter);
}

/** 与 render 同构地展开函数组件，收集全树 className（组件节点本身不含样式）。 */
function collectClasses(node, out = [], depth = 0, counter = { n: 0 }) {
	if (!node || typeof node !== "object" || depth > 40) return out;
	if (++counter.n > 20000) return out;
	if (Array.isArray(node)) { for (const x of node) collectClasses(x, out, depth + 1, counter); return out; }
	if (typeof node.props?.className === "string") {
		for (const cls of node.props.className.split(/\s+/)) if (cls) out.push(cls);
	}
	if (typeof node.type === "function") {
		const props = Object.assign({}, node.props);
		if (node.children.length === 1) props.children = node.children[0];
		else if (node.children.length > 1) props.children = node.children;
		collectClasses(node.type(props), out, depth + 1, counter);
	}
	collectClasses(node.children, out, depth + 1, counter);
	return out;
}

const A = "C:\\ws\\ctf-a";
const opsData = {
	ok: true, live: true, clock: "2026-01-01T10:00:00.000Z", workspace: A, workspaceKey: "ws1234abcd",
	title: "CTF 任务台账作战大屏", subtitle: "GLOBAL LEDGER", readonly: false,
	overview: { challenges: 4, verified: 2, candidates: 1, attention: 1, active: 1, solvedRate: 50, sessions: 2 },
	modeDistribution: [{ key: "web", label: "web", total: 2, solved: 1, rate: 50, share: 50 }],
	riskShare: [
		{ key: "high", label: "高 · 卡点/失败", count: 1, tone: "high", rate: 20 },
		{ key: "closed", label: "已收口 · 已解", count: 2, tone: "closed", rate: 40 },
		{ key: "queued", label: "低 · 排队", count: 1, tone: "queued", rate: 20 }
	],
	taskFlow: [{ kind: "flag-verified", title: "web-1", detail: "flag 已验证", at: Date.now() }],
	workspaces: [{ workspace: A, key: "ws1234abcd", total: 4, solved: 2, current: true, label: "ctf-a" }],
	note: "本工作区"
};
const atlasData = {
	ok: true, title: "AttackAtlas · CTF 解题", subtitle: "ATTACK ATLAS", target: "ctf-a",
	partitionKey: "ws1234abcd/session-a/ctf-a", readonly: false, form: "all", challenges: 4,
	kpi: { found: 5, clear: 2, na: 0, budget: 1, progress: 1, untested: 30, total: 39, coverage: 23.1 },
	stages: [{ id: "s1", label: "1 题面登记", state: "done", note: "题板已有登记" }],
	forms: [{ id: "all", label: "全部" }, { id: "awd", label: "AWD" }],
	zones: [{ id: "modules", label: "题型模块" }],
	states: [{ id: "tested-found", label: "已解", short: "已解" }, { id: "untested", label: "未测", short: "未测" }],
	columns: [{
		id: "mod-core", label: "核心模块", zone: "modules",
		summary: { total: 1, lit: 1, dark: 0, found: 1 },
		items: [{ key: "mod-core/web", id: "web", label: "Web", state: "tested-found", stateLabel: "已解", count: 1, refs: [], reasons: [] }]
	}],
	targets: [], note: "格子由题目事实推导"
};
const scopeCheck = {
	counts: { mine: 4, foreign: 1, unassigned: 0 },
	checks: [{ id: "workspace-resolved", ok: true, detail: "ok" }, { id: "atlas-partition", ok: true, detail: "ok" }]
};
const classicData = { kpi: { total: 4 }, categories: [], status: [], workspaces: [], timeline: [], queue: [], events: [], ledger: [] };

test("客户端三段视图组件可加载且模式定义完整", () => {
	const { mod } = loadClient();
	assert.equal(mod.name, "dsh-ctf-auto-client");
	assert.equal(typeof mod.apply, "function");
	assert.deepEqual(mod.__views.DASH_MODES.map((m) => m.key), ["ops", "atlas", "classic"]);
});

test("作战台 LIVE 视图渲染不抛错且带有指挥台样式", () => {
	const { mod, react } = loadClient();
	const tree = react.createElement(mod.__views.OpsView, {
		data: opsData, scopeCheck, range: "all", scope: "workspace", clock: Date.now(), busy: false
	});
	assert.doesNotThrow(() => render(tree));
	const classes = collectClasses(tree);
	assert.ok(classes.includes("dsh-ctf-ops"), "缺少深色指挥台容器");
	assert.ok(classes.includes("dsh-ctf-ops-clock"), "缺少实时时钟");
	assert.ok(classes.includes("dsh-ctf-ops-live"), "缺少 LIVE 标记");
	assert.ok(classes.includes("dsh-ctf-ops-orbit"), "缺少轨道图");
});

test("AttackAtlas 图谱渲染四态矩阵、阶段带与图例", () => {
	const { mod, react } = loadClient();
	const tree = react.createElement(mod.__views.AtlasView, {
		data: atlasData, clock: Date.now(), busy: false, onPrompt: () => Promise.resolve({ ok: true, prompt: "x" })
	});
	assert.doesNotThrow(() => render(tree));
	const classes = collectClasses(tree);
	assert.ok(classes.includes("dsh-ctf-atlas"));
	assert.ok(classes.includes("dsh-ctf-atlas-cell"), "缺少四态格子");
	assert.ok(classes.includes("s-found"), "已解格子未点亮金色态");
	assert.ok(classes.includes("dsh-ctf-atlas-stages"), "缺少阶段带容器");
	assert.ok(classes.includes("dsh-ctf-atlas-anchor"), "缺少目标锚定条");
});

test("三段容器按模式分发，经典统计台账仍可渲染", () => {
	const { mod, react } = loadClient();
	const Screen = mod.__views.DashboardScreen;
	const base = {
		data: opsData, atlas: atlasData, classic: classicData, scopeCheck,
		range: "all", scope: "workspace", busy: false, clock: Date.now(), form: "all"
	};
	for (const mode of ["ops", "atlas", "classic"]) {
		const tree = react.createElement(Screen, Object.assign({}, base, { mode }));
		assert.doesNotThrow(() => render(tree), `${mode} 模式渲染失败`);
		const classes = collectClasses(tree);
		assert.ok(classes.includes("dsh-ctf-shell-modes"), `${mode} 缺少模式切换条`);
	}
	const classic = react.createElement(mod.__views.DashboardView, {
		data: classicData, scopeCheck, range: "all", scope: "workspace"
	});
	assert.doesNotThrow(() => render(classic));
});

test("回归：面板骨架类名与宿主栏宽把手", () => {
	assert.ok(SOURCE.includes('".dsh-ctf-dashshell{display:flex;flex-direction:column;gap:10px}"'), "大屏切换壳应独立成 dsh-ctf-dashshell");
	assert.ok(!SOURCE.includes('".dsh-ctf-shell{display:flex;flex-direction:column;gap:10px}"'), "外层 .dsh-ctf-shell 不能再被大屏规则覆写成竖排");
	assert.ok(!SOURCE.includes('return h("div", { className: "dsh-ctf-shell" },\n\t\th("div", { className: "dsh-ctf-shell-bar" },'), "DashboardScreen 不应再用外层骨架类名");
	assert.ok(SOURCE.includes('body:has(.dsh-ctf-root.is-view) [data-width-handle]{display:none}'), "CTF 视图内应隐藏宿主栏宽拖拽把手");
});
