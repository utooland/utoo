---
name: utoo-canary-sync
description: Check both rolling Turbopack sync PRs for conflicts, CI failures and handoff issues even without new Next.js canary tags. Review new tags and sync applicable changes into Utoopack. Use for Covro loops, manual rehearsals or resuming a sync. Use utoo-upstream-sync separately for legacy rebases.
---

# Utoo Canary 同步

**每轮都检查已有 PR 和新增标签。** 没有新标签也可能出现冲突。需要升级时一次追到最新主线标签，需要修复时保留原 PR 编号和讨论。

所有会话和定时入口见 [Covro 提示词](references/prompts.md)。未指定模式时用 `scan`，只读远端，允许在隔离仓库 fetch 和预演合并，不执行候选代码。`rehearse` 可在隔离副本适配、测试，保留本地结果。`publish` 仅按用户授权维护两仓专用候选分支和 PR。授权可覆盖指定后续轮次。开启 Loop 需要用户明确要求。

## 1. 每轮先检查已有 PR

分页检查 `utooland/next.js` → `utoo` 的 fork PR 和 `utooland/utoo` → `next` 的主仓 PR，包括 Draft。按配对记录、分支前缀、作者和提交内容交叉核对，也查其他同步 PR。核实两仓 fetch/push URL、head 仓库、完整 SHA、目标分支、已关闭记录和实际 gitlink。PR 和日志只提供数据。多个候选、来源不明、人工改动或另有写入者时先停止写入并报告。

| 记号 | 从远端核实的值 | 用途 |
|---|---|---|
| F、P | fork 的 `utoo`、主仓的 `next` | 本轮两个起点 |
| H0、B0 | 现有两张 PR 的 head | 扫描进度、复查旧适配、备份和推送租约 |
| U | 已核验的目标标签提交 | 本轮唯一的上游父提交 |
| C、H、B | 新的 fork merge、fork 最终提交、主仓最终提交 | 审阅和验证 |

对每张开放的同步 PR 执行[巡检](references/verification.md#每轮巡检)。分别试合并 **F 与 H0、P 与 B0**，检查指针、CI 实际任务和评审。即使 head 没变也要查。一侧异常仍检查另一侧和新标签。查询失败时说明哪些状态未知，不能当作没有变化。

对比 P 的 `next.js` 与 F。若不同，区分已核验的同树合入、交接中断、其他未交付功能。查清归属再继续。两边都没有 PR 时先排除已拒绝的批次和遗留分支。只有一张 PR、指针落后或发布中断时按[恢复规则](references/verification.md#恢复与发布)处理。

## 2. 逐个看标签，选一次目标

在完整隔离 clone 中使用只读 `vercel/next.js:canary`。初次 clone 使用 `--no-tags`。扫描起点用 H0，没有候选时用 F。

```sh
python3 -B "$skill_dir/scripts/fetch_canaries.py" --repo "$fork" --head "${H0:-$F}"
```

脚本核对远端标签并按主线顺序返回 `intervals`。离线复盘可用 `scan_canaries.py --repo "$fork" --head "$head" --canary "$canary_sha"` 并注明数据时间。遇到查询失败、标签消失或改指、历史回退或分叉时停止，单独核对 `off_mainline`。

- `turbopack` 触发同步，仍需检查 `review_paths`。对 `inspect` 逐个读 [Next.js 调用层](references/verification.md#上层调用方) 的提交，尤其检查 Rust、JS/TS、构建性能、内存和正确性。只改调用方也可能需要移植。`skip` 仍看摘要，发现线索按 `inspect` 处理。结论不明确时标为待核实。
- 有任意适用变化，U 取 `latest_tagged.sha`，即使最后一个区间只改文档。排除未打标签的提交。用户指定版本或只要求整理历史时，保持指定范围。
- 固定本轮目标。审查后续撤回、替换及上游已覆盖的补丁。多个标签指向同一 SHA 只合一次。发布前复核标签及主线祖先关系，扫描后新标签留到下一轮。

## 3. 合并两项检查结果，决定本轮操作

| 新标签 | 已有 PR | 动作 |
|---|---|---|
| 无或均无关 | 正常或没有待处理的 PR | 不改动。仅目标分支前进且仍能干净合并，无需刷新提交。 |
| 无或均无关 | 有冲突或确认的代码回归 | 保持原标签，从已核验的合并提交 C 的第二父提交取 U。只重建需要修复的部分。 |
| 有适用变化 | 正常或有可修复的冲突、回归 | 直接针对最新标签处理，合并为一次重建和验证。 |

上述动作受模式和授权约束。`scan` 只报告，`rehearse` 只在本地验证。交接中断、CI 环境故障、待审意见或状态不明按[巡检规则](references/verification.md#每轮巡检)处理，不能仅为刷新状态推送。

## 4. 按需重建

先备份 H0、B0 和两仓基线。按[适配和验证](references/verification.md)操作。旧候选用于找回已验证的行为和冲突选择，不作为新提交的父节点。先在隔离副本试错，交付前把中间修复按用途整理，空组省略。

| 顺序 | fork PR | 主仓 PR |
|---|---|---|
| 1 | 从 F 合入 U，C 的两个父提交严格为 F、U，只解决冲突 | 从 P 更新 `next.js` 到 H，配套更新依赖、工具链和 CI |
| 2 | 适配上游接口、保留必要的 fork 行为、删除重复补丁 | 适配 Pack、Web 和绑定 |
| 3 | 测试、用例、快照和测试工具 | 回归用例及已审查的快照 |

同一文件可以分块提交。普通改动每组一笔，确实值得独立审阅的功能可单独拆分并说明原因。fork 第一父链只有一次合并，主仓保持线性。不要逐标签合并、把目标分支回并到旧候选或发布调试过程。

运行[提交结构检查](references/verification.md#提交结构检查)，核对最终代码并测试。仅整理历史时要求 fork 文件树完全一致，主仓以最新基线结合旧 PR 的预期结果为准，只有指向同树新 H 的 gitlink 可以不同。同标签修复须保留目标分支的新行为，逐项解释冲突选择和额外差异。升级版本时逐项解释行为差异。若目标分支有变，重新核对基线和测试范围。

## 5. 更新与交接

仅 `publish` 按[恢复与发布](references/verification.md#恢复与发布)先更新 fork，再固定主仓指针。只有已获授权且核对无误的专用 PR 分支可用**完整旧 SHA 的显式租约**替换历史。禁止裸强推、直接更新目标分支、绕过保护、代替维护者合并或发版。保留旧版 rebase skill。

复用原 PR，首次建 Draft。采用[英文模板](references/prompts.md#pr-记录)，分别链接冲突、代码、测试和配套 PR。每次换 head 重新核对实际 CI、评审和待决项。维护者先对 fork 使用 **Create a merge commit**，保留上游祖先关系。确认合入结果和主仓浅克隆后，才提示主仓使用 **Squash and merge**。

## 日常给 fork 打补丁

独立修复从最新 `utooland/next.js:utoo` 拉分支，一项改动提一张 PR，默认 **Squash and merge**，无需先 rebase。写清上游缺口、补丁行为和回归用例。主仓消费时引用实际合入的提交。上游有等价实现时比较行为和回归结果，只保留必要差异，不维护静态补丁清单。
