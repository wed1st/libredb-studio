/** What is said of a provider package that is not loaded (src/lib/provider-host/not-loaded.ts, not-loaded-sentences.ts). */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import path from "node:path";
import {
  forgetNotLoaded,
  kindOf,
  type NotLoaded,
  type NotLoadedKind,
  notLoadedPackages,
  notLoadedProblem,
  recordNotLoaded,
  RULE_KINDS,
} from "@/lib/provider-host/not-loaded";
import { catalogProblemSentence, REFUSED_CLAUSES, whyAndHelp } from "@/lib/provider-host/not-loaded-sentences";
import { UNKNOWN_FORM_SENTENCE } from "@/lib/provider-install/screen-sentences";
import { PROVIDER_REFUSAL_CODES } from "@/lib/provider-host/provider-refusals";
import { notLoadedTypeSentence, waitingTypeSentence } from "@/lib/db/type-id-sentences";

const ROOT = path.resolve(import.meta.dir, "..", "..", "..", "..");
const pkg = (kind: NotLoadedKind, extra: Partial<NotLoaded> = {}): NotLoaded => ({
  name: "@libredb/provider-one",
  version: "1.2.0",
  engines: [{ id: "one", name: "One", products: [] }],
  kind,
  rule: "install-lock",
  sentence: "the long sentence",
  about: {},
  ...extra,
});
const npm = { registry: "registry.npmjs.org" };

afterEach(forgetNotLoaded);

describe("the kind of a rule", () => {
  test("is stated for every rule the installer refuses a package or a run with, and every code of a start", () => {
    const sources = [
      "scripts/providers-install.ts",
      ...["package-rules", "tarball", "verify", "set", "boot-install", "install-outcome", "catalog", "newest-set"].map(
        (name) => `src/lib/provider-install/${name}.ts`,
      ),
    ];
    const text = sources.map((file) => fs.readFileSync(path.join(ROOT, file), "utf8")).join("\n");
    const rules = new Set(
      [...text.matchAll(/"((?:install|set)-[a-z-]+|catalog-shape)"/g)].map(([, rule]) => rule as string),
    );
    rules.delete("install-state-directory-refused");
    expect(rules.size).toBeGreaterThan(25);
    const names = [...rules, ...PROVIDER_REFUSAL_CODES];
    expect(names.filter((rule) => !Object.hasOwn(RULE_KINDS, rule))).toEqual([]);
  });

  test("is refused for a rule nobody knows, and each refused rule has its clause", () => {
    expect(kindOf("install-of-a-later-studio")).toBe("refused");
    const refused = Object.entries(RULE_KINDS).flatMap(([rule, kind]) => (kind === "refused" ? [rule] : []));
    expect(refused.filter((rule) => !Object.hasOwn(REFUSED_CLAUSES, rule))).toEqual([]);
    expect(Object.keys(REFUSED_CLAUSES).filter((rule) => kindOf(rule) !== "refused")).toEqual([]);
  });
});

