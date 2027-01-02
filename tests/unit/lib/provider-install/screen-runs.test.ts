/**
 * The install screen's installer children (src/lib/provider-install/screen-runs.ts): the catalog read, cached per
 * replica for five minutes and shared by concurrent readers, and the trial of a planned set, one at a time per replica.
 * Each runs in a scratch directory of this replica's install directory that is removed after the run, with the
 * installer's own environment, never the server's. A fake runner stands in for the child and writes the report the
 * installer would; nothing is spawned.
 */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import path from "node:path";
import { logger } from "@/lib/logger";
import type { ProviderInstallConfig } from "@/lib/provider-install/boot-install";
import type { InstallerChildRequest, InstallerChildRun } from "@/lib/provider-install/installer-child";
import { CATALOG_REPORT_SCHEMA, INSTALL_REPORT_SCHEMA } from "@/lib/provider-install/report";
import {
  CATALOG_CACHE_MS,
  forgetScreenRuns,
  readCatalog,
  runTrial,
  type ScreenRunDependencies,
} from "@/lib/provider-install/screen-runs";
import {
  CATALOG_NAME,
  enginesText,
  handedPack,
  keptCatalogRow,
  keptRow,
  manifestText,
  packed,
  packOf,
  pinOf,
  writeKept,
} from "../../../helpers/kept-packages";
import { FakeProviderSetStore } from "../../../helpers/provider-install-screen";
import { removeScratch, scratchDirectory } from "../../../helpers/provider-artifacts";

const scratch = scratchDirectory("libredb-screen-runs-");
const REPLICA = "studio-0";
const INTEGRITY = `sha512-${"A".repeat(86)}==`;
let config: ProviderInstallConfig;
let counter = 0;
let store: FakeProviderSetStore;

beforeEach(() => {
  counter += 1;
  const directory = path.join(scratch, `install-${counter}`);
  config = { directory, grantsFile: null, installer: "/opt/installer.mjs", bundledDirectory: "/app/providers" };
  store = new FakeProviderSetStore();
  forgetScreenRuns();
});

afterEach(() => {
  forgetScreenRuns();
});

afterAll(() => {
  removeScratch(scratch);
});

function catalogReport(outcome = "read") {
  return {
    schema: CATALOG_REPORT_SCHEMA,
    outcome,
    catalog: outcome === "read" ? { version: "1.3.1", sequence: 15, integrity: INTEGRITY } : null,
    date: null,
    from: outcome === "read" ? "registry" : null,
    studio: "2.10.0",
    problem:
      outcome === "registry-failed"
        ? { registry: "registry.npmjs.org", kind: "answered", answer: "HTTP 503" }
        : outcome === "refused"
          ? { registry: "registry.npmjs.org", kind: "refused", answer: null }
          : null,
    rows: [],
    refusals:
      outcome === "read"
        ? []
        : [{ rule: "install-registry", subject: "https://registry.npmjs.org/x", sentence: "HTTP 503" }],
    timing: { startedAt: "2026-12-15T00:00:00.000Z", durationMs: 1 },
  };
}

function trialReport(outcome = "would-write") {
  return {
    schema: INSTALL_REPORT_SCHEMA,
    mode: "trial",
    outcome,
    set: "/s",
    out: "/o",
    setDigest: `sha256:${"0".repeat(64)}`,
    catalog: { pinned: null, newest: null },
    packages: [],
    refusals: outcome === "would-write" ? [] : [{ rule: "install-native", subject: "x", sentence: "y" }],
    timing: { startedAt: "2026-12-15T00:00:00.000Z", durationMs: 8000, admissionMs: 100 },
  };
}

const flag = (request: InstallerChildRequest, name: string) => request.args[request.args.indexOf(name) + 1] as string;

