import test from "node:test";
import assert from "node:assert/strict";

import { WORKER_ROLES, buildWorkerPrompt, buildRoleGuide } from "../../lib/workers.js";

test("worker 角色纪律：五种角色各有独立指引，未知角色回退 solver", () => {
	const guides = WORKER_ROLES.map((role) => buildRoleGuide(role));
	assert.equal(new Set(guides).size, WORKER_ROLES.length, "每个角色指引应互不相同");
	assert.match(buildRoleGuide("recon"), /只读侦察/);
	assert.match(buildRoleGuide("verify"), /独立复核/);
	assert.match(buildRoleGuide("exploit"), /可复现/);
	assert.match(buildRoleGuide("solver"), /共享图谱/);
	assert.equal(buildRoleGuide("bogus"), buildRoleGuide("solver"));

	const prompt = buildWorkerPrompt({ challenge: { id: "c1", title: "T", dir: "/x" }, task: "复核候选 flag", role: "verify", n: 3 });
	assert.match(prompt, /角色纪律（verify）：独立复核/);
	assert.match(prompt, /角色 verify/);
	assert.match(buildWorkerPrompt({ challenge: {}, task: "t", role: "recon" }), /角色纪律（recon）：情报\/分诊/);
});