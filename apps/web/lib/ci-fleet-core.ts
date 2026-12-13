// CI / Deploy 可視化 (S2) の純粋ロジック: AWS fleet スナップショットの検証と鮮度判定。
// このモジュールは Node の型ストリップ実行で直接テストされるため、
// 相対 import を追加してはいけない (github-actions-core 等の既存 core と同じ制約)。

// app-01 上のコレクタ専用 ID。IVRM_AGENT_SECRETS_JSON へこの ID で登録する (S2b)。
export const CI_FLEET_SERVER_ID = "aws-app-01-ci-fleet";
export const CI_FLEET_KIND = "ci-fleet-v1";

// 最終受信からこの時間を超えたら fleet は unknown と表示する (最後の正常状態を保持しない)。
export const FLEET_SNAPSHOT_STALE_MS = 5 * 60_000;
// 受信時刻が未来にずれすぎている場合も時計ずれとして unknown 扱いにする。
export const FLEET_FUTURE_SKEW_MS = 60_000;

export const MAX_FLEET_QUEUE_MESSAGES = 100_000;
export const MAX_FLEET_OLDEST_AGE_SECONDS = 31_536_000;
export const MAX_FLEET_RUNNING_INSTANCES = 1_000;

export type CiFleetSnapshotPayload = {
  serverId: string;
  sentAt: string;
  buildQueueMessages: number;
  buildQueueOldestAgeSeconds: number | null;
  dlqMessages: number;
  runningInstances: number;
};

export type CiFleetSnapshot = CiFleetSnapshotPayload & { receivedAt: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoundedInteger(value: unknown, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

// コレクタが POST する envelope を検証する。不正なら null (呼び出し側で invalid_payload)。
export function parseFleetSnapshotValue(value: unknown): CiFleetSnapshotPayload | null {
  if (!isRecord(value) || value.kind !== CI_FLEET_KIND) return null;
  if (value.serverId !== CI_FLEET_SERVER_ID) return null;
  if (!isTimestamp(value.sentAt)) return null;
  if (!isRecord(value.buildQueue) || !isRecord(value.dlq)) return null;

  const buildQueueMessages = value.buildQueue.messages;
  const oldestAgeSeconds = value.buildQueue.oldestAgeSeconds ?? null;
  const dlqMessages = value.dlq.messages;
  const runningInstances = value.runningInstances;

  if (!isBoundedInteger(buildQueueMessages, MAX_FLEET_QUEUE_MESSAGES)) return null;
  if (!isBoundedInteger(dlqMessages, MAX_FLEET_QUEUE_MESSAGES)) return null;
  if (!isBoundedInteger(runningInstances, MAX_FLEET_RUNNING_INSTANCES)) return null;
  if (
    oldestAgeSeconds !== null &&
    !isBoundedInteger(oldestAgeSeconds, MAX_FLEET_OLDEST_AGE_SECONDS)
  ) {
    return null;
  }
  // キューが空なら最古経過は存在しない。値が残っている envelope は矛盾として弾く。
  if (buildQueueMessages === 0 && oldestAgeSeconds !== null) return null;

  return {
    serverId: CI_FLEET_SERVER_ID,
    sentAt: value.sentAt,
    buildQueueMessages,
    buildQueueOldestAgeSeconds: oldestAgeSeconds,
    dlqMessages,
    runningInstances,
  };
}

// PostgREST から読んだ保存行 (snake_case) を検証して表示用に正規化する。
export function parseStoredFleetSnapshot(value: unknown): CiFleetSnapshot | null {
  if (!isRecord(value)) return null;
  if (value.server_id !== CI_FLEET_SERVER_ID) return null;
  if (!isTimestamp(value.sent_at) || !isTimestamp(value.received_at)) return null;

  const buildQueueMessages = value.build_queue_messages;
  const oldestAgeSeconds = value.build_queue_oldest_age_seconds ?? null;
  const dlqMessages = value.dlq_messages;
  const runningInstances = value.running_instances;

  if (!isBoundedInteger(buildQueueMessages, MAX_FLEET_QUEUE_MESSAGES)) return null;
  if (!isBoundedInteger(dlqMessages, MAX_FLEET_QUEUE_MESSAGES)) return null;
  if (!isBoundedInteger(runningInstances, MAX_FLEET_RUNNING_INSTANCES)) return null;
  if (
    oldestAgeSeconds !== null &&
    !isBoundedInteger(oldestAgeSeconds, MAX_FLEET_OLDEST_AGE_SECONDS)
  ) {
    return null;
  }
  if (buildQueueMessages === 0 && oldestAgeSeconds !== null) return null;

  return {
    serverId: CI_FLEET_SERVER_ID,
    sentAt: value.sent_at,
    receivedAt: value.received_at,
    buildQueueMessages,
    buildQueueOldestAgeSeconds: oldestAgeSeconds,
    dlqMessages,
    runningInstances,
  };
}

// 受信時刻ベースの鮮度判定。判定できない・古い・未来すぎる場合は unknown。
export function fleetSnapshotFreshness(
  receivedAt: string | null,
  nowMs: number,
): "fresh" | "unknown" {
  if (!receivedAt) return "unknown";
  const receivedMs = Date.parse(receivedAt);
  if (!Number.isFinite(receivedMs)) return "unknown";
  const ageMs = nowMs - receivedMs;
  if (ageMs < -FLEET_FUTURE_SKEW_MS) return "unknown";
  if (ageMs > FLEET_SNAPSHOT_STALE_MS) return "unknown";
  return "fresh";
}
