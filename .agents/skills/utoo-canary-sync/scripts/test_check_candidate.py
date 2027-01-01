"""Offline Git fixtures for a pair of rolling pull requests."""

import subprocess
import tempfile
import unittest
from pathlib import Path

from check_candidate import check


def git(repo, *args):
    return subprocess.check_output(
        ["git", "-C", str(repo), "-c", "user.name=Test", "-c", "user.email=test@example.org",
         "-c", "commit.gpgSign=false", *args], text=True
    ).strip()


def record(repo, path, text):
    (repo / path).write_text(text)
    git(repo, "add", path)
    git(repo, "commit", "-qm", path)
    return git(repo, "rev-parse", "HEAD")


class CandidateTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fork, self.main = Path(tmp.name) / "fork", Path(tmp.name) / "main"
        for repo in (self.fork, self.main):
            repo.mkdir()
            git(repo, "init", "-q", "-b", "base")
        self.base = record(self.fork, "index", "shared")
        self.tip = record(self.fork, "local", "fork")
        git(self.fork, "switch", "-qc", "canary", self.base)
        self.first = record(self.fork, "engine", "first")
        self.target = record(self.fork, "engine", "latest")
        self.parent = record(self.main, "manifest", "main")
        git(self.fork, "switch", "-q", "base")

    def merge(self, target):
        git(self.fork, "merge", "-q", "--no-ff", "-m", "merge", target)

    def pin(self, sha):
        git(self.main, "update-index", "--add", "--cacheinfo", f"160000,{sha},next.js")
        git(self.main, "commit", "-qm", "pin")

    def verify(self):
        return check(self.fork, self.tip, self.target, "HEAD", self.main, self.parent, "HEAD")

    def test_rebuild_instead_of_stacking(self):
        git(self.fork, "switch", "-qc", "old")
        self.merge(self.first)
        self.merge(self.target)
        self.pin(git(self.fork, "rev-parse", "HEAD"))
        with self.assertRaisesRegex(ValueError, "parents"):
            self.verify()
        git(self.fork, "switch", "-q", "base")
        git(self.main, "switch", "-qc", "clean", self.parent)
        self.merge(self.target)
        self.pin(record(self.fork, "local", "adapted"))
        record(self.main, "tests", "coverage")
        result = self.verify()
        self.assertEqual([len(result[k]) for k in ("fork", "utoo")], [2, 2])
        self.assertEqual(result["conflict_files"], 0)

    def test_real_conflict_then_adaptation(self):
        self.tip = record(self.fork, "engine", "fork")
        with self.assertRaises(subprocess.CalledProcessError) as failure:
            self.merge(self.target)
        self.assertEqual(failure.exception.returncode, 1)
        record(self.fork, "engine", "resolved")
        self.pin(record(self.fork, "local", "fix"))
        self.assertEqual(self.verify()["conflict_files"], 1)

    def test_extra_edit_inside_merge(self):
        self.merge(self.target)
        (self.fork / "local").write_text("hidden fix")
        git(self.fork, "commit", "-qam", "mixed", "--amend")
        self.pin(git(self.fork, "rev-parse", "HEAD"))
        with self.assertRaisesRegex(ValueError, "cleanly merged"):
            self.verify()

    def test_stale_gitlink_even_if_later_corrected(self):
        self.merge(self.target)
        self.pin(self.tip)
        self.pin(git(self.fork, "rev-parse", "HEAD"))
        with self.assertRaisesRegex(ValueError, "next.js"):
            self.verify()

    def test_main_must_be_linear(self):
        self.merge(self.target)
        self.pin(git(self.fork, "rev-parse", "HEAD"))
        git(self.main, "switch", "-qc", "side")
        record(self.main, "tests", "coverage")
        git(self.main, "switch", "-q", "base")
        git(self.main, "merge", "-q", "--no-ff", "-m", "merge", "side")
        with self.assertRaisesRegex(ValueError, "parents"):
            self.verify()


if __name__ == "__main__":
    unittest.main()
