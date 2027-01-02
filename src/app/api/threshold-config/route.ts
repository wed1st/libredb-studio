/**
 * GET /api/threshold-config — returns the deployment-wide monitoring alert thresholds for any signed-in user.
 * PUT /api/threshold-config — updates the deployment-wide thresholds (admin only, server storage mode).
 */

import { NextResponse } from "next/server";
import { readBoundedJson } from "@/lib/api/bounded-json";
import { clientAddress } from "@/lib/api/client-address";
import { createErrorResponse } from "@/lib/api/errors";
import { isJsonObject } from "@/lib/api/json-object-body";
import { adminRequiredResponse, auditRoleDenial, guardRoute } from "@/lib/api/require-session";
import { emitAuditEvent } from "@/lib/audit";
import { THRESHOLD_CONFIG_MAX_BYTES, readThresholdConfig, writeThresholdConfig } from "@/lib/threshold-config-service";

const GET_ROUTE = "GET /api/threshold-config";
const PUT_ROUTE = "PUT /api/threshold-config";

function uncached(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(request: Request) {
  const guard = await guardRoute({ route: GET_ROUTE, bucket: "query", request });
  if ("response" in guard) return uncached(guard.response);

  try {
    const payload = await readThresholdConfig();
    return uncached(NextResponse.json(payload));
  } catch (error) {
    return uncached(createErrorResponse(error, { route: GET_ROUTE }));
  }
}

export async function PUT(request: Request) {
  const guard = await guardRoute({ route: PUT_ROUTE, bucket: "settings", request });
  if ("response" in guard) return uncached(guard.response);

  if (guard.session.role !== "admin") {
    auditRoleDenial({ route: PUT_ROUTE, session: guard.session, request });
    return uncached(adminRequiredResponse());
  }

  try {
    const read = await readBoundedJson(request, THRESHOLD_CONFIG_MAX_BYTES);
    if (!read.ok) {
      const error =
        read.reason === "too_large"
          ? `Request body exceeds maximum size of ${THRESHOLD_CONFIG_MAX_BYTES} bytes`
          : "Invalid JSON in request body";
      return uncached(NextResponse.json({ error }, { status: read.status }));
    }
    if (!isJsonObject(read.body) || read.body.thresholds === undefined) {
      return uncached(NextResponse.json({ error: "Missing required field: thresholds" }, { status: 400 }));
    }

    const result = await writeThresholdConfig(read.body.thresholds);
    if (!result.ok) {
      return uncached(NextResponse.json({ error: result.error }, { status: result.status }));
    }

    emitAuditEvent({
      type: "threshold_config",
      action: "updated",
      target: "threshold_config",
      user: guard.session.username,
      result: "success",
      ip: clientAddress(request),
    });

    return uncached(NextResponse.json(result.response));
  } catch (error) {
    return uncached(createErrorResponse(error, { route: PUT_ROUTE }));
  }
}
