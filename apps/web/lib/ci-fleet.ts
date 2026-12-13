import "server-only";

import {
  AgentIngestError,
  authenticateOperationAgentWithSecrets,
  OperationAgentAuthError,
} from "./operation-agent-auth-core";
import { callIngestRpc, readAgentSecrets, supabaseConfiguration } from "./agent-ingest-store";
import {
  CI_FLEET_SERVER_ID,
  fleetSnapshotFreshness,
  parseFleetSnapshotValue,
  parseStoredFleetSnapshot,
  type CiFleetSnapshot,
  type CiFleetSnapshotPayload,
} from "./ci-fleet-core";

export class CiFleetError extends AgentIngestError {}

export const MAX_CI_FLEET_BODY_BYTES = 4 * 1024;
const MAX_CLOCK_SKEW_SECONDS = 300;

export function parseCiFleetSnapshot(rawBody: Uint8Array): CiFleetSnapshotPayload {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    throw new CiFleetError(400, "invalid_json");
  }

  const parsed = parseFleetSnapshotValue(value);
  if (!parsed) {
    throw new CiFleetError(400, "invalid_payload");
  }

  const sentAt = Date.parse(parsed.sentAt);
  if (Math.abs(Date.now() - sentAt) > MAX_CLOCK_SKEW_SECONDS * 1_000) {
    throw new CiFleetError(401, "expired_request");
  }
  return parsed;
}

export function authenticateCiFleetSnapshot(
  headers: Headers,
  rawBody: Uint8Array,
): { nonce: string; bodySha256: string } {
  try {
    return authenticateOperationAgentWithSecrets(
      headers,
      rawBody,
      CI_FLEET_SERVER_ID,
      readAgentSecrets(CiFleetError),
    );
  } catch (error) {
    if (error instanceof OperationAgentAuthError) {
      throw new CiFleetError(error.status, error.code);
    }
    throw error;
  }
}

export async function persistCiFleetSnapshot(
  payload: CiFleetSnapshotPayload,
  nonce: string,
  bodySha256: string,
): Promise<void> {
  return callIngestRpc(CiFleetError, "insert_ci_fleet_snapshot_v1", {
    p_server_id: payload.serverId,
    p_sent_at: payload.sentAt,
    p_request_nonce: nonce,
    p_body_sha256: bodySha256,
    p_build_queue_messages: payload.buildQueueMessages,
    p_build_queue_oldest_age_seconds: payload.buildQueueOldestAgeSeconds,
    p_dlq_messages: payload.dlqMessages,
    p_running_instances: payload.runningInstances,
  });
}

export type CiFleetView = { state: "ok"; snapshot: CiFleetSnapshot } | { state: "unknown" };

// 保存済みの最新スナップショットを読む。読めない・古い場合は最後の正常状態を
// 保持せず unknown を返す (受け入れ条件: コレクタ停止時に unknown へ遷移)。
export async function getCiFleetView(): Promise<CiFleetView> {
  try {
    const { url, serviceRoleKey } = supabaseConfiguration(CiFleetError);
    const query =
      "ci_fleet_snapshots?select=server_id,sent_at,received_at,build_queue_messages," +
      `build_queue_oldest_age_seconds,dlq_messages,running_instances&server_id=eq.${CI_FLEET_SERVER_ID}`;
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
    const snapshot = parseStoredFleetSnapshot(rows[0]);
    if (!snapshot) return { state: "unknown" };
    if (fleetSnapshotFreshness(snapshot.receivedAt, Date.now()) !== "fresh") {
      return { state: "unknown" };
    }
    return { state: "ok", snapshot };
  } catch {
    return { state: "unknown" };
  }
}
