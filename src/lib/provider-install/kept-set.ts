/**
 * The provider packages the server store keeps (`provider_packages`, docs/STORAGE.md), as the installer's runs use them:
 * the start's (./boot-install.ts), a trial's and a catalog read's (./screen-runs.ts).
 *
 * - `handKept` writes what the store keeps of a set as a pack (./pack.ts), which the run is handed as `--from`. Nothing
 *   in it is believed: the installer proves the catalog and holds each package against the set's pin. So a row is left
 *   out only where the pack's own reader would refuse it, which would refuse the whole run; the installer then
 *   downloads that package. Without a usable catalog there is no pack.
 * - `keptRows` makes the rows of what a run used, the pack it wrote (`--keep`) with the engines its report states. Each
 *   archive is held against the set's pin again, since package code ran as this user after that pack was written.
 * - A catalog that took the place of the kept one is named in the log: a newer one at info, and otherwise the kept one
 *   at warn, as changed.
 * - A store that cannot be read or written, or does not answer within `KEPT_STORE_MS`, never ends a run: it is one line
 *   at warn that says what follows, and the packages come from the registry, now or at the next start.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { logger } from "@/lib/logger";
import { decodeJson, readBoundedFile } from "@/lib/provider-host/provider-artifact";
import { within } from "@/lib/settings/wait";
import type { KeptPackage, ProviderSetStore } from "@/lib/storage/types";
import { type KeptEngine, keptEnginesText, readKeptEngines } from "./kept-engines";
import {
  PACK_FILE_CAP,
  type PackCatalog,
  type PackPackage,
  packText,
  type ProviderPack,
  readPack,
  usablePack,
} from "./pack";
import { CATALOG_PACKAGE, compareVersions } from "./package-rules";
import type { InstallReportPackage } from "./report";
import type { ProviderSetPackage } from "./set";

const ROUTE = "provider-install";

/**
 * How long a run waits for the store at its read of the kept packages, and again at its write. The limits a store has
 * of its own are not enough: a server that goes silent holds a new connection for 30 s and an open transaction for good.
 */
export const KEPT_STORE_MS = 10_000;

/** What the runs ask of the store. */
export type KeptPackageStore = Pick<ProviderSetStore, "readKeptPackages" | "keepPackages">;

/** What a run is handed of the kept packages. */
export interface HandedPack {
  /** The pack, and the file it is in; null where the store keeps no catalog or none that can be used. */
  readonly pack: { readonly content: ProviderPack; readonly file: string } | null;
  /** The version of the catalog the store holds, which any other replaces when this one was not proven. */
  readonly heldCatalog: string | undefined;
  /** When the catalog the store holds was kept, ISO-8601 UTC. */
  readonly catalogKeptAt: string | undefined;
  /** The packages the store has a row of, by name: whether its archive is the one the set pins, and its engines. */
  readonly rows: ReadonlyMap<string, KeptRow>;
}

/** What the store's row of a package says of it. */
interface KeptRow {
  readonly isWhole: boolean;
  readonly engines: readonly KeptEngine[] | null;
}

const NOTHING_HANDED: HandedPack = {
  pack: null,
  heldCatalog: undefined,
  catalogKeptAt: undefined,
  rows: new Map(),
};

/** Whether `archive` is the Base64 of the bytes `integrity` is the sha512 of, and the one form of it a pack takes. */
function isArchiveOf(archive: string, integrity: string): boolean {
  const bytes = Buffer.from(archive, "base64");
  return (
    `sha512-${createHash("sha512").update(bytes).digest("base64")}` === integrity &&
    bytes.toString("base64") === archive
  );
}

/** A package as log lines name it. */
export const packageId = ({ name, version }: { readonly name: string; readonly version: string }): string =>
  `${name}@${version}`;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The kept row of `pkg` among `rows` when its archive is the one the set pins. */
function wholeArchive(rows: readonly KeptPackage[], pkg: ProviderSetPackage): KeptPackage | undefined {
  const row = rows.find(({ name, version }) => name === pkg.name && version === pkg.version);
  return row !== undefined && isArchiveOf(row.archive, pkg.integrity) ? row : undefined;
}

/** The packages of `wanted` that `rows` do not keep whole: no row, another archive, or engines nobody can read. */
export function notKept(
  rows: readonly KeptPackage[],
  wanted: readonly ProviderSetPackage[],
): readonly ProviderSetPackage[] {
  return wanted.filter((pkg) => {
    const row = wholeArchive(rows, pkg);
    return row === undefined || row.integrity !== pkg.integrity || readKeptEngines(row.engines) === null;
  });
}

/**
 * Writes the kept packages of `wanted` and the kept catalog as a pack into `scratch`; see the module's docblock. One that
 * is changed is named at warn, and one without a row only where the set `isApplied`, since a planned set has new ones.
 */
