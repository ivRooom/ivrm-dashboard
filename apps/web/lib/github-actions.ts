import "server-only";
import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import {
  buildAppJwtSigningInput,
  isCiRepoName,
  isPlausiblePem,
  mergeRuns,
  normalizePem,
  parseWorkflowRuns,
  selectActiveRuns,
  selectRecentFailures,
  CI_FALLBACK_REPOS,
  type CiWorkflowRun,
} from "./github-actions-core";
import {
  parseRepoRunners,
  selectHomePcRunners,
  type CiRunner,
} from "./github-runners-core";
import {
  DEPLOY_WORKFLOWS,
  parseRepoMainSha,
  selectDeployRuns,
} from "./github-deploy-core";

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_ORG = "ivRooom";
const USER_AGENT = "ivrm-console-ci-visibility";
const OVERVIEW_CACHE_MS = 60_000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;

export type CiRepoError = { repo: string; reason: string };

export type CiRunnersOverview =
  | { state: "not_configured"; generatedAt: string }
  | { state: "error"; generatedAt: string; message: string }
  | {
      state: "ok";
      generatedAt: string;
      reposChecked: number;
      runners: CiRunner[];
      repoErrors: CiRepoError[];
    };

export type CiOverview =
  | { state: "not_configured"; generatedAt: string }
  | { state: "error"; generatedAt: string; message: string }
  | {
      state: "ok";
      generatedAt: string;
      reposChecked: number;
      activeRuns: CiWorkflowRun[];
      recentFailures: CiWorkflowRun[];
      repoErrors: CiRepoError[];
    };

type AppConfig = { appId: string; privateKey: KeyObject };

function loadConfig(): AppConfig | null {
  const appId = process.env.GITHUB_CI_APP_ID?.trim();
  const rawKey = process.env.GITHUB_CI_APP_PRIVATE_KEY;
  if (!appId || !/^\d{1,20}$/.test(appId) || !rawKey) return null;
  const pem = normalizePem(rawKey);
  if (!isPlausiblePem(pem)) return null;
  try {
    return { appId, privateKey: createPrivateKey(pem) };
  } catch {
    return null;
  }
}

function signJwt(config: AppConfig): string {
  const signingInput = buildAppJwtSigningInput(config.appId, Math.floor(Date.now() / 1000));
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(config.privateKey).toString("base64url");
  return `${signingInput}.${signature}`;
}

