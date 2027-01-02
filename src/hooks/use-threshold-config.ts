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
  const readyRef = useRef(false);
  const requestIdRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const id = ++requestIdRef.current;

    try {
      const response = await fetchThresholdConfig(controller.signal);
      if (!mountedRef.current || requestIdRef.current !== id) return;
      readyRef.current = true;
      setThresholds(response.thresholds);
      setReady(true);
      setFailed(false);
    } catch {
      if (!mountedRef.current || controller.signal.aborted || requestIdRef.current !== id) return;
      if (!readyRef.current) {
        setThresholds(DEFAULT_THRESHOLDS);
        setFailed(true);
      }
    }
  }, []);

  const refresh = useCallback(async () => {
    await load();
  }, [load]);

  useEffect(() => {
    mountedRef.current = true;
    void load();

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void load();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
      controllerRef.current?.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [load]);

  return { thresholds, ready, failed, refresh };
}
