import test from "node:test";
import assert from "node:assert/strict";

import { buildDispatchPack, reviewDispatchReport, renderDispatchReview } from "../../lib/dispatch.js";

const challenge = {
	id: "ch1",
	title: "ez-web",
	category: "web",
	statement: "访问 http://target 拿 flag",
	target: "http://target",
	dir: "/ws/ch1",
	expectedFlags: 2,
	files: [{ name: "src.zip", path: "/ws/ch1/files/src.zip" }],
	facts: [{ at: 1, text: "登录接口存在 SQL 注入" }],
	attempts: [{ n: 1, angle: "recon", failedPaths: ["爆破 admin 密码无果"] }],
	flags: [{ value: "flag{done}", verified: true }, { value: "flag{bad}", verified: false, platformRejected: true, platformVerdict: "incorrect" }]
};

test("派单包包含题面、图谱摘要、角色纪律、禁止递归/禁止直写台账与回报格式", () => {
	const pack = buildDispatchPack({
		challenge,
		role: "solver",
		focus: "验证 SQL 注入是否能读 flag 表",
		mode: "subagent",
		graphDigest: "## 共享解题图谱\n计数：事实 1",
		graphEntries: [
			{ type: "route", state: "dead", text: "试过默认口令登录" },
			{ type: "route", state: "active", text: "布尔盲注" }
		]
	});
	assert.equal(pack.role, "solver");
	assert.equal(pack.call.tool, "subagent");
	for (const token of ["ez-web", "验证 SQL 注入是否能读 flag 表", "试过默认口令登录", "布尔盲注", "爆破 admin 密码无果", "共享解题图谱", "禁止再派生子智能体", "ctf_flag_record", "固定回报格式", "未分类" === "x" ? "" : "web"]) {
		assert.ok(pack.prompt.includes(token), `prompt 应包含 ${token}`);
	}
	const fork = buildDispatchPack({ challenge, role: "verify", mode: "fork" });
	assert.equal(fork.call.tool, "subagent_fork");
	assert.match(fork.prompt, /独立复核/);
	const worker = buildDispatchPack({ challenge, role: "exploit", mode: "worker" });
	assert.equal(worker.call.tool, "ctf_spawn_worker");
});

test("回报核验：带证据线索的新候选判 candidate-needs-verify；缺证据判 candidate-missing-evidence", () => {
	const good = reviewDispatchReport({
		challenge,
		report: "结论：盲注读出 flag。\n复现命令：\n```\npython scripts/solve.py --url http://target\n```\n关键输出：flag{new_one}\n产物：scripts/solve.py"
	});
	assert.equal(good.verdict, "candidate-needs-verify");
	assert.equal(good.flagCandidates[0].value, "flag{new_one}");
	assert.ok(good.evidencePaths.includes("scripts/solve.py"));
	assert.equal(good.missing.length, 0);

	const weak = reviewDispatchReport({ challenge, report: "我猜 flag{guess}" });
	assert.equal(weak.verdict, "candidate-missing-evidence");
	assert.ok(weak.missing.length > 0);
	assert.match(renderDispatchReview(weak), /flag\{guess\}/);
});

test("回报核验：已平台拒绝候选判 reject，已知已验证判 already-verified，无 flag 有过程证据判 progress-no-flag", () => {
	const rejected = reviewDispatchReport({ challenge, report: "再试一次 flag{bad}\n命令：curl http://target\n输出：ok" });
	assert.equal(rejected.verdict, "reject");
	const already = reviewDispatchReport({ challenge, report: "复现确认 flag{done} 正确，见 scripts/solve.py" });
	assert.equal(already.verdict, "already-verified");
	const progress = reviewDispatchReport({ challenge, report: "完成侦察：发现 /api/login 接口，响应头含 X-Framework。\n产物：artifacts/recon.txt\n命令：curl -i http://target/api/login" });
	assert.equal(progress.verdict, "progress-no-flag");
	const empty = reviewDispatchReport({ challenge, report: "   " });
	assert.equal(empty.verdict, "reject");
});