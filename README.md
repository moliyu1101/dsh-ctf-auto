# dsh-ctf-auto

> DeepSeek Harness 的 CTF 自动解题编排插件：题面 / 附件 / 平台题目 → 单题工作区 → 子代理自主解题 → 事实链、尝试记录、flag 台账与复盘。

`dsh-ctf-auto` 把 CTF 解题拆成一条可观测、可恢复、可审计的流水线：主会话负责建题和调度，子代理在独立目录里侦察、分析、验证，每轮尝试都会留下事实、失败路径和证据。插件同时提供一个完整的 Web 题板，支持平台导入、工作台编辑、知识检索、打法记忆、报告和 Writeup 导出。

当前版本：`0.1.0`，包名 `@dsh-external/dsh-ctf-auto`。

---

## 特性一览

- **Agent 模式**：注册 `ctf-auto`（「CTF 自动解题」）模式，在会话里直接贴题即可派发解题子代理。
- **多轮编排**：并发队列、单次超时、整题预算、预算结算、自动换角度重试、重启恢复。
- **独立工作区**：每题一个目录，包含 `statement.md`、`notes.md`、`files/`、`scripts/`、`artifacts/`。
- **可观测过程**：attempts、facts、events、failedPaths、flag evidence 全部写入状态库并展示在面板。
- **靶机环境串行**：容器题同一时刻只跑一个，解出/收口后自动销毁环境，配额满时先回收残留再重试。
- **三平台适配**：CTFd、通用 JSON 与 DASCTF 开放 API（Bearer Token）；支持平台自动探测、按题导入、提示解锁、flag 提交回显。
- **安全边界**：子代理只能操作自己的题目；全局平台/配置/宿主工具仅主会话可用；工作台拒绝符号链接逃逸。
- **知识层**：检索导出的 Writeup、题目 notes 和导入资料；跨工作区可用。
- **记忆层**：解出题后自动沉淀**结构化打法卡**（识别特征 / 前置 / 步骤+命令 / 载荷 / 坑 / 验证 / 置信度 / 复用效果），下次遇到相似题按相似度召回并注入提示词。
- **复盘交付**：Markdown 报告、单题 Writeup、包含脚本/产物的 tar.gz 打包。
- **可移植打包**：自带题型卡、角色卡、脚本和测试；外部 `ctf-solver` 技能目录缺失时仍可加载自带题型卡。
- **REDTEAM 大屏（三段视图）**：第 9 个标签，对齐上游 `dsh-redteam-model` 的两种大屏形态 —— `作战台`（LIVE 深色指挥台、实时时钟、跨会话只读聚合、模块成果分布、任务流水、风险等级占比）与 `攻击面图谱`（AttackAtlas 四态矩阵、阶段带、目标锚定、双击派单），并保留 `统计台账`（经典 KPI / 分布 / 队列 / flag 台账）。
- **比赛策略层**：fifo / 分值优先 / 智能调度三种队列策略、手动置顶、卡点让位、按工作区的比赛窗口与收官纪律、平台分值与解出人数保留。
- **严格工作区隔离**：会话级作用域缓存、统一写门禁、题目归属强校验、导入按工作区内去重；全局视图只读且 flag/证据脱敏。
- **可拆分插件**：内置 `dsh-ctf-console` 只读扩展 bundle，可独立安装/卸载，从任意会话查询大屏快照与隔离自检。

---

## 工作方式

```mermaid
flowchart LR
    U[用户 / 主会话] --> B[题板与工作区]
    B --> O[Orchestrator]
    O --> S[解题子代理]
    S --> W[notes / scripts / artifacts]
    S --> F[flag 验证]
    F --> L[事实链与台账]
    L --> R[复盘 / Writeup]
    P[CTFd / 通用平台] --> B
```

一次完整的题目生命周期：

