/**
 * What a build of Studio knows of itself (scripts/own-studio.mjs): its version, its provider SDK and the provider catalog
 * it comes with. The first part holds the repository's own pins to each other, so that raising a bundled package without
 * the catalog that lists it fails here; that the catalog is the signed one is held by
 * tests/unit/lib/provider-install/catalog-signature.test.ts. The second part runs the reader over planted roots.
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import path from "node:path";
import { type ProviderCatalog, readProviderCatalog } from "@/lib/provider-install/catalog";
import { neededStudio, type ProviderNeeds, readProviderNeeds } from "@/lib/provider-install/needs";
import { compareVersions } from "@/lib/provider-install/package-rules";
import { bundledPackages } from "../../scripts/bundled-set.mjs";
import { ownStudio } from "../../scripts/own-studio.mjs";
import { removeScratch, scratchDirectory } from "../helpers/provider-artifacts";

const ROOT = path.resolve(import.meta.dir, "../..");
const CATALOG = path.join("node_modules", "@libredb", "provider-catalog");
const scratch = scratchDirectory("libredb-own-studio-");
afterAll(() => removeScratch(scratch));

const json = (file: string) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
const bytes = (text: string) => new TextEncoder().encode(text);

describe("the repository's own", () => {
  const own = ownStudio(ROOT);
  const catalog = readProviderCatalog(bytes(own.catalog.files["catalog.json"])) as ProviderCatalog;
  const needs = readProviderNeeds(bytes(own.catalog.files["needs.json"])) as ProviderNeeds;

  test("is the version and the exact pins of the root package.json, and the catalog npm installed", () => {
    const { version, dependencies, devDependencies } = json("package.json");
    expect([own.version, own.sdk, own.catalog.version]).toEqual([
      version,
      dependencies["@libredb/provider-sdk"],
      devDependencies["@libredb/provider-catalog"],
    ]);
    expect(own.sdk).toBe(json("node_modules/@libredb/provider-sdk/package.json").version);
    expect(own.catalog.integrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
    expect(fs.readFileSync(path.join(ROOT, "bun.lock"), "utf8")).toContain(own.catalog.integrity);
    for (const [name, text] of Object.entries(own.catalog.files)) {
      expect([name, JSON.parse(text)]).toEqual([name, json(path.join(CATALOG, name))]);
    }
    expect(catalog.sequence).toBeGreaterThan(0);
  });

  test("provider SDK is not below what a version without a stated need may need", () => {
    expect(compareVersions(own.sdk, needs.baseline)).toBeGreaterThanOrEqual(0);
  });

  test("catalog lists every bundled package, not withdrawn and with a need this Studio meets", () => {
    const unfit = bundledPackages(ROOT).flatMap(({ name, version }) => {
      const row = catalog.packages[name]?.[version];
      if (row === undefined) return [`${name} ${version} is not in the catalog`];
      if (row.withdrawn !== null) return [`${name} ${version} is withdrawn`];
      return neededStudio(name, version, needs, own) === null ? [] : [`${name} ${version} needs a newer provider SDK`];
    });
    expect(unfit).toEqual([]);
  });
});

describe("ownStudio refuses", () => {
  const INTEGRITY = `sha512-${"A".repeat(86)}==`;

  /** A root whose package.json, lockfile and installed catalog are the given ones. */
  function root(
    label: string,
    {
      sdk = "0.23.0",
      pinned = "1.80.0",
      installed = "1.80.0",
      lock = `    "@libredb/provider-catalog": ["@libredb/provider-catalog@1.80.0", "", {}, "${INTEGRITY}"],\n`,
      without = "",
    },
  ): string {
    const at = path.join(scratch, label);
    fs.mkdirSync(path.join(at, CATALOG), { recursive: true });
    fs.writeFileSync(
      path.join(at, "package.json"),
      JSON.stringify({
        version: "9.0.0",
        dependencies: { "@libredb/provider-sdk": sdk },
        devDependencies: { "@libredb/provider-catalog": pinned },
      }),
    );
    fs.writeFileSync(path.join(at, "bun.lock"), lock);
    const files = {
      "package.json": { version: installed },
      "catalog.json": { sequence: 80 },
      "needs.json": {},
      "catalog.sigstore.json": {},
    };
    for (const [name, value] of Object.entries(files)) {
      if (name !== without) fs.writeFileSync(path.join(at, CATALOG, name), JSON.stringify(value, null, 2));
    }
    return at;
  }

  test("nothing of a root whose parts agree, and carries each file as compact JSON", () => {
    expect(ownStudio(root("whole", {}))).toEqual({
      version: "9.0.0",
      sdk: "0.23.0",
      catalog: {
        version: "1.80.0",
        integrity: INTEGRITY,
        files: {
          "package.json": '{"version":"1.80.0"}',
          "catalog.json": '{"sequence":80}',
          "needs.json": "{}",
          "catalog.sigstore.json": "{}",
        },
      },
    });
  });

  test("a pin that is a range, by the package's name", () => {
    expect(() => ownStudio(root("sdk-range", { sdk: "^0.23.0" }))).toThrow(
      'package.json pins @libredb/provider-sdk as "^0.23.0", which is no exact version',
    );
    expect(() => ownStudio(root("catalog-range", { pinned: "latest" }))).toThrow(
      'package.json pins @libredb/provider-catalog as "latest", which is no exact version',
    );
  });

  test("an installed catalog of another version than the pin", () => {
    expect(() => ownStudio(root("installed", { installed: "1.79.0" }))).toThrow(
      "@libredb/provider-catalog 1.79.0 is installed and package.json pins 1.80.0: run bun install",
    );
  });

  test("a lockfile that does not resolve the pinned version", () => {
    expect(() => ownStudio(root("lock", { lock: "" }))).toThrow(
      "bun.lock holds no integrity of @libredb/provider-catalog 1.80.0: run bun install",
    );
  });

  test.each(["catalog.json", "needs.json", "catalog.sigstore.json"])("a catalog without its %s", (without) => {
    expect(() => ownStudio(root(`without-${without}`, { without }))).toThrow(without);
  });
});
