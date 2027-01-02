/**
 * Server-side deployment-wide monitoring threshold configuration service (#4173).
 *
 * - Server storage providers: store one config in `storage_meta` (`threshold_config`), reusing
 *   `DeploymentMetaStore` from #2573. On first boot / first read, migrates legacy per-admin
 *   `threshold_config` rows from `user_storage` (adopting a single admin row — or matching admin
 *   rows — and falling back to `DEFAULT_THRESHOLDS` with a warning when multiple differing admin
 *   rows exist).
 * - Zero-config (`local`): read-only `DEFAULT_THRESHOLDS`.
 */

import { isJsonObject } from "@/lib/api/json-object-body";
import { logger } from "@/lib/logger";
import { DEFAULT_THRESHOLDS, type ThresholdConfig } from "@/lib/monitoring-thresholds";
import { getStorageProvider, isServerStorageEnabled } from "@/lib/storage/factory";
import {
  type DeploymentMetaStore,
  LEGACY_THRESHOLD_CONFIG_COLLECTION,
  type LegacyUserConfigRow,
  THRESHOLD_CONFIG_META_KEY,
} from "@/lib/storage/types";

export const THRESHOLD_CONFIG_MAX_BYTES = 64 * 1024;
const MAX_THRESHOLD_COUNT = 50;
const ALLOWED_THRESHOLD_KEYS = new Set(["metric", "warning", "critical", "direction", "label"]);

export type ThresholdConfigSource = "server" | "default";

export interface ThresholdConfigResponse {
  readonly thresholds: ThresholdConfig[];
  readonly writable: boolean;
  readonly source: ThresholdConfigSource;
}

export interface ThresholdConfigInitDecision {
  readonly thresholds: ThresholdConfig[];
  readonly serialized: string;
  readonly adoptedFrom?: string;
  readonly unmergedAdminCount?: number;
}

export type ValidateThresholdConfigResult =
  { readonly ok: true; readonly thresholds: ThresholdConfig[] } | { readonly ok: false; readonly error: string };

const LOCAL_READ_ONLY_ERROR =
  "Alert thresholds are read-only in local storage mode. Enable a server STORAGE_PROVIDER to edit thresholds.";

function cloneDefaults(): ThresholdConfig[] {
  return structuredClone(DEFAULT_THRESHOLDS);
}

function canonicalKey(thresholds: readonly ThresholdConfig[]): string {
  const sorted = [...thresholds].sort((a, b) => a.metric.localeCompare(b.metric));
  return JSON.stringify(sorted);
}

/**
 * Validate a candidate threshold config array received from `PUT /api/threshold-config`
 * or read from storage. Rejects non-arrays, unknown fields, duplicate metrics, non-finite
 * or negative numbers, and invalid directions.
 */
export function validateThresholdConfig(raw: unknown): ValidateThresholdConfigResult {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "thresholds must be an array" };
  }
  if (raw.length > MAX_THRESHOLD_COUNT) {
    return { ok: false, error: `thresholds cannot exceed ${MAX_THRESHOLD_COUNT} entries` };
  }

  const seenMetrics = new Set<string>();
  const normalized: ThresholdConfig[] = [];

  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!isJsonObject(entry)) {
      return { ok: false, error: `thresholds[${i}] must be a JSON object` };
    }
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_THRESHOLD_KEYS.has(key)) {
        return { ok: false, error: `thresholds[${i}] contains unknown key: ${key}` };
      }
    }

    const { metric, warning, critical, direction, label } = entry;
    if (typeof metric !== "string" || metric.trim().length === 0) {
      return { ok: false, error: `thresholds[${i}].metric must be a non-empty string` };
    }
    const normalizedMetric = metric.trim();
    if (seenMetrics.has(normalizedMetric)) {
      return { ok: false, error: `Duplicate threshold metric: ${normalizedMetric}` };
    }
    seenMetrics.add(normalizedMetric);

    if (typeof label !== "string" || label.trim().length === 0) {
      return { ok: false, error: `thresholds[${i}].label must be a non-empty string` };
    }
    if (direction !== "above" && direction !== "below") {
      return { ok: false, error: `thresholds[${i}].direction must be "above" or "below"` };
    }
    if (typeof warning !== "number" || !Number.isFinite(warning) || warning < 0) {
      return { ok: false, error: `thresholds[${i}].warning must be a finite non-negative number` };
    }
    if (typeof critical !== "number" || !Number.isFinite(critical) || critical < 0) {
      return { ok: false, error: `thresholds[${i}].critical must be a finite non-negative number` };
    }

    normalized.push({
      metric: normalizedMetric,
      warning,
      critical,
      direction,
      label: label.trim(),
    });
  }

  return { ok: true, thresholds: normalized };
}

/** Parse a legacy per-user `threshold_config` JSON row; returns null if malformed. */
function parseThresholdConfigJson(raw: string): ThresholdConfig[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = validateThresholdConfig(parsed);
    return result.ok ? result.thresholds : null;
  } catch {
    return null;
  }
}

/**
 * Parse a `storage_meta` `threshold_config` JSON row. Throws on corruption so an unreadable
 * deployment config is surfaced as an error rather than silently overwritten with defaults.
 */
