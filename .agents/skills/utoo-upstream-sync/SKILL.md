---
name: utoo-upstream-sync
description: Sync upstream vercel/next.js canary into the Utoo fork and adapt Pack and WASM. Use for staged Turbopack rebases, snapshot validation, or requested publication of a squashed fork commit and a Utoopack sync PR.
---

# Utoo Upstream Sync

This skill helps sync upstream `vercel/next.js` changes into this repository's `next.js` submodule. Keep the skill in this repository, not inside the `next.js` submodule, because submodule changes are committed to the `utooland/next.js` fork and should stay as close to upstream as possible.

In this workflow, `next.js` is the submodule directory and may also be used locally as a remote name; `turbopack/` is a subtree inside upstream `vercel/next.js`, not a separate upstream repository.

## Repository Model

- Current repository: the working tree where this skill is installed
- Submodule directory: `next.js`
- Submodule repository: `utooland/next.js`
- Submodule integration branch: `utoo`
- Upstream repository: `vercel/next.js`
- Upstream branch: `canary`
- Open the parent PR against the `next` branch in `utooland/utoo`.
- Preserve the fork changes on the latest upstream `canary` and publish the validated fork tree as one commit directly on that upstream commit.
- Submodule commits must be made inside `next.js`.
- Keep submodule changes minimal and directly related to syncing or adapting upstream `vercel/next.js`.
- Current repository commits should record the submodule pointer separately from local adapter fixes when practical.
- Do not commit local generated files unless explicitly requested, especially:
  - `packages/utoo-web/src/utoo/index.d.ts`
  - `report/`

## Default Workflow

1. Inspect both worktrees before changing anything:

   ```bash
   git status --short --branch
   git -C next.js status --short --branch
   ```

2. Verify the repository identities. Use `git remote -v` in both worktrees and check the push URLs for the remotes you will publish to. Remote names can differ by maintainer. In `next.js`, use the `vercel/next.js` remote for the upstream branch and the `utooland/next.js` remote for the fork branch. In the parent, verify the publishing remote for the Utoopack topic branch.

   Fetch the latest upstream `refs/heads/canary` and the current fork `refs/heads/utoo`. Record their full commit hashes as `upstream_sha` and `fork_sha`, and record their merge base as `merge_base`. Freeze these inputs for the sync. Carry the hash from the observed fork branch through to publication so the eventual push can detect changes made by someone else.

   ```bash
   git -C next.js fetch "$upstream_remote" refs/heads/canary &&
   upstream_sha=$(git -C next.js rev-parse 'FETCH_HEAD^{commit}') &&
   git -C next.js fetch "$fork_remote" refs/heads/utoo &&
   fork_sha=$(git -C next.js rev-parse 'FETCH_HEAD^{commit}') &&
   merge_base=$(git -C next.js merge-base "$fork_sha" "$upstream_sha")
   ```

3. Inventory all fork-only commits and the net fork diff, including changes introduced by merge resolutions. Review upstream commits after the merge base for Turbopack/TurboTasks changes.

   Start with keywords such as `turbo`, `turbopack`, and `task`, but do not rely on keywords alone. Read commit titles and, for suspicious commits, inspect the diff or commit message to decide whether it affects `turbopack/`, `turbo-tasks`, shared Rust APIs, runtime output, wasm, or local utoo patches.

   ```bash
   git -C next.js log --oneline "$merge_base..$fork_sha"
   git -C next.js diff --stat "$merge_base" "$fork_sha"
   git -C next.js log --oneline "$merge_base..$upstream_sha"
   git -C next.js log --oneline "$merge_base..$upstream_sha" | rg -i '(turbo|task)'
   ```

4. Mark risky upstream commits before rebasing. The goal is to choose rebase breakpoints where each stop is likely caused by one upstream commit or one coherent module/API change.

   Risk signals:
   - touches high-risk areas listed below
   - changes public Rust APIs used by local `crates/pack-*`
   - changes generated runtime output or snapshot-sensitive behavior
   - changes Cargo dependencies, toolchains, wasm, or CI assumptions
   - overlaps known utoo patches in `next.js`
   - appears to implement behavior that an existing utoo patch already carries

