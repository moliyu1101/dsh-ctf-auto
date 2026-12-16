# 红队全场景扩展（redteam-auto）

本插件在保留 `ctf-auto`（CTF 自动解题）的基础上，新增面向全场景红队评估的统一框架：
**engagement 授权项目 → 范围检查 → finding 发现 → evidence 哈希链 → 四道宿主真值门 → 报告 → 收口**。

## 组成

| 层 | 文件 | 作用 |
|---|---|---|
| 领域模型与存储 | `lib/engagement.js` | engagement / scope / finding / evidence 账本（`<rootDir>/engagements.json`） |
| 工具面 | `lib/index.js`（`rt_*`） | 11 个模型工具：创建/更新/查看项目、范围检查、证据、发现、验证/驳回、列表、报告、收口 |
| 模式 | `lib/preset.js` + `assets/roles/redteam.md` | 新增 `redteam-auto`（「红队全场景」）preset，与 `ctf-auto` 共存 |
| 运行时护栏 | `lib/guard.js` | 护栏同时覆盖 `ctf-auto` 与 `redteam-auto`（写边界、敏感路径、危险命令、速率纪律、STOP 熔断） |
| 报告 | `buildEngagementReport` | Markdown 报告落到 `<工作区>/.ctf-auto/redteam/<engagementId>-report.md` |

## 四道宿主真值门（不靠模型自觉）

1. **G-SCOPE**：未声明授权目标（`scope.targets` 为空）、资产命中排除项、或超出授权时间窗时，一律拒绝登记 finding。
   支持域名/通配 `*.example.com`、子域名、IPv4、CIDR、URL 路径前缀、本地路径前缀；排除项优先。
2. **G-EVIDENCE**：验证 finding 必须关联 ≥1 条实质证据（内容 ≥12 字且非占位词），且证据哈希链完整。
3. **G-REVIEW**：验证必须提供复核人（`reviewer`）和 ≥12 字复核意见（锚定证据，不接受一句「通过」）。
4. **G-REPORT**：生成报告与收口前，要求所有 finding 已复核（无 `open`）、至少 1 条 `verified`、证据链校验通过。

证据账本每条记录包含 `sha256`（内容+来源摘要）、`prevHash`、`hash = sha256(prevHash | digest)`，串联成防篡改哈希链；`verifyEvidenceChain` 可全量校验。

## 工具清单（`rt_*`）

- `rt_engagement_create` / `rt_engagement_update_scope` / `rt_engagement_get` / `rt_engagement_list`
- `rt_scope_check`
- `rt_evidence_add`
- `rt_finding_record` / `rt_finding_verify` / `rt_finding_reject` / `rt_finding_list`
- `rt_report_generate` / `rt_engagement_close`

所有工具按当前会话工作区强制隔离：显式 id 不属于当前工作区直接拒绝；缺省 id 取当前工作区最近 active 项目。

## 工作区布局

```
<workspace>/
  .ctf-auto/
    guard-log.md                 # 护栏拒绝/审批审计
    STOP                         # 熔断标记（存在即暂停全部工具）
    redteam/<engagementId>-report.md
<rootDir>/                       # 默认 ~/.dsh/ctf-auto
  engagements.json               # 红队项目状态
  traces.jsonl                   # 过程留痕
  injections.jsonl               # 状态信封投递记录
```

## 配置（`DEFAULTS` 新增项）

| 配置 | 默认 | 说明 |
|---|---|---|
| `guardEnabled` | `true` | 工具级护栏 + 审批监听 |
| `envelopeEnabled` | `true` | 逐轮状态信封（`ctf-auto`） |
| `envelopeMaxChars` | `1200` | 信封长度上限 |
| `traceEnabled` | `true` | 过程留痕捕获 |
| `traceRetentionDays` | `14` | 留痕保留天数 |
| `traceMaxRows` | `50000` | 留痕最大行号（超过的旧记录读取时过滤） |
| `submitGateEnabled` | `true` | 平台提交门（未登记候选的 flag 拒绝提交；平台判错回流为误报并重开探索） |

## 后续路线（P2–P3）

- 深度模式包：AD / binary / cloud / forensics-ir / osint 的专用技能卡与工具面
- 面板红队任务板：engagement 进度、findings 泳道、证据浏览
- 多引擎异构 worker（参考 muteki 的 Planner/Workers/Reviewer 分工）
- 跨 harness 复核双签与报告模板导出（PDF/HTML）