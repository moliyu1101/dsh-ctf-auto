# dsh-ctf-console

CTF 作战大屏**只读扩展**。与 `dsh-ctf-auto` 主插件分开安装/卸载，可在任意会话里查询解题态势。

## 边界

- **只读**：不注册写工具、不修改主插件 `state.json`、不写题目目录。
- **严格隔离**：工作区由会话 cwd 决定；未解析时拒绝返回全量明细。`scope=all` 只给跨工作区统计索引 + 脱敏 flag 台账。
- **自包含**：聚合逻辑在 `lib/snapshot.js`，不 import 主插件代码；单独安装本目录也可用。

## 安装

把本目录作为 DSH bundle 安装到当前 profile：

```text
plugin_manager action=install_bundle target=<absolute-path>/dsh-ctf-auto/plugins/dsh-ctf-console
```

`cordis.patch.yml` 可配置：

| 键 | 默认 | 说明 |
|---|---|---|
| `statePath` | `~/.dsh/ctf-auto/state.json` | 主插件状态库路径 |
| `defaultRange` | `all` | `ctf_console_snapshot` 默认时间范围 |

## 模型工具

| 工具 | 作用 |
|---|---|
| `ctf_console_snapshot` | KPI / 模块分布 / 队列 / 事件流 / flag 台账，`scope=all` 时脱敏 |
| `ctf_console_workspaces` | 所有工作区的只读统计索引（不含明细） |
| `ctf_console_scope_check` | 本区 / 其他区 / 无归属题计数与四项策略检查 |

## 只读 HTTP 端点

`GET /dsh-ctf-console/health`、`/snapshot`、`/workspaces`、`/scope`。仅支持 GET，其他方法返回 405。
`snapshot` 支持 `workspace`、`range`、`scope` 查询参数。

## 测试

```bash
node test/run.mjs
```
