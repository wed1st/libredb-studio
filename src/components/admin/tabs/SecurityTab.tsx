"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Slider } from "@/components/ui/slider";
import { EyeOff, Lock, Activity, KeyRound, Save, RotateCcw, AlertTriangle } from "lucide-react";
import { MaskingSettings } from "@/components/MaskingSettings";
import { DEFAULT_THRESHOLDS, type ThresholdConfig } from "@/lib/monitoring-thresholds";
import { fetchThresholdConfig, updateThresholdConfig } from "@/lib/threshold-config-client";
import { toast } from "sonner";

const MASKING_TAB_LABEL = "Data Masking";
const ACCESS_TAB_LABEL = "Access";
const THRESHOLDS_TAB_LABEL = "Thresholds";
const ACCESS_CARD_TITLE = "Security & Access";
const SUPPORTED_LABEL = "Supported";
const CONFIGURABLE_LABEL = "Configurable";
const THRESHOLDS_CARD_TITLE = "Monitoring Thresholds";
const THRESHOLDS_DESCRIPTION =
  "Configure warning and critical thresholds for monitoring alerts. These values are used by the monitoring dashboard to trigger visual alerts.";
const RESET_LABEL = "Reset Defaults";
const SAVE_LABEL = "Save Config";

export function SecurityTab() {
  return (
    <div className="space-y-6">
      <Tabs defaultValue="masking">
        <TabsList className="bg-transparent border-b border-hairline rounded-none p-0 h-10 w-full justify-start">
          <TabsTrigger
            value="masking"
            className="gap-2 rounded-none border-b-2 border-transparent data-[state=active]:border-brand dark:data-[state=active]:border-brand data-[state=active]:bg-transparent dark:data-[state=active]:bg-transparent data-[state=active]:text-brand dark:data-[state=active]:text-brand text-fg-muted dark:text-fg-muted text-xs px-4"
          >
            <EyeOff className="h-3.5 w-3.5" />
            {MASKING_TAB_LABEL}
          </TabsTrigger>
          <TabsTrigger
            value="access"
            className="gap-2 rounded-none border-b-2 border-transparent data-[state=active]:border-brand dark:data-[state=active]:border-brand data-[state=active]:bg-transparent dark:data-[state=active]:bg-transparent data-[state=active]:text-brand dark:data-[state=active]:text-brand text-fg-muted dark:text-fg-muted text-xs px-4"
          >
            <Lock className="h-3.5 w-3.5" />
            {ACCESS_TAB_LABEL}
          </TabsTrigger>
          <TabsTrigger
            value="thresholds"
            className="gap-2 rounded-none border-b-2 border-transparent data-[state=active]:border-brand dark:data-[state=active]:border-brand data-[state=active]:bg-transparent dark:data-[state=active]:bg-transparent data-[state=active]:text-brand dark:data-[state=active]:text-brand text-fg-muted dark:text-fg-muted text-xs px-4"
          >
            <Activity className="h-3.5 w-3.5" />
            {THRESHOLDS_TAB_LABEL}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="masking" className="mt-4">
          <MaskingSettings />
        </TabsContent>

        <TabsContent value="access" className="mt-4">
          <AccessSummary />
        </TabsContent>

        <TabsContent value="thresholds" className="mt-4">
          <ThresholdSettings />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function AccessSummary() {
  return (
    <div className="grid gap-6 md:grid-cols-2">
      <div className="rounded-xl border border-hairline bg-panel p-5 space-y-3">
        <h3 className="text-sm font-bold text-fg-secondary flex items-center gap-2">
          <Lock className="h-4 w-4 text-brand" />
          {ACCESS_CARD_TITLE}
        </h3>
        <div className="space-y-3 text-sm">
          <div className="flex items-center justify-between">
            <span className="text-fg-muted">Authentication</span>
            <span className="text-fg-secondary">Environment Variable (RBAC)</span>
          </div>
          <Separator className="bg-fill" />
          <div className="flex items-center justify-between">
            <span className="text-fg-muted">API Security</span>
            <div className="flex items-center gap-1.5">
              <KeyRound className="h-3 w-3 text-fg-muted" />
              <span className="text-fg-secondary">JWT / HTTP-only Cookie</span>
            </div>
          </div>
          <Separator className="bg-fill" />
          <div className="flex items-center justify-between">
            <span className="text-fg-muted">Admin Access</span>
            <Badge className="bg-success-tint/10 text-success border border-success-tint/20 text-xs">Enabled</Badge>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-fg-muted">User Access</span>
            <Badge className="bg-success-tint/10 text-success border border-success-tint/20 text-xs">Enabled</Badge>
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-hairline bg-panel p-5 space-y-3">
        <h3 className="text-sm font-bold text-fg-secondary">Connection Security</h3>
        <div className="space-y-3 text-sm">
          <div className="flex items-center justify-between">
            <span className="text-fg-muted">SSL/TLS</span>
            <Badge variant="secondary" className="text-xs">
              {SUPPORTED_LABEL}
            </Badge>
          </div>
          <Separator className="bg-fill" />
          <div className="flex items-center justify-between">
            <span className="text-fg-muted">SSH Tunnel</span>
            <Badge variant="secondary" className="text-xs">
              {SUPPORTED_LABEL}
            </Badge>
          </div>
          <Separator className="bg-fill" />
          <div className="flex items-center justify-between">
            <span className="text-fg-muted">Data Masking</span>
            <Badge variant="secondary" className="text-xs">
              {CONFIGURABLE_LABEL}
            </Badge>
          </div>
        </div>
      </div>
    </div>
  );
}

function serializeThresholds(thresholds: ThresholdConfig[]): string {
  return JSON.stringify(thresholds);
}

function ThresholdSettings() {
  const [thresholds, setThresholds] = useState<ThresholdConfig[]>(DEFAULT_THRESHOLDS);
  const [savedThresholds, setSavedThresholds] = useState<ThresholdConfig[]>(DEFAULT_THRESHOLDS);
  const [writable, setWritable] = useState(true);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadThresholds = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await fetchThresholdConfig();
      setThresholds(response.thresholds);
      setSavedThresholds(response.thresholds);
      setWritable(response.writable);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "Failed to load threshold configuration");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchThresholdConfig(controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return;
        setThresholds(response.thresholds);
        setSavedThresholds(response.thresholds);
        setWritable(response.writable);
        setLoadError(null);
        setLoading(false);
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setLoadError(error instanceof Error ? error.message : "Failed to load threshold configuration");
        setLoading(false);
      });
    return () => controller.abort();
  }, []);

  const hasChanges = useMemo(
    () => writable && loadError === null && serializeThresholds(thresholds) !== serializeThresholds(savedThresholds),
    [writable, loadError, thresholds, savedThresholds],
  );

  const updateThreshold = (index: number, field: "warning" | "critical", value: number) => {
    if (!writable || loading || saving || loadError !== null) return;
    setThresholds((prev) => {
      const updated = [...prev];
      updated[index] = { ...updated[index], [field]: value };
      return updated;
    });
  };

  const handleSave = async () => {
    if (!writable || loading || saving || loadError !== null) return;
    setSaving(true);
    try {
      const response = await updateThresholdConfig(thresholds);
      setThresholds(response.thresholds);
      setSavedThresholds(response.thresholds);
      toast.success("Threshold configuration saved");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to save threshold configuration");
    } finally {
      setSaving(false);
    }
  };

  const handleReset = () => {
    if (!writable || loading || saving || loadError !== null) return;
    setThresholds(DEFAULT_THRESHOLDS);
  };

  const getSliderColors = (threshold: ThresholdConfig) => {
    if (threshold.direction === "above") {
      return { warn: "text-warning", crit: "text-danger" };
    }
    return { warn: "text-warning", crit: "text-danger" };
  };

  const controlsDisabled = !writable || loading || saving || loadError !== null;

  return (
    <div className="space-y-6">
      {!loading && !writable && (
        <div
          data-testid="threshold-readonly-notice"
          className="flex items-start gap-2.5 rounded-lg border border-hairline bg-surface-raised px-3.5 py-2.5 text-xs text-fg-muted"
        >
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-subtle" />
          <span>
            Alert thresholds are read-only in local storage mode and use the built-in defaults. Configure a server{" "}
            <code className="font-mono text-fg-secondary">STORAGE_PROVIDER</code> to edit thresholds for all users.
          </span>
        </div>
      )}

      {loadError && (
        <div
          data-testid="threshold-load-error"
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-danger-tint/30 bg-danger-tint/10 px-3.5 py-2.5 text-xs text-danger"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{loadError}</span>
          </div>
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={loadThresholds}>
            Retry
          </Button>
        </div>
      )}

      <div className="rounded-xl border border-hairline bg-panel p-5">
        <h3 className="text-sm font-bold text-fg-secondary mb-4 flex items-center gap-2">
          <Activity className="h-4 w-4 text-brand" />
          {THRESHOLDS_CARD_TITLE}
        </h3>
        <p className="text-xs text-fg-muted mb-6">{THRESHOLDS_DESCRIPTION}</p>

        <div className="space-y-6">
          {thresholds.map((threshold, index) => {
            const colors = getSliderColors(threshold);
            const isPercent = threshold.metric !== "deadlocks";
            const max = isPercent ? 100 : 20;

            return (
              <div key={threshold.metric} className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-fg-secondary">{threshold.label}</span>
                  <span className="text-xs text-fg-subtle uppercase font-bold">
                    {threshold.direction === "above" ? "Alert when above" : "Alert when below"}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-6">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className={`text-xs font-bold ${colors.warn}`}>Warning</span>
                      <span className="text-xs font-mono text-fg-tertiary">
                        {threshold.warning}
                        {isPercent ? "%" : ""}
                      </span>
                    </div>
                    <Slider
                      value={[threshold.warning]}
                      onValueChange={(v) => updateThreshold(index, "warning", v[0])}
                      max={max}
                      step={1}
                      disabled={controlsDisabled}
                      className="[&_[role=slider]]:bg-warning-tint [&_[role=slider]]:border-warning-tint"
                    />
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className={`text-xs font-bold ${colors.crit}`}>Critical</span>
                      <span className="text-xs font-mono text-fg-tertiary">
                        {threshold.critical}
                        {isPercent ? "%" : ""}
                      </span>
                    </div>
                    <Slider
                      value={[threshold.critical]}
                      onValueChange={(v) => updateThreshold(index, "critical", v[0])}
                      max={max}
                      step={1}
                      disabled={controlsDisabled}
                      className="[&_[role=slider]]:bg-danger-tint [&_[role=slider]]:border-danger-tint"
                    />
                  </div>
                </div>

                {index < thresholds.length - 1 && <Separator className="bg-fill" />}
              </div>
            );
          })}
        </div>

        <div className="flex items-center justify-end gap-2 mt-6 pt-4 border-t border-hairline">
          <Button
            variant="ghost"
            size="sm"
            className="text-fg-muted hover:text-fg-secondary"
            onClick={handleReset}
            disabled={controlsDisabled}
          >
            <RotateCcw className="w-3.5 h-3.5 mr-1.5" />
            {RESET_LABEL}
          </Button>
          <Button
            size="sm"
            className="bg-brand-solid hover:bg-brand-solid-hover text-white"
            onClick={handleSave}
            disabled={!hasChanges || saving}
          >
            <Save className="w-3.5 h-3.5 mr-1.5" />
            {SAVE_LABEL}
          </Button>
        </div>
      </div>
    </div>
  );
}
