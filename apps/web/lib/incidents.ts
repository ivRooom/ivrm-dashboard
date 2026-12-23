import {
  getHostMonitoringGapEvents,
  getHostMonitoringSummary,
  type HostEventSummary,
  type HostLatestEvent,
  type HostMonitoringEvent,
} from "./host-monitoring-events";
import {
  getMonitoringEvents,
  getMonitoringIncidentContext,
  type MonitoringEvent,
  type MonitoringEventSeverity,
  type MonitoringEventType,
} from "./monitoring-events";
import {
  getMonitoringSnapshot,
  type ContainerOverview,
  type ContainerStatus,
  type HostOverview,
  type MonitoringSnapshot,
} from "./monitoring";

export const INCIDENT_RANGE_CONFIG = {
  "24h": { label: "24時間", hours: 24 },
  "7d": { label: "7日", hours: 24 * 7 },
  "30d": { label: "30日", hours: 24 * 30 },
} as const;

export type IncidentRange = keyof typeof INCIDENT_RANGE_CONFIG;
export type IncidentSeverity = "warning" | "critical";
export type IncidentEntityType = "host" | "container";

export type ActiveIncident = {
  id: string;
  entityType: IncidentEntityType;
  severity: IncidentSeverity;
  hostId: string;
  serverId: string;
  hostDisplayName: string;
  containerName: string | null;
  currentStatus: "stale" | "offline" | "error";
  startedAt: string | null;
  durationSeconds: number | null;
  startReason: string;
  latestTransitionAt: string | null;
  latestTransition: string | null;
  relatedEventCount: number;
  exactStart: boolean;
  detailHref: string;
  eventsHref: string;
};

export type RecoveredIncident = {
  id: string;
  entityType: IncidentEntityType;
  severity: IncidentSeverity;
  hostId: string;
  serverId: string;
  hostDisplayName: string;
  containerName: string | null;
  startedAt: string;
  recoveredAt: string;
  durationSeconds: number;
  startReason: string;
  recoveryReason: string;
  relatedEventCount: number;
  detailHref: string;
  eventsHref: string;
};

export type IncidentCenterSnapshot = {
  generatedAt: string;
  range: IncidentRange;
  active: ActiveIncident[];
  recovered: RecoveredIncident[];
  summary: {
    activeCount: number;
    activeCriticalCount: number;
    activeWarningCount: number;
    recoveredCount: number;
    criticalEventCount: number;
    warningEventCount: number;
    exactRecoveryCount: number;
    medianRecoverySeconds: number | null;
    longestRecoverySeconds: number | null;
    affectedEntityCount: number;
    latestRecoveredAt: string | null;
  };
};

type SignalName = "state" | "health" | "exit";

type OpenSignal = {
  startedAt: string;
  severity: IncidentSeverity;
  startEvent: MonitoringEvent;
};

type OpenEpisode = {
  startedAt: string;
  severity: IncidentSeverity;
  startEvent: MonitoringEvent;
  eventCount: number;
};

const INCIDENT_RANGES = new Set<IncidentRange>(["24h", "7d", "30d"]);
const ACTIVE_CONTAINER_STATUSES = new Set(["error", "stale", "offline"] as const);
const SIGNAL_TYPES = new Map<MonitoringEventType, SignalName>([
  ["state_changed", "state"],
  ["health_changed", "health"],
  ["exit_code_changed", "exit"],
]);
const HOST_STALE_AFTER_SECONDS = 45;
const HOST_OFFLINE_AFTER_SECONDS = 180;
const INCIDENT_CONTEXT_HOURS = 24 * 30;

export function parseIncidentRange(value: string | null | undefined): IncidentRange {
  return value && INCIDENT_RANGES.has(value as IncidentRange)
    ? (value as IncidentRange)
    : "24h";
}

function entityKey(hostId: string, containerName?: string | null): string {
  return containerName ? `${hostId}:${containerName}` : `host:${hostId}`;
}

