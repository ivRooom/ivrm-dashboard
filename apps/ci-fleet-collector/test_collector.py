import datetime as dt
import hashlib
import hmac
import json
import os
import tempfile
import unittest

import collector


class QueueTotalTest(unittest.TestCase):
    def test_sums_visible_and_in_flight(self):
        attributes = {
            "ApproximateNumberOfMessages": "3",
            "ApproximateNumberOfMessagesNotVisible": "2",
        }
        self.assertEqual(collector.queue_message_total(attributes), 5)

    def test_rejects_missing_or_broken_attributes(self):
        for attributes in (
            {},
            {"ApproximateNumberOfMessages": "1"},
            {"ApproximateNumberOfMessages": "x", "ApproximateNumberOfMessagesNotVisible": "0"},
            {"ApproximateNumberOfMessages": "-1", "ApproximateNumberOfMessagesNotVisible": "0"},
        ):
            with self.assertRaises(collector.CollectionError):
                collector.queue_message_total(attributes)


class OldestAgeTest(unittest.TestCase):
    def test_picks_latest_datapoint(self):
        datapoints = [
            {"Timestamp": "2026-12-14T00:01:00+00:00", "Maximum": 90.0},
            {"Timestamp": "2026-12-14T00:03:00+00:00", "Maximum": 210.0},
            {"Timestamp": "2026-12-14T00:02:00+00:00", "Maximum": 150.0},
        ]
        self.assertEqual(collector.oldest_age_seconds(datapoints), 210)

    def test_no_datapoint_is_unknown(self):
        self.assertIsNone(collector.oldest_age_seconds([]))
        self.assertIsNone(collector.oldest_age_seconds(None))


class InstanceCountTest(unittest.TestCase):
    def test_counts_only_running_and_pending(self):
        payload = {
            "Reservations": [
                {
                    "Instances": [
                        {"State": {"Name": "running"}},
                        {"State": {"Name": "pending"}},
                        {"State": {"Name": "terminated"}},
                    ]
                },
                {"Instances": [{"State": {"Name": "running"}}]},
            ]
        }
        self.assertEqual(collector.count_fleet_instances(payload), 3)


class PayloadTest(unittest.TestCase):
    def test_payload_shape_and_empty_queue_age(self):
        now = dt.datetime(2026, 12, 14, 0, 0, 0, tzinfo=dt.timezone.utc)
        payload = collector.build_payload(0, 999, 4, 1, now)
        self.assertEqual(payload["kind"], "ci-fleet-v1")
        self.assertEqual(payload["serverId"], "aws-app-01-ci-fleet")
        self.assertEqual(payload["sentAt"], "2026-12-14T00:00:00Z")
        # An empty queue must not carry an oldest age even if a metric existed.
        self.assertIsNone(payload["buildQueue"]["oldestAgeSeconds"])
        self.assertEqual(payload["dlq"]["messages"], 4)
        self.assertEqual(payload["runningInstances"], 1)

    def test_signature_matches_the_ingest_format(self):
        body = b'{"kind":"ci-fleet-v1"}'
        expected = hmac.new(
            b"s" * 32, b"1760000000." + b"a" * 32 + b"." + body, hashlib.sha256
        ).hexdigest()
        self.assertEqual(collector.sign("s" * 32, "1760000000", "a" * 32, body), expected)
        self.assertEqual(len(hashlib.sha256(body).hexdigest()), 64)


