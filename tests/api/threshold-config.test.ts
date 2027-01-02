import { beforeEach, describe, expect, mock, test } from "bun:test";
import { NextRequest } from "next/server";
import { clearRateLimitState } from "@/lib/api/rate-limit";
import { DEFAULT_THRESHOLDS, type ThresholdConfig } from "@/lib/monitoring-thresholds";
import type { DeploymentMetaStore, LegacyUserConfigRow } from "@/lib/storage/types";

let mockSession: { username: string; role: "admin" | "user" } | null = {
  username: "admin@test.com",
  role: "admin",
};

mock.module("@/lib/auth", () => ({
  getSession: async () => mockSession,
  readSession: mock(async () =>
    mockSession ? { kind: "authenticated", session: mockSession } : { kind: "anonymous" },
  ),
}));

let storedThresholds: string | null = null;
let legacyRows: LegacyUserConfigRow[] = [];
let serverMode = true;
let throwOnStore = false;

const mockStore: DeploymentMetaStore = {
  getDeploymentMeta: mock(async () => {
    if (throwOnStore) throw new Error("store failure");
    return storedThresholds;
  }),
  setDeploymentMeta: mock(async (_key: string, value: string) => {
    if (throwOnStore) throw new Error("store write failure");
    storedThresholds = value;
  }),
  async initializeDeploymentMeta<TDecision extends { readonly serialized: string }>(
    _key: string,
    _legacyCollection: string,
    decide: (rows: readonly LegacyUserConfigRow[]) => TDecision,
  ) {
    if (throwOnStore) throw new Error("store init failure");
    if (storedThresholds !== null) return { outcome: "existing" as const, value: storedThresholds };
    const decision = decide(legacyRows);
    storedThresholds = decision.serialized;
    return { outcome: "initialized" as const, value: decision.serialized, decision };
  },
};

mock.module("@/lib/storage/factory", () => ({
  getStorageProvider: async () => (serverMode ? mockStore : null),
  isServerStorageEnabled: () => serverMode,
}));

import { GET, PUT } from "@/app/api/threshold-config/route";
import {
  THRESHOLD_CONFIG_MAX_BYTES,
  decideInitialThresholdConfig,
  parseStoredThresholdConfigJson,
  startThresholdConfigInit,
  validateThresholdConfig,
} from "@/lib/threshold-config-service";

function makePutRequest(body: unknown, rawBody?: string) {
  return new NextRequest("http://localhost/api/threshold-config", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: rawBody ?? JSON.stringify(body),
  });
}

const CUSTOM_THRESHOLDS: ThresholdConfig[] = [
  { metric: "cacheHitRatio", warning: 88, critical: 70, direction: "below", label: "Cache Hit Ratio" },
  { metric: "connectionPercent", warning: 60, critical: 85, direction: "above", label: "Connection Usage" },
];

