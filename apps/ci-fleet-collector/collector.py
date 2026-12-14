"""CI fleet collector for app-01 (CI / Deploy 可視化 S2 + S3).

Reads the github-aws-runners fleet state (SQS build queue / DLQ and the
number of running runner instances) through the AWS CLI and posts a signed
snapshot to the Console ingest API. Read-only against AWS; the only write
is the ingest POST. Runs once per invocation (systemd timer drives it).

Since S3 it also reads the running image tag (= commit SHA) of each
production service container via docker inspect and posts it as a deploy
snapshot to the ci-deploy ingest, so the Console can show whether the
production image matches the repo's main HEAD (着地確認). Both snapshots
are collected and posted independently.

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
import re
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request

SERVER_ID = "aws-app-01-ci-fleet"
KIND = "ci-fleet-v1"
DEPLOY_KIND = "ci-deploy-v1"
DEFAULT_INGEST_URL = "https://console.ivrm.jp/api/agent/ci-fleet"
DEFAULT_DEPLOY_INGEST_URL = "https://console.ivrm.jp/api/agent/ci-deploy"
DEFAULT_REGION = "ap-northeast-1"
DEFAULT_BUILD_QUEUE = "ivrm-ghr-queued-builds"
DEFAULT_DLQ = "ivrm-ghr-queued-builds_dead_letter"
MAX_QUEUE_MESSAGES = 100_000
MAX_RUNNING_INSTANCES = 1_000

# CI / Deploy 可視化 (S3): 着地確認の対象サービスと app-01 上のコンテナ名。
# api / admin / member / home / contact は Console の runtime inventory に
# 登録済みの名前。その他は既定値で、実ホストと異なる場合は環境変数
# IVRM_CI_DEPLOY_CONTAINER_<KEY> (KEY は大文字、ハイフンはアンダースコア) で上書きする。
DEPLOY_SERVICES = (
    ("api", "ivrm-api"),
    ("admin", "ivrm-admin"),
    ("member", "ivrm-member"),
    ("home", "ivrm-home"),
    ("mail-web", "ivrm-mail-web"),
    ("contact", "ivrm-contact"),
    ("release", "ivrm-release"),
    ("auth", "ivrm-auth"),
)
SHA_TAG_PATTERN = re.compile(r"^[0-9a-f]{40}$")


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


def extract_image_sha(image_ref):
    """Image reference のタグがコミット SHA (40桁 hex) のときだけ取り出す。

    digest 形式や latest 等のタグは「SHA では確認できない」として None。
    """
    if not image_ref or "@" in image_ref:
        return None
    tail = image_ref.rsplit("/", 1)[-1]
    if tail.count(":") != 1:
        return None
    tag = tail.split(":", 1)[-1]
    return tag if SHA_TAG_PATTERN.match(tag) else None


def inspect_container_image(container):
    """docker inspect でコンテナの作成イメージを読む。読めなければ None。"""
    try:
        completed = subprocess.run(
            ["docker", "inspect", "--format", "{{.Config.Image}}", container],
            capture_output=True,
            text=True,
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if completed.returncode != 0:
        return None
    return completed.stdout.strip() or None


def build_deploy_payload(service_shas, now):
    return {
        "kind": DEPLOY_KIND,
        "serverId": SERVER_ID,
        "sentAt": now.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z"),
        "services": [
            {"service": key, "imageSha": service_shas.get(key)}
            for key, _container in DEPLOY_SERVICES
        ],
    }


def collect_deploy(environ, now):
    service_shas = {}
    for key, default_container in DEPLOY_SERVICES:
        env_name = "IVRM_CI_DEPLOY_CONTAINER_" + key.upper().replace("-", "_")
        container = environ.get(env_name) or default_container
        image = inspect_container_image(container)
        service_shas[key] = extract_image_sha(image) if image else None
    return build_deploy_payload(service_shas, now)


def sign(secret, timestamp, nonce, body):
    return hmac.new(
        secret.encode(), timestamp.encode() + b"." + nonce.encode() + b"." + body, hashlib.sha256
    ).hexdigest()


def post_envelope(url, secret, body, user_agent="ivrm-agent/ci-fleet-v1"):
    """署名付き envelope を1回送信する。試行ごとに nonce を新規発行する。"""
    timestamp, nonce = str(int(time.time())), secrets.token_hex(16)
    request = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "User-Agent": user_agent,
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
        fleet_url = os.environ.get("IVRM_CI_FLEET_INGEST_URL", DEFAULT_INGEST_URL)
        deploy_url = os.environ.get("IVRM_CI_DEPLOY_INGEST_URL", DEFAULT_DEPLOY_INGEST_URL)
        now = dt.datetime.now(dt.timezone.utc)

        # fleet と deploy は独立に収集・送信する (片方の失敗でもう片方を止めない)。
        payloads = []
        failures = 0
        try:
            payload = collect(region, build_queue_name, dlq_name, now)
            payloads.append((payload, fleet_url, "ivrm-agent/ci-fleet-v1"))
        except Exception:
            failures += 1
        try:
            payload = collect_deploy(os.environ, now)
            payloads.append((payload, deploy_url, "ivrm-agent/ci-deploy-v1"))
        except Exception:
            failures += 1

        if args.dry_run:
            print(json.dumps([payload for payload, _url, _ua in payloads]))
            return 0 if failures == 0 else 1
        for payload, url, user_agent in payloads:
            body = json.dumps(payload, separators=(",", ":")).encode()
            try:
                post_envelope(url, secret, body, user_agent)
            except Exception:
                failures += 1
        if failures:
            raise CollectionError("provider_error")
        print(json.dumps({"accepted": True}))
        return 0
    except Exception:
        # AWS / provider error details may contain sensitive values. Never serialize them.
        print(json.dumps({"accepted": False, "error": "collector_failed"}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
