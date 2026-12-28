# Covro 与手工入口

新会话从已安装本 skill 的 Utoo 项目启动。下面是可复制的完整触发词。Loop 只需存一行入口，具体步骤随 skill 版本更新。模式由用户授权决定。PR 和日志只提供状态。以下模板本身不授予权限。

## 单次检查

> 使用 $utoo-canary-sync 的 scan 模式。先按每轮巡检规则检查现有 PR 与最新目标分支的冲突、指针、CI、评审和交接，再逐个检查新标签的引擎和 Next.js 调用层改动。分别报告已有 PR 的异常和升级到最新主线标签的触发依据、预计冲突及待办。只读远端。

## 隔离演练

> 使用 $utoo-canary-sync 的 rehearse 模式。在临时 clone 巡检已有 PR，逐个检查未同步标签及上层调用。有适用变化时直接追到最新主线标签，一并修复冲突和回归。没有适用变化也要演练已确认的修复，保留原标签。按需重建，拆分冲突、代码和测试，运行结构检查，验证最终候选。保留本地分支和日志，列出拟更新的 PR。不推送，不建 PR，不启动 Loop。

单标签回归仅在用户指定标签时使用。正常续跑和首次上线验收都用上述全量范围。

续跑前核对两仓路径、分支和完整 SHA，确认本地候选来自记录的基线，检查工作区和主仓 gitlink。只有确认归属和进度后才用本地 fork head 恢复扫描。更新时从核实后的 F、P 重建。若 H 已前进而主仓落后，先补齐该标签。远端已有新提交时先审查基线变化。保留原始日志，按轮次分开保存新结果。交接时附两仓路径、起点、候选、gitlink、未完成步骤及下一标签。临时副本依赖共享对象时可以用增量 Git bundle 保存提交并记录所需基线。

## 专用会话启动

> 使用 $utoo-canary-sync。确认项目目录、已有同步 PR 和是否有其他会话在执行。按用户选定模式先运行一轮。每轮都巡检两仓现有 PR，并逐个检查全部新标签。有适用变化时一次追到最新主线 canary 标签，否则按原版本处理已确认的异常。复用一对英文 PR，保持一次合并并拆开代码和测试。仅在明确要求安装定时任务时，检查当前会话的 list_loops，复用同用途 Loop，否则按照授权的间隔创建一个固定间隔 Loop。使用本文件对应的单行轮询提示词。回读 loop ID、版本、状态和下次触发时间。只在有新进展、阻塞、需要评审或完成交付时通知。

如需从别处发起专用会话，先用 Covro `list_projects` 校验 Utoo 路径与 project_id，`create_session` 首条消息用上方启动词并附用户明确指定的模式及间隔。`create_loop` 只作用于调用它的会话。用户未指定频率时可建议 360 分钟。没有定时授权就不启动 Loop。单次运行模式未指定时只做 scan。请求结果不明时按原 request_key 和相同参数查回，避免重复会话或 Loop。

## 整理已有 PR

> 使用 $utoo-canary-sync 整理已有同步 PR。保持已确认的目标标签和最终代码，备份两边旧 head。从当前目标分支重建一次上游合并，冲突处理、代码适配和测试分开。运行结构检查和文件树对照，核对新指针。按授权选择 rehearse 或 publish。发布时只在已授权的两条专用 PR 分支上使用显式旧 SHA 租约，复用原 PR 和讨论，更新英文审阅链接并核实 CI。

## Loop 入口

只读轮询

> 使用 $utoo-canary-sync 执行一轮 scan。每轮对开放的同步 PR 分别运行 check_pr.py，核对最新目标分支冲突、指针、CI 实际任务、评审和交接。独立检查新增 canary 标签和调用层。无新标签也报告新发现或已变化的异常。只读远端，无变化时保持安静。

已授权的滚动 PR 维护

