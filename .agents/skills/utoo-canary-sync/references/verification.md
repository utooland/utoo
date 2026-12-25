# 合并、适配和验证

## 抓取与续跑

修改抓取或扫描逻辑后，在 skill 目录运行 `python3 -B scripts/test_fetch_canaries.py`。至少一次用正式入口对真实上游扫描。演练完成后用新的 H 重扫，确认已合入标签不再出现。若上游 SHA 不变，后续区间边界应保持一致。重叠文件和调用方提示可能随本地补丁变化。多标签场景要覆盖中间有引擎变化、末尾只有文档、分支顶端还含未打标签的提交。只合入最后的标签，重扫不得再返回已同步区间。

## 上层调用方

1. 用 `git log --oneline "$from..$to"` 浏览整个标签区间，按提交用 `git show <sha>` 看修复原因、调用点和回归用例。即使没有修改公共 API，也要看任务复用、缓存键、并发、内存释放、错误处理与调用顺序。依赖、工具链和 fork 重叠改动同样核实实际影响。
2. 从 Next.js 的 `next-core`、`next-api`、NAPI 绑定及 `packages/next/src/` 追到 Turbopack，再对照 Utoo 的 `pack-core`、`pack-api`、`pack-napi` 与 `packages/pack`。核实相同的触发条件和生命周期是否存在。记录上游提交、Utoo 对应位置和处理结论。
3. 有相同问题就把修复落实在对应调用方。Bug 用最小复现验证修复前后。性能优化用相同输入、缓存状态和环境对比耗时、峰值内存或 Worker 数量。缺实测就注明，不能用编译成功或上游数字代替本地结果。

例如 [Next.js #103450](https://github.com/vercel/next.js/pull/103450) 在静态页面 Worker 疑似被 OOM 杀死时等待 Turbopack 关闭再重试。检查 Utoo 的 HTML 生成是否与缓存落盘重叠、是否有可安全重试的同类任务，再决定是否移植。

## Fork

- 在合入 U 前，记原候选为 C，计算 `base=$(git merge-base "$C" "$U")`。比较 `git diff --stat "$base" "$C"` 和 `git diff --stat "$base" "$U"`。用路径交集定位热点，核对 Rust 公共接口及主仓调用方，注意无文本冲突的行为变化。审查改名、删除、合并冲突历史和依赖更新。
- 对每个冲突比对旧行为、新语义与主仓调用方。检查暂存差异，保留 fork 的 WASM、lightningcss、loader 隔离、缓存、chunk 顺序、Worker 和 HMR 行为。上游已覆盖的修复须附上游提交与等价回归证据。不能证明时保留为待决，不批量选择 ours/theirs。
- 优先沿用共享 API 的上游语义，在 Utoo 层做最小适配。特别核对 Vc / ResolvedVc / ReadRef、任务执行位置、resolve 返回值、chunk group 参数及可用性、运行时输出。检查浏览器可达路径新增的计时、线程、文件、网络和其他原生依赖。原有可选参考为 [旧 skill 的技术模式](../../utoo-upstream-sync/SKILL.md#common-adaptation-patterns)，只取与当前代码吻合的技术示例。
- 核对 `git show --remerge-diff <实际双亲提交>`，并检查其后追加的修复。比较 base 到 C、U 到 H 的差异，解释丢失或变化的本地行为。报告本次实际变化和证据。没有单独维护的 patch 数据库。
- 对 fork 改动的路径运行对应的上游测试，注明主仓未覆盖的 Next API。提交前检查未合并条目、冲突标记和无关文件。发生行为歧义时记录复现、选项、建议和影响，暂停相应发布。

## 主仓

在隔离主仓中让 `next.js` 检出确切 H，适配 `crates/pack-*`、`crates/utoo-wasm` 与消费方。区分两仓 Cargo.lock，审查 SWC、MDX、lightningcss 和 tokio 来源。工具链变化时核对 rust-toolchain.toml、CI、容器 nightly 和 rust-src。按需分开提交指针、接口、工具链和快照，排除无关生成文件。

1. 全量验证针对本轮最终候选。排查冲突时可对中间版本做定向测试。遵循项目 AGENTS.md 的 Rust 编辑后检查。先 `cargo fmt` 并审查差异，再 `cargo clippy --all-targets -- -D warnings --no-deps`。
2. 跑 `cargo check --locked -p pack-napi --features plugin` 和 `cargo test -p pack-tests`。涉及插件执行 `cargo build --features plugin -p pack-napi --profile release-local`。
3. 首次测试不设 UPDATE。分析 JS、CSS、runtime、哈希、source map 等差异，定位对应上游或适配提交。只对确认预期的失败用例设置 `UPDATE=1` 并用测试过滤器定向重跑。审查实际改动，取消 UPDATE 后跑完整 Pack 测试。禁止通过跳过测试或全量接受未知结果消除失败。
4. 读取候选基线的 `.github/workflows/pack-integration.yml` 执行实际 binding 构建、加载和相关 CLI、Loader、Worker、HMR、示例回归。缓存相关改动需在干净的已提交副本中复测。执行 `npm run build:local --workspace @utoo/web` 并按 `utooweb-ci.yml` 运行 demo 浏览器 E2E。
5. 发布后读取最新 PR 对应的具体运行与 job，核实 head 和本次合并测试 SHA。`pack-ci.yml` 对各平台做带 plugin 的 Rust 检查和快照测试。`pack-integration.yml` 验证当前构建产物。两者依赖 PR 标题含 `(pack)`。检查实际矩阵、Pack Integration Test、Web 构建与 E2E 以及既有必需检查。汇总成功可能包含 skipped。缺失、跳过、失败和执行中分别报告，不声明已通过。用户仅授权演练时明确远端 CI 尚未执行。

## 定位失败

- 同一副本里，先完成会重建 `@utoo/pack-shared` 的 Pack 和 Web 构建，再启动 demo。构建会先清空 `cjs/` 和 `esm/`。等 Webpack 编译成功后再跑 Playwright，HTTP 200 也可能是错误页。入口找不到时先检查服务日志和两个目录的 `index.js`，确认产物完整后重启服务。要并行验证就分开构建目录和依赖。
- 出现大量 `PoisonError` 时，先定位持有快照锁的首个失败，用 `cargo test -p pack-tests --test snapshot -- --exact <用例名>` 单独复现。检查端口权限、loader 编译诊断和 source map，排除环境问题后用原快照复测。其他用例可能仍有独立差异，逐个确认后按上面的规则定向更新，最后关闭 UPDATE 跑全套。
- 涉及 loader 时，用实际 binding 构建样例，覆盖安装目录位于项目根之外的场景。核对缺省值、显式 null、空字符串与输入 source map。Web 还要跑 `npm test --workspace @utoo/web` 和浏览器中的实际构建，查看 Worker 诊断，记录新增依赖的产物体积影响。
- 测试失败时用同一工具链、依赖和环境变量对照未同步基线。区分新增回归、基线已有问题和环境限制，记录仍失败的检查。复用隔离缓存时核对工具链、锁文件、真实依赖路径和本次构建的 binding，勿引用开发工作区的产物。