export async function handKept(
  store: () => Promise<KeptPackageStore>,
  wanted: readonly ProviderSetPackage[],
  scratch: string,
  isApplied: boolean,
): Promise<HandedPack> {
  let known = NOTHING_HANDED;
  try {
    const rows = await within(
      store().then((kept) => kept.readKeptPackages(wanted)),
      KEPT_STORE_MS,
    );
    if (rows.length === 0) return known;
    const catalog = rows.find(({ name }) => name === CATALOG_PACKAGE);
    const held = wanted.flatMap((pkg) => {
      const row = wholeArchive(rows, pkg);
      if (row === undefined) return [];
      return [{ name: pkg.name, version: pkg.version, integrity: pkg.integrity, archive: row.archive }];
    });
    const keptRow = (pkg: ProviderSetPackage) =>
      rows.find(({ name, version }) => name === pkg.name && version === pkg.version);
    const isWhole = (pkg: ProviderSetPackage) => held.some(({ name }) => name === pkg.name);
    const missing = wanted.filter((pkg) => !isWhole(pkg) && (isApplied || keptRow(pkg) !== undefined));
    known = {
      pack: null,
      heldCatalog: catalog?.version,
      catalogKeptAt: catalog?.keptAt,
      rows: new Map(
        wanted.flatMap((pkg): (readonly [string, KeptRow])[] => {
          const row = keptRow(pkg);
          return row === undefined
            ? []
            : [[pkg.name, { isWhole: isWhole(pkg), engines: readKeptEngines(row.engines) }]];
        }),
      ),
    };
    const content = packOf(catalog, held);
    const named = [
      ...(content === null ? [catalog === undefined ? CATALOG_PACKAGE : packageId(catalog)] : []),
      ...missing.map(packageId),
    ];
    if (named.length > 0) warnChanged(named);
    if (content === null) return known;
    const file = path.join(/* turbopackIgnore: true */ scratch, "pack.json");
    fs.writeFileSync(file, packText(content));
    return { ...known, pack: { content, file } };
  } catch (error) {
    logger.warn("The kept provider packages could not be read, so they are downloaded", {
      route: ROUTE,
      error: errorText(error),
    });
    return known;
  }
}

/** The pack of the kept `catalog` and `packages`, or null without a catalog a pack can have. */
function packOf(catalog: KeptPackage | undefined, packages: readonly PackPackage[]): ProviderPack | null {
  const proof = decodeJson(Buffer.from(catalog?.proof ?? ""));
  if (catalog === undefined || proof === undefined) return null;
  const { version, integrity, archive } = catalog;
  return usablePack({ version, integrity, archive, proof: proof.value }, packages);
}

/** The pack a run wrote to `file`, or null when it wrote none, since all it used was handed to it. */
export function packKept(file: string): ProviderPack | null {
  const read = readBoundedFile(file, PACK_FILE_CAP);
  if (!read.ok) {
    if (read.failure === "missing") return null;
    throw new Error(`the pack the installer wrote cannot be read: ${read.errno ?? read.failure}`);
  }
  const pack = readPack(read.bytes);
  if (Array.isArray(pack)) throw new Error("the pack the installer wrote is not one Studio can read");
  return pack;
}

/** The row of `pack`'s catalog. */
export function catalogRow({ catalog }: ProviderPack, keptAt: string): KeptPackage {
  const { version, integrity, archive, proof } = catalog;
  return { name: CATALOG_PACKAGE, version, integrity, archive, proof: JSON.stringify(proof), engines: "[]", keptAt };
}

/**
 * The rows of `pack`, its catalog and each package, whose engines are those `reported` states. A package that is not the
 * one `pins` name is raised; one whose files the run did not come to read has no engines yet and is left out.
 */
export function keptRows(
  pack: ProviderPack,
  pins: readonly ProviderSetPackage[],
  reported: readonly InstallReportPackage[],
  keptAt: string,
): KeptPackage[] {
  const packages = pack.packages.flatMap(({ name, version, archive }) => {
    const pin = pins.find((pkg) => pkg.name === name && pkg.version === version);
    if (pin === undefined || !isArchiveOf(archive, pin.integrity)) {
      throw new Error(`the pack the installer wrote holds another ${name}@${version} than the set pins`);
    }
    const manifest = reported.find((pkg) => pkg.name === name && pkg.version === version)?.manifest ?? null;
    const engines = manifest === null ? null : keptEnginesText(manifest);
    if (engines === null) return [];
    return [{ name, version, integrity: pin.integrity, archive, proof: null, engines, keptAt }];
  });
  return [catalogRow(pack, keptAt), ...packages];
}

/** What came of the pack a run wrote: none was written, its rows are in the store, or the store did not take them. */
export type Keeping = "nothing" | "kept" | "not-kept";

/**
 * Keeps what a run used that was not handed to it: the rows `rowsOf` makes of the pack it wrote to `file`. Over the held
 * catalog any other goes that the run proved in its place.
 */
export async function keepUsed(
  store: () => Promise<KeptPackageStore>,
  file: string,
  given: HandedPack,
  rowsOf: (pack: ProviderPack) => readonly KeptPackage[],
): Promise<Keeping> {
  try {
    const pack = packKept(file);
    if (pack === null) return "nothing";
    if (given.pack !== null) nameCatalog(given.pack.content.catalog, pack.catalog);
    const rows = rowsOf(pack);
    await within(
      store().then((kept) => kept.keepPackages(rows, given.heldCatalog)),
      KEPT_STORE_MS,
    );
    return "kept";
  } catch (error) {
    logger.warn("The downloaded provider packages may not have been kept, so the next start may download them again", {
      route: ROUTE,
      error: errorText(error),
    });
    return "not-kept";
  }
}

/** Names the catalog a run `used` in place of the one `handed` to it: a newer one, or else the one handed, as changed. */
function nameCatalog(handed: PackCatalog, used: PackCatalog): void {
  const idOf = ({ version }: PackCatalog) => packageId({ name: CATALOG_PACKAGE, version });
  if (compareVersions(used.version, handed.version) > 0) {
    const packages = [idOf(used)];
    logger.info("A newer provider catalog than the kept one was downloaded", { route: ROUTE, packages });
    return;
  }
  const isSame = (["version", "archive", "proof"] as const).every(
    (key) => JSON.stringify(handed[key]) === JSON.stringify(used[key]),
  );
  if (!isSame) warnChanged([idOf(handed)]);
}

/** Says at warn that `packages`, as log lines name them, are not in the store as they were kept. */
function warnChanged(packages: readonly string[]): void {
  logger.warn("A kept provider package is missing or changed, so it is downloaded again", { route: ROUTE, packages });
}
