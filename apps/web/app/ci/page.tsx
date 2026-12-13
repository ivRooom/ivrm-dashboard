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
import { getCiFleetView } from "../../lib/ci-fleet";
import { getCiOverview, getCiRunners } from "../../lib/github-actions";
import type { CiWorkflowRun } from "../../lib/github-actions-core";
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
              をポーリングしています。デプロイ列車の着地確認は後続スライス（S3）で追加します。
            </p>
          </>
        )}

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
