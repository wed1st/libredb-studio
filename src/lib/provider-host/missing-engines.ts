/**
 * The engines nothing serves because their provider package is missing: what each is called, and which of them a package
 * that is there does not have. The composed catalog and the answers the browser reads are made of them, so this module
 * stands apart from the one that reads them from a providers directory (./providers-missing.ts) and imports nothing.
 */

/** One engine nothing serves while its package is missing. */
export interface MissingEngine {
  readonly id: string;
  /** Its display name, or its id where nobody knows one. */
  readonly name: string;
  /** The compatible products its package declares. */
  readonly products: readonly string[];
}

/** What a sentence about a missing package names beside the package. */
export interface MissingFacts {
  /** The host of the registry the package was asked for. */
  readonly registry?: string;
  /** When the provider catalog this server knows was kept, ISO-8601. */
  readonly date?: string;
  /** The version that can be installed in its place. */
  readonly replacement?: string;
  /** The version the permissions file has a row for. */
  readonly rowVersion?: string;
  /** What the provider catalog says of a withdrawn version. */
  readonly reason?: string;
}

/**
 * The engines of `missing` by id, less those a package that is there names, in `taken`: served, not in use or refused.
 * So where Studio ships an engine the shipped one wins. Of two missing packages with one engine the first has it.
 */
export function missingEngines(
  missing: readonly { readonly engines: readonly MissingEngine[] }[],
  ...taken: readonly { has(id: string): boolean }[]
): ReadonlyMap<string, MissingEngine> {
  const found = new Map<string, MissingEngine>();
  for (const engine of missing.flatMap(({ engines }) => engines)) {
    if (!found.has(engine.id) && !taken.some((ids) => ids.has(engine.id))) found.set(engine.id, engine);
  }
  return found;
}