describe("/api/threshold-config", () => {
  beforeEach(() => {
    clearRateLimitState();
    mockSession = { username: "admin@test.com", role: "admin" };
    storedThresholds = null;
    legacyRows = [];
    serverMode = true;
    throwOnStore = false;
  });

  test("GET requires authentication and sets Cache-Control: no-store", async () => {
    mockSession = null;
    const res = await GET(new NextRequest("http://localhost/api/threshold-config"));
    expect(res.status).toBe(401);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  test("GET allows any signed-in user to read thresholds", async () => {
    mockSession = { username: "user@test.com", role: "user" };
    const res = await GET(new NextRequest("http://localhost/api/threshold-config"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const json = await res.json();
    expect(json).toEqual({
      thresholds: DEFAULT_THRESHOLDS,
      writable: true,
      source: "server",
    });
  });

  test("GET in local mode returns read-only defaults", async () => {
    serverMode = false;
    const res = await GET(new NextRequest("http://localhost/api/threshold-config"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      thresholds: DEFAULT_THRESHOLDS,
      writable: false,
      source: "default",
    });
  });

  test("GET returns 500 on store error or corrupted stored JSON", async () => {
    throwOnStore = true;
    const storeErr = await GET(new NextRequest("http://localhost/api/threshold-config"));
    expect(storeErr.status).toBe(500);

    throwOnStore = false;
    storedThresholds = "{not-json";
    const corruptErr = await GET(new NextRequest("http://localhost/api/threshold-config"));
    expect(corruptErr.status).toBe(500);

    storedThresholds = JSON.stringify({ notAnArray: true });
    const invalidErr = await GET(new NextRequest("http://localhost/api/threshold-config"));
    expect(invalidErr.status).toBe(500);
  });

  test("PUT requires authentication and admin role (403 for non-admin)", async () => {
    mockSession = null;
    const unauth = await PUT(makePutRequest({ thresholds: DEFAULT_THRESHOLDS }));
    expect(unauth.status).toBe(401);

    mockSession = { username: "user@test.com", role: "user" };
    const forbidden = await PUT(makePutRequest({ thresholds: DEFAULT_THRESHOLDS }));
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ code: "ADMIN_REQUIRED" });
  });

  test("PUT persists thresholds as admin and another user reads them back", async () => {
    const putRes = await PUT(makePutRequest({ thresholds: CUSTOM_THRESHOLDS }));
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toEqual({
      writable: true,
      source: "server",
      thresholds: CUSTOM_THRESHOLDS,
    });

    mockSession = { username: "user@test.com", role: "user" };
    const getRes = await GET(new NextRequest("http://localhost/api/threshold-config"));
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({
      writable: true,
      source: "server",
      thresholds: CUSTOM_THRESHOLDS,
    });
  });

  test("PUT returns 400 on wrong shape, 413 on oversized body, 409 in local mode, and 500 on store error", async () => {
    expect((await PUT(makePutRequest(null, "{bad"))).status).toBe(400);
    expect((await PUT(makePutRequest({}))).status).toBe(400);
    expect((await PUT(makePutRequest({ thresholds: "not-an-array" }))).status).toBe(400);
    expect((await PUT(makePutRequest({ thresholds: ["not-an-object"] }))).status).toBe(400);
    expect(
      (
        await PUT(
          makePutRequest({
            thresholds: [{ metric: "x", warning: 1, critical: 2, direction: "above", label: "X", extra: true }],
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await PUT(
          makePutRequest({
            thresholds: [{ metric: "", warning: 1, critical: 2, direction: "above", label: "X" }],
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await PUT(
          makePutRequest({
            thresholds: [
              { metric: "dup", warning: 1, critical: 2, direction: "above", label: "A" },
              { metric: " dup ", warning: 3, critical: 4, direction: "above", label: "B" },
            ],
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await PUT(
          makePutRequest({
            thresholds: [{ metric: "x", warning: 1, critical: 2, direction: "above", label: "  " }],
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await PUT(
          makePutRequest({
            thresholds: [{ metric: "x", warning: 1, critical: 2, direction: "sideways", label: "X" }],
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await PUT(
          makePutRequest({
            thresholds: [{ metric: "x", warning: -1, critical: 2, direction: "above", label: "X" }],
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await PUT(
          makePutRequest({
            thresholds: [{ metric: "x", warning: 1, critical: -5, direction: "above", label: "X" }],
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      validateThresholdConfig(
        Array.from({ length: 51 }, (_, i) => ({
          metric: `m${i}`,
          warning: 1,
          critical: 2,
          direction: "above",
          label: `M${i}`,
        })),
      ).ok,
    ).toBe(false);

    const tooLarge = await PUT(makePutRequest(null, " ".repeat(THRESHOLD_CONFIG_MAX_BYTES + 10)));
    expect(tooLarge.status).toBe(413);

    serverMode = false;
    expect((await PUT(makePutRequest({ thresholds: DEFAULT_THRESHOLDS }))).status).toBe(409);

    serverMode = true;
    throwOnStore = true;
    expect((await PUT(makePutRequest({ thresholds: DEFAULT_THRESHOLDS }))).status).toBe(500);
  });

  test("first-boot migration adopts single/matching admin rows and keeps defaults on differing admin rows", async () => {
    const readStored = () => (storedThresholds ? parseStoredThresholdConfigJson(storedThresholds) : null);

    // 1 admin row + 1 non-admin row -> adopts admin
    legacyRows = [
      { userId: "admin@test.com", data: JSON.stringify(CUSTOM_THRESHOLDS), isAdmin: true },
      { userId: "user@test.com", data: JSON.stringify([]), isAdmin: false },
    ];
    await startThresholdConfigInit();
    expect(readStored()).toEqual(CUSTOM_THRESHOLDS);

    // Two matching admin rows (different order) -> still adopted
    storedThresholds = null;
    legacyRows = [
      { userId: "admin1@test.com", data: JSON.stringify(CUSTOM_THRESHOLDS), isAdmin: true },
      { userId: "admin2@test.com", data: JSON.stringify([...CUSTOM_THRESHOLDS].reverse()), isAdmin: true },
    ];
    await startThresholdConfigInit();
    expect(readStored()).toEqual(CUSTOM_THRESHOLDS);

    // Two differing admin rows -> defaults stay
    storedThresholds = null;
    legacyRows = [
      { userId: "admin1@test.com", data: JSON.stringify(CUSTOM_THRESHOLDS), isAdmin: true },
      {
        userId: "admin2@test.com",
        data: JSON.stringify([
          { metric: "deadlocks", warning: 2, critical: 9, direction: "above", label: "Deadlocks" },
        ]),
        isAdmin: true,
      },
    ];
    await startThresholdConfigInit();
    expect(readStored()).toEqual(DEFAULT_THRESHOLDS);

    // OIDC row (isAdmin: null) + corrupt row
    const oidcDecision = decideInitialThresholdConfig([
      { userId: "sub:oidc-admin", data: JSON.stringify(CUSTOM_THRESHOLDS), isAdmin: null },
      { userId: "broken", data: "{bad", isAdmin: true },
    ]);
    expect(oidcDecision.adoptedFrom).toBe("sub:oidc-admin");
    expect(oidcDecision.thresholds).toEqual(CUSTOM_THRESHOLDS);

    // Local mode and store failure do not throw in startThresholdConfigInit
    serverMode = false;
    await expect(startThresholdConfigInit()).resolves.toBeUndefined();
    serverMode = true;
    throwOnStore = true;
    await expect(startThresholdConfigInit()).resolves.toBeUndefined();
  });
});