/** Dependencies whose runner writes `report` (or nothing, or a deadline) and records each request and set it saw. */
function deps(answer: (request: InstallerChildRequest) => { report?: unknown; run?: Partial<InstallerChildRun> }) {
  const requests: InstallerChildRequest[] = [];
  const sets: string[] = [];
  let now = new Date("2026-12-15T10:00:00.000Z");
  const value: ScreenRunDependencies & { advance(ms: number): void } = {
    runInstaller: async (request) => {
      requests.push(request);
      if (request.command === "install") sets.push(fs.readFileSync(flag(request, "--set"), "utf8"));
      const { report, run } = answer(request);
      if (report !== undefined) fs.writeFileSync(request.report, JSON.stringify(report));
      return { code: 0, signal: null, timedOut: false, cancelled: false, stdout: "", stderr: "", ...run };
    },
    now: () => now,
    replica: () => REPLICA,
    store: async () => store,
    advance(ms) {
      now = new Date(now.getTime() + ms);
    },
  };
  return { value, requests, sets };
}

/** The one directory of this process in the replica's. */
function processDirectory(): string {
  const parent = path.join(config.directory, REPLICA);
  const names = fs.readdirSync(parent);
  expect(names).toEqual([expect.stringMatching(/^[0-9a-f]{16}$/)]);
  return path.join(parent, names[0] as string);
}

