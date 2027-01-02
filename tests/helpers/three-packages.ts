/**
 * Three provider packages a test builds, and a catalog with a row of each, for the boot install over the real installer:
 * tests/integration/provider-install-boot.test.ts pins them, and its offline registry
 * (tests/fixtures/provider-install-boot/registry-installer.ts) serves them from another process. Both build the same
 * bytes, so the digests agree.
 */
import * as fs from "node:fs";
import path from "node:path";
import { sessionPackageFiles } from "./package-session-fixture";
import { type CatalogVersion, catalogVersion, FIXTURES, packageVersion, serve } from "./provider-install-registry";

const VERSION = "1.0.0";

/** The engines of the three, by the last part of a package's name. */
export const THREE_ENGINES = ["boota", "bootb", "bootc"] as const;

export const threeNameOf = (engine: string): string => `@libredb/provider-${engine}`;

/** The three packages by engine. */
export const THREE: ReadonlyMap<string, CatalogVersion> = new Map(
  THREE_ENGINES.map((engine) => [
    engine,
    packageVersion(VERSION, {
      "package.json": `${JSON.stringify({ name: threeNameOf(engine), version: VERSION, type: "module" })}\n`,
      ...sessionPackageFiles({ name: threeNameOf(engine), engine }),
    }),
  ]),
);

/** The published catalog 1.3.0 with a row of each of the three. */
export const THREE_CATALOG: CatalogVersion = (() => {
  const document = JSON.parse(fs.readFileSync(path.join(FIXTURES, "catalog-1.3.0.json"), "utf8"));
  for (const [engine, { integrity }] of THREE) {
    const row = { integrity, contract: "0.1", engines: [engine], native: false, stateDirectory: false };
    document.packages[threeNameOf(engine)] = {
      [VERSION]: { ...row, unpackedSize: 1, withdrawn: null, review: null },
    };
  }
  return catalogVersion("1.3.0", JSON.stringify(document));
})();

/** Serves the three packages in `responses`. */
export function serveThree(responses: Map<string, Uint8Array>): void {
  for (const [engine, version] of THREE) serve(responses, threeNameOf(engine), [version], VERSION);
}
