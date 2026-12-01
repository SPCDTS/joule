import hashlib
import io
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import receive


class ArtifactTest(unittest.TestCase):
    def setUp(self):
        self.files = {name: b"ok" for name in receive.FILES}
        self.run = {"id": 123, "event": "push", "head_branch": "main", "head_sha": "abc",
                    "path": ".github/workflows/ci.yml", "head_repository": {"full_name": receive.REPO}}
        self.unit = {"encoding": "base64", "content": "b2s="}
        self.artifact = {"name": "cua-vps-123-1", "expired": False,
                         "workflow_run": {"id": 123, "head_sha": "abc"}}

    def verify(self, corrupt=False):
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, "w") as archive:
            for name, data in self.files.items():
                archive.writestr(name, data)
        data = stream.getvalue()
        self.artifact["digest"] = "sha256:" + hashlib.sha256(data).hexdigest()
        with patch.object(receive, "github", side_effect=[self.artifact, self.run, {"object": {"sha": "abc"}}, self.unit]):
            return receive.verified_archive("1", data + b"!" if corrupt else data)

    def test_only_trusted_main_archive(self):
        self.assertEqual(self.verify(), ("abc", self.files))
        with self.assertRaises(ValueError):
            self.verify(corrupt=True)
        for field, value in [("event", "pull_request"), ("head_branch", "other"), ("head_sha", "past"),
                             ("path", ".github/workflows/other.yml"), ("head_repository", {"full_name": "fork/cs_agent"})]:
            with self.subTest(field=field), patch.dict(self.run, {field: value}), self.assertRaises(ValueError):
                self.verify()
        with patch.dict(self.unit, {"content": ""}), self.assertRaises(ValueError):
            self.verify()
        self.files["../unexpected"] = b"extra"
        with self.assertRaises(ValueError):
            self.verify()


class InstallTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.files = {name: self.root / name for name in receive.FILES}
        for path in self.files.values():
            path.write_bytes(b"old")
        self.new = dict.fromkeys(self.files, b"new")
        self.enterContext(patch.object(receive, "ROOT", self.root))
        self.enterContext(patch.object(receive, "FILES", self.files))
        self.site = self.root / "cua-android.json"
        self.enterContext(patch.object(receive, "SITE", self.site))
        self.systemctl = self.enterContext(patch.object(receive, "systemctl"))
        self.restart = self.enterContext(patch.object(receive, "restart"))
        self.health = self.enterContext(patch.object(receive, "healthy"))

    def test_new_commit_same_contents_is_idempotent(self):
        receive.install("first", self.new)
        receive.install("next", self.new)
        self.restart.assert_called_once()
        self.assertEqual((self.root / ".ci-release").read_text(), "next\n")
        self.assertTrue(all(p.read_bytes() == self.new[n] for n, p in self.files.items()))

    def test_rollback_and_interrupted_recovery(self):
        self.health.side_effect = [RuntimeError("disconnected"), RuntimeError("rollback interrupted")]
        with self.assertRaisesRegex(RuntimeError, "rollback interrupted"):
            receive.install("first", self.new)
        self.assertTrue((self.root / ".ci-rollback/pending").exists())
        self.assertFalse((self.root / ".ci-release").exists())
        self.assertTrue(all(path.read_bytes() == b"old" for path in self.files.values()))
        self.health.side_effect = None
        receive.install("retry", self.new)
        self.assertFalse((self.root / ".ci-rollback/pending").exists())
        self.assertEqual((self.root / ".ci-release").read_text(), "retry\n")
        self.health.assert_called_with(True)

    def test_first_install_rollback_checks_unit_without_waiting_for_stamp(self):
        self.health.side_effect = [RuntimeError("disconnected"), None]
        with self.assertRaisesRegex(RuntimeError, "disconnected"):
            receive.install("first", self.new)
        self.health.assert_called_with(False)


class HealthTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.sock = self.root / "cua.sock"
        self.sock.touch()
        self.site = self.root / "cua-android.json"
        self.enterContext(patch.object(receive, "SOCKET", self.sock))
        self.enterContext(patch.object(receive, "SITE", self.site))
        self.enterContext(patch.object(receive.Path, "is_socket", return_value=True))
        self.enterContext(patch.object(receive.time, "sleep"))

    def sys_mock(self, *args):
        if args[0] == "is-active":
            return ""
        if args[2] == "InvocationID":
            return "0123456789abcdef0123456789abcdef"
        return "42"

    def test_desktop_only_succeeds_without_android_probe(self):
        with (patch.object(receive, "systemctl", side_effect=self.sys_mock),
              patch.object(receive, "connected", return_value=True),
              patch.object(receive, "android_health") as probe):
            receive.healthy(True)
            probe.assert_not_called()

    def test_android_health_retries_transient_error_and_surfaces_persistent_failure(self):
        self.site.write_text('{"releaseProfile":"worker-caps-v1"}')
        with (patch.object(receive, "systemctl", side_effect=self.sys_mock),
              patch.object(receive, "connected", return_value=True),
              patch.object(receive, "android_health", side_effect=[RuntimeError("warming"), None]) as probe):
            receive.healthy(True)
            self.assertEqual(probe.call_count, 2)

        with (patch.object(receive, "systemctl", side_effect=self.sys_mock),
              patch.object(receive, "connected", return_value=True),
              patch.object(receive, "android_health", side_effect=RuntimeError("listener not owned"))):
            with self.assertRaisesRegex(RuntimeError, "listener not owned"):
                receive.healthy(True)
