/**
 * What a server store keeps of the installed provider packages (docs/STORAGE.md, "The provider set tables"): the rule
 * every store deletes by, and which catalog takes the place of the one it holds. The stores hand over what they read,
 * in the transaction that writes, so the three of them keep the same rows.
 * Pure: it reads no store and no file.
 */
import { isExactVersion } from "@/lib/provider-install/document-forms";
import { compareVersions } from "@/lib/provider-install/package-rules";
import { readSetVersion } from "@/lib/provider-install/set";
import type { PackageKey } from "./types";

/** What `packagesNeeded` answers. */
export interface NeededPackages {
  /** The packages that stay, each once. */
  readonly packages: readonly PackageKey[];
  /** Whether the set before the last change of packages was among the documents, so that no older one is needed. */
  readonly hasStepBack: boolean;
}

/** The packages the set `document` names, or null for one this version of Studio cannot read. */
function packagesOf(document: string): readonly PackageKey[] | null {
  if (!document.isWellFormed()) return null;
  const set = readSetVersion(new TextEncoder().encode(document));
  return "packages" in set ? set.packages : null;
}

const idOf = ({ name, version }: PackageKey): string => `${name}@${version}`;

/** One text for the packages of a set, which a set lists sorted by name. */
const listOf = (packages: readonly PackageKey[]): string => packages.map(idOf).join("\n");

/**
 * The packages to keep over `documents`, the versions of the set, newest first, and `plans`, the documents of the plans
 * that can still be applied: those of the newest version, those of the set before the last change of packages, so that
 * one step back needs no registry, and those of every plan. A version that changed the engines in use alone is no step.
 * It reads no document behind that step. Null when one of them cannot be read, since nobody knows what it needs: then
 * nothing is deleted.
 */
export function packagesNeeded(documents: Iterable<string>, plans: readonly string[]): NeededPackages | null {
  const needed = new Map<string, PackageKey>();
  const keep = (packages: readonly PackageKey[]) => {
    for (const { name, version } of packages) needed.set(idOf({ name, version }), { name, version });
  };
  for (const plan of plans) {
    const packages = packagesOf(plan);
    if (packages === null) return null;
    keep(packages);
  }
  let newest: string | undefined;
  let hasStepBack = false;
  for (const document of documents) {
    const packages = packagesOf(document);
    if (packages === null) return null;
    newest ??= listOf(packages);
    hasStepBack = listOf(packages) !== newest;
    keep(packages);
    if (hasStepBack) break;
  }
  return { packages: [...needed.values()], hasStepBack };
}

/**
 * Whether the catalog of version `offered` takes the place of the one a store holds at `held`, undefined for none: only
 * a newer one does, so what is known of withdrawals is never forgotten. `unproven` is the version of a held catalog that
 * was handed to the installer and did not prove: it gives way to any, since the version its row states is no more
 * believed than the rest of it.
 */
export function replacesCatalog(held: string | undefined, offered: string, unproven?: string): boolean {
  if (held === undefined || held === unproven || !isExactVersion(held)) return true;
  return compareVersions(offered, held) > 0;
}
