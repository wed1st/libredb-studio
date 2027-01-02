/**
 * The boot install of store mode (`LIBREDB_PROVIDER_INSTALL=store`, docs/PROVIDER_HOST.md, "Installing from the admin
 * screen"): register() (src/instrumentation.ts) runs `installStoredProviderSetAtBoot` once, after the preflights and the
 * host core and before boot admission, with what the preflight checked (./install-preflight.ts) and what the start read
 * of the server store (./newest-set.ts). It asks the store nothing itself.
 *
 * The server store keeps the packages of the set (`provider_packages`, docs/STORAGE.md), so a start needs no registry.
 * No directory another process wrote is trusted: package code runs as the server's user and could have rewritten any set
 * an earlier boot left. So every boot makes its set anew, from the kept archives, and the installer proves each of them
 * again.
 *
 * 0. It records the config the preflight checked (./install-outcome.ts), which the admin routes read.
 * 1. It takes the install directory for the life of the process, so it and everything in it are reserved against
 *    connection paths, and removes what an earlier boot left in this replica's own (./run-directory.ts).
 * 2. A store that did not answer within the start's wait is `install-store-unreadable`, naming the bound, the attempts
 *    and the last error.
 * 3. No set version, or one that names no package, installs nothing and adopts no operator directory.
 * 4. A version that was read and refused (./stored-set.ts) is never installed: each rule is the failure.
 * 5. A package of the set that Studio ships is served from Studio's own directory. Each is logged at warn with the
 *    version the set pins and the one Studio ships; the stored set keeps it, since an older Studio of a rolling upgrade
 *    needs it. With no other package the version is applied and no installer runs.
 * 6. Otherwise the installer runs as a child (./installer-child.ts) in a new scratch directory `.boot-<random>` of this
 *    process's directory. It is handed the stored document byte for byte where that holds nothing but the packages to
 *    install, otherwise a set of those alone, since the installer knows no choice; and what the store keeps of them as a
 *    pack (./kept-set.ts): `install --set <scratch>/set.json --out <directory>/set-<digest> --owned-out --each --keep
 *    <scratch>/keep.json --registry-seconds 10`, 100 where the store keeps nothing a pack can be made of, with `--from
 *    <scratch>/pack.json` and, when a grants file is set, `--grants`. `--owned-out` because no one else writes this directory. Its environment is `installerEnvironment`'s,
 *    never the server's. It asks the registry only for what the pack does not hold or prove.
 * 7. What came from the registry is kept in the store, also of a run that failed later, so the next start goes on from
 *    there. A store that refuses it is one line at warn.
 * 8. The report decides: `written` for the digest of the set handed over is success, its refusals naming the packages
 *    left out by themselves, which the file beside the lock names with their engines
 *    (src/lib/provider-host/providers-missing.ts); the refusals of any other report, a deadline
 *    (`install-timeout`), no readable report (`install-report-missing`) or a written report of another set
 *    (`install-report-mismatch`) is the failure. One line at info says what was installed and how long it took, one at
 *    warn why the catalog that judged it may not be the newest, or one at error holds the child's output. The scratch
 *    directory is removed.
 *    What a failed install leaves without is listed too, each package by its own refusal or the whole's, its engines
 *    from the kept row, else from the list of published packages Studio is built with.
 * 9. A failure is the explicit `install-failed` state (./install-outcome.ts), never retried at boot: the replica serves
 *    the bundled packages alone and logs the failed digest and every rule and sentence at error.
 * 10. The set installed is adopted as the operator providers directory (src/lib/provider-host/providers-dir.ts).
 *
 * Only a defect, an error none of these names, is thrown.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { logger } from "@/lib/logger";
import { type PackageOfLock, packagesOfLocks } from "@/lib/provider-host/boot";
import type { MissingEngine } from "@/lib/provider-host/missing-engines";
import {
  isDate,
  type MissingFileRead,
  type MissingPackage,
  readMissingFile,
} from "@/lib/provider-host/providers-missing";
import { publishedEngines } from "@/lib/provider-host/reserved-engines";
import { adoptInstalledProvidersDirectory, takeProviderInstallDirectory } from "@/lib/provider-host/providers-dir";
import { getStorageProvider } from "@/lib/storage/factory";
import type { ProviderSetStore, ProviderSetVersion } from "@/lib/storage/types";
import {
  logInstallFailure,
  missingOfFailure,
  type ProviderInstallOutcome,
  recordProviderInstallConfig,
  recordProviderInstallOutcome,
  refusalLine,
  type ServedProviderSet,
  type StartInstallFailure,
  type StartRefusal,
} from "./install-outcome";
import {
  INSTALL_REGISTRY_SECONDS,
  INSTALLER_DEADLINE_MS,
  type InstallerChildRequest,
  type InstallerChildRun,
  installerEnvironment,
  reportAt,
  runInstallerChild,
  START_REGISTRY_SECONDS,
} from "./installer-child";
import { type HandedPack, handKept, type KeptPackageStore, keepUsed, keptRows, packageId } from "./kept-set";
import { type InstallReport, readInstallReport } from "./report";
import { emptyReplicaDirectory, runDirectory } from "./run-directory";
import { installDocument, type ProviderSetPackage } from "./set";
import type { NewestSet } from "./stored-set";

/** What the preflight checked in store mode: every path absolute and present. */
export interface ProviderInstallConfig {
  /** The install directory, writable by this process. */
  readonly directory: string;
  /** The operator's grants file, or null. */
  readonly grantsFile: string | null;
  /** The built installer module. */
  readonly installer: string;
  /** The server's bundled providers directory. */
  readonly bundledDirectory: string;
}

