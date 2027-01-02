/**
 * What a provider version needs, `libredb.provider-needs/1`: the file `needs.json` of `@libredb/provider-catalog`, which
 * the plugins release works out for each version, so that Studio can tell a version that is too new for it from a broken
 * one before it downloads anything.
 *
 *     { "schema": "libredb.provider-needs/1", "baseline": "0.23.0",
 *       "studio": [ { "version", "sdk" } ],
 *       "packages": { "<name>": { "<version>": { "sdk" } } } }
 *
 * - `baseline`: what a version without a row needs at most. No Studio that reads this file holds an older provider SDK.
 * - `packages`: the provider SDK a version needs, where that is above the baseline.
 * - `studio`: the provider SDK each release of LibreDB Studio holds.
 *
 * A member Studio does not know is passed over, since the release goes on writing this form for the Studios that read it.
 * A known one of a wrong form refuses the whole catalog as `catalog-shape`, its pointer beginning with the file: the file
 * is signed, so that is a defect of ours and has to be seen. Another `schema` is a form this Studio does not know.
 *
 * Pure: it reads no file, fetches nothing and runs nothing.
 */
import { decodeJson } from "@/lib/provider-host/provider-artifact";
import type { CatalogRefusal } from "./catalog";
import {
  type DocumentProblem,
  documentRefusal,
  isExactVersion,
  isJsonObject,
  isProviderPackageName,
  pointerToken,
} from "./document-forms";
import { compareVersions, type InstallPackage, type InstallRefusal } from "./package-rules";
import { UNKNOWN_FORM_SENTENCE } from "./screen-sentences";

/** The file's name in the catalog package. */
export const NEEDS_FILE = "needs.json";

/** The rule a version that needs a newer Studio is refused by. */
export const NEEDS_RULE = "install-needs-newer-studio";

const NEEDS_SCHEMA = "libredb.provider-needs/1";

export interface ProviderNeeds {
  readonly baseline: string;
  readonly studio: readonly { readonly version: string; readonly sdk: string }[];
  readonly packages: Readonly<Record<string, Readonly<Record<string, { readonly sdk: string }>>>>;
}

/** What is known of the needs of a catalog: null for one from before the file, which states none. */
export type KnownNeeds = ProviderNeeds | "unknown-form" | null;

/** This Studio: its own version, and the one of the provider SDK its manifest validator is compiled from. */
export interface StudioVersions {
  readonly version: string;
  readonly sdk: string;
}

/** The Studio a version needs, null where the catalog knows no release that has what it needs. */
export interface NeededStudio {
  readonly studio: string | null;
}

/** The refusals of one read. */
class Refusals {
  readonly list: CatalogRefusal[] = [];

  add(pointer: string, problem: DocumentProblem): void {
    this.list.push(documentRefusal("catalog-shape", `/${NEEDS_FILE}${pointer}`, problem));
  }

  /** The exact version at `key` of the object at `pointer`, or the empty text with its refusal. */
  version(object: Record<string, unknown>, key: string, pointer: string): string {
    const value = object[key];
    if (typeof value === "string" && isExactVersion(value)) return value;
    const wrong = typeof value === "string" ? "pattern-mismatch" : "wrong-type";
    this.add(`${pointer}/${key}`, Object.hasOwn(object, key) ? wrong : "missing-key");
    return "";
  }

  /** The SDK at `key` of `of`, an object whose key is a version. */
  need(of: Record<string, unknown>, key: string, pointer: string): { readonly sdk: string } {
    const at = `${pointer}/${pointerToken(key)}`;
    const value = of[key];
    if (!isExactVersion(key)) this.add(at, "pattern-mismatch");
    else if (isJsonObject(value)) return { sdk: this.version(value, "sdk", at) };
    else this.add(at, "wrong-type");
    return { sdk: "" };
  }
}

/** The needs in `bytes`, UTF-8 JSON; or a form this Studio does not know; or every refusal of it, in document order. */
export function readProviderNeeds(bytes: Uint8Array): ProviderNeeds | "unknown-form" | CatalogRefusal[] {
  const refusals = new Refusals();
  const value = decodeJson(bytes)?.value;
  if (!isJsonObject(value)) {
    refusals.add("", value === undefined ? "not-json" : "wrong-type");
    return refusals.list;
  }
  if (!Object.hasOwn(value, "schema")) {
    refusals.add("/schema", "missing-key");
    return refusals.list;
  }
  if (value.schema !== NEEDS_SCHEMA) return "unknown-form";
  const baseline = refusals.version(value, "baseline", "");
  const studio: { version: string; sdk: string }[] = [];
  if (Array.isArray(value.studio)) {
    value.studio.forEach((release: unknown, index) => {
      const at = `/studio/${index}`;
      if (!isJsonObject(release)) refusals.add(at, "wrong-type");
      else
        studio.push({ version: refusals.version(release, "version", at), sdk: refusals.version(release, "sdk", at) });
    });
  } else refusals.add("/studio", Object.hasOwn(value, "studio") ? "wrong-type" : "missing-key");
  const packages: Record<string, Record<string, { readonly sdk: string }>> = {};
  if (isJsonObject(value.packages)) {
    for (const [name, versions] of Object.entries(value.packages)) {
      const at = `/packages/${pointerToken(name)}`;
      if (!isProviderPackageName(name)) refusals.add(at, "outside-scope");
      else if (!isJsonObject(versions)) refusals.add(at, "wrong-type");
      else {
        packages[name] = Object.fromEntries(
          Object.keys(versions).map((version) => [version, refusals.need(versions, version, at)]),
        );
      }
    }
  } else refusals.add("/packages", Object.hasOwn(value, "packages") ? "wrong-type" : "missing-key");
  return refusals.list.length > 0 ? refusals.list : { baseline, studio, packages };
}

/**
 * The Studio `version` of the package `name` needs, or null when `own` has what it needs: the lowest release above this
 * one whose provider SDK is not below the needed one.
 */
export function neededStudio(
  name: string,
  version: string,
  needs: KnownNeeds,
  own: StudioVersions,
): NeededStudio | null {
  if (needs === null || needs === "unknown-form") return null;
  const needed = needs.packages[name]?.[version]?.sdk;
  if (needed === undefined || compareVersions(needed, own.sdk) <= 0) return null;
  const fitting = needs.studio
    .filter((release) => compareVersions(release.version, own.version) > 0 && compareVersions(release.sdk, needed) >= 0)
    .map((release) => release.version)
    .sort(compareVersions);
  return { studio: fitting[0] ?? null };
}

/** What a person reads of a version that needs a newer Studio than `own`. */
export function neededStudioSentence(version: string, { studio }: NeededStudio, own: string): string {
  return studio === null
    ? `${version} needs a newer LibreDB Studio than ${own}.`
    : `${version} needs LibreDB Studio ${studio} or newer. This is ${own}.`;
}

/**
 * `install-needs-newer-studio`: the version needs a newer Studio than `own`, as the catalog's `needs` say; or they say it
 * in a form this Studio does not know, and the package is not one that `isKept` here already. Null otherwise, also where
 * nothing is known of the needs: the trial judges then.
 */
export function needRefusal(
  { name, version }: InstallPackage,
  needs: KnownNeeds,
  own: StudioVersions,
  isKept: boolean,
): InstallRefusal | null {
  const refused = (reason: string) => ({ rule: NEEDS_RULE, name, version, reason });
  if (needs === "unknown-form") return isKept ? null : refused(UNKNOWN_FORM_SENTENCE);
  const needed = neededStudio(name, version, needs, own);
  return needed === null ? null : refused(neededStudioSentence(version, needed, own.version));
}
