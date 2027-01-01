# 合并、适配和验证

## 每轮巡检

在完整隔离 clone 中核实 `origin` 和两张 PR 的目标分支、编号、head 仓库与完整 SHA。每张开放的同步 PR 单独运行对应命令。即使一张失败，也要检查另一张。只有一张时按下方恢复规则确认另一张的去向。

```sh
python3 -B "$skill_dir/scripts/check_pr.py" --repo "$fork" --base utoo --pr "$fork_pr" --head "$H0"
python3 -B "$skill_dir/scripts/check_pr.py" --repo "$main" --base next --pr "$main_pr" --head "$B0"
```

脚本从远端同时取目标分支和 `refs/pull/<编号>/head`，只刷新本地临时引用，输出实际 `base`、`head` 和试合并结果。成功退出只表示检查完成，读取 `merge` 和 `conflicts` 判断冲突。非零退出表示未查清，禁止用上次结果代替。不要用正文里的旧基线或缓存的 `refs/pull/<编号>/merge` 判断当前能否合并。

1. 对照 GitHub 的合并状态。确认 F、P 与脚本读取的目标一致。状态未知、双方结论不符或 SHA 变化时重新取证，仍不确定就报告并暂停写入。Draft、缺审批和分支保护单列，不当作代码冲突。
2. 主仓 `base_pin` 对照 F，`head_pin` 对照已验证的 H0 或已合入的引擎。分别检查目标分支是否已消费 fork 的新补丁，以及主仓 PR 是否仍引用配套提交。若 `next.js` 报冲突，先在完整 fork 中检查两指针对象及双向祖先关系。缺对象或未初始化子模块时补齐后复核，不能直接选一侧指针。
3. 按[主仓验证](#主仓)核实当前 head 的各工作流最新运行和具体 job，核对试合并的双亲。旧基线的成功不能证明新组合已测。区分代码失败、基础设施故障、等待、取消、跳过、缺失和 Actions 停用。代码回归先复现。环境故障仅在有重试授权且确认没有在跑的替代任务时重试，记录已处理的运行，避免每轮重试或推空提交。
4. 检查人工提交、变更请求、未解决讨论和交接状态。保留人工修改和评审，涉及归属或行为取舍时先报告。按 PR 号、目标和 head、冲突路径及检查结果记录本轮变化。只通知新增、变化或已解除的问题。持续异常保持待处理。

**修复范围。** 同时有适用标签时把修复带到最新目标，只发布一次。否则核对原标签仍指向原合并的第二父提交，禁止顺带升级。fork 有冲突或需改代码时，从 F 重建单次合并，再从 P 适配新的 H。仅主仓需要修复时保留 H0，从 P 重建主仓并复查 gitlink，避免重写健康的 fork。若 F 新增的行为也必须带入，先处理 fork。发布后重查两边实际 head、冲突、指针和 CI。

## 抓取与续跑

修改抓取或扫描逻辑后，在 skill 目录运行 `python3 -B scripts/test_fetch_canaries.py`。至少一次用正式入口对真实上游扫描。演练完成后用新的 H 重扫，确认已合入标签不再出现。若上游 SHA 不变，后续区间边界应保持一致。重叠文件和调用方提示可能随本地补丁变化。多标签场景要覆盖中间有引擎变化、末尾只有文档、分支顶端还含未打标签的提交。只合入最后的标签，重扫不得再返回已同步区间。

## 上层调用方

1. 用 `git log --oneline "$from..$to"` 浏览整个标签区间，按提交用 `git show <sha>` 看修复原因、调用点和回归用例。即使没有修改公共 API，也要看任务复用、缓存键、并发、内存释放、错误处理与调用顺序。依赖、工具链和 fork 重叠改动同样核实实际影响。
2. 从 Next.js 的 `next-core`、`next-api`、NAPI 绑定及 `packages/next/src/` 追到 Turbopack，再对照 Utoo 的 `pack-core`、`pack-api`、`pack-napi` 与 `packages/pack`。核实相同的触发条件和生命周期是否存在。记录上游提交、Utoo 对应位置和处理结论。
3. 有相同问题就把修复落实在对应调用方。Bug 用最小复现验证修复前后。性能优化用相同输入、缓存状态和环境对比耗时、峰值内存或 Worker 数量。缺实测就注明，不能用编译成功或上游数字代替本地结果。

例如 [Next.js #103450](https://github.com/vercel/next.js/pull/103450) 在静态页面 Worker 疑似被 OOM 杀死时等待 Turbopack 关闭再重试。检查 Utoo 的 HTML 生成是否与缓存落盘重叠、是否有可安全重试的同类任务，再决定是否移植。

## Fork

- 在独立工作区从 F 开始，计算 `base=$(git merge-base "$F" "$U")`。比较 `git diff --stat "$base" "$F"` 和 `git diff --stat "$base" "$U"`。用路径交集定位热点，核对 Rust 公共接口及主仓调用方，注意无文本冲突的行为变化。审查改名、删除、合并冲突历史和依赖更新。
- 用 `git merge-tree --write-tree --name-only "$F" "$U"` 预演。返回 1 代表有冲突，其他非零值先排查命令错误。保留冲突路径。检出 F 建立新的本地候选，执行 `git merge --no-ff --no-commit "$U"`。若 U 已在 F 的历史中，先核对是否只需交接主仓。若已有旧候选，检查旧合并的 `git show --remerge-diff` 和后续提交，复用仍然适用的选择。不要直接以旧候选的文件覆盖新版。
- 对每个冲突比对旧行为、新语义与主仓调用方。检查暂存差异，保留 fork 的 WASM、lightningcss、loader 隔离、缓存、chunk 顺序、Worker 和 HMR 行为。上游已覆盖的修复须附上游提交与等价回归证据。不能证明时保留为待决，不批量选择 ours/theirs。
- 优先沿用共享 API 的上游语义，在 Utoo 层做最小适配。特别核对 Vc / ResolvedVc / ReadRef、任务执行位置、resolve 返回值、chunk group 参数及可用性、运行时输出。检查浏览器可达路径新增的计时、线程、文件、网络和其他原生依赖。原有可选参考为 [旧 skill 的技术模式](../../utoo-upstream-sync/SKILL.md#common-adaptation-patterns)，只取与当前代码吻合的技术示例。
- 完成冲突处理后先提交双亲合并 C。示例为 `chore(turbopack): merge upstream <tag> and resolve conflicts`。单独提交 `fix(turbopack): ...` 和 `test(turbopack): ...`。先本地试错再整理也可以，保留原始候选并核对整理前后文件树。
- 对 fork 改动的路径运行对应的上游测试，注明主仓未覆盖的 Next API。提交前检查未合并条目、冲突标记和无关文件。发生行为歧义时记录复现、选项、建议和影响，暂停相应发布。

## 主仓

在隔离主仓从 P 建立新分支，让 `next.js` 检出确切 H，适配 `crates/pack-*`、`crates/utoo-wasm` 与消费方。区分两仓 Cargo.lock，审查 SWC、MDX、lightningcss 和 tokio 来源。工具链变化时核对 rust-toolchain.toml、CI、容器 nightly 和 rust-src。使用 `chore(pack): ...` 更新指针、依赖和配套工具链，`fix(pack): ...` 适配接口及运行时，`test(pack): ...` 放测试和快照，排除无关生成文件。

1. 全量验证针对本轮最终候选。排查冲突时可对中间版本做定向测试。遵循项目 AGENTS.md 的 Rust 编辑后检查。先 `cargo fmt` 并审查差异，再 `cargo clippy --all-targets -- -D warnings --no-deps`。
2. 跑 `cargo check --locked -p pack-napi --features plugin` 和 `cargo test -p pack-tests`。涉及插件执行 `cargo build --features plugin -p pack-napi --profile release-local`。
3. 首次测试不设 UPDATE。分析 JS、CSS、runtime、哈希、source map 等差异，定位对应上游或适配提交。只对确认预期的失败用例设置 `UPDATE=1` 并用测试过滤器定向重跑。审查实际改动，取消 UPDATE 后跑完整 Pack 测试。禁止通过跳过测试或全量接受未知结果消除失败。
4. 读取候选基线的 `.github/workflows/pack-integration.yml` 执行实际 binding 构建、加载和相关 CLI、Loader、Worker、HMR、示例回归。缓存相关改动需在干净的已提交副本中复测。执行 `npm run build:local --workspace @utoo/web` 并按 `utooweb-ci.yml` 运行 demo 浏览器 E2E。
5. 发布后读取最新 PR 对应的具体运行与 job，核实 head 和本次合并测试 SHA。`pack-ci.yml` 对各平台做带 plugin 的 Rust 检查和快照测试。`pack-integration.yml` 验证当前构建产物。两者依赖 PR 标题含 `(pack)`。检查实际矩阵、Pack Integration Test、Web 构建与 E2E 以及既有必需检查。核实生态回归和每个目标平台是否真的执行。编辑 PR 可能重启部分工作流，按同一 head、工作流和最新运行逐项核实。汇总成功可能包含 skipped 或没有拿到 runner 的取消项。缺失、跳过、失败和执行中分别报告，不声明已通过。用户仅授权演练时明确远端 CI 尚未执行。

## 提交结构检查

在隔离副本运行。F、P、U 和新提交 H、B 用完整 SHA。脚本用 Git 的真实双亲校验两条历史，输出提交顺序和审阅命令。它只在本地写入预演合并所需的 Git 对象。新建合并时 `fork_parent` 取 F。仅修主仓时，H 取 H0，`fork_parent` 取核实过的原合并第一父提交，另按巡检流程对最新 F 试合并。结构通过不能替代巡检。

```sh
python3 -B "$skill_dir/scripts/check_candidate.py" \
  --fork "$fork" --fork-base "$fork_parent" --target "$U" --fork-head "$H" \
  --main "$main" --main-base "$P" --main-head "$B"
git -C "$fork" show --remerge-diff "$C"
git -C "$fork" diff --stat "$C" "$H"
git -C "$main" log --reverse --oneline "$P..$B"
```

- C 的第一父提交是构建时的 fork 基线，第二父提交是 U。其后每笔只有一个父提交。只看第一父链计数，上游自身的历史应完整保留。P 到 B 必须线性，第一笔就把 `next.js` 固定到 H。H0 无需是 H 的祖先。
- 脚本拒绝合并提交里改动自动合并成功的文件。同一文件内的区外改动仍要人工核对。检查 `--remerge-diff`，把独立的兼容性改动、测试和快照分开。它可能包含冲突标记和重命名信息，不能从增删行数判断业务改动量。
- 核对 `git diff "$U" "$H"` 中剩余的 fork 差异。把上次的目标到 H0、上次的主仓基线到 B0 的差异放在一旁对照。对已经移植、上游替代、保留或删除的行为逐项给出原因。已有主仓 PR 时用 `git merge-tree --write-tree "$P" "$B0"` 复核原始冲突和预期差异。仅重排历史时用 `git diff --exit-code "$H0" "$H"`，主仓除了同树 gitlink 外不得出现额外差异。
- 变更检查器或扫描器时，在 skill 目录执行 `python3 -B -m unittest discover -s scripts`。发布前先检查实际候选。修复 CI 后重新整理相应组，重新生成 SHA、审阅链接和测试结论。

## 恢复与发布

**恢复。** 以远端 Git 对象、两张 PR 的实际状态、上次验证的完整 SHA、隔离副本和发布记录交叉确认。优先完成已开始的交接。

| 状态 | 动作 |
|---|---|
| 两张 PR 均开放，配对正确 | 扫描用 H0。根据巡检与标签结果按需重建，沿用已有 PR 号及其 head 分支。 |
| fork 已推送，主仓尚未更新或不存在 | 核对备份、候选父提交、验证结果和分支归属。固定已发布的 H，先恢复配套主仓和说明。避免再生成一个 fork SHA。 |
| 两边已推送但说明未更新 | 核对两边和 gitlink，补写说明并回读。没有新增变化时不得制造空提交。 |
| 仅主仓开放，旧 fork 已合入 | 先核实合入结果，按下方规则继续主仓。有新目标时才从新的 F 发起下一张 fork PR。 |
| PR 关闭未合并、来源不明、发现人工改动、锁被占用 | 保留现场并报告。不要盲目重开、重复建单、绕过保护或覆盖开发者。 |

**单写入者。** 核实当前用户的授权和两边仓库、保护规则、Actions 策略、workflow 写权限及凭据隔离。审查工作流差异。编译环境不带发布凭据。不要在未确认安全的 runner 上执行候选。确认同项目没有活跃发布者，在所有会话共享的项目状态目录原子创建 `publish.lock` 目录并写入会话与轮次。只释放自己的锁。先为 H0、B0 创建本地备份引用，保留旧基线、目标标签、可恢复的 bundle 和验证记录，交接时传递其位置。

**发布顺序。** 首次使用 `sync/turbopack-<初始F短SHA>`，已有分支即使基线改变也沿用原名。每次写入前重新读取两边实际 refs、PR 状态、作者、锁和正文。更新记录只接受本轮已核验的推进。若基线变化、PR 提前合入、未知提交或租约不符，停止写入并重新检查来源，不能直接把新值填进租约重试。

1. 先在 fork 发布 H，回读 head。复用已有 H 时只核实，不推送 fork。再发布引用 H 的主仓 B。各自核实远端分支和 PR 后再更新两边有变化的英文说明。缺失的 PR 先查孤立分支和关闭记录，确认后才补建 Draft。不要向目标分支推送。
2. 只允许替换归属明确且在授权内的专用同步 PR 分支。取**构建开始前**核验的 H0 或 B0 作为 expected。首次创建须确认远端不存在，显式把 expected 设为空字符串，要求推送时仍不存在。执行前检查完整目标 ref、已测试的完整候选 SHA 及实际 remote URL。示例在对应隔离仓库执行。

```sh
# expected 必须显式赋值。已存在的分支必须是已核验的完整旧 SHA。
(
  set -eu
  printf '%s\n' "$branch" | grep -Eq '^sync/turbopack-[0-9a-f]{7,40}$'
  dst="refs/heads/$branch"
  git check-ref-format "$dst"
  [ -z "$expected" ] || [ "$(git rev-parse --verify --end-of-options "$expected^{commit}")" = "$expected" ]
  [ "$(git rev-parse --verify --end-of-options "$candidate^{commit}")" = "$candidate" ]
  git push --force-with-lease="$dst:$expected" origin "$candidate:$dst"
)
```

3. 禁用裸 `--force`、隐式租约、批量覆盖和更新引用 API。租约防止并发写入，无法识别开始前已有的人工提交。若远端结果不明，先读回 head、正文与指针，再决定缺失步骤。跨仓推送并不原子，部分成功时记录已发布 SHA，保留双方 Draft 和备份，不自动回滚或强推另一边。
4. 每次替换都会使旧审查和 CI 结论过期。提醒维护者，保留人工说明和讨论。仅首轮创建 Draft，不擅自转为正式 PR 或修改他人评审状态。

**合入。** 仅由维护者在 GitHub 先将 fork PR 以 Create a merge commit 合入。实际合入提交 M 不计入候选的第一父链。核对最终 head 是 H、M 的父提交依次为已核验的 F 和 H、M 位于远端 `utoo`、U 是 H 的祖先。M 与 H 同树可保留已测试指针 H。否则先核对差异，重新适配和验证。用干净主仓副本运行 `git submodule update --init --recursive --depth 1`，核对检出的 H 和 B 的 gitlink。检查 B 最新 head 的实际 CI 且无待同步变化后，提示维护者审查并 Squash and merge 到 `next`。回读最终指针和合入状态。

## 定位失败

- 同一副本里，先完成会重建 `@utoo/pack-shared` 的 Pack 和 Web 构建，再启动 demo。构建会先清空 `cjs/` 和 `esm/`。等 Webpack 编译成功后再跑 Playwright，HTTP 200 也可能是错误页。入口找不到时先检查服务日志和两个目录的 `index.js`，确认产物完整后重启服务。要并行验证就分开构建目录和依赖。
- 出现大量 `PoisonError` 时，先定位持有快照锁的首个失败，用 `cargo test -p pack-tests --test snapshot -- --exact <用例名>` 单独复现。检查端口权限、loader 编译诊断和 source map，排除环境问题后用原快照复测。其他用例可能仍有独立差异，逐个确认后按上面的规则定向更新，最后关闭 UPDATE 跑全套。
- 涉及 loader 时，用实际 binding 构建样例，覆盖安装目录位于项目根之外的场景。核对缺省值、显式 null、空字符串与输入 source map。Web 还要跑 `npm test --workspace @utoo/web` 和浏览器中的实际构建，查看 Worker 诊断，记录新增依赖的产物体积影响。
- 测试失败时用同一工具链、依赖和环境变量对照未同步基线。区分新增回归、基线已有问题和环境限制，记录仍失败的检查。复用隔离缓存时核对工具链、锁文件、真实依赖路径和本次构建的 binding，勿引用开发工作区的产物。
