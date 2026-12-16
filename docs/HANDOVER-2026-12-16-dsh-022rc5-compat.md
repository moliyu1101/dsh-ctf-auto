# 交接文档 · dsh-ctf-auto 适配 DSH 0.2.2-rc.5 修复（2026-12-16）

- 仓库：`C:\Users\田心渝\Downloads\dsh-ctf-auto`（`@dsh-external/dsh-ctf-auto` 0.1.0，branch `main`）
- 提交：`eb99a64` 「修复 DSH 0.2.2-rc.5 子代理 API 漂移（派发崩溃/会话与 provider 探测为空）与大屏 CSS 类名冲突」（本地提交，未 push）
- 宿主版本：DSH Desktop `@deepseek-ai/dsh-desktop-runtime` 0.2.2-rc.5（`C:\Users\田心渝\AppData\Local\Programs\DeepSeek Harness\resources\app\dsh`）
- 触发场景：本会话用 `ctf_solve_start` 派发 CTF 题 `easyssti`，派发即崩；同时用户在面板里看到题板/大屏页面版式崩坏

---

## 一、现场现象

1. **自动解题派发失败**（`ctf_solve_status` 事件流）：
   `父会话 session-d63903c9-… 派发失败：Cannot read properties of undefined (reading 'id')`，重试一次仍一样，题目置 `stuck`。
2. **诊断输出缺项**（`ctf_solve_doctor`）：
   - `子代理 providers：（无）`（实际 host 注册了 `spawn` / `fork`）
   - `活跃会话：（无）`（实际当前 lead 会话存活）
3. **面板页面版式崩坏**（用户截图）：
   - `大屏`/`题板` 标签里左侧导航竖着占满、右侧主内容空白；
   - 或主内容被挤成很窄的一条（`一键开始(1)`、`刷新`、`新建题目` 横排按钮变成竖排，筛选控件在 ~100px 宽度里折行、左侧被裁切）。

---

## 二、根因

### 2.1 DSH 0.2.2-rc.5 子代理 API 契约变化（4 处）

rc.5 的 `@deepseek-ai/dsh-subagent`（`src/index.ts`、`src/types.ts`、`src/manager.ts`）与旧版相比：

| 能力 | 旧版（插件原写法） | rc.5 实际契约 |
|---|---|---|
| 派发 | `startActivation({ provider, label, request: { prompt, parent, cwd, agentPreset, agentOptions }, signal, delivery })` | `SubagentActivationSpec` **字段平铺**：`{ provider, label, prompt, parent, cwd?, agentPreset?, agentOptions?, signal, delivery }`；`is` 里第一件事就是 `agents.get(spec.parent.id)` → `spec.parent` 为 undefined 时正好抛 `Cannot read properties of undefined (reading 'id')`（即现场报错） |
| 取消信号 | 未传 / 可缺省 | `signal: AbortSignal` **必填**（`manager.trackStartup(ancestry.root, spec.signal, …)`）；worker 派发旧代码根本没带 |
| 收尾消息 | `sendMessage(sender, targetId, content, {})` | 第 4 参 `SubagentSendMessageOptions` 必须带 `signal`；`manager.sendMessage` 第一行 `options.signal.throwIfAborted()` |
| 会话枚举 | `ctx.get("agents").roots()` | 已移除。`AgentRegistry` 只暴露 `get(id)` / `list()` / `create()` / `resume()`… ；root 判定看 `agent.session.header.origin !== "subagent"`（子会话在 `child-agent.ts` 写 `origin: 'subagent'`） |
| provider 枚举 | `subagents.list()` | 已移除。只剩 `getProvider(name)`，注册表是实例私有字段 `providers: Map<string, SubagentProvider>` |

