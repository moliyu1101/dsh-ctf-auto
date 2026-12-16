import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CARDS = path.join(ROOT, "assets", "cards");

test("自带技能卡覆盖 CTF 总路由与核心模块", () => {
  const dirs = fs.readdirSync(CARDS, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  for (const name of ["ctf-router", "ctf-web", "ctf-crypto", "ctf-pwn", "ctf-reverse", "ctf-forensics-misc", "ctf-ai", "ctf-orchestration"]) {
    assert.ok(dirs.includes(name), `缺少技能卡 ${name}`);
  }
});

const CORE_CARDS = ["ctf-router", "ctf-web", "ctf-crypto", "ctf-pwn", "ctf-reverse", "ctf-forensics-misc", "ctf-ai"];

test("每张技能卡有合法 frontmatter（name/description），核心模块卡含 flag 验证与防提示注入约束", () => {
  for (const dir of fs.readdirSync(CARDS, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    const text = fs.readFileSync(path.join(CARDS, dir.name, "SKILL.md"), "utf8").replace(/\r\n/g, "\n");
    const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
    assert.ok(m, `${dir.name} 缺少 frontmatter`);
    assert.match(m[1], new RegExp(`^name:\\s*${dir.name}$`, "m"), `${dir.name} 的 name 应与目录一致`);
    assert.match(m[1], /^description:\s*\S+/m, `${dir.name} 缺少 description`);
    if (CORE_CARDS.includes(dir.name)) {
      assert.match(text, /ctf_flag_record/, `${dir.name} 应指向 flag 登记验证`);
      assert.match(text, /数据|注入|不执行|不因/, `${dir.name} 应有提示注入/数据边界约束`);
    }
  }
});