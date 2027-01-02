/**
 * What the provider catalog says a provider version needs (src/lib/provider-install/needs.ts): `needs.json`, read
 * strictly in the members Studio knows, and the LibreDB Studio a version that needs a newer provider SDK waits for.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  needRefusal,
  neededStudio,
  neededStudioSentence,
  type ProviderNeeds,
  readProviderNeeds,
} from "@/lib/provider-install/needs";
import { UNKNOWN_FORM_SENTENCE } from "@/lib/provider-install/screen-sentences";

const REDIS = "@libredb/provider-redis";

const DOCUMENT = {
  schema: "libredb.provider-needs/1",
  baseline: "0.23.0",
  studio: [
    { version: "2.9.0", sdk: "0.21.0" },
    { version: "2.10.0", sdk: "0.23.0" },
    { version: "2.11.0", sdk: "0.24.0" },
    { version: "2.12.0", sdk: "0.24.0" },
    { version: "2.13.0", sdk: "0.25.0" },
  ],
  packages: {
    [REDIS]: {
      "0.2.9": { sdk: "0.23.0" },
      "0.2.10": { sdk: "0.24.0" },
      "0.3.0": { sdk: "0.25.0" },
      "0.4.0": { sdk: "0.26.0" },
      "0.5.0": { sdk: "0.24.0-beta.1" },
    },
  },
};

const read = (document: unknown) => readProviderNeeds(new TextEncoder().encode(JSON.stringify(document)));
const NEEDS = read(DOCUMENT) as ProviderNeeds;
const OWN = { version: "2.10.0", sdk: "0.23.0" };

describe("readProviderNeeds", () => {
  test("answers the document, and the one the installed catalog holds", () => {
    expect(NEEDS).toEqual({ baseline: "0.23.0", studio: DOCUMENT.studio, packages: DOCUMENT.packages });
    const installed = fileURLToPath(import.meta.resolve("@libredb/provider-catalog/needs.json"));
    expect(readProviderNeeds(readFileSync(installed))).toMatchObject({ baseline: "0.23.0" });
  });

  test("passes over a member it does not know, at every level", () => {
    const needs = read({
      ...DOCUMENT,
      later: 1,
      studio: DOCUMENT.studio.map((release) => ({ ...release, later: 1 })),
      packages: { [REDIS]: { "0.2.10": { sdk: "0.24.0", nativeOptional: true } } },
    });
    expect(needs).toEqual({
      baseline: "0.23.0",
      studio: DOCUMENT.studio,
      packages: { [REDIS]: { "0.2.10": { sdk: "0.24.0" } } },
    });
  });

  test("another schema is a form it does not know, whatever else is in it", () => {
    expect(read({ schema: "libredb.provider-needs/2", studio: 5 })).toBe("unknown-form");
  });

  test("a known member of a wrong form refuses the catalog, each by its place", () => {
    const of = (document: unknown) =>
      (read(document) as { rule: string; pointer: string; problem: string }[]).map(
        ({ rule, pointer, problem }) => `${rule} ${pointer} ${problem}`,
      );
    expect(readProviderNeeds(new TextEncoder().encode("{"))).toEqual([
      { rule: "catalog-shape", pointer: "/needs.json", problem: "not-json" },
    ]);
    expect(of([])).toEqual(["catalog-shape /needs.json wrong-type"]);
    expect(of({ baseline: "0.23.0" })).toEqual(["catalog-shape /needs.json/schema missing-key"]);
    expect(of({ schema: DOCUMENT.schema, baseline: "^0.23.0", studio: {}, packages: [] })).toEqual([
      "catalog-shape /needs.json/baseline pattern-mismatch",
      "catalog-shape /needs.json/studio wrong-type",
      "catalog-shape /needs.json/packages wrong-type",
    ]);
    expect(of({ schema: DOCUMENT.schema })).toEqual([
      "catalog-shape /needs.json/baseline missing-key",
      "catalog-shape /needs.json/studio missing-key",
      "catalog-shape /needs.json/packages missing-key",
    ]);
    expect(
      of({
        ...DOCUMENT,
        studio: [5, { version: "2", sdk: 1 }],
        packages: { left: {}, [REDIS]: { x: { sdk: "0.24.0" }, "0.2.10": {}, "0.2.11": 1 }, "@libredb/provider-a": 1 },
      }),
    ).toEqual([
      "catalog-shape /needs.json/studio/0 wrong-type",
      "catalog-shape /needs.json/studio/1/version pattern-mismatch",
      "catalog-shape /needs.json/studio/1/sdk wrong-type",
      "catalog-shape /needs.json/packages/left outside-scope",
      "catalog-shape /needs.json/packages/@libredb~1provider-redis/x pattern-mismatch",
      "catalog-shape /needs.json/packages/@libredb~1provider-redis/0.2.10/sdk missing-key",
      "catalog-shape /needs.json/packages/@libredb~1provider-redis/0.2.11 wrong-type",
      "catalog-shape /needs.json/packages/@libredb~1provider-a wrong-type",
    ]);
  });
});

describe("neededStudio", () => {
  test("a version without a row, of this or of another package, needs nothing", () => {
    expect(neededStudio(REDIS, "0.1.0", NEEDS, OWN)).toBeNull();
    expect(neededStudio("@libredb/provider-none", "0.1.0", NEEDS, OWN)).toBeNull();
  });

  test("an SDK this Studio has, or an older one, is no need", () => {
    expect(neededStudio(REDIS, "0.2.9", NEEDS, OWN)).toBeNull();
    expect(neededStudio(REDIS, "0.2.9", NEEDS, { version: "2.13.0", sdk: "0.25.0" })).toBeNull();
    expect(neededStudio(REDIS, "0.2.10", NEEDS, { version: "2.13.0", sdk: "0.25.0" })).toBeNull();
  });

  test("a newer SDK names the lowest release above this one that has it, also where several have the same", () => {
    expect(neededStudio(REDIS, "0.2.10", NEEDS, { version: "2.10.0", sdk: "0.23.0" })).toEqual({ studio: "2.11.0" });
    expect(neededStudio(REDIS, "0.3.0", NEEDS, OWN)).toEqual({ studio: "2.13.0" });
  });

  test("a release below this one is not named, though it has the SDK", () => {
    expect(neededStudio(REDIS, "0.2.10", NEEDS, { version: "2.11.1", sdk: "0.23.0" })).toEqual({ studio: "2.12.0" });
  });

  test("a pre-release of Studio is below its release", () => {
    expect(neededStudio(REDIS, "0.2.10", NEEDS, { version: "2.11.0-rc.1", sdk: "0.23.0" })).toEqual({
      studio: "2.11.0",
    });
  });

  test("a pre-release of an SDK is below its release and above the one before", () => {
    expect(neededStudio(REDIS, "0.5.0", NEEDS, OWN)).toEqual({ studio: "2.11.0" });
    expect(neededStudio(REDIS, "0.5.0", NEEDS, { version: "2.10.0", sdk: "0.24.0" })).toBeNull();
  });

  test("an SDK no known release has names none", () => {
    expect(neededStudio(REDIS, "0.4.0", NEEDS, OWN)).toEqual({ studio: null });
  });
});

test("the sentence names the version, the Studio it needs where one is known, and this one", () => {
  expect(neededStudioSentence("0.2.10", { studio: "2.11.0" }, "2.10.0")).toBe(
    "0.2.10 needs LibreDB Studio 2.11.0 or newer. This is 2.10.0.",
  );
  expect(neededStudioSentence("0.4.0", { studio: null }, "2.10.0")).toBe(
    "0.4.0 needs a newer LibreDB Studio than 2.10.0.",
  );
});

describe("needRefusal", () => {
  const pkg = (version: string) => ({ name: REDIS, version });

  test("names the version and the sentence under a rule of its own", () => {
    expect(needRefusal(pkg("0.2.10"), NEEDS, OWN, false)).toEqual({
      rule: "install-needs-newer-studio",
      name: REDIS,
      version: "0.2.10",
      reason: "0.2.10 needs LibreDB Studio 2.11.0 or newer. This is 2.10.0.",
    });
    // A package the store keeps is refused alike: the need is known, and it does not fit.
    expect(needRefusal(pkg("0.2.10"), NEEDS, OWN, true)?.rule).toBe("install-needs-newer-studio");
  });

  test("is none for a version that fits, and for a catalog that states no needs", () => {
    expect(needRefusal(pkg("0.2.9"), NEEDS, OWN, false)).toBeNull();
    expect(needRefusal(pkg("0.2.10"), null, OWN, false)).toBeNull();
  });

  test("of needs in a form this Studio does not know refuses what is new here and lets what is kept go on", () => {
    expect(needRefusal(pkg("0.2.9"), "unknown-form", OWN, false)).toEqual({
      rule: "install-needs-newer-studio",
      name: REDIS,
      version: "0.2.9",
      reason: UNKNOWN_FORM_SENTENCE,
    });
    expect(UNKNOWN_FORM_SENTENCE).toBe(
      "This provider catalog says what a version needs in a form this Studio does not know. Update Studio.",
    );
    expect(needRefusal(pkg("0.2.9"), "unknown-form", OWN, true)).toBeNull();
  });
});
