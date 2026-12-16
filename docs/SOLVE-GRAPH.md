# CTF 共享解题图谱（solve graph）

面向 CTF 并行解题（题会话 + 多个 worker）的共享黑板，参考 muteki 的 Shared Solve Graph / blackboard 协议，按 CTF 语义收窄为六类节点。

## 节点类型

| type | 字段 | 用途 |
|---|---|---|
| `fact` | `text`、`source?` | 已知事实：指纹、版本、约束、结论 |
| `intent` | `text`、`owner`、`ttlSec`（30–3600，默认 300） | 正在尝试的解题方向；带租约，防止多个 worker 重复同一路径 |
| `route` | `text`、`state`（open/active/dead/solved） | 候选攻击路径，判死的路径会进入摘要提醒「勿重试」 |
| `evidence` | `path`（题目录内相对路径，拒绝绝对路径与 `..`）、`note?` | 产物引用，供复核与报告引用 |
| `flag_candidate` | `value`、`verified`、`method?` | 候选 flag（`ctf_flag_record` 会自动写入） |
| `platform_verdict` | `platformStatus`、`message`、`accepted` | 平台提交回显（`platformSubmit` 自动写入） |

## 行为要点

- **intent 租约与冲突**：同方向文本（忽略大小写与空白）已有他人 `active` intent 时，不重复插入，返回 `conflict: true` 与占用者；同 owner 重发则续租。过期 intent 在查询/摘要时自动标记 `expired`，之后可重新 claim。
- **释放权限**：只有 owner 或宿主（`host` / `main`）可以 `ctf_graph_release`，结果写入 `result`。
- **摘要注入**：派发 worker 时把 `solveGraph.digest(ch.id, 1200)` 注入 `buildWorkerPrompt`（在「题面」之前），包含计数、活跃方向（含 owner 与剩余租约）、开放/已死/已跑通路径、最近事实、产物引用；没有节点时不注入。
- **工作区隔离**：四个工具都走 `scopeToolToAccessibleChallenge`，子代理只能访问自身题目的图谱。

## 工具

- `ctf_graph_post`：追加节点（`id`、`type` + 类型相关字段）
- `ctf_graph_query`：按 `type` / `status` / `q` / `limit` 过滤，时间倒序
- `ctf_graph_release`：结束 intent 租约并写结果
- `ctf_graph_digest`：输出与 worker prompt 同源的紧凑摘要

## 存储

`<rootDir>/graphs/<challengeId>.json`（默认 `~/.dsh/ctf-auto/graphs/`），原子写（tmp + rename），写入失败不阻塞主链。