/**
 * What the server stores keep of installed provider packages (src/lib/storage/kept-packages.ts): which packages a
 * deletion leaves, over hand-written histories and over generated ones against a model that follows them forward, and
 * which catalog takes the place of which.
 */
import { describe, expect, test } from "bun:test";
import { choiceDocument, installDocument } from "@/lib/provider-install/set";
import { packagesNeeded, replacesCatalog } from "@/lib/storage/kept-packages";
import type { PackageKey } from "@/lib/storage/types";

const INTEGRITY = `sha512-${"A".repeat(86)}==`;
const CATALOG = { version: "1.3.0", integrity: INTEGRITY };

/** Short package names and their versions: `{ redis: "0.1.3" }`. */
type Held = Readonly<Record<string, string>>;

const keysOf = (held: Held): PackageKey[] =>
  Object.entries(held).map(([name, version]) => ({ name: `@libredb/provider-${name}`, version }));

function pinned(held: Held) {
  return keysOf(held)
    .map((key) => ({ ...key, integrity: INTEGRITY, downgrade: false }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** The document of a version that holds `held`, of the second form when it also holds a choice. */
function documentOf(held: Held, inUse?: boolean): string {
  const packages = pinned(held);
  if (inUse === undefined) return installDocument({ catalog: CATALOG, packages, choice: null }).document;
  const choice = [
    { package: "@libredb/provider-postgres", inUse: true },
    ...packages.map((pkg) => ({ package: pkg.name, inUse })),
  ];
  return choiceDocument({ catalog: packages.length === 0 ? null : CATALOG, packages, choice }).document;
}

/** `keys` as sorted text, so that two lists compare whatever their order; a key stated twice shows. */
const ids = (keys: readonly PackageKey[]): string[] => keys.map(({ name, version }) => `${name}@${version}`).sort();

/** What is needed over `newestFirst`, as ids. */
function needed(newestFirst: readonly string[], plans: readonly string[] = []): string[] | null {
  const found = packagesNeeded(newestFirst, plans);
  return found === null ? null : ids(found.packages);
}

describe("the packages a deletion leaves", () => {
  test("those of the newest set and of the one before it", () => {
    const history = [documentOf({ redis: "0.1.4" }), documentOf({ redis: "0.1.3" }), documentOf({ redis: "0.1.2" })];
    expect(needed(history)).toEqual(ids(keysOf({ redis: "0.1.4" }).concat(keysOf({ redis: "0.1.3" }))));
  });

  test("versions that changed the engines in use alone are no step back", () => {
    const history = [
      documentOf({ redis: "0.1.4" }, false),
      documentOf({ redis: "0.1.4" }, true),
      documentOf({ redis: "0.1.4" }),
      documentOf({ acme: "1.0.0" }, true),
      documentOf({ kafka: "1.0.0" }),
    ];
    expect(needed(history)).toEqual(ids([...keysOf({ acme: "1.0.0" }), ...keysOf({ redis: "0.1.4" })]));
  });

  test("after a revert the set that was left is the step back", () => {
    const first = documentOf({ redis: "0.1.3" });
    const history = [first, documentOf({ acme: "1.0.0", redis: "0.1.4" }), first];
    expect(needed(history)).toEqual(ids(keysOf({ acme: "1.0.0", redis: "0.1.4" }).concat(keysOf({ redis: "0.1.3" }))));
  });

  test("a set of no package leaves those of the step back, and goes back to none at the next change", () => {
    const empty = documentOf({}, true);
    const redis = documentOf({ redis: "0.1.3" });
    expect(needed([empty, redis])).toEqual(ids(keysOf({ redis: "0.1.3" })));
    expect(needed([documentOf({ acme: "1.0.0" }), empty, redis])).toEqual(ids(keysOf({ acme: "1.0.0" })));
  });

  test("those of every plan, each stated once", () => {
    const plans = [documentOf({ redis: "0.1.5" }), documentOf({ acme: "1.0.0", redis: "0.1.4" })];
    expect(needed([documentOf({ redis: "0.1.4" })], plans)).toEqual(
      ids([...keysOf({ redis: "0.1.5" }), ...keysOf({ acme: "1.0.0", redis: "0.1.4" })]),
    );
  });

  test("no version and no plan need nothing", () => {
    expect(packagesNeeded([], [])).toEqual({ packages: [], hasStepBack: false });
  });

  test("the answer says whether the step back was met, so a store need not read its whole history", () => {
    const redis = documentOf({ redis: "0.1.4" });
    expect(packagesNeeded([redis, redis], [])?.hasStepBack).toBe(false);
    expect(packagesNeeded([redis, redis, documentOf({})], [])?.hasStepBack).toBe(true);
    // What lies behind the step back is not read.
    function* history() {
      yield redis;
      yield documentOf({ acme: "1.0.0" });
      throw new Error("read past the step back");
    }
    expect(packagesNeeded(history(), [])?.hasStepBack).toBe(true);
  });

  test("a document that cannot be read answers null, so nothing is deleted: the newest, one before it and a plan", () => {
    const redis = documentOf({ redis: "0.1.4" });
    const later = JSON.stringify({ ...JSON.parse(redis), schema: "libredb.provider-set/3" });
    for (const unreadable of [later, "{", "", '{"schema":"libredb.provider-set/1"}', `${redis}\ud800`]) {
      expect(needed([unreadable, redis])).toBeNull();
      expect(needed([redis, unreadable])).toBeNull();
      expect(needed([redis], [unreadable])).toBeNull();
    }
  });
});

/** A generator of numbers below `bound` from a seed (mulberry32), so a failing history can be run again. */
function random(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % bound;
  };
}

describe("generated histories", () => {
  const NAMES = ["acme", "kafka", "redis", "valkey"];
  const VERSIONS = ["0.1.1", "0.1.2", "0.2.0"];

  /** One change of `held`, or `held` itself for a version that changes the engines in use alone. */
  function step(held: Held, past: readonly Held[], next: (bound: number) => number): Held {
    const name = NAMES[next(NAMES.length)] as string;
    const kind = next(4);
    if (kind === 0) return held;
    if (kind === 1) return Object.fromEntries(Object.entries(held).filter(([each]) => each !== name));
    if (kind === 2 && past.length > 0) return past[next(past.length)] as Held;
    return { ...held, [name]: VERSIONS[next(VERSIONS.length)] as string };
  }

  const isSame = (a: Held, b: Held) => ids(keysOf(a)).join() === ids(keysOf(b)).join();

  for (const seed of [1, 7, 99, 12_345]) {
    test(`seed ${seed}: after each of 400 versions, what the newest, the step back and the plans hold, and nothing else`, () => {
      const next = random(seed);
      const past: Held[] = [];
      const documents: string[] = [];
      let held: Held = {};
      // The model follows the history forward: the step back is what was held when the packages last changed.
      let stepBack: Held | null = null;
      for (let version = 1; version <= 400; version += 1) {
        const changed = step(held, past, next);
        if (version > 1 && !isSame(changed, held)) stepBack = held;
        held = changed;
        past.push(held);
        documents.unshift(next(2) === 0 ? documentOf(held) : documentOf(held, next(2) === 0));
        const plans = Array.from({ length: next(3) }, () => step(held, past, next));
        const expected = new Set(ids([held, stepBack ?? {}, ...plans].flatMap(keysOf)));
        const found = packagesNeeded(
          documents,
          plans.map((plan) => documentOf(plan)),
        );
        expect(ids(found?.packages ?? [])).toEqual([...expected].sort());
        expect(found?.hasStepBack).toBe(stepBack !== null);
      }
    });
  }
});

describe("the one catalog a store keeps", () => {
  test("only a newer one takes its place", () => {
    expect(replacesCatalog(undefined, "1.3.0")).toBe(true);
    expect(replacesCatalog("1.3.0", "1.4.0")).toBe(true);
    expect(replacesCatalog("1.9.0", "1.10.0")).toBe(true);
    expect(replacesCatalog("1.4.0", "1.3.0")).toBe(false);
    expect(replacesCatalog("1.3.0", "1.3.0")).toBe(false);
  });

  test("one that was handed out and did not prove gives way to any, whatever version its row states", () => {
    expect(replacesCatalog("9.3.0", "1.3.0")).toBe(false);
    expect(replacesCatalog("9.3.0", "1.3.0", "9.3.0")).toBe(true);
    expect(replacesCatalog("1.4.0", "1.3.0", "9.3.0")).toBe(false);
    // A version that is none is no newer one.
    expect(replacesCatalog("newest", "1.3.0")).toBe(true);
  });
});
