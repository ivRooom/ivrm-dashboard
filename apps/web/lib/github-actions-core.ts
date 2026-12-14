// CI / Deploy 可視化 (S1) の純粋ロジック。
// このモジュールは Node の型ストリップ実行で直接テストされるため、
// 相対 import を追加してはいけない (cloud-monitor-core 等の既存 core と同じ制約)。

export const CI_RUN_STATUSES = [
  "queued",
  "in_progress",
  "waiting",
  "pending",
  "requested",
  "completed",
] as const;
export type CiRunStatus = (typeof CI_RUN_STATUSES)[number];

export const CI_RUN_CONCLUSIONS = [
  "success",
  "failure",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "neutral",
  "stale",
  "startup_failure",
] as const;
export type CiRunConclusion = (typeof CI_RUN_CONCLUSIONS)[number];

export type CiWorkflowRun = {
  repo: string;
  id: number;
  name: string;
  status: CiRunStatus;
  conclusion: CiRunConclusion | null;
  branch: string | null;
  headSha: string | null;
  event: string;
  createdAt: string;
  updatedAt: string;
  runStartedAt: string | null;
  htmlUrl: string;
  runNumber: number;
  actorLogin: string | null;
};

export const CI_ACTIVE_STATUSES: readonly CiRunStatus[] = [
  "queued",
  "in_progress",
  "waiting",
  "pending",
  "requested",
];

export const CI_FAILURE_CONCLUSIONS: readonly CiRunConclusion[] = [
  "failure",
  "timed_out",
  "startup_failure",
];

export const CI_RECENT_FAILURE_WINDOW_MS = 24 * 3_600_000;

// installation repositories の取得に失敗した場合のフォールバック。
// org ivRooom の既知 repo (2026-12 時点の CI 計測対象 18 repo)。
export const CI_FALLBACK_REPOS: readonly string[] = [
  "Herta",
  "ivrm-ai",
  "ivrm-analytics",
  "ivrm-auth",
  "ivrm-contracts",
  "ivrm-dailytech-adventure",
  "ivrm-dashboard",
  "ivrm-devintel",
  "ivrm-help",
  "ivrm-infrastructure",
  "ivrm-mcmod",
  "ivrm-member-site",
  "ivrm-muse",
  "ivrm-platform",
  "ivrm-release",
  "ivrm-security-watch",
  "ivrm-status",
  "ivrm-web",
];

const REPO_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function isCiRepoName(value: unknown): value is string {
  return typeof value === "string" && REPO_NAME_PATTERN.test(value);
}

// Vercel 等の env では改行がリテラル "\n" で渡ることがあるため両形式を受ける。
export function normalizePem(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("\n")) return trimmed;
  return trimmed.replace(/\\n/g, "\n");
}

export function isPlausiblePem(value: string): boolean {
  return (
    value.includes("-----BEGIN") &&
    value.includes("PRIVATE KEY-----") &&
    value.includes("-----END") &&
    value.length >= 100 &&
    value.length <= 32_000
  );
}

export function base64UrlEncodeText(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

// GitHub App JWT のクレーム。exp - iat は GitHub の上限 (10分) 以内にする。
export function buildAppJwtClaims(
  appId: string,
  nowSeconds: number,
): { iss: string; iat: number; exp: number } {
  if (!/^\d{1,20}$/.test(appId)) throw new Error("invalid_app_id");
  const iat = Math.trunc(nowSeconds) - 60;
  return { iss: appId, iat, exp: iat + 600 };
}

export function buildAppJwtSigningInput(appId: string, nowSeconds: number): string {
  const header = base64UrlEncodeText(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncodeText(JSON.stringify(buildAppJwtClaims(appId, nowSeconds)));
  return `${header}.${payload}`;
}

function objectRow(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid_actions_payload");
  }
  return value as Record<string, unknown>;
}

function timestamp(value: unknown): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new Error("invalid_actions_payload");
  }
  return value;
}

function nullableTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return timestamp(value);
}

// head_sha は S3 の着地表示で使う。欠落・形式不正でも run 自体は表示できるため、
// 他フィールドと違い厳格にせず 40桁 hex のときだけ採用する。
function commitShaOrNull(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value) ? value : null;
}

