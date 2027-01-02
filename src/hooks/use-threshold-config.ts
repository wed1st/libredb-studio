"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULT_THRESHOLDS, type ThresholdConfig } from "@/lib/monitoring-thresholds";
import { fetchThresholdConfig, getCachedThresholdConfig } from "@/lib/threshold-config-client";

export interface UseThresholdConfigResult {
  readonly thresholds: ThresholdConfig[];
  readonly ready: boolean;
  /** True when the initial fetch failed and no server thresholds have been loaded yet. */
  readonly failed: boolean;
  readonly refresh: () => Promise<void>;
}

/**
 * Fetches the deployment-wide alert thresholds from `GET /api/threshold-config` on mount,
 * whenever the browser tab becomes visible again, and on demand.
 */
export function useThresholdConfig(): UseThresholdConfigResult {
  const [thresholds, setThresholds] = useState<ThresholdConfig[]>(() => getCachedThresholdConfig());
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const mountedRef = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const response = await fetchThresholdConfig();
      if (!mountedRef.current) return;
      setThresholds(response.thresholds);
      setReady(true);
      setFailed(false);
    } catch {
      // Keep the latest known thresholds (or defaults) on transient failure
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();

    void fetchThresholdConfig(controller.signal)
      .then((response) => {
        if (!mountedRef.current) return;
        setThresholds(response.thresholds);
        setReady(true);
        setFailed(false);
      })
      .catch(() => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setThresholds(DEFAULT_THRESHOLDS);
        setFailed(true);
      });

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void refresh();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      mountedRef.current = false;
      controller.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [refresh]);

  return { thresholds, ready, failed, refresh };
}
