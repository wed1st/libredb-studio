/**
 * The install screen's installer children (docs/PROVIDER_HOST.md, "Installing from the admin screen"), each run through
 * the boot install's runner (./installer-child.ts): never imported, its environment the installer's own, its heap and
 * deadline the measured ones. Each runs in a new scratch directory of this process's install directory
 * (./run-directory.ts), removed after the run (a failed removal is raised). Each is handed what the server store keeps
 * of what it needs as a pack (./kept-set.ts), and has a bounded time for what it asks of the registry.
 *
 * - `readCatalog`: `catalog --keep <scratch>/keep.json --registry-seconds 20`, the newest catalog verified as an install
 *   verifies it, never an older one than the store keeps, which is handed to it. A newer one is kept in the store.
 *   A read is kept five minutes per replica and concurrent readers share one run; a failed read is never kept: a
 *   deadline is 504 `catalog-timeout`, no readable report 502 `catalog-report-missing`, and a report of another outcome
 *   502 `catalog-<outcome>` with its refusals, Studio's installer text.
 * - `readKeptCatalog`: `catalog --from <pack> --offline`, the catalog the store keeps, for a removal or a revert while
 *   the registry does not answer; null without one. It is not kept for the next reader, who asks the registry again.
 * - `runTrial`: `install --trial --set <scratch>/set.json --out <scratch>/set --keep <scratch>/keep.json
 *   --registry-seconds 100`, with `--grants` when the operator's grants file is set, so the trial meets the grants the
 *   boot will. A package Studio ships is in the set and in no pack, since the installer leaves it out. A report comes
 *   with the rows to keep of the packages tried, those that were handed over included. One trial at a time per replica: a second while one runs is `busy`, never queued. A deadline is `timeout`, and no readable report is
 *   `no-report` with how the run ended. The caller's `signal`, the plans request's, goes to the child, which is killed
 *   when it aborts: `cancelled`; a signal already aborted runs no child.
 *
 * The cache and the trial's flag live on `globalThis` under a registered symbol, since Next.js bundles each route
 * handler apart and the catalog and plans routes share them.
 */
import * as fs from "node:fs";
import path from "node:path";
import type { ProviderInstallConfig } from "./boot-install";
import {
  INSTALL_REGISTRY_SECONDS,
  type InstallerChildRequest,
  type InstallerChildRun,
  installerEnvironment,
  reportAt,
} from "./installer-child";
import { catalogRow, handKept, type HandedPack, type KeptPackageStore, keepUsed, keptRows, packKept } from "./kept-set";
import {
  type CatalogPin,
  type CatalogReport,
  type InstallReport,
  readCatalogReport,
  readInstallReport,
  type RunRefusal,
} from "./report";
import { runDirectory } from "./run-directory";
import type { ProviderSetPackage } from "./set";
import type { KeptPackage } from "@/lib/storage/types";

/** How long a catalog read is kept, in milliseconds. */
export const CATALOG_CACHE_MS = 5 * 60 * 1000;

/** How long the registry has for a catalog read, in seconds: somebody looks at the page that waits for it. */
const CATALOG_REGISTRY_SECONDS = 20;

/** What the runs read and run; the routes pass the server's, a test its stand-ins. */
export interface ScreenRunDependencies {
  readonly runInstaller: (request: InstallerChildRequest) => Promise<InstallerChildRun>;
  readonly now: () => Date;
  /** This replica's id, the name of its own directory under the install directory. */
  readonly replica: () => string;
  /** The server store, which keeps the packages. */
  readonly store: () => Promise<KeptPackageStore>;
}

/** A verified catalog read, or why there is none. */
export type CatalogRead =
  | { readonly ok: true; readonly report: CatalogReport & { readonly catalog: CatalogPin }; readonly readAt: string }
  | {
      readonly ok: false;
      readonly status: 502 | 504;
      readonly reason: string;
      readonly refusals: readonly RunRefusal[];
    };

/** A trial's result. */
export type TrialRun =
  | {
      readonly kind: "report";
      readonly report: InstallReport;
      /** The rows of all it used, and the version of the catalog the store held, which any replaces when it did not prove. */
      readonly kept: readonly KeptPackage[];
      readonly heldCatalog: string | undefined;
    }
  | { readonly kind: "busy" }
  | { readonly kind: "timeout" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "no-report"; readonly ended: string; readonly stderr: string };

interface RunsState {
  kept?: { readonly read: CatalogRead & { readonly ok: true }; readonly at: number };
  pending?: Promise<CatalogRead>;
  trialRunning: boolean;
}

const STATE_KEY = Symbol.for("libredb-studio.provider-install-screen-runs");

type StateHolder = { [STATE_KEY]?: RunsState };

function state(): RunsState {
  const holder = globalThis as StateHolder;
  holder[STATE_KEY] ??= { trialRunning: false };
  return holder[STATE_KEY];
}

/** Test seam: forgets the kept catalog and the trial's flag. */
export function forgetScreenRuns(): void {
  delete (globalThis as StateHolder)[STATE_KEY];
}

// Every path below is under the operator's install directory, never a file of the build's project, so each `path.join`
// carries `turbopackIgnore` (./run-directory.ts says why).

