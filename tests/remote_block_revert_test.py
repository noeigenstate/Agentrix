"""What else can happen while a server takes a block back in the file's own bytes: another program, a disk without hard links, rights, a filter that changes."""
import errno
import importlib.util
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("remote_worker", Path(__file__).resolve().parents[1] / "integration" / "remote-worker.py")
remote = importlib.util.module_from_spec(spec)
spec.loader.exec_module(remote)
OLD = b"".join(b"line %d\n" % at for at in range(30))
NEW = OLD.replace(b"line 2\n", b"two\r\n")


class BlockRevertTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="block-revert-")
        self.addCleanup(self.temp.cleanup)
        self.worker = remote.Worker(lambda _: None)
        self.worker.root = os.path.realpath(self.temp.name)
        self.file = Path(self.worker.root, "a.txt")
        self.file.write_bytes(OLD)
        for args in (["init", "-q"], ["config", "user.name", "Test"], ["config", "user.email", "test@example.invalid"], ["config", "core.autocrlf", "false"],
                     ["add", "."], ["commit", "-qm", "base"], ["config", "core.autocrlf", "true"]): self.git(*args)
        self.file.write_bytes(NEW)

    def git(self, *args): subprocess.check_call(["git"] + list(args), cwd=self.worker.root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def revert(self):
        patch = self.worker.git("diff", dict(path="a.txt"))["output"]
        return self.worker.git("apply", dict(path="a.txt", patch=patch, reverse=True))

    def names(self): return sorted(name for name in os.listdir(self.worker.root) if name != ".git")

    def beside(self): return [Path(self.worker.root, name).read_bytes() for name in self.names() if name.startswith(".agentrix-revert-")]

    def test_a_file_changed_right_before_its_place_is_taken_stays(self):
        real = remote.set_aside
        def late(target, seen):
            self.file.write_bytes(NEW + b"theirs")
            return real(target, seen)
        with mock.patch.object(remote, "set_aside", late), self.assertRaisesRegex(ValueError, "^无效的补丁。$"): self.revert()
        self.assertEqual((self.file.read_bytes(), self.names()), (NEW + b"theirs", ["a.txt"]))

    def test_a_file_made_at_the_free_name_stays_with_the_earlier_one_beside_it(self):
        real = remote.set_aside
        def busy(target, seen):
            kept = real(target, seen)
            self.file.write_bytes(b"theirs")
            return kept
        with mock.patch.object(remote, "set_aside", busy), self.assertRaisesRegex(ValueError, "两份都保留了"): self.revert()
        self.assertEqual((self.file.read_bytes(), self.beside()), (b"theirs", [NEW]))

    def test_a_new_text_that_cannot_be_put_in_place_leaves_the_file_as_it_was(self):
        real = os.link
        def failing(source, target, **options):
            if Path(source).read_bytes() != NEW: raise OSError(errno.EIO, "no such luck")
            return real(source, target, **options)
        with mock.patch.object(remote.os, "link", failing), self.assertRaises(OSError): self.revert()
        self.assertEqual((self.file.read_bytes(), self.names()), (NEW, ["a.txt"]))

    def test_a_disk_without_hard_links(self):
        with mock.patch.object(remote.os, "link", side_effect=OSError(errno.EPERM, "no hard links here")): self.revert()
        self.assertEqual((self.file.read_bytes(), self.names()), (OLD.replace(b"line 2\n", b"line 2\r\n"), ["a.txt"]))

    def full_disk(self):
        """No hard links, and no room for the copy of a text."""
        def cut(reader, writer, *_):
            writer.write(reader.read(9))
            raise OSError(errno.ENOSPC, "no space")
        for patcher in (mock.patch.object(remote.os, "link", side_effect=OSError(errno.EPERM, "no hard links here")), mock.patch.object(remote, "copy_blocks", cut)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_a_full_disk_without_hard_links_never_leaves_a_part_of_the_file(self):
        self.full_disk()
        self.revert()
        self.assertEqual((self.file.read_bytes(), self.names()), (OLD.replace(b"line 2\n", b"line 2\r\n"), ["a.txt"]))

    def test_a_full_disk_without_hard_links_leaves_the_file_when_its_new_text_cannot_take_the_place(self):
        self.full_disk()
        real = os.replace
        def busy(source, target):
            if Path(source).read_bytes() != NEW: raise OSError(errno.EBUSY, "busy")
            return real(source, target)
        with mock.patch.object(remote.os, "replace", busy), self.assertRaisesRegex(OSError, "busy"): self.revert()
        self.assertEqual((self.file.read_bytes(), self.names()), (NEW, ["a.txt"]))

    def second_of_two(self):
        """A file whose same passage changed twice with ten lines added above, and the patch of the second one. Git changes nothing in the file."""
        passage = b"".join(b"same %d\n" % at for at in range(10))
        self.git("config", "core.autocrlf", "false")
        self.file.write_bytes(OLD + passage * 2)
        self.git("commit", "-qam", "two")
        self.edited = b"above\n" * 10 + OLD + passage.replace(b"4", b"four") * 2
        self.file.write_bytes(self.edited)
        header, *hunks = self.worker.git("diff", dict(path="a.txt"))["output"].split("\n@@ ")
        self.assertEqual(len(hunks), 3)
        return header + "\n@@ " + hunks[2]

    def test_bytes_that_are_no_utf8_are_never_kept_or_unstaged_as_another_sign(self):
        def staged(): return subprocess.check_output(["git", "show", ":a.txt"], cwd=self.worker.root)
        self.git("config", "core.autocrlf", "false")
        odd = OLD.replace(b"line 2\n", b"\xff\xfe\n")
        self.file.write_bytes(odd)
        patch = self.worker.git("diff", dict(path="a.txt"))["output"]
        with self.assertRaisesRegex(ValueError, "^无效的补丁。$"): self.worker.git("apply", dict(path="a.txt", patch=patch, cached=True))
        self.assertEqual(staged(), OLD)
        self.git("commit", "-qam", "odd")
        self.file.write_bytes(OLD)
        self.git("add", ".")
        patch = self.worker.git("diff", dict(path="a.txt", staged=True))["output"]
        with self.assertRaisesRegex(ValueError, "^无效的补丁。$"): self.worker.git("apply", dict(path="a.txt", patch=patch, cached=True, reverse=True))
        self.assertEqual(staged(), OLD)

    def test_a_block_that_is_not_at_its_place_is_refused_before_anything_is_written(self):
        patch = self.second_of_two().replace(" +52,", " +51,")
        self.assertIn(" +51,", patch)
        with mock.patch.object(self.worker, "git_diff", return_value=patch), mock.patch.object(self.worker, "write_step") as write, \
                self.assertRaisesRegex(ValueError, "^无效的补丁。$"):
            self.worker.git("apply", dict(path="a.txt", patch=patch, reverse=True))
        write.assert_not_called()
        self.assertEqual((self.file.read_bytes(), self.names()), (self.edited, ["a.txt"]))

    def test_a_step_that_changed_the_other_passage_is_no_success_and_leaves_both_versions(self):
        patch = self.second_of_two()
        with mock.patch.object(remote, "placed_alone", lambda patch, reverse: patch), self.assertRaisesRegex(ValueError, "两份都保留了"):
            self.worker.git("apply", dict(path="a.txt", patch=patch, reverse=True))
        self.assertEqual(self.beside(), [self.edited])

    def test_a_filter_that_changes_other_lines_only_when_git_writes_leaves_both_versions(self):
        self.git("config", "core.autocrlf", "false")
        self.git("config", "filter.f.clean", "cat")
        self.git("config", "filter.f.smudge", "sed s/9/nine/")
        Path(self.worker.root, ".git", "info", "attributes").write_text("a.txt filter=f\n")
        with mock.patch.object(self.worker, "git_writes", return_value=None), self.assertRaisesRegex(ValueError, "两份都保留了"): self.revert()
        self.assertEqual(self.beside(), [NEW])

    @unittest.skipIf(os.name == "nt", "Windows has no such rights")
    def test_the_file_keeps_its_rights_and_a_change_of_rights_alone_leaves_its_bytes(self):
        self.git("config", "core.filemode", "true")
        os.chmod(str(self.file), 0o600)
        self.revert()
        self.assertEqual(stat.S_IMODE(self.file.stat().st_mode), 0o600)
        self.file.write_bytes(OLD.replace(b"\n", b"\r\n"))
        os.chmod(str(self.file), 0o755)
        self.revert()
        self.assertEqual((stat.S_IMODE(self.file.stat().st_mode), self.file.read_bytes()), (0o644, OLD.replace(b"\n", b"\r\n")))


if __name__ == "__main__": unittest.main()
