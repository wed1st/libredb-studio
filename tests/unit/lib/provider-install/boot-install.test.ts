/**
 * The boot install of store mode (src/lib/provider-install/boot-install.ts), with an injected installer runner over what
 * the start read of the store (./newest-set.test.ts covers the reading): every boot installs the desired set from what the
 * store keeps into a directory of its own, adopts only that run's output, removes everything an earlier boot left, keeps
 * what came from the registry, and on each explicit `install-failed` state serves the bundled packages alone. No case starts a child or reaches the registry; the runner stands in for the child and writes the
 * report the real installer would.
 */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import path from "node:path";
import { logger } from "@/lib/logger";
import {
  forgetProvidersDirectory,
  providersDirectory,
  providersDirectoryCheck,
} from "@/lib/provider-host/providers-dir";
import { MISSING_FILE_NAME } from "@/lib/provider-host/providers-lock-format";
import { missingText } from "@/lib/provider-host/providers-missing";
import {
  type BootInstallDependencies,
  BOOT_INSTALL_DEPENDENCIES,
  installStoredProviderSetAtBoot,
  type ProviderInstallConfig,
} from "@/lib/provider-install/boot-install";
import {
  forgetProviderInstallConfig,
  forgetProviderInstallOutcome,
  providerInstallConfig,
  providerInstallOutcome,
} from "@/lib/provider-install/install-outcome";
import {
  type InstallerChildRequest,
  type InstallerChildRun,
  runInstallerChild,
} from "@/lib/provider-install/installer-child";
import { PACK_FILE_CAP, type PackCatalog, type ProviderPack, readPack } from "@/lib/provider-install/pack";
import { kindOf } from "@/lib/provider-host/not-loaded";
import { INSTALL_REPORT_SCHEMA } from "@/lib/provider-install/report";
import type { NewestSet } from "@/lib/provider-install/stored-set";
import { choiceDocument, providerSetDigest } from "@/lib/provider-install/set";
import { readStoredSet } from "@/lib/provider-install/stored-set";
import type { ProviderSetVersion } from "@/lib/storage/types";
import {
  CATALOG_NAME,
  engineOf,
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
import { lockEntryOf, removeScratch, scratchDirectory, writeLock } from "../../../helpers/provider-artifacts";
import { FakeProviderSetStore } from "../../../helpers/provider-install-screen";

const scratch = scratchDirectory("libredb-boot-install-");
const NOW = new Date("2026-12-15T10:00:00.000Z");
const INTEGRITY = `sha512-${"A".repeat(86)}==`;
const CATALOG = { version: "1.1.0", integrity: INTEGRITY };

/** A set document naming `names`, each at `version`, as the store holds it. */
function setDocument(names: readonly string[], version = "0.1.3"): string {
  return JSON.stringify({
    schema: "libredb.provider-set/1",
    catalog: CATALOG,
    packages: names.map((name) => ({ name: `@libredb/provider-${name}`, version, integrity: INTEGRITY })),
  });
}

/** The stored row of `document` at `version`. */
function row(version: number, document: string): ProviderSetVersion {
  return {
    version,
    document,
    digest: providerSetDigest(JSON.parse(document)),
    author: "admin",
    action: "install",
    subject: "x",
    createdAt: "2026-12-14T00:00:00.000Z",
  };
}

/** What the start read of a store holding `rows`, the highest the newest. */
function newestOf(rows: readonly ProviderSetVersion[]): NewestSet {
  const [row] = rows.toSorted((a, b) => b.version - a.version);
  if (row === undefined) return { kind: "none" };
  const read = readStoredSet(row);
  if (Array.isArray(read)) throw new Error(`the stored set is refused: ${JSON.stringify(read)}`);
  return { kind: "read", row, content: read.set };
}

/** The value of `flag` in a run's arguments. */
function flag(request: InstallerChildRequest, name: string): string | undefined {
  const at = request.args.indexOf(name);
  return at === -1 ? undefined : request.args[at + 1];
}

/** A written install report for `digest`, or a refused one with `refusals`. */
function report(digest: string, refusals: { rule: string; subject: string; sentence: string }[] = []) {
  return {
    schema: INSTALL_REPORT_SCHEMA,
    mode: "install",
    outcome: refusals.length === 0 ? "written" : "refused",
    set: "/s",
    out: "/o",
    setDigest: `sha256:${digest}`,
    catalog: { pinned: { version: "1.1.0", sequence: 1 }, newest: { version: "1.1.0", sequence: 1 } },
    packages: [],
    refusals,
    timing: { startedAt: "2026-12-15T10:00:00.000Z", durationMs: 1, admissionMs: refusals.length === 0 ? 1 : null },
  };
}

/** A runner that records each request and answers `answer(request)`, writing what it returns. */
function recordingRunner(answer: (request: InstallerChildRequest) => Partial<InstallerChildRun>) {
  const requests: InstallerChildRequest[] = [];
  const runInstaller = async (request: InstallerChildRequest): Promise<InstallerChildRun> => {
    requests.push(request);
    return { code: 0, signal: null, timedOut: false, cancelled: false, stdout: "", stderr: "", ...answer(request) };
  };
  return { requests, runInstaller };
}

/** The version of the newest catalog a run judged by: the one it wrote for `--keep`, else the one it was handed. */
function judgedBy(request: InstallerChildRequest): string {
  const kept = flag(request, "--keep") as string;
  const written = fs.existsSync(kept) ? (readPack(fs.readFileSync(kept)) as ProviderPack).catalog : null;
  return (written ?? handedPack(request)?.catalog)?.version ?? "1.1.0";
}

/**
 * A runner that installs: it creates `--out` with a lock and writes a written report for `--set`'s digest, stating
 * `packages` and the catalog `newest` answers.
 */
function installingRunner(packages: readonly unknown[] = [], newest = judgedBy) {
  return recordingRunner((request) => {
    const out = flag(request, "--out") as string;
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, "providers.lock.json"), '{"lockVersion":2,"entries":[]}\n');
    const digest = providerSetDigest(JSON.parse(fs.readFileSync(flag(request, "--set") as string, "utf8")));
    const judging = { version: newest(request), sequence: 1 };
    const catalog = { pinned: judging, newest: judging };
    fs.writeFileSync(request.report, JSON.stringify({ ...report(digest), catalog, packages }));
    return { stdout: `${digest}\n` };
  });
}

/** The package the cases install as an outcome names it: nothing keeps it, so its engine is the one Studio's list has. */
const WANTED = [
  { name: "@libredb/provider-redis", version: "0.1.3", engines: [{ id: "redis", name: "redis", products: [] }] },
];
const NOTHING_MISSING = { packages: [], problem: null };

const REPLICA = "studio-0";

let root: string;
/** This replica's directory. */
let mine: string;
let store: FakeProviderSetStore;
let shipped: { name: string; version: string }[] | false;
let config: ProviderInstallConfig;
let counter = 0;
let logs: { info: ReturnType<typeof spyOn>; warn: ReturnType<typeof spyOn>; error: ReturnType<typeof spyOn> };