1. `ctf_solve_start` 或面板新建题目。
2. 状态库登记题目，创建独立目录并复制附件。
3. Orchestrator 按并发上限派发子代理。
4. 子代理在题目目录内侦察、实验、写脚本并验证 flag。
5. 验证通过后调用 `ctf_flag_record`；平台题也可以走 `ctf_platform_submit` 获取平台回显。
6. 失败时记录卡点和已试路径，自动换角度重试；退出或崩溃后可由下次启动恢复。

---

## REDTEAM 大屏（作战台 / 攻击面图谱 / 统计台账）

「大屏」标签是**只读聚合视图**，顶部可切换三段。四个只读端点并发拉取：`dashboard.redteam`、`atlas.summary`、`dashboard.summary`、`scope.check`。

### 1. 作战台（默认，对齐上游 `dsh-redteam-results` 任务台账作战大屏）

深色指挥台自带独立暗色令牌，不随宿主浅/深主题漂移：网格底纹、`LIVE · 15s 轮询` 呼吸灯、每秒推进的实时时钟、中央轨道图、6 张统计卡（题目总数 / 已验证·有效 / 进行中·待验证 / 严重+高危卡点 / 解题率 / 会话数）、`模块成果分布`、`任务流水 · 最新登记`、`风险等级占比` 堆叠条、工作区隔离栅栏与只读工作区索引。

数据层：`lib/redteam.js → buildRedteamScreen()`，端点 `dashboard.redteam`。

### 2. 攻击面图谱（对齐上游 `dsh-attack-atlas`）

| 区块 | 内容 |
|---|---|
| 目标锚定 | 目标名 + `(workspace, session, target)` 三键分账键；不同工作区/会话/目标绝不共账 |
| 阶段带 | `1 题面登记 → 2 模块路由解题 → 3 flag 验证台账 → 4 复盘报告`，状态 `pending / active / done` |
| 四态 | `已解·flag 验证`（金）/ `已试·卡点`（蓝）/ `不适用 N-A`（灰）/ `未开·预算让位`（红）；另有 `命中中`（青）与 `未测`（暗格）两个非终态 |
| 战场分区 | 题型模块（核心 8 模块 + 生态 4 模块 + 分诊入口）/ 赛制作战卡 / 纪律与台账，共 9 主类 |
| 形态 chips | 全部 / Jeopardy / AWD / KotH / 混合赛制，按 `formCategories` 过滤可见主类 |
| 双击派单 | 双击格子 → `atlas.prompt` 生成只读作战指令 → 复制进当前会话，或显式「登记为本工作区题目」（走 `challenge.add` 统一门禁） |

格子状态**只从题目事实推导**：已验证 flag、尝试次数、卡点、Writeup 产物、题目自带的 `atlas.marks` 显式标注；没有事实依据的格子保持暗格，不做猜测填充。

数据层：`lib/atlas.js → buildAtlas()`，端点 `atlas.summary` / `atlas.prompt`。

### 3. 统计台账（经典视图）

保留原有 `DashboardView`：`dashboard.summary` 提供 8 张 KPI、按模块/状态分布、工作区索引、解题趋势、调度队列、最近事件、flag 台账与隔离状态条。

模型侧另有两个只读工具：`ctf_redteam_screen`、`ctf_atlas_summary`，可在会话内直接查询同一份快照。

### 工作区隔离约束

`scope=all`（聚合索引 / LIVE 跨会话全局）时：作战台任务流水降级为**工作区级聚合行**，不展开其他工作区题目名/事件正文/flag；图谱格子仍只由本工作区事实推导，其他工作区只给统计索引并清空格子引用。切换工作区由会话 cwd 决定，面板不能伪造；派单登记属于写操作，必须满足 `canWrite`。

## 工作区隔离

隔离契约由 `lib/scope.js` 统一实现，**任何写判定都要求双方工作区非空且严格相等**：

