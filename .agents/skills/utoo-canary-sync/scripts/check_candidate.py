"""Check a rolling sync before publishing. Only writes local Git objects for merge-tree."""

import argparse
import json
import subprocess


def git(repo, *args):
    return subprocess.check_output(["git", "--no-replace-objects", "-C", str(repo), *args])


def commit(repo, ref):
    return git(repo, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}").decode().strip()


def series(repo, base, head, upstream=None):
    """Walk only the PR's first-parent chain. The upstream may itself contain merges."""
    rows = git(repo, "rev-list", "--first-parent", "--reverse", "--parents",
               base + ".." + head).decode().splitlines()
    if not rows:
        raise ValueError(f"No candidate commits above {base}")
    result = []
    expected = [base, upstream] if upstream else [base]
    for row in rows:
        sha, *parents = row.split()
        if parents != expected:
            raise ValueError(f"{sha}: expected parents {expected}, found {parents}")
        result.append(sha)
        expected = [sha]
    return result


def merge_tree(repo, base, target):
    """Return the trial tree and raw paths. Only exit 1 means a merge conflict."""
    # Read the commits directly. Shared object stores can give merge-tree
    # invalid commit-graph positions when it descends into next.js.
    proc = subprocess.run(
        ["git", "--no-replace-objects", "-C", str(repo), "-c", "core.commitGraph=false",
         "merge-tree", "--write-tree",
         "--name-only", "--no-messages", "-z", base, target],
        stdout=subprocess.PIPE,
    )
    if proc.returncode not in (0, 1):
        proc.check_returncode()
    tree, *conflicts = proc.stdout.rstrip(b"\0").split(b"\0")
    if not tree or bool(conflicts) != bool(proc.returncode):
        raise ValueError("Unexpected merge-tree output")
    return tree.decode(), conflicts


def check_merge(repo, base, target, merge):
    """Flag edits hidden inside a merge even though the file merged cleanly."""
    tree, conflicts = merge_tree(repo, base, target)
    edited = git(repo, "diff", "--name-only", "--no-renames", "-z", tree, merge)
    extra = set(edited.split(b"\0")) - {b""} - set(conflicts)
    if extra:
        raise ValueError(f"Move edits in cleanly merged files to separate commits: {sorted(extra)}")
    return len(conflicts)


def check(fork, fork_base, target, fork_head, main, main_base, main_head):
    f, u, h = (commit(fork, ref) for ref in (fork_base, target, fork_head))
    p, b = (commit(main, ref) for ref in (main_base, main_head))
    engine = series(fork, f, h, u)
    pack = series(main, p, b)
    if git(fork, "merge-base", f, u).decode().strip() == u:
        raise ValueError("The target is already in the fork base")
    for sha in pack:
        entry = git(main, "ls-tree", sha, "--", "next.js").decode().strip()
        if entry != f"160000 commit {h}\tnext.js":
            raise ValueError(f"{sha}: expected next.js to point to {h}")
    count = check_merge(fork, f, u, engine[0])
    return {"fork": engine, "utoo": pack, "conflict_files": count,
            "review": f"git show --remerge-diff {engine[0]}"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("fork", "fork-base", "target", "fork-head", "main", "main-base", "main-head"):
        parser.add_argument("--" + arg, required=True)
    try:
        print(json.dumps(check(**vars(parser.parse_args())), indent=2))
    except (ValueError, subprocess.CalledProcessError) as exc:
        parser.exit(1, f"Candidate check failed: {exc}\n")