function severityRank(severity: IncidentSeverity): number {
  return severity === "critical" ? 2 : 1;
}

function maxSeverity(
  left: IncidentSeverity,
  right: IncidentSeverity,
): IncidentSeverity {
  return severityRank(right) > severityRank(left) ? right : left;
}

function incidentSeverity(
  severity: MonitoringEventSeverity,
): IncidentSeverity | null {
  return severity === "critical" || severity === "warning" ? severity : null;
}

function signalName(event: MonitoringEvent): SignalName | null {
  return SIGNAL_TYPES.get(event.eventType) ?? null;
}

function resolvesSignal(event: MonitoringEvent): boolean {
  if (event.severity === "recovery") {
    return true;
  }

  if (event.eventType === "health_changed") {
    return event.toValue === "healthy";
  }

  if (event.eventType === "exit_code_changed") {
    return event.toValue !== null && Number(event.toValue) === 0;
  }

  if (event.eventType !== "state_changed") {
    return false;
  }

  if (
    event.expectedState === "stopped" &&
    (event.toValue === "exited" || event.toValue === "created")
  ) {
    return true;
  }

  if (event.expectedState === "absent" && event.toValue === "not_found") {
    return true;
  }

  return (
    event.expectedState !== "stopped" &&
    event.expectedState !== "absent" &&
    event.toValue === "running"
  );
}

function eventTransition(event: MonitoringEvent): string {
  switch (event.eventType) {
    case "state_changed":
      return `State ${event.fromValue ?? "不明"} → ${event.toValue ?? "不明"}`;
    case "health_changed":
      return `Health ${event.fromValue ?? "不明"} → ${event.toValue ?? "不明"}`;
    case "exit_code_changed":
      return `ExitCode ${event.fromValue ?? "不明"} → ${event.toValue ?? "不明"}`;
    case "restart_count_increased":
      return `RestartCount ${event.fromValue ?? "不明"} → ${event.toValue ?? "不明"}`;
    case "oom_killed":
      return "OOMKilledを検知";
    case "maintenance_started":
      return "メンテナンス開始";
    case "maintenance_ended":
      return "メンテナンス終了";
  }
}

function hostEventTransition(event: HostLatestEvent): string {
  switch (event.eventType) {
    case "host_reboot_detected":
      return "OS Uptime低下を検知";
    case "agent_version_changed":
      return `Agent ${event.fromValue ?? "不明"} → ${event.toValue ?? "不明"}`;
    case "heartbeat_gap_detected":
      return `Heartbeat gap ${event.numericValue ?? 0}秒`;
  }
}

function eventByEntity(events: MonitoringEvent[]): Map<string, MonitoringEvent[]> {
  const grouped = new Map<string, MonitoringEvent[]>();
  for (const event of events) {
    const key = entityKey(event.hostId, event.containerName);
    const current = grouped.get(key) ?? [];
    current.push(event);
    grouped.set(key, current);
  }
  for (const current of grouped.values()) {
    current.sort(
      (left, right) =>
        Date.parse(left.occurredAt) - Date.parse(right.occurredAt) ||
        left.id - right.id,
    );
  }
  return grouped;
}

function mergeUniqueEvents(
  contextEvents: MonitoringEvent[],
  rangeEvents: MonitoringEvent[],
): MonitoringEvent[] {
  const byId = new Map<number, MonitoringEvent>();
  for (const event of contextEvents) byId.set(event.id, event);
  for (const event of rangeEvents) byId.set(event.id, event);
  return [...byId.values()];
}

