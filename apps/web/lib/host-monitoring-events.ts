import type { HistoryRange } from "./history";
import {
  HOST_MONITORING_CACHE_TTL_MS,
  TtlPromiseCache,
  isRealHeartbeatGapEvent,
  parseHostEventSummaryRows,
  summarizeHostEvents,
  type HostEventSummary,
  type HostLatestEvent,
} from "./host-monitoring-summary-core";

export type { HostEventSummary, HostLatestEvent };

export type HostMonitoringEventType =
  | "host_reboot_detected"
  | "agent_version_changed"
  | "heartbeat_gap_detected";

export type HostMonitoringEventSeverity = "info" | "warning";

export type HostMonitoringEvent = {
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

type HostMonitoringEventRow = {
  event_id: unknown;
  host_id: unknown;
  server_id: unknown;
  host_display_name: unknown;
  occurred_at: unknown;
  event_type: unknown;
  severity: unknown;
  from_value: unknown;
  to_value: unknown;
  numeric_value: unknown;
};

const SERVER_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const IPV4_LITERAL_PATTERN = /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/;
const PAGE_SIZE = 500;
const EVENT_TYPES = new Set<HostMonitoringEventType>([
  "host_reboot_detected",
  "agent_version_changed",
  "heartbeat_gap_detected",
]);
const SEVERITIES = new Set<HostMonitoringEventSeverity>(["info", "warning"]);

function requireEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name}が設定されていません`);
  }
  return value;
}

function supabaseConfiguration(): { url: string; serviceRoleKey: string } {
  return {
    url: requireEnvironment("SUPABASE_URL").replace(/\/$/, ""),
    serviceRoleKey: requireEnvironment("SUPABASE_SERVICE_ROLE_KEY"),
  };
}

export function isValidHostServerId(value: string): boolean {
  return SERVER_ID_PATTERN.test(value) && !IPV4_LITERAL_PATTERN.test(value);
}

function stringValue(value: unknown, maximumLength = 128): string | null {
  return typeof value === "string" && value.length <= maximumLength
    ? value
    : null;
}

function safeInteger(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function timestamp(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? value
    : null;
}

function parseRow(row: HostMonitoringEventRow): HostMonitoringEvent | null {
  const id = safeInteger(row.event_id);
  const hostId = stringValue(row.host_id, 64);
  const serverId = stringValue(row.server_id, 64);
  const hostDisplayName = stringValue(row.host_display_name, 256);
  const occurredAt = timestamp(row.occurred_at);
  const eventType = stringValue(row.event_type) as HostMonitoringEventType | null;
  const severity = stringValue(row.severity) as HostMonitoringEventSeverity | null;

  if (
    id === null ||
    !hostId ||
    !serverId ||
    !isValidHostServerId(serverId) ||
    !hostDisplayName ||
    !occurredAt ||
    !eventType ||
    !EVENT_TYPES.has(eventType) ||
    !severity ||
    !SEVERITIES.has(severity)
  ) {
    return null;
  }

  return {
    id,
    hostId,
    serverId,
    hostDisplayName,
    occurredAt,
    eventType,
    severity,
    fromValue: stringValue(row.from_value),
    toValue: stringValue(row.to_value),
    numericValue: safeInteger(row.numeric_value),
  };
}

type EventsRpcName =
  | "get_host_monitoring_events_v2"
  | "get_host_monitoring_gap_events_v1"
  | "get_host_monitoring_gap_events_v2";

// 集計 RPC が未適用の DB では PostgREST が 404 を返す。その場合だけ
// 従来経路へフォールバックさせるための内部エラー (Issue #274 の fail-soft)。
class RpcMissingError extends Error {
  constructor(rpcName: string) {
    super(`${rpcName}が見つかりません`);
    this.name = "RpcMissingError";
  }
}

async function fetchEventPage(
  rpcName: EventsRpcName,
  range: HistoryRange,
  serverId: string | null,
  beforeAt: string | null,
  beforeId: number | null,
): Promise<HostMonitoringEvent[]> {
  const { url, serviceRoleKey } = supabaseConfiguration();
  const response = await fetch(`${url}/rest/v1/rpc/${rpcName}`, {
    method: "POST",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      p_range: range,
      p_server_id: serverId,
      p_before_at: beforeAt,
      p_before_id: beforeId,
      p_limit: PAGE_SIZE,
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    if (response.status === 404) {
      throw new RpcMissingError(rpcName);
    }
    throw new Error(`${rpcName}が${response.status}を返しました`);
  }

  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) {
    throw new Error(`${rpcName}が配列以外を返しました`);
  }

  const events = payload.map((row) => parseRow(row as HostMonitoringEventRow));
  if (events.some((event) => event === null)) {
    throw new Error(`${rpcName}のレスポンス形式が不正です`);
  }
  return events as HostMonitoringEvent[];
}

async function fetchAllEventPages(
  rpcName: EventsRpcName,
  range: HistoryRange,
  safeServerId: string | null,
): Promise<HostMonitoringEvent[]> {
  const events: HostMonitoringEvent[] = [];
  let beforeAt: string | null = null;
  let beforeId: number | null = null;

  while (true) {
    const page = await fetchEventPage(
      rpcName,
      range,
      safeServerId,
      beforeAt,
      beforeId,
    );
    events.push(...page);
    if (page.length < PAGE_SIZE) {
      break;
    }

    const last = page.at(-1);
    if (!last) {
      break;
    }
    beforeAt = last.occurredAt;
    beforeId = last.id;
  }

  return events;
}

function requireValidServerId(serverId: string | null): void {
  if (serverId && !isValidHostServerId(serverId)) {
    throw new Error("Host識別子が不正です");
  }
}

// B2 (Issue #274): AutoRefresh の再描画が短間隔で重なるため、範囲内の
// 全件取得結果を TTL 30秒だけプロセス内で共有する。失敗は保持しない。
const hostMonitoringEventsCache = new TtlPromiseCache<HostMonitoringEvent[]>(
  HOST_MONITORING_CACHE_TTL_MS,
);

export async function getHostMonitoringEvents(
  range: HistoryRange,
  serverId?: string | null,
): Promise<HostMonitoringEvent[]> {
  const safeServerId = serverId?.trim() || null;
  requireValidServerId(safeServerId);

  const cacheKey = `${range}:${safeServerId ?? ""}`;
  const cached = hostMonitoringEventsCache.get(cacheKey, Date.now());
  if (cached) {
    return cached;
  }

  const promise = fetchAllEventPages(
    "get_host_monitoring_events_v2",
    range,
    safeServerId,
  );
  hostMonitoringEventsCache.set(cacheKey, promise, Date.now());
  promise.catch(() => {
    hostMonitoringEventsCache.deleteIfMatch(cacheKey, promise);
  });
  return promise;
}

// B (Issue #283): 実 gap (生成閾値 150秒超) だけを返す v2 を優先し、
// 未適用の DB では v1 → 全件取得の順にフォールバックする。v1 以前の
// 経路は誤検出を含みうるため、返却前に実 gap だけへ絞り、どの経路でも
// 結果が同一になるようにする。
async function fetchHostMonitoringGapEvents(
  range: HistoryRange,
  safeServerId: string | null,
): Promise<HostMonitoringEvent[]> {
  try {
    return await fetchAllEventPages(
      "get_host_monitoring_gap_events_v2",
      range,
      safeServerId,
    );
  } catch (error) {
    if (!(error instanceof RpcMissingError)) {
      throw error;
    }
  }

  try {
    const events = await fetchAllEventPages(
      "get_host_monitoring_gap_events_v1",
      range,
      safeServerId,
    );
    return events.filter(isRealHeartbeatGapEvent);
  } catch (error) {
    if (!(error instanceof RpcMissingError)) {
      throw error;
    }
  }

  const events = await getHostMonitoringEvents(range, safeServerId);
  return events.filter(isRealHeartbeatGapEvent);
}

// C (Issue #283): gap 取得にも B2 と同じ TTL 30秒キャッシュを付け、
// AutoRefresh の重なりによる同一取得の繰り返しを抑える。失敗は保持しない。
const hostMonitoringGapEventsCache = new TtlPromiseCache<HostMonitoringEvent[]>(
  HOST_MONITORING_CACHE_TTL_MS,
);

export async function getHostMonitoringGapEvents(
  range: HistoryRange,
  serverId?: string | null,
): Promise<HostMonitoringEvent[]> {
  const safeServerId = serverId?.trim() || null;
  requireValidServerId(safeServerId);

  const cacheKey = `${range}:${safeServerId ?? ""}`;
  const cached = hostMonitoringGapEventsCache.get(cacheKey, Date.now());
  if (cached) {
    return cached;
  }

  const promise = fetchHostMonitoringGapEvents(range, safeServerId);
  hostMonitoringGapEventsCache.set(cacheKey, promise, Date.now());
  promise.catch(() => {
    hostMonitoringGapEventsCache.deleteIfMatch(cacheKey, promise);
  });
  return promise;
}

async function fetchHostMonitoringSummary(
  range: HistoryRange,
  serverId: string | null,
): Promise<HostEventSummary[]> {
  const { url, serviceRoleKey } = supabaseConfiguration();
  const response = await fetch(
    `${url}/rest/v1/rpc/get_host_monitoring_summary_v1`,
    {
      method: "POST",
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        p_range: range,
        p_server_id: serverId,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    },
  );

  if (!response.ok) {
    if (response.status === 404) {
      throw new RpcMissingError("get_host_monitoring_summary_v1");
    }
    throw new Error(
      `get_host_monitoring_summary_v1が${response.status}を返しました`,
    );
  }

  const payload: unknown = await response.json();
  const summaries = parseHostEventSummaryRows(payload);
  if (!summaries) {
    throw new Error("get_host_monitoring_summary_v1のレスポンス形式が不正です");
  }
  return summaries;
}

// B3 (Issue #274): ホスト別集計 (総件数・warning 件数・最新イベント) のみを
// 返す RPC。未適用の DB では B2 キャッシュ経由の全件取得から集計して代替する。
// フォールバック時はイベントの無いホストが結果に含まれないが、呼び出し側は
// 「無い = 0件・最新なし」として扱うため表示は同一になる。
export async function getHostMonitoringSummary(
  range: HistoryRange,
  serverId?: string | null,
): Promise<HostEventSummary[]> {
  const safeServerId = serverId?.trim() || null;
  requireValidServerId(safeServerId);

  try {
    return await fetchHostMonitoringSummary(range, safeServerId);
  } catch (error) {
    if (!(error instanceof RpcMissingError)) {
      throw error;
    }
    const events = await getHostMonitoringEvents(range, safeServerId);
    return summarizeHostEvents(events);
  }
}
