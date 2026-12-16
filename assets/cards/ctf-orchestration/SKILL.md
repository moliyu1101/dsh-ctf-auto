---
name: ctf-orchestration
description: DSH 原生子智能体派发打法：用 subagent / subagent_fork / workflow / ralph 拆题并行、独立复核、卡题升级，并把结果汇入题板与共享解题图谱。
---

# ctf-orchestration：DSH 子智能体编排

DSH 宿主本身可以派发子智能体；本预设已挂载原生委派工具。**不要把所有事都塞进一个上下文**——按下面的分工用宿主能力并行推进。

## 何时派发

- **整板/多题并行**：一题一个子代理（或一模块一个），每个子代理只负责一道题或一条题线；主会话只做汇总与验证。
- **卡题升级**：同一思路连续失败 → 追加一个全新角度的 `subagent` 子代理（提示里附题面、已试路径、共享图谱摘要），而不是原会话反复重试。
- **交付前复核**：出报告/提交前，派一个独立 `subagent` 复核每一条已验证 flag（只给原始材料 + 证据路径，让它自己重跑/重算）。
- **两路线并行**：用 `subagent_fork` 从当前上下文分叉，同时验证两个互斥假设，先成功者收口。

## 原生工具（DSH 宿主提供）

| 工具 | 用途 | 备注 |
|---|---|---|
| `subagent` | spawn 独立子智能体做单一子任务 | 适合换角度解题、独立复核 |
| `subagent_fork` | 复制当前上下文分叉探索 | 适合并行验证互斥路线 |
| `workflow` | fan-out 多个子任务并汇总 | 适合整板题目/批量附件分诊 |
| `ralph` | 长循环自驱（有轮次上限） | 适合重复性枚举/脚本迭代 |
| `subagent_codex` / `subagent_claude_code` | 跨 harness 第二意见 | 仅在用户明确要求时使用（宿主暴露才可用） |
| `ctf_spawn_worker` | 题会话内结构化并行 worker | 登记 workers/、面板可见、超时与并发受宿主配置约束 |

- 派发前先用 `ctf_dispatch_pack` 生成派单包（题面/目标/已试与死路/图谱摘要/角色纪律/固定回报格式，直接作为 subagent prompt）；子代理回报后用 `ctf_dispatch_review` 做确定性核验（flag 候选证据线索、平台已拒识别、下一步），新候选只在主会话独立复现后才标 verified。
- 交付后或赛后用 `ctf_replay` 合成时间线复盘与 writeup 草稿（`format=writeup`）。

## 与本题工具的分工

- 你（题会话）负责：`ctf_graph_post` 占 intent/route → 派发子代理 → 汇总 → 独立验证 → `ctf_flag_record`。
- 子代理只做单一子任务；它的结论是**待验证材料**，不能直接采信；子代理不得再递归派发。
- 开放式探索/独立复核可直接用原生 `subagent` / `workflow`；需要面板可见、并发与超时受控的结构化并行（如 Web 侦察 / 附件分析 / 加密识别 / 复核）仍用 `ctf_spawn_worker`。
- 派发前先 `ctf_graph_query` 看 active intent 与 dead route，避免重复；派发后把任务写成 intent，回来后落 fact/route 并 `ctf_graph_release`。
- 子代理产出的脚本/产物必须落在当前题目录（`scripts/`、`artifacts/`、`workers/`），复核时给出可重跑路径。