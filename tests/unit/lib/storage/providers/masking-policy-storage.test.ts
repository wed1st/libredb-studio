import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DEFAULT_MASKING_CONFIG, type MaskingConfig } from "@/lib/data-masking";
import { StoredMaskingPolicyError } from "@/lib/masking-policy-config";
import { decideInitialMaskingPolicy, ensureServerMaskingPolicy } from "@/lib/masking-policy-service";
import { DEFAULT_THRESHOLDS, type ThresholdConfig } from "@/lib/monitoring-thresholds";
import { ACCOUNTS, STORAGE_META, USER_STORAGE } from "@/lib/storage/document-tables";
import { withCredentialEncryption } from "@/lib/storage/encrypting-provider";
import { LibreDBStorageProvider } from "@/lib/storage/providers/libredb";
import { SQLiteStorageProvider } from "@/lib/storage/providers/sqlite";
import {
  LEGACY_MASKING_CONFIG_COLLECTION,
  LEGACY_THRESHOLD_CONFIG_COLLECTION,
  MASKING_POLICY_META_KEY,
  THRESHOLD_CONFIG_META_KEY,
  type StorageCollection,
} from "@/lib/storage/types";
import { decideInitialThresholdConfig, ensureServerThresholdConfig } from "@/lib/threshold-config-service";

// ── In-memory fake for PostgresStorageProvider SQL queries ───────────────────

interface FakePgState {
  storageMeta: Map<string, string>;
  userStorage: { user_id: string; collection: string; data: string }[];
  accounts: Map<string, string>; // email -> role
}

const pgState: FakePgState = {
  storageMeta: new Map(),
  userStorage: [],
  accounts: new Map(),
};

async function fakePgQuery(sql: string, params: unknown[] = []) {
  const normalized = sql.replace(/\s+/g, " ").trim();
  if (normalized.startsWith("SELECT value FROM") && normalized.includes("storage_meta")) {
    const val = pgState.storageMeta.get(String(params[0]));
    return { rows: val === undefined ? [] : [{ value: val }] };
  }
  if (normalized.startsWith("INSERT INTO") && normalized.includes("storage_meta")) {
    pgState.storageMeta.set(String(params[0]), String(params[1]));
    return { rows: [] };
  }
  if (normalized.includes("LEFT JOIN") && normalized.includes("user_storage")) {
    const collection = String(params[0]);
    const rows = pgState.userStorage
      .filter((r) => r.collection === collection)
      .sort((a, b) => a.user_id.localeCompare(b.user_id))
      .map((r) => ({ user_id: r.user_id, data: r.data, role: pgState.accounts.get(r.user_id) ?? null }));
    return { rows };
  }
  if (normalized.startsWith("SELECT collection, data FROM") && normalized.includes("user_storage")) {
    const userId = String(params[0]);
    return { rows: pgState.userStorage.filter((r) => r.user_id === userId) };
  }
  return { rows: [] };
}

mock.module("pg", () => ({
  Pool: class extends EventEmitter {
    query = fakePgQuery;
    connect = async () => Object.assign(new EventEmitter(), { query: fakePgQuery, release: () => {} });
    end = async () => {};
  },
}));

import { PostgresStorageProvider } from "@/lib/storage/providers/postgres";

const DISABLED_POLICY: MaskingConfig = {
  ...DEFAULT_MASKING_CONFIG,
  enabled: false,
  roleSettings: {
    admin: { canToggle: true, canReveal: true },
    user: { canToggle: true, canReveal: false },
  },
};

const CUSTOM_THRESHOLDS_A: ThresholdConfig[] = [
  { metric: "cacheHitRatio", warning: 88, critical: 72, direction: "below", label: "Cache Hit Ratio" },
  { metric: "connectionPercent", warning: 65, critical: 85, direction: "above", label: "Connection Usage" },
];

const CUSTOM_THRESHOLDS_B: ThresholdConfig[] = [
  { metric: "cacheHitRatio", warning: 75, critical: 60, direction: "below", label: "Cache Hit Ratio" },
];

