// CI / Deploy 可視化 (S3) の純粋ロジック: 本番稼働イメージ スナップショットの
// 検証と鮮度判定。コレクタは S2 の fleet と同じ app-01 上の送信元 (ID 共用) が、
// docker inspect で読んだ各サービスの稼働イメージタグ (= コミット SHA) を送る。
// このモジュールは Node の型ストリップ実行で直接テストされるため、
// 相対 import を追加してはいけない (ci-fleet-core 等の既存 core と同じ制約)。

// S2 の fleet コレクタと同一 ID を共用する (新規 secret は払い出さない)。
export const CI_DEPLOY_SERVER_ID = "aws-app-01-ci-fleet";
export const CI_DEPLOY_KIND = "ci-deploy-v1";

// 最終受信からこの時間を超えたら着地状態は不明と表示する (最後の正常状態を保持しない)。
export const DEPLOY_SNAPSHOT_STALE_MS = 5 * 60_000;
// 受信時刻が未来にずれすぎている場合も時計ずれとして不明扱いにする。
export const DEPLOY_FUTURE_SKEW_MS = 60_000;

export const MAX_DEPLOY_SERVICES = 16;

// 着地判定の対象サービス (github-deploy-core の DEPLOY_COMPONENTS と一致させる)。
export const DEPLOY_SERVICE_KEYS: readonly string[] = [
  "api",
  "admin",
  "member",
  "home",
  "mail-web",
  "contact",
  "release",
  "auth",
];

export type CiDeployServiceState = {
  service: string;
  imageSha: string | null;
};

export type CiDeploySnapshotPayload = {
  serverId: string;
  sentAt: string;
  services: CiDeployServiceState[];
};

export type CiDeploySnapshot = CiDeploySnapshotPayload & { receivedAt: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isImageSha(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

// services 配列の共通検証。envelope (camelCase) と保存行 (jsonb) で形は同じ。
export function parseDeployServices(value: unknown): CiDeployServiceState[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_DEPLOY_SERVICES) {
    return null;
  }
  const seen = new Set<string>();
  const services: CiDeployServiceState[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    const keys = Object.keys(item).sort();
    if (keys.length !== 2 || keys[0] !== "imageSha" || keys[1] !== "service") return null;
    if (typeof item.service !== "string" || !DEPLOY_SERVICE_KEYS.includes(item.service)) {
      return null;
    }
    if (seen.has(item.service)) return null;
    seen.add(item.service);
    if (item.imageSha !== null && !isImageSha(item.imageSha)) return null;
    services.push({ service: item.service, imageSha: item.imageSha as string | null });
  }
  return services;
}

// コレクタが POST する envelope を検証する。不正なら null (呼び出し側で invalid_payload)。
export function parseDeploySnapshotValue(value: unknown): CiDeploySnapshotPayload | null {
  if (!isRecord(value) || value.kind !== CI_DEPLOY_KIND) return null;
  if (value.serverId !== CI_DEPLOY_SERVER_ID) return null;
  if (!isTimestamp(value.sentAt)) return null;
  const services = parseDeployServices(value.services);
  if (!services) return null;
  return { serverId: CI_DEPLOY_SERVER_ID, sentAt: value.sentAt, services };
}

// PostgREST から読んだ保存行 (snake_case) を検証して表示用に正規化する。
export function parseStoredDeploySnapshot(value: unknown): CiDeploySnapshot | null {
  if (!isRecord(value)) return null;
  if (value.server_id !== CI_DEPLOY_SERVER_ID) return null;
  if (!isTimestamp(value.sent_at) || !isTimestamp(value.received_at)) return null;
  const services = parseDeployServices(value.services);
  if (!services) return null;
  return {
    serverId: CI_DEPLOY_SERVER_ID,
    sentAt: value.sent_at,
    receivedAt: value.received_at,
    services,
  };
}

// 受信時刻ベースの鮮度判定。判定できない・古い・未来すぎる場合は unknown。
export function deploySnapshotFreshness(
  receivedAt: string | null,
  nowMs: number,
): "fresh" | "unknown" {
  if (!receivedAt) return "unknown";
  const receivedMs = Date.parse(receivedAt);
  if (!Number.isFinite(receivedMs)) return "unknown";
  const ageMs = nowMs - receivedMs;
  if (ageMs < -DEPLOY_FUTURE_SKEW_MS) return "unknown";
  if (ageMs > DEPLOY_SNAPSHOT_STALE_MS) return "unknown";
  return "fresh";
}
