import "../setup-dom";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { mockGlobalFetch, restoreGlobalFetch } from "../helpers/mock-fetch";
import { DEFAULT_THRESHOLDS, type ThresholdConfig } from "@/lib/monitoring-thresholds";
import {
  fetchThresholdConfig,
  getCachedThresholdConfig,
  setCachedThresholdConfig,
  updateThresholdConfig,
} from "@/lib/threshold-config-client";
import { useThresholdConfig } from "@/hooks/use-threshold-config";

const CUSTOM_THRESHOLDS: ThresholdConfig[] = [
  { metric: "cacheHitRatio", warning: 88, critical: 72, direction: "below", label: "Cache Hit Ratio" },
];

describe("threshold-config-client and useThresholdConfig", () => {
  beforeEach(() => {
    setCachedThresholdConfig(null);
  });

  afterEach(() => {
    cleanup();
    restoreGlobalFetch();
    setCachedThresholdConfig(null);
  });

  test("fetchThresholdConfig loads, validates, and updates the in-memory cache", async () => {
    expect(getCachedThresholdConfig()).toEqual(DEFAULT_THRESHOLDS);

    mockGlobalFetch({
      "/api/threshold-config": {
        ok: true,
        status: 200,
        json: { thresholds: CUSTOM_THRESHOLDS, writable: true, source: "server" },
      },
    });

    const result = await fetchThresholdConfig();
    expect(result.thresholds).toEqual(CUSTOM_THRESHOLDS);
    expect(getCachedThresholdConfig()).toEqual(CUSTOM_THRESHOLDS);
  });

  test("fetchThresholdConfig surfaces server error message and rejects malformed payloads", async () => {
    mockGlobalFetch({
      "/api/threshold-config": { ok: false, status: 500, json: { error: "Store unreadable" } },
    });
    await expect(fetchThresholdConfig()).rejects.toThrow("Store unreadable");

    mockGlobalFetch({
      "/api/threshold-config": { ok: false, status: 502, text: "bad gateway" },
    });
    await expect(fetchThresholdConfig()).rejects.toThrow("Failed to load threshold config (502)");

    mockGlobalFetch({
      "/api/threshold-config": { ok: true, status: 200, json: { thresholds: "not-an-array" } },
    });
    await expect(fetchThresholdConfig()).rejects.toThrow("Invalid threshold config response");
  });

  test("updateThresholdConfig sends PUT and handles errors", async () => {
    mockGlobalFetch({
      "/api/threshold-config": (req) => {
        expect(req.method).toBe("PUT");
        return { ok: true, status: 200, json: { thresholds: CUSTOM_THRESHOLDS, writable: true, source: "server" } };
      },
    });
    const saved = await updateThresholdConfig(CUSTOM_THRESHOLDS);
    expect(saved.thresholds).toEqual(CUSTOM_THRESHOLDS);
    expect(getCachedThresholdConfig()).toEqual(CUSTOM_THRESHOLDS);

    mockGlobalFetch({
      "/api/threshold-config": { ok: false, status: 403, json: { error: "Admin required" } },
    });
    await expect(updateThresholdConfig(CUSTOM_THRESHOLDS)).rejects.toThrow("Admin required");
  });

  test("useThresholdConfig loads on mount, refreshes on visibilitychange, and supports manual refresh", async () => {
    let calls = 0;
    mockGlobalFetch({
      "/api/threshold-config": () => {
        calls++;
        const thresholds = calls === 1 ? DEFAULT_THRESHOLDS : CUSTOM_THRESHOLDS;
        return { ok: true, status: 200, json: { thresholds, writable: true, source: "server" } };
      },
    });

    const { result } = renderHook(() => useThresholdConfig());
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.failed).toBe(false);
    expect(result.current.thresholds).toEqual(DEFAULT_THRESHOLDS);

    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(result.current.thresholds).toEqual(CUSTOM_THRESHOLDS));

    await act(async () => {
      await result.current.refresh();
    });
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  test("useThresholdConfig reports failed=true with defaults on failed first read and clears it after the next good read", async () => {
    // Even if an earlier in-memory cache held custom values, a failed first read falls back to DEFAULT_THRESHOLDS
    setCachedThresholdConfig(CUSTOM_THRESHOLDS);
    let fail = true;
    mockGlobalFetch({
      "/api/threshold-config": () =>
        fail
          ? { ok: false, status: 500, json: { error: "down" } }
          : { ok: true, status: 200, json: { thresholds: CUSTOM_THRESHOLDS, writable: true, source: "server" } },
    });

    const { result } = renderHook(() => useThresholdConfig());
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.ready).toBe(false);
    expect(result.current.thresholds).toEqual(DEFAULT_THRESHOLDS);

    // Another failed refresh keeps failed=true
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.failed).toBe(true);
    expect(result.current.ready).toBe(false);

    // Next good read clears failed and marks ready
    fail = false;
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.failed).toBe(false);
    expect(result.current.ready).toBe(true);
    expect(result.current.thresholds).toEqual(CUSTOM_THRESHOLDS);
  });

  test("a stale initial failure finishing after a successful refresh does not overwrite state", async () => {
    let resolveFirst!: (res: { ok: boolean; status: number; json: unknown }) => void;
    let calls = 0;
    mockGlobalFetch({
      "/api/threshold-config": () => {
        calls++;
        if (calls === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return { ok: true, status: 200, json: { thresholds: CUSTOM_THRESHOLDS, writable: true, source: "server" } };
      },
    });

    const { result } = renderHook(() => useThresholdConfig());
    await waitFor(() => expect(calls).toBe(1));

    // Refresh completes with fresh server thresholds while the initial request is still in flight
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.ready).toBe(true);
    expect(result.current.failed).toBe(false);
    expect(result.current.thresholds).toEqual(CUSTOM_THRESHOLDS);

    // Initial request later fails — must be ignored
    await act(async () => {
      resolveFirst({ ok: false, status: 500, json: { error: "stale failure" } });
      await Promise.resolve();
    });
    expect(result.current.ready).toBe(true);
    expect(result.current.failed).toBe(false);
    expect(result.current.thresholds).toEqual(CUSTOM_THRESHOLDS);
  });
});
