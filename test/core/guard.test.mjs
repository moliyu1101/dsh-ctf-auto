import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
	WRITE_TOOLS, isInside, targetPathOf, commandOf, killSwitchTripped,
	scanDangerous, scanRate, scanAsk, scanSensitiveCommand,
	buildGuard, buildAskListener, GUARD_PRESET
} from "../../lib/guard.js";

function layout() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "ctf-guard-"));
	const home = path.join(root, "home");
	const rootDir = path.join(home, ".dsh", "ctf-auto");
	const ws = path.join(root, "ws");
	const chA = path.join(ws, ".ctf-auto", "slug-a");
	const chB = path.join(ws, ".ctf-auto", "slug-b");
	fs.mkdirSync(rootDir, { recursive: true });
	fs.mkdirSync(chA, { recursive: true });
	fs.mkdirSync(chB, { recursive: true });
	return { root, home, rootDir, ws, chA, chB };
}

function agentAt(cwd, id = "a1") {
	return { id, session: { header: { cwd } }, ctx: {} };
}

test("isInside / targetPathOf / commandOf 基础解析", () => {
	assert.equal(isInside("/a/b", "/a/b/c"), true);
	assert.equal(isInside("/a/b", "/a/b"), true);
	assert.equal(isInside("/a/b", "/a/bc"), false);
	assert.equal(isInside("/a/b", ""), false);
	assert.equal(targetPathOf({ arguments: { file_path: "x.txt" } }), "x.txt");
	assert.equal(targetPathOf({ arguments: { path: "  " } }), "");
	assert.equal(commandOf({ arguments: { command: "ls" } }), "ls");
	assert.equal(commandOf({ arguments: { cmd: "id" } }), "id");
	assert.equal(commandOf({}), "");
	assert.equal(WRITE_TOOLS.has("write") && WRITE_TOOLS.has("edit"), true);
});

test("写边界：题目录内放行，工作区外拒绝并留审计", () => {
	const { root, home, rootDir, ws, chA } = layout();
	const logs = [];
	const guard = buildGuard({
		rootDir, homeDir: home,
		resolvePreset: () => GUARD_PRESET,
		appendLog: (wsp, line) => logs.push({ wsp, line })
	});
	const agent = agentAt(chA);
	assert.equal(guard({ agent, name: "write", arguments: { file_path: "notes.md" } }), undefined);
	assert.equal(guard({ agent, name: "edit", arguments: { file_path: path.join(chA, "sub", "a.py") } }), undefined);
	assert.ok(guard({ agent, name: "write", arguments: { file_path: path.join(root, "outside.md") } }), "越界写入必须拒绝");
	assert.ok(logs.length >= 1 && logs[0].wsp === ws && /write-boundary/.test(logs[0].line));
	assert.equal(guard({ agent, name: "read", arguments: { file_path: path.join(root, "outside.md") } }), undefined, "读工作区外普通文件不拦");
});

test("敏感路径：插件根目录 / ~/.dsh 一律拒绝（读与写）", () => {
	const { home, rootDir, chA } = layout();
	const guard = buildGuard({ rootDir, homeDir: home, resolvePreset: () => GUARD_PRESET });
	const agent = agentAt(chA);
	assert.ok(guard({ agent, name: "read", arguments: { file_path: path.join(rootDir, "platform.json") } }));
	assert.ok(guard({ agent, name: "write", arguments: { file_path: path.join(home, ".dsh", "profiles", "x.json") } }));
	const sens = scanSensitiveCommand("cat ~/.dsh/ctf-auto/platform.json");
	assert.ok(sens);
	assert.ok(scanSensitiveCommand("curl -H token $(cat /root/.dsh/ctf-auto/platform.json)"));
	assert.equal(scanSensitiveCommand("ls .ctf-auto/notes.md"), undefined);
});

test("同工作区兄弟题目录：子代理不可读写他人题目录", () => {
	const { home, rootDir, chA, chB } = layout();
	const guard = buildGuard({ rootDir, homeDir: home, resolvePreset: () => GUARD_PRESET });
	const agent = agentAt(chA);
	const denied = guard({ agent, name: "read", arguments: { file_path: path.join(chB, "notes.md") } });
	assert.ok(denied && /其它题目录/.test(denied));
	assert.equal(guard({ agent, name: "read", arguments: { file_path: path.join(chA, "notes.md") } }), undefined);
	// 非子代理（cwd=工作区根）：读工作区内任意文件不触发兄弟题拦截
	const parent = agentAt(path.join(path.dirname(chA), "..", ".."));
	const ok = guard({ agent: parent, name: "read", arguments: { file_path: path.join(chB, "notes.md") } });
	assert.equal(ok, undefined);
});

test("preset 过滤：非 ctf-auto 会话完全不生效", () => {
	const { home, rootDir, chA } = layout();
	const guard = buildGuard({ rootDir, homeDir: home, resolvePreset: () => "other-preset" });
	const agent = agentAt(chA);
	assert.equal(guard({ agent, name: "bash", arguments: { command: "rm -rf /" } }), undefined);
	const fallback = buildGuard({ rootDir, homeDir: home, resolvePreset: () => "" });
	assert.equal(fallback({ agent, name: "bash", arguments: { command: "rm -rf /" } }), undefined);
});

