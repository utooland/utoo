# Pack build benchmarks

[pack-codspeed.yml](../../.github/workflows/pack-codspeed.yml) measures real
CLI builds on Linux x64. [pack-perf.yml](../../.github/workflows/pack-perf.yml)
continues to collect a Chrome trace independently. The workflows can reuse the
Cargo dependency cache. Neither waits on the other or downloads its artifacts.

## Start small

In CodSpeed, check that the GitHub App can access `utooland/utoo` and choose
manual setup. Confirm the actual plan, active contributors and remaining
organization credits. Set a monthly Macro Runner budget in Billing before
enabling runs. As a starting point, reserve at least 20% of the remaining
credits for other usage. Check the [current rates and limits](https://codspeed.io/docs/features/plans-and-billing).

Review the [public repository runner group](https://codspeed.io/docs/integrations/ci/github-actions/macro-runners#public-repositories)
with an organization owner. Keep unrelated self-hosted runners isolated.
This workflow excludes forks, uses read-only checkout without persisted
credentials and relies on CodSpeed's public tokenless upload. Workflow
conditions do not restrict someone who can change the workflow itself.

The repository Actions variable `PACK_CODSPEED_MODE` controls both jobs.

| Value | Manual on next | Pack push to next | Non-draft Pack PR targeting next |
| --- | --- | --- | --- |
| Unset, `off` or unknown | Skip | Skip | Skip |
| `manual` | Run | Skip | Skip |
| `pilot` | Run | Run | Same repository with the `codspeed` label |
| `auto` | Run | Run | Same repository |

1. Start with `manual` after the workflow lands on `next`. Dispatch
   `utoopack-codspeed` on `next`. Check all four names, the SHA, actual
   rounds, billed minutes and runner label. A successful upload can report
   four new benchmarks without any comparison. Keep the check informational
   and out of required checks.
2. Use `pilot` for a baseline on the next relevant push and one same-repo
   test PR. Check that the [baseline](https://codspeed.io/docs/features/understanding-the-metrics#baseline-report-selection)
   is available before adding the `codspeed` label to start the comparison. Push a
   temporary slowdown to a single case, then revert it. Confirm that the PR
   report updates in place and compares the merge commit with a measured
   `next` commit. Close the test PR without merging the slowdown.
3. Compare repeated runs of one unchanged SHA before deciding on regression
   thresholds. Check individual results, missing cases and baseline age.
   A skipped case gives no evidence of unchanged performance. The path
   filter can leave the latest measured baseline behind the tip of `next`.
4. Enable `auto` only if measured usage fits the budget. To pause, set
   `off` and cancel any active CodSpeed jobs. Trace collection stays available.

Estimate usage from the entire dedicated job, including setup and extraction.
At $0.064 per minute, 200 jobs billed for two minutes each use $25.60 in
credits. The five-minute job timeout limits individual runs. It does not cap
monthly usage or guarantee a free plan. Check Billing after the first runs.
No paid plan or open-source grant is assumed.

## Cases and measurement

| Benchmark | Input | Persistent cache | Minification |
| --- | --- | --- | --- |
| `build/with-react/no-cache` | with-react | Disabled | Off |
| `build/with-antd/no-cache` | with-antd | Disabled | Off |
| `build/with-antd/minify-no-cache` | with-antd | Disabled | On |
| `build/with-antd/warm-cache` | with-antd | Populated by preflight | Off |

The runner exports `RUST_LOG`. Preflight and timed commands both remove it
from the Pack process. Each sample launches Node, loads the local NAPI
binding, builds the project, writes output and exits. Timings include CLI
startup and disk I/O. No-cache runs disable persistent caching and its
dependency tracking. They do not model a first build with caching enabled.
The warm case keeps its own database across processes in a single job.
No Pack cache crosses revisions.

Each case warms up for one second and runs ten measured builds. The
`measure` job has a five-minute timeout across all four cases. Check the
first ten-round run against other ten-round runs when interpreting Best,
since more samples give the minimum more chances to improve.

Open the GitHub Actions run summary for the median, mean, best time and
relative standard deviation of each case. The summary reads the same
walltime JSON that CodSpeed generates, without rerunning the CLI builds.
It follows the CodSpeed CLI convention of dividing the sample standard
deviation by the best time. A `review` note at 10% or higher flags variation
within a run. It has no effect on the CodSpeed check and triggers no reruns.
If the local report is unavailable, the job warns and preserves the upload.

The hosted build uses the repository's `release-local` profile. Compare
only like profiles and runner labels. Review changes to example sources,
the runtime lock, runner, toolchain or measurement harness as potential
baseline changes. Give materially different workloads new benchmark names.

## Local checks

From the repository root with Node 22.14.0 and the pinned Rust toolchain,
run the fixture tests without a native build.

```sh
node --test bench/pack/*.test.mjs
```

For a full local check, initialize the submodule and install the repository
dependencies as for Pack development. Build the current binding and create
the same isolated runtime used in CI.

```sh
npm run build --workspace @utoo/pack-shared
npm run build:local --workspace @utoo/pack
npm run build --workspace @utoo/pack-cli

runtime=$(mktemp -d)
node bench/pack/bundle.mjs "$runtime/pack.tar.gz"
mkdir "$runtime/work"
tar -xzf "$runtime/pack.tar.gz" -C "$runtime/work"
(
  cd "$runtime/work" || exit 1
  export NODE_ENV=production
  unset TRACING_CHROME TURBOPACK_TRACING ANALYZE XCODE_PROFILE
  unset DISABLE_PERSISTENT_CACHE NAPI_RS_NATIVE_LIBRARY_PATH NAPI_RS_FORCE_WASI
  node bench/pack/prepare.mjs && node bench/pack/verify.mjs
)
```

Preflight runs the real CLI outside the timed region and checks the loaded
binding, HTML, nonempty JS and persistent database. Run `prepare.mjs` before
each new verification. A dirty local binding may discard its temporary
database at startup. Prefer a clean build. For an isolated smoke test only,
set `TURBO_ENGINE_IGNORE_DIRTY=1` for both preflight and subsequent builds.

To repeat a sample, run an `exec` command from [codspeed.yml](codspeed.yml)
inside the extracted workspace using that same environment. The [CodSpeed
CLI](https://codspeed.io/docs/cli) reads the config relative to its location.

## Updating inputs

The bundle uses `npm ci --ignore-scripts` in a fresh five-workspace staging
directory, retaining example loaders and omitting Pack build tools. Its
`runtime-lock.json` is separate from the developer's install. After changing
runtime dependencies, run `node bench/pack/bundle.mjs --refresh-lock`, review
the lock diff, then repeat the isolated check. Update `cases.mjs`,
`codspeed.yml`, the workflow paths and the tests together when adding cases.
