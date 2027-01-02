/**
 * What an administrator reads of a provider package that is not loaded: why, and what helps; and of a registry that did
 * not give its provider catalog. Everybody else reads `notLoadedTypeSentence` (src/lib/db/type-id-sentences.ts), which
 * names neither a rule nor a package.
 */
import type { RegistryProblem } from "@/lib/provider-install/report";
import { UNKNOWN_FORM, UNKNOWN_FORM_SENTENCE } from "@/lib/provider-install/screen-sentences";
import type { NotLoaded } from "./not-loaded";

/** What a check of this Studio found, as the end of "This Studio does not accept it: ". */
export const REFUSED_CLAUSES: Readonly<Record<string, string>> = Object.freeze({
  "install-admission": "it did not pass the checks of a start",
  "install-bundled-engine": "a provider package that comes with Studio has the same engine",
  "install-bundled-name": "a provider package of this name comes with Studio",
  "install-dependencies": "it needs other npm packages, and Studio installs none",
  "install-downgrade": "it is older than the version it takes the place of",
  "install-integrity": "what was downloaded is not what was published",
  "install-lock": "its files are not in the form Studio reads",
  "install-native": "it holds a native file, which only provider packages that come with Studio may have",
  "install-provenance": "nothing proves where it was built",
  "install-registry-signature": "the signature of the registry does not fit it",
  "install-scripts": "it wants to run a script when it is installed",
  "install-size": "it is larger than a provider package may be",
  "install-state-directory": "it needs a folder on the server, which only provider packages that come with Studio get",
  "install-tarball-shape": "its archive is not in the form Studio reads",
  "install-trusted-publisher": "it was not published the way LibreDB publishes",
  PROVIDER_LOCK_INVALID: "its entry in the list of installed packages is damaged",
  PROVIDER_PATH_OUTSIDE: "it holds a link or a file outside its own folder",
  PROVIDER_DIGEST_MISMATCH: "its files changed after they were installed",
  PROVIDER_IDENTITY_MISMATCH: "its files name another package or version",
  PROVIDER_ID_COLLISION: "another provider package here has the same name or engine",
  PROVIDER_SCHEMA_INVALID: "its description of the engine is not in the form Studio reads",
  PROVIDER_MODULE_FORMAT: "its code is not in the form Studio loads",
  PROVIDER_LOAD_FAILED: "its code failed when Studio loaded it",
  PROVIDER_NATIVE_UNSUPPORTED: "it holds a native file, which only provider packages that come with Studio may have",
  PROVIDER_RECORD_INVALID: "its code does not fit its description",
  PROVIDER_CATALOG_CONFLICT: "it takes a name another provider package here has",
});

const ANY_CLAUSE = "it did not pass one of its checks";

const ended = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

const DAY_FORMAT = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

/** The day of the ISO-8601 time `iso` in words, "10 December 2026", the same one everywhere. */
export const dayInWords = (iso: string): string => DAY_FORMAT.format(new Date(iso));

/** What a registry that did not give a package did, and what helps: `reason` is what it answered, where it did. */
function registrySentences({ registry = "the registry", reason }: NotLoaded["about"], when: string) {
  return reason === undefined
    ? { did: `${registry} did not answer ${when}`, helps: `Restart Studio when ${registry} answers again.` }
    : {
        did: `${registry} did not give it ${when} (${reason})`,
        helps: `Restart Studio when ${registry} has it again, or remove it.`,
      };
}

/** What a registry did in place of giving a provider catalog this Studio can use. */
export function catalogProblemSentence({ registry, kind, answer }: RegistryProblem): string {
  switch (kind) {
    case "no-answer":
      return `${registry} did not answer.`;
    case "answered":
      return `${registry} did not give its catalog (${answer}).`;
    case "refused":
      return `This Studio does not accept the provider catalog of ${registry}.`;
  }
}

/** Why `pkg` is not loaded and what helps, a sentence each. */
export function whyAndHelp(pkg: NotLoaded): { readonly why: string; readonly helps: string } {
  const { version, about, kind, rule, sentence } = pkg;
  switch (kind) {
    case "kept-damaged":
    case "kept-gone": {
      const { did, helps } = registrySentences(about, "when Studio started");
      const copy =
        kind === "kept-damaged" ? "The copy this server keeps of it is damaged" : "This server keeps no copy of it";
      return { why: `${copy}, and ${did}.`, helps };
    }
    case "not-fetched": {
      const { did, helps } = registrySentences(about, "when it was to be downloaded");
      return { why: `${did}.`, helps };
    }
    case "withdrawn":
      return {
        why: ended(`Version ${version} was withdrawn: ${about.reason ?? sentence}`),
        helps:
          about.replacement === undefined
            ? "No newer version is there yet. You can remove it."
            : `Version ${about.replacement} can be installed in its place.`,
      };
    case "not-in-catalog": {
      const of = about.date === undefined ? "" : `, of ${dayInWords(about.date)},`;
      return {
        why: `The provider catalog this server knows${of} does not have version ${version}.`,
        helps: "Look for a newer catalog below, then restart Studio.",
      };
    }
    case "newer-studio":
      // Every version is refused alike then, an older one too.
      if (sentence === UNKNOWN_FORM_SENTENCE) return { why: UNKNOWN_FORM, helps: "Update Studio." };
      return {
        why: rule === "install-needs-newer-studio" ? sentence : "It needs a newer Studio than this one.",
        helps: "Update Studio, or install an older version.",
      };
    case "permissions-row":
      return about.rowVersion === undefined
        ? {
            why: ended(`The row of this server's permissions file for it is not one for this package: ${sentence}`),
            helps: "Correct its rows in the file. Then restart Studio.",
          }
        : {
            why: `The permissions file of this server speaks of version ${about.rowVersion}, and this is ${version}.`,
            helps: `Add a row for ${version} to the file. Then restart Studio.`,
          };
    case "permissions-file":
      return {
        why: "The permissions file of this server cannot be read, so no installed provider package is loaded.",
        helps: "Correct the file, and restart Studio.",
      };
    case "refused":
      return {
        why: `This Studio does not accept it: ${REFUSED_CLAUSES[rule] ?? ANY_CLAUSE}.`,
        helps: "Install another version, or remove it.",
      };
    case "start":
      return {
        why: "It ended or did not answer when Studio tried it at the start.",
        helps: "Studio tries it again at each start. You can install another version, or remove it.",
      };
    case "whole":
      return {
        why: sentence,
        helps: "Correct the cause and restart Studio, or go back to an earlier version.",
      };
  }
}