async function githubFetch(
  path: string,
  token: string,
  init?: RequestInit,
): Promise<unknown> {
  const response = await fetch(`${GITHUB_API_BASE}${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": USER_AGENT,
      "X-GitHub-Api-Version": "2022-11-28",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`github_api_${response.status}`);
  }
  return (await response.json()) as unknown;
}

let installationIdCache: number | null = null;

async function resolveInstallationId(config: AppConfig): Promise<number> {
  if (installationIdCache !== null) return installationIdCache;
  const jwt = signJwt(config);
  const payload = await githubFetch("/app/installations?per_page=100", jwt);
  if (!Array.isArray(payload)) throw new Error("github_installations_invalid");
  for (const item of payload) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const account = row.account as Record<string, unknown> | null | undefined;
    if (
      Number.isInteger(row.id) &&
      account &&
      typeof account.login === "string" &&
      account.login.toLowerCase() === GITHUB_ORG.toLowerCase()
    ) {
      installationIdCache = row.id as number;
      return installationIdCache;
    }
  }
  throw new Error("github_installation_not_found");
}

let tokenCache: { token: string; expiresAtMs: number } | null = null;

async function getInstallationToken(config: AppConfig): Promise<string> {
  if (tokenCache && tokenCache.expiresAtMs - TOKEN_REFRESH_MARGIN_MS > Date.now()) {
    return tokenCache.token;
  }
  const installationId = await resolveInstallationId(config);
  const jwt = signJwt(config);
  const payload = await githubFetch(
    `/app/installations/${installationId}/access_tokens`,
    jwt,
    { method: "POST" },
  );
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("github_token_invalid");
  }
  const row = payload as Record<string, unknown>;
  if (
    typeof row.token !== "string" ||
    row.token.length < 1 ||
    typeof row.expires_at !== "string" ||
    !Number.isFinite(Date.parse(row.expires_at))
  ) {
    throw new Error("github_token_invalid");
  }
  tokenCache = { token: row.token, expiresAtMs: Date.parse(row.expires_at) };
  return tokenCache.token;
}

async function listInstallationRepos(token: string): Promise<string[]> {
  const names: string[] = [];
  for (let page = 1; page <= 5; page += 1) {
    const payload = await githubFetch(
      `/installation/repositories?per_page=100&page=${page}`,
      token,
    );
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("github_repositories_invalid");
    }
    const repositories = (payload as Record<string, unknown>).repositories;
    if (!Array.isArray(repositories)) throw new Error("github_repositories_invalid");
    for (const item of repositories) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("github_repositories_invalid");
      }
      const name = (item as Record<string, unknown>).name;
      if (!isCiRepoName(name)) throw new Error("github_repositories_invalid");
      names.push(name);
    }
    if (repositories.length < 100) break;
  }
  return [...new Set(names)].sort();
}

async function fetchRepoRuns(
  token: string,
  repo: string,
): Promise<CiWorkflowRun[]> {
  const encoded = encodeURIComponent(repo);
  const [recent, queued] = await Promise.all([
    githubFetch(`/repos/${GITHUB_ORG}/${encoded}/actions/runs?per_page=100`, token),
    githubFetch(
      `/repos/${GITHUB_ORG}/${encoded}/actions/runs?per_page=100&status=queued`,
      token,
    ),
  ]);
  return mergeRuns(parseWorkflowRuns(recent, repo), parseWorkflowRuns(queued, repo));
}

let overviewCache: { expiresAtMs: number; value: CiOverview } | null = null;

export async function getCiOverview(): Promise<CiOverview> {
  if (overviewCache && overviewCache.expiresAtMs > Date.now()) {
    return overviewCache.value;
  }
  const value = await loadOverview();
  // エラー状態は短命にし、回復を早く拾う。正常系は仕様どおり60秒キャッシュ。
  const ttl = value.state === "ok" ? OVERVIEW_CACHE_MS : 15_000;
  overviewCache = { expiresAtMs: Date.now() + ttl, value };
  return value;
}

async function resolveCiRepos(token: string): Promise<string[]> {
  try {
    const repos = await listInstallationRepos(token);
    if (repos.length === 0) throw new Error("github_repositories_empty");
    return repos;
  } catch (error) {
    console.error("CI可視化 repo一覧の取得に失敗したためフォールバックします", error);
    return [...CI_FALLBACK_REPOS];
  }
}

async function loadOverview(): Promise<CiOverview> {
  const generatedAt = new Date().toISOString();
  const config = loadConfig();
  if (!config) return { state: "not_configured", generatedAt };

  let token: string;
  try {
    token = await getInstallationToken(config);
  } catch (error) {
    console.error("CI可視化 GitHub App認証に失敗しました", error);
    return {
      state: "error",
      generatedAt,
      message: "GitHub App の認証に失敗しました。App の登録状態と秘密鍵を確認してください。",
    };
  }

  const repos = await resolveCiRepos(token);

  const results = await Promise.all(
    repos.map(async (repo) => {
      try {
        return { repo, runs: await fetchRepoRuns(token, repo) };
      } catch (error) {
        console.error(`CI可視化 ${repo} のrun取得に失敗しました`, error);
        return { repo, runs: null };
      }
    }),
  );

  const allRuns: CiWorkflowRun[] = [];
  const repoErrors: CiRepoError[] = [];
  for (const result of results) {
    if (result.runs === null) {
      repoErrors.push({ repo: result.repo, reason: "取得失敗" });
    } else {
      allRuns.push(...result.runs);
    }
  }

  if (repoErrors.length === repos.length) {
    return {
      state: "error",
      generatedAt,
      message: "全 repo の GitHub Actions 情報を取得できませんでした。",
    };
  }

  return {
    state: "ok",
    generatedAt,
    reposChecked: repos.length - repoErrors.length,
    activeRuns: selectActiveRuns(allRuns),
    recentFailures: selectRecentFailures(allRuns),
    repoErrors,
  };
}

export type CiDeployWorkflow = {
  repo: string;
  workflowFile: string;
  label: string;
  mainSha: string | null;
  runs: CiWorkflowRun[];
  error: string | null;
};

export type CiDeployOverview =
  | { state: "not_configured"; generatedAt: string }
  | { state: "error"; generatedAt: string; message: string }
  | {
      state: "ok";
      generatedAt: string;
      workflows: CiDeployWorkflow[];
      mainShas: Record<string, string | null>;
    };

async function fetchRepoMainSha(token: string, repo: string): Promise<string> {
  const encoded = encodeURIComponent(repo);
  const payload = await githubFetch(`/repos/${GITHUB_ORG}/${encoded}/branches/main`, token);
  return parseRepoMainSha(payload);
}

async function fetchWorkflowDispatchRuns(
  token: string,
  repo: string,
  workflowFile: string,
): Promise<CiWorkflowRun[]> {
  const encodedRepo = encodeURIComponent(repo);
  const encodedFile = encodeURIComponent(workflowFile);
  const payload = await githubFetch(
    `/repos/${GITHUB_ORG}/${encodedRepo}/actions/workflows/${encodedFile}/runs?event=workflow_dispatch&per_page=10`,
    token,
  );
  return parseWorkflowRuns(payload, repo);
}

let deployCache: { expiresAtMs: number; value: CiDeployOverview } | null = null;

export async function getDeployOverview(): Promise<CiDeployOverview> {
  if (deployCache && deployCache.expiresAtMs > Date.now()) {
    return deployCache.value;
  }
  const value = await loadDeployOverview();
  const ttl = value.state === "ok" ? OVERVIEW_CACHE_MS : 15_000;
  deployCache = { expiresAtMs: Date.now() + ttl, value };
  return value;
}

async function loadDeployOverview(): Promise<CiDeployOverview> {
  const generatedAt = new Date().toISOString();
  const config = loadConfig();
  if (!config) return { state: "not_configured", generatedAt };

  let token: string;
  try {
    token = await getInstallationToken(config);
  } catch (error) {
    console.error("CI可視化 GitHub App認証に失敗しました", error);
    return {
      state: "error",
      generatedAt,
      message: "GitHub App の認証に失敗しました。App の登録状態と秘密鍵を確認してください。",
    };
  }

  const repos = [...new Set(DEPLOY_WORKFLOWS.map((target) => target.repo))];

  const mainShaEntries = await Promise.all(
    repos.map(async (repo) => {
      try {
        return { repo, sha: await fetchRepoMainSha(token, repo) };
      } catch (error) {
        console.error(`CI可視化 ${repo} の main SHA取得に失敗しました`, error);
        return { repo, sha: null };
      }
    }),
  );
  const mainShas: Record<string, string | null> = {};
  for (const entry of mainShaEntries) mainShas[entry.repo] = entry.sha;

  const workflows: CiDeployWorkflow[] = await Promise.all(
    DEPLOY_WORKFLOWS.map(async (target) => {
      const mainSha = mainShas[target.repo] ?? null;
      try {
        const runs = await fetchWorkflowDispatchRuns(token, target.repo, target.workflowFile);
        return {
          repo: target.repo,
          workflowFile: target.workflowFile,
          label: target.label,
          mainSha,
          runs: selectDeployRuns(runs, mainSha),
          error: null,
        };
      } catch (error) {
        console.error(
          `CI可視化 ${target.repo}/${target.workflowFile} のdispatch run取得に失敗しました`,
          error,
        );
        return {
          repo: target.repo,
          workflowFile: target.workflowFile,
          label: target.label,
          mainSha,
          runs: [],
          error: "取得失敗",
        };
      }
    }),
  );

  const allFailed =
    workflows.every((workflow) => workflow.error !== null) &&
    Object.values(mainShas).every((sha) => sha === null);
  if (allFailed) {
    return {
      state: "error",
      generatedAt,
      message: "全 repo のデプロイ情報を取得できませんでした。",
    };
  }

  return { state: "ok", generatedAt, workflows, mainShas };
}

async function fetchRepoRunners(token: string, repo: string): Promise<CiRunner[]> {
  const encoded = encodeURIComponent(repo);
  const payload = await githubFetch(
    `/repos/${GITHUB_ORG}/${encoded}/actions/runners?per_page=100`,
    token,
  );
  return parseRepoRunners(payload, repo);
}

let runnersCache: { expiresAtMs: number; value: CiRunnersOverview } | null = null;

export async function getCiRunners(): Promise<CiRunnersOverview> {
  if (runnersCache && runnersCache.expiresAtMs > Date.now()) {
    return runnersCache.value;
  }
  const value = await loadRunners();
  const ttl = value.state === "ok" ? OVERVIEW_CACHE_MS : 15_000;
  runnersCache = { expiresAtMs: Date.now() + ttl, value };
  return value;
}

async function loadRunners(): Promise<CiRunnersOverview> {
  const generatedAt = new Date().toISOString();
  const config = loadConfig();
  if (!config) return { state: "not_configured", generatedAt };

  let token: string;
  try {
    token = await getInstallationToken(config);
  } catch (error) {
    console.error("CI可視化 GitHub App認証に失敗しました", error);
    return {
      state: "error",
      generatedAt,
      message: "GitHub App の認証に失敗しました。App の登録状態と秘密鍵を確認してください。",
    };
  }

  const repos = await resolveCiRepos(token);

  const results = await Promise.all(
    repos.map(async (repo) => {
      try {
        return { repo, runners: await fetchRepoRunners(token, repo) };
      } catch (error) {
        console.error(`CI可視化 ${repo} のrunner取得に失敗しました`, error);
        return { repo, runners: null };
      }
    }),
  );

  const allRunners: CiRunner[] = [];
  const repoErrors: CiRepoError[] = [];
  for (const result of results) {
    if (result.runners === null) {
      repoErrors.push({ repo: result.repo, reason: "取得失敗" });
    } else {
      allRunners.push(...result.runners);
    }
  }

  if (repoErrors.length === repos.length) {
    return {
      state: "error",
      generatedAt,
      message: "全 repo のランナー情報を取得できませんでした。",
    };
  }

  return {
    state: "ok",
    generatedAt,
    reposChecked: repos.length - repoErrors.length,
    runners: selectHomePcRunners(allRunners),
    repoErrors,
  };
}
