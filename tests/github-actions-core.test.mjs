import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAppJwtClaims,
  buildAppJwtSigningInput,
  isPlausiblePem,
  mergeRuns,
  normalizePem,
  parseWorkflowRuns,
  selectActiveRuns,
  selectRecentFailures,
} from "../apps/web/lib/github-actions-core.ts";

const now = Date.parse("2026-12-13T01:00:00Z");

function run(overrides = {}) {
  return {
    id: 101,
    name: "CI",
    status: "in_progress",
    conclusion: null,
    head_branch: "main",
    event: "push",
    created_at: "2026-12-13T00:30:00Z",
    updated_at: "2026-12-13T00:45:00Z",
    run_started_at: "2026-12-13T00:31:00Z",
    html_url: "https://github.com/ivRooom/ivrm-web/actions/runs/101",
    run_number: 42,
    actor: { login: "mizzz-ivr" },
    ...overrides,
  };
}

function payload(runs) {
  return { total_count: runs.length, workflow_runs: runs };
}

test("parses a bounded workflow run without provider extras leaking in", () => {
  const runs = parseWorkflowRuns(payload([run({ extra_field: "ignored" })]), "ivrm-web");
  assert.equal(runs.length, 1);
  assert.equal(runs[0].repo, "ivrm-web");
  assert.equal(runs[0].status, "in_progress");
  assert.equal(runs[0].actorLogin, "mizzz-ivr");
  assert.equal("extra_field" in runs[0], false);
});

test("rejects malformed envelopes and runs", () => {
  for (const bad of [
    null,
    [],
    { workflow_runs: [] },
    { total_count: -1, workflow_runs: [] },
    payload([run({ status: "exploded" })]),
    payload([run({ conclusion: "mystery" })]),
    payload([run({ html_url: "https://example.com/evil" })]),
    payload([run({ created_at: "not-a-date" })]),
    payload([run({ id: 0 })]),
  ]) {
    assert.throws(() => parseWorkflowRuns(bad, "ivrm-web"));
  }
  assert.throws(() => parseWorkflowRuns(payload([]), "../evil"));
});

test("selects active runs oldest first and merges duplicates", () => {
  const older = run({ id: 1, status: "queued", created_at: "2026-12-13T00:00:00Z" });
  const newer = run({ id: 2, status: "in_progress", created_at: "2026-12-13T00:20:00Z" });
  const done = run({ id: 3, status: "completed", conclusion: "success" });
  const parsed = parseWorkflowRuns(payload([newer, done, older]), "ivrm-web");
  const merged = mergeRuns(parsed, parseWorkflowRuns(payload([older]), "ivrm-web"));
  assert.equal(merged.length, 3);
  assert.deepEqual(
    selectActiveRuns(merged).map((item) => item.id),
    [1, 2],
  );
});

test("selects only failure conclusions inside the 24h window", () => {
  const recentFailure = run({
    id: 11,
    status: "completed",
    conclusion: "failure",
    updated_at: "2026-12-12T20:00:00Z",
  });
  const oldFailure = run({
    id: 12,
    status: "completed",
    conclusion: "timed_out",
    updated_at: "2026-12-11T20:00:00Z",
  });
  const cancelled = run({
    id: 13,
    status: "completed",
    conclusion: "cancelled",
    updated_at: "2026-12-13T00:00:00Z",
  });
  const parsed = parseWorkflowRuns(payload([recentFailure, oldFailure, cancelled]), "ivrm-web");
  assert.deepEqual(
    selectRecentFailures(parsed, now).map((item) => item.id),
    [11],
  );
});

test("normalizes PEM values from env storage forms", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----";
  assert.equal(normalizePem(pem), pem);
  assert.equal(normalizePem("-----BEGIN PRIVATE KEY-----\\nABC\\n-----END PRIVATE KEY-----"), pem);
  assert.equal(isPlausiblePem(pem), false); // too short: still rejected as config
  assert.equal(isPlausiblePem(`${pem}\n${"A".repeat(120)}`), true);
  assert.equal(isPlausiblePem("not a pem"), false);
});

test("builds GitHub App JWT claims within the 10 minute limit", () => {
  const claims = buildAppJwtClaims("6184018", now / 1000);
  assert.equal(claims.iss, "6184018");
  assert.equal(claims.exp - claims.iat, 600);
  assert.ok(claims.iat < now / 1000);
  const input = buildAppJwtSigningInput("6184018", now / 1000);
  const [header, body] = input.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString("utf8")), {
    alg: "RS256",
    typ: "JWT",
  });
  assert.equal(JSON.parse(Buffer.from(body, "base64url").toString("utf8")).iss, "6184018");
  assert.throws(() => buildAppJwtClaims("not-a-number", now / 1000));
});