/** What the boot install reads and runs; register() passes `BOOT_INSTALL_DEPENDENCIES`, a test its stand-ins. */
export interface BootInstallDependencies {
  readonly runInstaller: (request: InstallerChildRequest) => Promise<InstallerChildRun>;
  readonly now: () => Date;
  /** This replica's id, the name of its own directory under the install directory. */
  readonly replica: () => string;
  /** The server store, which keeps the packages. */
  readonly store: () => Promise<KeptPackageStore>;
  /** The packages Studio ships, or false for a lock that cannot be read, which has stopped the start. */
  readonly shipped: () => readonly PackageOfLock[] | false;
}

/** The installer child, the clock, the host name, the server store and the bundled lock. */
export const BOOT_INSTALL_DEPENDENCIES: BootInstallDependencies = {
  runInstaller: runInstallerChild,
  now: () => new Date(),
  // The id the replica's row in the store has too (./replica-report.ts).
  replica: () => os.hostname(),
  // Asked only for a set that was read from it, so there is one.
  store: async () => (await getStorageProvider()) as ProviderSetStore,
  shipped: () => {
    const packages = packagesOfLocks();
    return packages === false ? false : packages.bundled;
  },
};

const ROUTE = "provider-install";

const SCRATCH_PREFIX = ".boot-";

// Every path below is under the operator's install directory, never a file of the build's project, so each `path.join`
// carries `turbopackIgnore` (./run-directory.ts says why).

/** Installs the stored provider set at boot and adopts it; see the module's docblock. */
export async function installStoredProviderSetAtBoot(
  config: ProviderInstallConfig,
  newest: NewestSet,
  deps: BootInstallDependencies = BOOT_INSTALL_DEPENDENCIES,
): Promise<void> {
  const bootedAt = deps.now().toISOString();
  recordProviderInstallConfig(config);
  takeProviderInstallDirectory(config.directory);
  emptyReplicaDirectory(config.directory, deps.replica());
  const outcome = await decide(config, newest, deps, bootedAt);
  if (outcome === null) return;
  recordProviderInstallOutcome(outcome);
  if (outcome.failure !== null) logInstallFailure(outcome.failure);
  if (outcome.served !== null) adoptInstalledProvidersDirectory(outcome.served.directory);
}

