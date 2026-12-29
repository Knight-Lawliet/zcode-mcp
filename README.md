![ZCode MCP — Codex 和 Antigravity 共用一个后台任务队列](docs/cover.svg)

<h1 align="center">Codex 提交，Antigravity 取回</h1>
<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#试一次跨客户端接力">跨客户端示例</a> ·
  <a href="#四个实用场景">使用场景</a> ·
  <a href="docs/guide.md">完整手册</a> ·
  <a href="CHANGELOG.md">更新记录</a> ·
  <a href="https://github.com/Knight-Lawliet/zcode-mcp/issues">反馈问题</a>
</p>

ZCode MCP 把 Windows 上已登录的 ZCode 接入支持 stdio 的 AI 客户端。你可以让 GLM 在后台核对数据、写测试或审查代码，自己继续在主会话里工作。任务完成后，先看摘要、文件变化和验证状态，再决定要不要读完整日志。

**一个客户端也能用。** 两端同时使用时，只需在同一台电脑上共享任务目录。每个新任务独立启动子进程，无需开放端口。

## 试一次跨客户端接力

假设你刚改完一组接口，想在提交前找出还在用旧参数的调用方。接入后，直接对客户端说下面两句话。

**① 在 Codex 提交**

> 调用 zcode_submit，只读检查当前仓库。对照 README、源码和测试，找出已经改名但仍被使用的参数。每条发现附文件路径和行号。提交后把 job_id 给我，不用等结果。

**② 在 Antigravity 取回**

> 用 zcode_result 取回刚才的任务，编号是「粘贴 job_id」。最多列出三处可能导致调用失败的问题，逐项对照源码验证。没有发现就说明检查范围。

拿到编号后即可关闭原会话。忘记保存编号也没关系，用 `zcode_jobs` 查询同一工作目录的最近任务。两端共用任务记录，各自的聊天历史仍然独立。

<details>
<summary><strong>看一个可复现的跨客户端测试</strong></summary>

运行 `node test.mjs --live`，脚本会通过 MCP SDK 启动两个客户端，真实调用 ZCode 两次，消耗模型额度。

~~~text
客户端 A   提交只读任务，要求记住 TIGER49 并仅回复 ZCODE_OK
客户端 A   取得 job_id 后断开
客户端 B   用 job_id 取回结果                 → ZCODE_OK
客户端 B   用 sessionId 续问刚才的单词         → TIGER49
~~~

`job_id` 用来找回一次后台执行，`sessionId` 用来继续原来的 ZCode 对话。这个测试验证两个独立 MCP 连接之间的接力，不需要打开两个桌面应用。

</details>

## 快速开始

准备 Windows、Node.js 24 和已登录的 ZCode。测试环境为 ZCode Desktop 4.2.1 / CLI 0.18.4。使用 Git 工作树需要 Git，CSV 质检和完整回归测试需要 Python 3.12+。

~~~powershell
git clone https://github.com/Knight-Lawliet/zcode-mcp.git C:\tools\zcode-mcp
Set-Location C:\tools\zcode-mcp
npm.cmd ci --ignore-scripts
~~~

默认入口为 `D:\ZCode\resources\glm\zcode.cjs`。安装位置不同，请在客户端的 MCP 环境中设置 `ZCODE_ENTRY`，并按实际路径修改下面的启动命令。

### Codex

~~~powershell
codex mcp add zcode -- "C:\Program Files\nodejs\node.exe" "C:\tools\zcode-mcp\server.mjs"
codex mcp get zcode
~~~

也可以把 [TOML 示例](codex.toml) 加入 `~/.codex/config.toml`。二选一即可。

### Antigravity

将下面的 `zcode` 项合并到已有的 `mcpServers` 中，保存后重新加载 MCP。

~~~json
{
  "mcpServers": {
    "zcode": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\tools\\zcode-mcp\\server.mjs"]
    }
  }
}
~~~

**验证接入**　新开会话，让客户端调用 `zcode_status` 检查路径与版本。再让它用 `zcode_execute` 在当前目录只读执行「只回复 OK，不调用任何工具」。第一步检查环境，第二步才会实际调用模型。

## 四个实用场景

