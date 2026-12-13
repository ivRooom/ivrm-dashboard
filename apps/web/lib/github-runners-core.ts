// CI / Deploy 可視化 (S2) の純粋ロジック: GitHub Actions runners API の正規化。
// このモジュールは Node の型ストリップ実行で直接テストされるため、
// 相対 import を追加してはいけない (github-actions-core 等の既存 core と同じ制約)。

export const CI_RUNNER_STATUSES = ["online", "offline"] as const;
export type CiRunnerStatus = (typeof CI_RUNNER_STATUSES)[number];

export type CiRunner = {
  repo: string;
  id: number;
  name: string;
  os: string;
  status: CiRunnerStatus;
  busy: boolean;
  labels: string[];
};

export const HOME_PC_RUNNER_LABEL = "home-pc";

const MAX_RUNNERS_PER_REPO = 200;
const MAX_LABELS_PER_RUNNER = 50;
const REPO_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function objectRow(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid_runners_payload");
  }
  return value as Record<string, unknown>;
}

function parseLabels(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_LABELS_PER_RUNNER) {
    throw new Error("invalid_runners_payload");
  }
  const labels: string[] = [];
  for (const item of value) {
    const row = objectRow(item);
    if (typeof row.name !== "string" || row.name.length < 1 || row.name.length > 128) {
      throw new Error("invalid_runners_payload");
    }
    if (!labels.includes(row.name)) labels.push(row.name);
  }
  return labels;
}

function parseRunner(value: unknown, repo: string): CiRunner {
  const row = objectRow(value);
  if (!Number.isInteger(row.id) || (row.id as number) < 1) {
    throw new Error("invalid_runners_payload");
  }
  if (typeof row.name !== "string" || row.name.length < 1 || row.name.length > 256) {
    throw new Error("invalid_runners_payload");
  }
  if (typeof row.os !== "string" || row.os.length < 1 || row.os.length > 64) {
    throw new Error("invalid_runners_payload");
  }
  if (!CI_RUNNER_STATUSES.includes(row.status as CiRunnerStatus)) {
    throw new Error("invalid_runners_payload");
  }
  if (typeof row.busy !== "boolean") {
    throw new Error("invalid_runners_payload");
  }
  return {
    repo,
    id: row.id as number,
    name: row.name,
    os: row.os,
    status: row.status as CiRunnerStatus,
    busy: row.busy,
    labels: parseLabels(row.labels),
  };
}

// GET /repos/{owner}/{repo}/actions/runners の応答を正規化する。
// 1件でも形式が崩れていれば repo 単位で取得失敗として扱う (捏造しない)。
export function parseRepoRunners(payload: unknown, repo: string): CiRunner[] {
  if (typeof repo !== "string" || !REPO_NAME_PATTERN.test(repo)) {
    throw new Error("invalid_runners_payload");
  }
  const row = objectRow(payload);
  if (!Number.isInteger(row.total_count) || (row.total_count as number) < 0) {
    throw new Error("invalid_runners_payload");
  }
  if (!Array.isArray(row.runners) || row.runners.length > MAX_RUNNERS_PER_REPO) {
    throw new Error("invalid_runners_payload");
  }
  return row.runners.map((item) => parseRunner(item, repo));
}

// 自宅PC ランナー (ラベル home-pc) だけを repo・名前順で返す。
export function selectHomePcRunners(runners: readonly CiRunner[]): CiRunner[] {
  return runners
    .filter((runner) => runner.labels.includes(HOME_PC_RUNNER_LABEL))
    .sort((a, b) =>
      a.repo === b.repo ? a.name.localeCompare(b.name) : a.repo.localeCompare(b.repo),
    );
}