1. **作用域缓存按 sessionId 分区**：移除了进程级 `lastWorkspace`。带 `sessionId` 的请求只认该会话的 cwd 或该会话自身的历史缓存；不带 `sessionId` 时只认当前面板绑定会话，绝不回退到别的工作区。
2. **统一写门禁**：`dispatchPanel` 在分发前对 `PANEL_WRITE_ENDPOINTS` 中的全部端点校验工作区，带题目 id 的端点再做一次 `canWrite` 归属校验；新增端点不会绕过。
3. **严格过滤**：`visibleChallenges("")` 返回空数组而非全量；`scopeToolToOwnChallenge` 移除了「目标处于 running 即放行」和「工作区为空即放行」两处绕过。
4. **导入去重按工作区内进行**：A 工作区导入过的平台题不再阻止 B 工作区导入；导入、批量开始/停止在工作区不可解析时直接拒绝。
5. **全局视图只读**：`state.get(scope=all)`、`dashboard.summary(scope=all)`、`dashboard.redteam(scope=all)`、`atlas.summary(scope=all)` 一律标记 `readonly`，flag 值与 evidence 正文脱敏；`dashboard.redteam` 的任务流水降级为工作区级聚合行，`atlas.summary` 清空格子引用且绝不合并其他工作区格子；`scope.check` 暴露无归属题与越权题计数。

验收方式：

```text
ctf_console_scope_check()        # 独立插件工具：本区/其他区/无归属计数
```

或在面板「大屏」页看隔离栅栏与状态条；HTTP 端点为 `scope.check`、`dashboard.summary`、`dashboard.redteam`、`atlas.summary`（派单指令为 `atlas.prompt`，只读）。

本轮补漏：`schedule.summary` 的队列/节奏/最近完成按工作区过滤；`session.remove` 纳入统一写门禁并逐题校验归属、空会话 id 直接拒绝；`challenge.refresh` 只刷新本工作区题目；`pipeline.run` 的拉新去重与 `platform.import` 口径一致（只在本工作区内判重）。

## 比赛策略层（调度优先级 / 收官纪律 / 比赛窗口）

对齐上游 `ctf-playbook` 的「比赛策略层」。核心是 `lib/strategy.js` 纯函数 + 编排器 `pickNext` 选队：

| 模式 | 说明 |
|---|---|
| `fifo`（默认） | 按入队顺序派发，与历史行为一致 |
| `value` | 平台分值高的题优先；同分先入队者优先 |
| `smart` | 分值 + 首通机会（0 人解出）+ 擅长模块（历史解出率）+ 卡点让位 + 等待时长 |

- **手动优先级**：队列行的「置顶 / 取消置顶」调用 `challenge.priority`，手动项压过所有自动加权。
- **卡点让位**：同题尝试 ≥ 2 次仍无结果会降权，把槽位让给新题；等待时长随时间回升，不会饿死。
- **收官纪律**：每工作区可设置比赛窗口（`contest.set` 写入 / `contest.get` 读取 / `clear:true` 清除）。剩余比例 ≤ 15%（无开始时间时距结束 ≤ 45 分钟）进入收官阶段：先收已开题、软题快抢、不开新硬题、未提交对账。作战台显示阶段横幅，调度页显示剩余时间与建议。
- **平台分值**：CTFd / 通用 JSON / DASCTF 的 `value`、`solves` 在导入时保留到 `challenge.platform`，用于排序与「首通机会」判定。
- **记忆衰减**：`memoryHalfLifeDays`（默认 180 天，0 = 关闭）对打法卡**排序分**做半衰期衰减（下限 40%）；相关性阈值仍按原始相似度，旧卡只降权、不淘汰。设置页可调整。

策略只决定「谁先拿到槽位」，不停止、不淘汰任何题目；`fifo` 模式与改动前完全一致。比赛窗口按工作区保存在 `<ws>/.ctf-auto/contest.json`，不会跨工作区覆盖。

## 一题一会话与并行 worker

执行模型从「父会话直派子代理」升级为三层：

```text
用户主会话（题板 / 策略 / 配置）
  └─ 题会话：每题一个，sessionId 持久化在题目上，cwd = 题目录
       └─ worker 子智能体：题会话内并行派发，cwd = 同一题目录
```

