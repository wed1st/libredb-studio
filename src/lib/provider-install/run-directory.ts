/**
 * The directory this process installs into: `<install directory>/<replica id>/<random>`, the replica id being the host
 * name. What is in it is made by this process's installer children alone: the set the start serves, and a scratch
 * directory of each run.
 *
 * - It is made when something first needs it, so a server with nothing installed writes nothing.
 * - Two processes never share one, and a process that ends removes its own alone. A start empties its replica's, so two
 *   servers that run at once on one install directory need two host names, as replicas on one volume have.
 * - It is removed when the process ends, and the replica's directory with it when nothing else is in there. A process that
 *   is killed leaves it, until the next start under the same host name empties the replica's directory.
 *
 * The directories live on `globalThis` under a registered symbol, since Next.js bundles the instrumentation apart from
 * the route handlers, so one process has one directory and one handler of its exit.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { logger } from "@/lib/logger";

const ROUTE = "provider-install";

/** This process's directory by the replica's directory it is in. */
type TakenDirectories = Map<string, string>;

const TAKEN_KEY = Symbol.for("libredb-studio.provider-run-directories");

type TakenHolder = { [TAKEN_KEY]?: TakenDirectories };

// Every path below is under the operator's install directory, never a file of the build's project, so each `path.join`
// carries `turbopackIgnore`: unmarked, Turbopack's file tracing copies the project files its pattern matches (the
// `set-<digest>` join of ./boot-install.ts matched the charts' provider-set-configmap.yaml) into .next/standalone;
// storageLocation (src/lib/data-dir.ts) says why that is refused.

/** This replica's directory under `installDirectory`; a replica id that is not one path segment is raised. */
function replicaDirectory(installDirectory: string, replica: string): string {
  if (replica === "" || replica === "." || replica === ".." || /[/\\\0]/.test(replica)) {
    throw new Error(
      `The replica id ${JSON.stringify(replica)} is not one path segment, so it cannot name this replica's install directory`,
    );
  }
  return path.join(/* turbopackIgnore: true */ installDirectory, replica);
}

/** Removes every entry an earlier process left in this replica's directory, each named at info, and makes none. */
export function emptyReplicaDirectory(installDirectory: string, replica: string): void {
  const directory = replicaDirectory(installDirectory, replica);
  (globalThis as TakenHolder)[TAKEN_KEY]?.delete(directory);
  if (!fs.existsSync(directory)) return;
  for (const name of fs.readdirSync(directory)) {
    const entry = path.join(/* turbopackIgnore: true */ directory, name);
    logger.info("An entry an earlier boot left in this replica's install directory is removed", {
      route: ROUTE,
      path: entry,
    });
    fs.rmSync(entry, { recursive: true, force: true });
  }
}

/** This process's directory, made when it is not there. */
export function runDirectory(installDirectory: string, replica: string): string {
  const parent = replicaDirectory(installDirectory, replica);
  const taken = takenDirectories();
  const own = taken.get(parent) ?? path.join(/* turbopackIgnore: true */ parent, randomBytes(8).toString("hex"));
  taken.set(parent, own);
  fs.mkdirSync(own, { recursive: true });
  return own;
}

/** The directories of this process; the first call has them removed at its exit. */
function takenDirectories(): TakenDirectories {
  const holder = globalThis as TakenHolder;
  if (holder[TAKEN_KEY] === undefined) {
    const taken: TakenDirectories = new Map();
    holder[TAKEN_KEY] = taken;
    process.on("exit", () => removeTaken(taken));
  }
  return holder[TAKEN_KEY];
}

/** What a replica's directory answers its removal with when it stays: something is in it, it is gone, or it is a link. */
const STAYS = new Set(["ENOTEMPTY", "EEXIST", "ENOENT", "ENOTDIR"]);

/** Removes what this process made, synchronously, since nothing else runs once a process exits. */
function removeTaken(taken: TakenDirectories): void {
  for (const [parent, own] of taken) {
    try {
      // An installer child the shutdown killed can still be writing its last file.
      fs.rmSync(own, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      warnStays(own, error);
      continue;
    }
    try {
      fs.rmdirSync(parent);
    } catch (error) {
      if (!STAYS.has((error as NodeJS.ErrnoException).code ?? "")) warnStays(parent, error);
    }
  }
}

/** Says at warn that `directory` is still there, and why. */
function warnStays(directory: string, error: unknown): void {
  logger.warn("This process's install directory could not be removed, so it stays until the next start", {
    route: ROUTE,
    path: directory,
    error: (error as Error).message,
  });
}