beforeEach(() => {
  counter += 1;
  root = path.join(scratch, `root-${counter}`);
  fs.mkdirSync(root);
  mine = path.join(root, REPLICA);
  store = new FakeProviderSetStore();
  shipped = [];
  config = { directory: root, grantsFile: null, installer: "/opt/installer.mjs", bundledDirectory: "/app/providers" };
  forgetProvidersDirectory();
  forgetProviderInstallOutcome();
  delete process.env.LIBREDB_PROVIDERS_DIR;
  logs = {
    info: spyOn(logger, "info").mockImplementation(() => {}),
    warn: spyOn(logger, "warn").mockImplementation(() => {}),
    error: spyOn(logger, "error").mockImplementation(() => {}),
  };
});

afterEach(() => {
  logs.info.mockRestore();
  logs.warn.mockRestore();
  logs.error.mockRestore();
  forgetProvidersDirectory();
  forgetProviderInstallOutcome();
  forgetProviderInstallConfig();
});

afterAll(() => {
  removeScratch(scratch);
});

/** The dependencies of a boot with `runner`. */
function deps(runner: ReturnType<typeof recordingRunner>, replica = REPLICA): BootInstallDependencies {
  return {
    runInstaller: runner.runInstaller,
    now: () => NOW,
    replica: () => replica,
    store: async () => store,
    shipped: () => shipped,
  };
}

/** The one directory of a process in `parent`, a replica's. */
function processDirectory(parent = mine): string {
  const names = fs.readdirSync(parent);
  expect(names).toEqual([expect.stringMatching(/^[0-9a-f]{16}$/)]);
  return path.join(parent, names[0] as string);
}

/** The boot install over a store holding `rows`, with `runner`. */
function bootOver(rows: readonly ProviderSetVersion[], runner: ReturnType<typeof recordingRunner>, replica?: string) {
  return installStoredProviderSetAtBoot(config, newestOf(rows), deps(runner, replica));
}

describe("a store with no set to install", () => {
  test("records the config the preflight checked, for the admin routes, which run apart from the boot", async () => {
    await bootOver(
      [],
      recordingRunner(() => ({})),
    );
    expect(providerInstallConfig()).toEqual(config);
  });

  test("no row: nothing runs, no operator directory, the bundled packages served and no failure", async () => {
    const runner = installingRunner();
    await bootOver([], runner);
    expect(runner.requests).toEqual([]);
    expect(providersDirectory()).toBeNull();
    expect(providerInstallOutcome()).toEqual({
      bootedAt: NOW.toISOString(),
      served: null,
      applied: null,
      failure: null,
    });
    expect(logs.error).not.toHaveBeenCalled();
  });

  test("a set of no package is no set: nothing runs and every set on disk is removed", async () => {
    fs.mkdirSync(path.join(mine, `set-${"1".repeat(64)}`), { recursive: true });
    const runner = installingRunner();
    await bootOver([row(1, setDocument(["redis"])), row(2, setDocument([]))], runner);
    expect(runner.requests).toEqual([]);
    expect(providerInstallOutcome()).toEqual({
      bootedAt: NOW.toISOString(),
      served: null,
      applied: null,
      failure: null,
    });
    expect(fs.readdirSync(mine)).toEqual([]);
  });

  test("an install directory nothing was installed into is left without a folder", async () => {
    await bootOver([], installingRunner());
    await bootOver([row(1, setDocument([]))], installingRunner());
    expect(fs.readdirSync(root)).toEqual([]);
  });

  test("the install directory is reserved against connection paths whatever the store holds", async () => {
    await bootOver([], installingRunner());
    expect(providersDirectoryCheck()(path.join(root, "x.db"))).toBe(true);
  });
});