- **题会话**：`challenge.sessionId` 在首次 `startActivation` 成功后登记并落盘；`ctf_solve_status` 与题板摘要可查看。独立复核（reviewer）不覆盖该 id。停止/移除题目或会话时，题会话与全部 worker 一并中断。
- **`ctf_spawn_worker`**：仅题会话可调用。一次可提交多个互补子任务（侦察 / 附件分析 / 加密识别 / 独立复核等），默认最多 2 个并发、单次 4 个任务、单 worker 超时 10 分钟（设置页可改；`workerMode=off` 可关闭）。
- **严格边界**：worker 与题会话共用题目录与工作区归属；worker 只能操作当前题，`ctf_spawn_worker` 内禁止递归派生；会话身份优先于 cwd 声明，无法通过伪造 cwd 跨题派发。
- **结果闭环**：worker 结论写入 `<题目录>/workers/<n>.md` 并登记到 `challenge.workers` 与事件流。worker 输出只是待验证材料；由题会话汇总、独立验证后调用 `ctf_flag_record`，不采信未经验证的 flag。
- **提示词**：`workerMode=on` 时解题 prompt 自动注入「并行 worker」段，说明分工、并发上限与验证纪律；关闭后退回原有单代理行为。

## 安装

### 前提

- DeepSeek Harness Desktop，能正常使用 Agent 模式和子代理。
- Node.js `>=20`。
- 推荐准备一个可用的 `ctf-solver` 技能来源目录，以便加载外部模块技能；没有该目录时，插件自带的 4 张题型卡仍然可用。
- 可选安装 `@dsh-external/dsh-scanner-tools`；未安装时 preset 会自动跳过 scanner 行。

### 从本地目录安装

将本目录作为 DSH bundle 安装到当前 profile，把路径替换成你的实际绝对路径：

```text
plugin_manager action=install_bundle target=<absolute-path>/dsh-ctf-auto
```

安装或更新宿主代码后，按 DSH 的要求重新加载插件。首次使用建议先在主会话运行：

```text
ctf_solve_doctor()
```

### 从 tarball 安装

```bash
npm pack
```

生成的 `.tgz` 已包含 `lib/`、`assets/`、`test/`、`docs/` 和 `LICENSE`。随后使用 DSH 的 plugin manager 安装该 tarball，或使用对应 profile 的包管理命令安装。

> 插件不会自动安装外部 `ctf-solver` 技能目录。该目录缺失时，内置题型卡仍能工作，但部分模块技能会回退到通用 `ctf-playbook`。

---

## 快速开始

### 1. 使用 Agent 模式

新建会话时选择模式 **「CTF 自动解题」**，然后直接贴题面、附件路径或目标地址。模式人设会把题目交给编排器，而不是在主会话里反复手工操作。

### 2. 使用会话视图

在对话顶部打开 **「CTF 自动解题」**，再进入内部标签页：

| 标签 | 用途 |
|---|---|
| 大屏 | REDTEAM 作战台（LIVE 深色指挥台）/ AttackAtlas 攻击面图谱 / 统计台账（KPI、分布、趋势、队列与事件流） |
| 题板 | 题目状态、筛选、分组、工作台、开始/停止/重试 |
| 平台 | CTFd / 通用平台配置、拉题、导入、提示和提交 |
| 调度 | 并发队列、运行中尝试、预算和最近完成情况 |
| 台账 | 按状态/模块统计和 flag 证据 |
| 复盘 | Markdown 报告、Writeup 历史与预览 |
| 知识 | 私有知识库导入和检索 |
| 记忆 | 打法卡、事实流和沉淀操作 |
| 设置 | 运行时配置、诊断和模型参数 |

### 3. 主会话直接调用工具

```text
ctf_solve_start(
  title="Example Crypto",
  category="crypto",
  statement="题面全文……",
  files=["/absolute/path/to/challenge.zip"],
  maxAttempts=3,
  timeBudgetMinutes=20
)
```

返回题目 id 后：

```text
ctf_solve_status()
ctf_solve_status(id="c-...")
ctf_solve_log(id="c-...")
ctf_solve_retry(id="c-...", hint="尝试从 RSA 共模攻击方向入手")
```

