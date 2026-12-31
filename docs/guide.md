# ZCode MCP 使用手册

[返回首页](../README.md)

## 1.9.1 等待、接管与取消记录

- 可在客户端环境启用 `ZCODE_AUTO_WAIT=1`。省略 `wait_sec` 时，`zcode_result` 对仍在运行或排队的任务自动追加一轮等待，最多两轮共 480 秒。宿主调用上限需留余量，建议 540 秒。显式指定等待时间、查询进度和提交任务不续等。
- 返回 `next_action=wait` 时继续长等。心跳异常先诊断。等待结束、暂无文件、主模型能更快完成都不足以接管。活动可用时返回 `last_activity_at`（毫秒时间戳）、`inactive_sec`。每 10 秒按活动变化尝试读取已完成步骤的请求数 `completed_requests` 和输出 `output_tokens`，缺失表示未知。`output_bytes` 包含诊断流，不能视作模型产出。
- 取消活动任务需提供 `category` 和具体 `reason`（最多 400 字，避免敏感信息）。仅限 `user_request` 用户要求、`scope_changed` 需求改变、`blocked` 已确认无法继续、`stalled` 核实停滞。最后一类需有有效活动记录且静默达到空闲阈值（关闭时按 600 秒）。其他类别由调用方核实。首次请求的时间、原因和阶段保存在任务的 `cancellation` 中。接管前等待终态并核查文件。
- 编辑型 `backtest` 和 `code_module` 默认空闲 600 秒，其余 240 秒。显式设置优先，首步和总时限不变。

## 1.9.0 提速、止损和离线 ROI 审计

- 客户端环境变量 `ZCODE_READONLY_LEVEL`（可选 `low`、`high`、`max`，未设置或设为 `cli` 时保持 CLI 默认行为）可为新建后台只读任务自动降档（`paper_audit` 和 `zcode_continue` 续问不受影响，单次显式传 `reasoning_level` 优先）。`zcode_status` 新增 `default_readonly_level` 展示当前设置。
- 收紧后台默认超时：只读默认 `timeout_sec=600`（编辑仍为 `3600`），默认 `idle_timeout_sec=240`。新增首步启动超时（`min(ZCODE_STARTUP_TIMEOUT_SEC || 120, idle_timeout_sec)`，空闲超时设为 `0` 时同步关闭），CLI 或原生通道长时间 0 步无输出时以 `timeout_reason="startup"` 提前止损。
- 只读任务禁止 Bash/终端；`preparePrompt` 明确约束静态核查，若提示词疑似要求运行命令或内存试算，提交时会在 `warnings` 返回提醒。
- 修复原生 app-server 多步任务漏计缓存输入的问题：当 SQLite `stepUsage` 记录的累计用量高于或比 `session/usage` 更完整时，优先采用 `completed_steps`，数据库不可用时回退 `session`。
- 新增零模型开销的离线审计脚本 `node roi.mjs [days|all] [--json]`，本地交叉统计任务状态、GLM 真实步数/用量及 Codex 纯协调步数与 `wait` 次数，不通过 MCP 暴露任何会话日志。保留 `handoff.mjs` 兼容旧用法，不再要求模型在长会话中额外消耗轮次手动记账。

## 1.8.0 编程任务和用量

- 默认只读。仅在已授权 allow_edits=true 时才使用编辑权限。公开版默认为 edit，客户端环境变量 ZCODE_EDIT_MODE=yolo 可将已授权编辑改为全权限，单次 edit_mode=edit 或 yolo 优先。yolo 能直接执行命令，目录锁和工作树不提供安全隔离，仅在可信环境启用。只读任务拒绝 edit_mode，权限不匹配时停止。zcode_status 的 default_edit_mode 显示当前设置。
- 有独立工作时先提交，之后用 zcode_result 的 job_ids 批量等待，省略 wait_sec 使用客户端配置。不要在等待期间另外轮询 progress。只剩等待时可以在提交时指定 wait_sec。等待到期不会终止任务。
- 简单独立编辑使用 profile=simple_code 和 allow_edits=true，默认 low，可显式改档。yolo 下可直接运行测试，普通权限下仅用文件工具，安排主模型或登记的验收器执行测试。复杂编程使用 code_module，保留模型默认档。两者都优先完成可运行版本，编辑运行到 180 秒时抽查一次目录变化，checkpoint 只作提示，不自动取消。文件变化包含目录中的其他进程写入，partial 为真时覆盖不完整。
- 后台结果及 zcode_jobs 区分 session、completed_steps 和 unavailable。新会话优先用运行时用量，缺失时通过会话、目录、时间窗口读取 SQLite 已完成步骤的数字字段。续问只计当次窗口。取消、重试或中断可能漏掉未落库的请求。ZCODE_ACTIVITY=0 禁用数据库补计。缓存属于输入，推理可能包含在输出内，不能重复相加。用量不能直接换算成净节省。
- Codex 本机在任务结束后可使用 node handoff.mjs <job_id> accepted 登记直接采用，或用 rework、takeover 标记返工或接手起点。完成后在同一线程单独运行 node handoff.mjs <job_id> done。仅使用当前 CODEX_THREAD_ID 对应日志的累计 token_count 计数，差值包括期间同线程其他工作及工具调用，避免交叉执行。结果保存在本地任务记录，随原记录过期。未标记、无日志或非 Codex 客户端不能推算接管成本。不要将日志传给模型。

