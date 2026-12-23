import assert from "node:assert/strict";
import test from "node:test";
import {
  HEARTBEAT_GAP_THRESHOLD_SECONDS,
  HOST_MONITORING_CACHE_TTL_MS,
  TtlPromiseCache,
  isRealHeartbeatGapEvent,
  parseHostEventSummaryRows,
  summarizeHostEvents,
} from "../apps/web/lib/host-monitoring-summary-core.ts";

const HOST_ID = "123e4567-e89b-12d3-a456-426614174000";
const OTHER_HOST_ID = "123e4567-e89b-12d3-a456-426614174001";

function summaryRow(overrides = {}) {
  return {
    host_id: HOST_ID,
    server_id: "aws-app-01",
    host_display_name: "app-01",
    event_count: 3,
    warning_count: 2,
    latest_event_id: 42,
    latest_occurred_at: "2026-12-19T00:00:00Z",
    latest_event_type: "heartbeat_gap_detected",
    latest_severity: "warning",
    latest_from_value: null,
    latest_to_value: null,
    latest_numeric_value: 600,
    ...overrides,
  };
}

test("parses summary rows with a latest event", () => {
  assert.deepEqual(parseHostEventSummaryRows([summaryRow()]), [
    {
      hostId: HOST_ID,
      serverId: "aws-app-01",
      hostDisplayName: "app-01",
      eventCount: 3,
      warningCount: 2,
      latestEvent: {
        id: 42,
        occurredAt: "2026-12-19T00:00:00Z",
        eventType: "heartbeat_gap_detected",
        severity: "warning",
        fromValue: null,
        toValue: null,
        numericValue: 600,
      },
    },
  ]);
});

test("parses a host without events as zero counts and null latest event", () => {
  const parsed = parseHostEventSummaryRows([
    summaryRow({
      event_count: 0,
      warning_count: 0,
      latest_event_id: null,
      latest_occurred_at: null,
      latest_event_type: null,
      latest_severity: null,
      latest_from_value: null,
      latest_to_value: null,
      latest_numeric_value: null,
    }),
  ]);
  assert.equal(parsed?.[0]?.eventCount, 0);
  assert.equal(parsed?.[0]?.latestEvent, null);
});

test("accepts bigint counts delivered as strings", () => {
  const parsed = parseHostEventSummaryRows([
    summaryRow({ event_count: "3", warning_count: "2" }),
  ]);
  assert.equal(parsed?.[0]?.eventCount, 3);
  assert.equal(parsed?.[0]?.warningCount, 2);
});

test("rejects malformed summary payloads", () => {
  for (const bad of [
    null,
    {},
    [null],
    [summaryRow({ server_id: "192.0.2.1" })],
    [summaryRow({ host_display_name: 42 })],
    [summaryRow({ event_count: -1 })],
    [summaryRow({ event_count: 1.5 })],
    [summaryRow({ warning_count: 4 })],
    [summaryRow({ latest_event_id: null })],
    [summaryRow({ latest_occurred_at: "not-a-date" })],
    [summaryRow({ latest_event_type: "unknown_type" })],
    [summaryRow({ latest_severity: "critical" })],
    [summaryRow({ latest_numeric_value: -5 })],
  ]) {
    assert.equal(parseHostEventSummaryRows(bad), null);
  }
});

function event(overrides = {}) {
  return {
    id: 1,
    hostId: HOST_ID,
    serverId: "aws-app-01",
    hostDisplayName: "app-01",
    occurredAt: "2026-12-19T00:00:00Z",
    eventType: "heartbeat_gap_detected",
    severity: "warning",
    fromValue: null,
    toValue: null,
    numericValue: 600,
    ...overrides,
  };
}

test("summarizeHostEvents counts per host and keeps the first row as latest", () => {
  const summaries = summarizeHostEvents([
    event({ id: 3, occurredAt: "2026-12-19T02:00:00Z" }),
    event({
      id: 2,
      occurredAt: "2026-12-19T01:00:00Z",
      eventType: "agent_version_changed",
      severity: "info",
      numericValue: null,
    }),
    event({
      id: 9,
      hostId: OTHER_HOST_ID,
      serverId: "oci-mc-main",
      hostDisplayName: "mc-main",
      eventType: "host_reboot_detected",
    }),
    event({ id: 1, occurredAt: "2026-12-19T00:00:00Z" }),
  ]);

  assert.equal(summaries.length, 2);
  const app = summaries.find((summary) => summary.hostId === HOST_ID);
  assert.equal(app?.eventCount, 3);
  assert.equal(app?.warningCount, 2);
  assert.equal(app?.latestEvent?.id, 3);
  const mc = summaries.find((summary) => summary.hostId === OTHER_HOST_ID);
  assert.equal(mc?.eventCount, 1);
  assert.equal(mc?.warningCount, 1);
  assert.equal(mc?.latestEvent?.eventType, "host_reboot_detected");
});

test("summarizeHostEvents returns an empty array for no events", () => {
  assert.deepEqual(summarizeHostEvents([]), []);
});

test("TtlPromiseCache shares within TTL and expires at the boundary", async () => {
  const cache = new TtlPromiseCache(HOST_MONITORING_CACHE_TTL_MS);
  const value = Promise.resolve(1);
  cache.set("k", value, 1_000);
  assert.equal(cache.get("k", 1_000), value);
  assert.equal(cache.get("k", 1_000 + HOST_MONITORING_CACHE_TTL_MS - 1), value);
  assert.equal(cache.get("k", 1_000 + HOST_MONITORING_CACHE_TTL_MS), null);
  assert.equal(cache.get("missing", 1_000), null);
  assert.equal(await value, 1);
});

test("isRealHeartbeatGapEvent only accepts gaps over the generation threshold", () => {
  assert.equal(HEARTBEAT_GAP_THRESHOLD_SECONDS, 150);
  assert.equal(isRealHeartbeatGapEvent(event({ numericValue: 151 })), true);
  assert.equal(isRealHeartbeatGapEvent(event({ numericValue: 424_612 })), true);
  assert.equal(isRealHeartbeatGapEvent(event({ numericValue: 150 })), false);
  assert.equal(isRealHeartbeatGapEvent(event({ numericValue: 60 })), false);
  assert.equal(isRealHeartbeatGapEvent(event({ numericValue: null })), false);
  assert.equal(
    isRealHeartbeatGapEvent(
      event({ eventType: "host_reboot_detected", numericValue: 600 }),
    ),
    false,
  );
  assert.equal(
    isRealHeartbeatGapEvent(
      event({ eventType: "agent_version_changed", numericValue: 600 }),
    ),
    false,
  );
});

test("TtlPromiseCache deleteIfMatch only removes the same promise", async () => {
  const cache = new TtlPromiseCache(HOST_MONITORING_CACHE_TTL_MS);
  const first = Promise.resolve(1);
  const second = Promise.resolve(2);
  cache.set("k", first, 0);
  cache.set("k", second, 10);
  cache.deleteIfMatch("k", first);
  assert.equal(cache.get("k", 20), second);
  cache.deleteIfMatch("k", second);
  assert.equal(cache.get("k", 20), null);
  assert.equal(await first, 1);
  assert.equal(await second, 2);
});