`timeBudgetMinutes` 是**单题总预算**，从第一次尝试开始计时；实际单次尝试仍受全局 `timeoutMs` 限制。

### 4. 导入平台题目

在「平台」页填写地址和 Token 后：

```text
ctf_platform_status()
ctf_platform_import(ids=["uuid-or-id"], start=true)
```

导入时会按当前会话工作区落盘。未设置 `start=true` 的题目会以 `stopped` 状态创建，等待手动开始。通用平台的字符串/UUID ID 会按原样保留。

---

## 配置

### row 配置：`cordis.patch.yml`

| 键 | 默认值 | 说明 |
|---|---:|---|
| `concurrency` | `2` | 同时运行的解题子代理上限 |
| `timeoutMs` | `1800000` | 单次尝试超时，超时后中断并收口为 `timeout` |
| `maxAttempts` | `3` | 单题最多尝试次数（含第一次） |
| `autoRetry` | `true` | 失败或卡住后自动换角度重试 |
| `solverPreset` | `ctf-auto` | 子代理使用的 Agent preset |
| `solverModel` | `""` | 子代理模型；留空跟随默认 |
| `escalateModel` | `""` | 第二次及后续尝试使用的模型 |
| `rootDir` | `""` | 题板数据根目录；留空为 `~/.dsh/ctf-auto` |
| `wrapupRatio` | `0.8` | 预算结算触发比例，范围 `0.5`–`0.95` |
| `wrapupGraceMs` | `120000` | 结算宽限时间 |
| `reviewerEnabled` | `false` | 是否自动启动独立复核子代理 |
| `flagPatterns` | `[]` | 自定义 flag 形态正则 |
| `minEvidenceChars` | `12` | evidence 最短字符数 |
| `memoryTopK` / `memoryMinScore` | `3` / `0.3` | 打法卡召回参数 |
| `knowledgeTopK` / `knowledgeMinScore` | `3` / `0.08` | 知识片段召回参数 |
| `pricePerMToken` | `2` | 费用估算单价 |
| `autoDistill` | `true` | 解出后自动沉淀打法卡 |

其中大多数配置可以在面板「设置」页运行时修改，写入 `<rootDir>/config.json`。运行时修改主要影响后续尝试；题目创建时记录的 per-challenge 预算仍优先。

### 数据目录

```text
<session cwd>/.ctf-auto/<slug>/
  statement.md
  notes.md
  files/
  scripts/
  artifacts/
  flag.json

~/.dsh/ctf-auto/
  state.json
  platform.json
  config.json
  memory.json
  knowledge/
  writeups/
  reports/
  packages/
```

插件会在题目工作区下自动创建忽略规则，避免把 `.ctf-auto/` 中的笔记、附件和 flag 误提交到 Git；仍建议在使用前检查项目自身的 ignore 配置。

状态库、平台配置、运行时配置和导出物使用受限文件权限；平台 Token 当前以本地明文保存，敏感环境请自行限制账号和文件访问。

---

## 工具权限

插件当前提供分组化的 `ctf_*` 工具。主会话可以使用全局工具；解题子代理只允许操作自己的题目目录。

### 主会话可用工具

- **编排**：`ctf_solve_start`、`ctf_board_import`、`ctf_solve_status`、`ctf_solve_stop`、`ctf_solve_retry`、`ctf_solve_log`、`ctf_solve_doctor`
- **平台**：`ctf_platform_status`、`ctf_platform_import`、`ctf_platform_submit`、`ctf_platform_detect`、`ctf_platform_hints`
- **管理与导出**：`ctf_challenge_remove`、`ctf_report_export`、`ctf_writeup_export`、`ctf_writeup_pack`、`ctf_review_flag`
- **工作台/检索（主会话和子代理共享）**：`ctf_workbench_list`、`ctf_workbench_read`、`ctf_workbench_write`、`ctf_search`、`ctf_triage`
- **知识/记忆**：`ctf_kb_import`、`ctf_kb_search`、`ctf_recall`、`ctf_memory_list`、`ctf_memory_distill`
- **诊断与调度**：`ctf_schedule`、`ctf_target_probe`、`ctf_wsl_run`
- **REDTEAM 大屏（只读）**：`ctf_redteam_screen`（LIVE 作战台快照）、`ctf_atlas_summary`（AttackAtlas 四态图谱快照）

