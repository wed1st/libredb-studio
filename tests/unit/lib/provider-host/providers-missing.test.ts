/** The file that says which packages an install left out (src/lib/provider-host/providers-missing.ts). */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { MISSING_FILE_NAME } from "@/lib/provider-host/providers-lock-format";
import { type MissingPackage, missingText, readMissing, readMissingFile } from "@/lib/provider-host/providers-missing";

const pkg = (name: string, extra: Partial<MissingPackage> = {}): MissingPackage => ({
  name: `@x/${name}`,
  version: "1.0.0",
  rule: "install-withdrawn",
  sentence: "the catalog withdraws this version",
  about: {},
  engines: [{ id: name, name: name.toUpperCase(), products: [`${name} cloud`] }],
  ...extra,
});
const bytes = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
const file = (...packages: unknown[]) => ({ schema: "libredb.providers-missing/1", packages });

const made: string[] = [];
afterEach(() => {
  for (const directory of made.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
function directory(): string {
  const at = fs.mkdtempSync(path.join(os.tmpdir(), "providers-missing-"));
  made.push(at);
  return at;
}

describe("the file", () => {
  test("is read as it was written, its packages by name and each text one line of a bounded length", () => {
    const about = {
      registry: "registry.npmjs.org",
      date: "2027-01-02T10:00:00.000Z",
      replacement: "1.0.1",
      rowVersion: "0.9.0",
      reason: "it lost writes",
    };
    const read = readMissing(
      bytes(missingText([pkg("b", { sentence: `two\nlines\u0007${"x".repeat(9000)}` }), pkg("a", { about })])),
    );
    if (Array.isArray(read)) throw new Error(JSON.stringify(read));
    const { packages } = read;
    expect(packages[0]).toEqual(pkg("a", { about }));
    expect(packages[1].sentence).toStartWith("two lines x");
    expect(packages[1].sentence).toHaveLength(8192);
    expect(readMissing(bytes(missingText([])))).toEqual({ packages: [] });
  });

  test.each([
    ["no JSON", "{", "", "not-json"],
    ["no object", [], "", "wrong-type"],
    ["another schema", { ...file(), schema: "libredb.providers-missing/2" }, "/schema", "value-not-allowed"],
    ["a member it does not know", { ...file(), more: 1 }, "/more", "unknown-key"],
    ["no list", { schema: "libredb.providers-missing/1", packages: {} }, "/packages", "wrong-type"],
    ["too many", file(...Array.from({ length: 257 }, (_, index) => pkg(`p${index}`))), "/packages", "too-many"],
    ["an entry that is no object", file(1), "/packages/0", "wrong-type"],
    ["an entry without a member", file({ ...pkg("a"), rule: undefined }), "/packages/0/rule", "missing-key"],
    ["a name out of form", file(pkg("a", { name: "../a" })), "/packages/0/name", "pattern-mismatch"],
    ["a range", file(pkg("a", { version: "^1.0.0" })), "/packages/0/version", "pattern-mismatch"],
    ["a rule out of form", file(pkg("a", { rule: "Install It" })), "/packages/0/rule", "pattern-mismatch"],
    ["a sentence of two lines", file(pkg("a", { sentence: "a\nb" })), "/packages/0/sentence", "pattern-mismatch"],
    ["a long sentence", file(pkg("a", { sentence: "x".repeat(8193) })), "/packages/0/sentence", "pattern-mismatch"],
    ["a name twice", file(pkg("a"), pkg("a")), "/packages/1/name", "duplicate"],
    ["names out of order", file(pkg("b"), pkg("a")), "/packages/1/name", "out-of-order"],
    ["facts that are no object", file({ ...pkg("a"), about: 1 }), "/packages/0/about", "wrong-type"],
    ["a fact it does not know", file({ ...pkg("a"), about: { path: "/" } }), "/packages/0/about/path", "unknown-key"],
    [
      "a fact that is no text",
      file({ ...pkg("a"), about: { registry: 1 } }),
      "/packages/0/about/registry",
      "wrong-type",
    ],
    [
      "a day that is none",
      file({ ...pkg("a"), about: { date: "soon" } }),
      "/packages/0/about/date",
      "pattern-mismatch",
    ],
    ["engines that are no list", file({ ...pkg("a"), engines: {} }), "/packages/0/engines", "wrong-type"],
    ["an engine that is no object", file({ ...pkg("a"), engines: ["a"] }), "/packages/0/engines/0", "wrong-type"],
    [
      "an engine id out of form",
      file(pkg("a", { engines: [{ id: "A-1", name: "A", products: [] }] })),
      "/packages/0/engines/0/id",
      "pattern-mismatch",
    ],
    [
      "an engine twice",
      file(pkg("a", { engines: [pkg("a").engines[0], pkg("a").engines[0]] })),
      "/packages/0/engines/1/id",
      "duplicate",
    ],
    [
      "too many engines",
      file(pkg("a", { engines: Array.from({ length: 65 }, (_, n) => ({ id: `e${n}`, name: "E", products: [] })) })),
      "/packages/0/engines",
      "too-many",
    ],
    [
      "products that are no list of texts",
      file(pkg("a", { engines: [{ id: "a", name: "A", products: [""] }] })),
      "/packages/0/engines/0/products",
      "wrong-type",
    ],
  ] as const)("refuses %s", (_what, value, pointer, problem) => {
    expect(readMissing(bytes(value))).toContainEqual({ rule: "missing-shape", pointer, problem });
  });
});

describe("the file of a directory", () => {
  test("is not there, is read, or is refused with what is wrong", () => {
    const at = directory();
    expect(readMissingFile(at)).toEqual({ packages: [], problem: null });
    fs.writeFileSync(path.join(at, MISSING_FILE_NAME), missingText([pkg("a")]));
    expect(readMissingFile(at)).toEqual({ packages: [pkg("a")], problem: null });
    fs.writeFileSync(path.join(at, MISSING_FILE_NAME), JSON.stringify(file(1)));
    expect(readMissingFile(at)).toEqual({ packages: [], problem: "/packages/0 is wrong-type" });
    fs.rmSync(path.join(at, MISSING_FILE_NAME));
    fs.mkdirSync(path.join(at, MISSING_FILE_NAME));
    expect(readMissingFile(at)).toEqual({ packages: [], problem: "it cannot be read (not-a-file)" });
  });
});