describe("SQLiteStorageProvider deployment meta & migrations", () => {
  let dir: string;
  let dbPath: string;
  let provider: SQLiteStorageProvider;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "libredb-sqlite-masking-"));
    dbPath = join(dir, "store.db");
    provider = new SQLiteStorageProvider(dbPath);
    await provider.initialize();
  });

  afterEach(async () => {
    await provider.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("round-trips deployment masking policy through storage_meta and encrypting decorator", async () => {
    const wrapped = withCredentialEncryption(provider);
    expect(await wrapped.getDeploymentMeta(MASKING_POLICY_META_KEY)).toBeNull();

    const init = await wrapped.initializeDeploymentMeta(
      MASKING_POLICY_META_KEY,
      LEGACY_MASKING_CONFIG_COLLECTION,
      (rows) => decideInitialMaskingPolicy(rows),
    );
    expect(init.outcome).toBe("initialized");

    await wrapped.setDeploymentMeta(MASKING_POLICY_META_KEY, JSON.stringify(DISABLED_POLICY));
    expect(await ensureServerMaskingPolicy(wrapped)).toEqual(DISABLED_POLICY);
  });

  test("migrates a single legacy admin masking_config row and stops reading it in getAllData", async () => {
    const raw = new Database(dbPath);
    raw
      .prepare(
        "INSERT INTO accounts (email, password_hash, role, disabled, session_version, created_at, updated_at) VALUES (?, 'h', ?, 0, 1, 't', 't')",
      )
      .run("admin@example.com", "admin");
    raw
      .prepare(
        "INSERT INTO accounts (email, password_hash, role, disabled, session_version, created_at, updated_at) VALUES (?, 'h', ?, 0, 1, 't', 't')",
      )
      .run("user@example.com", "user");
    raw
      .prepare("INSERT INTO user_storage (user_id, collection, data) VALUES (?, ?, ?)")
      .run("admin@example.com", LEGACY_MASKING_CONFIG_COLLECTION, JSON.stringify(DISABLED_POLICY));
    raw
      .prepare("INSERT INTO user_storage (user_id, collection, data) VALUES (?, ?, ?)")
      .run("user@example.com", LEGACY_MASKING_CONFIG_COLLECTION, JSON.stringify(DEFAULT_MASKING_CONFIG));
    raw
      .prepare("INSERT INTO user_storage (user_id, collection, data) VALUES (?, ?, ?)")
      .run("admin@example.com", "active_connection_id", JSON.stringify("conn-1"));
    raw.close();

    const policy = await ensureServerMaskingPolicy(provider);
    expect(policy.enabled).toBe(true);
    expect(policy.roleSettings.user.canToggle).toBe(true);

    // Calling initializeDeploymentMeta again returns existing without invoking decide
    const second = await provider.initializeDeploymentMeta(
      MASKING_POLICY_META_KEY,
      LEGACY_MASKING_CONFIG_COLLECTION,
      () => {
        throw new Error("should not run again");
      },
    );
    expect(second.outcome).toBe("existing");

    // Old masking_config rows are no longer returned by getAllData
    const adminData = await provider.getAllData("admin@example.com");
    expect(adminData.active_connection_id).toBe("conn-1");
    expect((adminData as Record<string, unknown>).masking_config).toBeUndefined();
  });

  test("falls back to defaults without merging when two legacy admin masking rows exist", async () => {
    const raw = new Database(dbPath);
    for (const email of ["admin1@example.com", "admin2@example.com"]) {
      raw
        .prepare(
          "INSERT INTO accounts (email, password_hash, role, disabled, session_version, created_at, updated_at) VALUES (?, 'h', 'admin', 0, 1, 't', 't')",
        )
        .run(email);
      raw
        .prepare("INSERT INTO user_storage (user_id, collection, data) VALUES (?, ?, ?)")
        .run(email, LEGACY_MASKING_CONFIG_COLLECTION, JSON.stringify(DISABLED_POLICY));
    }
    raw.close();

    const init = await provider.initializeDeploymentMeta(
      MASKING_POLICY_META_KEY,
      LEGACY_MASKING_CONFIG_COLLECTION,
      (rows) => decideInitialMaskingPolicy(rows),
    );
    expect(init.outcome).toBe("initialized");
    if (init.outcome === "initialized") {
      expect(init.decision.unmergedAdminCount).toBe(2);
      expect(init.decision.policy.enabled).toBe(true);
    }
  });

  test("keeps an unreadable storage_meta masking_policy row intact and throws an error", async () => {
    const raw = new Database(dbPath);
    raw
      .prepare("INSERT INTO storage_meta (key, value, updated_at) VALUES (?, ?, datetime('now'))")
      .run(MASKING_POLICY_META_KEY, "{corrupt-json");
    raw.close();

    await expect(ensureServerMaskingPolicy(provider)).rejects.toThrow(StoredMaskingPolicyError);

    const check = new Database(dbPath, { readonly: true });
    const row = check.prepare("SELECT value FROM storage_meta WHERE key = ?").get(MASKING_POLICY_META_KEY) as {
      value: string;
    };
    check.close();
    expect(row.value).toBe("{corrupt-json");
  });

  test("migrates threshold_config: adopts single admin row, falls back on differing admin rows, skips in getAllData", async () => {
    const raw = new Database(dbPath);
    raw
      .prepare(
        "INSERT INTO accounts (email, password_hash, role, disabled, session_version, created_at, updated_at) VALUES (?, 'h', ?, 0, 1, 't', 't')",
      )
      .run("admin@example.com", "admin");
    raw
      .prepare(
        "INSERT INTO accounts (email, password_hash, role, disabled, session_version, created_at, updated_at) VALUES (?, 'h', ?, 0, 1, 't', 't')",
      )
      .run("user@example.com", "user");
    raw
      .prepare("INSERT INTO user_storage (user_id, collection, data) VALUES (?, ?, ?)")
      .run("admin@example.com", LEGACY_THRESHOLD_CONFIG_COLLECTION, JSON.stringify(CUSTOM_THRESHOLDS_A));
    raw
      .prepare("INSERT INTO user_storage (user_id, collection, data) VALUES (?, ?, ?)")
      .run("user@example.com", LEGACY_THRESHOLD_CONFIG_COLLECTION, JSON.stringify(CUSTOM_THRESHOLDS_B));
    raw
      .prepare("INSERT INTO user_storage (user_id, collection, data) VALUES (?, ?, ?)")
      .run("admin@example.com", "active_connection_id", JSON.stringify("conn-2"));
    raw.close();

    const adopted = await ensureServerThresholdConfig(provider);
    expect(adopted).toEqual(CUSTOM_THRESHOLDS_A);

    const adminData = await provider.getAllData("admin@example.com");
    expect(adminData.active_connection_id).toBe("conn-2");
    expect((adminData as Record<string, unknown>).threshold_config).toBeUndefined();

    // Two differing admin rows -> defaults stay
    const raw2 = new Database(dbPath);
    raw2.prepare("DELETE FROM storage_meta WHERE key = ?").run(THRESHOLD_CONFIG_META_KEY);
    raw2
      .prepare(
        "INSERT INTO accounts (email, password_hash, role, disabled, session_version, created_at, updated_at) VALUES (?, 'h', 'admin', 0, 1, 't', 't')",
      )
      .run("admin2@example.com");
    raw2
      .prepare("INSERT INTO user_storage (user_id, collection, data) VALUES (?, ?, ?)")
      .run("admin2@example.com", LEGACY_THRESHOLD_CONFIG_COLLECTION, JSON.stringify(CUSTOM_THRESHOLDS_B));
    raw2.close();

    const fallback = await ensureServerThresholdConfig(provider);
    expect(fallback).toEqual(DEFAULT_THRESHOLDS);
  });
});

