/**
 * The installed provider packages this process did not load: the ones an install left out (./providers-missing.ts) or a
 * failed install brought none of, and the ones of the operator's directory that boot refused. To a person each of them
 * is not loaded, so the admin page, the log, the replica's row and `/api/ready` read this one list.
 *
 * Boot (./boot.ts) records it on `globalThis` under a registered symbol, since Next.js bundles the instrumentation
 * apart from the route handlers, as ./package-states.ts does.
 */
import type { MissingEngine, MissingFacts } from "./missing-engines";

/** Why a package is not loaded, as a person who runs the server can act on it. */
export type NotLoadedKind =
  | "kept-damaged"
  | "kept-gone"
  | "not-fetched"
  | "withdrawn"
  | "not-in-catalog"
  | "newer-studio"
  | "permissions-row"
  | "permissions-file"
  | "refused"
  | "start"
  /** The set could not be installed as a whole, and this package has no reason of its own. */
  | "whole";

/** One installed package this process did not load. */
export interface NotLoaded {
  readonly name: string;
  readonly version: string;
  readonly engines: readonly MissingEngine[];
  readonly kind: NotLoadedKind;
  /** The installer's rule id, or the code boot refused it with. */
  readonly rule: string;
  readonly sentence: string;
  readonly about: MissingFacts;
}

const of = (kind: NotLoadedKind, ...rules: readonly string[]) => rules.map((rule) => [rule, kind] as const);

/** The kind of every rule the installer states and of every code boot refuses a package with. */
export const RULE_KINDS: Readonly<Record<string, NotLoadedKind>> = Object.freeze(
  Object.fromEntries([
    ...of("kept-damaged", "install-kept-damaged"),
    ...of("kept-gone", "install-kept-gone", "install-not-kept"),
    ...of("not-fetched", "install-not-fetched"),
    ...of("withdrawn", "install-withdrawn"),
    ...of("not-in-catalog", "install-not-in-catalog"),
    ...of("newer-studio", "install-contract", "install-needs-newer-studio", "PROVIDER_CONTRACT_UNSUPPORTED"),
    ...of("permissions-row", "install-grants-row"),
    ...of("permissions-file", "install-grants"),
    ...of("start", "install-admission-ended", "install-admission-silent"),
    ...of(
      "refused",
      "install-admission",
      "install-bundled-engine",
      "install-bundled-name",
      "install-dependencies",
      "install-downgrade",
      "install-integrity",
      "install-lock",
      "install-native",
      "install-provenance",
      "install-registry-signature",
      "install-scripts",
      "install-size",
      "install-state-directory",
      "install-tarball-shape",
      "install-trusted-publisher",
      "PROVIDER_LOCK_INVALID",
      "PROVIDER_PATH_OUTSIDE",
      "PROVIDER_DIGEST_MISMATCH",
      "PROVIDER_IDENTITY_MISMATCH",
      "PROVIDER_ID_COLLISION",
      "PROVIDER_SCHEMA_INVALID",
      "PROVIDER_MODULE_FORMAT",
      "PROVIDER_LOAD_FAILED",
      "PROVIDER_NATIVE_UNSUPPORTED",
      "PROVIDER_RECORD_INVALID",
      "PROVIDER_CATALOG_CONFLICT",
    ),
    ...of(
      "whole",
      "catalog-shape",
      "install-admission-tampered",
      "install-admission-timeout",
      "install-admission-unfinished",
      "install-catalog-rollback",
      "install-catalog-signature",
      "install-directory-refused",
      "install-invocation",
      "install-output",
      "install-pack",
      "install-pack-catalog",
      "install-pack-size",
      "install-pack-write",
      "install-registry",
      "install-report-mismatch",
      "install-report-missing",
      "install-scope",
      "install-store-unreadable",
      "install-timeout",
      "set-choice-empty",
      "set-choice-missing",
      "set-digest",
      "set-duplicate",
      "set-order",
      "set-row",
      "set-shape",
      "set-version",
    ),
  ]),
);

/** The kind of `rule`; one that nobody stated here is a refusal like any other. */
export const kindOf = (rule: string): NotLoadedKind => RULE_KINDS[rule] ?? "refused";

interface Recorded {
  readonly packages: readonly NotLoaded[];
  readonly problem: string | null;
}

const KEY = Symbol.for("libredb-studio.not-loaded-packages");

type Holder = { [KEY]?: Recorded };

/** Records `packages` as what this process did not load, and why the file that names them could not be read, or null. */
export function recordNotLoaded(packages: readonly NotLoaded[], problem: string | null): void {
  (globalThis as Holder)[KEY] = Object.freeze({ packages: Object.freeze([...packages]), problem });
}

/** The installed packages this process did not load, by name; none before a boot recorded them. */
export const notLoadedPackages = (): readonly NotLoaded[] => (globalThis as Holder)[KEY]?.packages ?? [];

/** Why the file that names the packages an install left out could not be read, or null. */
export const notLoadedProblem = (): string | null => (globalThis as Holder)[KEY]?.problem ?? null;

/** Test seam: forgets the record, as a new process would. */
export function forgetNotLoaded(): void {
  delete (globalThis as Holder)[KEY];
}
