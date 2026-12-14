import { AutoRefresh } from "../../components/auto-refresh";
import {
  ActionLink,
  MetricCard,
  MetricGrid,
  PageHeader,
  SectionHeader,
  StatePanel,
  StatusBadge,
  TableShell,
} from "../../components/console-ui";
import { getCiDeployView } from "../../lib/ci-deploy";
import type { CiDeploySnapshot } from "../../lib/ci-deploy-core";
import { getCiFleetView } from "../../lib/ci-fleet";
import {
  getCiOverview,
  getCiRunners,
  getDeployOverview,
  type CiDeployWorkflow,
} from "../../lib/github-actions";
import type { CiWorkflowRun } from "../../lib/github-actions-core";
import { DEPLOY_COMPONENTS, deployRunState, landingState } from "../../lib/github-deploy-core";
import type { CiRunner } from "../../lib/github-runners-core";
import styles from "./ci.module.css";

export const dynamic = "force-dynamic";

function formatDateTime(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function formatElapsed(run: CiWorkflowRun, now: number): string {
  const start = Date.parse(run.runStartedAt ?? run.createdAt);
  if (!Number.isFinite(start)) return "—";
  const minutes = Math.max(0, Math.floor((now - start) / 60_000));
  if (minutes < 1) return "1分未満";
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}時間${minutes % 60}分`;
  return `${Math.floor(hours / 24)}日${hours % 24}時間`;
}

function statusTone(status: CiWorkflowRun["status"]) {
  if (status === "in_progress") return "info" as const;
  if (status === "queued") return "warning" as const;
  return "neutral" as const;
}

function ActiveRunsTable({ runs, now }: { runs: CiWorkflowRun[]; now: number }) {
  if (runs.length === 0) {
    return (
      <StatePanel title="実行中・待機中の run はありません">
        org 全体で queued / in_progress の GitHub Actions run は検出されませんでした。
      </StatePanel>
    );
  }
  return (
    <TableShell label="実行中・待機中の GitHub Actions run 一覧">
      <table className={styles.table}>
        <thead>
          <tr>
            <th>Workflow</th>
            <th>Repo</th>
            <th>状態</th>
            <th>ブランチ</th>
            <th>経過</th>
            <th>開始</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <tr key={`${run.repo}#${run.id}`}>
              <td>
                <span className={styles.primaryCell}>
                  <strong>
                    <a href={run.htmlUrl} target="_blank" rel="noreferrer">
                      {run.name}
                    </a>
                  </strong>
                  <small>
                    #{run.runNumber} / {run.event}
                    {run.actorLogin ? ` / ${run.actorLogin}` : ""}
                  </small>
                </span>
              </td>
              <td>
                <code className={styles.repoCode}>{run.repo}</code>
              </td>
              <td>
                <StatusBadge tone={statusTone(run.status)}>{run.status}</StatusBadge>
              </td>
              <td className={styles.meta}>{run.branch ?? "—"}</td>
              <td>{formatElapsed(run, now)}</td>
              <td>{formatDateTime(run.runStartedAt ?? run.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableShell>
  );
}

function RecentFailuresTable({ runs }: { runs: CiWorkflowRun[] }) {
  if (runs.length === 0) {
    return (
      <StatePanel title="直近24時間の失敗 run はありません">
        failure / timed_out / startup_failure で完了した run は検出されませんでした。
      </StatePanel>
    );
  }
  return (
    <TableShell label="直近24時間の失敗 GitHub Actions run 一覧">
      <table className={styles.table}>
        <thead>
          <tr>
            <th>Workflow</th>
            <th>Repo</th>
            <th>結果</th>
            <th>ブランチ</th>
            <th>終了</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <tr key={`${run.repo}#${run.id}`}>
              <td>
                <span className={styles.primaryCell}>
                  <strong>
                    <a href={run.htmlUrl} target="_blank" rel="noreferrer">
                      {run.name}
                    </a>
                  </strong>
                  <small>
                    #{run.runNumber} / {run.event}
                    {run.actorLogin ? ` / ${run.actorLogin}` : ""}
                  </small>
                </span>
              </td>
              <td>
                <code className={styles.repoCode}>{run.repo}</code>
              </td>
              <td>
                <StatusBadge tone="danger">{run.conclusion}</StatusBadge>
              </td>
              <td className={styles.meta}>{run.branch ?? "—"}</td>
              <td>{formatDateTime(run.updatedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableShell>
  );
}

function shortSha(value: string | null): string {
  return value ? value.slice(0, 8) : "—";
}

function DeployRunsTable({ workflows }: { workflows: CiDeployWorkflow[] }) {
  return (
    <TableShell label="デプロイ dispatch run 一覧">
      <table className={styles.table}>
        <thead>
          <tr>
            <th>Workflow</th>
            <th>状態</th>
            <th>対象 SHA</th>
            <th>開始</th>
            <th>更新</th>
          </tr>
        </thead>
        <tbody>
          {workflows.map((workflow) => {
            const key = `${workflow.repo}/${workflow.workflowFile}`;
            if (workflow.error) {
              return (
                <tr key={key}>
                  <td>
                    <span className={styles.primaryCell}>
                      <strong>{workflow.label}</strong>
                      <small>{workflow.repo}</small>
                    </span>
                  </td>
                  <td>
                    <StatusBadge tone="danger">取得失敗</StatusBadge>
                  </td>
                  <td>
                    <code className={styles.repoCode}>{shortSha(workflow.mainSha)}</code>
                  </td>
                  <td>—</td>
                  <td>—</td>
                </tr>
              );
            }
            if (workflow.runs.length === 0) {
              return (
                <tr key={key}>
                  <td>
                    <span className={styles.primaryCell}>
                      <strong>{workflow.label}</strong>
                      <small>{workflow.repo}</small>
                    </span>
                  </td>
                  <td className={styles.meta}>dispatch run はありません</td>
                  <td>
                    <code className={styles.repoCode}>{shortSha(workflow.mainSha)}</code>
                  </td>
                  <td>—</td>
                  <td>—</td>
                </tr>
              );
            }
            return workflow.runs.map((run) => {
              const state = deployRunState(run);
              return (
                <tr key={`${key}#${run.id}`}>
                  <td>
                    <span className={styles.primaryCell}>
                      <strong>
                        <a href={run.htmlUrl} target="_blank" rel="noreferrer">
                          {workflow.label}
                        </a>
                      </strong>
                      <small>
                        {workflow.repo} / #{run.runNumber}
                        {run.actorLogin ? ` / ${run.actorLogin}` : ""}
                      </small>
                    </span>
                  </td>
                  <td>
                    {state === "dispatching" ? (
                      <StatusBadge tone="info">dispatch中</StatusBadge>
                    ) : state === "success" ? (
                      <StatusBadge tone="success">成功</StatusBadge>
                    ) : state === "failure" ? (
                      <StatusBadge tone="danger">失敗</StatusBadge>
                    ) : (
                      <StatusBadge tone="neutral">{run.conclusion ?? run.status}</StatusBadge>
                    )}
                  </td>
                  <td>
                    <code className={styles.repoCode}>{shortSha(run.headSha)}</code>
                    {workflow.mainSha && run.headSha === workflow.mainSha ? (
                      <span className={styles.meta}> (main)</span>
                    ) : null}
                  </td>
                  <td>{formatDateTime(run.createdAt)}</td>
                  <td>{formatDateTime(run.updatedAt)}</td>
                </tr>
              );
            });
          })}
        </tbody>
      </table>
    </TableShell>
  );
}

function LandingTable({
  snapshot,
  mainShas,
}: {
  snapshot: CiDeploySnapshot;
  mainShas: Record<string, string | null>;
}) {
  const runningByService = new Map(
    snapshot.services.map((service) => [service.service, service.imageSha]),
  );
  return (
    <TableShell label="本番イメージ着地確認">
      <table className={styles.table}>
        <thead>
          <tr>
            <th>サービス</th>
            <th>稼働 SHA</th>
            <th>main SHA</th>
            <th>状態</th>
          </tr>
        </thead>
        <tbody>
          {DEPLOY_COMPONENTS.map((component) => {
            const runningSha = runningByService.get(component.key) ?? null;
            const mainSha = mainShas[component.repo] ?? null;
            const state = landingState(runningSha, mainSha);
            return (
              <tr key={component.key}>
                <td>
                  <span className={styles.primaryCell}>
                    <strong>{component.label}</strong>
                    <small>{component.repo}</small>
                  </span>
                </td>
                <td>
                  <code className={styles.repoCode}>{shortSha(runningSha)}</code>
                </td>
                <td>
                  <code className={styles.repoCode}>{shortSha(mainSha)}</code>
                </td>
                <td>
                  {state === "landed" ? (
                    <StatusBadge tone="success">着地済み</StatusBadge>
                  ) : state === "not_landed" ? (
                    <StatusBadge tone="warning">未着地</StatusBadge>
                  ) : (
                    <StatusBadge tone="neutral">不明</StatusBadge>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </TableShell>
  );
}

function formatAgeSeconds(seconds: number | null): string {
  if (seconds === null) return "—";
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}時間${minutes % 60}分`;
  return `${Math.floor(hours / 24)}日${hours % 24}時間`;
}

function HomePcRunnersTable({ runners }: { runners: CiRunner[] }) {
  if (runners.length === 0) {
    return (
      <StatePanel title="自宅PC ランナーは検出されませんでした">
        ラベル home-pc のランナーは対象 repo に登録されていません。
      </StatePanel>
    );
  }
  return (
    <TableShell label="自宅PC ランナー一覧">
      <table className={styles.table}>
        <thead>
          <tr>
            <th>ランナー</th>
            <th>Repo</th>
            <th>状態</th>
            <th>ジョブ</th>
            <th>OS</th>
          </tr>
        </thead>
        <tbody>
          {runners.map((runner) => (
            <tr key={`${runner.repo}#${runner.id}`}>
              <td>
                <span className={styles.primaryCell}>
                  <strong>{runner.name}</strong>
                </span>
              </td>
              <td>
                <code className={styles.repoCode}>{runner.repo}</code>
              </td>
              <td>
                <StatusBadge tone={runner.status === "online" ? "success" : "danger"}>
                  {runner.status}
                </StatusBadge>
              </td>
              <td>{runner.busy ? <StatusBadge tone="info">実行中</StatusBadge> : "—"}</td>
              <td className={styles.meta}>{runner.os}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableShell>
  );
}

export default async function CiPage() {
  let overview = null;
  let loadError = false;
  try {
    overview = await getCiOverview();
  } catch (error) {
    loadError = true;
    console.error("CI Overviewの取得に失敗しました", error);
  }

  let deployOverview = null;
  try {
    deployOverview = await getDeployOverview();
  } catch (error) {
    console.error("Deploy Overviewの取得に失敗しました", error);
  }
  const deployView = await getCiDeployView();

  let runnersOverview = null;
  try {
    runnersOverview = await getCiRunners();
  } catch (error) {
    console.error("CI runnersの取得に失敗しました", error);
  }
  const fleetView = await getCiFleetView();
  const homePcOnline =
    runnersOverview?.state === "ok"
      ? runnersOverview.runners.filter((runner) => runner.status === "online").length
      : 0;
  const homePcBusy =
    runnersOverview?.state === "ok"
      ? runnersOverview.runners.filter((runner) => runner.busy).length
      : 0;

  const now = Date.now();
  const runningCount =
    overview?.state === "ok"
      ? overview.activeRuns.filter((run) => run.status === "in_progress").length
      : 0;
  const queuedCount =
    overview?.state === "ok"
      ? overview.activeRuns.filter((run) => run.status !== "in_progress").length
      : 0;

  return (
    <>
      <AutoRefresh intervalMs={30_000} />
      <section className={`content ${styles.content}`}>
        <PageHeader
          eyebrow="INFRASTRUCTURE / CI"
          title="CI / Deploy"
          description="GitHub Actions の実行中・待機中と直近の失敗を org 横断で確認します。読み取り専用で、再実行やキャンセルは GitHub 上で行います。"
          actions={
            <ActionLink href="https://github.com/ivRooom/ivrm-web/actions">
              GitHub Actions
            </ActionLink>
          }
        />

        {loadError || !overview ? (
          <StatePanel title="CI情報を取得できませんでした" variant="error">
            Console サーバー側の処理でエラーが発生しました。時間をおいて再読み込みしてください。
          </StatePanel>
        ) : overview.state === "not_configured" ? (
          <StatePanel title="GitHub App が未設定です" variant="warning">
            環境変数 GITHUB_CI_APP_ID と GITHUB_CI_APP_PRIVATE_KEY（読み取り専用
            GitHub App「ivrm-ci-status」）が設定されていないため、CI情報を表示できません。
            設定後に自動で表示されます。
          </StatePanel>
        ) : overview.state === "error" ? (
          <StatePanel title="GitHub Actions の取得に失敗しました" variant="error">
            {overview.message}
          </StatePanel>
        ) : (
          <>
            <MetricGrid label="CI summary">
              <MetricCard
                label="実行中"
                value={runningCount}
                tone={runningCount > 0 ? "info" : "neutral"}
                detail="in_progress"
              />
              <MetricCard
                label="待機中"
                value={queuedCount}
                tone={queuedCount > 0 ? "warning" : "neutral"}
                detail="queued / waiting など"
              />
              <MetricCard
                label="直近24時間の失敗"
                value={overview.recentFailures.length}
                tone={overview.recentFailures.length > 0 ? "danger" : "success"}
                detail="failure 系の完了 run"
              />
              <MetricCard
                label="対象 Repo"
                value={overview.reposChecked}
                tone="neutral"
                detail={`取得 ${formatDateTime(overview.generatedAt)}`}
              />
            </MetricGrid>

            {overview.repoErrors.length > 0 ? (
              <StatePanel title="一部の repo を取得できませんでした" variant="warning">
                {overview.repoErrors.map((item) => item.repo).join(", ")}
                は取得失敗のため表示から除外しています。他 repo の表示は継続しています。
              </StatePanel>
            ) : null}

            <section className={styles.section} id="active-runs">
              <SectionHeader
                title="実行中・待機中"
                description="開始時刻の古い順に表示します。長時間残っている run は詰まりの兆候です。"
              />
              <ActiveRunsTable runs={overview.activeRuns} now={now} />
            </section>

            <section className={styles.section} id="recent-failures">
              <SectionHeader
                title="直近の失敗（24時間）"
                description="failure / timed_out / startup_failure で完了した run です。キャンセルやスキップは含みません。"
              />
              <RecentFailuresTable runs={overview.recentFailures} />
            </section>

            <p className={styles.note}>
              サーバー側で60秒キャッシュしながら GitHub Actions API
              をポーリングしています。
            </p>
          </>
        )}

        <section className={styles.section} id="deploy">
          <SectionHeader
            title="デプロイ・列車"
            description="Runtime 系 workflow の dispatch 状態と、本番イメージが main と一致しているか (着地) を確認します。稼働 SHA は app-01 のコレクタが送信し、5分以上受信がなければ不明と表示します。"
          />
          {deployOverview === null ? (
            <StatePanel title="デプロイ情報を取得できませんでした" variant="error">
              Console サーバー側の処理でエラーが発生しました。時間をおいて再読み込みしてください。
            </StatePanel>
          ) : deployOverview.state === "not_configured" ? (
            <p className={styles.note}>
              GitHub App が未設定のため、デプロイ情報を表示できません。
            </p>
          ) : deployOverview.state === "error" ? (
            <StatePanel title="デプロイ情報の取得に失敗しました" variant="error">
              {deployOverview.message}
            </StatePanel>
          ) : (
            <>
              <DeployRunsTable workflows={deployOverview.workflows} />
              {deployView.state === "unknown" ? (
                <StatePanel title="本番イメージの状態は不明です">
                  コレクタからの受信が5分以上ないため、着地状態は表示しません。コレクタの稼働状況を確認してください。
                </StatePanel>
              ) : (
                <>
                  <p className={styles.note}>
                    着地確認（最終受信 {formatDateTime(deployView.snapshot.receivedAt)} / 送信{" "}
                    {formatDateTime(deployView.snapshot.sentAt)}）
                  </p>
                  <LandingTable
                    snapshot={deployView.snapshot}
                    mainShas={deployOverview.mainShas}
                  />
                </>
              )}
            </>
          )}
        </section>

        <section className={styles.section} id="runners">
          <SectionHeader
            title="ランナー（自宅PC）"
            description="ラベル home-pc の常駐ランナーを GitHub runners API から repo 横断で取得します。"
          />
          {runnersOverview === null ? (
            <StatePanel title="ランナー情報を取得できませんでした" variant="error">
              Console サーバー側の処理でエラーが発生しました。時間をおいて再読み込みしてください。
            </StatePanel>
          ) : runnersOverview.state === "not_configured" ? (
            <p className={styles.note}>
              GitHub App が未設定のため、自宅PC ランナーを表示できません。
            </p>
          ) : runnersOverview.state === "error" ? (
            <StatePanel title="ランナー情報の取得に失敗しました" variant="error">
              {runnersOverview.message}
            </StatePanel>
          ) : (
            <>
              <p className={styles.note}>
                自宅PC ランナー {runnersOverview.runners.length}台（online {homePcOnline} /
                offline {runnersOverview.runners.length - homePcOnline} / 実行中 {homePcBusy}）
              </p>
              {runnersOverview.repoErrors.length > 0 ? (
                <StatePanel title="一部の repo を取得できませんでした" variant="warning">
                  {runnersOverview.repoErrors.map((item) => item.repo).join(", ")}
                  は取得失敗のため表示から除外しています。他 repo の表示は継続しています。
                </StatePanel>
              ) : null}
              <HomePcRunnersTable runners={runnersOverview.runners} />
            </>
          )}
        </section>

        <section className={styles.section} id="fleet">
          <SectionHeader
            title="ランナー（AWS fleet）"
            description="github-aws-runners のキュー滞留と起動台数です。app-01 のコレクタが送信し、5分以上受信がなければ不明と表示します。"
          />
          {fleetView.state === "unknown" ? (
            <StatePanel title="AWS fleet の状態は不明です">
              コレクタからの受信が5分以上ないため、最後の正常状態は表示しません。コレクタの稼働状況を確認してください。
            </StatePanel>
          ) : (
            <MetricGrid label="AWS fleet summary">
              <MetricCard
                label="キュー滞留"
                value={fleetView.snapshot.buildQueueMessages}
                tone={fleetView.snapshot.buildQueueMessages > 0 ? "warning" : "success"}
                detail={`最古の待ち時間 ${formatAgeSeconds(fleetView.snapshot.buildQueueOldestAgeSeconds)}`}
              />
              <MetricCard
                label="DLQ"
                value={fleetView.snapshot.dlqMessages}
                tone={fleetView.snapshot.dlqMessages > 0 ? "danger" : "success"}
                detail="dead letter queue"
              />
              <MetricCard
                label="起動中インスタンス"
                value={fleetView.snapshot.runningInstances}
                tone="neutral"
                detail="running / pending"
              />
              <MetricCard
                label="最終受信"
                value={formatDateTime(fleetView.snapshot.receivedAt)}
                tone="neutral"
                detail={`送信 ${formatDateTime(fleetView.snapshot.sentAt)}`}
              />
            </MetricGrid>
          )}
        </section>
      </section>
    </>
  );
}
