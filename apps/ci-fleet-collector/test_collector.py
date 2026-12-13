import datetime as dt
import hashlib
import hmac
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


if __name__ == "__main__":
    unittest.main()