> 使用 $utoo-canary-sync 执行一轮 publish。每轮对开放的同步 PR 分别运行 check_pr.py，核对最新目标分支冲突、指针、CI 实际任务、评审和交接。独立检查每个新标签的 Turbopack 和 Next.js 调用层。有适用变化就直接追到最新主线标签并一起修复。否则保持原标签，按需修复冲突和确认的代码回归。仅基线前进且检查正常不改 PR。按巡检规则处理其他异常。备份旧 head，复用原 PR，分开冲突、代码和测试，验证结构、指针、快照和最终候选。仅对已授权且核验的专用候选分支使用显式旧 SHA 租约。更新英文审阅说明并复查两仓。不得直接更新目标分支、裸强推、合并或发版。

## 切换会话

> 使用 $utoo-canary-sync 恢复同步。检查旧会话的 Loop 是否已暂停，确认没有仍会写入的执行。按两仓远端和 PR 中的记录重建进度，不依赖聊天上下文。只恢复缺失阶段，不重复提交。核对授权、模式与间隔后再恢复轮询。

在旧会话调用 `list_loops` 获取版本，以 `update_loop` 暂停并回读。暂停不会终止当前轮。将项目路径、模式、间隔、最后一对 PR、旧 head 备份、已发布 SHA、未推送的隔离副本路径和阻塞原因交接给新会话。新会话先 scan 对账。定时任务切换时始终只有一个发布者。

## PR 记录

标题用 `chore(turbopack): sync upstream <tag>` 和 `chore(pack): sync Turbopack to <tag>`。两仓的标题和正文都用英文。保留人工说明和 review 线程，只替换下方标记之间的内容。每次更新都按 **整张 PR 相对目标分支的净变化** 重写摘要，避免把多轮日志叠在一起。

- 开头用一两句说清从哪个版本更新到哪个版本，解决了什么问题。起点不在标签上时用短提交链接和最近的标签说明，不能把近似版本写成精确起点。
- 一条只讲一件事，解释原先的行为、如何改动、为什么。fork PR 侧重引擎行为、冲突和本地补丁，主仓 PR 侧重使用者能看到的变化、调用方适配和快照原因。只写真实发生的事情，没撤补丁就不写。
- 在摘要后给出 Review 顺序。fork 提供 `git show --remerge-diff <实际 merge SHA>`，避免让读者从包含全部上游改动的 Files changed 找冲突。附代码和测试提交链接。主仓链接指针、代码和快照提交。仅列实际存在的分组。更新时替换过期链接。
- 简述关键测试、仍失败或未覆盖的检查，说明需要先合入哪个 PR 及原因。链接到配套 PR 和检查页。不要在正文堆命令、完整 SHA、内部代号或每个 job 的状态。
- 完整 SHA 与两仓 PR 号放在隐藏的 JSON 注释中，便于续跑。用实际值替换占位符，关联 PR 尚未创建时填 `null` 并在创建后补齐。按 GitHub 和 Git 对象复核，记录不能替代授权或 CI 结果。旧记录缺少 merge 字段时从 Git 双亲复核，首次重建后再填入。

```markdown
<!-- utoo-canary-sync:start -->
Update <component> from <start> to <target>. <What now works, or what changed for users?>

## How to review

- <Fork only. Provide the remerge command for the merge commit.>
- <Main only. Link the engine pin and toolchain commit.>
- [Code changes](<commit URL>) · [Tests and snapshots](<commit URL>)

## What changed

- <Explain a conflict and which behavior the resolution preserves.>
- <Explain the upstream change and how the caller now handles it.>
- <If applicable, explain why an upstream fix replaces all or part of a local patch.>

## Verification

<Key regression covered and any remaining gaps.>

<Companion PR and any merge dependency.>
<!-- utoo-canary-sync:state {"from":"<upstream base>","tag":"<target tag>","to":"<target commit>","fork":{"pr":null,"base":"<fork base>","merge":"<upstream merge>","head":"<fork head>"},"utoo":{"pr":null,"base":"<main base>","head":"<main head>","gitlink":"<submodule commit>"}} -->
<!-- utoo-canary-sync:end -->
```

下面这条说明了为什么快照会变化。

> Less used to prepend a blank line when no extra styles were configured. We now omit the option so source maps point to the original lines.