5. Before rebasing, print the Turbopack-related upstream history and mark the selected breakpoints.

   The user does not need to approve every breakpoint, but they should be able to see the plan. Include enough context to show why each breakpoint was selected.

   Example format:

   ```text
   Turbopack-related upstream commits after <merge-base>:
   [breakpoint] 0070514701 Turbopack: make available_modules an OperationVc ...
                1b77dba691 Turbopack: Fix unsound IntoIterator for ReadRef<T>
   [breakpoint] 5ee7005200 Turbopack: use module graph for NFT
                ...
   ```

6. Replay the fork changes in an isolated worktree. Use the selected breakpoints to validate coherent groups of upstream changes, with the final stage on `upstream_sha`.

   At each breakpoint:
   - Resolve conflicts by checking the upstream change and the old fork behavior. Review the staged resolution before continuing and run the smallest check that exercises the affected code.
   - Preserve every fork-only patch across the replay, including behavior that depended on merge resolutions. If upstream supplies the same behavior, verify the equivalence and record the covering upstream commit.
   - Diagnose compile or snapshot failures against the relevant upstream change and make the smallest compatibility fix. Report any remaining behavior difference that requires a user decision.

7. Keep utoo-specific behavior when it is intentional:
   - wasm guards
   - lightningcss fork usage
   - pack-core / pack-api public API behavior
   - utoo-web wasm build requirements
8. Prefer upstream semantics for shared Turbopack/TurboTasks APIs.
9. Make the smallest compatible local adapter change.
10. Compare the final fork diff against the original patch inventory. Verify the synchronized fork and its parent adapters with the verification matrix, then squash the validated fork tree using the commit policy below.
11. Commit the related parent changes and follow the publication steps when requested.

## Scope and Authorization

Continue with conflict resolutions, compatibility fixes, and explained snapshot updates within the requested sync. If preserving behavior requires a material change outside the requested scope or the intended behavior is ambiguous, explain the upstream change and ask the user to decide. Replacing the remote fork branch requires explicit authorization. Prior authorization for that replacement applies when the verified remote and expected old branch hash still match.

## High-Risk Upstream Areas

Set rebase breakpoints or inspect carefully around commits touching:

- `turbo_tasks::Vc`, `ResolvedVc`, `ReadRef`, `OperationVc`
- resolve APIs: `ResolveResult`, `ModuleResolveResult`, `first_module`, `first_source`, `primary_modules`
- chunking APIs: `make_chunk_group`, `evaluated_chunk_group`, `ChunkGroupResult`, availability info
- `EcmascriptChunkItem`, `ChunkItem`, resolve plugins, `BeforeResolvePlugin`, `AfterResolvePlugin`
- `turbo-rcstr`, `rcstr!`, static atoms, inline atom size
- `turbo-tasks` strongly consistent reads and `#[turbo_tasks::function(root)]`
- file tracing / NFT
- runtime output snapshots
- wasm, worker threads, `wasm-bindgen`, `-Z build-std`
- new `std::*` calls incompatible with `wasm32-unknown-unknown` (see adaptation patterns below)
- newly introduced third-party crates that may not compile or run on `wasm32-unknown-unknown`

## Common Adaptation Patterns

### Vc methods moved to inner values

If an API now exists on `T` instead of `Vc<T>`, await first:

```rust
result.await?.first_module().await?
result.await?.primary_modules().await?
```

Do not keep old direct calls like:

```rust
result.first_module().await?
```

### `first_module()` now returns `Option<ResolvedVc<_>>`

Do not dereference the `Option`.

Use:

```rust
let Some(module) = result.await?.first_module().await? else {
    return Ok(None);
};
```

Avoid:

```rust
let Some(module) = &*result.await?.first_module().await? else { ... };
```

### ReadRef iteration

After upstream fixes to `ReadRef<T>` iteration, avoid direct owned iteration unless the type supports it.

Prefer:

```rust
for item in &read_ref {
    // ...
}
```

or explicitly access/copy owned data if needed.

### ResolvedVc vs Vc

Check function signatures before converting.

- Expected `Vc<T>`, found `ResolvedVc<T>`: often use `*resolved`.
- Expected `ResolvedVc<T>`, found `Vc<T>`: often use `.to_resolved().await?`.
- Do not mechanically add `*`; compare with upstream call sites first.

### Resolve API

Typical new patterns:

```rust
origin
    .resolve_asset(request, origin.resolve_options(), ty)
    .await?
    .await?
    .primary_modules()
    .await?
```

For one module:

```rust
let Some(module) = resolved.await?.first_module().await? else {
    bail!("unable to resolve ...");
};
```

