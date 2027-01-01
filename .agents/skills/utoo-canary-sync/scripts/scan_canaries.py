"""Report consecutive canary tag intervals in a local, full Next.js repository."""

import argparse
import json
import re
import subprocess
from collections import defaultdict


CANARY = re.compile(r"v\d+\.\d+\.\d+-canary\.\d+")


def scan(repo, head, canary):
    def git(*args):
        return subprocess.check_output(["git", "-C", repo, *args]).decode("utf-8", "surrogateescape")

    def commit(ref):
        return git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").strip()

    if git("rev-parse", "--is-shallow-repository").strip() != "false":
        raise ValueError("Use a full repository to establish ancestry")
    head, canary = commit(head), commit(canary)
    bases = git("merge-base", "--all", head, canary).splitlines()
    if len(bases) != 1:
        raise ValueError("Expected exactly one common upstream base")
    base = bases[0]
    lineage = git("rev-list", "--first-parent", "--reverse", base + ".." + canary).splitlines()
    if lineage and commit(lineage[0] + "^1") != base:
        raise ValueError("Common base is off the canary first-parent line. Check upstream history")
    tags = defaultdict(list)
    refs = git("for-each-ref", "--merged=" + canary, "--no-merged=" + base,
               "--format=%(refname:strip=2)", "refs/tags")
    for tag in refs.splitlines():
        if CANARY.fullmatch(tag):
            tags[commit("refs/tags/" + tag)].append(tag)

    fork_paths = set(git("diff", "--name-only", "--no-renames", "-z", base, head).split("\0"))
    previous = base
    intervals = []
    for sha in lineage:
        if sha not in tags:
            continue
        names = tags.pop(sha)
        changed = git("log", "--format=", "--name-only", "-z", "--no-renames",
                      "--first-parent", "--diff-merges=first-parent", previous + ".." + sha)
        paths = set(changed.split("\0")) - {""}
        turbo = sorted(p for p in paths if p.startswith("turbopack/"))
        # Next.js may fix a Turbopack interaction entirely in the caller.
        # Keep these paths visible even when the same tag also changes the engine.
        review = sorted(
            p for p in paths
            if not p.startswith("turbopack/") and (
                p in fork_paths or p in {"Cargo.toml", "Cargo.lock", "rust-toolchain.toml"}
                or p.startswith(("crates/", ".cargo/", "packages/next/src/"))
                or p.endswith(".rs") or "turbopack" in p.lower()
            )
        )
        intervals.append({
            "tags": names, "from": previous, "to": sha,
            "turbopack_paths": len(turbo), "review_paths": review,
            "overlap": sorted(fork_paths & paths),
            "signal": "turbopack" if turbo else "inspect" if review else "skip",
        })
        previous = sha
    # The last first-parent tag bounds the whole batch, even if the branch has
    # advanced since then. Caller review still determines whether to sync at all.
    latest = None
    if intervals:
        last = intervals[-1]
        latest = {"tags": last["tags"], "sha": last["to"]}
    return {"head": head, "base": base, "canary": canary, "latest_tagged": latest,
            "intervals": intervals, "off_mainline": dict(tags)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, help="Isolated local clone with upstream tags")
    parser.add_argument("--head", required=True, help="Verified fork candidate or fork tip")
    parser.add_argument("--canary", required=True, help="Frozen vercel/next.js canary commit")
    args = parser.parse_args()
    print(json.dumps(scan(args.repo, args.head, args.canary), indent=2))
