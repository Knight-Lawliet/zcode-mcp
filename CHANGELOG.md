# 更新记录（Changelog）

本文件记录 ZCode MCP 公开版本的变更历史，完整参数说明见 [使用手册](docs/guide.md)。

## v1.9.1（2027-01-01）

### 等待与进度

- 设置 `ZCODE_AUTO_WAIT=1` 后，调用 `zcode_result` 时省略 `wait_sec`，运行中或排队中的任务可自动续等一轮。每轮 240 秒时，建议将客户端工具超时设为 540 秒。
- 进度摘要新增下一步建议。活动数据可用时，还会显示最近活动时间、空闲秒数、已完成请求数和输出 token 数。
- 允许编辑的 `backtest` 和 `code_module` 任务默认空闲上限从 240 秒提高到 600 秒。显式设置优先。

### 升级提醒

- 旧调用方取消活动任务时需为 `zcode_cancel` 补传 `category` 和具体的 `reason`。选择 `stalled` 时，服务会检查活动记录与空闲时长。首次取消请求的原因、时间和任务阶段保存在 `cancellation` 中。

## v1.9.0（2026-12-29）

### 新增与改进
- **只读默认降档开关**：新增客户端环境变量 `ZCODE_READONLY_LEVEL`（支持 `low`、`high`、`max`，未设置或设为 `cli` 时保持 CLI 默认行为），可为新建后台只读任务自动降档提速；`paper_audit` 和 `zcode_continue` 续问不受覆盖，单次显式传入 `reasoning_level` 优先。`zcode_status` 新增 `default_readonly_level` 字段。
- **首步启动止损与默认超时收紧**：后台只读默认总超时由 `1800s` 收紧至 `600s`，默认空闲超时由 `600s` 收紧至 `240s`；新增首步启动超时 `min(ZCODE_STARTUP_TIMEOUT_SEC || 120, idle_timeout_sec)`，修复 CLI 0 步卡死时不触发空闲超时的盲区，超时后以 `timeout_reason="startup"` 提前结束。
- **只读无终端约束与错配预警**：只读模式提示词补充静态核查边界；当只读任务的提示词疑似要求运行脚本、命令或内存试算时，提交阶段会在 `warnings` 返回明确提示。
- **离线 ROI 审计脚本**：新增本地命令行工具 `node roi.mjs [days|all] [--json]`，按需交叉统计任务状态分布、GLM 实际步数与用量、以及 Codex 协调与 `wait` 轮询开销；不通过 MCP 暴露会话日志，零模型调用成本。

### 修复
- **原生多步任务用量补全**：修复 app-server 多步任务仅采用 `session/usage` 导致漏计缓存输入的问题；当 SQLite `stepUsage` 统计更完整时优先采用 `completed_steps`，数据库不可用或禁用时回退 `session`。

---

## v1.8.0（2026-12-27，随 v1.9.0 合并发布）

### 新增与改进
- **编辑模式策略**：支持通过客户端环境变量 `ZCODE_EDIT_MODE=yolo` 将已授权编辑任务（`allow_edits=true`）默认设为全权限以便直接运行测试；公开默认仍为 `edit`，单次 `edit_mode=edit|yolo` 优先，只读任务拒绝指定 `edit_mode`。`zcode_status` 新增 `default_edit_mode`。
- **简单编程档位与阶段抽查**：新增 `profile="simple_code"`（新建后台编辑任务默认 `reasoning_level="low"`，优先产出最小可运行版本）；`simple_code` / `code_module` 编辑任务运行到 180 秒时抽查目录文件变化并在 `checkpoint` 提示。
- **用量补计与变更统计**：后台结果及 `zcode_jobs` 新增 `usage_source`（`session` / `completed_steps` / `unavailable`）和 `file_changes` 统计，取消或中断任务也会尽量补计已完成步骤用量。
- **本地接管计量工具**：新增 `handoff.mjs` 本地辅助脚本及 `efficiency.test.mjs` 回归测试。

---

## v1.7.0（2026-12-27）

- **按需原生会话与单次调档**：新任务传入 `model`、`reasoning_level` 或 `native_progress=true` 时经独立 `app-server` 进程执行，不修改全局默认档位；不传高级选项时保持原有 CLI 通道。
- **运行时与套餐探测**：`zcode_status` 新增 `include_runtime=true`（探测当前模型、支持档位及上下文窗口）和 `include_quota=true`（需独立配置 `ZCODE_BIGMODEL_QUOTA_KEY`）。
- **只读保护**：原生只读使用 `guarded` 模式与 `Read`/`Glob`/`Grep` 白名单，遇权限请求直接拒绝且不自动回退 CLI。
- **文档拆分**：公开 `README.md` 聚焦跨客户端接力与快速上手，完整参数与排错迁至 [docs/guide.md](docs/guide.md)（`f026e04`、`3563a0d`）。

---

## 更早版本（v1.6.x 及以前）

- **v1.6.1**：修复自报失败误判、隔离任务写锁、长输出截断与自适应等待策略。
- **v1.6.0**：新增预登记独立验收脚本（`verify_cmd`）、离线 CSV 质检（`quality` / `quality.py`）、批量取回 `job_ids` 与 Git 工作树隔离（`isolate_worktree`）。
- **v1.0 – v1.5**：确立 9 个标准 stdio MCP 工具、独立子进程执行、SQLite 调度队列与目录互斥、会话续问（`zcode_continue`）及分页检索（`zcode_read_output`）。
