import {
  authenticateCiFleetSnapshot,
  CiFleetError,
  MAX_CI_FLEET_BODY_BYTES,
  parseCiFleetSnapshot,
  persistCiFleetSnapshot,
} from "../../../../lib/ci-fleet";
import { readLimitedBody } from "../../../../lib/agent-ingest-body";
import { agentIngestErrorResponse, agentIngestJson } from "../../../../lib/agent-ingest-response";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const RESPONSE_POLICY = { retryAfterSeconds: 10 };

export async function POST(request: Request) {
  try {
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      throw new CiFleetError(415, "unsupported_media_type");
    }

    const declaredLength = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_CI_FLEET_BODY_BYTES) {
      throw new CiFleetError(413, "payload_too_large");
    }

    const rawBody = await readLimitedBody(
      request,
      MAX_CI_FLEET_BODY_BYTES,
      () => new CiFleetError(413, "payload_too_large"),
    );
    if (rawBody.byteLength === 0) {
      throw new CiFleetError(400, "empty_payload");
    }

    const payload = parseCiFleetSnapshot(rawBody);
    const authentication = authenticateCiFleetSnapshot(request.headers, rawBody);
    await persistCiFleetSnapshot(payload, authentication.nonce, authentication.bodySha256);

    return agentIngestJson(
      { accepted: true, receivedAt: new Date().toISOString() },
      202,
      RESPONSE_POLICY,
    );
  } catch (error) {
    const response = agentIngestErrorResponse(error, RESPONSE_POLICY);
    if (response) return response;

    console.error("CI fleet ingest APIで予期しないエラーが発生しました");
    return agentIngestJson({ accepted: false, error: "internal_error" }, 500, RESPONSE_POLICY);
  }
}
