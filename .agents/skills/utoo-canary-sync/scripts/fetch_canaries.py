"""Refresh a full, isolated Next.js clone and report verified canary intervals."""

import argparse
import json
import re
import subprocess

from scan_canaries import CANARY, scan


BRANCH = "refs/heads/canary"
TRACKING = "refs/remotes/upstream/canary"


def tags(refs):
    result = {}
    for line in refs.splitlines():
        sha, ref = line.split()
        name = ref.removeprefix("refs/tags/").removesuffix("^{}")
        if ref.startswith("refs/tags/") and CANARY.fullmatch(name):
            result[ref] = sha
    return result


def refresh(repo):
    def git(*args, data=None):
        return subprocess.check_output(
            ["git", "-C", str(repo), *args], input=data, text=True
        ).strip()

    if git("rev-parse", "--is-shallow-repository") != "false":
        raise ValueError("Use a full isolated clone")
    refs = git("ls-remote", "upstream", BRANCH, "refs/tags/v*-canary.*")
    tips = [line.split()[0] for line in refs.splitlines() if line.endswith("\t" + BRANCH)]
    expected = tags(refs)
    if len(tips) != 1 or not expected:
        raise ValueError("Missing canary branch or tags")
    cached = tags(git("show-ref", "-d"))
    for ref, sha in cached.items():
        if expected.get(ref) != sha:
            raise ValueError(f"Deleted or changed upstream tag: {ref}")

    # ls-remote accepts multiple globs, but a fetch refspec allows only one '*'.
    # Do not let the configured refmap advance the tracking ref before verification.
    missing = sorted(ref for ref in expected.keys() - cached.keys() if not ref.endswith("^{}"))
    git(
        "fetch", "--quiet", "--no-tags", "--atomic", "--refmap=", "--stdin", "upstream", BRANCH,
        data="".join(f"{ref}:{ref}\n" for ref in missing),
    )
    tip = git("rev-parse", "--verify", "FETCH_HEAD^{commit}")
    if tip != tips[0] or tags(git("show-ref", "-d")) != expected:
        raise ValueError("Canary changed during fetch or cached tag objects do not match")

    previous = git("for-each-ref", "--format=%(objectname)", TRACKING)
    if previous and previous != tip:
        git("merge-base", "--is-ancestor", previous, tip)
    # Only the local clone tracks this verified tip. No remote refs are written.
    if previous != tip:
        git("fetch", "--quiet", "--no-tags", "--no-write-fetch-head", ".", f"{tip}:{TRACKING}")
    return tip


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--head", required=True)
    args = parser.parse_args()
    try:
        url = subprocess.check_output(
            ["git", "-C", args.repo, "remote", "get-url", "upstream"], text=True
        ).strip()
        if not re.fullmatch(
            r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)vercel/next\.js(?:\.git)?/?", url
        ):
            raise ValueError("Expected upstream to be vercel/next.js on GitHub")
        tip = refresh(args.repo)
        print(json.dumps(scan(args.repo, args.head, tip), indent=2))
    except (ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Canary scan stopped: {error}\n")
