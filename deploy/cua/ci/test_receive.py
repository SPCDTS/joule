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
        with patch.object(receive, "github", side_effect=[self.artifact, self.run, {"object": {"sha": "abc"}}, *[self.unit for _ in receive.SOURCES]]):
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
            path.write_bytes(receive.OFF if path==self.files[receive.ROUTE] else b"old")
        self.new = dict.fromkeys(self.files, b"new")
        self.enterContext(patch.object(receive, "ROOT", self.root))
        self.enterContext(patch.object(receive, "FILES", self.files))
        site = self.root / "site.json"
        site.write_text('{"releaseProfile":"worker-caps-v1"}')
        self.new[receive.ENV] = b"# profile=worker-caps-v1\nnew"
        self.enterContext(patch.object(receive, "SITE", site))
        self.systemctl = self.enterContext(patch.object(receive, "systemctl"))
        self.restart = self.enterContext(patch.object(receive, "restart"))
        self.health = self.enterContext(patch.object(receive, "healthy"))

    def test_new_commit_same_contents_is_idempotent(self):
        receive.install("first", self.new)
        receive.install("next", self.new)
        self.restart.assert_called_once()
        self.assertEqual((self.root / ".ci-release").read_text(), "next\n")
        self.assertTrue(all(p.read_bytes() == self.new[n] for n,p in self.files.items() if n != receive.ENV))
        self.assertIn(receive.site_stamp(), self.files[receive.ENV].read_bytes().splitlines())

    def test_rollback_and_interrupted_recovery(self):
        self.health.side_effect = [RuntimeError("disconnected"), RuntimeError("rollback interrupted")]
        with self.assertRaisesRegex(RuntimeError, "rollback interrupted"):
            receive.install("first", self.new)
        self.assertTrue((self.root / ".ci-rollback/pending").exists())
        self.assertFalse((self.root / ".ci-release").exists())
        self.assertEqual(self.files[receive.ROUTE].read_bytes(), receive.OFF)
        self.assertTrue(all(path.read_bytes() == b"old" for name, path in self.files.items() if name not in receive.OPTIONAL))
        self.health.side_effect = None
        receive.install("retry", self.new)
        self.assertFalse((self.root / ".ci-rollback/pending").exists())
        self.assertEqual((self.root / ".ci-release").read_text(), "retry\n")

    def test_legacy_pending_without_optional_files(self):
        backup = self.root / ".ci-rollback"
        backup.mkdir()
        for name in self.files.keys() - receive.OPTIONAL:
            (backup/name).write_bytes(b"legacy")
        (backup/"pending").write_bytes(b"1")
        (backup/"release").write_bytes(b"previous")
        # Mismatched new profile is rejected, but only after old pending recovery.
        receive.SITE.write_text('{"releaseProfile":"future-authority"}')
        with self.assertRaisesRegex(ValueError, "profile"):
            receive.install("candidate", self.new)
        self.assertFalse((backup/"pending").exists())
        self.assertTrue(all(not self.files[name].exists() for name in receive.OPTIONAL))
        self.assertEqual((self.root/".ci-release").read_bytes(), b"previous")

    def test_switch_needs_explicit_desktop_only_release(self):
        self.files[receive.ENV].write_bytes(b"# profile=native-v1\nCUA_ANDROID_CONFIG=/old\n")
        self.files[receive.ROUTE].write_bytes(b"old active route")
        with self.assertRaisesRegex(ValueError,"disable previous"):
            receive.install("new",self.new)
        self.restart.assert_not_called()

    def test_pending_incompatible_rollback_only_recovers_desktop(self):
        journal=self.root/".ci-rollback";journal.mkdir()
        for n in self.files:(journal/n).write_bytes(self.files[n].read_bytes())
        (journal/receive.ENV).write_bytes(b"# profile=native-v1\n" + receive.site_stamp() + b"\n")
        (journal/"release").write_bytes(b"old");(journal/"pending").write_bytes(b"1")
        with self.assertRaisesRegex(ValueError,"profile"):
            receive.install("unsupported",{**self.new,receive.ENV:b"# profile=native-v1\n"})
        self.assertEqual(self.files[receive.ROUTE].read_bytes(),receive.OFF)
        self.assertEqual(self.files[receive.ENV].read_bytes(),b"CUA_ANDROID_CONFIG=\n")
        self.assertEqual((self.root/".ci-release").read_bytes(),b"old")

    def test_same_code_site_change_restarts_and_never_restores_old_site(self):
        receive.install("first", self.new)
        receive.SITE.write_text('{"releaseProfile":"worker-caps-v1","maxDevices":3}')
        self.health.side_effect = [RuntimeError("bad settings"), None]
        with self.assertRaisesRegex(RuntimeError, "bad settings"):
            receive.install("second", self.new)
        self.assertEqual(self.files[receive.ROUTE].read_bytes(), receive.OFF)
        self.assertEqual(self.files[receive.ENV].read_bytes(), b"CUA_ANDROID_CONFIG=\n")
        self.assertIn('"maxDevices":3', receive.SITE.read_text())

    def test_pending_disable_reloads_even_if_disk_already_off(self):
        receive.install("first", self.new)
        receive.SITE.unlink()
        self.health.side_effect = [RuntimeError("failed"), RuntimeError("interrupted")]
        with self.assertRaisesRegex(RuntimeError, "interrupted"):
            receive.install("off", self.new)
        self.systemctl.reset_mock()
        self.health.side_effect = None
        receive.install("retry-off", self.new)
        self.systemctl.assert_called_with("reload","caddy.service")