function deriveOpenSignals(events: MonitoringEvent[]): Map<SignalName, OpenSignal> {
  const signals = new Map<SignalName, OpenSignal>();
  let expectedState: MonitoringEvent["expectedState"] | undefined;
  let hasExpectedState = false;

  for (const event of events) {
    if (hasExpectedState && event.expectedState !== expectedState) {
      signals.clear();
    }
    expectedState = event.expectedState;
    hasExpectedState = true;

    const signal = signalName(event);
    if (!signal) continue;

    const startSeverity = incidentSeverity(event.severity);
    if (startSeverity) {
      const open = signals.get(signal);
      if (open) {
        open.severity = maxSeverity(open.severity, startSeverity);
      } else {
        signals.set(signal, {
          startedAt: event.occurredAt,
          severity: startSeverity,
          startEvent: event,
        });
      }
      continue;
    }

    if (resolvesSignal(event)) {
      signals.delete(signal);
    }
  }

  return signals;
}

function currentStateIsIncident(container: ContainerOverview): boolean {
  switch (container.expectedState) {
    case "running":
      return [
        "created",
        "paused",
        "restarting",
        "removing",
        "exited",
        "dead",
        "unknown",
        "not_found",
      ].includes(container.state);
    case "stopped":
      return container.state !== "exited" && container.state !== "created";
    case "absent":
      return container.state !== "not_found";
    default:
      return container.state !== "running";
  }
}

function currentHealthIsIncident(container: ContainerOverview): boolean {
  if (container.expectedState === "stopped" || container.expectedState === "absent") {
    return false;
  }
  if (container.expectedState === "running") {
    return ["unhealthy", "starting", "unknown"].includes(container.health);
  }
  return container.health === "unhealthy" || container.health === "starting";
}

function fallbackSeverity(
  status: ContainerStatus | HostOverview["status"],
): IncidentSeverity {
  return status === "stale" ? "warning" : "critical";
}

function durationSeconds(startedAt: string | null, endedAt: string): number | null {
  if (!startedAt) return null;
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return Math.floor((end - start) / 1_000);
}

function containerDetailHref(
  serverId: string,
  containerName: string,
  range: IncidentRange,
): string {
  return `/containers/${encodeURIComponent(serverId)}/${encodeURIComponent(containerName)}?range=${range}`;
}

function containerEventsHref(
  serverId: string,
  containerName: string,
  range: IncidentRange,
): string {
  return `/events?range=${range}&target=${encodeURIComponent(`${serverId}/${containerName}`)}`;
}

function hostDetailHref(serverId: string, range: IncidentRange): string {
  return `/hosts/${encodeURIComponent(serverId)}?range=${range}`;
}

function deriveActiveContainerIncidents(
  snapshot: MonitoringSnapshot,
  groupedEvents: Map<string, MonitoringEvent[]>,
  range: IncidentRange,
): ActiveIncident[] {
  const hostById = new Map(snapshot.hosts.map((host) => [host.id, host]));
  const active: ActiveIncident[] = [];

  for (const container of snapshot.containers) {
    if (
      !ACTIVE_CONTAINER_STATUSES.has(
        container.status as "error" | "stale" | "offline",
      ) ||
      container.maintenanceActive
    ) {
      continue;
    }

    const host = hostById.get(container.hostId);
    if (!host) continue;

    const events = groupedEvents.get(entityKey(container.hostId, container.name)) ?? [];
    const signals = deriveOpenSignals(events);
    const candidates: OpenSignal[] = [];

    if (currentStateIsIncident(container)) {
      const stateSignal = signals.get("state");
      if (stateSignal?.startEvent.expectedState === container.expectedState) {
        candidates.push(stateSignal);
      }
    }
    if (currentHealthIsIncident(container)) {
      const healthSignal = signals.get("health");
      if (healthSignal?.startEvent.expectedState === container.expectedState) {
        candidates.push(healthSignal);
      }
    }
    if (container.oomKilled) {
      const oomEvent = [...events]
        .reverse()
        .find(
          (event) =>
            event.eventType === "oom_killed" && event.severity === "critical",
        );
      if (oomEvent) {
        candidates.push({
          startedAt: oomEvent.occurredAt,
          severity: "critical",
          startEvent: oomEvent,
        });
      }
    }

    candidates.sort(
      (left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt),
    );
    const first = candidates[0] ?? null;
    let severity = fallbackSeverity(container.status);
    if (first) {
      severity = candidates.reduce<IncidentSeverity>(
        (current, candidate) => maxSeverity(current, candidate.severity),
        first.severity,
      );
    }

    const startedAt = first?.startedAt ?? null;
    const latestEvent = [...events]
      .reverse()
      .find(
        (event) =>
          !startedAt || Date.parse(event.occurredAt) >= Date.parse(startedAt),
      ) ?? null;
    const relatedEventCount = startedAt
      ? events.filter(
          (event) => Date.parse(event.occurredAt) >= Date.parse(startedAt),
        ).length
      : events.length;

    active.push({
      id: `active-container:${container.hostId}:${container.name}`,
      entityType: "container",
      severity,
      hostId: container.hostId,
      serverId: host.serverId,
      hostDisplayName: host.displayName,
      containerName: container.name,
      currentStatus: container.status as "error" | "stale" | "offline",
      startedAt,
      durationSeconds: durationSeconds(startedAt, snapshot.generatedAt),
      startReason: first
        ? eventTransition(first.startEvent)
        : "開始Transitionを監視イベントから特定できません",
      latestTransitionAt: latestEvent?.occurredAt ?? null,
      latestTransition: latestEvent ? eventTransition(latestEvent) : null,
      relatedEventCount,
      exactStart: first !== null,
      detailHref: containerDetailHref(host.serverId, container.name, range),
      eventsHref: containerEventsHref(host.serverId, container.name, range),
    });
  }

  return active;
}