> 旁注：`trustedHosts` 旧实现取 `ctx.get("webRuntime")?.trustedHosts`，而 rc.5 的 `WebRuntime` 注册名是 `'web'`（网页搜索/抓取运行时，与 HTTP 服务无关）；`--trusted-host` 解析结果落在 `webStartup` 服务（`WEB_STARTUP_SERVICE = 'webStartup'`）的 `trustedHosts` 字段。回环地址本来放行，但非回环（局域网/自定义 host）访问面板会被 `isTrustedRequest` 拒 403。

### 2.2 面板 CSS 类名冲突（1 处）

`lib/client.js` 的 CSS 数组里有两段定义同名类 `.dsh-ctf-shell`：

- 外层「左侧导航 rail + 主内容 main」横向骨架（CSS 第 700 行左右）：
  `.dsh-ctf-shell{display:flex;align-items:flex-start;gap:18px;min-height:100%;min-width:0}`，配套 `.dsh-ctf-main{flex:1;min-width:0;container-type:inline-size}`、`.dsh-ctf-rail{width:188px;flex:none}`。
- 后来给「大屏三段视图切换条」新增的壳（CSS 第 966 行附近）也起名 `.dsh-ctf-shell`：
  `.dsh-ctf-shell{display:flex;flex-direction:column;gap:10px}`。

同一 `<style>` 表里后定义覆盖前定义 → 外层壳变成 `column`，又因 `align-items:flex-start` 未覆盖，`main` 在交叉轴按 fit-content 收缩成很窄的宽度，rail 反而放到上面。`DashboardScreen` 渲染的 `<div className="dsh-ctf-shell">`（client.js:1912 附近）与 `.dsh-ctf-shell-bar/-title/-modes/-hint` 是一套，只属于大屏。

---

## 三、改动清单（提交 eb99a64）

### `lib/index.js`（+95 / −40 行左右）

| 位置（新行号） | 改动 |
|---|---|
| 585–645 | 新增 3 个兼容 helper：`rootAgents()`、`subagentProviderNames()`、`activationSpec({...})` |
| 678–682 | `candidateParents()` 改用 `rootAgents()`（原来是 `agents?.roots?.() ?? []`） |
| 1261–1263 | `interruptAttemptSessions()` 改用 `rootAgents()` |
| 1530 | `stateSummary()` 的 `subagents.providers` 改用 `subagentProviderNames()` |
| 1920–1924 | `ctf_solve_doctor` 工具里的 `sessions` 改用 `rootAgents()` |
| 809 | `handle.send` → `svc.sendMessage(parent, sessionId, body, { signal: new AbortController().signal })` |
| 844–853 | `spawnAttempt` 的 `activationArgs = activationSpec({...})`（平铺 spec；`presetUsable` / `model` 逻辑不变） |
| 865–866 | preset 回退：`const fallbackArgs = { ...activationArgs }; delete fallbackArgs.agentPreset;`（不再删 `request.agentPreset`） |
| 2377–2405 | worker 派发：`const controller = new AbortController();` + `activationSpec({... signal: controller.signal })`；`handle.interrupt()` 先 `controller.abort()` 再 `sub.interrupt(...)` |
| 3970–3975 | `trustedHosts()`：先 `webRuntime.trustedHosts`（旧宿主兼容），再 `webStartup.trustedHosts`，否则 `[]` |
| 4383 / 4387 | 面板 `doctor` 端点：`sessions` 用 `rootAgents()`，`subagents.providers` 用 `subagentProviderNames()` |

关键 helper 逻辑：

