import assert from "node:assert/strict";
import test from "node:test";
import {
  CI_DEPLOY_SERVER_ID,
  deploySnapshotFreshness,
  parseDeploySnapshotValue,
  parseStoredDeploySnapshot,
} from "../apps/web/lib/ci-deploy-core.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "0123456789abcdef0123456789abcdef01234567";

function envelope(overrides = {}) {
  return {
    kind: "ci-deploy-v1",
    serverId: CI_DEPLOY_SERVER_ID,
    sentAt: "2026-12-14T00:00:00Z",
    services: [
      { service: "api", imageSha: SHA_A },
      { service: "admin", imageSha: null },
      { service: "release", imageSha: SHA_B },
    ],
    ...overrides,
  };
}

test("parses a valid deploy envelope", () => {
  const parsed = parseDeploySnapshotValue(envelope());
  assert.deepEqual(parsed, {
    serverId: CI_DEPLOY_SERVER_ID,
    sentAt: "2026-12-14T00:00:00Z",
    services: [
      { service: "api", imageSha: SHA_A },
      { service: "admin", imageSha: null },
      { service: "release", imageSha: SHA_B },
    ],
  });
});

test("rejects malformed deploy envelopes", () => {
  for (const bad of [
    null,
    [],
    envelope({ kind: "ci-deploy-v2" }),
    envelope({ serverId: "aws-app-01" }),
    envelope({ sentAt: "not-a-date" }),
    envelope({ services: [] }),
    envelope({ services: "api" }),
    envelope({ services: [{ service: "edge", imageSha: SHA_A }] }),
    envelope({ services: [{ service: "api", imageSha: "abc" }] }),
    envelope({ services: [{ service: "api", imageSha: "A".repeat(40) }] }),
    envelope({ services: [{ service: "api" }] }),
    envelope({ services: [{ service: "api", imageSha: SHA_A, extra: 1 }] }),
    envelope({
      services: [
        { service: "api", imageSha: SHA_A },
        { service: "api", imageSha: SHA_B },
      ],
    }),
    envelope({
      services: Array.from({ length: 17 }, (_, i) => ({
        service: "api",
        imageSha: null,
        i,
      })),
    }),
  ]) {
    assert.equal(parseDeploySnapshotValue(bad), null);
  }
});

test("parses a stored PostgREST row and rejects broken rows", () => {
  const row = {
    server_id: CI_DEPLOY_SERVER_ID,
    sent_at: "2026-12-14T00:00:00Z",
    received_at: "2026-12-14T00:00:05Z",
    services: [{ service: "home", imageSha: SHA_B }],
  };
  assert.deepEqual(parseStoredDeploySnapshot(row), {
    serverId: CI_DEPLOY_SERVER_ID,
    sentAt: "2026-12-14T00:00:00Z",
    receivedAt: "2026-12-14T00:00:05Z",
    services: [{ service: "home", imageSha: SHA_B }],
  });
  assert.equal(parseStoredDeploySnapshot({ ...row, server_id: "other" }), null);
  assert.equal(parseStoredDeploySnapshot({ ...row, services: [] }), null);
  assert.equal(parseStoredDeploySnapshot({ ...row, received_at: "junk" }), null);
  assert.equal(parseStoredDeploySnapshot(null), null);
});

test("freshness: fresh within 5 minutes, unknown when stale or too far in the future", () => {
  const now = Date.parse("2026-12-14T00:10:00Z");
  assert.equal(deploySnapshotFreshness("2026-12-14T00:05:00Z", now), "fresh");
  assert.equal(deploySnapshotFreshness("2026-12-14T00:04:59Z", now), "unknown");
  assert.equal(deploySnapshotFreshness("2026-12-14T00:10:30Z", now), "fresh");
  assert.equal(deploySnapshotFreshness("2026-12-14T00:11:01Z", now), "unknown");
  assert.equal(deploySnapshotFreshness(null, now), "unknown");
  assert.equal(deploySnapshotFreshness("not-a-date", now), "unknown");
});