## 1.7.0 按需使用原生会话

保留 9 个工具。默认 CLI 行为不变。无参数的 zcode_status 不启动 app-server。

- zcode_status(include_runtime=true) 建立临时会话，不发送模型任务。返回默认模型、可用档位、当前提供商的模型目录。context_window 是会话报告值，catalog_context 是目录声明值，max_output 是目录输出上限。与实际可用剩余上下文有区别。
- 新建 zcode_execute / zcode_submit 传 model、reasoning_level 或 native_progress=true 中任一项，会在独立进程使用 app-server。模型限定当前提供商，支持的档位以探测结果为准。不更改全局默认，不支持的请求直接报错。续问 zcode_continue 仍使用 CLI，请省略这三项。
- 例如只读检查可使用以下 zcode_submit 参数，将 cwd 换成实际路径。

    {"cwd":"D:\\research","prompt":"核对表1和原始日志，列出行号","model":"GLM-5.4","reasoning_level":"high","allow_edits":false}

- 新通道只读使用 guarded 和 Read、Glob、Grep 白名单，编辑需显式 allow_edits=true。遇到权限请求拒绝执行，不自动审批。工具限制不等同操作系统沙箱。原生进度通过 zcode_progress 和 zcode_result 显示事件序号、阶段和活动时间，不返回思考内容。原生 stdout 是规范化结果，原始协议帧不会落盘。失败不自动回退 CLI，以免重复执行。
- zcode_status(include_quota=true) 仅当 MCP 进程环境中配置 ZCODE_BIGMODEL_QUOTA_KEY 时向固定的 open.bigmodel.cn 智谱接口请求该密钥对应套餐信息。不要在提示词或代码中填写密钥。不读取或解密桌面凭据。没有密钥、套餐不支持或请求失败时显示 unavailable，不按本地用量估算余额。与桌面登录账户是否一致需自行核对。
- npm.cmd test 为离线测试。node native.test.mjs --live 用本机 GLM-5.4 在临时目录读一份测试文件，检查独立调档与默认值，消耗模型额度。

## Antigravity

把下面内容合并到 MCP 配置 JSON。已有 mcpServers 时只添加其中的 zcode 键，保存后重新加载 MCP。

```json
{
  "mcpServers": {
    "zcode": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": [
        "C:\\tools\\zcode-mcp\\server.mjs"
      ]
    }
  }
}
```

## Codex

将下面内容加入 `~/.codex/config.toml`，已有同名表时替换该表。按客户端等待策略设置调用上限。开启自动续等时建议 `tool_timeout_sec = 540`。

```toml
[mcp_servers.zcode]
command = 'C:\Program Files\nodejs\node.exe'
args = ['C:\tools\zcode-mcp\server.mjs']
```

也可在 PowerShell 执行等效命令，二选一即可。

```powershell
codex mcp add zcode -- "C:\Program Files\nodejs\node.exe" "C:\tools\zcode-mcp\server.mjs"
codex mcp get zcode
```

## 调度与验收

- GLM 的验证描述只影响 needs_review。缺少独立验收时仍提示复核。独立校验失败时各视图的 result.ok 均为 false。quality.summary 为完整 JSON 字符串，显示值保留约 7 位有效数字，优先展示异常列，omitted_columns 表示省略列数。精确值见 checks。
- 提交前检查验收器和隔离仓库，执行时再次检查。验收日志保留末尾 4096 / 1024 个字符（stdout / stderr）。隔离写锁覆盖实际工作树，同一仓库可同时派发多个独立任务。仍须自行检查集成冲突。
- 活动库读取等待 200 ms，连续三次异常后降级，保留总超时。若后台心跳中断且 worker 已退出，orphan_pid 仅供核对，请先确认进程身份和写入状态。

保留原 9 个工具，所有任务默认只读。同步 zcode_execute 旧调用若确需写入，必须显式传 allow_edits=true。plan 不能替代系统权限隔离。zcode_status 默认仅检查 CLI，可选探测运行时与额度。

### 提交与等待

