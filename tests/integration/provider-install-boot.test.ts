/**
 * Store mode's boot end to end, short of the registry: a real SQLite server store holding one applied set version, the
 * boot install running the real provider installer as a child over an offline registry
 * (tests/fixtures/provider-install-boot/registry-installer.ts, the recorded Redis package), then real boot admission
 * over an empty bundled directory and the adopted set, then the replica's report. The first boot downloads the set and
 * keeps it in the store; each later one makes it anew from there, adopting nothing an earlier one left, asks the
 * registry only for what the store no longer keeps whole, and is left without a package the registry does not give then.
 * The last test does the same with three packages, one of them damaged, whose others open.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { MODULE_MCP_TOOLS } from "@/lib/agent/languages/mcp";
import { forgetServerCatalog, serverEngine } from "@/lib/db/server-catalog";
import { logger } from "@/lib/logger";
import { admitProvidersAtBoot } from "@/lib/provider-host/boot";
import { notLoadedPackages } from "@/lib/provider-host/not-loaded";
import { forgetProvidersDirectory, providersDirectory } from "@/lib/provider-host/providers-dir";
import { installStoredProviderSetAtBoot } from "@/lib/provider-install/boot-install";
import { readNewestSet } from "@/lib/provider-install/newest-set";
import { forgetProviderInstallOutcome, providerInstallOutcome } from "@/lib/provider-install/install-outcome";
import { startProviderReplicaReports } from "@/lib/provider-install/replica-report";
import { providerSetDigest } from "@/lib/provider-install/set";
import { resetShutdownHooks, runShutdownHooks } from "@/lib/shutdown";
import { closeStorageProvider, getStorageProvider } from "@/lib/storage/factory";
import type { ServerStorageProvider } from "@/lib/storage/types";
import { platformTimeoutMs } from "../helpers/platform-timeout";
import { removeScratch, scratchDirectory, writeLock } from "../helpers/provider-artifacts";
import { catalogVersion, FIXTURES, integrityOf } from "../helpers/provider-install-registry";
import { reportedReplicas } from "../helpers/replica-rows";
import { THREE, THREE_CATALOG, THREE_ENGINES, threeNameOf } from "../helpers/three-packages";

const ROOT = path.resolve(import.meta.dir, "..", "..");
const INSTALLER = path.join(ROOT, "tests", "fixtures", "provider-install-boot", "registry-installer.ts");
const REDIS = "@libredb/provider-redis";
const CATALOG = "@libredb/provider-catalog";
const KEYS = [
  "STORAGE_PROVIDER",
  "STORAGE_SQLITE_PATH",
  "JWT_SECRET",
  "LIBREDB_BUNDLED_PROVIDERS_DIR",
  "LIBREDB_PROVIDERS_DIR",
];
const scratch = scratchDirectory("libredb-provider-install-boot-");
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

afterAll(async () => {
  await closeStorageProvider();
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  forgetProvidersDirectory();
  forgetServerCatalog();
  forgetProviderInstallOutcome();
  resetShutdownHooks();
  removeScratch(scratch);
});

/** Applies `document` as version 1 of the set. */
async function applySet(store: ServerStorageProvider, document: string): Promise<void> {
  const now = new Date().toISOString();
  const id = "0".repeat(32);
  await store.writeProviderPlan(
    {
      id,
      baseVersion: 0,
      document,
      digest: providerSetDigest(JSON.parse(document)),
      action: "install",
      subject: "a set",
      report: "{}",
      author: "admin",
      createdAt: now,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
    now,
    [],
  );
  await store.applyProviderPlan({ id, author: "admin", now });
}

describe("store mode's boot over a real SQLite store and the real installer", () => {
  const bundled = path.join(scratch, "bundled");
  const install = path.join(scratch, "install");
  const replica = path.join(install, os.hostname());
  const reads = path.join(scratch, "reads.log");
  const closed = path.join(scratch, "registry-closed");
  const config = { directory: install, grantsFile: null, installer: INSTALLER, bundledDirectory: bundled };
  const integrity = integrityOf(fs.readFileSync(path.join(FIXTURES, "provider-redis-0.1.4.tgz")));
  const catalog = catalogVersion("1.3.0");
  const document = JSON.stringify({
    schema: "libredb.provider-set/1",
    catalog: { version: catalog.version, integrity: catalog.integrity },
    packages: [{ name: REDIS, version: "0.1.4", integrity }],
  });
  const digest = providerSetDigest(JSON.parse(document));

  /** One start's install, and the URLs it read. Only the first is admitted: a process admits an engine id once. */
  async function boot(): Promise<string[]> {
    forgetProvidersDirectory();
    forgetServerCatalog();
    forgetProviderInstallOutcome();
    fs.rmSync(reads, { force: true });
    await installStoredProviderSetAtBoot(config, await readNewestSet());
    return fs.existsSync(reads) ? fs.readFileSync(reads, "utf8").trim().split("\n") : [];
  }

  test(
    "the first boot downloads the set and keeps it, and every later one needs the registry for what is not kept whole alone",
    async () => {
      fs.mkdirSync(bundled);
      fs.mkdirSync(install);
      writeLock(bundled, []);
      process.env.STORAGE_PROVIDER = "sqlite";
      process.env.STORAGE_SQLITE_PATH = path.join(scratch, "store.db");
      process.env.JWT_SECRET = randomUUID() + randomUUID();
      process.env.LIBREDB_BUNDLED_PROVIDERS_DIR = bundled;
      delete process.env.LIBREDB_PROVIDERS_DIR;
      const store = (await getStorageProvider())!;
      await applySet(store, document);
      const logs = [spyOn(logger, "info"), spyOn(logger, "warn"), spyOn(logger, "error")].map((spy) =>
        spy.mockImplementation(() => {}),
      );
      const [, warn] = logs;
      const wanted = [{ name: REDIS, version: "0.1.4" }];
      try {
        expect((await boot()).some((url) => url.endsWith("provider-redis-0.1.4.tgz"))).toBe(true);
        const first = providersDirectory() as string;
        expect(path.dirname(path.dirname(first))).toBe(replica);
        expect(path.basename(first)).toBe(`set-${digest}`);
        expect(providerInstallOutcome()).toMatchObject({
          served: { version: 1, digest, directory: first },
          failure: null,
        });
        expect(await admitProvidersAtBoot(MODULE_MCP_TOOLS)).toBe(true);
        const served = serverEngine("redis");
        expect(served.kind === "served" ? served.engine.source.name : served.kind).toBe(REDIS);
        warn!.mockClear();
        startProviderReplicaReports();
        expect(
          (await reportedReplicas(store)).map((row) => [row.replica, row.state, row.runningVersion, row.runningDigest]),
        ).toEqual([[os.hostname(), "serving", 1, digest]]);
        await runShutdownHooks();
        const kept = await store.readKeptPackages(wanted);
        expect(kept.map(({ name, version }) => `${name}@${version}`).sort()).toEqual([
          `${CATALOG}@1.3.0`,
          `${REDIS}@0.1.4`,
        ]);
        const redis = kept.find(({ name }) => name === REDIS)!;
        expect(redis.integrity).toBe(integrity);
        expect(JSON.parse(redis.engines)).toEqual([
          { id: "redis", name: "Redis", products: expect.arrayContaining(["Redis"]) },
        ]);

        // As after a container restart on a persistent volume, and with the registry out of reach.
        fs.writeFileSync(path.join(first, "rewritten.js"), "module.exports = 1;\n");
        fs.writeFileSync(closed, "");
        expect(await boot()).toEqual([]);
        expect(providerInstallOutcome()).toMatchObject({ served: { version: 1, digest }, failure: null });
        expect(fs.readdirSync(providersDirectory() as string).sort()).toEqual(["@libredb", "providers.lock.json"]);
        expect(fs.existsSync(path.join(providersDirectory() as string, "rewritten.js"))).toBe(false);
        expect(fs.readdirSync(replica)).toEqual([path.basename(path.dirname(providersDirectory() as string))]);
        expect(await store.readKeptPackages(wanted)).toEqual(kept);
        expect(warn!.mock.calls).toEqual([]);

        // One byte of the kept archive changed: with the registry out of reach it is left out, and the set serves.
        const bytes = Buffer.from(redis.archive, "base64");
        bytes[100] = bytes[100]! ^ 1;
        await store.keepPackages([{ ...redis, archive: bytes.toString("base64") }]);
        await boot();
        expect(providerInstallOutcome()).toMatchObject({
          served: {
            version: 1,
            missing: {
              packages: [
                {
                  name: REDIS,
                  rule: "install-kept-damaged",
                  engines: [{ id: "redis", name: "redis", products: [] }],
                },
              ],
            },
          },
          failure: null,
        });

        // With the registry back the package is downloaded again and kept again.
        fs.rmSync(closed);
        expect((await boot()).some((url) => url.endsWith("provider-redis-0.1.4.tgz"))).toBe(true);
        expect(providerInstallOutcome()).toMatchObject({
          served: { version: 1, digest, missing: { packages: [] } },
          failure: null,
        });
        expect((await store.readKeptPackages(wanted)).find(({ name }) => name === REDIS)?.archive).toBe(redis.archive);
      } finally {
        for (const spy of logs) spy.mockRestore();
      }
    },
    platformTimeoutMs(60_000),
  );
});

test(
  "of three kept packages one is damaged: with the registry out of reach the others open, and the next start with it brings all",
  async () => {
    await closeStorageProvider();
    const above = path.join(scratch, "three");
    const config = {
      directory: path.join(above, "install"),
      grantsFile: null,
      installer: INSTALLER,
      bundledDirectory: path.join(above, "bundled"),
    };
    fs.mkdirSync(config.directory, { recursive: true });
    fs.mkdirSync(config.bundledDirectory);
    writeLock(config.bundledDirectory, []);
    fs.writeFileSync(path.join(above, "three-packages"), "");
    process.env.STORAGE_PROVIDER = "sqlite";
    process.env.STORAGE_SQLITE_PATH = path.join(above, "store.db");
    process.env.JWT_SECRET = randomUUID() + randomUUID();
    process.env.LIBREDB_BUNDLED_PROVIDERS_DIR = config.bundledDirectory;
    delete process.env.LIBREDB_PROVIDERS_DIR;
    const packages = [...THREE].map(([engine, { version, integrity }]) => ({
      name: threeNameOf(engine),
      version,
      integrity,
    }));
    const store = (await getStorageProvider())!;
    await applySet(
      store,
      JSON.stringify({
        schema: "libredb.provider-set/1",
        catalog: { version: THREE_CATALOG.version, integrity: THREE_CATALOG.integrity },
        packages,
      }),
    );
    const logs = [spyOn(logger, "info"), spyOn(logger, "warn"), spyOn(logger, "error")].map((spy) =>
      spy.mockImplementation(() => {}),
    );
    const start = async () => {
      forgetProvidersDirectory();
      forgetServerCatalog();
      forgetProviderInstallOutcome();
      await installStoredProviderSetAtBoot(config, await readNewestSet());
      const { served, failure } = providerInstallOutcome()!;
      return { failure, missing: served?.missing.packages.map(({ name, rule }) => [name, rule]) };
    };
    try {
      expect(await start()).toEqual({ failure: null, missing: [] });
      const [damaged] = packages;
      const kept = (await store.readKeptPackages(packages)).find(({ name }) => name === damaged!.name)!;
      const bytes = Buffer.from(kept.archive, "base64");
      bytes[100] = bytes[100]! ^ 1;
      await store.keepPackages([{ ...kept, archive: bytes.toString("base64") }]);

      fs.writeFileSync(path.join(above, "registry-closed"), "");
      expect(await start()).toEqual({ failure: null, missing: [[damaged!.name, "install-kept-damaged"]] });
      const directory = providersDirectory() as string;
      expect(fs.readdirSync(path.join(directory, "@libredb")).sort()).toEqual(["provider-bootb", "provider-bootc"]);
      expect(await admitProvidersAtBoot(MODULE_MCP_TOOLS)).toBe(true);
      expect(THREE_ENGINES.map((engine) => serverEngine(engine).kind)).toEqual(["unavailable", "served", "served"]);
      expect(notLoadedPackages().map(({ name, kind }) => [name, kind])).toEqual([[damaged!.name, "kept-damaged"]]);

      fs.rmSync(path.join(above, "registry-closed"));
      expect(await start()).toEqual({ failure: null, missing: [] });
      expect(fs.readdirSync(path.join(providersDirectory() as string, "@libredb"))).toHaveLength(3);
    } finally {
      for (const spy of logs) spy.mockRestore();
    }
  },
  platformTimeoutMs(60_000),
);