function deriveActiveHostIncidents(
  snapshot: MonitoringSnapshot,
  hostSummaries: Map<string, HostEventSummary>,
  range: IncidentRange,
): ActiveIncident[] {
  const active: ActiveIncident[] = [];

  for (const host of snapshot.hosts) {
    if (host.status !== "stale" && host.status !== "offline") continue;

    // Issue #274: 従来は30日分の全行から最新イベントと件数を導出していたが、
    // 集計 RPC の最新イベント・総件数で同一の結果になる。
    const summary = hostSummaries.get(entityKey(host.id));
    const latestEvent = summary?.latestEvent ?? null;
    active.push({
      id: `active-host:${host.id}`,
      entityType: "host",
      severity: fallbackSeverity(host.status),
      hostId: host.id,
      serverId: host.serverId,
      hostDisplayName: host.displayName,
      containerName: null,
      currentStatus: host.status,
      startedAt: null,
      durationSeconds: null,
      startReason: "Heartbeat停止中の開始時刻は復旧後まで確定しません",
      latestTransitionAt: latestEvent?.occurredAt ?? null,
      latestTransition: latestEvent ? hostEventTransition(latestEvent) : null,
      relatedEventCount: summary?.eventCount ?? 0,
      exactStart: false,
      detailHref: hostDetailHref(host.serverId, range),
      eventsHref: hostDetailHref(host.serverId, range),
    });
  }

  return active;
}

