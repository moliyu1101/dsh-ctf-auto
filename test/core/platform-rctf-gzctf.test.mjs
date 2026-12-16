import test from "node:test";
import assert from "node:assert/strict";

import { createRctfClient, mapSubmitKind } from "../../lib/rctf.js";
import { createGzctfClient, mapAnswerResult, resolveGzctfTarget, flattenChallenges } from "../../lib/gzctf.js";
import { detectPlatform } from "../../lib/platform-detect.js";

function jsonResponse(status, payload, url = "https://x/") {
	return {
		status,
		url,
		async text() { return JSON.stringify(payload); },
		async arrayBuffer() { return new TextEncoder().encode(JSON.stringify(payload)).buffer; }
	};
}

test("rCTF：拉题 v2、Bearer 头、附件绝对化与提交 kind 映射", async () => {
	const calls = [];
	const fetchImpl = async (url, init) => {
		calls.push({ url, init });
		if (url.endsWith("/api/v2/challs")) {
			return jsonResponse(200, { kind: "goodChallengesV2", data: [{ id: "c1", name: "baby-web", category: "web", points: 300, solves: 12, description: "desc", yourScore: 0, files: [{ name: "a.zip", url: "/files/a.zip" }] }, { id: "c2", name: "solved", category: "pwn", points: 100, solves: 50, yourScore: 100 }] });
		}
		if (url.endsWith("/api/v1/challs/c1/submit")) {
			const body = JSON.parse(init.body);
			if (body.flag === "flag{ok}") return jsonResponse(200, { kind: "goodFlag", message: "The flag is correct." });
			if (body.flag === "flag{wrong}") return jsonResponse(400, { kind: "badFlag", message: "The flag was incorrect." });
			return jsonResponse(409, { kind: "badAlreadySolvedChallenge", message: "The flag was already submitted." });
		}
		return jsonResponse(404, { kind: "badEndpoint", message: "not found" });
	};
	const client = createRctfClient({ baseUrl: "https://rctf.example.com", token: "tok123", fetchImpl });
	const list = await client.listChallenges();
	assert.equal(list.ok, true);
	assert.equal(list.data.length, 2);
	assert.equal(list.data[0].value, 300);
	assert.equal(list.data[0].files[0].url, "https://rctf.example.com/files/a.zip");
	assert.equal(list.data[0].solvedByMe, false);
	assert.equal(list.data[1].solvedByMe, true);
	assert.equal(calls[0].init.headers.Authorization, "Bearer tok123");

	const detail = await client.getChallenge("c1", list.data[0]);
	assert.equal(detail.data.description, "desc");

	const ok = await client.submit("c1", "flag{ok}");
	assert.equal(ok.status, "correct");
	const wrong = await client.submit("c1", "flag{wrong}");
	assert.equal(wrong.status, "incorrect");
	const already = await client.submit("c1", "flag{x}");
	assert.equal(already.status, "already_solved");
	assert.equal(mapSubmitKind("badRateLimit").status, "rate_limited");
	assert.equal(mapSubmitKind("badToken").status, "error");
});

test("GZCTF：从 /game/<id> 解析地址、拍平分类题目、提交后轮询 AnswerResult", async () => {
	const target = resolveGzctfTarget("https://gz.example.com/game/42", {});
	assert.equal(target.origin, "https://gz.example.com");
	assert.equal(target.gameId, "42");

	const payload = { challenges: { Web: [{ id: 7, title: "ez-web", description: "d", score: 500, attachments: [{ name: "src.zip", url: "/assets/src.zip" }] }], Crypto: [{ id: 8, name: "rsa", score: 200, solved: true }] } };
	const flat = flattenChallenges(payload, "https://gz.example.com");
	assert.equal(flat.length, 2);
	assert.equal(flat[0].id, "7");
	assert.equal(flat[0].category, "Web");
	assert.equal(flat[0].value, 500);
	assert.equal(flat[0].files[0].url, "https://gz.example.com/assets/src.zip");
	assert.equal(flat[1].category, "Crypto");
	assert.equal(flat[1].solvedByMe, true);

	const calls = [];
	let statusChecks = 0;
	const fetchImpl = async (url, init) => {
		calls.push({ url, init });
		if (url.endsWith("/api/Game/42/Details")) return jsonResponse(200, payload);
		if (url.endsWith("/api/Game/42/Challenges/7") && init.method === "GET") return jsonResponse(200, { id: 7, title: "ez-web", description: "full desc", score: 500, attachments: [{ name: "src.zip", url: "/assets/src.zip" }] });
		if (url.endsWith("/api/Game/42/Challenges/7") && init.method === "POST") return jsonResponse(200, 9001);
		if (url.endsWith("/Status/9001")) {
			statusChecks += 1;
			return jsonResponse(200, statusChecks >= 2 ? 1 : 0);
		}
		return jsonResponse(404, { title: "not found" });
	};
	const client = createGzctfClient({ baseUrl: "https://gz.example.com/game/42", token: "jwt", fetchImpl, pollIntervalMs: 0 });
	const list = await client.listChallenges();
	assert.equal(list.ok, true);
	assert.equal(list.data.length, 2);
	const detail = await client.getChallenge("7", list.data[0]);
	assert.equal(detail.data.description, "full desc");
	assert.equal(calls.at(-1).init.headers.Authorization, "Bearer jwt");
	const res = await client.submit("7", "flag{test}");
	assert.equal(res.status, "correct");
	assert.ok(statusChecks >= 2, "应轮询 Status 直到非 pending");
	assert.deepEqual(JSON.parse(calls.find((c) => c.init.method === "POST").init.body), { flag: "flag{test}" });
	assert.equal(mapAnswerResult(2), "incorrect");
	assert.equal(mapAnswerResult(3), "already_solved");
	assert.equal(mapAnswerResult("AlreadySubmitted"), "already_solved");
	assert.equal(mapAnswerResult(1), "correct");
});

test("平台探测：识别 rCTF 与 GZCTF 列表特征", async () => {
	const rctfFetch = async (url) => {
		if (url.endsWith("/api/v1/challs")) return jsonResponse(200, { kind: "goodChallenges", data: [{ id: "a", name: "n" }] }, url);
		if (url.endsWith("/")) return { status: 200, url, async text() { return "<html>rctf</html>"; } };
		return jsonResponse(404, {}, url);
	};
	const r = await detectPlatform({ baseUrl: "https://r.example.com", fetchImpl: rctfFetch });
	assert.equal(r.kind, "rctf");
	assert.equal(r.ok, true);

	const gzFetch = async (url) => {
		if (url.endsWith("/api/Game/42/Details")) return jsonResponse(200, { challenges: { Web: [{ id: 1, title: "t" }] } }, url);
		if (url.endsWith("/")) return { status: 200, url, async text() { return "<html>gzctf</html>"; } };
		return jsonResponse(404, {}, url);
	};
	const g = await detectPlatform({ baseUrl: "https://g.example.com/game/42", fetchImpl: gzFetch });
	assert.equal(g.kind, "gzctf");
	assert.equal(g.ok, true);
	assert.equal(g.profile.gameId, "42");
});