describe("PostgresStorageProvider deployment meta & migrations", () => {
  let provider: PostgresStorageProvider;

  beforeEach(async () => {
    pgState.storageMeta.clear();
    pgState.userStorage = [];
    pgState.accounts.clear();
    provider = new PostgresStorageProvider("postgresql://localhost:5432/test");
    await provider.initialize();
  });

  afterEach(async () => {
    await provider.close();
  });

  test("round-trips deployment masking policy and skips retired collections in getAllData", async () => {
    expect(await provider.getDeploymentMeta(MASKING_POLICY_META_KEY)).toBeNull();
    await provider.setDeploymentMeta(MASKING_POLICY_META_KEY, JSON.stringify(DISABLED_POLICY));
    expect(await ensureServerMaskingPolicy(provider)).toEqual(DISABLED_POLICY);

    pgState.userStorage.push(
      {
        user_id: "admin@example.com",
        collection: LEGACY_MASKING_CONFIG_COLLECTION,
        data: JSON.stringify(DISABLED_POLICY),
      },
      {
        user_id: "admin@example.com",
        collection: LEGACY_THRESHOLD_CONFIG_COLLECTION,
        data: JSON.stringify(CUSTOM_THRESHOLDS_A),
      },
      { user_id: "admin@example.com", collection: "active_connection_id", data: JSON.stringify("pg-1") },
    );
    const data = await provider.getAllData("admin@example.com");
    expect(data.active_connection_id).toBe("pg-1");
    expect((data as Record<string, unknown>).masking_config).toBeUndefined();
    expect((data as Record<string, unknown>).threshold_config).toBeUndefined();
  });

  test("migrates one admin row and falls back to defaults for multiple admin rows (masking + thresholds)", async () => {
    pgState.accounts.set("admin1@example.com", "admin");
    pgState.accounts.set("user1@example.com", "user");
    pgState.userStorage.push(
      {
        user_id: "admin1@example.com",
        collection: LEGACY_MASKING_CONFIG_COLLECTION,
        data: JSON.stringify(DISABLED_POLICY),
      },
      {
        user_id: "user1@example.com",
        collection: LEGACY_MASKING_CONFIG_COLLECTION,
        data: JSON.stringify(DEFAULT_MASKING_CONFIG),
      },
      {
        user_id: "admin1@example.com",
        collection: LEGACY_THRESHOLD_CONFIG_COLLECTION,
        data: JSON.stringify(CUSTOM_THRESHOLDS_A),
      },
      {
        user_id: "user1@example.com",
        collection: LEGACY_THRESHOLD_CONFIG_COLLECTION,
        data: JSON.stringify(CUSTOM_THRESHOLDS_B),
      },
    );

    const first = await provider.initializeDeploymentMeta(
      MASKING_POLICY_META_KEY,
      LEGACY_MASKING_CONFIG_COLLECTION,
      (rows) => decideInitialMaskingPolicy(rows),
    );
    expect(first.outcome).toBe("initialized");
    if (first.outcome === "initialized") {
      expect(first.decision.adoptedFrom).toBe("admin1@example.com");
      expect(first.decision.policy.enabled).toBe(true);
      expect(first.decision.policy.roleSettings.user.canToggle).toBe(true);
    }

    // Second call sees existing
    const existing = await provider.initializeDeploymentMeta(
      MASKING_POLICY_META_KEY,
      LEGACY_MASKING_CONFIG_COLLECTION,
      () => {
        throw new Error("should not run");
      },
    );
    expect(existing.outcome).toBe("existing");

    // Threshold migration: adopts single admin row
    expect(await ensureServerThresholdConfig(provider)).toEqual(CUSTOM_THRESHOLDS_A);

    // Two differing admin rows -> defaults + unmergedAdminCount
    pgState.storageMeta.delete(MASKING_POLICY_META_KEY);
    pgState.storageMeta.delete(THRESHOLD_CONFIG_META_KEY);
    pgState.accounts.set("admin2@example.com", "admin");
    pgState.userStorage.push(
      {
        user_id: "admin2@example.com",
        collection: LEGACY_MASKING_CONFIG_COLLECTION,
        data: JSON.stringify(DISABLED_POLICY),
      },
      {
        user_id: "admin2@example.com",
        collection: LEGACY_THRESHOLD_CONFIG_COLLECTION,
        data: JSON.stringify(CUSTOM_THRESHOLDS_B),
      },
    );
    const conflict = await provider.initializeDeploymentMeta(
      MASKING_POLICY_META_KEY,
      LEGACY_MASKING_CONFIG_COLLECTION,
      (rows) => decideInitialMaskingPolicy(rows),
    );
    expect(conflict.outcome).toBe("initialized");
    if (conflict.outcome === "initialized") {
      expect(conflict.decision.unmergedAdminCount).toBe(2);
      expect(conflict.decision.policy.enabled).toBe(true);
    }

    const thresholdConflict = await provider.initializeDeploymentMeta(
      THRESHOLD_CONFIG_META_KEY,
      LEGACY_THRESHOLD_CONFIG_COLLECTION,
      (rows) => decideInitialThresholdConfig(rows),
    );
    expect(thresholdConflict.outcome).toBe("initialized");
    if (thresholdConflict.outcome === "initialized") {
      expect(thresholdConflict.decision.unmergedAdminCount).toBe(2);
      expect(thresholdConflict.decision.thresholds).toEqual(DEFAULT_THRESHOLDS);
    }

    // Corrupt storage_meta row throws instead of being overwritten
    pgState.storageMeta.set(MASKING_POLICY_META_KEY, "{corrupt-pg");
    await expect(ensureServerMaskingPolicy(provider)).rejects.toThrow(StoredMaskingPolicyError);
    expect(pgState.storageMeta.get(MASKING_POLICY_META_KEY)).toBe("{corrupt-pg");
  });
});

