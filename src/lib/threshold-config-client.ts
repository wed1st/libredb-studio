/**
 * Client-side API helpers and in-memory cache for deployment-wide alert thresholds (#4173).
 */

import { appFetch } from "@/lib/config/base-path";
import { DEFAULT_THRESHOLDS, type ThresholdConfig } from "@/lib/monitoring-thresholds";
import type { ThresholdConfigResponse } from "@/lib/threshold-config-service";

let cachedThresholds: ThresholdConfig[] | null = null;

export function getCachedThresholdConfig(): ThresholdConfig[] {
  return cachedThresholds ?? DEFAULT_THRESHOLDS;
}

export function setCachedThresholdConfig(thresholds: ThresholdConfig[] | null): void {
  cachedThresholds = thresholds;
}

function parseResponsePayload(data: Partial<ThresholdConfigResponse> | null): ThresholdConfigResponse {
  if (!data || typeof data !== "object" || !Array.isArray(data.thresholds)) {
    throw new Error("Invalid threshold config response");
  }
  const validated = data as ThresholdConfigResponse;
  setCachedThresholdConfig(validated.thresholds);
  return validated;
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: string };
    if (typeof body.error === "string" && body.error) return body.error;
  } catch {
    // Keep status-based fallback message
  }
  return fallback;
}

export async function fetchThresholdConfig(signal?: AbortSignal): Promise<ThresholdConfigResponse> {
  const response = await appFetch("/api/threshold-config", {
    cache: "no-store",
    signal,
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, `Failed to load threshold config (${response.status})`));
  }
  return parseResponsePayload((await response.json()) as Partial<ThresholdConfigResponse> | null);
}

export async function updateThresholdConfig(thresholds: ThresholdConfig[]): Promise<ThresholdConfigResponse> {
  const response = await appFetch("/api/threshold-config", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ thresholds }),
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, `Failed to save threshold config (${response.status})`));
  }
  return parseResponsePayload((await response.json()) as Partial<ThresholdConfigResponse> | null);
}