function deriveRecoveredContainerIncidents(
  events: MonitoringEvent[],
  rangeStart: number,
  range: IncidentRange,
): RecoveredIncident[] {
  const grouped = eventByEntity(events);
  const recovered: RecoveredIncident[] = [];

  for (const entityEvents of grouped.values()) {
    const activeSignals = new Set<SignalName>();
    let episode: OpenEpisode | null = null;
    let expectedState: MonitoringEvent["expectedState"] | undefined;
    let hasExpectedState = false;

    for (const event of entityEvents) {
      if (hasExpectedState && event.expectedState !== expectedState) {
        activeSignals.clear();
        episode = null;
      }
      expectedState = event.expectedState;
      hasExpectedState = true;

      const signal = signalName(event);
      if (!signal) continue;
      const startSeverity = incidentSeverity(event.severity);

      if (startSeverity) {
        activeSignals.add(signal);
        if (!episode) {
          episode = {
            startedAt: event.occurredAt,
            severity: startSeverity,
            startEvent: event,
            eventCount: 1,
          };
        } else {
          episode.severity = maxSeverity(episode.severity, startSeverity);
          episode.eventCount += 1;
        }
        continue;
      }

      if (!resolvesSignal(event) || !activeSignals.has(signal) || !episode) {
        continue;
      }

      activeSignals.delete(signal);
      episode.eventCount += 1;
      if (activeSignals.size > 0) continue;

      const start = Date.parse(episode.startedAt);
      const recoveredAt = Date.parse(event.occurredAt);
      if (
        Number.isFinite(start) &&
        Number.isFinite(recoveredAt) &&
        recoveredAt >= start &&
        recoveredAt >= rangeStart
      ) {
        recovered.push({
          id: `recovered-container:${episode.startEvent.id}:${event.id}`,
          entityType: "container",
          severity: episode.severity,
          hostId: event.hostId,
          serverId: event.serverId,
          hostDisplayName: event.hostDisplayName,
          containerName: event.containerName,
          startedAt: episode.startedAt,
          recoveredAt: event.occurredAt,
          durationSeconds: Math.floor((recoveredAt - start) / 1_000),
          startReason: eventTransition(episode.startEvent),
          recoveryReason: eventTransition(event),
          relatedEventCount: episode.eventCount,
          detailHref: containerDetailHref(
            event.serverId,
            event.containerName,
            range,
          ),
          eventsHref: containerEventsHref(
            event.serverId,
            event.containerName,
            range,
          ),
        });
      }
      episode = null;
    }
  }

  return recovered;
}

function deriveRecoveredHostGaps(
  events: HostMonitoringEvent[],
  rangeStart: number,
  range: IncidentRange,
): RecoveredIncident[] {
  return events.flatMap((event): RecoveredIncident[] => {
    if (
      event.eventType !== "heartbeat_gap_detected" ||
      event.numericValue === null ||
      event.numericValue <= HOST_STALE_AFTER_SECONDS ||
      Date.parse(event.occurredAt) < rangeStart
    ) {
      return [];
    }

    const recoveredAt = Date.parse(event.occurredAt);
    if (!Number.isFinite(recoveredAt)) return [];
    const incidentDuration = event.numericValue - HOST_STALE_AFTER_SECONDS;
    const startedAt = new Date(
      recoveredAt - incidentDuration * 1_000,
    ).toISOString();

    return [
      {
        id: `recovered-host-gap:${event.id}`,
        entityType: "host",
        severity:
          event.numericValue > HOST_OFFLINE_AFTER_SECONDS ? "critical" : "warning",
        hostId: event.hostId,
        serverId: event.serverId,
        hostDisplayName: event.hostDisplayName,
        containerName: null,
        startedAt,
        recoveredAt: event.occurredAt,
        durationSeconds: incidentDuration,
        startReason: `Heartbeat ageが${HOST_STALE_AFTER_SECONDS}秒を超え更新遅延`,
        recoveryReason: "Heartbeat受信を再開",
        relatedEventCount: 1,
        detailHref: hostDetailHref(event.serverId, range),
        eventsHref: hostDetailHref(event.serverId, range),
      },
    ];
  });
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? null;
  const left = sorted[middle - 1];
  const right = sorted[middle];
  return left === undefined || right === undefined
    ? null
    : Math.floor((left + right) / 2);
}

