# ZCode MCP

**在 Codex 或 Antigravity 里，把耗时的工作交给 GLM。**

你继续在原来的对话里提需求。主模型负责拆解任务、判断方案和验收，ZCode MCP 负责把指定的任务交给本机已登录的 ZCode，由 GLM 在后台执行。只用一个客户端就能完成整个流程，无需手动切换模型或来回复制答案。

![主模型规划任务，通过 ZCode MCP 交给 GLM 执行，再取回结果验收](docs/cover.svg)

[快速开始](#快速开始) · [第一次使用](#第一次使用) · [协作规则](#协作规则) · [常见问题](#常见问题) · [完整手册](docs/guide.md) · [更新记录](CHANGELOG.md) · [反馈问题](https://github.com/Knight-Lawliet/zcode-mcp/issues)

## 哪些工作值得交给 GLM

假设你要比较 **20 组回测参数**。你可以在 Codex 里这样说：

> 沿用已确认的交易规则、费用和数据区间，用 ZCode 跑完参数表中的 20 组组合。允许在指定实验目录写入和运行回测脚本。保留每组结果和失败日志。你负责复算基准组，再解释收益和回撤的变化。

| 阶段 | 谁来做 | 交付什么 |
|---|---|---|
| 确定比较口径 | 主模型与你 | 输入文件、参数表、基准组和验收标准 |
| 批量执行 | GLM | 逐组结果、执行日志和未解决的错误 |
| 核对结果 | 主模型 | 检查 20 组有无遗漏或重复，独立复算基准组 |
| 解释差异 | 主模型 | 哪些参数改善了收益，哪些同时放大了回撤 |

这个例子需要可运行命令的环境。默认只读任务无法运行回测。若仅允许写文件，可让 GLM 准备脚本，由主模型在获准的环境中运行。

**能省多少主模型额度？** 最有机会省下的是反复改脚本、读日志和重跑所需的多轮对话。分派、等待和验收也会消耗主模型额度，GLM 调用另计。改一行配置、解释一个报错或读取现成结果，通常直接让主模型完成更快。

## 快速开始

准备 Windows、Node.js 24 和已登录的 ZCode。测试环境为 ZCode Desktop 4.2.1 / CLI 0.18.4。使用 Git 工作树需要 Git，CSV 质检和完整回归测试需要 Python 3.12+。

~~~powershell
git clone https://github.com/Knight-Lawliet/zcode-mcp.git C:\tools\zcode-mcp
Set-Location C:\tools\zcode-mcp
npm.cmd ci --ignore-scripts
~~~

两种客户端任选其一。示例假设 Node 安装在 `C:\Program Files\nodejs`，本仓库位于 `C:\tools\zcode-mcp`。如果路径不同，请相应修改启动命令。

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

### 如果 ZCode 装在其他位置

默认入口为 `D:\ZCode\resources\glm\zcode.cjs`。如果实际位置不同，请将下面的示例路径改成你电脑上的 `zcode.cjs` 路径，保存后重启客户端。

**Codex** 在已有的 `~/.codex/config.toml` 中添加以下配置。若已有同名配置段，只需合并变量。

~~~toml
[mcp_servers.zcode.env]
ZCODE_ENTRY = 'C:\Apps\ZCode\resources\glm\zcode.cjs'
~~~

**Antigravity** 在上面 `zcode` 对象的 `args` 行末加逗号，再添加下面的 `env` 属性。

~~~text
"env": { "ZCODE_ENTRY": "C:\\Apps\\ZCode\\resources\\glm\\zcode.cjs" }
~~~

### 检查连接

新开会话，让客户端调用 `zcode_status` 检查路径与版本。再让它用 `zcode_execute` 在当前目录只读执行「只回复 OK，不调用任何工具」。第一步检查环境，第二步才会实际调用模型。

## 第一次使用

在已接入的客户端打开这个仓库，发送下面一段话。默认只读，无需授权写文件。

> 用 zcode_submit 提交一个只读任务，cwd 填当前仓库的绝对路径。请 GLM 阅读 server.mjs，对照 README 的九个工具，列出遗漏或名称不一致的项目，并附源码行号。提交后告诉我 job_id，再用 zcode_result 等待结果，最后你自己核对一遍。

你会先拿到任务编号 `job_id`。主模型可以在等待期间处理其他工作。取回后，先看任务是否成功，再对照源码核实发现。若摘要没有列出行号，让主模型用同一个编号和 `view="evidence"` 读取正文。

## 协作规则

安装 MCP 后，客户端就有了调用工具的能力。你可以像上面那样点名使用 ZCode，也可以把下面的规则合并到 Codex 项目的 `AGENTS.md` 或 Antigravity 的 `GEMINI.md`，让主模型自行判断何时委派。具体是否调用仍由客户端和主模型决定。

~~~markdown
## 使用 ZCode 协作

- 主模型负责确定方案、拆分任务和最终验收。简单问答和小改动直接完成。
- 适合委派的工作包括批量重跑、独立模块开发和有明确范围的文档核查。
- 用 zcode_submit 提交任务。指定工作目录的绝对路径、允许访问的文件、
  输入与输出、验收标准。不要传入凭据或未经授权的数据。
- 默认只读。只有用户已授权写入时才设置 allow_edits=true。
  需要执行命令时先确认环境权限。同一目录的写入串行进行。
- 提交后记录 job_id，不重复执行已交出的工作。用 zcode_result 等待，
  运行中继续长等。等待结束、尚未生成文件或主模型能更快完成，都不足以接管。
  仅用户要求、需求改变、明确阻塞或核实停滞时用 zcode_cancel，填写 category 和 reason。
  等到终态并核对已有文件后再接管。
- 交付前核对实际文件差异、测试结果或原始证据。说明未通过的检查。
~~~

## 更多用法

| 场景 | 怎么交给 GLM | 主模型怎么验收 |
|---|---|---|
| 给独立模块补测试 | 授权写入后用 `profile="code_module"`，列出边界条件和可修改文件 | 查看差异，运行测试并确认覆盖了指定条件 |
| 同时改两个模块 | 从 Git 仓库根目录分别提交，开启 `allow_edits` 和 `isolate_worktree` | 分别检查两个工作树，再做集成测试 |
| 解释样本减少 | 让 GLM 读清洗逻辑，同时用 `quality` 在本地统计 CSV | 核对行数、重复键与缺失值 |
| 独立复核论文 | 用 `paper_audit` 只读核对论文、日志和代码，先保留自己的判断 | 按页码、表号和代码位置回查原始数值 |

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

## 九个工具，按需取结果

| 步骤 | 工具 | 用法 |
|---|---|---|
| 检查环境 | `zcode_status` | 加 `include_runtime=true` 查看模型、支持的思考档位与会话窗口 |
| 执行任务 | `zcode_execute` · `zcode_submit` | 短任务同步返回，长任务后台执行 |
| 跟踪与取回 | `zcode_progress` · `zcode_result` | 查看进度，或一次等待最多 8 个任务 |
| 深入核查 | `zcode_read_output` · `zcode_continue` | 按关键词检索长输出，或在原会话续问 |
| 管理任务 | `zcode_jobs` · `zcode_cancel` | 按目录找回任务，或取消正在运行的作业 |

默认 `digest` 只返回验收摘要。需要完整核验数据时选 `checks`，需要模型正文时选 `evidence`，需要排错时看 `raw`。长输出可按 `output_id` 分页读取。

## 常见问题

**和直接打开 ZCode 有什么区别？**

直接使用 ZCode 时，你自己转述需求、跟踪任务、把结果带回主会话。接入后，主模型可以通过工具完成这些步骤。两个客户端共享的是任务记录，各自的聊天历史仍然独立。

**需要另外填 API Key 吗？**

正常执行任务复用本机 ZCode 登录。只有通过 `zcode_status(include_quota=true)` 查询套餐余额时才需要单独配置密钥。查到的是该密钥对应的套餐，请核对它是否属于桌面登录账户。

**怎样知道委派是否划算？**

在项目目录运行 `node roi.mjs`，查看本地任务产出、GLM 用量和可用的 Codex 协调记录。重点看有多少任务交付了可用成果，以及主模型花了多少轮解释和返工。没有同类任务的对照数据，就无法推算准确的节省比例。

**为什么能改文件却跑不了测试？**

`allow_edits=true` 开启编辑，公开配置默认使用 `edit`。可以由主模型运行测试，或为编辑任务配置预先登记的 `verify_cmd`。仅在可信且已授权的环境中考虑 `ZCODE_EDIT_MODE=yolo`，它允许直接执行命令。详见[权限与验收配置](docs/guide.md#调度与验收)。

## 使用边界

- 默认只读依赖 ZCode 的工具限制并禁用 Bash；若只读提示词疑似要求运行脚本或试算，提交时会返回警告。`yolo` 仅建议在可信环境启用；严格隔离请使用受限账户或只读副本。任务内容可能发送给模型提供商。
- 后台结果默认明文保存在 `~/.zcode-mcp/jobs`。两个客户端须使用同一个 `ZCODE_JOB_DIR` 才能互查。请勿传入密钥或未经授权的数据。
- 目录锁只约束本服务。独立工作树从 `HEAD` 创建，不包含未提交的修改。取消任务不会回滚文件，也不会自动合并或删除工作树。
- `completed` 仅表示执行结束。验收时检查 `result.ok`、`needs_review` 和真实差异。套餐额度查询需要单独配置密钥，详见[手册](docs/guide.md)。

[完整参数与排错](docs/guide.md) · [更新记录](CHANGELOG.md) · [离线回归测试](docs/guide.md#验证) · [设计参考](docs/guide.md#设计参考)