```js
function rootAgents() {
  const agents = agentsService(); if (!agents) return [];
  let all = [];
  try {
    if (typeof agents.roots === "function") all = agents.roots() ?? [];       // 旧宿主
    else if (typeof agents.list === "function") all = agents.list() ?? [];    // rc.5+
  } catch { all = []; }
  const out = [];
  for (const agent of Array.isArray(all) ? all : []) {
    try {
      if (!agent || agent.id == null) continue;
      const sid = String(agent.id);
      if (typeof agents.get === "function" && !agents.get(sid)) continue;      // 只留 live
      if (String(agent?.session?.header?.origin ?? "") === "subagent") continue; // 排除子会话
      out.push(agent);
    } catch { /* skip */ }
  }
  return out;
}

function subagentProviderNames() {
  const sub = subagentsService(); if (!sub) return [];
  try { if (typeof sub.list === "function") return (sub.list() ?? []).map(String); } catch {}
  try { const registry = sub.providers; if (registry && typeof registry.keys === "function") return [...registry.keys()].map(String); } catch {}
  const names = [];
  for (const name of ["spawn", "fork"]) {
    try { if (typeof sub.getProvider === "function" && sub.getProvider(name)) names.push(name); } catch {}
  }
  return names;
}

function activationSpec({ label, provider = "spawn", parent, prompt, cwd, agentPreset, agentOptions, signal }) {
  const spec = {
    provider, label: String(label ?? ""),
    prompt: [{ type: "text", text: String(prompt ?? "") }],
    parent, signal: signal ?? new AbortController().signal, delivery: "parent"
  };
  if (cwd) spec.cwd = String(cwd);
  if (agentPreset) spec.agentPreset = String(agentPreset);
  if (agentOptions) spec.agentOptions = agentOptions;
  return spec;
}
```

### `lib/client.js`（2 行）

- CSS 第 966 行：`.dsh-ctf-shell{display:flex;flex-direction:column;gap:10px}` → `.dsh-ctf-dashshell{…}`（`.dsh-ctf-shell-bar/-title/-modes/-hint` 名字不动，无冲突）
- `DashboardScreen` 渲染处：`h("div", { className: "dsh-ctf-shell" }, …)` → `h("div", { className: "dsh-ctf-dashshell" }, …)`

外层 `.dsh-ctf-shell`（横向骨架）保持原样，`@media (max-width:760px)` 里对 `.dsh-ctf-shell` 的窄屏竖排规则仍生效。

### 测试

- 改：`test/security/challenge-session.test.mjs`——worker 断言从 `call.request.parent/cwd/prompt` 改为 `call.parent/cwd/prompt`，并新增 `call.delivery === "parent"`、`call.signal` 是 AbortSignal、`call.request === undefined`。
- 新：`test/core/host-rc5-compat.test.mjs`（3 条）：
  1. `rc.5 宿主形态：providers 与活跃 root 会话可读出（无 roots()/list()）`——假 host 的 `agents` 只有 `get()/list()`、`subagents` 只有 `getProvider()` + 内部 `providers` Map；
  2. `rc.5 宿主形态：startActivation 平铺 spec（parent/prompt/signal 必填，无嵌套 request）`；
  3. `rc.5 宿主形态：wrapup 注入收尾消息时 sendMessage 带 options.signal`（假 `sendMessage` 里 `sendOptions.signal.throwIfAborted()`，没有 signal 会直接抛）。

---

## 四、验证记录（全部在 2026-12-16 本机执行）

| 命令 | 结果 |
|---|---|
| `node test/run-tests.mjs` | `tests 316 / pass 316 / fail 0` |
| `node plugins/dsh-ctf-console/test/run.mjs` | `tests 7 / pass 7` |
| `node scripts/check-install.mjs` | `12/12 项通过`（含 `node --check` 全 lib 语法） |
| 面板 HTTP 冒烟（`POST /dsh-ctf-auto/{state.get,challenge.get,doctor,dashboard.summary,dashboard.redteam,atlas.summary,scope.check,report.list,writeup.list,config.get,platform.status}`） | 全 200；客户端 `request()` 端点与 server `dispatchPanel` 路由表比对无缺口（50 个用到的端点都能命中） |

**测试环境注意点（重要）**：本机跑测试时若把 `TEMP/TMP` 设在带 `.ctf-auto` 路径段的目录下（例如 `…\cxstudy\.ctf-auto\<题>\artifacts\tmp`），会有 7 条用例假失败——`scope.workspaceFromDir()` 按 `\<sep>.ctf-auto\<sep>` 回溯工作区，把临时目录误判成某工作区下的题目录，`guard-log.md` 写到别处。把 `TEMP/TMP` 换到不含 `.ctf-auto` 的目录（例如 `C:\Users\田心渝\AppData\Local\cxstudy\tmptest`）后即 316/316 全绿。在干净 `HEAD`（未打补丁）上同样的 7 条也失败，与本次改动无关。