/** Steps 2 to 8 of the module's docblock for what the start read; null for a start that has been stopped. */
async function decide(
  config: ProviderInstallConfig,
  newest: NewestSet,
  deps: BootInstallDependencies,
  bootedAt: string,
): Promise<ProviderInstallOutcome | null> {
  if (newest.kind === "unreadable") {
    const refusals = [{ rule: "install-store-unreadable", sentence: newest.sentence }];
    return { bootedAt, served: null, applied: null, failure: { failedDigest: null, refusals, missing: [] } };
  }
  if (newest.kind === "refused") {
    const { digest: failedDigest, refusals } = newest;
    return { bootedAt, served: null, applied: null, failure: { failedDigest, refusals, missing: [] } };
  }
  if (newest.kind === "none") return { bootedAt, served: null, applied: null, failure: null };
  const { row, content } = newest;
  const applied = { version: row.version, digest: row.digest };
  const { catalog, packages, choice } = content;
  if (catalog === null || packages.length === 0) {
    return { bootedAt, served: null, applied: choice === null ? null : applied, failure: null };
  }
  const shipped = deps.shipped();
  if (shipped === false) return null;
  const wanted = packages.filter((pkg) => !shipped.some(({ name }) => name === pkg.name));
  for (const pkg of packages.filter((each) => !wanted.includes(each))) {
    logger.warn(
      "Studio ships a package of the desired provider set, so Studio's own package is served and the set's is not installed",
      {
        route: ROUTE,
        package: pkg.name,
        setVersion: pkg.version,
        bundledVersion: shipped.find(({ name }) => name === pkg.name)?.version,
      },
    );
  }
  if (wanted.length === 0) return { bootedAt, served: null, applied, failure: null };
  // A set that holds nothing else is handed over as the store holds it.
  const isWhole = choice === null && wanted.length === packages.length;
  const handed: HandedSet = isWhole ? row : installDocument({ ...content, catalog, packages: wanted });
  const directory = runDirectory(config.directory, deps.replica());
  const out = path.join(/* turbopackIgnore: true */ directory, `set-${handed.digest}`);
  const installed = await install(config, directory, deps, row.version, { ...handed, packages: wanted }, out);
  if ("refusals" in installed) {
    const failure = { failedDigest: row.digest, ...installed };
    return { bootedAt, served: null, applied: null, failure };
  }
  return { bootedAt, served: { ...applied, directory: out, ...installed }, applied, failure: null };
}

/** What an install came to: the set it wrote, or why there is none. */
type Installed = Pick<ServedProviderSet, "packages" | "missing"> | Pick<StartInstallFailure, "refusals" | "missing">;

/** The set the child is handed: its document, and the digest its report must state. */
type HandedSet = Pick<ProviderSetVersion, "document" | "digest">;