describe("the desired set", () => {
  test("the installer runs as a child with the stored document, --owned-out and a report into this replica's directory, and its output is adopted", async () => {
    const document = setDocument(["redis"]);
    const desired = row(1, document);
    const runner = installingRunner();
    const sets: string[] = [];
    runner.runInstaller = ((inner) => async (request: InstallerChildRequest) => {
      sets.push(fs.readFileSync(flag(request, "--set") as string, "utf8"));
      return inner(request);
    })(runner.runInstaller);
    await bootOver([desired], runner);
    const directory = path.join(processDirectory(), `set-${desired.digest}`);
    expect(runner.requests.length).toBe(1);
    const [request] = runner.requests as [InstallerChildRequest];
    expect(request.installer).toBe("/opt/installer.mjs");
    expect(request.command).toBe("install");
    const scratchDir = path.dirname(flag(request, "--set") as string);
    expect(path.dirname(scratchDir)).toBe(processDirectory());
    expect(path.basename(scratchDir).startsWith(".boot-")).toBe(true);
    expect(request.args).toEqual([
      "--set",
      path.join(scratchDir, "set.json"),
      "--out",
      directory,
      "--owned-out",
      "--each",
      "--keep",
      path.join(scratchDir, "keep.json"),
      "--registry-seconds",
      "100",
    ]);
    expect(request.report).toBe(path.join(scratchDir, "report.json"));
    expect(sets).toEqual([document]);
    expect(request.env.LIBREDB_BUNDLED_PROVIDERS_DIR).toBe("/app/providers");
    expect(request.env.TMPDIR).toBe(path.join(scratchDir, "tmp"));
    expect(request.env.JWT_SECRET).toBeUndefined();
    expect(fs.existsSync(scratchDir)).toBe(false);
    expect(providersDirectory()).toBe(directory);
    expect(providerInstallOutcome()).toEqual({
      bootedAt: NOW.toISOString(),
      served: { version: 1, digest: desired.digest, directory, packages: WANTED, missing: NOTHING_MISSING },
      applied: { version: 1, digest: desired.digest },
      failure: null,
    });
    expect(logs.info.mock.calls).toContainEqual([
      "The desired provider set was installed, and 1 package was downloaded",
      {
        route: "provider-install",
        version: 1,
        packages: ["@libredb/provider-redis@0.1.3"],
        ms: expect.any(Number),
        downloaded: ["@libredb/provider-redis@0.1.3"],
      },
    ]);
  });

  test("a set is handed over byte for byte, its white space and the order of its keys included", async () => {
    const { schema, catalog, packages } = JSON.parse(setDocument(["redis"]));
    const document = `\t${JSON.stringify({ packages, catalog, schema }, null, 3)}\n\n`;
    const handed: Buffer[] = [];
    const runner = installingRunner();
    const { runInstaller } = runner;
    runner.runInstaller = async (request) => {
      handed.push(fs.readFileSync(flag(request, "--set") as string));
      return runInstaller(request);
    };
    await bootOver([row(1, document)], runner);
    expect(handed.map(String)).toEqual([document]);
    expect(providerInstallOutcome()?.failure).toBeNull();
  });

  const SHIPPED_LINE =
    "Studio ships a package of the desired provider set, so Studio's own package is served and the set's is not installed";

  test("a package of the set Studio ships is logged at warn with both versions, and the installer is handed the others alone", async () => {
    shipped = [
      { name: "@libredb/provider-acme", version: "0.1.2" },
      { name: "@libredb/provider-postgres", version: "1.0.0" },
    ];
    const desired = row(2, setDocument(["acme", "redis"]));
    const handed: string[] = [];
    const runner = installingRunner();
    const { runInstaller } = runner;
    runner.runInstaller = async (request) => {
      handed.push(fs.readFileSync(flag(request, "--set") as string, "utf8"));
      return runInstaller(request);
    };
    await bootOver([desired], runner);
    expect(logs.warn.mock.calls).toEqual([
      [
        SHIPPED_LINE,
        { route: "provider-install", package: "@libredb/provider-acme", setVersion: "0.1.3", bundledVersion: "0.1.2" },
      ],
    ]);
    const left = JSON.parse(setDocument(["redis"]));
    expect(handed.map((text) => JSON.parse(text))).toEqual([left]);
    const directory = path.join(processDirectory(), `set-${providerSetDigest(left)}`);
    expect(providersDirectory()).toBe(directory);
    expect(providerInstallOutcome()).toEqual({
      bootedAt: NOW.toISOString(),
      served: { version: 2, digest: desired.digest, directory, packages: WANTED, missing: NOTHING_MISSING },
      applied: { version: 2, digest: desired.digest },
      failure: null,
    });
  });

  test("with every package of the set shipped no installer starts and no folder is made, and the version is applied", async () => {
    shipped = [{ name: "@libredb/provider-acme", version: "0.1.3" }];
    const desired = row(2, setDocument(["acme"]));
    const runner = installingRunner();
    await bootOver([desired], runner);
    expect(runner.requests).toEqual([]);
    expect(logs.warn.mock.calls.map(([line]: unknown[]) => line)).toEqual([SHIPPED_LINE]);
    expect(fs.existsSync(mine)).toBe(false);
    expect(providersDirectory()).toBeNull();
    expect(providerInstallOutcome()).toEqual({
      bootedAt: NOW.toISOString(),
      served: null,
      applied: { version: 2, digest: desired.digest },
      failure: null,
    });
  });

  // The startup probe of the chart leaves room for that deadline, and a shorter one would take every package away.
  test("a start gives its installer the deadline every run has", () => {
    expect(BOOT_INSTALL_DEPENDENCIES.runInstaller).toBe(runInstallerChild);
  });

  test("the packages Studio ships are those of its bundled lock, by name and version", () => {
    const bundled = path.join(scratch, `bundled-${counter}`);
    const directory = path.join(bundled, "@libredb", "provider-acme", "0.1.2");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "package.json"), '{"name":"@libredb/provider-acme","version":"0.1.2"}\n');
    writeLock(bundled, [lockEntryOf(bundled, { name: "@libredb/provider-acme", version: "0.1.2", engines: ["acme"] })]);
    const saved = process.env.LIBREDB_BUNDLED_PROVIDERS_DIR;
    process.env.LIBREDB_BUNDLED_PROVIDERS_DIR = bundled;
    try {
      expect(BOOT_INSTALL_DEPENDENCIES.shipped()).toEqual([{ name: "@libredb/provider-acme", version: "0.1.2" }]);
    } finally {
      if (saved === undefined) delete process.env.LIBREDB_BUNDLED_PROVIDERS_DIR;
      else process.env.LIBREDB_BUNDLED_PROVIDERS_DIR = saved;
      forgetProvidersDirectory();
    }
  });

  test("a bundled lock that cannot be read has stopped the start, so nothing is installed and nothing recorded", async () => {
    shipped = false;
    const runner = installingRunner();
    await bootOver([row(1, setDocument(["redis"]))], runner);
    expect(runner.requests).toEqual([]);
    expect(providerInstallOutcome()).toBeNull();
  });

  test("a row of the grants file the installer says it does not use is in the log of the install", async () => {
    const grants = path.join(scratch, `grants-${counter}.json`);
    fs.writeFileSync(grants, '{"grants":[]}\n');
    const note = `providers:install: ${grants}: row 0 grants acme of @libredb/provider-acme 0.1.2, a package Studio ships, so the row is not used`;
    const runner = installingRunner();
    const { runInstaller } = runner;
    runner.runInstaller = async (request) => ({ ...(await runInstaller(request)), stdout: `${note}\nSet digest x\n` });
    await installStoredProviderSetAtBoot(
      { ...config, grantsFile: grants },
      newestOf([row(1, setDocument(["redis"]))]),
      deps(runner),
    );
    expect(logs.info.mock.calls.map(([, fields]: unknown[]) => fields)).toContainEqual(
      expect.objectContaining({ unusedGrants: [note] }),
    );
  });

  test("a set directory of the same digest an earlier boot left is removed and installed again, never adopted", async () => {
    const desired = row(3, setDocument(["redis"]));
    const earlier = path.join(mine, "0123456789abcdef");
    const left = path.join(earlier, `set-${desired.digest}`);
    fs.mkdirSync(left, { recursive: true });
    // What package code that ran as this user could have written into it.
    fs.writeFileSync(path.join(left, "rewritten.js"), "module.exports = 1;\n");
    const runner = installingRunner();
    await bootOver([desired], runner);
    expect(runner.requests.length).toBe(1);
    const directory = path.join(processDirectory(), `set-${desired.digest}`);
    expect(directory).not.toBe(left);
    expect(fs.readdirSync(directory)).toEqual(["providers.lock.json"]);
    expect(providersDirectory()).toBe(directory);
    expect(providerInstallOutcome()?.served).toMatchObject({ version: 3, digest: desired.digest, directory });
    expect(logs.info.mock.calls).toContainEqual([
      "An entry an earlier boot left in this replica's install directory is removed",
      { route: "provider-install", path: earlier },
    ]);
  });

  test("with a grants file, the installer is handed --grants", async () => {
    const grants = path.join(scratch, `grants-${counter}.json`);
    fs.writeFileSync(grants, '{"grants":[]}\n');
    const desired = row(1, setDocument(["redis"]));
    const runner = installingRunner();
    await installStoredProviderSetAtBoot({ ...config, grantsFile: grants }, newestOf([desired]), deps(runner));
    const directory = path.join(processDirectory(), `set-${desired.digest}`);
    expect(flag(runner.requests[0] as InstallerChildRequest, "--grants")).toBe(grants);
    expect(flag(runner.requests[0] as InstallerChildRequest, "--out")).toBe(directory);
    expect(flag(runner.requests[0] as InstallerChildRequest, "--previous")).toBeUndefined();
    expect(providersDirectory()).toBe(directory);
  });

  test("every entry an earlier boot left in this replica's directory is removed, and another replica's directory is left alone", async () => {
    const v1 = row(1, setDocument(["redis"], "0.1.1"));
    const v2 = row(2, setDocument(["redis"], "0.1.2"));
    const other = path.join(root, "studio-1");
    for (const name of [`set-${v1.digest}`, ".providers-install.set-x.1.tmp", ".boot-leftover"]) {
      fs.mkdirSync(path.join(mine, name), { recursive: true });
      fs.mkdirSync(path.join(other, name), { recursive: true });
    }
    fs.writeFileSync(path.join(mine, "notes.txt"), "an earlier boot's\n");
    const runner = installingRunner();
    await bootOver([v1, v2], runner);
    const first = processDirectory();
    expect(fs.readdirSync(first)).toEqual([`set-${v2.digest}`]);
    expect(fs.readdirSync(other).sort()).toEqual([
      ".boot-leftover",
      ".providers-install.set-x.1.tmp",
      `set-${v1.digest}`,
    ]);
    for (const name of [".boot-leftover", ".providers-install.set-x.1.tmp", "notes.txt", `set-${v1.digest}`]) {
      expect(logs.info.mock.calls).toContainEqual([
        "An entry an earlier boot left in this replica's install directory is removed",
        { route: "provider-install", path: path.join(mine, name) },
      ]);
    }

    // The other replica's boot, on the same volume, removes its own entries and installs into its own directory.
    forgetProvidersDirectory();
    await bootOver([v1, v2], runner, "studio-1");
    expect(fs.readdirSync(processDirectory(other))).toEqual([`set-${v2.digest}`]);
    expect(processDirectory()).toBe(first);
    expect(providersDirectory()).toBe(path.join(processDirectory(other), `set-${v2.digest}`));
  });

  test("a replica id that is not one path segment is raised, and nothing is removed or run", async () => {
    fs.writeFileSync(path.join(root, "kept.txt"), "kept\n");
    for (const replica of ["", ".", "..", "a/b", "a\\b"]) {
      const runner = installingRunner();
      await expect(bootOver([row(1, setDocument(["redis"]))], runner, replica)).rejects.toThrow(
        `The replica id ${JSON.stringify(replica)} is not one path segment, so it cannot name this replica's install directory`,
      );
      expect(runner.requests).toEqual([]);
    }
    expect(fs.readdirSync(root)).toEqual(["kept.txt"]);
  });
});