### 子代理工具

子代理按 `cwd` 绑定到当前题目，只能使用：

- **题会话专属**：`ctf_spawn_worker`（仅题会话可派发 worker；worker 会话本身不可再调用）
- 自己的工作台：`ctf_workbench_list`、`ctf_workbench_read`、`ctf_workbench_write`
- 自己的附件分诊和目标探测：`ctf_triage`、`ctf_target_probe`
- 自己的题板检索：`ctf_search`
- 自己的 `ctf_flag_record`
- 自己的 WSL 工作目录：`ctf_wsl_run`（cwd 和题目绑定会被强制到当前题目）
- 只读的知识/记忆召回：`ctf_kb_search`、`ctf_recall`

平台导入、提示解锁、平台提交、平台配置探测、全局知识导入、记忆沉淀和复核等副作用不会暴露给子代理；WSL 是例外，但只能使用当前题目目录。

### flag 验证规则

- `verified=true` 会先检查 flag 形态和 evidence 长度/占位词。
- `method=platform` 只能由宿主完成平台提交回显后使用，模型直接自报无效。
- `local-check` / `derivation` 仍依赖子代理提交的复现证据；高保证场景应使用平台回显或开启独立复核。
- `verified=false` 的候选 flag 不会把题目置为已解。

---

## 全自动流水线（拉题 → 解题 → 提交）

- 题板右上角「**全自动跑板**」：从当前平台拉取未解题 → 导入 → 立即入队开始；解出后按设置自动提交 flag。
- 设置页「**自动化**」卡：周期自动拉题（间隔/每轮题数）、导入后自动开始、解出后自动提交（默认开）。
- 对应端点 `pipeline.run`（支持 `dryRun` 预览候选）；自动提交结果写入 `challenge.platformSubmit` 与事件。

## 存储路径（跨会话持久）

- 记忆：默认 `~/.dsh/ctf-auto/memory/memory.json`
- 复盘：默认 `~/.dsh/ctf-auto/reports/`（Writeup 在 `reports/writeups/`）
- 设置页「存储路径」可改成任意目录；首次启用时会自动把旧数据复制过去，会话/题板重建也不影响。

## 平台接入

### CTFd

面板填写：

- `baseUrl`：例如 `https://ctfd.example.com`
- `apiToken`：CTFd API Token

支持：

- 查看账号与连接状态
- 拉取题目、详情和附件
- 按题目 ID 导入
- 解锁并记录 hints
- 提交 flag 并根据平台回显自动登记

CTFd API Token 只在同源请求中发送；外部 CDN/S3 附件不会携带平台 Token。

### 通用 JSON 平台

选择适配器模式 `generic`，填写 profile。最小示例：

```json
{
  "listPath": "/api/challenges",
  "detailPath": "/api/challenges/{id}",
  "submitPath": "/api/challenges/{id}/submit",
  "submitMethod": "POST",
  "submitBodyField": "flag",
  "map": {
    "list": { "dataPath": "data", "id": "id", "name": "name", "category": "category", "files": "files" },
    "detail": { "dataPath": "data", "description": "description", "connectionInfo": "connection_info" },
    "submit": { "statusPath": "data.status", "messagePath": "data.message", "okStatuses": ["correct", "accepted"], "alreadyStatuses": ["already_solved"] }
  }
}
```

通用适配器支持字符串 ID、Bearer Token 和自定义 headers；附件自动下载仍只对 CTFd 提供，通用平台请在题面中提供可手动处理的附件地址。

### DASCTF 开放 API（MCP / REST）

