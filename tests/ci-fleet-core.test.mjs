import assert from "node:assert/strict";
import test from "node:test";
import {
  CI_FLEET_SERVER_ID,
  fleetSnapshotFreshness,
  parseFleetSnapshotValue,
  parseStoredFleetSnapshot,
} from "../apps/web/lib/ci-fleet-core.ts";

function envelope(overrides = {}) {
  return {
    kind: "ci-fleet-v1",
    serverId: CI_FLEET_SERVER_ID,
    sentAt: "2026-12-14T00:00:00Z",
    buildQueue: { messages: 3, oldestAgeSeconds: 125 },
    dlq: { messages: 0 },
    runningInstances: 2,
    ...overrides,
  };
}

test("parses a valid fleet envelope", () => {
  const parsed = parseFleetSnapshotValue(envelope());
  assert.deepEqual(parsed, {
    serverId: CI_FLEET_SERVER_ID,
    sentAt: "2026-12-14T00:00:00Z",
    buildQueueMessages: 3,
    buildQueueOldestAgeSeconds: 125,
    dlqMessages: 0,
    runningInstances: 2,
  });
});

test("accepts an empty queue with null oldest age and a busy queue without a metric", () => {
  const empty = parseFleetSnapshotValue(
    envelope({ buildQueue: { messages: 0, oldestAgeSeconds: null } }),
  );
  assert.equal(empty.buildQueueOldestAgeSeconds, null);
  const noMetric = parseFleetSnapshotValue(
    envelope({ buildQueue: { messages: 5, oldestAgeSeconds: null } }),
  );
  assert.equal(noMetric.buildQueueMessages, 5);
  assert.equal(noMetric.buildQueueOldestAgeSeconds, null);
});

test("rejects malformed fleet envelopes", () => {
  for (const bad of [
    null,
    [],
    envelope({ kind: "ci-fleet-v2" }),
    envelope({ serverId: "aws-app-01" }),
    envelope({ sentAt: "not-a-date" }),
    envelope({ buildQueue: { messages: 0, oldestAgeSeconds: 10 } }),
    envelope({ buildQueue: { messages: -1, oldestAgeSeconds: null } }),
    envelope({ buildQueue: { messages: 1.5, oldestAgeSeconds: null } }),
    envelope({ dlq: { messages: 100_001 } }),
    envelope({ runningInstances: 1_001 }),
    envelope({ buildQueue: null }),
  ]) {
    assert.equal(parseFleetSnapshotValue(bad), null);
  }
});

test("parses a stored PostgREST row and rejects broken rows", () => {
  const row = {
    server_id: CI_FLEET_SERVER_ID,
    sent_at: "2026-12-14T00:00:00Z",
    received_at: "2026-12-14T00:00:05Z",
    build_queue_messages: 0,
    build_queue_oldest_age_seconds: null,
    dlq_messages: 4,
    running_instances: 0,
  };
  assert.deepEqual(parseStoredFleetSnapshot(row), {
    serverId: CI_FLEET_SERVER_ID,
    sentAt: "2026-12-14T00:00:00Z",
    receivedAt: "2026-12-14T00:00:05Z",
    buildQueueMessages: 0,
    buildQueueOldestAgeSeconds: null,
    dlqMessages: 4,
    runningInstances: 0,
  });
  assert.equal(parseStoredFleetSnapshot({ ...row, server_id: "other" }), null);
  assert.equal(parseStoredFleetSnapshot({ ...row, dlq_messages: -1 }), null);
  assert.equal(parseStoredFleetSnapshot({ ...row, received_at: "junk" }), null);
  assert.equal(parseStoredFleetSnapshot(null), null);
});

test("freshness: fresh within 5 minutes, unknown when stale or too far in the future", () => {
  const now = Date.parse("2026-12-14T00:10:00Z");
  assert.equal(fleetSnapshotFreshness("2026-12-14T00:05:01Z", now), "fresh");
  assert.equal(fleetSnapshotFreshness("2026-12-14T00:05:00Z", now), "fresh");
  assert.equal(fleetSnapshotFreshness("2026-12-14T00:04:59Z", now), "unknown");
  assert.equal(fleetSnapshotFreshness("2026-12-14T00:10:30Z", now), "fresh");
  assert.equal(fleetSnapshotFreshness("2026-12-14T00:11:01Z", now), "unknown");
  assert.equal(fleetSnapshotFreshness(null, now), "unknown");
  assert.equal(fleetSnapshotFreshness("not-a-date", now), "unknown");
});