function parseRun(value: unknown, repo: string): CiWorkflowRun {
  const row = objectRow(value);
  if (!Number.isInteger(row.id) || (row.id as number) < 1) {
    throw new Error("invalid_actions_payload");
  }
  if (typeof row.name !== "string" || row.name.length < 1 || row.name.length > 256) {
    throw new Error("invalid_actions_payload");
  }
  if (!CI_RUN_STATUSES.includes(row.status as CiRunStatus)) {
    throw new Error("invalid_actions_payload");
  }
  if (
    row.conclusion !== null &&
    row.conclusion !== undefined &&
    !CI_RUN_CONCLUSIONS.includes(row.conclusion as CiRunConclusion)
  ) {
    throw new Error("invalid_actions_payload");
  }
  if (
    row.head_branch !== null &&
    row.head_branch !== undefined &&
    (typeof row.head_branch !== "string" || row.head_branch.length > 256)
  ) {
    throw new Error("invalid_actions_payload");
  }
  if (typeof row.event !== "string" || row.event.length < 1 || row.event.length > 64) {
    throw new Error("invalid_actions_payload");
  }
  if (
    typeof row.html_url !== "string" ||
    !row.html_url.startsWith("https://github.com/") ||
    row.html_url.length > 512
  ) {
    throw new Error("invalid_actions_payload");
  }
  if (!Number.isInteger(row.run_number) || (row.run_number as number) < 1) {
    throw new Error("invalid_actions_payload");
  }
  let actorLogin: string | null = null;
  if (row.actor !== null && row.actor !== undefined) {
    const actor = objectRow(row.actor);
    if (typeof actor.login !== "string" || actor.login.length < 1 || actor.login.length > 64) {
      throw new Error("invalid_actions_payload");
    }
    actorLogin = actor.login;
  }
  return {
    repo,
    id: row.id as number,
    name: row.name,
    status: row.status as CiRunStatus,
    conclusion: (row.conclusion ?? null) as CiRunConclusion | null,
    branch: (row.head_branch ?? null) as string | null,
    headSha: commitShaOrNull(row.head_sha),
    event: row.event,
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
    runStartedAt: nullableTimestamp(row.run_started_at),
    htmlUrl: row.html_url,
    runNumber: row.run_number as number,
    actorLogin,
  };
}

// GET /repos/{owner}/{repo}/actions/runs の応答を正規化する。
// 1件でも形式が崩れていれば repo 単位で取得失敗として扱う (捏造しない)。
export function parseWorkflowRuns(payload: unknown, repo: string): CiWorkflowRun[] {
  if (!isCiRepoName(repo)) throw new Error("invalid_actions_payload");
  const row = objectRow(payload);
  if (!Number.isInteger(row.total_count) || (row.total_count as number) < 0) {
    throw new Error("invalid_actions_payload");
  }
  if (!Array.isArray(row.workflow_runs) || row.workflow_runs.length > 200) {
    throw new Error("invalid_actions_payload");
  }
  return row.workflow_runs.map((item) => parseRun(item, repo));
}

export function mergeRuns(...lists: readonly CiWorkflowRun[][]): CiWorkflowRun[] {
  const byKey = new Map<string, CiWorkflowRun>();
  for (const list of lists) {
    for (const run of list) {
      byKey.set(`${run.repo}#${run.id}`, run);
    }
  }
  return [...byKey.values()];
}

export function selectActiveRuns(runs: readonly CiWorkflowRun[]): CiWorkflowRun[] {
  return runs
    .filter((run) => CI_ACTIVE_STATUSES.includes(run.status))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

export function selectRecentFailures(
  runs: readonly CiWorkflowRun[],
  now = Date.now(),
  windowMs = CI_RECENT_FAILURE_WINDOW_MS,
): CiWorkflowRun[] {
  return runs
    .filter(
      (run) =>
        run.status === "completed" &&
        run.conclusion !== null &&
        CI_FAILURE_CONCLUSIONS.includes(run.conclusion) &&
        now - Date.parse(run.updatedAt) <= windowMs &&
        Date.parse(run.updatedAt) <= now + 60_000,
    )
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}
