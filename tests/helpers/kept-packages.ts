/**
 * Provider packages as the server store keeps them (`provider_packages`), for the tests of what the installer's runs are
 * handed and what is kept of them. An archive here is a few bytes of text, since nothing in the server opens one: it
 * holds its sha512 against a set's pin and hands it on.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type { InstallerChildRequest } from "@/lib/provider-install/installer-child";
import { type PackPackage, packText, type ProviderPack, readPack } from "@/lib/provider-install/pack";
import type { ProviderSetPackage } from "@/lib/provider-install/set";
import type { KeptPackage } from "@/lib/storage/types";

export const CATALOG_NAME = "@libredb/provider-catalog";

function sha512(bytes: string): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

const archiveText = (name: string, version: string): string => `the archive of ${name} ${version}`;

/** The set's pin of `name` at `version`, its integrity that of `packed`'s archive. */
export function pinOf(name: string, version: string): ProviderSetPackage {
  return { name, version, integrity: sha512(archiveText(name, version)), downgrade: false };
}

/** A package as a pack holds it. */
export function packed(name: string, version: string): PackPackage {
  const { integrity } = pinOf(name, version);
  return { name, version, integrity, archive: Buffer.from(archiveText(name, version)).toString("base64") };
}

/** The manifest of a package with the one engine `id`, as the installer's report holds it. */
export function manifestText(id: string): string {
  const compatibility = [
    { engine: id, product: `${id} server` },
    { engine: id, product: `${id} cloud` },
    { engine: id, product: `${id} server` },
  ];
  return Buffer.from(JSON.stringify({ engines: [{ id, displayName: id.toUpperCase() }], compatibility })).toString(
    "base64",
  );
}

/** The `engines` column of that package. */
export function enginesText(id: string): string {
  return JSON.stringify([{ id, name: id.toUpperCase(), products: [`${id} server`, `${id} cloud`] }]);
}

/** The engine id a name of this scope stands for here. */
export const engineOf = (name: string): string => name.slice("@libredb/provider-".length);

/** The kept row of `name` at `version`. */
export function keptRow(name: string, version: string, fields: Partial<KeptPackage> = {}): KeptPackage {
  const { integrity, archive } = packed(name, version);
  return {
    name,
    version,
    integrity,
    archive,
    proof: null,
    engines: enginesText(engineOf(name)),
    keptAt: "2026-12-01T00:00:00.000Z",
    ...fields,
  };
}

/** The kept row of the catalog at `version`. */
export function keptCatalogRow(version: string, fields: Partial<KeptPackage> = {}): KeptPackage {
  return keptRow(CATALOG_NAME, version, { proof: '{"attestations":[]}', engines: "[]", ...fields });
}

/** The pack a run is handed or writes: the catalog at `catalog`, and `packages`. */
export function packOf(catalog: string, packages: readonly PackPackage[]): ProviderPack {
  const { version, integrity, archive } = packed(CATALOG_NAME, catalog);
  return { catalog: { version, integrity, archive, proof: { attestations: [] } }, packages };
}

/** The value of `name` in the arguments of `request`. */
function flagOf(request: InstallerChildRequest, name: string): string | undefined {
  const at = request.args.indexOf(name);
  return at === -1 ? undefined : request.args[at + 1];
}

/** The pack `request` is handed, read by the pack's own reader, or null without `--from`. */
export function handedPack(request: InstallerChildRequest): ProviderPack | null {
  const file = flagOf(request, "--from");
  if (file === undefined) return null;
  const pack = readPack(fs.readFileSync(file));
  if (Array.isArray(pack)) throw new Error(`the run is handed a pack its reader refuses: ${JSON.stringify(pack)}`);
  return pack;
}

/** Writes `pack` where `request` has the packages kept. */
export function writeKept(request: InstallerChildRequest, pack: ProviderPack): void {
  fs.writeFileSync(flagOf(request, "--keep") as string, packText(pack));
}