---

## 五、生效步骤（尚未完成，需要人工一步）

提交只改了 `C:\Users\田心渝\Downloads\dsh-ctf-auto` 源码；**运行中的 DSH 进程里仍是旧模块**（修复后再次调用 `ctf_solve_doctor` 依然显示「providers：（无）」「活跃会话：（无）」）。

1. 在 DSH Desktop 中重载插件 / 重启应用；或在 plugin manager 里对 `C:\Users\田心渝\Downloads\dsh-ctf-auto` 重新 `install_bundle`（profile 目录 `~/.dsh/profiles` 在会话里被宿主 guard 拦截，无法确认 profile 下是软链还是拷贝，也无法代为触发 reload）。
2. 重新调用 `ctf_solve_doctor` 验收：应显示 `子代理 providers：spawn, fork` 且活跃会话含当前 lead 会话。
3. 对 `easyssti`（题 id `c-mxq3gtl7-9vb`，现为 `stuck`，两次派发失败留痕）执行 `ctf_solve_retry`，应能正常进入 `running` 并派生出子会话。

---

## 六、遗留项 / 后续建议

1. **`lib/index.js` 的 `ctx.get("agents").roots()` 兼容分支**：rc.5 下永远走不到，保留只为兼容旧宿主；若确定不再支持旧版可删。
2. **`spawnAttempt` 里的 `allCandidates` 是死代码**（`const allCandidates = challenge ? candidateParents(challenge) : candidateParents();` 算完没用，真正用的是 `owner`/`panel`）。本次未动，避免改变 A+B 隔离语义；后续可清理或补注释。
3. **`subagentProviderNames()` 的 `sub.providers` 读法依赖 TS `private` 仅编译期私有**（运行时是普通字段）。若未来 rc 改成 `#providers` 私有字段，会回退到 `getProvider("spawn"/"fork")` 探测；到时可改为只认 `getProvider` 或向宿主反馈补 `listProviders()`。
4. **`presetOf(agent)` 用 `agentPresets.composedPreset(agent?.ctx)`**：rc.5 签名是 `composedPreset(ctx: Context)`，当前传的是 `agent.ctx`（OK）；如后续改为按 session 查询需要跟进。
5. **UI 侧无法自动验证**：本会话没有浏览器 DOM/截图通道，CSS 冲突的定位基于源码阅读 + 用户截图对照；重载后请在题板/大屏/设置三个标签各看一眼布局（尤其窄窗口 760px 以下）。
6. 面板 HTML 的 `chat` 侧栏里若仍出现「导航在上、内容在下」，说明运行进程还是旧 `client.js`（客户端 bundle 也随 reload 更新），先确认 reload 是否生效。

---

## 七、上下文留档

- 相关题：`easyssti`（id `c-mxq3gtl7-9vb`），工作区 `C:\Users\田心渝\AppData\Local\cxstudy\.ctf-auto\easyssti-7837y0`
- 本会话临时脚本（非仓库内容，可清扫）：
  - `…\.ctf-auto\easyssti-7837y0\scripts\patch_dsh_ctf_auto.mjs`（改 index.js / client.js 的补丁脚本，可复现 diff）
  - `…\scripts\patch_tests.mjs`（改 worker 测试 + 落新测试文件）
  - `…\scripts\host-rc5-compat.test.mjs`（新测试文件的源）
  - `…\scripts\probe_panel.mjs`、`check_endpoints.mjs`、`scan_services.mjs`（诊断用）
- 本仓库其他说明：`README.md` 安装章节（`plugin_manager action=install_bundle target=<绝对路径>`），`scripts/check-install.mjs` 为离线安装自检。
