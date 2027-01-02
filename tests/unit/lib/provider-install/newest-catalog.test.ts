/**
 * Which of the provider catalogs a run knows counts (src/lib/provider-install/newest-catalog.ts): the newest, wherever it
 * came from, so that no older answer hides a withdrawal.
 */
import { describe, expect, test } from "bun:test";
import { type CatalogOrigin, type KnownCatalog, newestKnown } from "@/lib/provider-install/newest-catalog";

const known = (origin: CatalogOrigin, sequence: number): KnownCatalog => ({
  origin,
  version: `1.${sequence}.0`,
  catalog: { sequence, packages: {} },
  integrity: `sha512-${"A".repeat(86)}==`,
  needs: null,
  provenAt: null,
});

describe("newestKnown", () => {
  test.each([
    ["registry", 75, 80, 81],
    ["kept", 75, 82, 81],
    ["studio", 83, 82, 81],
  ] as const)("answers the %s catalog when it is the newest", (origin, studio, kept, registry) => {
    const others = [known("kept", kept), known("registry", registry)];
    expect(newestKnown(known("studio", studio), others).origin).toBe(origin);
    expect(newestKnown(known("studio", studio), others.toReversed()).origin).toBe(origin);
  });

  test("of equal ones takes the registry's, then the kept one, then Studio's own, in whatever order they are given", () => {
    const [own, kept, registry] = [known("studio", 75), known("kept", 75), known("registry", 75)];
    expect(newestKnown(own, [kept, registry])).toBe(registry);
    expect(newestKnown(own, [registry, kept])).toBe(registry);
    expect(newestKnown(own, [kept])).toBe(kept);
  });

  test("a catalog that was not proven is null and never counts, so Studio's own stands alone", () => {
    const own = known("studio", 75);
    expect(newestKnown(own, [null, null])).toBe(own);
    expect(newestKnown(own, [])).toBe(own);
  });
});