### Chunking API

When `evaluated_chunk_group` / `evaluated_chunk_group_assets` gains extra chunks:

- Update trait impl and all callers together.
- For no extra assets, pass `OutputAssets::empty()` or the current upstream equivalent.
- If `make_chunk_group` now takes entries rather than `ChunkGroup`, pass `chunk_group.entries()`.
- Match `Vc<ModuleGraph>` vs `ResolvedVc<ModuleGraph>` exactly.

### Diagnostics removal

If `turbopack_core::diagnostics` is gone:

- Do not add compatibility APIs unless the JS package consumes them.
- Prefer upstream `issue`/collectibles flow.
- If package consumers do not read diagnostics, remove diagnostics fields from API/test structs.

### RcStr and wasm

Upstream `rcstr!` static atom optimizations can break wasm or const eval.

Rules:

- wasm long strings must not materialize pointer-backed static atoms in const eval.
- native long-string expansion should keep static prehashed storage, but return `RcStr` by runtime wrapping:

  ```rust
  static RCSTR_STORAGE: StaticPrehashedString = make_const_prehashed_string("...");
  from_static(&RCSTR_STORAGE)
  ```

- Avoid:

  ```rust
  const RCSTR: RcStr = from_static(&RCSTR_STORAGE);
  ```

- `utoo-wasm` needs:

  ```toml
  turbo-rcstr = { workspace = true, features = ["atom_size_128"], optional = true }
  ```

- threaded wasm-bindgen builds need:

  ```toml
  "-Clink-arg=--export=__heap_base",
  ```

### wasm32-unknown-unknown std API compatibility

Upstream turbopack code targets native platforms. New `std` calls that work on native may panic or fail to compile on `wasm32-unknown-unknown`. During sync, grep newly added or modified files for the APIs below and gate or replace them.

**Incompatible std APIs — comprehensive list:**

| Category | API | Behavior on `wasm32-unknown-unknown` | Replacement / Workaround |
|----------|-----|--------------------------------------|-------------------------|
| Time | `std::time::Instant::now()` | **panics** at runtime (`unsupported platform`) | Use `tokio::time::Instant` from our forked tokio (which delegates to `performance.now()` in wasm) |
| Time | `std::time::SystemTime::now()` | **panics** at runtime | Use `js_sys::Date::now()` or forked tokio equivalent behind `#[cfg]` |
| Threads | `std::thread::spawn` | **panics** — no native thread support | Gate with `#[cfg(not(all(target_family = "wasm", target_os = "unknown")))]`; use `wasm_bindgen_futures` or single-threaded path |
| Threads | `std::thread::JoinHandle`, `std::thread::Builder` | unavailable at runtime | Same as above |
| Threads | `std::thread::available_parallelism` | returns `Err` or 1 | Provide a wasm-aware fallback |
| Threads | `std::thread::sleep` | **panics** | Use async sleep (`tokio::time::sleep` or `gloo_timers`) |
| Threads | `std::thread::park` / `unpark` | **panics** | Avoid; restructure to async |
| Sync | `std::sync::Condvar` | **panics** (requires thread parking) | Avoid on wasm; use async channels |
| Sync | `std::sync::Barrier` | **panics** (requires threads) | Avoid on wasm |
| Sync | `std::sync::mpsc::channel` | compiles but **deadlocks** in single-threaded context | Use `futures::channel` or `tokio::sync` |
| Sync | `std::sync::OnceLock` (with blocking init) | may deadlock or panic if init blocks | Use `once_cell::sync::Lazy` with wasm-safe init, or `std::sync::LazyLock` with non-blocking init |
| Filesystem | `std::fs::*` (read, write, metadata, etc.) | **compile error** or runtime panic | Gate with `#[cfg(not(all(target_family = "wasm", target_os = "unknown")))]`; provide virtual FS or no-op |
| Filesystem | `std::path::Path::canonicalize` | **panics** | Avoid; use path normalization without syscalls |
| Networking | `std::net::TcpStream`, `UdpSocket`, `TcpListener` | **compile error** / unavailable | Gate or remove; not applicable in browser wasm |
| Process | `std::process::Command`, `exit`, `abort` | **compile error** or panic | Gate with `#[cfg]` |
| Environment | `std::env::var`, `current_dir`, `args` | **panics** or returns error | Gate; provide wasm-specific defaults |
| Environment | `std::env::current_exe` | **panics** | Gate |
| I/O | `std::io::stdin`, `stdout`, `stderr` (direct use) | stubs that return errors | Use `web_sys::console` for logging behind `#[cfg]` |
| Random | `std::collections::HashMap` (random state) | compiles, but `RandomState` needs `getrandom` | Ensure `getrandom` crate has `"js"` feature enabled, or use `FxHashMap` |