describe("install-failed, explicit, the bundled packages served alone", () => {
  const cases: [
    string,
    (request: InstallerChildRequest, digest: string) => Partial<InstallerChildRun>,
    string,
    (digest: string) => { rule: string; sentence: string }[],
  ][] = [
    [
      "a refusal (exit 1)",
      (request, digest) => {
        fs.writeFileSync(
          request.report,
          JSON.stringify(
            report(digest, [
              {
                rule: "install-withdrawn",
                subject: "@libredb/provider-redis@0.1.3",
                sentence: "the catalog withdraws it",
              },
            ]),
          ),
        );
        return { code: 1, stdout: "install-withdrawn: @libredb/provider-redis@0.1.3: the catalog withdraws it\n" };
      },
      "1",
      () => [{ rule: "install-withdrawn", sentence: "@libredb/provider-redis@0.1.3: the catalog withdraws it" }],
    ],
    [
      "a timeout",
      () => ({ code: null, signal: "SIGKILL", timedOut: true }),
      "SIGKILL",
      () => [
        {
          rule: "install-timeout",
          sentence: "the installer did not finish within 150 s and was killed with its process group",
        },
      ],
    ],
    [
      "no report",
      () => ({ code: 2, stderr: "boom\n" }),
      "2",
      () => [{ rule: "install-report-missing", sentence: "the installer ended with exit code 2 and left no report" }],
    ],
    [
      "a report Studio cannot read",
      (request) => {
        fs.writeFileSync(request.report, "{");
        return { code: null, signal: "SIGSEGV" };
      },
      "SIGSEGV",
      () => [
        {
          rule: "install-report-missing",
          sentence: "the installer ended with signal SIGSEGV and left a report Studio cannot read",
        },
      ],
    ],
    [
      "a written report of another set",
      (request) => {
        fs.writeFileSync(request.report, JSON.stringify(report("e".repeat(64))));
        return { code: 0 };
      },
      "0",
      (digest) => [
        {
          rule: "install-report-mismatch",
          sentence: `the installer reported written for set sha256:${"e".repeat(64)}, not the stored set sha256:${digest}`,
        },
      ],
    ],
  ];

  for (const [label, answer, ended, refusals] of cases) {
    test(`${label}: the bundled packages alone, logged at error with the output`, async () => {
      const desired = row(1, setDocument(["redis"]));
      const runner = recordingRunner((request) => answer(request, desired.digest));
      await bootOver([desired], runner);
      expect(providersDirectory()).toBeNull();
      expect(providerInstallOutcome()).toEqual({
        bootedAt: NOW.toISOString(),
        served: null,
        applied: null,
        failure: {
          failedDigest: desired.digest,
          refusals: refusals(desired.digest),
          missing: [
            {
              ...WANTED[0],
              rule: refusals(desired.digest)[0]?.rule,
              sentence: refusals(desired.digest)[0]?.sentence.replace("@libredb/provider-redis@0.1.3: ", ""),
              about: {},
              ...(label === "a refusal (exit 1)" ? {} : { kind: "whole" }),
            },
          ],
        },
      });
      const [message, , context] = logs.error.mock.calls.at(-1) as [string, unknown, Record<string, unknown>];
      expect(message).toBe(
        "The desired provider set could not be installed, so this replica serves the bundled provider packages alone",
      );
      expect(context.failedDigest).toBe(desired.digest);
      const [installerMessage, , installerContext] = logs.error.mock.calls[0] as [
        string,
        unknown,
        Record<string, unknown>,
      ];
      expect(installerMessage).toBe("The provider installer did not install the desired provider set");
      expect(installerContext.ended).toBe(ended);
    });
  }

  test("a set an earlier boot installed is never served in its place: it is removed, and the bundled packages are served alone", async () => {
    const v1 = row(1, setDocument(["redis"], "0.1.1"));
    const v2 = row(2, setDocument(["redis"], "0.1.2"));
    fs.mkdirSync(path.join(mine, `set-${v1.digest}`), { recursive: true });
    const runner = recordingRunner(() => ({ code: null, signal: "SIGKILL", timedOut: true }));
    await bootOver([v1, v2], runner);
    expect(providersDirectory()).toBeNull();
    expect(providerInstallOutcome()?.served).toBeNull();
    expect(providerInstallOutcome()?.failure?.failedDigest).toBe(v2.digest);
    expect(fs.readdirSync(processDirectory())).toEqual([]);
    expect(logs.error.mock.calls.at(-1)?.[0]).toBe(
      "The desired provider set could not be installed, so this replica serves the bundled provider packages alone",
    );
  });

  test("a version that could not be read is never installed: its rules and digest, and the bundled packages alone", async () => {
    const refusals = [{ rule: "set-digest", sentence: "stored set version 2 at /: value-not-allowed" }];
    for (const digest of ["f".repeat(64), null]) {
      const runner = installingRunner();
      // oxlint-disable-next-line no-await-in-loop -- each boot records its outcome in this process.
      await installStoredProviderSetAtBoot(config, { kind: "refused", version: 2, digest, refusals }, deps(runner));
      expect(runner.requests).toEqual([]);
      expect(providersDirectory()).toBeNull();
      expect(providerInstallOutcome()).toEqual({
        bootedAt: NOW.toISOString(),
        served: null,
        applied: null,
        failure: { failedDigest: digest, refusals, missing: [] },
      });
    }
  });

  test("a store that could not be read is install-store-unreadable with its sentence: no failed digest, and an earlier boot's set removed", async () => {
    const earlier = path.join(mine, `set-${"1".repeat(64)}`);
    fs.mkdirSync(earlier, { recursive: true });
    const runner = installingRunner();
    const sentence = "the server store could not be read in 35 s, over 7 attempts: connect ECONNREFUSED";
    await installStoredProviderSetAtBoot(config, { kind: "unreadable", attempts: 7, sentence }, deps(runner));
    expect(runner.requests).toEqual([]);
    expect(providerInstallOutcome()).toEqual({
      bootedAt: NOW.toISOString(),
      served: null,
      applied: null,
      failure: { failedDigest: null, refusals: [{ rule: "install-store-unreadable", sentence }], missing: [] },
    });
    expect(fs.existsSync(earlier)).toBe(false);
  });
});