/** Steps 6 to 8: runs the installer for `handed`, the packages to install of set version `version`, into `out`. */
async function install(
  config: ProviderInstallConfig,
  directory: string,
  deps: BootInstallDependencies,
  version: number,
  handed: HandedSet & { readonly packages: readonly ProviderSetPackage[] },
  out: string,
): Promise<Installed> {
  const started = performance.now();
  const scratch = fs.mkdtempSync(path.join(/* turbopackIgnore: true */ directory, SCRATCH_PREFIX));
  try {
    const inScratch = (name: string) => path.join(/* turbopackIgnore: true */ scratch, name);
    const { grantsFile } = config;
    fs.writeFileSync(inScratch("set.json"), handed.document);
    fs.mkdirSync(inScratch("tmp"));
    const given = await handKept(deps.store, handed.packages, scratch, true);
    const registrySeconds = given.pack === null ? INSTALL_REGISTRY_SECONDS : START_REGISTRY_SECONDS;
    const run = await deps.runInstaller({
      installer: config.installer,
      command: "install",
      args: [
        "--set",
        inScratch("set.json"),
        "--out",
        out,
        "--owned-out",
        "--each",
        "--keep",
        inScratch("keep.json"),
        "--registry-seconds",
        String(registrySeconds),
        ...(given.pack === null ? [] : ["--from", given.pack.file]),
        ...(grantsFile === null ? [] : ["--grants", grantsFile]),
      ],
      report: inScratch("report.json"),
      env: installerEnvironment(config.bundledDirectory, inScratch("tmp")),
    });
    const report = reportAt(inScratch("report.json"), readInstallReport);
    // Without a report nobody knows the packages' engines, so nothing of the run is kept.
    const keeping =
      report === null
        ? "nothing"
        : await keepUsed(deps.store, inScratch("keep.json"), given, (pack) =>
            keptRows(pack, handed.packages, report.packages, deps.now().toISOString()),
          );
    const packages = handed.packages.map(({ name, version: at }) => ({
      name,
      version: at,
      engines: enginesOf(name, given),
    }));
    const refusals =
      report === null ? [unreported(run, fs.existsSync(inScratch("report.json")))] : refusalsOf(report, handed.digest);
    if (refusals !== null) {
      logger.error("The provider installer did not install the desired provider set", undefined, {
        route: ROUTE,
        version,
        ended: String(run.signal ?? run.code),
        stdout: run.stdout,
        stderr: run.stderr,
      });
      return {
        refusals: refusals.map(refusalLine),
        missing: missingOfFailure(packages, refusals),
      };
    }
    if (report?.notNewest !== undefined) {
      logger.warn(
        "The installed provider packages may not have been judged by the newest catalog, so a withdrawal may not be known",
        { route: ROUTE, version, reasons: report.notNewest },
      );
    }
    // The kept catalog is of the day it was kept, and any other that judged the set was read in this run.
    const isKeptCatalog = report?.catalog.newest?.version === given.pack?.content.catalog.version;
    const missing = missingOf(out, given, isKeptCatalog ? given.catalogKeptAt : deps.now().toISOString());
    const isWritten = ({ name }: { readonly name: string }) => !missing.packages.some((pkg) => pkg.name === name);
    const written = handed.packages.filter(isWritten);
    const held = given.pack?.content.packages ?? [];
    const downloaded = written.filter((pkg) => !held.some(({ name }) => name === pkg.name));
    // The installer names each row of the grants file that it does not use.
    const unusedGrants = run.stdout.split("\n").filter((line) => grantsFile !== null && line.includes(grantsFile));
    if (written.length > 0) {
      logger.info(installedLine(downloaded.length, keeping === "kept"), {
        route: ROUTE,
        version,
        packages: written.map(packageId),
        ms: Math.round(performance.now() - started),
        ...(downloaded.length === 0 ? {} : { downloaded: downloaded.map(packageId) }),
        ...(unusedGrants.length === 0 ? {} : { unusedGrants }),
      });
    }
    return { packages, missing };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** What the log says of an installed set `downloaded` packages of which the registry gave. */
function installedLine(downloaded: number, isKept: boolean): string {
  if (downloaded === 0) return "The desired provider set was installed from the store";
  const [were, are] = downloaded === 1 ? ["package was", "is"] : ["packages were", "are"];
  const then = isKept ? ` and ${are} kept now` : "";
  return `The desired provider set was installed, and ${downloaded} ${were} downloaded${then}`;
}

/** The engines of the package `name` as its kept row names them, else by the ids Studio knows it was published with. */
function enginesOf(name: string, given: HandedPack): readonly MissingEngine[] {
  return given.rows.get(name)?.engines ?? publishedEngines(name).map((id) => ({ id, name: id, products: [] }));
}

/**
 * What the installer left out of `out`, with what only the store knows: that the pack held no archive of a package since
 * the kept one is changed, and the day `catalogOf` of the catalog that does not have a version, where that is a date.
 */
function missingOf(out: string, given: HandedPack, catalogOf: string | undefined): MissingFileRead {
  const { packages, problem } = readMissingFile(out);
  const known = packages.map((pkg): MissingPackage => {
    if (pkg.rule === "install-kept-gone" && given.rows.has(pkg.name)) return { ...pkg, rule: "install-kept-damaged" };
    if (pkg.rule !== "install-not-in-catalog" || catalogOf === undefined || !isDate(catalogOf)) return pkg;
    return { ...pkg, about: { ...pkg.about, date: catalogOf } };
  });
  return { packages: known, problem };
}

/** Why the run that left `report` did not write the set of `digest`, or null when it did. */
function refusalsOf(report: InstallReport, digest: string): readonly StartRefusal[] | null {
  const isWritten = report.outcome === "written" && report.setDigest === `sha256:${digest}`;
  if (isWritten) return null;
  if (report.outcome !== "written" && report.refusals.length > 0) return report.refusals;
  const sentence = `the installer reported ${report.outcome} for set ${report.setDigest}, not the stored set sha256:${digest}`;
  return [{ rule: "install-report-mismatch", subject: null, sentence }];
}

/** The refusal of a run that left no report, or one Studio cannot read. */
function unreported(run: InstallerChildRun, hasReport: boolean): StartRefusal {
  if (run.timedOut) {
    const sentence = `the installer did not finish within ${INSTALLER_DEADLINE_MS / 1000} s and was killed with its process group`;
    return { rule: "install-timeout", subject: null, sentence };
  }
  const ended = run.signal === null ? `exit code ${run.code}` : `signal ${run.signal}`;
  const left = hasReport ? "a report Studio cannot read" : "no report";
  return {
    rule: "install-report-missing",
    subject: null,
    sentence: `the installer ended with ${ended} and left ${left}`,
  };
}