describe("readCatalog", () => {
  test("runs the catalog command in a scratch directory of this replica's, with the installer's environment, and removes it", async () => {
    const { value, requests } = deps(() => ({ report: catalogReport() }));
    const read = await readCatalog(config, value);
    expect(read).toMatchObject({ ok: true, readAt: "2026-12-15T10:00:00.000Z" });
    const [request] = requests as [InstallerChildRequest];
    expect([request.installer, request.command]).toEqual(["/opt/installer.mjs", "catalog"]);
    const report = request.report;
    expect(path.dirname(path.dirname(report))).toBe(processDirectory());
    expect(request.args).toEqual(["--keep", path.join(path.dirname(report), "keep.json"), "--registry-seconds", "20"]);
    expect(path.basename(path.dirname(report)).startsWith(".catalog-")).toBe(true);
    expect(request.env.LIBREDB_BUNDLED_PROVIDERS_DIR).toBe("/app/providers");
    expect(request.env.JWT_SECRET).toBeUndefined();
    expect(fs.readdirSync(processDirectory())).toEqual([]);
  });

  test("a read is kept five minutes, concurrent readers share one run, and a stale read runs again", async () => {
    const { value, requests } = deps(() => ({ report: catalogReport() }));
    const [first, second] = await Promise.all([readCatalog(config, value), readCatalog(config, value)]);
    expect(second).toBe(first);
    value.advance(CATALOG_CACHE_MS - 1);
    await readCatalog(config, value);
    expect(requests.length).toBe(1);
    value.advance(1);
    await readCatalog(config, value);
    expect(requests.length).toBe(2);
  });

  test("the kept catalog is handed over, alone, and a newer one the run read takes its place", async () => {
    const acme = keptRow("@libredb/provider-acme", "1.0.0");
    await store.keepPackages([keptCatalogRow("1.3.0"), acme]);
    const packs: ReturnType<typeof handedPack>[] = [];
    const { value } = deps((request) => {
      packs.push(handedPack(request));
      writeKept(request, packOf("1.4.0", []));
      return { report: catalogReport() };
    });
    expect((await readCatalog(config, value)).ok).toBe(true);
    expect(packs).toEqual([packOf("1.3.0", [])]);
    expect([...store.kept.values()]).toEqual([acme, keptCatalogRow("1.4.0", { keptAt: "2026-12-15T10:00:00.000Z" })]);
  });

  test("a kept catalog newer than the one the run answers did not prove, and one line names both", async () => {
    await store.keepPackages([keptCatalogRow("9.9.9")]);
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    const { value } = deps((request) => {
      writeKept(request, packOf("1.3.1", []));
      return { report: catalogReport() };
    });
    expect((await readCatalog(config, value)).ok).toBe(true);
    const said = warn.mock.calls;
    warn.mockRestore();
    expect(said).toEqual([
      [
        "The kept provider catalog cannot be used, so an older one is, and a withdrawal in between is not known",
        { route: "provider-install", catalog: `${CATALOG_NAME}@9.9.9`, used: `${CATALOG_NAME}@1.3.1` },
      ],
    ]);
    expect([...store.kept.keys()]).toEqual([`${CATALOG_NAME}@1.3.1`]);
  });

  test("a store that cannot be read or written leaves the read as it is", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const away: ScreenRunDependencies["store"] = async () => {
        throw new Error("the store is away");
      };
      const { value, requests } = deps((request) => {
        writeKept(request, packOf("1.4.0", []));
        return { report: catalogReport() };
      });
      expect((await readCatalog(config, { ...value, store: away })).ok).toBe(true);
      expect(requests[0]?.args).not.toContain("--from");
      expect(warn.mock.calls.map(([line]) => line)).toEqual([
        "The kept provider packages could not be read, so they are downloaded",
        "The downloaded provider packages may not have been kept, so the next start may download them again",
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  test("a registry that does not answer leaves the newest catalog known, by one run, and the next reader asks again", async () => {
    const known = { ...catalogReport("registry-failed"), catalog: catalogReport().catalog, from: "studio" };
    const { value, requests } = deps(() => ({ report: known, run: { code: 3 } }));
    const read = await readCatalog(config, value);
    expect(read).toMatchObject({
      ok: true,
      report: { from: "studio", catalog: { version: "1.3.1" } },
      failure: {
        ok: false,
        status: 502,
        reason: "catalog-registry-failed",
        refusals: [{ rule: "install-registry", subject: "https://registry.npmjs.org/x", sentence: "HTTP 503" }],
      },
    });
    expect(requests.length).toBe(1);
    await readCatalog(config, value);
    expect(requests.length).toBe(2);
    const answers = deps(() => ({ report: catalogReport() }));
    expect(await readCatalog(config, answers.value)).toMatchObject({ ok: true, failure: null });
  });

  test("a catalog of the registry that is refused leaves the newest known too, and a run whose pack failed is a failure", async () => {
    const refused = { ...catalogReport("refused"), catalog: catalogReport().catalog, from: "kept" };
    const { value, requests } = deps(() => ({ report: refused, run: { code: 1 } }));
    expect(await readCatalog(config, value)).toMatchObject({
      ok: true,
      report: { from: "kept", problem: { kind: "refused" } },
      failure: { ok: false, status: 502, reason: "catalog-refused" },
    });
    await readCatalog(config, value);
    expect(requests.length).toBe(2);
    const unwritten = deps(() => ({ report: { ...refused, problem: null }, run: { code: 1 } }));
    expect(await readCatalog(config, unwritten.value)).toMatchObject({ ok: false, reason: "catalog-refused" });
  });

  test("a failed read is answered with its status, reason and refusals, and never kept", async () => {
    const failed = deps(() => ({ report: catalogReport("registry-failed"), run: { code: 3 } }));
    expect(await readCatalog(config, failed.value)).toEqual({
      ok: false,
      status: 502,
      reason: "catalog-registry-failed",
      refusals: [{ rule: "install-registry", subject: "https://registry.npmjs.org/x", sentence: "HTTP 503" }],
    });
    await readCatalog(config, failed.value);
    expect(failed.requests.length).toBe(2);
    const slow = deps(() => ({ run: { code: null, signal: "SIGKILL", timedOut: true } }));
    expect(await readCatalog(config, slow.value)).toEqual({
      ok: false,
      status: 504,
      reason: "catalog-timeout",
      refusals: [],
    });
    const silent = deps(() => ({ run: { code: 2 } }));
    expect(await readCatalog(config, silent.value)).toEqual({
      ok: false,
      status: 502,
      reason: "catalog-report-missing",
      refusals: [],
    });
    const garbled = deps((request) => {
      fs.writeFileSync(request.report, "{");
      return {};
    });
    expect(await readCatalog(config, garbled.value)).toMatchObject({ ok: false, reason: "catalog-report-missing" });
  });
});

describe("runTrial", () => {
  const ACME = "@libredb/provider-acme";
  const REDIS = "@libredb/provider-redis";
  const PINS = [pinOf(ACME, "1.0.0"), pinOf(REDIS, "0.1.3")];
  const keptAt = "2026-12-15T10:00:00.000Z";

  /** A trial report whose two packages passed. */
  function passedReport() {
    const packages = PINS.map(({ name, version, integrity }) => {
      const engine = name.slice("@libredb/provider-".length);
      return {
        name,
        version,
        integrity,
        outcome: "passed",
        engines: [engine],
        unpackedSize: 1,
        native: false,
        stateDirectory: false,
        ungrantedEngines: [],
        lockDigest: `sha256:${"1".repeat(64)}`,
        manifest: manifestText(engine),
      };
    });
    return { ...trialReport(), packages };
  }

  const BOTH = [packed(ACME, "1.0.0"), packed(REDIS, "0.1.3")];

  test("is handed what is kept of the set, and answers the rows of all it used, which it does not write itself", async () => {
    await store.keepPackages([keptCatalogRow("1.3.0"), keptRow(ACME, "1.0.0")]);
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    const packs: ReturnType<typeof handedPack>[] = [];
    const { value } = deps((request) => {
      packs.push(handedPack(request));
      writeKept(request, packOf("1.4.0", BOTH));
      return { report: passedReport() };
    });
    const run = await runTrial(config, "{}", PINS, value);
    warn.mockRestore();
    expect(packs).toEqual([packOf("1.3.0", [packed(ACME, "1.0.0")])]);
    expect(run.kind === "report" && run.kept).toEqual([
      keptCatalogRow("1.4.0", { keptAt }),
      keptRow(ACME, "1.0.0", { keptAt }),
      keptRow(REDIS, "0.1.3", { keptAt }),
    ]);
    expect([...store.kept.keys()]).toEqual([`${CATALOG_NAME}@1.3.0`, `${ACME}@1.0.0`]);
    // The held catalog, which whoever writes the rows needs: one that did not prove gives way to an older one.
    expect(run.kind === "report" && run.heldCatalog).toBe("1.3.0");
  });

  test("a trial that used nothing but what it was handed answers those rows, their engines named from the report", async () => {
    await store.keepPackages([
      keptCatalogRow("1.3.0"),
      keptRow(ACME, "1.0.0", { engines: "garbled" }),
      keptRow(REDIS, "0.1.3"),
    ]);
    const run = await runTrial(config, "{}", PINS, deps(() => ({ report: passedReport() })).value);
    expect(run.kind === "report" && run.kept).toEqual([
      keptCatalogRow("1.3.0", { keptAt }),
      keptRow(ACME, "1.0.0", { keptAt, engines: enginesText("acme") }),
      keptRow(REDIS, "0.1.3", { keptAt }),
    ]);
  });

  test("a trial with nothing handed over and nothing written has no rows", async () => {
    const run = await runTrial(config, "{}", PINS, deps(() => ({ report: passedReport() })).value);
    expect(run.kind === "report" && run.kept).toEqual([]);
  });

  test("a client that goes while the store is read starts no child", async () => {
    const cancel = new AbortController();
    const { value, requests } = deps(() => ({ report: passedReport() }));
    const slow = {
      ...value,
      store: async () => {
        cancel.abort();
        return store;
      },
    };
    expect(await runTrial(config, "{}", PINS, slow, cancel.signal)).toEqual({ kind: "cancelled" });
    expect(requests).toEqual([]);
  });

  test("runs install --trial of the document into a scratch directory, with --grants when set, and removes it", async () => {
    const { value, requests, sets } = deps(() => ({ report: trialReport() }));
    const grantsConfig = { ...config, grantsFile: "/etc/grants.json" };
    const run = await runTrial(grantsConfig, '{"set":1}\n', [], value);
    expect(run.kind === "report" ? run.report.outcome : run.kind).toBe("would-write");
    const [request] = requests as [InstallerChildRequest];
    const setFile = flag(request, "--set");
    const scratchDir = path.dirname(setFile);
    expect(path.dirname(scratchDir)).toBe(processDirectory());
    expect(path.basename(scratchDir).startsWith(".plan-")).toBe(true);
    expect(request.command).toBe("install");
    expect(request.args).toEqual([
      "--trial",
      "--set",
      setFile,
      "--out",
      path.join(scratchDir, "set"),
      "--keep",
      path.join(scratchDir, "keep.json"),
      "--registry-seconds",
      "100",
      "--grants",
      "/etc/grants.json",
    ]);
    expect(request.report).toBe(path.join(scratchDir, "report.json"));
    expect(sets).toEqual(['{"set":1}\n']);
    expect(request.env.TMPDIR).toBe(path.join(scratchDir, "tmp"));
    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test("one trial at a time per replica: a second while one runs is busy, and the next after it runs", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { value, requests } = deps(() => ({ report: trialReport() }));
    const slow = {
      ...value,
      runInstaller: async (request: InstallerChildRequest) => {
        await gate;
        return value.runInstaller(request);
      },
    };
    const first = runTrial(config, "{}", [], slow);
    expect(await runTrial(config, "{}", [], slow)).toEqual({ kind: "busy" });
    release();
    expect((await first).kind).toBe("report");
    expect((await runTrial(config, "{}", [], value)).kind).toBe("report");
    expect(requests.length).toBe(2);
  });

  test("the request's signal goes to the child; a run it cancelled is cancelled, and a signal aborted before the trial runs no child", async () => {
    const cancel = new AbortController();
    const cancelled = deps(() => ({ run: { code: null, signal: "SIGKILL", cancelled: true } }));
    expect(await runTrial(config, "{}", [], cancelled.value, cancel.signal)).toEqual({ kind: "cancelled" });
    expect(cancelled.requests[0]?.signal).toBe(cancel.signal);
    cancel.abort();
    const never = deps(() => ({ report: trialReport() }));
    expect(await runTrial(config, "{}", [], never.value, cancel.signal)).toEqual({ kind: "cancelled" });
    expect(never.requests).toEqual([]);
    expect(fs.readdirSync(processDirectory())).toEqual([]);
    expect((await runTrial(config, "{}", [], never.value)).kind).toBe("report");
  });

  test("a deadline is a timeout, a missing or unreadable report names the exit, and a thrown run frees the replica", async () => {
    const slow = deps(() => ({ run: { code: null, signal: "SIGKILL", timedOut: true } }));
    expect(await runTrial(config, "{}", [], slow.value)).toEqual({ kind: "timeout" });
    const silent = deps(() => ({ run: { code: 2, stderr: "Error: no admission\n" } }));
    expect(await runTrial(config, "{}", [], silent.value)).toEqual({
      kind: "no-report",
      ended: "exit code 2",
      stderr: "Error: no admission\n",
    });
    const garbled = deps((request) => {
      fs.writeFileSync(request.report, "{");
      return { run: { code: null, signal: "SIGTERM" } };
    });
    expect(await runTrial(config, "{}", [], garbled.value)).toEqual({
      kind: "no-report",
      ended: "signal SIGTERM",
      stderr: "",
    });
    const broken = deps(() => {
      throw new Error("spawn ENOENT");
    });
    await expect(runTrial(config, "{}", [], broken.value)).rejects.toThrow("spawn ENOENT");
    expect((await runTrial(config, "{}", [], deps(() => ({ report: trialReport() })).value)).kind).toBe("report");
  });
});
