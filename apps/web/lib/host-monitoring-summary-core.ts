// Host監視イベント集計 (Issue #274, B2/B3) の純粋ロジック:
// 集計 RPC の行検証、イベント列からの集計 (RPC 未適用時のフォールバック用)、
// TTL 付き Promise キャッシュ。
// このモジュールは Node の型ストリップ実行で直接テストされるため、
// 相対 import を追加してはいけない (ci-fleet-core 等の既存 core と同じ制約)。

// B2: getHostMonitoringEvents の結果を共有する TTL。AutoRefresh の最短間隔 (15秒)
// より長く、Heartbeat 判定閾値 (45秒) より短い値にする。
export const HOST_MONITORING_CACHE_TTL_MS = 30_000;

export type HostMonitoringEventType =
  | "host_reboot_detected"
  | "agent_version_changed"
  | "heartbeat_gap_detected";

export type HostMonitoringEventSeverity = "info" | "warning";

// ホスト別・最新イベント1件分。get_host_monitoring_events_v2 の行から
// 集計に必要な部分だけを抜き出した形。
export type HostLatestEvent = {
  id: number;
  occurredAt: string;
  eventType: HostMonitoringEventType;
  severity: HostMonitoringEventSeverity;
  fromValue: string | null;
  toValue: string | null;
  numericValue: number | null;
};

// get_host_monitoring_summary_v1 の1行分 (ホスト別集計)。
export type HostEventSummary = {
  hostId: string;
  serverId: string;
  hostDisplayName: string;
  eventCount: number;
  warningCount: number;
  latestEvent: HostLatestEvent | null;
};

// summarizeHostEvents の入力。HostMonitoringEvent と構造的に互換な形。
export type HostEventForSummary = {
  id: number;
  hostId: string;
  serverId: string;
  hostDisplayName: string;
  occurredAt: string;
  eventType: HostMonitoringEventType;
  severity: HostMonitoringEventSeverity;
  fromValue: string | null;
  toValue: string | null;
  numericValue: number | null;
};

const SERVER_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const IPV4_LITERAL_PATTERN = /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/;
const EVENT_TYPES = new Set<string>([
  "host_reboot_detected",
  "agent_version_changed",
  "heartbeat_gap_detected",
]);
const SEVERITIES = new Set<string>(["info", "warning"]);
// 件数の上限。30日分でも現行規模 (約11,400行) から桁違いに大きくはならない。
const MAX_EVENT_COUNT = 10_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown, maximumLength = 128): string | null {
  return typeof value === "string" && value.length <= maximumLength
    ? value
    : null;
}

function safeCount(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_EVENT_COUNT
    ? parsed
    : null;
}

