import datetime as dt
import json
import os
import stat
import tempfile
import unittest

import deploy_inspect


class ExtractImageShaTest(unittest.TestCase):
    SHA = "0123456789abcdef0123456789abcdef01234567"

    def test_extracts_sha_tag_from_ecr_reference(self):
        ref = f"911291529944.dkr.ecr.ap-northeast-1.amazonaws.com/ivrm/api:{self.SHA}"
        self.assertEqual(deploy_inspect.extract_image_sha(ref), self.SHA)

    def test_extracts_sha_tag_with_registry_port(self):
        self.assertEqual(
            deploy_inspect.extract_image_sha(f"localhost:5000/ivrm/api:{self.SHA}"),
            self.SHA,
        )

    def test_non_sha_forms_are_unknown(self):
        for ref in (
            "ivrm/api:latest",
            "ivrm/api",
            f"ivrm/api@sha256:{self.SHA}",
            f"ivrm/api:sha256:{self.SHA}",
            "ivrm/api:0123456789ABCDEF0123456789ABCDEF01234567",
            "",
            None,
        ):
            self.assertIsNone(deploy_inspect.extract_image_sha(ref), ref)


class ContainerResolutionTest(unittest.TestCase):
    def test_defaults_match_measured_host_names(self):
        environ = {}
        resolved = {
            key: deploy_inspect.resolve_container(environ, key, default)
            for key, default in deploy_inspect.DEPLOY_SERVICES
        }
        self.assertEqual(resolved["api"], "ivrm-api")
        self.assertEqual(resolved["mail-web"], "ivrm-mail-web")
        self.assertEqual(resolved["release"], "release-web-1")
        self.assertEqual(resolved["auth"], "ivrm-auth-bff-prod")

    def test_env_override_wins(self):
        environ = {"IVRM_CI_DEPLOY_CONTAINER_MAIL_WEB": "custom-mail"}
        self.assertEqual(
            deploy_inspect.resolve_container(environ, "mail-web", "ivrm-mail-web"),
            "custom-mail",
        )


class CollectServiceShasTest(unittest.TestCase):
    SHA = "a" * 40

    def test_collects_sha_and_nulls(self):
        images = {
            "ivrm-api": f"registry.example/ivrm/api:{self.SHA}",
            # digest 参照は SHA が取れないので null。
            "release-web-1": f"registry.example/ivrm/release@sha256:{'b' * 64}",
            # コンテナ不在 (inspect が None) も null。
        }

        def fake_inspect(container):
            return images.get(container)

        shas = deploy_inspect.collect_service_shas({}, fake_inspect)
        self.assertEqual(shas["api"], self.SHA)
        self.assertIsNone(shas["release"])
        self.assertIsNone(shas["auth"])
        self.assertEqual(len(shas), 8)


class SnapshotWriteTest(unittest.TestCase):
    def test_build_snapshot_shape(self):
        now = dt.datetime(2026, 12, 15, 0, 30, 0, tzinfo=dt.timezone.utc)
        snapshot = deploy_inspect.build_snapshot({"api": "a" * 40}, now)
        self.assertEqual(snapshot["generatedAt"], "2026-12-15T00:30:00Z")
        self.assertEqual(
            list(snapshot["services"].keys()),
            ["api", "admin", "member", "home", "mail-web", "contact", "release", "auth"],
        )
        self.assertEqual(snapshot["services"]["api"], "a" * 40)
        self.assertIsNone(snapshot["services"]["auth"])

    def test_write_snapshot_is_atomic_and_readable(self):
        now = dt.datetime(2026, 12, 15, 0, 30, 0, tzinfo=dt.timezone.utc)
        snapshot = deploy_inspect.build_snapshot({"api": "a" * 40}, now)
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "run", "images.json")
            deploy_inspect.write_snapshot(path, snapshot)
            with open(path, "r", encoding="utf-8") as handle:
                self.assertEqual(json.load(handle), snapshot)
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o644)
            # 一時ファイルが残っていないこと。
            self.assertEqual(os.listdir(os.path.dirname(path)), ["images.json"])


if __name__ == "__main__":
    unittest.main()