describe("a version that holds a choice", () => {
  const PIN = { name: "@libredb/provider-redis", version: "0.1.3", integrity: INTEGRITY };
  const ENTRIES = [
    { package: "@acme/provider-ledger", inUse: true },
    { package: PIN.name, inUse: false },
  ];

  /** The row of a choice at version 5, with or without a package to install. */
  function chosen(isPinned: boolean): ProviderSetVersion {
    const pins = isPinned
      ? { catalog: CATALOG, packages: [{ ...PIN, downgrade: true }] }
      : { catalog: null, packages: [] };
    return { ...row(5, setDocument([])), ...choiceDocument({ ...pins, choice: ENTRIES }), action: "choose" };
  }

  test("the installer's child is handed the packages as a set of the first form, and the version is served under its own digest", async () => {
    const desired = chosen(true);
    const expected = {
      schema: "libredb.provider-set/1",
      catalog: CATALOG,
      packages: [{ ...PIN, downgrade: true }],
    };
    const installed = providerSetDigest(expected);
    const handed: string[] = [];
    const runner = installingRunner();
    const { runInstaller } = runner;
    runner.runInstaller = async (request) => {
      handed.push(fs.readFileSync(flag(request, "--set") as string, "utf8"));
      return runInstaller(request);
    };
    await bootOver([desired], runner);
    expect(handed).toEqual([`${JSON.stringify(expected, null, 2)}\n`]);
    // The directory is named by what it holds.
    const directory = path.join(processDirectory(), `set-${installed}`);
    expect(flag(runner.requests[0] as InstallerChildRequest, "--out")).toBe(directory);
    expect(providersDirectory()).toBe(directory);
    expect(installed).not.toBe(desired.digest);
    expect(providerInstallOutcome()).toEqual({
      bootedAt: NOW.toISOString(),
      served: { version: 5, digest: desired.digest, directory, packages: WANTED, missing: NOTHING_MISSING },
      applied: { version: 5, digest: desired.digest },
      failure: null,
    });
  });

  test("a report of the version's own digest is no report of what was handed over: install-report-mismatch", async () => {
    const desired = chosen(true);
    const runner = recordingRunner((request) => {
      fs.writeFileSync(request.report, JSON.stringify(report(desired.digest)));
      return {};
    });
    await bootOver([desired], runner);
    expect(providersDirectory()).toBeNull();
    expect(providerInstallOutcome()).toMatchObject({ served: null, applied: null });
    expect(providerInstallOutcome()?.failure?.failedDigest).toBe(desired.digest);
    expect(providerInstallOutcome()?.failure?.refusals.map(({ rule }) => rule)).toEqual(["install-report-mismatch"]);
  });

  test("without a package to install no child starts, and the version is applied", async () => {
    const desired = chosen(false);
    const runner = installingRunner();
    await bootOver([desired], runner);
    expect(runner.requests).toEqual([]);
    expect(providersDirectory()).toBeNull();
    expect(providerInstallOutcome()).toEqual({
      bootedAt: NOW.toISOString(),
      served: null,
      applied: { version: 5, digest: desired.digest },
      failure: null,
    });
  });
});

/** The lines of the boot install itself that `log` was given. */
const ofRoute = (log: ReturnType<typeof spyOn>) =>
  (log.mock.calls as [string, { route: string }][]).filter(([, { route }]) => route === "provider-install");

/** The pin of `name` at 1.0.0 as a set document holds it. */
function pinText(name: string) {
  const { version, integrity } = pinOf(name, "1.0.0");
  return { name, version, integrity };
}

