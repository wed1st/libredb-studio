/**
 * Which engines open only at the next start (src/lib/provider-host/waiting-engines.ts): those of the packages the newest
 * version of the set installs and this process neither has nor tried, where that version has them in use. Without store
 * mode no start installs anything, so nothing waits.
 */
import { enabledProvidersListed } from "@/lib/db/enabled-providers";
import { logger } from "@/lib/logger";
import { notLoadedPackages } from "@/lib/provider-host/not-loaded";
import { providerPackageStates } from "@/lib/provider-host/package-states";
import type { MissingEngine } from "@/lib/provider-host/missing-engines";
import { publishedEngines } from "@/lib/provider-host/reserved-engines";
import { recordWaitingEngines, waitingSince } from "@/lib/provider-host/waiting-engines";
import { ProviderSetRowError, type ProviderSetStore } from "@/lib/storage/types";
import { providerInstallConfig } from "./install-outcome";
import { readKeptEngines } from "./kept-engines";
import type { ProviderSetPackage, SetVersionContent } from "./set";
import { readStoredSet } from "./stored-set";

const ROUTE = "provider-waiting";
const UNREAD =
  "The newest provider set could not be read, so an engine installed since this process started may be called unknown here; the next report of this replica, within 60 s, tries again";

/** What the reads ask of the store. */
export type WaitingStore = Pick<ProviderSetStore, "readDesiredProviderSet" | "readKeptPackages">;

/** The engines of `packages` by package name: as the kept row names them, else by the ids they were published with. */
export async function enginesOfPackages(
  store: Pick<WaitingStore, "readKeptPackages">,
  packages: readonly ProviderSetPackage[],
): Promise<ReadonlyMap<string, readonly MissingEngine[]>> {
  if (packages.length === 0) return new Map();
  const kept = new Map((await store.readKeptPackages(packages)).map((row) => [row.name, readKeptEngines(row.engines)]));
  return new Map(
    packages.map(({ name }) => [
      name,
      kept.get(name) ?? publishedEngines(name).map((id) => ({ id, name: id, products: [] })),
    ]),
  );
}

/** The packages of `content` this process neither has nor tried to install at that version. */
function packagesAwaited({ packages }: SetVersionContent): readonly ProviderSetPackage[] {
  const here = new Set(providerPackageStates().map(({ name }) => name));
  const tried = new Set(notLoadedPackages().map(({ name, version }) => `${name}@${version}`));
  return packages.filter(({ name, version }) => !here.has(name) && !tried.has(`${name}@${version}`));
}

/** The engines of `content` that wait, by the kept rows of `store`. */
async function enginesAwaited(store: WaitingStore, content: SetVersionContent): Promise<readonly MissingEngine[]> {
  const unticked = new Set(content.choice?.flatMap((entry) => (entry.inUse ? [] : [entry.package])));
  const listed = enabledProvidersListed();
  const engines = await enginesOfPackages(store, packagesAwaited(content));
  return [...engines].flatMap(([name, all]) =>
    all.filter(({ id }) => (listed === null ? !unticked.has(name) : listed.includes(id))),
  );
}

/**
 * Reads what waits from the newest version of the store, where that is another one than at the last reading. A store that
 * fails is one line at warn and ends nothing: the replica's report reads it again within a minute.
 */
export async function readWaitingEngines(store: () => Promise<WaitingStore>): Promise<void> {
  if (providerInstallConfig() === null) return;
  try {
    await refresh(await store());
  } catch (error) {
    logger.warn(UNREAD, { route: ROUTE, error: error instanceof Error ? error.message : String(error) });
  }
}

async function refresh(store: WaitingStore): Promise<void> {
  const row = await store.readDesiredProviderSet().catch((error: unknown) => {
    if (error instanceof ProviderSetRowError) return null;
    throw error;
  });
  if (row !== null && row.digest === waitingSince()) return;
  const read = row === null ? [] : readStoredSet(row);
  // A version nobody can read installs nothing at the next start either.
  if (row === null || Array.isArray(read)) return recordWaitingEngines(null, []);
  recordWaitingEngines(row.digest, await enginesAwaited(store, read.set));
}