自研框架通过 MCP（HTTP JSON-RPC）接入：端点默认 `https://ctf2.dasctf.com/api/ai/v1/mcp`，请求头
`Authorization: Bearer $CTF2_AGENT_TOKEN`；连接后可用全部 24 个工具（练习/比赛题、附件、提交、靶机环境、
whoami、笔记等）。

面板选择适配器模式 `dasctf`，填写：

- `apiToken`：`CTF2_AGENT_TOKEN`（留空时读取同名环境变量）
- `baseUrl`：可留空（默认 `https://ctf2.dasctf.com`）
- `mcpUrl`：可留空（默认 `<baseUrl>/api/ai/v1/mcp`）

点「自动探测平台」会用 whoami 验证连通并显示可用工具数；导入/提交/靶机环境与 CTFd 流程一致：
`platform.status` 走 whoami，拉取题板走 `ctf2_agent_next_challenges`，详情/附件/提交按题目来源自动选择
练习或比赛工具；靶机用 `ctf_platform_env`（start/status/extend/delete）管理。

---

## 开发与测试

```bash
npm test
```

当前测试 runner 会递归执行 `test/` 下的全部 `.test.mjs`，覆盖：

- 编排、store、prompt、预算和重启恢复
- CTFd / 通用平台 / DASCTF 客户端、自动探测和错误处理
- 工作区隔离、子代理权限、跨工作区拒绝
- 符号链接写入保护、跨源 Token 防护
- 知识库、记忆、报告、Writeup、打包、分诊、WSL、靶机探测
- 打包文件资源和 preset 自带技能卡

当前状态：**263 个测试，263 通过**（全部使用临时目录和 fake/mock 服务，不依赖真实赛事平台）。其中 `test/core/strategy.test.mjs` 覆盖四态之外的队列排序、收官阶段、卡点让位与目标分账隔离；`test/core/orchestrator-priority.test.mjs` 覆盖真实编排器的选队、策略上下文容错与快照过滤；`test/platform/memory.test.mjs` 覆盖时间衰减；`test/security/workspace-isolation.test.mjs` 覆盖调度快照 / 会话删除 / 比赛窗口 / 优先级的跨会话隔离。独立控制台插件另有 7 项测试，CI 在 Node 20/22 × Linux/Windows 矩阵执行。

```bash
npm run check          # 主测试 + 子插件测试 + 离线安装自检
npm run check:install  # 只跑安装自检（清单/语法/端点/隔离契约/文档）
```

离线安装自检会校验 bundle 清单、全部 `lib/*.js` 语法、5 个大屏/隔离端点与 2 个只读大屏工具注册、作战台与图谱聚合层及其单测、会话级作用域缓存、子 bundle 清单及其测试、资源与语言包、README 契约。

### 独立控制台插件（可选）

`plugins/dsh-ctf-console` 是随包分发的**只读**扩展 bundle，可单独安装/卸载，不修改主插件状态库：

```text
plugin_manager action=install_bundle target=<absolute-path>/dsh-ctf-auto/plugins/dsh-ctf-console
```

安装后新增 `ctf_console_snapshot`、`ctf_console_workspaces`、`ctf_console_scope_check` 三个只读工具，以及 `GET /dsh-ctf-console/{health,snapshot,workspaces,scope}`。详见 `plugins/dsh-ctf-console/README.md`。

静态检查：

```bash
node --check lib/index.js
node --check lib/client.js
bash -n assets/scripts/*.sh
python3 -m py_compile assets/scripts/flag_check.py
```

### 目录结构

