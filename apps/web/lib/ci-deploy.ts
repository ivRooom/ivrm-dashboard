import "server-only";

import {
  AgentIngestError,
  authenticateOperationAgentWithSecrets,
  OperationAgentAuthError,
} from "./operation-agent-auth-core";
import { callIngestRpc, readAgentSecrets, supabaseConfiguration } from "./agent-ingest-store";
import {
  CI_DEPLOY_SERVER_ID,
  deploySnapshotFreshness,
  parseDeploySnapshotValue,
  parseStoredDeploySnapshot,
  type CiDeploySnapshot,
  type CiDeploySnapshotPayload,
} from "./ci-deploy-core";

export class CiDeployError extends AgentIngestError {}

export const MAX_CI_DEPLOY_BODY_BYTES = 8 * 1024;
const MAX_CLOCK_SKEW_SECONDS = 300;

export function parseCiDeploySnapshot(rawBody: Uint8Array): CiDeploySnapshotPayload {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    throw new CiDeployError(400, "invalid_json");
  }

  const parsed = parseDeploySnapshotValue(value);
  if (!parsed) {
    throw new CiDeployError(400, "invalid_payload");
  }

  const sentAt = Date.parse(parsed.sentAt);
  if (Math.abs(Date.now() - sentAt) > MAX_CLOCK_SKEW_SECONDS * 1_000) {
    throw new CiDeployError(401, "expired_request");
  }
  return parsed;
}

export function authenticateCiDeploySnapshot(
  headers: Headers,
  rawBody: Uint8Array,
): { nonce: string; bodySha256: string } {
  try {
    return authenticateOperationAgentWithSecrets(
      headers,
      rawBody,
      CI_DEPLOY_SERVER_ID,
      readAgentSecrets(CiDeployError),
    );
  } catch (error) {
    if (error instanceof OperationAgentAuthError) {
      throw new CiDeployError(error.status, error.code);
    }
    throw error;
  }
}

export async function persistCiDeploySnapshot(
  payload: CiDeploySnapshotPayload,
  nonce: string,
  bodySha256: string,
): Promise<void> {
  return callIngestRpc(CiDeployError, "insert_ci_deploy_snapshot_v1", {
    p_server_id: payload.serverId,
    p_sent_at: payload.sentAt,
    p_request_nonce: nonce,
    p_body_sha256: bodySha256,
    p_services: payload.services,
  });
}

export type CiDeployView = { state: "ok"; snapshot: CiDeploySnapshot } | { state: "unknown" };

// 保存済みの最新スナップショットを読む。読めない・古い場合は最後の正常状態を
// 保持せず unknown を返す (fleet と同じ受け入れ条件: コレクタ停止時に unknown)。
export async function getCiDeployView(): Promise<CiDeployView> {
  try {
    const { url, serviceRoleKey } = supabaseConfiguration(CiDeployError);
    const query =
      "ci_deploy_snapshots?select=server_id,sent_at,received_at,services" +
      `&server_id=eq.${CI_DEPLOY_SERVER_ID}`;
    const response = await fetch(`${url}/rest/v1/${query}`, {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        "Content-Type": "application/json",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return { state: "unknown" };
    const rows = (await response.json()) as unknown;
    if (!Array.isArray(rows) || rows.length !== 1) return { state: "unknown" };
    const snapshot = parseStoredDeploySnapshot(rows[0]);
    if (!snapshot) return { state: "unknown" };
    if (deploySnapshotFreshness(snapshot.receivedAt, Date.now()) !== "fresh") {
      return { state: "unknown" };
    }
    return { state: "ok", snapshot };
  } catch {
    return { state: "unknown" };
  }
}
