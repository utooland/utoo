"""Trial-merge an open sync PR against its live target in an isolated clone."""

import argparse
import json
import os
import subprocess

from check_candidate import commit, git, merge_tree


def pin(repo, sha):
    entry = git(repo, "ls-tree", sha, "--", "next.js").decode().strip()
    if not entry.startswith("160000 commit "):
        raise ValueError(f"{sha}: missing next.js submodule")
    return entry.split()[2]


def inspect_pr(repo, base, pr, head):
    if git(repo, "rev-parse", "--is-shallow-repository").strip() != b"false":
        raise ValueError("Use a full isolated clone")

    # GitHub can retain a test merge for an earlier base. Fetch both live refs
    # together. Only the two local scratch refs can rewind after a PR rebuild.
    dest = f"refs/utoo-canary-sync/{pr}"
    git(repo, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--atomic",
        "--no-write-fetch-head", "--refmap=", "origin",
        f"+refs/heads/{base}:{dest}/base", f"+refs/pull/{pr}/head:{dest}/head")
    tip = commit(repo, dest + "/base")
    actual = commit(repo, dest + "/head")
    if actual != head:
        raise ValueError(f"PR #{pr} head changed from {head} to {actual}. Recheck ownership.")
    _, conflicts = merge_tree(repo, tip, actual)
    result = {"pr": pr, "base": tip, "head": actual,
              "merge": "conflicting" if conflicts else "clean",
              "conflicts": [os.fsdecode(path) for path in conflicts]}
    if base == "next":
        result.update(base_pin=pin(repo, tip), head_pin=pin(repo, actual))
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, help="Full clone with a verified origin")
    parser.add_argument("--base", required=True, choices=("utoo", "next"))
    parser.add_argument("--pr", required=True, type=int)
    parser.add_argument("--head", required=True, help="Full PR head SHA verified on GitHub")
    try:
        print(json.dumps(inspect_pr(**vars(parser.parse_args())), indent=2))
    except (ValueError, subprocess.CalledProcessError) as exc:
        parser.exit(2, f"PR check inconclusive: {exc}\n")