```text
package.json / cordis.patch.yml   DSH bundle 清单与加载配置
icon.svg / locale/                展示图标与语言资源
README.md / LICENSE               使用说明与许可证
lib/
  index.js          Host 入口、工具、Web 路由、平台和看门狗
  orchestrator.js   队列、并发、预算、重试和恢复
  store.js          状态库（原子写入、损坏恢复、上限裁剪）
  scope.js          工作区作用域唯一权威（严格判定/会话缓存/写端点清单）
  dashboard.js      经典统计台账聚合层（纯函数）
  redteam.js        LIVE 任务台账作战大屏聚合层（纯函数）
  atlas.js          CTF 版 AttackAtlas 四态图谱类目与聚合层（纯函数）
  strategy.js       比赛策略层：队列排序 / 收官阶段 / 擅长模块（纯函数）
  workers.js        题会话 worker 派发：权限判定 / 任务拆分 / 提示词（纯函数）
  prompt.js         解题 prompt、flag 提取、结果分类
  client.js         DSH Web 面板客户端（三段式 REDTEAM 大屏）
  ctfd.js           CTFd 客户端
  platform-*.js     通用平台和自动探测
  workbench.js      单题工作区文件操作
  report.js         复盘 Markdown
  writeup.js        Writeup 生成
  kb.js / memory.js 知识层和记忆层
assets/
  cards/            自带题型技能卡
  roles/            常驻、solver、recon、reviewer 角色卡
  scripts/          校验、分诊、解压和 WSL 转发脚本
test/               单元/安全/打包测试 + run-tests.mjs
scripts/            check-install.mjs 离线安装自检
plugins/            dsh-ctf-console 只读大屏扩展 bundle
.github/workflows/  ci.yml（Node 20/22 × Linux/Windows）
docs/               设计契约、解题操典和差距分析
```

---

## 安全检查清单

在把插件交给不可信题面或团队环境前，建议确认：

- 只从可信来源安装插件和 `ctf-solver` 技能目录。
- 子代理只使用自己的题目 id；不要手工把其他题目 id 传给子代理工具。
- 平台 Token 使用最小权限，并确认 `platform.json` 权限为 `0600`。
- 不要把 `.ctf-auto/`、`platform.json`、状态库或导出的 Writeup 提交到公开仓库。
- 对已验证 flag 使用平台回显或独立复核；不要把模型的自述当成绝对事实。
- WSL 工具会调用宿主 WSL，只在授权的题目环境中使用。

---

## 已知限制

- 真实 DSH 浏览器中的模式 chip、面板点按和不同宿主版本仍建议人工回归；自动化测试主要覆盖纯模块、Host 注册和 Web 路由。
- 真实赛事平台的登录、权限、附件路径和字段差异仍需实机验证；内置客户端只对本地 mock CTFd 做了端到端测试。
- `local-check` / `derivation` 仍然依赖模型提交的证据文本，不是密码学意义上的可信证明。
- 完整外部模块技能依赖 `ctf-solver` 技能目录；插件自带的 4 张题型卡可以独立工作，但模块覆盖会更窄。
- `ctf_wsl_run` 只在 Windows/WSL 环境有意义；其他平台会返回不可用诊断。
- 大附件、多模态分析和本地工具链仍受宿主环境和模型工具能力限制。

---

## 排障

### 模式不出现

1. 确认插件已加载并重新加载 profile。
2. 运行 `ctf_solve_doctor()` 检查 preset roster。
3. 检查 `skillSourceDir` 和 `skills` 目录是否存在。
4. 缺少外部技能目录时，模式仍应注册，题型卡会从插件自身加载。

### 子代理不可用

运行 `ctf_solve_doctor()`，检查：

- `subagents.available` 是否为 `true`
- `providers` 是否包含 `spawn`
- 是否存在 live root session
- 题目是否处于 `running` 或 `queued`，以及是否有遗留运行状态

### 平台无法导入

- 确认 `baseUrl` 和 Token 已保存。
- 先运行「测试连接」和「自动探测平台」。
- 通用平台检查 profile 中的 `dataPath`、`id`、`name` 和详情路径。
- 导入时务必带当前 `sessionId`，确保题目落到当前工作区。

### 题目不属于当前工作区

这是工作区隔离的正常行为。切换到题目所属工作区后再操作；「全部工作区」视图只允许只读查看，平台导入和写操作仍按当前会话工作区执行。

---

## 许可

代码采用 MIT License，详见 [LICENSE](./LICENSE)。仅应在获得授权的 CTF、实验或研究环境中使用，并遵守比赛规则和目标平台条款。
