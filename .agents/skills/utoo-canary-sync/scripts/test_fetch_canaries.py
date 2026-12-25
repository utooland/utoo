"""Offline Git integration tests. Run with python3 -B scripts/test_fetch_canaries.py."""

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from fetch_canaries import TRACKING, refresh
from scan_canaries import scan


def git(repo, *args):
    return subprocess.check_output(
        ["git", "-C", str(repo), "-c", "user.name=Test", "-c", "user.email=test@example.org",
         "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false", *args], text=True
    ).strip()


class CanaryFetchTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.source = Path(tmp.name)
        self.repo = self.source / "fork"
        git(self.source, "init", "-q", "-b", "canary")
        git(self.source, "commit", "-qm", "base", "--allow-empty")
        self.base = git(self.source, "rev-parse", "HEAD")
        git(self.source, "clone", "-q", "--no-tags", "-o", "upstream", ".", "fork")
        self.first = self.add("turbopack/sample.rs", "v1.2.3-canary.9", "-a", "-m", "annotated")
        self.tip = self.add("crates/next-core/src/example.rs", "v1.2.3-canary.10")
        git(self.source, "tag", "not-a-canary")

    def add(self, path, tag, *options):
        target = self.source / path
        target.parent.mkdir(exist_ok=True, parents=True)
        target.write_text("fixture\n")
        git(self.source, "add", path)
        git(self.source, "commit", "-qm", path)
        git(self.source, "tag", *options, tag)
        return git(self.source, "rev-parse", "HEAD")

    def test_fresh_cache_replay_and_merged_candidate(self):
        result = scan(self.repo, self.base, refresh(self.repo))
        self.assertEqual([i["signal"] for i in result["intervals"]], ["turbopack", "inspect"])
        self.assertEqual(git(self.repo, "rev-parse", TRACKING), self.tip)
        self.assertEqual(git(self.repo, "tag").splitlines(), ["v1.2.3-canary.10", "v1.2.3-canary.9"])
        self.assertEqual(scan(self.repo, self.base, refresh(self.repo)), result)
        git(self.repo, "merge", "-q", "--no-ff", "-m", "candidate", self.first)
        resumed = scan(self.repo, "HEAD", refresh(self.repo))
        self.assertEqual(resumed["intervals"], result["intervals"][1:])

    def test_catch_up_uses_one_tagged_endpoint_and_keeps_every_interval(self):
        # The last release has no engine changes. A later untagged commit and
        # a numerically higher tag on an earlier commit must not become targets.
        last = self.add("docs/news.md", "v1.2.3-canary.11")
        git(self.source, "tag", "v1.2.4-canary.0")
        git(self.source, "tag", "v9.0.0-canary.99", self.first)
        git(self.source, "commit", "-qm", "unreleased", "--allow-empty")
        tip = refresh(self.repo)
        result = scan(self.repo, self.base, tip)
        self.assertNotEqual(tip, last)
        self.assertEqual([i["signal"] for i in result["intervals"]],
                         ["turbopack", "inspect", "skip"])
        self.assertEqual(result["latest_tagged"],
                         {"tags": ["v1.2.3-canary.11", "v1.2.4-canary.0"], "sha": last})
        git(self.repo, "merge", "-q", "--no-ff", "-m", "catch up", last)
        resumed = scan(self.repo, "HEAD", tip)
        self.assertEqual(resumed["intervals"], [])
        self.assertIsNone(resumed["latest_tagged"])

    def test_new_tag_after_cached_scan(self):
        refresh(self.repo)
        latest = self.add("packages/next/src/build/index.ts", "v1.2.3-canary.11")
        result = scan(self.repo, self.tip, refresh(self.repo))
        self.assertEqual(git(self.repo, "rev-parse", TRACKING), latest)
        self.assertEqual(len(result["intervals"]), 1)
        self.assertEqual(result["intervals"][0]["signal"], "inspect")
        self.assertEqual(result["intervals"][0]["to"], latest)

    def test_cli_refuses_wrong_upstream_before_fetch(self):
        script = Path(__file__).with_name("fetch_canaries.py")
        result = subprocess.run(
            [sys.executable, "-B", str(script), "--repo", str(self.repo), "--head", "HEAD"],
            capture_output=True, text=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Expected upstream", result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertEqual(git(self.repo, "tag"), "")

    def test_deleted_tag_stops_scan(self):
        refresh(self.repo)
        git(self.source, "tag", "-d", "v1.2.3-canary.10")
        with self.assertRaisesRegex(ValueError, "Deleted or changed"):
            refresh(self.repo)

    def test_changed_annotation_with_same_commit_stops_scan(self):
        refresh(self.repo)
        name = "v1.2.3-canary.9"
        old = git(self.repo, "rev-parse", name)
        git(self.source, "tag", "-f", "-a", "-m", "replacement", name, self.first)
        with self.assertRaisesRegex(ValueError, "Deleted or changed"):
            refresh(self.repo)
        self.assertEqual(git(self.repo, "rev-parse", name), old)

    def test_rewind_does_not_advance_tracking_ref(self):
        refresh(self.repo)
        git(self.source, "switch", "-q", "--detach", self.base)
        git(self.source, "branch", "-f", "canary", self.first)
        with self.assertRaises(subprocess.CalledProcessError):
            refresh(self.repo)
        self.assertEqual(git(self.repo, "rev-parse", TRACKING), self.tip)


if __name__ == "__main__":
    unittest.main()
