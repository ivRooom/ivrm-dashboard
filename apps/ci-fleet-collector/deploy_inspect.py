"""Deploy image snapshot helper for app-01 (CI / Deploy 可視化 S3).

Runs as root from a systemd timer. Reading a container's image
reference needs docker inspect, which the CI fleet collector's
unprivileged user (ivrm-agent) must not be able to run, so this helper
resolves each production service's running image tag (= commit SHA)
and writes a small JSON snapshot that the collector reads and forwards
to the ci-deploy ingest. The collector itself never talks to docker.

The snapshot is written atomically (temp file + rename) to
/run/ivrm-ci-deploy/images.json; override the location with
IVRM_CI_DEPLOY_SNAPSHOT_FILE. Services whose image reference carries
no SHA tag (digest references, latest, missing containers) are
recorded with a null SHA, which the Console renders as 不明.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import subprocess
import sys
import tempfile

DEFAULT_SNAPSHOT_FILE = "/run/ivrm-ci-deploy/images.json"

# CI / Deploy 可視化 (S3): 着地確認の対象サービスと app-01 上の実コンテナ名。
# S3b の実測値 (release / auth は compose 由来の名前)。実ホストと異なる場合は
# 環境変数 IVRM_CI_DEPLOY_CONTAINER_<KEY> (KEY は大文字、ハイフンは
# アンダースコア) で上書きする。
DEPLOY_SERVICES = (
    ("api", "ivrm-api"),
    ("admin", "ivrm-admin"),
    ("member", "ivrm-member"),
    ("home", "ivrm-home"),
    ("mail-web", "ivrm-mail-web"),
    ("contact", "ivrm-contact"),
    ("release", "release-web-1"),
    ("auth", "ivrm-auth-bff-prod"),
)
SHA_TAG_PATTERN = re.compile(r"^[0-9a-f]{40}$")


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


def resolve_container(environ, key, default_container):
    env_name = "IVRM_CI_DEPLOY_CONTAINER_" + key.upper().replace("-", "_")
    return environ.get(env_name) or default_container


def collect_service_shas(environ, inspect_fn=inspect_container_image):
    service_shas = {}
    for key, default_container in DEPLOY_SERVICES:
        container = resolve_container(environ, key, default_container)
        image = inspect_fn(container)
        service_shas[key] = extract_image_sha(image) if image else None
    return service_shas


def build_snapshot(service_shas, now):
    return {
        "generatedAt": now.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z"),
        "services": {key: service_shas.get(key) for key, _container in DEPLOY_SERVICES},
    }


def write_snapshot(path, snapshot):
    """スナップショットを原子的に書き出す (同一ディレクトリの一時ファイル + rename)。

    出力先ディレクトリは /run (tmpfs) 配下で再起動のたびに消えるため、
    書き出しのたびに作り直す。ファイルはコレクタ (ivrm-agent) が読める
    よう 0644 にする。
    """
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, mode=0o755, exist_ok=True)
    try:
        os.chmod(directory, 0o755)
    except OSError:
        pass
    fd, tmp_path = tempfile.mkstemp(dir=directory, prefix=".images-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(snapshot, handle, separators=(",", ":"))
            handle.write("\n")
        os.chmod(tmp_path, 0o644)
        os.replace(tmp_path, path)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def main():
    try:
        now = dt.datetime.now(dt.timezone.utc)
        snapshot = build_snapshot(collect_service_shas(os.environ), now)
        path = os.environ.get("IVRM_CI_DEPLOY_SNAPSHOT_FILE") or DEFAULT_SNAPSHOT_FILE
        write_snapshot(path, snapshot)
        print(json.dumps({"written": True}))
        return 0
    except Exception:
        # docker / filesystem error details may contain sensitive values.
        print(json.dumps({"written": False, "error": "snapshot_failed"}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