- zcode_submit 默认立即返回。可传 wait_sec（0–240），到期时未完成则返回 job_id，继续后台工作。相同活动后台请求可复用同一编号，取消共享任务会影响所有等待者。force=true 强制新建，仍遵守目录和会话互斥。
- zcode_result 传 job_id 或 job_ids 数组（最多 8 项），wait_mode 为 all 或 any。any 也会返回其他任务的当前状态。单次等待超时不会取消作业。Codex 可配置 ZCODE_WAIT_SEC=240，未设置时按任务年龄分档，前 45 秒等待 45 秒，随后至 135 秒等待 90 秒，再往后等待 180 秒，任务完成会提前返回。若宿主超时较短，可把 ZCODE_WAIT_SEC 设为 45 或直接传 wait_sec。按实际客户端超时调整。旧脚本可指定 wait_sec=0。
- 默认 view=digest，含 GLM 自报 reported、CLI 退出码、验证状态、改动摘要、质检和未决项。verification.status=not_run 表示未执行验证。即使 status=completed 也要检查 result.ok 和 needs_review。独立验收失败时返回 verification_failed。保留 summary、checks、evidence 和 raw，checks 有完整质检和变更记录，批量不支持多份 raw。zcode_read_output 支持 query 字面检索，按 next_offset 继续。zcode_jobs 按 cwd 汇总最近 30 个后台任务的可用 CLI 用量，缺失不推算，不代表平台扣费。
- 活动监测与调度分开，调度采用本机 SQLite WAL 和短事务。取消和故障不自动回滚写入。队列能清理失效 PID 和已终结记录，不保证能分辨所有 PID 回收情况。
- isolate_worktree=true 仅用于来自 Git 仓库根的全新后台编辑任务。使用当前提交 HEAD，在 ~/.zcode-mcp/worktrees 建 detached 工作树，不包含未提交的文件、未跟踪数据或虚拟环境。不自动合并或删除。任务结束后检查 worktree 路径，再决定是否合并与清理。非隔离任务锁仅约束本服务，主模型须遵守 locked_write_root。
- 编辑前后比较目录快照，过滤 .git、虚拟环境、缓存、node_modules 和链接。最多遍历 4000 项、每次约 2.5 秒，文件 ≤1 MiB 且累计 ≤16 MiB 时比较哈希，其余用大小和修改时间。最多列前 60 个差异。partial 提示扫描不完整。快照包含其他程序造成的变化，不能证明变更归属或完全无改动。

### 验收和科研

profile 可选 general、data_cleaning、regression、simple_code、code_module、paper_audit（仅只读）、backtest，用于指定自检要求。任务需自行说明研究口径。独立质检还需传 quality，仅 zcode_submit 支持场景与质检参数。

    {"files":["原始.csv","筛选后.csv"],"keys":["代码","日期"],"columns":["收益率"],"time":"日期"}

仅检查目录内 UTF-8 CSV，按顺序统计各阶段行数变化、完整键唯一数、额外重复行、空键、字符串时间范围（建议 ISO 日期）。最后一步统计缺失、非数值、非有限值、有效数、均值、样本标准差、线性插值分位数及极值。缺失或异常需核实，不能仅凭行数差推断匹配率。最多 8 表、每表 50 万行、合计 128 MiB、12 个数值字段。用 ZCODE_PYTHON 指定 Python 3.12+ 绝对路径；独立运行可将上述 JSON 输给 python -I -B -X utf8 quality.py 的 stdin。质检清单写入本地任务 JSON 的 result.quality.manifest。

verify_cmd 只接受预先登记的名称，限明确授权的编辑任务。默认没有登记脚本。配置在 ~/.zcode-mcp/verify.json 或 ZCODE_VERIFY_CONFIG，示例为

    {"unit":{"cwd":"D:/project","bin":"C:/Program Files/nodejs/node.exe","script":"D:/trusted/check.cjs","sha256":"脚本的64位SHA256"}}

仅 node.exe 或 python.exe 直接运行指定脚本，cwd 为任务的实际执行目录，前后核对脚本哈希，验收最多 120 秒且受剩余任务时间限制。脚本与配置应在工作区外并由用户保护，只运行可信项目。不要用脚本执行未知命令。退出码只证明该脚本结论，不能证明科研结论。独立验收不会自动安装或授权任何命令。

运行 npm.cmd test 可做隔离回归，node test.mjs --live 会真实调用 ZCode 两次。


后台状态、原始输出和解析结果以明文保存在当前用户 ~/.zcode-mcp/jobs，可用 ZCODE_JOB_DIR 指向受保护的绝对目录。两个客户端须使用同一位置才能互查。任务文件不单独保存输入提示，但输出可能含敏感内容。列举或运行期间定期清理完成超过 7 天的记录，ZCode 自身会话另行保留。避免将敏感数据放入后台任务。同目录写入受共享队列约束。

