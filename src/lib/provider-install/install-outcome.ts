/**
 * What the boot install of store mode decided for this process (./boot-install.ts): the set version it serves, if any,
 * and, when the desired set could not be installed, the explicit `install-failed` state: the digest that failed and
 * each rule and sentence, the replica then serving the bundled packages alone, since no set this boot did not install
 * is trusted. A served set may miss packages (`missing`): each could not be used by itself, and the others serve.
 * `applied` is the version this process follows: the one it serves, or one that holds a choice and names
 * no package to install, for which nothing is served from the install directory. Never a silent state: every failure is logged once at error with all of it (`logInstallFailure`), and
 * the replica row says the same (./replica-report.ts).
 *
 * Boot admission refuses the installed set whose lock it refuses as a whole as such a failure too
 * (`refuseInstalledSet`, read by src/lib/provider-host/boot.ts), and then admits the bundled directory alone.
 *
 * The outcome lives on `globalThis` under a registered symbol, since Next.js bundles the instrumentation apart from the
 * route handlers, which read it (`providerInstallOutcome`). So does the store-mode config the preflight checked
 * (`providerInstallConfig`), which the admin routes run the installer child with; null means the switch is off.
 */
import { logger } from "@/lib/logger";
import { kindOf, type NotLoadedKind } from "@/lib/provider-host/not-loaded";
import type { MissingFileRead, MissingPackage } from "@/lib/provider-host/providers-missing";
import type { ProviderInstallConfig } from "./boot-install";

/** One refusal of a failed install: Studio's rule id and its sentence. */
export interface InstallRefusalLine {
  readonly rule: string;
  readonly sentence: string;
}

/** A set version this process follows, by the store's number and digest. */
interface AppliedSetVersion {
  readonly version: number;
  readonly digest: string;
}

/** A package of the set that this process installs, with its engines as the store or Studio's own list knows them. */
export type WantedPackage = Pick<MissingPackage, "name" | "version" | "engines">;

/** A set version this process serves from the install directory. */
export interface ServedProviderSet extends AppliedSetVersion {
  readonly directory: string;
  /** Every package the installer was handed, the ones it left out among them. */
  readonly packages: readonly WantedPackage[];
  /** The ones it left out, as the file beside the lock names them. */
  readonly missing: MissingFileRead;
}

/** The desired set that could not be installed, and why. */
export interface ProviderInstallFailure {
  /** The desired set's digest, or null when the store could not be read. */
  readonly failedDigest: string | null;
  readonly refusals: readonly InstallRefusalLine[];
}

/** A package a failed install is without; `kind` where the reason is of the whole and not its own. */
export interface LostPackage extends MissingPackage {
  readonly kind?: NotLoadedKind;
}

/** A failed install of this process's own start, with the packages that are not served for it. */
export interface StartInstallFailure extends ProviderInstallFailure {
  /** None for a set nobody could read, since it is not known then what was wanted. */
  readonly missing: readonly LostPackage[];
}

/**
 * The boot install's outcome: the set served and no failure, or the bundled packages alone (`served` null) with the
 * failure, if any. A failure never serves a set and applies no version.
 */
export type ProviderInstallOutcome =
  | {
      /** When this process's boot install began, ISO-8601 UTC. */
      readonly bootedAt: string;
      readonly served: ServedProviderSet;
      readonly applied: AppliedSetVersion;
      readonly failure: null;
    }
  | {
      /** When this process's boot install began, ISO-8601 UTC. */
      readonly bootedAt: string;
      readonly served: null;
      readonly applied: AppliedSetVersion | null;
      readonly failure: null;
    }
  | {
      /** When this process's boot install began, ISO-8601 UTC. */
      readonly bootedAt: string;
      readonly served: null;
      readonly applied: null;
      readonly failure: StartInstallFailure;
    };

const CONFIG_KEY = Symbol.for("libredb-studio.provider-install-config");

type ConfigHolder = { [CONFIG_KEY]?: ProviderInstallConfig };

/** Records `config`, what the preflight checked in store mode, as this process's. */
export function recordProviderInstallConfig(config: ProviderInstallConfig): void {
  (globalThis as ConfigHolder)[CONFIG_KEY] = Object.freeze({ ...config });
}

