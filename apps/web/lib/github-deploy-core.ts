// CI / Deploy 可視化 (S3) の純粋ロジック: デプロイ対象 workflow の定義、
// dispatch run の選択と状態写像、本番イメージ SHA と main SHA の着地判定。
// このモジュールは Node の型ストリップ実行で直接テストされるため、
// 相対 import を追加してはいけない (github-actions-core 等の既存 core と同じ制約)。
// CiWorkflowRun の型は構造的に受け取る (import しない)。

export type DeployRunLike = {
  id: number;
  status: string;
  conclusion: string | null;
  headSha: string | null;
  createdAt: string;
};

export type DeployWorkflowTarget = {
  repo: string;
  workflowFile: string;
  label: string;
};

// Issue #256 の対象: Runtime 系 workflow の workflow_dispatch run を表示する。
export const DEPLOY_WORKFLOWS: readonly DeployWorkflowTarget[] = [
  { repo: "ivrm-web", workflowFile: "aws-api-runtime.yml", label: "API" },
  { repo: "ivrm-web", workflowFile: "aws-admin-runtime.yml", label: "Admin" },
  { repo: "ivrm-web", workflowFile: "aws-member-runtime.yml", label: "Member" },
  { repo: "ivrm-web", workflowFile: "aws-home-runtime.yml", label: "Home" },
  { repo: "ivrm-web", workflowFile: "aws-mail-web-runtime.yml", label: "Mail Web" },
  { repo: "ivrm-web", workflowFile: "aws-contact-runtime.yml", label: "Contact" },
  { repo: "ivrm-web", workflowFile: "aws-home-edge.yml", label: "Edge" },
  { repo: "Herta", workflowFile: "deploy-production.yml", label: "Herta" },
  { repo: "ivrm-release", workflowFile: "aws-release-runtime.yml", label: "Release" },
  { repo: "ivrm-auth", workflowFile: "aws-auth-runtime.yml", label: "Auth" },
];

export type DeployComponent = {
  key: string;
  label: string;
  repo: string;
};

// app-01 上で稼働イメージを確認できるコンポーネントと、その main SHA の正本 repo。
// Edge は Caddy ルートでイメージを持たず、Herta は app-01 外のため対象外。
export const DEPLOY_COMPONENTS: readonly DeployComponent[] = [
  { key: "api", label: "API", repo: "ivrm-web" },
  { key: "admin", label: "Admin", repo: "ivrm-web" },
  { key: "member", label: "Member", repo: "ivrm-web" },
  { key: "home", label: "Home", repo: "ivrm-web" },
  { key: "mail-web", label: "Mail Web", repo: "ivrm-web" },
  { key: "contact", label: "Contact", repo: "ivrm-web" },
  { key: "release", label: "Release", repo: "ivrm-release" },
  { key: "auth", label: "Auth", repo: "ivrm-auth" },
];

export const DEPLOY_COMPONENT_KEYS: readonly string[] = DEPLOY_COMPONENTS.map(
  (component) => component.key,
);

const SHA_PATTERN = /^[0-9a-f]{40}$/;

export function isCommitSha(value: unknown): value is string {
  return typeof value === "string" && SHA_PATTERN.test(value);
}

// GET /repos/{owner}/{repo}/branches/main の応答から HEAD の SHA を取り出す。
export function parseRepoMainSha(payload: unknown): string {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("invalid_actions_payload");
  }
  const commit = (payload as Record<string, unknown>).commit;
  if (!commit || typeof commit !== "object" || Array.isArray(commit)) {
    throw new Error("invalid_actions_payload");
  }
  const sha = (commit as Record<string, unknown>).sha;
  if (!isCommitSha(sha)) throw new Error("invalid_actions_payload");
  return sha;
}

export type DeployRunState = "dispatching" | "success" | "failure" | "other";

const ACTIVE_STATUSES: readonly string[] = [
  "queued",
  "in_progress",
  "waiting",
  "pending",
  "requested",
];

const FAILURE_CONCLUSIONS: readonly string[] = ["failure", "timed_out", "startup_failure"];

// Issue #256 の表示区分: dispatch 中 / 成功 / 失敗。それ以外 (cancelled 等) は other。
export function deployRunState(run: DeployRunLike): DeployRunState {
  if (ACTIVE_STATUSES.includes(run.status)) return "dispatching";
  if (run.status !== "completed") return "other";
  if (run.conclusion === "success") return "success";
  if (run.conclusion !== null && FAILURE_CONCLUSIONS.includes(run.conclusion)) {
    return "failure";
  }
  return "other";
}

// workflow ごとに「最新の run」と「main SHA を対象にした run」を優先して選ぶ。
// 列車便では対象 SHA の run が主役のため、最新だけに埋もれさせない。
export function selectDeployRuns<T extends DeployRunLike>(
  runs: readonly T[],
  mainSha: string | null,
  limit = 3,
): T[] {
  const sorted = [...runs].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const selected: T[] = [];
  const seen = new Set<number>();
  const push = (run: T | undefined) => {
    if (run && !seen.has(run.id) && selected.length < limit) {
      seen.add(run.id);
      selected.push(run);
    }
  };
  push(sorted[0]);
  if (mainSha) {
    for (const run of sorted) {
      if (run.headSha === mainSha) push(run);
    }
  }
  for (const run of sorted) push(run);
  return selected;
}

export type LandingState = "landed" | "not_landed" | "unknown";

// 稼働イメージ SHA と main SHA の一致で着地を判定する。どちらか欠ければ不明。
export function landingState(
  runningSha: string | null,
  mainSha: string | null,
): LandingState {
  if (!isCommitSha(runningSha) || !isCommitSha(mainSha)) return "unknown";
  return runningSha === mainSha ? "landed" : "not_landed";
}