function safeId(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function timestamp(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? value
    : null;
}

function isValidServerId(value: string): boolean {
  return SERVER_ID_PATTERN.test(value) && !IPV4_LITERAL_PATTERN.test(value);
}

function parseLatestEvent(
  row: Record<string, unknown>,
): HostLatestEvent | null | undefined {
  const idValue = row.latest_event_id ?? null;
  const occurredAtValue = row.latest_occurred_at ?? null;
  // 最新イベントが無いホストでは RPC は全ての latest_* を null で返す。
  if (idValue === null && occurredAtValue === null) return null;
  if (idValue === null || occurredAtValue === null) return undefined;

  const id = safeId(idValue);
  const occurredAt = timestamp(occurredAtValue);
  const eventType = stringValue(row.latest_event_type);
  const severity = stringValue(row.latest_severity);
  if (
    id === null ||
    !occurredAt ||
    !eventType ||
    !EVENT_TYPES.has(eventType) ||
    !severity ||
    !SEVERITIES.has(severity)
  ) {
    return undefined;
  }

  const fromValue = row.latest_from_value ?? null;
  const toValue = row.latest_to_value ?? null;
  const numericValue = row.latest_numeric_value ?? null;
  if (
    (fromValue !== null && stringValue(fromValue) === null) ||
    (toValue !== null && stringValue(toValue) === null) ||
    (numericValue !== null && safeId(numericValue) === null)
  ) {
    return undefined;
  }

  return {
    id,
    occurredAt,
    eventType: eventType as HostMonitoringEventType,
    severity: severity as HostMonitoringEventSeverity,
    fromValue: fromValue === null ? null : stringValue(fromValue),
    toValue: toValue === null ? null : stringValue(toValue),
    numericValue: numericValue === null ? null : safeId(numericValue),
  };
}

// get_host_monitoring_summary_v1 の PostgREST 応答を検証する。
// 1行でも不正なら全体を null にし、呼び出し側で形式エラーとして扱う
// (既存 get_host_monitoring_events_v2 の行検証と同じ fail-closed 方針)。
export function parseHostEventSummaryRows(
  payload: unknown,
): HostEventSummary[] | null {
  if (!Array.isArray(payload)) return null;

  const summaries: HostEventSummary[] = [];
  for (const row of payload) {
    if (!isRecord(row)) return null;
    const hostId = stringValue(row.host_id, 64);
    const serverId = stringValue(row.server_id, 64);
    const hostDisplayName = stringValue(row.host_display_name, 256);
    const eventCount = safeCount(row.event_count);
    const warningCount = safeCount(row.warning_count);
    if (
      !hostId ||
      !serverId ||
      !isValidServerId(serverId) ||
      !hostDisplayName ||
      eventCount === null ||
      warningCount === null ||
      warningCount > eventCount
    ) {
      return null;
    }

    const latestEvent = parseLatestEvent(row);
    if (latestEvent === undefined) return null;

    summaries.push({
      hostId,
      serverId,
      hostDisplayName,
      eventCount,
      warningCount,
      latestEvent,
    });
  }
  return summaries;
}

// 降順 (occurred_at, id) に並んだイベント列からホスト別集計を作る。
// 集計 RPC が未適用の DB へのフォールバック専用で、先頭に現れた行が最新。
export function summarizeHostEvents(
  events: HostEventForSummary[],
): HostEventSummary[] {
  const byHost = new Map<string, HostEventSummary>();
  for (const event of events) {
    const current = byHost.get(event.hostId);
    if (!current) {
      byHost.set(event.hostId, {
        hostId: event.hostId,
        serverId: event.serverId,
        hostDisplayName: event.hostDisplayName,
        eventCount: 1,
        warningCount: event.severity === "warning" ? 1 : 0,
        latestEvent: {
          id: event.id,
          occurredAt: event.occurredAt,
          eventType: event.eventType,
          severity: event.severity,
          fromValue: event.fromValue,
          toValue: event.toValue,
          numericValue: event.numericValue,
        },
      });
      continue;
    }
    current.eventCount += 1;
    if (event.severity === "warning") current.warningCount += 1;
  }
  return [...byHost.values()];
}

// B (Issue #283): 生成側トリガー (capture_host_monitoring_events) が
// heartbeat_gap_detected を記録する閾値。これを超えた gap だけが「実 gap」で、
// get_host_monitoring_gap_events_v2 の抽出条件と一致させる。
export const HEARTBEAT_GAP_THRESHOLD_SECONDS = 150;

// 実 gap かどうか。RPC v2 未適用時のフォールバック経路 (v1 / 全件取得) は
// 誤検出 (閾値以下) を含みうるため、呼び出し側で同じ条件に揃える。
export function isRealHeartbeatGapEvent(event: HostEventForSummary): boolean {
  return (
    event.eventType === "heartbeat_gap_detected" &&
    event.numericValue !== null &&
    event.numericValue > HEARTBEAT_GAP_THRESHOLD_SECONDS
  );
}

type CacheEntry<T> = {
  value: Promise<T>;
  storedAtMs: number;
};

// B2 用の最小キャッシュ。進行中・成功済みの Promise を TTL の間だけ共有し、
// 失敗した Promise は保持しない (次回呼び出しで再試行させる)。
export class TtlPromiseCache<T> {
  private readonly ttlMs: number;
  private readonly entries: Map<string, CacheEntry<T>>;

  constructor(ttlMs: number) {
    this.ttlMs = ttlMs;
    this.entries = new Map();
  }

  get(key: string, nowMs: number): Promise<T> | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (nowMs - entry.storedAtMs >= this.ttlMs) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  set(key: string, value: Promise<T>, nowMs: number): void {
    this.entries.set(key, { value, storedAtMs: nowMs });
  }

  deleteIfMatch(key: string, value: Promise<T>): void {
    const entry = this.entries.get(key);
    if (entry && entry.value === value) {
      this.entries.delete(key);
    }
  }
}
