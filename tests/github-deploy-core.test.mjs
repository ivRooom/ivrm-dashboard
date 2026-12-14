import assert from "node:assert/strict";
import test from "node:test";
import {
  DEPLOY_COMPONENTS,
  DEPLOY_WORKFLOWS,
  deployRunState,
  isCommitSha,
  landingState,
  parseRepoMainSha,
  selectDeployRuns,
} from "../apps/web/lib/github-deploy-core.ts";
import { parseWorkflowRuns } from "../apps/web/lib/github-actions-core.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

test("deploy targets cover the Issue #256 workflows and components", () => {
  assert.deepEqual(
    DEPLOY_WORKFLOWS.map((target) => `${target.repo}:${target.workflowFile}`),
    [
      "ivrm-web:aws-api-runtime.yml",
      "ivrm-web:aws-admin-runtime.yml",
      "ivrm-web:aws-member-runtime.yml",
      "ivrm-web:aws-home-runtime.yml",
      "ivrm-web:aws-mail-web-runtime.yml",
      "ivrm-web:aws-contact-runtime.yml",
      "ivrm-web:aws-home-edge.yml",
      "Herta:deploy-production.yml",
      "ivrm-release:aws-release-runtime.yml",
      "ivrm-auth:aws-auth-runtime.yml",
    ],
  );
  // 着地対象は app-01 上のコンポーネントのみ (Edge と Herta は対象外)。
  assert.deepEqual(
    DEPLOY_COMPONENTS.map((component) => component.key),
    ["api", "admin", "member", "home", "mail-web", "contact", "release", "auth"],
  );
});

test("parseRepoMainSha reads the branch HEAD and rejects broken payloads", () => {
  assert.equal(parseRepoMainSha({ commit: { sha: SHA_A } }), SHA_A);
  assert.throws(() => parseRepoMainSha(null));
  assert.throws(() => parseRepoMainSha({}));
  assert.throws(() => parseRepoMainSha({ commit: { sha: "abc" } }));
  assert.throws(() => parseRepoMainSha({ commit: null }));
});

test("isCommitSha accepts only lowercase 40-hex", () => {
  assert.equal(isCommitSha(SHA_B.replaceAll("b", "0")), true);
  assert.equal(isCommitSha("A".repeat(40)), false);
  assert.equal(isCommitSha("a".repeat(39)), false);
  assert.equal(isCommitSha(null), false);
});

function run(overrides = {}) {
  return {
    id: 1,
    status: "completed",
    conclusion: "success",
    headSha: SHA_A,
    createdAt: "2026-12-14T00:00:00Z",
    ...overrides,
  };
}

test("deployRunState maps to dispatching / success / failure / other", () => {
  assert.equal(deployRunState(run({ status: "in_progress", conclusion: null })), "dispatching");
  assert.equal(deployRunState(run({ status: "queued", conclusion: null })), "dispatching");
  assert.equal(deployRunState(run({ status: "waiting", conclusion: null })), "dispatching");
  assert.equal(deployRunState(run()), "success");
  assert.equal(deployRunState(run({ conclusion: "failure" })), "failure");
  assert.equal(deployRunState(run({ conclusion: "timed_out" })), "failure");
  assert.equal(deployRunState(run({ conclusion: "startup_failure" })), "failure");
  assert.equal(deployRunState(run({ conclusion: "cancelled" })), "other");
  assert.equal(deployRunState(run({ conclusion: "skipped" })), "other");
  assert.equal(deployRunState(run({ conclusion: null })), "other");
});

test("selectDeployRuns prefers the latest run and the run for the main SHA", () => {
  const runs = [
    run({ id: 1, headSha: SHA_B, createdAt: "2026-12-14T03:00:00Z" }),
    run({ id: 2, headSha: SHA_A, createdAt: "2026-12-14T02:00:00Z" }),
    run({ id: 3, headSha: SHA_B, createdAt: "2026-12-14T01:00:00Z" }),
    run({ id: 4, headSha: SHA_B, createdAt: "2026-12-14T00:30:00Z" }),
  ];
  // main が SHA_A: 最新 (id 1) + main 向け (id 2) + 残りは新しい順で上限まで。
  assert.deepEqual(
    selectDeployRuns(runs, SHA_A).map((item) => item.id),
    [1, 2, 3],
  );
  // main が SHA_B: 最新がそのまま main 向けなので重複させない。
  assert.deepEqual(
    selectDeployRuns(runs, SHA_B).map((item) => item.id),
    [1, 3, 4],
  );
  // main SHA が取れていない場合は新しい順に上限まで。
  assert.deepEqual(
    selectDeployRuns(runs, null).map((item) => item.id),
    [1, 2, 3],
  );
  assert.deepEqual(selectDeployRuns([], SHA_A), []);
});

test("landingState compares the running image with main", () => {
  assert.equal(landingState(SHA_A, SHA_A), "landed");
  assert.equal(landingState(SHA_B, SHA_A), "not_landed");
  assert.equal(landingState(null, SHA_A), "unknown");
  assert.equal(landingState(SHA_A, null), "unknown");
  assert.equal(landingState(null, null), "unknown");
});

test("parseWorkflowRuns captures head_sha leniently (S3 additive field)", () => {
  const payload = {
    total_count: 2,
    workflow_runs: [
      {
        id: 10,
        name: "AWS API Runtime",
        status: "completed",
        conclusion: "success",
        head_branch: "main",
        head_sha: SHA_A,
        event: "workflow_dispatch",
        created_at: "2026-12-14T00:00:00Z",
        updated_at: "2026-12-14T00:10:00Z",
        run_started_at: "2026-12-14T00:00:10Z",
        html_url: "https://github.com/ivRooom/ivrm-web/actions/runs/10",
        run_number: 42,
        actor: { login: "mizzz-ivr" },
      },
      {
        id: 11,
        name: "AWS API Runtime",
        status: "in_progress",
        conclusion: null,
        head_branch: "main",
        event: "workflow_dispatch",
        created_at: "2026-12-14T01:00:00Z",
        updated_at: "2026-12-14T01:05:00Z",
        run_started_at: null,
        html_url: "https://github.com/ivRooom/ivrm-web/actions/runs/11",
        run_number: 43,
        actor: null,
      },
    ],
  };
  const runs = parseWorkflowRuns(payload, "ivrm-web");
  assert.equal(runs[0].headSha, SHA_A);
  // head_sha が無い run でも落とさず null になる。
  assert.equal(runs[1].headSha, null);
});
