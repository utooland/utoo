"""Inspect changing PR targets without a new tag or an updated PR head."""

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from check_pr import inspect_pr
from test_check_candidate import git, record


class OpenPRTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.remote = Path(tmp.name) / "remote"
        self.clone = Path(tmp.name) / "poll"
        self.remote.mkdir()
        git(self.remote, "init", "-q", "-b", "utoo")
        self.base = record(self.remote, "engine", "base")
        git(self.remote, "switch", "-qc", "sync")
        self.head = record(self.remote, "engine", "upstream")
        git(self.remote, "update-ref", "refs/pull/1/head", self.head)
        git(self.remote, "switch", "-q", "utoo")
        git(self.remote, "clone", "-q", "--no-tags", ".", str(self.clone))

    def inspect(self):
        return inspect_pr(self.clone, "utoo", 1, self.head)

    def test_unchanged_pr_conflicts_after_target_moves(self):
        git(self.remote, "update-ref", "refs/pull/1/merge", self.head)
        self.assertEqual(self.inspect()["merge"], "clean")
        tip = record(self.remote, "engine", "local fix")
        result = self.inspect()
        self.assertEqual(result["base"], tip)
        self.assertEqual(result["merge"], "conflicting")
        self.assertEqual(result["conflicts"], ["engine"])
        self.assertEqual(git(self.clone, "rev-parse", "HEAD"), self.base)
        self.assertEqual(git(self.clone, "status", "--porcelain"), "")

    def test_clean_base_advance(self):
        tip = record(self.remote, "unrelated", "docs")
        self.assertEqual(self.inspect(), {"pr": 1, "base": tip, "head": self.head,
                                          "merge": "clean", "conflicts": []})

    def test_changed_head_requires_reconciliation(self):
        self.inspect()
        git(self.remote, "update-ref", "refs/pull/1/head", self.base)
        with self.assertRaisesRegex(ValueError, "head changed"):
            self.inspect()
        self.assertEqual(inspect_pr(self.clone, "utoo", 1, self.base)["head"], self.base)

    def test_missing_head_never_uses_cached_ref(self):
        self.inspect()
        git(self.remote, "update-ref", "-d", "refs/pull/1/head")
        result = subprocess.run(
            [sys.executable, "-B", str(Path(__file__).with_name("check_pr.py")),
             "--repo", str(self.clone), "--base", "utoo", "--pr", "1", "--head", self.head],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("PR check inconclusive", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_main_reports_both_gitlinks_and_content_conflict(self):
        def pin(sha):
            git(self.remote, "update-index", "--add", "--cacheinfo", f"160000,{sha},next.js")
            git(self.remote, "commit", "-qm", "pin")

        git(self.remote, "switch", "-qc", "next")
        pin(self.base)
        git(self.remote, "switch", "-qc", "pack")
        pin(self.head)
        pack = record(self.remote, "loader", "adaptation")
        git(self.remote, "update-ref", "refs/pull/2/head", pack)
        git(self.remote, "switch", "-q", "next")
        fix = record(self.remote, "loader", "other change")
        pin(fix)
        result = inspect_pr(self.clone, "next", 2, pack)
        self.assertEqual(result["base_pin"], fix)
        self.assertEqual(result["head_pin"], self.head)
        self.assertEqual(set(result["conflicts"]), {"next.js", "loader"})


if __name__ == "__main__":
    unittest.main()