test("危险命令扫描：根级删除 / 格式化 / DROP / 停机 / fork bomb 命中，普通命令放行", () => {
	assert.ok(scanDangerous("rm -rf /"));
	assert.ok(scanDangerous("sudo rm -rf ~"));
	assert.ok(scanDangerous("rm -rf / --no-preserve-root"));
	assert.ok(scanDangerous("Remove-Item -Recurse -Force C:\\"));
	assert.ok(scanDangerous("mkfs.ext4 /dev/sdb1"));
	assert.ok(scanDangerous("dd if=/dev/zero of=/dev/sda bs=1M"));
	assert.ok(scanDangerous("mysql -e 'DROP TABLE users'"));
	assert.ok(scanDangerous("shutdown -h now"));
	assert.ok(scanDangerous("systemctl stop sshd"));
	assert.ok(scanDangerous(":(){ :|:& };:"));
	assert.ok(scanDangerous("iptables -F"));
	assert.equal(scanDangerous("rm -rf /tmp/my-scratch"), undefined);
	assert.equal(scanDangerous("rm -f notes.txt"), undefined);
	assert.equal(scanDangerous("ls -la && cat flag.txt"), undefined);
	assert.equal(scanDangerous("SELECT * FROM users LIMIT 3"), undefined);
	assert.equal(scanDangerous("systemctl status sshd"), undefined);
});

test("速率纪律：裸全端口 nmap / 超速 masscan / 无 -rate ffuf 命中，带控制参数放行", () => {
	assert.ok(scanRate("nmap -p- 1.2.3.4"));
	assert.ok(scanRate("nmap -p 1-65535 --open 1.2.3.4"));
	assert.equal(scanRate("nmap -p- --max-rate 300 1.2.3.4"), undefined);
	assert.equal(scanRate("nmap -p- -T2 1.2.3.4"), undefined);
	assert.equal(scanRate("nmap --top-ports 100 1.2.3.4"), undefined);
	assert.ok(scanRate("masscan 10.0.0.0/8 -p1-65535 --rate 5000"));
	assert.equal(scanRate("masscan 10.0.0.0/8 -p80 --rate 500"), undefined);
	assert.ok(scanRate("ffuf -u http://x/FUZZ -w wl.txt"));
	assert.equal(scanRate("ffuf -u http://x/FUZZ -w wl.txt -rate 50"), undefined);
});

test("ask 中间档：账号/权限/防火墙/flood 命中，其它不命中", () => {
	assert.ok(scanAsk("useradd bob"));
	assert.ok(scanAsk("sudo passwd root"));
	assert.ok(scanAsk("psql -c 'GRANT ALL ON t TO bob'"));
	assert.ok(scanAsk("iptables -A INPUT -p tcp --dport 80 -j ACCEPT"));
	assert.ok(scanAsk("hping3 --flood -p 80 1.2.3.4"));
	assert.equal(scanAsk("ls -la"), undefined);
	assert.equal(scanAsk("echo hello > notes.md"), undefined);
});

test("kill switch：<workspace>/.ctf-auto/STOP 或 <rootDir>/STOP 存在即全部暂停", () => {
	const { rootDir, ws, chA } = layout();
	const guard = buildGuard({ rootDir, homeDir: path.dirname(path.dirname(rootDir)), resolvePreset: () => GUARD_PRESET });
	const agent = agentAt(chA);
	assert.equal(guard({ agent, name: "read", arguments: { file_path: path.join(chA, "notes.md") } }), undefined);
	assert.equal(killSwitchTripped(ws, rootDir), false);
	fs.writeFileSync(path.join(ws, ".ctf-auto", "STOP"), "");
	assert.equal(killSwitchTripped(ws, rootDir), true);
	const denied = guard({ agent, name: "read", arguments: { file_path: path.join(chA, "notes.md") } });
	assert.ok(denied && /熔断/.test(denied));
	fs.rmSync(path.join(ws, ".ctf-auto", "STOP"));
	fs.writeFileSync(path.join(rootDir, "STOP"), "");
	assert.equal(killSwitchTripped(ws, rootDir), true);
	assert.ok(guard({ agent, name: "write", arguments: { file_path: path.join(chA, "a.txt") } }));
});

test("buildAskListener：waterfall 礼仪——下游 allow 才 ask，下游 deny 原样放回", async () => {
	let asked = 0;
	const listener = buildAskListener({ resolvePreset: () => GUARD_PRESET, appendLog: () => { asked += 1; } });
	const agent = agentAt(layout().chA);
	const allowNext = async () => ({ kind: "allow" });
	const denyNext = async () => ({ kind: "deny", reason: "host-denied" });
	const ask = await listener({ agent, name: "bash", arguments: { command: "useradd bob" } }, allowNext);
	assert.equal(ask.kind, "ask");
	assert.ok(ask.reason);
	assert.equal((await listener({ agent, name: "bash", arguments: { command: "useradd bob" } }, denyNext)).kind, "deny");
	assert.equal((await listener({ agent, name: "bash", arguments: { command: "ls" } }, allowNext)).kind, "allow");
	assert.equal((await listener({ agent, name: "read", arguments: { file_path: "x" } }, allowNext)).kind, "allow");
	assert.equal(asked >= 1, true);
	const disabled = buildAskListener({ config: { askGate: false }, resolvePreset: () => GUARD_PRESET });
	assert.equal((await disabled({ agent, name: "bash", arguments: { command: "useradd bob" } }, allowNext)).kind, "allow");
});