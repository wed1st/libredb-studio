/**
 * `providers.missing.json`, the file beside a providers directory's lock that says which packages an install left out
 * and why (`providers install --each`, scripts/providers-install.ts). The installer writes it and boot (./boot.ts) reads
 * it, both through this module, as they do the lock.
 *
 *     { "schema": "libredb.providers-missing/1",
 *       "packages": [ { "name", "version", "rule", "sentence", "about",
 *                       "engines": [ { "id", "name", "products" } ] } ] }
 *
 * - `rule` is the installer's rule id and `sentence` its sentence, one line; `about` the closed set of facts a reader's
 *   own sentence needs, each a text and none required ({@link MissingFacts}).
 * - `engines` are the engines nothing serves for it, named as the provider catalog or its own manifest names them.
 * - The packages are sorted by name and no name is there twice.
 *
 * The file explains and serves nothing: an entry only ever ends in a sentence, so a file that claims an engine for a
 * package that is not there opens nothing, and one that cannot be read does not stop a start.
 */
import path from "node:path";
import {
  type DocumentProblem,
  type DocumentRefusal,
  documentRefusal,
  isExactVersion,
  isJsonObject,
  keyRefusals,
} from "@/lib/provider-install/document-forms";
import type { MissingEngine, MissingFacts } from "./missing-engines";
import { decodeJson, readBoundedFile } from "./provider-artifact";
import {
  byCodeUnits,
  ENGINE_ID_FORM,
  LOCK_BYTE_CAP,
  LOCK_ENGINE_CAP,
  LOCK_ENTRY_CAP,
  MISSING_FILE_NAME,
  PACKAGE_NAME_FORM,
  type StringForm,
} from "./providers-lock-format";

const MISSING_SCHEMA = "libredb.providers-missing/1";

/** One package an install left out. */
export interface MissingPackage {
  readonly name: string;
  readonly version: string;
  readonly rule: string;
  readonly sentence: string;
  readonly about: MissingFacts;
  readonly engines: readonly MissingEngine[];
}

/** What the file holds. */
export interface MissingFile {
  readonly packages: readonly MissingPackage[];
}

type MissingRefusal = DocumentRefusal<"missing-shape">;

const PACKAGE_KEYS = ["name", "version", "rule", "sentence", "about", "engines"] as const;
const FACT_KEYS = ["registry", "date", "replacement", "rowVersion", "reason"] as const;
const ENGINE_KEYS = ["id", "name", "products"] as const;
const RULE_FORM: StringForm = { pattern: /^[a-z][a-z0-9-]*$/, maxLength: 64 };
const TEXT_MAX_LENGTH = 8192;
/** One line of text: no C0 or C1 control character. */
const ONE_LINE = /^[^\u0000-\u001f\u007f-\u009f]+$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]+/g;

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.length <= TEXT_MAX_LENGTH && ONE_LINE.test(value);

const inForm =
  ({ pattern, maxLength }: StringForm) =>
  (value: string) =>
    value.length <= maxLength && pattern.test(value);

const isEngineId = inForm(ENGINE_ID_FORM);
/** Whether `text` is a day a reader can name. */
export const isDate = (text: string): boolean => isText(text) && !Number.isNaN(Date.parse(text));

/** The refusals of one read. */
class Refusals {
  readonly list: MissingRefusal[] = [];

  add(pointer: string, problem: DocumentProblem): void {
    this.list.push(documentRefusal("missing-shape", pointer, problem));
  }

  /** Whether `value` is an object of `required` and `optional` keys alone. */
  isObject(
    value: unknown,
    pointer: string,
    required: readonly string[],
    optional: readonly string[] = [],
  ): value is Record<string, unknown> {
    if (!isJsonObject(value)) {
      this.add(pointer, "wrong-type");
      return false;
    }
    const keys = keyRefusals("missing-shape", value, required, optional, pointer);
    this.list.push(...keys);
    return keys.length === 0;
  }

  /** Whether `value` is a list of at most `most`. */
  isList(value: unknown, pointer: string, most: number): value is unknown[] {
    if (!Array.isArray(value)) this.add(pointer, "wrong-type");
    else if (value.length > most) this.add(pointer, "too-many");
    else return true;
    return false;
  }

  /** Refuses a `value` that is not text, or not one `isValid` takes. */
  text(value: unknown, pointer: string, isValid: (text: string) => boolean = isText): void {
    if (typeof value !== "string") this.add(pointer, "wrong-type");
    else if (!isValid(value)) this.add(pointer, "pattern-mismatch");
  }
}