describe("LibreDBStorageProvider deployment meta & migrations", () => {
  let dir: string;
  let file: string;
  let provider: LibreDBStorageProvider;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "libredb-store-masking-"));
    file = join(dir, "store.libredb");
    provider = new LibreDBStorageProvider(file);
    await provider.initialize();
  });

  afterEach(async () => {
    await provider.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("round-trips masking & thresholds, migrates single admin rows, and ignores them in getAllData", async () => {
    expect(await provider.getDeploymentMeta(MASKING_POLICY_META_KEY)).toBeNull();
    expect(await provider.getDeploymentMeta(THRESHOLD_CONFIG_META_KEY)).toBeNull();
    await provider.insertAccount({
      email: "admin@example.com",
      passwordHash: "scrypt$x",
      role: "admin",
      totpSecret: null,
      totpPending: null,
      disabled: false,
      sessionVersion: 1,
      createdAt: "t",
      updatedAt: "t",
    });
    await provider.setCollection(
      "admin@example.com",
      LEGACY_MASKING_CONFIG_COLLECTION as unknown as StorageCollection,
      DISABLED_POLICY as never,
    );
    await provider.setCollection(
      "admin@example.com",
      LEGACY_THRESHOLD_CONFIG_COLLECTION as unknown as StorageCollection,
      CUSTOM_THRESHOLDS_A as never,
    );
    await provider.setCollection("admin@example.com", "active_connection_id", "ldb-1");

    const init = await provider.initializeDeploymentMeta(
      MASKING_POLICY_META_KEY,
      LEGACY_MASKING_CONFIG_COLLECTION,
      (rows) => decideInitialMaskingPolicy(rows),
    );
    expect(init.outcome).toBe("initialized");
    if (init.outcome === "initialized") {
      expect(init.decision.adoptedFrom).toBe("admin@example.com");
      expect(init.decision.policy.enabled).toBe(true);
      expect(init.decision.policy.roleSettings.user.canToggle).toBe(true);
    }
    expect(await ensureServerMaskingPolicy(provider)).toEqual({ ...DISABLED_POLICY, enabled: true });

    const existing = await provider.initializeDeploymentMeta(
      MASKING_POLICY_META_KEY,
      LEGACY_MASKING_CONFIG_COLLECTION,
      () => {
        throw new Error("should not run");
      },
    );
    expect(existing.outcome).toBe("existing");

    // Threshold migration adopts admin's custom thresholds
    expect(await ensureServerThresholdConfig(provider)).toEqual(CUSTOM_THRESHOLDS_A);

    const data = await provider.getAllData("admin@example.com");
    expect(data.active_connection_id).toBe("ldb-1");
    expect((data as Record<string, unknown>).masking_config).toBeUndefined();
    expect((data as Record<string, unknown>).threshold_config).toBeUndefined();

    // Update explicitly
    await provider.setDeploymentMeta(MASKING_POLICY_META_KEY, JSON.stringify(DEFAULT_MASKING_CONFIG));
    expect(await ensureServerMaskingPolicy(provider)).toEqual(DEFAULT_MASKING_CONFIG);

    // Reference imported tables cleanly
    expect(ACCOUNTS.name).toBe("accounts");
    expect(STORAGE_META.name).toBe("storage_meta");
    expect(USER_STORAGE.name).toBe("user_storage");
  });

  test("LibreDB falls back to DEFAULT_THRESHOLDS when two admins have differing legacy rows", async () => {
    for (const [email, cfg] of [
      ["admin1@example.com", CUSTOM_THRESHOLDS_A],
      ["admin2@example.com", CUSTOM_THRESHOLDS_B],
    ] as const) {
      await provider.insertAccount({
        email,
        passwordHash: "scrypt$x",
        role: "admin",
        totpSecret: null,
        totpPending: null,
        disabled: false,
        sessionVersion: 1,
        createdAt: "t",
        updatedAt: "t",
      });
      await provider.setCollection(
        email,
        LEGACY_THRESHOLD_CONFIG_COLLECTION as unknown as StorageCollection,
        cfg as never,
      );
    }

    expect(await ensureServerThresholdConfig(provider)).toEqual(DEFAULT_THRESHOLDS);
  });
});