class DeploySnapshotTest(unittest.TestCase):
    SHA = "0123456789abcdef0123456789abcdef01234567"
    NOW = dt.datetime(2026, 12, 15, 0, 30, 0, tzinfo=dt.timezone.utc)

    def write_snapshot(self, directory, generated_at, services):
        path = os.path.join(directory, "images.json")
        with open(path, "w", encoding="utf-8") as handle:
            json.dump({"generatedAt": generated_at, "services": services}, handle)
        return path

    def iso(self, moment):
        return moment.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")

    def test_fresh_snapshot_builds_deploy_payload(self):
        with tempfile.TemporaryDirectory() as directory:
            path = self.write_snapshot(
                directory,
                self.iso(self.NOW - dt.timedelta(seconds=30)),
                {"api": self.SHA, "release": None, "auth": None},
            )
            payload = collector.collect_deploy(
                {"IVRM_CI_DEPLOY_SNAPSHOT_FILE": path}, self.NOW
            )
        self.assertEqual(payload["kind"], "ci-deploy-v1")
        by_service = {entry["service"]: entry["imageSha"] for entry in payload["services"]}
        self.assertEqual(by_service["api"], self.SHA)
        # digest 参照のサービスは null のまま (表示は「不明」)。
        self.assertIsNone(by_service["release"])
        self.assertIsNone(by_service["auth"])
        # スナップショットに無いサービスも null で全件そろう。
        self.assertIsNone(by_service["admin"])
        self.assertEqual(len(payload["services"]), 8)

    def test_missing_snapshot_skips_deploy(self):
        with tempfile.TemporaryDirectory() as directory:
            missing = os.path.join(directory, "images.json")
            with self.assertRaises(collector.CollectionError):
                collector.collect_deploy({"IVRM_CI_DEPLOY_SNAPSHOT_FILE": missing}, self.NOW)

    def test_stale_snapshot_skips_deploy(self):
        with tempfile.TemporaryDirectory() as directory:
            path = self.write_snapshot(
                directory,
                self.iso(self.NOW - dt.timedelta(seconds=301)),
                {"api": self.SHA},
            )
            with self.assertRaises(collector.CollectionError):
                collector.collect_deploy({"IVRM_CI_DEPLOY_SNAPSHOT_FILE": path}, self.NOW)

    def test_broken_snapshot_skips_deploy(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "images.json")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("{not json")
            with self.assertRaises(collector.CollectionError):
                collector.collect_deploy({"IVRM_CI_DEPLOY_SNAPSHOT_FILE": path}, self.NOW)

    def test_invalid_sha_value_skips_deploy(self):
        with tempfile.TemporaryDirectory() as directory:
            path = self.write_snapshot(
                directory,
                self.iso(self.NOW),
                {"api": "not-a-sha"},
            )
            with self.assertRaises(collector.CollectionError):
                collector.collect_deploy({"IVRM_CI_DEPLOY_SNAPSHOT_FILE": path}, self.NOW)

    def test_unknown_service_keys_are_ignored(self):
        with tempfile.TemporaryDirectory() as directory:
            path = self.write_snapshot(
                directory,
                self.iso(self.NOW),
                {"api": self.SHA, "mystery": self.SHA},
            )
            payload = collector.collect_deploy(
                {"IVRM_CI_DEPLOY_SNAPSHOT_FILE": path}, self.NOW
            )
        self.assertNotIn(
            "mystery", [entry["service"] for entry in payload["services"]]
        )


class DeployPayloadTest(unittest.TestCase):
    def test_payload_lists_all_services_in_order(self):
        now = dt.datetime(2026, 12, 14, 0, 0, 0, tzinfo=dt.timezone.utc)
        sha = "a" * 40
        payload = collector.build_deploy_payload({"api": sha}, now)
        self.assertEqual(payload["kind"], "ci-deploy-v1")
        self.assertEqual(payload["serverId"], "aws-app-01-ci-fleet")
        self.assertEqual(payload["sentAt"], "2026-12-14T00:00:00Z")
        self.assertEqual(
            [entry["service"] for entry in payload["services"]],
            ["api", "admin", "member", "home", "mail-web", "contact", "release", "auth"],
        )
        self.assertEqual(payload["services"][0]["imageSha"], sha)
        # Services without a readable image stay present with a null SHA.
        self.assertIsNone(payload["services"][1]["imageSha"])


if __name__ == "__main__":
    unittest.main()