export async function getIncidentCenterSnapshot(
  range: IncidentRange,
): Promise<IncidentCenterSnapshot> {
  const snapshot = await getMonitoringSnapshot();
  const contextBoundary = new Date(
    Date.parse(snapshot.generatedAt) - INCIDENT_CONTEXT_HOURS * 3_600_000,
  ).toISOString();

  // Issue #274: Host監視イベントの30日分全件取得をやめ、ホスト別集計
  // (30日分＋表示 range 分) と gap 専用 RPC に切り替えた。導出ロジックと
  // 表示は従来どおり (復旧済み gap は gap 行だけから導出できる)。
  // Issue #283: gap の導出 (deriveRecoveredHostGaps) は表示 range の
  // 開始時刻以降の行しか使わないため、取得も表示 range に連動させた
  // (従来は表示によらず30日分を取得していた)。
  const [
    containerEvents,
    containerContext,
    hostSummary30d,
    hostSummaryForRange,
    hostGapEvents,
  ] = await Promise.all([
    getMonitoringEvents({ range: "30d" }),
    getMonitoringIncidentContext(contextBoundary),
    getHostMonitoringSummary("30d"),
    range === "30d"
      ? Promise.resolve<HostEventSummary[] | null>(null)
      : getHostMonitoringSummary(range),
    getHostMonitoringGapEvents(range),
  ]);
  const incidentContainerEvents = mergeUniqueEvents(
    containerContext,
    containerEvents,
  );

  const rangeStart =
    Date.parse(snapshot.generatedAt) -
    INCIDENT_RANGE_CONFIG[range].hours * 3_600_000;
  const groupedContainerEvents = eventByEntity(incidentContainerEvents);
  const hostSummaries = new Map(
    hostSummary30d.map((summary) => [entityKey(summary.hostId), summary]),
  );

  const active = [
    ...deriveActiveHostIncidents(snapshot, hostSummaries, range),
    ...deriveActiveContainerIncidents(
      snapshot,
      groupedContainerEvents,
      range,
    ),
  ].sort((left, right) => {
    const severityDiff = severityRank(right.severity) - severityRank(left.severity);
    if (severityDiff !== 0) return severityDiff;
    const leftStart = left.startedAt
      ? Date.parse(left.startedAt)
      : Number.POSITIVE_INFINITY;
    const rightStart = right.startedAt
      ? Date.parse(right.startedAt)
      : Number.POSITIVE_INFINITY;
    return leftStart - rightStart;
  });

  const recovered = [
    ...deriveRecoveredContainerIncidents(
      incidentContainerEvents,
      rangeStart,
      range,
    ),
    ...deriveRecoveredHostGaps(hostGapEvents, rangeStart, range),
  ].sort(
    (left, right) => Date.parse(right.recoveredAt) - Date.parse(left.recoveredAt),
  );

  const containerEventsInRange = containerEvents.filter(
    (event) => Date.parse(event.occurredAt) >= rangeStart,
  );
  const criticalEventCount = containerEventsInRange.filter(
    (event) => event.severity === "critical",
  ).length;
  const hostWarningEventCount = (
    hostSummaryForRange ?? hostSummary30d
  ).reduce((total, summary) => total + summary.warningCount, 0);
  const warningEventCount =
    containerEventsInRange.filter((event) => event.severity === "warning").length +
    hostWarningEventCount;
  const recoveryDurations = recovered.map(
    (incident) => incident.durationSeconds,
  );
  const affectedEntities = new Set<string>();

  for (const incident of active) {
    affectedEntities.add(entityKey(incident.hostId, incident.containerName));
  }
  for (const incident of recovered) {
    affectedEntities.add(entityKey(incident.hostId, incident.containerName));
  }

  return {
    generatedAt: snapshot.generatedAt,
    range,
    active,
    recovered,
    summary: {
      activeCount: active.length,
      activeCriticalCount: active.filter(
        (incident) => incident.severity === "critical",
      ).length,
      activeWarningCount: active.filter(
        (incident) => incident.severity === "warning",
      ).length,
      recoveredCount: recovered.length,
      criticalEventCount,
      warningEventCount,
      exactRecoveryCount: recovered.length,
      medianRecoverySeconds: median(recoveryDurations),
      longestRecoverySeconds: recoveryDurations.length
        ? Math.max(...recoveryDurations)
        : null,
      affectedEntityCount: affectedEntities.size,
      latestRecoveredAt: recovered[0]?.recoveredAt ?? null,
    },
  };
}
