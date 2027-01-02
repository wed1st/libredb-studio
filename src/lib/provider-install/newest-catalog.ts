/**
 * The provider catalogs a run of the installer knows, and the one of them that counts. Studio comes with the catalog it
 * was built with, the server store keeps one, and the registry answers one; a person can hand over a fourth in a pack
 * file, which counts as a kept one. Only the newest says which versions there are, which were withdrawn and what each
 * needs, wherever it came from: an older answer, of a registry or of a store that was set back, changes nothing.
 *
 * Every place that takes one catalog of several asks `newestKnown`.
 */
import type { KnownNeeds } from "./needs";
import type { VersionedCatalog } from "./package-rules";

/** The origins, the one preferred among catalogs of one sequence first. */
export const CATALOG_ORIGINS = ["registry", "kept", "studio"] as const;

/** Where a catalog came from: the registry in this run, a pack or the server store, or Studio's own files. */
export type CatalogOrigin = (typeof CATALOG_ORIGINS)[number];

/** A catalog that can be believed: proven in this run, or Studio's own, which is trusted as the code around it is. */
export interface KnownCatalog extends VersionedCatalog {
  readonly origin: CatalogOrigin;
  /** The sha512 of its archive, which a provider set pins. */
  readonly integrity: string;
  readonly needs: KnownNeeds;
  /** The day it was signed, null for one that was never signed and states none. */
  readonly provenAt: Date | null;
}

/**
 * The one of the highest sequence, of equal ones the registry's, then a kept one, then Studio's own.
 * @param own the catalog Studio came with
 * @param others the others the run read, null for one it could not prove
 */
export function newestKnown(own: KnownCatalog, others: readonly (KnownCatalog | null)[]): KnownCatalog {
  return others.reduce<KnownCatalog>((newest, other) => {
    if (other === null) return newest;
    const ahead = other.catalog.sequence - newest.catalog.sequence;
    const isPreferred = CATALOG_ORIGINS.indexOf(other.origin) < CATALOG_ORIGINS.indexOf(newest.origin);
    return ahead > 0 || (ahead === 0 && isPreferred) ? other : newest;
  }, own);
}