## 设计参考

[derlux96 的后台任务](https://github.com/derlux96/zcode-mcp/blob/main/src/mcp-server.mjs) 和 [Six6stRINgs 的显式会话管理](https://github.com/Six6stRINgs/zcode-mcp/blob/main/src/zcode_mcp/protocol.py)。本实现继续使用本机 CLI，无需安装这两个项目。

## 调用补充

后台默认要求 GLM 在授权内执行、自检和复验，按摘要、发现、文件、验证、遗留、证据分栏。严格格式可在 general 模式传 report=false。若模型没有按模板返回，会用原文节选。后台只读默认 600 秒，编辑 3600 秒，idle_timeout_sec 按场景默认 240 或 600 秒，0 可关闭。ZCode 活动数据库用于尽力匹配活动和补计用量，失配时仅总超时生效。新建只读任务可选 retry_once=true。默认最多 3 个 CLI，ZCODE_MAX_CONCURRENCY 可覆盖。多个客户端应使用相同调度设置。zcode_continue 传原 cwd 和 parsed.sessionId，background=true 可后台续问。

## 同步调用

- `zcode_status({})` 通过 doctor --json 检查路径、Node 和内置 CLI 版本，不测试联网或登录。ZCode 桌面版 4.2.1 对应本次实测 CLI 0.18.4。
- `zcode_execute` 必填 prompt 和 cwd。示例为只读任务。

```json
{
  "prompt": "列出本目录的源码文件，不修改文件。",
  "cwd": "C:\\tools\\zcode-mcp",
  "allow_edits": false,
  "timeout_sec": 90
}
```

默认 CLI 通道每次以独立 Node 子进程执行 --prompt、--cwd、--json、--no-color，关闭 stdin，不经 shell，仅 zcode_continue 续接会话。prompt 上限 28000 个 UTF-16 单元，过长请拆分。命令行和 ZCode 记录可能保存提示词，避免传入密钥。

- zcode_execute 的 allow_edits 默认 false，显式传 true 选 edit，允许修改工作区。false 选 plan 并用 --disallowed-tools 禁用 Bash、Edit、Write、NotebookEdit 和 Agent。此限制依赖 CLI，外部工具或插件仍可能产生副作用。严格只读请使用受限账户或只读副本。
- 帮助列出 build、edit、plan、yolo、guarded。裸 --prompt 默认 yolo，服务不使用该默认值。没有独立免确认开关。需要审批的操作可能失败或等待，建议缩小任务范围、检查 ZCode 权限设置和 stderr。
- 1.7.0 开始，显式传 model 会通过 app-server 选型。旧版忽略此参数。
- timeout_sec 为 1 到 86400 的整数，默认 300。超时或 MCP 取消时执行 taskkill /PID <pid> /T /F。若系统禁止 taskkill，会尝试终止直接子进程并返回 error，此时需检查残留进程。客户端提前断开时也应检查任务状态，避免重复写入。
- 返回 structuredContent 和兼容文本，含 ok、exit_code、timed_out、duration_sec、stdout、stderr、parsed 等。JSON 取 parsed.response，JSONL 解析成数组。长输出检查 stdout_truncated、stderr_truncated 和 output_id。
- 两个客户端共享本机登录、额度和 ZCode 磁盘数据。独立进程不会隔离文件写入。同一目录的写任务请串行，或分别使用不同 cwd / Git worktree。

## 路径与排错

在客户端启动环境设置 NODE_BIN（默认 node，PATH 找不到时使用当前 Node）和 ZCODE_ENTRY（默认 D:\ZCode\resources\glm\zcode.cjs）。建议使用绝对路径。Antigravity 可在 zcode 对象内增加 env，Codex 可用 [mcp_servers.zcode.env]。若启动服务的 Node 本身移动，还要更新 command。

本机复用 %USERPROFILE%\.zcode\cli。遇到 Built-in Provider Config 错误，检查入口目录的 ..\config\provider\zcode-builtin.json。服务自动为子进程设置 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE，优先尊重已有环境变量。路径变更后重启客户端，先调用 zcode_status 再用短提示验证登录。

协议解析失败时检查启动命令必须直接指向 node.exe 和 server.mjs，避免 npm 启动横幅、PowerShell 输出或 console.log 污染 stdout。服务诊断仅可使用 stderr。测试脚本单独运行。

## 验证

`npm.cmd test` 离线模拟两客户端并发、JSONL、目录校验、截断、非零退出及进程树超时。请在允许 taskkill 的 Windows 环境执行。`node test.mjs --live` 通过 SDK 验证 tools/list、status 和两次真实只读请求（提交后关闭原客户端、另一个客户端取回并续问），会消耗模型额度。