describe("what an administrator reads", () => {
  test.each([
    [
      pkg("kept-damaged", { about: npm }),
      "The copy this server keeps of it is damaged, and registry.npmjs.org did not answer when Studio started.",
      "Restart Studio when registry.npmjs.org answers again.",
    ],
    [
      pkg("kept-gone", { about: npm }),
      "This server keeps no copy of it, and registry.npmjs.org did not answer when Studio started.",
      "Restart Studio when registry.npmjs.org answers again.",
    ],
    [
      pkg("kept-gone", { about: { ...npm, reason: "HTTP 404" } }),
      "This server keeps no copy of it, and registry.npmjs.org did not give it when Studio started (HTTP 404).",
      "Restart Studio when registry.npmjs.org has it again, or remove it.",
    ],
    [
      pkg("not-fetched", { about: npm }),
      "registry.npmjs.org did not answer when it was to be downloaded.",
      "Restart Studio when registry.npmjs.org answers again.",
    ],
    [
      pkg("not-fetched", { about: { ...npm, reason: "HTTP 403" } }),
      "registry.npmjs.org did not give it when it was to be downloaded (HTTP 403).",
      "Restart Studio when registry.npmjs.org has it again, or remove it.",
    ],
    [
      pkg("withdrawn", { about: { reason: "it lost writes", replacement: "1.2.1" } }),
      "Version 1.2.0 was withdrawn: it lost writes.",
      "Version 1.2.1 can be installed in its place.",
    ],
    [
      pkg("withdrawn", { about: { reason: "It lost writes." } }),
      "Version 1.2.0 was withdrawn: It lost writes.",
      "No newer version is there yet. You can remove it.",
    ],
    [
      pkg("not-in-catalog", { about: { date: "2027-01-02T23:30:00.000Z" } }),
      "The provider catalog this server knows, of 2 January 2027, does not have version 1.2.0.",
      "Look for a newer catalog below, then restart Studio.",
    ],
    [
      pkg("not-in-catalog"),
      "The provider catalog this server knows does not have version 1.2.0.",
      "Look for a newer catalog below, then restart Studio.",
    ],
    [pkg("newer-studio"), "It needs a newer Studio than this one.", "Update Studio, or install an older version."],
    // The installer's sentence names the Studio it needs, where the catalog says which.
    [
      { ...pkg("newer-studio"), rule: "install-needs-newer-studio", sentence: "0.2.10 needs LibreDB Studio 2.11.0." },
      "0.2.10 needs LibreDB Studio 2.11.0.",
      "Update Studio, or install an older version.",
    ],
    // No version fits a catalog whose needs this Studio cannot read, so an older one helps no more than this one.
    [
      { ...pkg("newer-studio"), rule: "install-needs-newer-studio", sentence: UNKNOWN_FORM_SENTENCE },
      "This provider catalog says what a version needs in a form this Studio does not know.",
      "Update Studio.",
    ],
    [
      pkg("permissions-row", { about: { rowVersion: "1.1.0" } }),
      "The permissions file of this server speaks of version 1.1.0, and this is 1.2.0.",
      "Add a row for 1.2.0 to the file. Then restart Studio.",
    ],
    [
      pkg("permissions-row"),
      "The row of this server's permissions file for it is not one for this package: the long sentence.",
      "Correct its rows in the file. Then restart Studio.",
    ],
    [
      pkg("permissions-file"),
      "The permissions file of this server cannot be read, so no installed provider package is loaded.",
      "Correct the file, and restart Studio.",
    ],
    [
      pkg("refused", { rule: "install-native" }),
      "This Studio does not accept it: it holds a native file, which only provider packages that come with Studio may have.",
      "Install another version, or remove it.",
    ],
    [
      pkg("refused", { rule: "install-of-a-later-studio" }),
      "This Studio does not accept it: it did not pass one of its checks.",
      "Install another version, or remove it.",
    ],
    [
      pkg("start"),
      "It ended or did not answer when Studio tried it at the start.",
      "Studio tries it again at each start. You can install another version, or remove it.",
    ],
    [pkg("whole"), "the long sentence", "Correct the cause and restart Studio, or go back to an earlier version."],
  ])("%#", (found, why, helps) => {
    expect(whyAndHelp(found)).toEqual({ why, helps });
  });
});

test("what a registry did in place of giving its catalog is said as it happened", () => {
  const registry = "npm.example.com:8443";
  expect([
    catalogProblemSentence({ registry, kind: "no-answer", answer: null }),
    catalogProblemSentence({ registry, kind: "answered", answer: "HTTP 500" }),
    catalogProblemSentence({ registry, kind: "refused", answer: null }),
  ]).toEqual([
    "npm.example.com:8443 did not answer.",
    "npm.example.com:8443 did not give its catalog (HTTP 500).",
    "This Studio does not accept the provider catalog of npm.example.com:8443.",
  ]);
});

test("what everybody reads names the engine alone", () => {
  expect(notLoadedTypeSentence("ClickHouse")).toBe(
    "The provider package for ClickHouse was not loaded when Studio started. An administrator finds the reason under Admin, Engines.",
  );
  expect(waitingTypeSentence("ClickHouse")).toBe("ClickHouse is installed. It opens when Studio restarts.");
});

test("a process records what it did not load, and why the file of it could not be read", () => {
  expect([notLoadedPackages(), notLoadedProblem()]).toEqual([[], null]);
  recordNotLoaded([pkg("start")], "it cannot be read (EACCES)");
  expect([notLoadedPackages(), notLoadedProblem()]).toEqual([[pkg("start")], "it cannot be read (EACCES)"]);
});