/** Runs `run` in a new scratch directory `<prefix><random>` of this process's directory, removed afterwards. */
async function inScratch<T>(
  config: ProviderInstallConfig,
  deps: ScreenRunDependencies,
  prefix: string,
  run: (scratch: string) => Promise<T>,
): Promise<T> {
  const scratch = fs.mkdtempSync(
    path.join(/* turbopackIgnore: true */ runDirectory(config.directory, deps.replica()), prefix),
  );
  try {
    fs.mkdirSync(path.join(/* turbopackIgnore: true */ scratch, "tmp"));
    return await run(scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** How `run` ended, for a sentence. */
function ended(run: InstallerChildRun): string {
  return run.signal === null ? `exit code ${run.code}` : `signal ${run.signal}`;
}

/** One catalog run with the arguments `argsOf` makes of what the store keeps, null for no run; see `readCatalog`. */
async function runCatalog(
  config: ProviderInstallConfig,
  deps: ScreenRunDependencies,
  argsOf: (given: HandedPack, keepFile: string) => readonly string[] | null,
): Promise<CatalogRead | null> {
  return inScratch(config, deps, ".catalog-", async (scratch) => {
    const file = path.join(/* turbopackIgnore: true */ scratch, "catalog.json");
    const keepFile = path.join(/* turbopackIgnore: true */ scratch, "keep.json");
    const given = await handKept(deps.store, [], scratch, false);
    const args = argsOf(given, keepFile);
    if (args === null) return null;
    const run = await deps.runInstaller({
      installer: config.installer,
      command: "catalog",
      args,
      report: file,
      env: installerEnvironment(config.bundledDirectory, path.join(/* turbopackIgnore: true */ scratch, "tmp")),
    });
    const now = deps.now().toISOString();
    await keepUsed(deps.store, keepFile, given, (pack) => [catalogRow(pack, now)]);
    const report = reportAt(file, readCatalogReport);
    if (report === null) {
      return run.timedOut
        ? { ok: false, status: 504, reason: "catalog-timeout", refusals: [] }
        : { ok: false, status: 502, reason: "catalog-report-missing", refusals: [] };
    }
    if (report.outcome !== "read") {
      return { ok: false, status: 502, reason: `catalog-${report.outcome}`, refusals: report.refusals };
    }
    // The reader holds a read report to a catalog.
    const read = report as CatalogReport & { readonly catalog: CatalogPin };
    return { ok: true, report: read, readAt: now };
  });
}

/** The newest catalog of the registry and the store, read by the installer. */
async function newestCatalog(config: ProviderInstallConfig, deps: ScreenRunDependencies): Promise<CatalogRead> {
  const read = await runCatalog(config, deps, ({ pack }, keepFile) => [
    "--keep",
    keepFile,
    "--registry-seconds",
    String(CATALOG_REGISTRY_SECONDS),
    ...(pack === null ? [] : ["--from", pack.file]),
  ]);
  return read as CatalogRead;
}

/** The catalog the store keeps, proven by the installer without the registry; null where it keeps none to use. */
export async function readKeptCatalog(
  config: ProviderInstallConfig,
  deps: ScreenRunDependencies,
): Promise<(CatalogRead & { readonly ok: true }) | null> {
  const read = await runCatalog(config, deps, ({ pack }) =>
    pack === null ? null : ["--from", pack.file, "--offline"],
  );
  return read?.ok === true ? read : null;
}

/** The newest verified catalog, kept five minutes; see the module's docblock. */
export async function readCatalog(config: ProviderInstallConfig, deps: ScreenRunDependencies): Promise<CatalogRead> {
  const runs = state();
  const now = deps.now().getTime();
  if (runs.kept !== undefined && now - runs.kept.at < CATALOG_CACHE_MS) return runs.kept.read;
  if (runs.pending === undefined) {
    runs.pending = newestCatalog(config, deps).finally(() => {
      runs.pending = undefined;
    });
  }
  const read = await runs.pending;
  if (read.ok) runs.kept = { read, at: now };
  return read;
}

/** Tries `document`, a set that names `installed` beside what Studio ships; see the module's docblock. */
export async function runTrial(
  config: ProviderInstallConfig,
  document: string,
  installed: readonly ProviderSetPackage[],
  deps: ScreenRunDependencies,
  signal?: AbortSignal,
): Promise<TrialRun> {
  const runs = state();
  if (runs.trialRunning) return { kind: "busy" };
  if (signal?.aborted === true) return { kind: "cancelled" };
  runs.trialRunning = true;
  try {
    return await inScratch(config, deps, ".plan-", async (scratch) => {
      const setFile = path.join(/* turbopackIgnore: true */ scratch, "set.json");
      const file = path.join(/* turbopackIgnore: true */ scratch, "report.json");
      const keepFile = path.join(/* turbopackIgnore: true */ scratch, "keep.json");
      fs.writeFileSync(setFile, document);
      const { pack, heldCatalog } = await handKept(deps.store, installed, scratch, false);
      // The runner hears an abort from its start on, and one that came while the store was read was before it.
      if (signal?.aborted === true) return { kind: "cancelled" };
      const run = await deps.runInstaller({
        installer: config.installer,
        command: "install",
        args: [
          "--trial",
          "--set",
          setFile,
          "--out",
          path.join(/* turbopackIgnore: true */ scratch, "set"),
          "--keep",
          keepFile,
          "--registry-seconds",
          String(INSTALL_REGISTRY_SECONDS),
          ...(pack === null ? [] : ["--from", pack.file]),
          ...(config.grantsFile === null ? [] : ["--grants", config.grantsFile]),
        ],
        report: file,
        env: installerEnvironment(config.bundledDirectory, path.join(/* turbopackIgnore: true */ scratch, "tmp")),
        ...(signal === undefined ? {} : { signal }),
      });
      if (run.cancelled) return { kind: "cancelled" };
      const report = reportAt(file, readInstallReport);
      if (report === null) {
        return run.timedOut ? { kind: "timeout" } : { kind: "no-report", ended: ended(run), stderr: run.stderr };
      }
      const used = packKept(keepFile) ?? pack?.content;
      const kept = used === undefined ? [] : keptRows(used, installed, report.packages, deps.now().toISOString());
      return { kind: "report", report, kept, heldCatalog };
    });
  } finally {
    runs.trialRunning = false;
  }
}