function checkEngines(value: unknown, pointer: string, refusals: Refusals): void {
  if (!refusals.isList(value, pointer, LOCK_ENGINE_CAP)) return;
  const ids = new Set<unknown>();
  value.forEach((engine: unknown, index) => {
    const at = `${pointer}/${index}`;
    if (!refusals.isObject(engine, at, ENGINE_KEYS)) return;
    refusals.text(engine.id, `${at}/id`, isEngineId);
    if (ids.has(engine.id)) refusals.add(`${at}/id`, "duplicate");
    ids.add(engine.id);
    refusals.text(engine.name, `${at}/name`);
    if (!Array.isArray(engine.products) || !engine.products.every(isText)) {
      refusals.add(`${at}/products`, "wrong-type");
    }
  });
}

function checkPackage(value: unknown, pointer: string, refusals: Refusals): void {
  if (!refusals.isObject(value, pointer, PACKAGE_KEYS)) return;
  refusals.text(value.name, `${pointer}/name`, inForm(PACKAGE_NAME_FORM));
  refusals.text(value.version, `${pointer}/version`, isExactVersion);
  refusals.text(value.rule, `${pointer}/rule`, inForm(RULE_FORM));
  refusals.text(value.sentence, `${pointer}/sentence`);
  const { about } = value;
  if (refusals.isObject(about, `${pointer}/about`, [], FACT_KEYS)) {
    for (const key of Object.keys(about)) {
      refusals.text(about[key], `${pointer}/about/${key}`, key === "date" ? isDate : isText);
    }
  }
  checkEngines(value.engines, `${pointer}/engines`, refusals);
}

/** What `bytes` hold, UTF-8 JSON without a byte order mark, or every refusal of it. */
export function readMissing(bytes: Uint8Array): MissingFile | MissingRefusal[] {
  const refusals = new Refusals();
  const decoded = decodeJson(bytes);
  if (decoded === undefined) {
    refusals.add("", "not-json");
    return refusals.list;
  }
  const { value } = decoded;
  if (!refusals.isObject(value, "", ["schema", "packages"])) return refusals.list;
  if (value.schema !== MISSING_SCHEMA) refusals.add("/schema", "value-not-allowed");
  const { packages } = value;
  if (!refusals.isList(packages, "/packages", LOCK_ENTRY_CAP)) return refusals.list;
  packages.forEach((pkg, index) => checkPackage(pkg, `/packages/${index}`, refusals));
  if (refusals.list.length > 0) return refusals.list;
  const read = packages as MissingPackage[];
  read.forEach(({ name }, index) => {
    const before = read[index - 1];
    if (before !== undefined && before.name >= name) {
      refusals.add(`/packages/${index}/name`, before.name === name ? "duplicate" : "out-of-order");
    }
  });
  return refusals.list.length > 0 ? refusals.list : { packages: read };
}

/** `text` as this file and the installer's reports hold one: a single line of a bounded length. */
export const oneLine = (text: string): string => text.replace(CONTROL, " ").trim().slice(0, TEXT_MAX_LENGTH);

/** The file's text for `packages`, in the order the reader asks for. */
export function missingText(packages: readonly MissingPackage[]): string {
  const sorted = [...packages].sort((a, b) => byCodeUnits(a.name, b.name));
  const written = sorted.map((pkg) => ({
    ...pkg,
    sentence: oneLine(pkg.sentence),
    about: Object.fromEntries(Object.entries(pkg.about).map(([key, text]) => [key, oneLine(text)])),
  }));
  return `${JSON.stringify({ schema: MISSING_SCHEMA, packages: written }, null, 2)}\n`;
}

/** What a read of a directory's file answers: its packages, and why it cannot be read, or null. */
export interface MissingFileRead extends MissingFile {
  readonly problem: string | null;
}

/** The packages the file of `directory` names, none where there is no file; and why it cannot be read, or null. */
export function readMissingFile(directory: string): MissingFileRead {
  // The operator's directory, never a file of the build's project.
  const file = path.join(/* turbopackIgnore: true */ directory, MISSING_FILE_NAME);
  const read = readBoundedFile(file, LOCK_BYTE_CAP);
  if (!read.ok) {
    const problem = read.failure === "missing" ? null : `it cannot be read (${read.errno ?? read.failure})`;
    return { packages: [], problem };
  }
  const found = readMissing(read.bytes);
  if (!Array.isArray(found)) return { ...found, problem: null };
  return { packages: [], problem: found.map(({ pointer, problem }) => `${pointer || "/"} is ${problem}`).join("; ") };
}