| 你要做的事 | 怎么派给 ZCode | 回来先看什么 |
|---|---|---|
| 写独立脚本或小模块并自测 | 新建后台编辑任务，传 `profile="simple_code"`（默认 `low` 档）和 `allow_edits=true`；可信环境可配 `ZCODE_EDIT_MODE=yolo` 直接跑测试 | 180 秒文件改动抽查、`file_changes`、自测输出与实际差异 |
| 同时给两个模块补测试 | 从 Git 仓库根目录分别提交，显式开启 `allow_edits` 和 `isolate_worktree` | 两个独立工作树的差异、测试结果和接口兼容性 |
| 查清合并后少了哪些样本 | 用 `quality` 按处理顺序指定 CSV、主键和变量 | 每步行数变化、重复键、缺失与异常分位数 |
| 独立核对论文表格 | 用 `paper_audit` 只读比对论文、日志与代码，不提供初审意见 | 页码、表号、原始数值与代码位置 |

<details>
<summary><strong>示例：让 GLM 解释样本变化，同时在本地复算关键指标</strong></summary>

把下面的参数交给 `zcode_submit`。将路径和列名改成自己的，两表都要包含主键和时间列，最后一张表还需包含数值列。

~~~json
{
  "cwd": "D:\\research",
  "prompt": "对照清洗脚本和两份 CSV，解释每一步样本减少的原因。列出可复查的代码行和未解释的差额。",
  "profile": "data_cleaning",
  "allow_edits": false,
  "quality": {
    "files": ["raw.csv", "clean.csv"],
    "keys": ["firm_id", "year"],
    "columns": ["return"],
    "time": "year"
  }
}
~~~

GLM 负责解释处理逻辑，本地 [quality.py](quality.py) 独立读取 CSV。用 `zcode_result` 的 `view="checks"` 查看完整统计。行数差只能定位问题，不能直接当作匹配失败率。

</details>

## 九个工具，按需取结果

| 步骤 | 工具 | 用法 |
|---|---|---|
| 检查环境 | `zcode_status` | 加 `include_runtime=true` 查看模型、支持的思考档位与会话窗口 |
| 执行任务 | `zcode_execute` · `zcode_submit` | 短任务同步返回，长任务后台执行 |
| 跟踪与取回 | `zcode_progress` · `zcode_result` | 查看进度，或一次等待最多 8 个任务 |
| 深入核查 | `zcode_read_output` · `zcode_continue` | 按关键词检索长输出，或在原会话续问 |
| 管理任务 | `zcode_jobs` · `zcode_cancel` | 按目录找回任务，或取消正在运行的作业 |

默认 `digest` 只返回验收摘要。需要完整核验数据时选 `checks`，需要模型正文时选 `evidence`，需要排错时看 `raw`。长输出可按 `output_id` 分页读取。

**调档、止损与离线复盘**　新任务传 `reasoning_level="high"` 可单次切换至原生 app-server 通道（实测 GLM-5.4 支持 `low`、`high`、`max`，不改全局默认）；也可在客户端环境中按需配置 `ZCODE_READONLY_LEVEL=high`（后台常规只读默认降档提速，`paper_audit` 保留默认深度）和 `ZCODE_EDIT_MODE=yolo`（已授权编辑直接执行命令，公开默认 `edit`）。后台只读默认总超时 `600s`、空闲 `240s`、首步 `120s` 无活动提前止损，并自动补计多步真实用量。随时可运行本地 `node roi.mjs` 离线核查任务产出、GLM 用量与客户端协调开销（不经 MCP 暴露会话日志）。

## 使用边界

- 默认只读依赖 ZCode 的工具限制并禁用 Bash；若只读提示词疑似要求运行脚本或试算，提交时会返回警告。`yolo` 仅建议在可信环境启用；严格隔离请使用受限账户或只读副本。任务内容可能发送给模型提供商。
- 后台结果默认明文保存在 `~/.zcode-mcp/jobs`。两个客户端须使用同一个 `ZCODE_JOB_DIR` 才能互查。请勿传入密钥或未经授权的数据。
- 目录锁只约束本服务。独立工作树从 `HEAD` 创建，不包含未提交的修改。取消任务不会回滚文件，也不会自动合并或删除工作树。
- `completed` 仅表示执行结束。验收时检查 `result.ok`、`needs_review` 和真实差异。套餐额度查询需要单独配置密钥，详见[手册](docs/guide.md)。

[完整参数与排错](docs/guide.md) · [更新记录](CHANGELOG.md) · [离线回归测试](docs/guide.md#验证) · [设计参考](docs/guide.md#设计参考)