**Detection during sync:**

```bash
# After rebasing, scan newly changed turbopack files for risky std calls
git -C next.js diff <merge-base>..HEAD --name-only -- '*.rs' | \
  xargs rg -n '(std::time::Instant|std::time::SystemTime|std::thread::(spawn|sleep|park|Builder|JoinHandle|available_parallelism)|std::sync::(Condvar|Barrier|mpsc)|std::fs::|std::net::|std::process::|std::env::(var|current_dir|current_exe|args))'
```

If any match is found in code reachable from the `utoo-wasm` build:

1. Report the call site, the upstream commit that introduced it, and why it breaks wasm.
2. Propose one of:
   - `#[cfg(not(all(target_family = "wasm", target_os = "unknown")))]` gate with a wasm-compatible alternative
   - Replacement with a forked-tokio or wasm-compatible equivalent
   - Upstream conditional compilation if the code already has platform gates
3. Apply and verify the smallest compatible guard or adaptation that preserves the native and WASM behavior.

### Third-party crate wasm compatibility

Upstream turbopack may introduce new third-party crate dependencies. Not all crates compile or run correctly on `wasm32-unknown-unknown`.

**Detection during sync:**

```bash
# After rebasing, diff Cargo.toml files for new dependencies
git -C next.js diff <merge-base>..HEAD -- '**/Cargo.toml' | rg '^\+.*=.*\{' | rg -v '\[dev-dependencies\]'
```

**Evaluation checklist for each newly introduced crate:**

1. **Check crate metadata**: Does the crate list `wasm32-unknown-unknown` as a supported target? Check `Cargo.toml` for `[target.'cfg(...)'.dependencies]` gates.
2. **Check transitive deps**: Does the crate pull in known wasm-incompatible crates (`ring`, `native-tls`, `openssl-sys`, `mio` with epoll/kqueue, `tokio` with `rt-multi-thread`, `rayon`, etc.)?
3. **Check for C/system deps**: Does the crate use `cc`, `cmake`, `pkg-config`, or `links = "..."` in its build script? These typically fail on wasm.
4. **Check for `std::thread` / `std::net` / `std::fs`**: Does the crate internally use APIs from the incompatible list above?
5. **Quick smoke test**:

   ```bash
   # Try compiling the crate alone for wasm
   cargo check --target wasm32-unknown-unknown -p <crate-name>
   ```

**If a new crate is wasm-incompatible:**

1. Report the crate name, which upstream commit introduced it, and what makes it incompatible.
2. Propose one of:
   - Feature-gate the dependency: `[target.'cfg(not(all(target_family = "wasm", target_os = "unknown")))'.dependencies]`
   - Find a wasm-compatible alternative crate
   - Fork or patch the crate if a small fix is sufficient
   - Gate the consuming code path with `#[cfg(not(all(target_family = "wasm", target_os = "unknown")))]`
3. Flag for user review — do not silently add wasm-incompatible dependencies.

**Known wasm-incompatible crate patterns:**

| Pattern | Examples | Why |
|---------|----------|-----|
| System TLS / crypto | `ring`, `native-tls`, `openssl-sys`, `rustls` (with `ring` backend) | C deps or asm not available on wasm |
| Thread pool | `rayon`, `threadpool` | Requires `std::thread::spawn` |
| Async runtime (full) | `tokio` with `rt-multi-thread` | Requires OS threads |
| OS I/O polling | `mio`, `polling`, `epoll`, `kqueue` | No OS I/O on wasm |
| File system | `notify`, `walkdir`, `glob` (runtime use) | No `std::fs` on wasm |
| Networking | `hyper`, `reqwest` (default features) | Requires `std::net` |
| Process | `duct`, `subprocess` | Requires `std::process` |
| Time (blocking) | `crossbeam-channel` (with timeouts) | Uses `std::time::Instant` internally |

### Rust toolchain sync

Keep these aligned:

- current repository `rust-toolchain.toml`
- submodule `next.js/rust-toolchain.toml`
- workflow Rust `toolchain:` values
- explicit `rustup install/default nightly-...` commands