/** This process's store-mode config, or null when the switch is off (no boot install ran). */
export function providerInstallConfig(): ProviderInstallConfig | null {
  return (globalThis as ConfigHolder)[CONFIG_KEY] ?? null;
}

/** Test seam: forgets this process's store-mode config. */
export function forgetProviderInstallConfig(): void {
  delete (globalThis as ConfigHolder)[CONFIG_KEY];
}

const OUTCOME_KEY = Symbol.for("libredb-studio.provider-install-outcome");

type OutcomeHolder = { [OUTCOME_KEY]?: ProviderInstallOutcome };

/** Records `outcome` as this process's. */
export function recordProviderInstallOutcome(outcome: ProviderInstallOutcome): void {
  (globalThis as OutcomeHolder)[OUTCOME_KEY] = Object.freeze(outcome);
}

/** This process's outcome, or null when no boot install ran (off mode, or before it). */
export function providerInstallOutcome(): ProviderInstallOutcome | null {
  return (globalThis as OutcomeHolder)[OUTCOME_KEY] ?? null;
}

/** Test seam: forgets this process's outcome. */
export function forgetProviderInstallOutcome(): void {
  delete (globalThis as OutcomeHolder)[OUTCOME_KEY];
}

/** A refusal of a start: `subject` is what the installer's report states it of, null where the sentence says it. */
export interface StartRefusal extends InstallRefusalLine {
  readonly subject: string | null;
}

/** `refusal` as the log and the replica's row hold it, its sentence naming its subject. */
export function refusalLine({ rule, subject, sentence }: StartRefusal): InstallRefusalLine {
  return { rule, sentence: subject === null ? sentence : `${subject}: ${sentence}` };
}

/**
 * What a failed install left without `packages`: each by the refusal of its own where `refusals` hold one, whose subject
 * is `<name>@<version>`, else by the first refusal that is of none of them. That one blames no package whatever its
 * rule, as where the catalog has no signature, so its kind is the whole's, or the permissions file's.
 */
export function missingOfFailure(
  packages: readonly WantedPackage[],
  refusals: readonly StartRefusal[],
): readonly LostPackage[] {
  const subjects = new Set<string | null>(packages.map(({ name, version }) => `${name}@${version}`));
  const whole = refusals.find(({ subject }) => !subjects.has(subject));
  const ofWhole = whole && {
    ...refusalLine(whole),
    about: {},
    kind: kindOf(whole.rule) === "permissions-file" ? ("permissions-file" as const) : ("whole" as const),
  };
  return packages.flatMap(({ name, version, engines }): LostPackage[] => {
    const own = refusals.find(({ subject }) => subject === `${name}@${version}`);
    if (own !== undefined) return [{ name, version, rule: own.rule, sentence: own.sentence, about: {}, engines }];
    return ofWhole === undefined ? [] : [{ name, version, engines, ...ofWhole }];
  });
}

/** Logs `failure` once at error: the digest that failed and each rule and sentence, the bundled packages served alone. */
export function logInstallFailure(failure: ProviderInstallFailure): void {
  logger.error(
    "The desired provider set could not be installed, so this replica serves the bundled provider packages alone",
    undefined,
    {
      route: "provider-install",
      failedDigest: failure.failedDigest,
      refusals: failure.refusals.map(({ rule, sentence }) => `${rule}: ${sentence}`),
    },
  );
}

/**
 * Boot admission refused the lock of `directory`, the operator directory, as a whole, with `sentence`. When `directory`
 * is the set this process installed and adopted, records and logs that as `install-directory-refused`, the bundled packages served
 * alone, and answers true, so admission goes on without it; otherwise answers false and changes nothing.
 */
export function refuseInstalledSet(directory: string | null, sentence: string): boolean {
  const outcome = providerInstallOutcome();
  if (outcome === null || outcome.served === null || outcome.served.directory !== directory) return false;
  const refusal = { rule: "install-directory-refused", subject: directory, sentence };
  const failure = {
    failedDigest: outcome.served.digest,
    refusals: [refusalLine(refusal)],
    missing: missingOfFailure(outcome.served.packages, [refusal]),
  };
  const refused = { bootedAt: outcome.bootedAt, served: null, applied: null, failure };
  recordProviderInstallOutcome(refused);
  logInstallFailure(failure);
  return true;
}
