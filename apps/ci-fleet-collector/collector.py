"""CI fleet collector for app-01 (CI / Deploy 可視化 S2).

Reads the github-aws-runners fleet state (SQS build queue / DLQ and the
number of running runner instances) through the AWS CLI and posts a signed
snapshot to the Console ingest API. Read-only against AWS; the only write
is the ingest POST. Runs once per invocation (systemd timer drives it).

The oldest-message age comes from the CloudWatch ApproximateAgeOfOldestMessage
metric on purpose: receiving SQS messages here would bump their receive
count and could push build jobs into the DLQ early.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import hmac
import json
import os
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request

SERVER_ID = "aws-app-01-ci-fleet"
KIND = "ci-fleet-v1"
DEFAULT_INGEST_URL = "https://console.ivrm.jp/api/agent/ci-fleet"
DEFAULT_REGION = "ap-northeast-1"
DEFAULT_BUILD_QUEUE = "ivrm-ghr-queued-builds"
DEFAULT_DLQ = "ivrm-ghr-queued-builds_dead_letter"
MAX_QUEUE_MESSAGES = 100_000
MAX_RUNNING_INSTANCES = 1_000


class CollectionError(Exception):
    def __init__(self, code):
        self.code = code


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise CollectionError("provider_error")


def run_aws(arguments, region):
    try:
        completed = subprocess.run(
            ["aws", "--region", region, *arguments, "--output", "json"],
            capture_output=True,
            text=True,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise CollectionError("provider_error")
    if completed.returncode != 0:
        raise CollectionError("provider_error")
    try:
        return json.loads(completed.stdout)
    except ValueError:
        raise CollectionError("provider_error")


def queue_message_total(attributes):
    total = 0
    for key in ("ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible"):
        raw = attributes.get(key)
        if raw is None:
            raise CollectionError("provider_error")
        try:
            value = int(raw)
        except (TypeError, ValueError):
            raise CollectionError("provider_error")
        if value < 0 or value > MAX_QUEUE_MESSAGES:
            raise CollectionError("provider_error")
        total += value
    if total > MAX_QUEUE_MESSAGES:
        raise CollectionError("provider_error")
    return total


def oldest_age_seconds(datapoints):
    """Latest CloudWatch datapoint wins; no datapoint means the age is unknown."""
    latest = None
    for point in datapoints or []:
        try:
            timestamp = dt.datetime.fromisoformat(str(point["Timestamp"]).replace("Z", "+00:00"))
            maximum = float(point["Maximum"])
        except (KeyError, TypeError, ValueError):
            raise CollectionError("provider_error")
        if maximum < 0:
            raise CollectionError("provider_error")
        if latest is None or timestamp > latest[0]:
            latest = (timestamp, maximum)
    if latest is None:
        return None
    return int(latest[1])


def count_fleet_instances(payload):
    count = 0
    for reservation in payload.get("Reservations", []):
        for instance in reservation.get("Instances", []):
            if instance.get("State", {}).get("Name") in ("running", "pending"):
                count += 1
    if count > MAX_RUNNING_INSTANCES:
        raise CollectionError("provider_error")
    return count


def build_payload(build_total, build_oldest_age, dlq_total, running_instances, now):
    return {
        "kind": KIND,
        "serverId": SERVER_ID,
        "sentAt": now.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z"),
        "buildQueue": {
            "messages": build_total,
            "oldestAgeSeconds": None if build_total == 0 else build_oldest_age,
        },
        "dlq": {"messages": dlq_total},
        "runningInstances": running_instances,
    }


def queue_total(queue_name, region):
    url = run_aws(["sqs", "get-queue-url", "--queue-name", queue_name], region)["QueueUrl"]
    attributes = run_aws(
        [
            "sqs",
            "get-queue-attributes",
            "--queue-url",
            url,
            "--attribute-names",
            "ApproximateNumberOfMessages",
            "ApproximateNumberOfMessagesNotVisible",
        ],
        region,
    ).get("Attributes", {})
    return queue_message_total(attributes)


def build_queue_oldest_age(queue_name, region, now):
    end = now.astimezone(dt.timezone.utc)
    start = end - dt.timedelta(minutes=10)
    payload = run_aws(
        [
            "cloudwatch",
            "get-metric-statistics",
            "--namespace",
            "AWS/SQS",
            "--metric-name",
            "ApproximateAgeOfOldestMessage",
            "--dimensions",
            f"Name=QueueName,Value={queue_name}",
            "--start-time",
            start.isoformat(),
            "--end-time",
            end.isoformat(),
            "--period",
            "60",
            "--statistics",
            "Maximum",
        ],
        region,
    )
    return oldest_age_seconds(payload.get("Datapoints", []))


def collect(region, build_queue_name, dlq_name, now):
    build_total = queue_total(build_queue_name, region)
    dlq_total = queue_total(dlq_name, region)
    instances_payload = run_aws(
        [
            "ec2",
            "describe-instances",
            "--filters",
            "Name=instance-state-name,Values=running,pending",
            "Name=tag:Name,Values=*ivrm-ghr*",
        ],
        region,
    )
    running_instances = count_fleet_instances(instances_payload)
    build_oldest = (
        build_queue_oldest_age(build_queue_name, region, now) if build_total > 0 else None
    )
    return build_payload(build_total, build_oldest, dlq_total, running_instances, now)


def sign(secret, timestamp, nonce, body):
    return hmac.new(
        secret.encode(), timestamp.encode() + b"." + nonce.encode() + b"." + body, hashlib.sha256
    ).hexdigest()


def post_envelope(url, secret, body):
    """署名付き envelope を1回送信する。試行ごとに nonce を新規発行する。"""
    timestamp, nonce = str(int(time.time())), secrets.token_hex(16)
    request = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "User-Agent": "ivrm-agent/ci-fleet-v1",
            "X-IVRM-Agent-ID": SERVER_ID,
            "X-IVRM-Timestamp": timestamp,
            "X-IVRM-Nonce": nonce,
            "X-IVRM-Signature": sign(secret, timestamp, nonce, body),
        },
    )
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=15) as response:
        if response.status != 202:
            raise CollectionError("provider_error")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    try:
        secret = os.environ.get("IVRM_AGENT_TOKEN", "")
        if len(secret) < 32:
            raise CollectionError("not_configured")
        region = os.environ.get("AWS_REGION", DEFAULT_REGION)
        build_queue_name = os.environ.get("IVRM_CI_FLEET_BUILD_QUEUE", DEFAULT_BUILD_QUEUE)
        dlq_name = os.environ.get("IVRM_CI_FLEET_DLQ", DEFAULT_DLQ)
        payload = collect(region, build_queue_name, dlq_name, dt.datetime.now(dt.timezone.utc))
        if args.dry_run:
            print(json.dumps(payload))
            return 0
        body = json.dumps(payload, separators=(",", ":")).encode()
        url = os.environ.get("IVRM_CI_FLEET_INGEST_URL", DEFAULT_INGEST_URL)
        post_envelope(url, secret, body)
        print(json.dumps({"accepted": True}))
        return 0
    except Exception:
        # AWS / provider error details may contain sensitive values. Never serialize them.
        print(json.dumps({"accepted": False, "error": "collector_failed"}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