If CI installs one nightly but `rust-toolchain.toml` selects another, `-Z build-std` may fail because `rust-src` was installed for the wrong toolchain.

## Verification Matrix

Run the smallest command that covers the failure.

### General Rust

```bash
cargo check
cargo clippy -p pack-api -- -D warnings
cargo nextest r -p pack-tests
```

### Pack plugin feature

Required when `packages/pack`, `pack-napi`, SWC plugins, or plugin feature paths are touched:

```bash
cargo build --features plugin -p pack-napi --profile release-local
```

### utoo-web wasm

From `packages/utoo-web`:

```bash
ut build:local
```

This validates:

- wasm target
- `-Z build-std`
- `wasm-bindgen`
- worker bundle build
- generated wasm copy

### Snapshots

When snapshots fail:

1. Inspect the actual diff.
2. Identify the upstream commit/change that caused the output change.
3. Explain why JS/CSS/runtime output changed and whether it follows upstream semantics.
4. Adapt the code if the diff exposes a regression.
5. Update only affected snapshots when the change is expected and supported by the diff.
6. Do not bulk-update snapshots without explaining why the output changed.

## Cargo.lock Conflicts

Do not blindly regenerate `Cargo.lock`.

First identify whether the conflicting side is:

- upstream dependency graph
- utoo fork dependency
- stale stash/local lockfile

If the user does not want the stash `Cargo.lock` during `stash pop`:

```bash
git checkout --ours Cargo.lock
git add Cargo.lock
```

## Commit Policy

### Submodule

After validating the final replay, commit any tested fork changes in the isolated submodule worktree. Capture that exact tree and create a single commit with `upstream_sha` as its only parent. The replay commits can remain available locally for diagnosis. The squashed commit is the one the parent gitlink must reference.

```bash
test -z "$(git -C next.js status --porcelain)" &&
validated_sha=$(git -C next.js rev-parse HEAD) &&
validated_tree=$(git -C next.js rev-parse "$validated_sha^{tree}") &&
squashed_sha=$(git -C next.js commit-tree "$validated_tree" -p "$upstream_sha" \
  -m 'chore(turbopack): sync Utoo patches onto upstream canary') &&
test "$(git -C next.js rev-list --parents -n 1 "$squashed_sha")" = "$squashed_sha $upstream_sha" &&
test "$(git -C next.js rev-parse "$squashed_sha^{tree}")" = "$validated_tree"
```

Every check must pass. If validation used persistent caching or an engine version tied to commit metadata, verify the affected path again on the final squashed commit. Point the isolated submodule checkout at `squashed_sha` before staging the parent gitlink.

### Current repository

Commit separately when possible:

- submodule pointer updates
- local Rust API adaptations
- CI/toolchain updates
- wasm configuration updates
- snapshot updates

Do not include unrelated local files or generated artifacts.

Use a dedicated topic branch based on `utooland/utoo:next`. Include the gitlink, necessary Pack and WASM adapters, and relevant tests or snapshot changes. Include a change to this skill when requested.

Before committing, inspect:

```bash
git status --short
git diff --cached --stat
git diff --submodule=log -- next.js
```

## Publication

1. Before pushing, verify the submodule push URL targets `utooland/next.js` and its `refs/heads/utoo` still points at the recorded `fork_sha`. With explicit authorization to replace that branch, publish the squashed commit using an exact lease for that ref.

   ```bash
   git -C next.js push --force-with-lease="refs/heads/utoo:$fork_sha" \
     "$fork_remote" "$squashed_sha:refs/heads/utoo"
   ```

   If the remote advanced or the lease fails, inspect the new commits and revisit the sync before attempting another replacement. After the push, query the same remote branch and verify it resolves to `squashed_sha`.

2. Verify the parent commit's `next.js` gitlink resolves to the published fork commit. Push the dedicated Utoopack topic branch to its verified remote after the fork commit is available.

3. Open one dedicated pull request against `utooland/utoo:next` from the published topic branch. Verify the PR repository, base branch, head branch, and head commit. Report the upstream SHA, published fork SHA, verification results, and PR link.

## Useful Commands

```bash
# Show submodule pointer change
git diff --submodule=log -- next.js

# Verify plugin feature path
cargo build --features plugin -p pack-napi --profile release-local

# Verify wasm package
cd packages/utoo-web
ut build:local
```