describe("the packages the store keeps", () => {
  const ACME = "@libredb/provider-acme";
  const REDIS = "@libredb/provider-redis";
  const ACME_ID = `${ACME}@1.0.0`;
  const REDIS_ID = `${REDIS}@0.1.3`;
  const PINS = [pinOf(ACME, "1.0.0"), pinOf(REDIS, "0.1.3")];
  const CHANGED = "A kept provider package is missing or changed, so it is downloaded again";
  const UNREAD = "The kept provider packages could not be read, so they are downloaded";
  const NOT_KEPT = "The downloaded provider packages may not have been kept, so the next start may download them again";
  const KEPT = `${CATALOG_NAME}@1.3.0`;
  const UNPROVEN =
    "The kept provider catalog cannot be used, so an older one is, and a withdrawal in between is not known";
  const NO_CATALOG =
    "No provider catalog is kept with the provider packages, so a withdrawal since this Studio was built may not be known";

  const desired = () =>
    row(
      1,
      JSON.stringify({
        schema: "libredb.provider-set/1",
        catalog: CATALOG,
        packages: PINS.map(({ name, version, integrity }) => ({ name, version, integrity })),
      }),
    );

  /** What the report states of a package whose files the run read. */
  function passed(name: string, version: string) {
    const engine = name.slice("@libredb/provider-".length);
    return {
      name,
      version,
      integrity: pinOf(name, version).integrity,
      outcome: "passed",
      engines: [engine],
      unpackedSize: 1,
      native: false,
      stateDirectory: false,
      ungrantedEngines: [engine],
      lockDigest: `sha256:${"1".repeat(64)}`,
      manifest: manifestText(engine),
    };
  }

  const PASSED = [passed(ACME, "1.0.0"), passed(REDIS, "0.1.3")];

  /**
   * A runner that installs as the installer does: what the pack does not hold it takes from the registry, and then it
   * writes the pack of all it used, over a catalog at `newest`. `packs` is what each run was handed.
   */
  function keepingRunner(newest = "1.4.0") {
    const packs: ReturnType<typeof handedPack>[] = [];
    const runner = installingRunner(PASSED);
    const { runInstaller } = runner;
    runner.runInstaller = async (request) => {
      const pack = handedPack(request);
      packs.push(pack);
      const isWhole = PINS.every(({ name }) => pack?.packages.some((held) => held.name === name));
      if (!isWhole) writeKept(request, packOf(newest, [packed(ACME, "1.0.0"), packed(REDIS, "0.1.3")]));
      return runInstaller(request);
    };
    return { runner, packs };
  }

  const keepAll = () => store.keepPackages([keptCatalogRow("1.3.0"), keptRow(ACME, "1.0.0"), keptRow(REDIS, "0.1.3")]);
  /** What `spy` heard of the install itself, the adoption of its directory left out. */
  const lines = (spy: ReturnType<typeof spyOn>) =>
    spy.mock.calls.filter(([, fields]: unknown[]) => (fields as { route: string }).route === "provider-install");

  test("a set that is kept whole is handed over as a pack, and nothing is written", async () => {
    await keepAll();
    const before = [...store.kept.values()];
    const { runner, packs } = keepingRunner();
    await bootOver([desired()], runner);
    expect(packs).toEqual([packOf("1.3.0", [packed(ACME, "1.0.0"), packed(REDIS, "0.1.3")])]);
    expect([...store.kept.values()]).toEqual(before);
    expect(providerInstallOutcome()?.failure).toBeNull();
    expect(lines(logs.warn)).toEqual([]);
    expect(lines(logs.info)).toEqual([
      [
        "The desired provider set was installed from the store",
        { route: "provider-install", version: 1, packages: [ACME_ID, REDIS_ID], ms: expect.any(Number) },
      ],
    ]);
  });

  /** The day the installer writes of the catalog that does not have a package. */
  const CATALOG_DAY = "2026-11-30T00:00:00.000Z";

  /** A runner that writes `out` without the packages `left` names, each by its rule, as the installer with --each. */
  function leavingOut(left: Readonly<Record<string, string>>) {
    const names = Object.keys(left).sort();
    const missing = names.map((name) => ({
      name,
      version: "1.0.0",
      rule: left[name] as string,
      sentence: "why",
      about: {
        registry: "registry.npmjs.org",
        ...(left[name] === "install-not-in-catalog" ? { date: CATALOG_DAY } : {}),
      },
      engines: [{ id: engineOf(name), name: "Named", products: ["Like"] }],
    }));
    const runner = installingRunner();
    const { runInstaller } = runner;
    runner.runInstaller = async (request) => {
      const run = await runInstaller(request);
      const refusals = missing.map(({ name, version, rule, sentence }) => ({
        rule,
        subject: `${name}@${version}`,
        sentence,
      }));
      const packages = missing.map(({ name, version }) => ({
        name,
        version,
        integrity: pinOf(name, version).integrity,
        outcome: "refused",
        engines: null,
        unpackedSize: null,
        native: null,
        stateDirectory: null,
        ungrantedEngines: null,
        lockDigest: null,
        manifest: null,
      }));
      const written = JSON.parse(fs.readFileSync(request.report, "utf8"));
      fs.writeFileSync(request.report, JSON.stringify({ ...written, each: true, packages, refusals }));
      fs.writeFileSync(path.join(flag(request, "--out") as string, MISSING_FILE_NAME), missingText(missing));
      return run;
    };
    return runner;
  }

  test("a package the installer left out is missing and the set is served, a changed row named damaged and the rest as the installer wrote it", async () => {
    const names = ["@libredb/provider-a", "@libredb/provider-b", "@libredb/provider-c", "@libredb/provider-d"];
    const damaged = { archive: Buffer.from("changed").toString("base64") };
    const [a, b, c] = names as [string, string, string];
    await store.keepPackages(
      [
        keptCatalogRow("1.1.0"),
        keptRow(a, "1.0.0", damaged),
        keptRow(c, "1.0.0"),
        keptRow(names[3] as string, "1.0.0"),
      ],
      undefined,
    );
    const desired = row(
      1,
      JSON.stringify({ ...JSON.parse(setDocument([])), packages: names.map((name) => pinText(name)) }),
    );
    const gone = "install-kept-gone";
    const runner = leavingOut({ [a]: gone, [b]: gone, [c]: "install-not-in-catalog" });
    await bootOver([desired], runner);
    expect(flag(runner.requests[0] as InstallerChildRequest, "--registry-seconds")).toBe("10");
    const outcome = providerInstallOutcome();
    expect([outcome?.failure, outcome?.served?.version]).toEqual([null, 1]);
    expect(outcome?.served?.missing.packages.map(({ name, rule, about }) => [name, rule, about.date])).toEqual([
      [a, "install-kept-damaged", undefined],
      [b, gone, undefined],
      [c, "install-not-in-catalog", CATALOG_DAY],
    ]);
    // Every package of the set by its kept row's engines, since a lock refused later leaves without all of them.
    expect(outcome?.served?.packages.map(({ engines }) => engines.map(({ name }) => name))).toEqual([
      ["A"],
      [],
      ["C"],
      ["D"],
    ]);
    expect(ofRoute(logs.info)).toEqual([
      [expect.stringContaining("installed"), expect.objectContaining({ packages: ["@libredb/provider-d@1.0.0"] })],
    ]);
  });

  test("a start that may not know the newest withdrawal says so once at warn, with the installer's reasons", async () => {
    await keepAll();
    const { runner } = keepingRunner();
    const { runInstaller } = runner;
    const notNewest = ["@libredb/provider-catalog@1.4.0: catalog-shape: /schema is value-not-allowed, so ..."];
    runner.runInstaller = async (request) => {
      const run = await runInstaller(request);
      const written = JSON.parse(fs.readFileSync(request.report, "utf8"));
      fs.writeFileSync(request.report, JSON.stringify({ ...written, notNewest }));
      return run;
    };
    await bootOver([desired()], runner);
    expect(providerInstallOutcome()?.served?.version).toBe(1);
    expect(lines(logs.warn)).toEqual([
      [
        "The installed provider packages may not have been judged by the newest catalog, so a withdrawal may not be known",
        { route: "provider-install", version: 1, reasons: notNewest },
      ],
    ]);
  });

  test("with nothing left the set is served empty and no line says that it was installed", async () => {
    const [a] = ["@libredb/provider-a"] as const;
    await store.keepPackages([keptCatalogRow("1.1.0"), keptRow(a, "1.0.0")], undefined);
    const desired = row(1, JSON.stringify({ ...JSON.parse(setDocument([])), packages: [pinText(a)] }));
    const runner = leavingOut({ [a]: "install-not-in-catalog" });
    await bootOver([desired], runner);
    expect(providerInstallOutcome()?.served?.missing.packages).toHaveLength(1);
    expect(providersDirectory()).toBe(providerInstallOutcome()?.served?.directory as string);
    expect(ofRoute(logs.info)).toEqual([]);
  });

  test("a kept package that needs a newer Studio is left out as the installer wrote it, and its row stays", async () => {
    const [a] = ["@libredb/provider-a"] as const;
    await store.keepPackages([keptCatalogRow("1.1.0"), keptRow(a, "1.0.0")], undefined);
    const before = [...store.kept.values()];
    const desired = row(1, JSON.stringify({ ...JSON.parse(setDocument([])), packages: [pinText(a)] }));
    const runner = leavingOut({ [a]: "install-needs-newer-studio" });
    await bootOver([desired], runner);
    const [missing] = providerInstallOutcome()?.served?.missing.packages ?? [];
    expect([missing?.name, kindOf(missing?.rule as string), missing?.sentence]).toEqual([a, "newer-studio", "why"]);
    expect([...store.kept.values()]).toEqual(before);
  });

  test("with nothing kept the packages come from the registry and are kept with their engines, and no row is called changed", async () => {
    const { runner, packs } = keepingRunner();
    await bootOver([desired()], runner);
    expect(packs).toEqual([null]);
    const keptAt = NOW.toISOString();
    expect([...store.kept.values()]).toEqual([
      keptCatalogRow("1.4.0", { keptAt }),
      keptRow(ACME, "1.0.0", { keptAt, engines: enginesText("acme") }),
      keptRow(REDIS, "0.1.3", { keptAt, engines: enginesText("redis") }),
    ]);
    expect(lines(logs.warn)).toEqual([]);
    expect(lines(logs.info).map(([line]: unknown[]) => line)).toEqual([
      "The desired provider set was installed, and 2 packages were downloaded and are kept now",
    ]);
  });

  test("a missing row and one with a changed byte are named once and downloaded again, and the others are handed over", async () => {
    const other = Buffer.from("another archive").toString("base64");
    const cases: [string, () => void, string][] = [
      ["missing", () => store.kept.delete(REDIS_ID), REDIS_ID],
      ["changed", () => store.kept.set(ACME_ID, keptRow(ACME, "1.0.0", { archive: other })), ACME_ID],
      // The same bytes in a spelling of Base64 the pack's reader refuses.
      [
        "spelled otherwise",
        () => store.kept.set(ACME_ID, keptRow(ACME, "1.0.0", { archive: `${packed(ACME, "1.0.0").archive}\n` })),
        ACME_ID,
      ],
    ];
    for (const [, damage, id] of cases) {
      logs.warn.mockClear();
      logs.info.mockClear();
      forgetProvidersDirectory();
      // oxlint-disable-next-line no-await-in-loop -- each boot records its outcome in this process.
      await keepAll();
      damage();
      const { runner, packs } = keepingRunner();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await bootOver([desired()], runner);
      expect(packs[0]?.packages.map((pkg) => `${pkg.name}@${pkg.version}`)).toEqual(
        [ACME_ID, REDIS_ID].filter((each) => each !== id),
      );
      expect(lines(logs.warn)).toEqual([[CHANGED, { route: "provider-install", packages: [id] }]]);
      expect(lines(logs.info).at(-1)?.[1]).toMatchObject({ downloaded: [id] });
      expect(store.kept.get(id)?.archive).toBe(
        packed(id.slice(0, id.lastIndexOf("@")), id.slice(id.lastIndexOf("@") + 1)).archive,
      );
    }
  });

  test("a changed integrity beside the right archive changes nothing: the set's pin is what counts", async () => {
    await keepAll();
    store.kept.set(ACME_ID, keptRow(ACME, "1.0.0", { integrity: INTEGRITY }));
    const { runner, packs } = keepingRunner();
    await bootOver([desired()], runner);
    expect(packs[0]?.packages).toEqual([packed(ACME, "1.0.0"), packed(REDIS, "0.1.3")]);
    expect(lines(logs.warn)).toEqual([]);
  });

  test("a catalog row that is gone, or that no pack can have, leaves the pack without a catalog, and a changed one is named", async () => {
    const id = `${CATALOG_NAME}@1.3.0`;
    const notUsed = [
      "The kept provider catalog is changed, so it is not used",
      { route: "provider-install", catalog: id },
    ];
    const cases: [() => void, unknown[]][] = [
      [() => store.kept.delete(id), [[NO_CATALOG, { route: "provider-install" }]]],
      [() => store.kept.set(id, keptCatalogRow("1.3.0", { proof: "{" })), [notUsed]],
      [() => store.kept.set(id, keptCatalogRow("1.3.0", { archive: "?" })), [notUsed]],
      [() => store.kept.set(id, keptCatalogRow("1.3.0", { archive: packed(ACME, "1.0.0").archive })), [notUsed]],
      // A pack of this one is over the size the installer reads, which would refuse the whole run.
      [() => store.kept.set(id, keptCatalogRow("1.3.0", { proof: `"${"x".repeat(PACK_FILE_CAP)}"` })), [notUsed]],
    ];
    for (const [damage, warned] of cases) {
      logs.warn.mockClear();
      forgetProvidersDirectory();
      store.kept.clear();
      // oxlint-disable-next-line no-await-in-loop -- each boot records its outcome in this process.
      await keepAll();
      damage();
      const { runner, packs } = keepingRunner();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await bootOver([desired()], runner);
      expect(packs).toEqual([{ catalog: null, packages: [packed(ACME, "1.0.0"), packed(REDIS, "0.1.3")] }]);
      expect(flag(runner.requests[0] as InstallerChildRequest, "--registry-seconds")).toBe("10");
      expect(lines(logs.warn)).toEqual(warned);
      expect(providerInstallOutcome()?.failure).toBeNull();
    }
  });

  test("a catalog that proves itself is kept and handed over with no proof beside it", async () => {
    const signed = (version: string) => {
      const { catalog, packages } = packOf(version, [packed(ACME, "1.0.0"), packed(REDIS, "0.1.3")]);
      return { catalog: { ...(catalog as PackCatalog), proof: null }, packages };
    };
    const { runner, packs } = keepingRunner();
    const { runInstaller } = runner;
    runner.runInstaller = async (request) => {
      const run = await runInstaller(request);
      if (packs.length === 1) writeKept(request, signed("1.4.0"));
      return run;
    };
    await bootOver([desired()], runner);
    expect(store.kept.get(`${CATALOG_NAME}@1.4.0`)?.proof).toBeNull();
    forgetProvidersDirectory();
    await bootOver([desired()], runner);
    expect(packs).toEqual([null, signed("1.4.0")]);
    expect(lines(logs.warn)).toEqual([]);
  });

  test("a pack without a catalog, as a run writes it that Studio's own catalog judged, leaves the kept one as it is", async () => {
    await store.keepPackages([keptCatalogRow("1.3.0"), keptRow(ACME, "1.0.0")]);
    const { runner } = keepingRunner();
    const { runInstaller } = runner;
    runner.runInstaller = async (request) => {
      const run = await runInstaller(request);
      writeKept(request, { catalog: null, packages: [packed(ACME, "1.0.0"), packed(REDIS, "0.1.3")] });
      return run;
    };
    await bootOver([desired()], runner);
    expect([...store.kept.keys()].sort()).toEqual([ACME_ID, `${CATALOG_NAME}@1.3.0`, REDIS_ID].sort());
    expect(lines(logs.warn)).toEqual([[CHANGED, { route: "provider-install", packages: [REDIS_ID] }]]);
  });

  test("a kept catalog the installer did not prove gives way to an older one it read, and is named once", async () => {
    await store.keepPackages([keptCatalogRow("9.9.0"), keptRow(ACME, "1.0.0"), keptRow(REDIS, "0.1.3")], undefined);
    const { runner } = keepingRunner();
    const { runInstaller } = runner;
    runner.runInstaller = async (request) => {
      writeKept(request, packOf("1.4.0", [packed(ACME, "1.0.0"), packed(REDIS, "0.1.3")]));
      return runInstaller(request);
    };
    await bootOver([desired()], runner);
    expect([...store.kept.keys()].filter((id) => id.startsWith(CATALOG_NAME))).toEqual([`${CATALOG_NAME}@1.4.0`]);
    expect(lines(logs.warn)).toEqual([
      [UNPROVEN, { route: "provider-install", catalog: `${CATALOG_NAME}@9.9.0`, used: `${CATALOG_NAME}@1.4.0` }],
    ]);
    expect(lines(logs.info).map(([line]: unknown[]) => line)).toEqual([
      "The desired provider set was installed from the store",
    ]);
  });

  test("a kept catalog that is newer than the one that judged a whole set did not prove, and one line names both", async () => {
    for (const [judged, warned] of [
      ["1.2.0", [[UNPROVEN, { route: "provider-install", catalog: KEPT, used: `${CATALOG_NAME}@1.2.0` }]]],
      ["1.3.0", []],
      ["1.4.0", []],
    ] as const) {
      logs.warn.mockClear();
      forgetProvidersDirectory();
      // oxlint-disable-next-line no-await-in-loop -- each boot records its outcome in this process.
      await keepAll();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await bootOver(
        [desired()],
        installingRunner(PASSED, () => judged),
      );
      expect(lines(logs.warn)).toEqual([...warned]);
      expect(store.kept.has(KEPT)).toBe(true);
    }
  });

  test("a catalog alone that came from the registry is named, a newer one at info and the changed kept one at warn", async () => {
    const newer = ["A newer provider catalog than the kept one was downloaded", `${CATALOG_NAME}@1.4.0`];
    const installed = ["The desired provider set was installed from the store", ACME_ID];
    // The archive of another version, with its own sha512: only the installer sees that it is not the row's.
    const holding = (version: string) => {
      const { integrity, archive } = packed(CATALOG_NAME, version);
      return { integrity, archive };
    };
    // The kept row, the catalog the run read of the registry, and the lines at info and at warn.
    const cases: [ReturnType<typeof keptCatalogRow>, string, unknown[][], unknown[][]][] = [
      [keptCatalogRow("1.3.0"), "1.4.0", [newer, installed], []],
      [keptCatalogRow("9.9.9", holding("1.3.0")), "1.3.0", [installed], [[UNPROVEN, `${CATALOG_NAME}@9.9.9`]]],
      [keptCatalogRow("1.3.0", holding("1.2.0")), "1.3.0", [installed], [[CHANGED, `${CATALOG_NAME}@1.3.0`]]],
      [keptCatalogRow("1.3.0", { proof: "[]" }), "1.3.0", [installed], [[CHANGED, `${CATALOG_NAME}@1.3.0`]]],
    ];
    for (const [held, read, info, warn] of cases) {
      logs.warn.mockClear();
      logs.info.mockClear();
      forgetProvidersDirectory();
      store.kept.clear();
      // oxlint-disable-next-line no-await-in-loop -- each boot records its outcome in this process.
      await store.keepPackages([held, keptRow(ACME, "1.0.0"), keptRow(REDIS, "0.1.3")]);
      const { runner } = keepingRunner();
      const { runInstaller } = runner;
      runner.runInstaller = async (request) => {
        writeKept(request, packOf(read, [packed(ACME, "1.0.0"), packed(REDIS, "0.1.3")]));
        return runInstaller(request);
      };
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await bootOver([desired()], runner);
      // Without the lines on what the boot before this one left in the directory.
      const named = (spy: ReturnType<typeof spyOn>) =>
        lines(spy).flatMap(([line, fields]: unknown[]) => {
          const { packages, catalog } = fields as { packages?: string[]; catalog?: string };
          return packages === undefined && catalog === undefined ? [] : [[line, catalog ?? packages?.[0]]];
        });
      expect(named(logs.info)).toEqual(info);
      expect(named(logs.warn)).toEqual(warn);
      expect([...store.kept.keys()].filter((id) => id.startsWith(CATALOG_NAME))).toEqual([`${CATALOG_NAME}@${read}`]);
    }
  });

  test("a store that fails while it is read: the packages are downloaded, and one line says so", async () => {
    await keepAll();
    store.readKeptPackages = async () => {
      throw new Error("the store is away");
    };
    const { runner, packs } = keepingRunner();
    await bootOver([desired()], runner);
    expect(packs).toEqual([null]);
    expect(providerInstallOutcome()?.served?.version).toBe(1);
    expect(lines(logs.warn)).toEqual([[UNREAD, { route: "provider-install", error: "the store is away" }]]);
  });

  test("a store that refuses the rows: the set serves, and one line says that the next start may download them again", async () => {
    store.keepPackages = async () => {
      throw "no room";
    };
    await bootOver([desired()], keepingRunner().runner);
    expect(providerInstallOutcome()?.served?.version).toBe(1);
    expect(lines(logs.warn)).toEqual([[NOT_KEPT, { route: "provider-install", error: "no room" }]]);
    expect(lines(logs.info).map(([line]: unknown[]) => line)).toEqual([
      "The desired provider set was installed, and 2 packages were downloaded",
    ]);
  });

  test("a run that failed keeps what it proved, a package whose files it did not read left out", async () => {
    const digest = desired().digest;
    const runner = recordingRunner((request) => {
      writeKept(request, packOf("1.4.0", [packed(ACME, "1.0.0"), packed(REDIS, "0.1.3")]));
      const refusal = { rule: "registry", subject: "https://registry.npmjs.org/x", sentence: "it did not answer" };
      const unread = { ...passed(REDIS, "0.1.3"), outcome: "not-judged", engines: null, unpackedSize: null };
      const nothing = { native: null, stateDirectory: null, ungrantedEngines: null, lockDigest: null, manifest: null };
      const failed = { ...report(digest, [refusal]), outcome: "registry-failed" };
      const packages = [
        { ...PASSED[0], ungrantedEngines: null, lockDigest: null },
        { ...unread, ...nothing },
      ];
      fs.writeFileSync(request.report, JSON.stringify({ ...failed, packages }));
      return { code: 3 };
    });
    await bootOver([desired()], runner);
    expect(providerInstallOutcome()?.failure?.refusals).toEqual([
      { rule: "registry", sentence: "https://registry.npmjs.org/x: it did not answer" },
    ]);
    expect([...store.kept.keys()]).toEqual([`${CATALOG_NAME}@1.4.0`, ACME_ID]);
  });

  test("a pack that is not what the set pins, or none at all, is not kept, and the set serves", async () => {
    const forged = { ...packed(ACME, "1.0.0"), archive: Buffer.from("rewritten").toString("base64") };
    const writings: ((request: InstallerChildRequest) => void)[] = [
      (request) => writeKept(request, packOf("1.4.0", [forged])),
      (request) => writeKept(request, packOf("1.4.0", [packed("@libredb/provider-other", "1.0.0")])),
      (request) => fs.writeFileSync(flag(request, "--keep") as string, "{"),
      (request) => fs.mkdirSync(flag(request, "--keep") as string),
    ];
    const errors: unknown[] = [];
    for (const write of writings) {
      logs.warn.mockClear();
      forgetProvidersDirectory();
      const runner = installingRunner(PASSED, () => "1.4.0");
      const { runInstaller } = runner;
      runner.runInstaller = async (request) => {
        write(request);
        return runInstaller(request);
      };
      // oxlint-disable-next-line no-await-in-loop -- each boot records its outcome in this process.
      await bootOver([desired()], runner);
      expect(providerInstallOutcome()?.served?.version).toBe(1);
      expect(store.kept.size).toBe(0);
      expect(lines(logs.warn).map(([line]: unknown[]) => line)).toEqual([NOT_KEPT]);
      errors.push((lines(logs.warn)[0] as [string, { error: string }])[1].error);
    }
    expect(errors).toEqual([
      `the pack the installer wrote holds another ${ACME_ID} than the set pins`,
      "the pack the installer wrote holds another @libredb/provider-other@1.0.0 than the set pins",
      "the pack the installer wrote is not one Studio can read",
      "the pack the installer wrote cannot be read: not-a-file",
    ]);
  });
});