export function parseStoredThresholdConfigJson(raw: string): ThresholdConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Stored threshold_config in storage_meta is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const result = validateThresholdConfig(parsed);
  if (!result.ok) {
    throw new Error(`Stored threshold_config in storage_meta is invalid: ${result.error}`);
  }
  return result.thresholds;
}

/**
 * Pure migration / initial-value decision over any legacy per-user `threshold_config` rows (#4173).
 *
 * Rules:
 * - Ignore rows belonging to known non-admin accounts (`isAdmin === false`).
 * - Ignore corrupted rows that do not parse as a valid threshold array.
 * - If exactly one admin candidate row exists, or all admin candidates hold identical values,
 *   adopt that value as the deployment threshold config.
 * - If two or more admin candidate rows differ, keep `DEFAULT_THRESHOLDS` and report
 *   `unmergedAdminCount` so the caller logs a warning for admin review.
 */
export function decideInitialThresholdConfig(legacyRows: readonly LegacyUserConfigRow[]): ThresholdConfigInitDecision {
  const candidates: { readonly userId: string; readonly thresholds: ThresholdConfig[] }[] = [];
  for (const row of legacyRows) {
    if (row.isAdmin === false) continue;
    const parsed = parseThresholdConfigJson(row.data);
    if (parsed) candidates.push({ userId: row.userId, thresholds: parsed });
  }

  if (candidates.length === 1) {
    return {
      thresholds: candidates[0].thresholds,
      serialized: JSON.stringify(candidates[0].thresholds),
      adoptedFrom: candidates[0].userId,
    };
  }

  if (candidates.length > 1) {
    const distinct = new Set(candidates.map((c) => canonicalKey(c.thresholds)));
    if (distinct.size === 1) {
      return {
        thresholds: candidates[0].thresholds,
        serialized: JSON.stringify(candidates[0].thresholds),
        adoptedFrom: candidates[0].userId,
      };
    }
    const defaults = cloneDefaults();
    return {
      thresholds: defaults,
      serialized: JSON.stringify(defaults),
      unmergedAdminCount: candidates.length,
    };
  }

  const defaults = cloneDefaults();
  return { thresholds: defaults, serialized: JSON.stringify(defaults) };
}

/**
 * Ensure the server store holds a deployment-wide threshold config, running the one-time
 * legacy migration when no config has been persisted yet.
 */
export async function ensureServerThresholdConfig(store: DeploymentMetaStore): Promise<ThresholdConfig[]> {
  const existing = await store.getDeploymentMeta(THRESHOLD_CONFIG_META_KEY);
  if (existing !== null) return parseStoredThresholdConfigJson(existing);

  const init = await store.initializeDeploymentMeta(
    THRESHOLD_CONFIG_META_KEY,
    LEGACY_THRESHOLD_CONFIG_COLLECTION,
    (legacyRows) => decideInitialThresholdConfig(legacyRows),
  );
  if (init.outcome === "existing") return parseStoredThresholdConfigJson(init.value);

  const { decision } = init;
  if (decision.adoptedFrom !== undefined) {
    logger.info("Adopted legacy admin threshold_config as deployment alert thresholds", {
      userId: decision.adoptedFrom,
    });
  } else if (decision.unmergedAdminCount !== undefined) {
    logger.warn(
      "Multiple differing legacy admin threshold_config rows found; starting deployment alert thresholds from defaults without merging — review Admin > Security > Thresholds",
      { count: decision.unmergedAdminCount },
    );
  }

  return decision.thresholds;
}

/** Read the deployment-wide threshold config for `GET /api/threshold-config`. */
export async function readThresholdConfig(): Promise<ThresholdConfigResponse> {
  const provider = await getStorageProvider();
  if (provider !== null) {
    const thresholds = await ensureServerThresholdConfig(provider);
    return { thresholds, writable: true, source: "server" };
  }
  return {
    thresholds: cloneDefaults(),
    writable: false,
    source: "default",
  };
}

export type WriteThresholdConfigResult =
  | { readonly ok: true; readonly response: ThresholdConfigResponse }
  | { readonly ok: false; readonly status: 400 | 409; readonly error: string };

/** Validate and persist a new deployment-wide threshold config for `PUT /api/threshold-config`. */
export async function writeThresholdConfig(rawThresholds: unknown): Promise<WriteThresholdConfigResult> {
  const provider = await getStorageProvider();
  if (provider === null) {
    return { ok: false, status: 409, error: LOCAL_READ_ONLY_ERROR };
  }

  const validated = validateThresholdConfig(rawThresholds);
  if (!validated.ok) {
    return { ok: false, status: 400, error: validated.error };
  }

  await provider.setDeploymentMeta(THRESHOLD_CONFIG_META_KEY, JSON.stringify(validated.thresholds));
  return {
    ok: true,
    response: { thresholds: validated.thresholds, writable: true, source: "server" },
  };
}

/**
 * Best-effort first-boot initialization in server storage mode (called from `src/instrumentation.ts`).
 * Does not block or fail boot if the external store is temporarily unavailable; the first request retries.
 */
export async function startThresholdConfigInit(): Promise<void> {
  if (!isServerStorageEnabled()) return;
  try {
    const provider = await getStorageProvider();
    if (provider !== null) {
      await ensureServerThresholdConfig(provider);
    }
  } catch (error) {
    logger.warn("Initial threshold config check at boot deferred to first request", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
