/**
 * Which packages of a set the server store does not keep whole (`notKept`, src/lib/provider-install/kept-set.ts), which
 * lets a plan of the same packages be made, and what a run has of a store that never answers. What the runs are handed
 * and what is kept of them is held where the runs are: ./boot-install.test.ts and ./screen-runs.test.ts.
 */
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { logger } from "@/lib/logger";
import {
  handKept,
  type HandedPack,
  KEPT_STORE_MS,
  type KeptPackageStore,
  keepUsed,
  notKept,
} from "@/lib/provider-install/kept-set";
import { packText } from "@/lib/provider-install/pack";
import { keptCatalogRow, keptRow, packed, packOf, pinOf } from "../../../helpers/kept-packages";

const ACME = "@libredb/provider-acme";
const REDIS = "@libredb/provider-redis";
const PINS = [pinOf(ACME, "1.0.0"), pinOf(REDIS, "0.1.3")];

test("a package without a row, with other bytes, another integrity or engines nobody can read is not kept", () => {
  const redis = keptRow(REDIS, "0.1.3");
  const [acmePin] = PINS;
  expect(notKept([keptCatalogRow("1.0.0"), keptRow(ACME, "1.0.0"), redis], PINS)).toEqual([]);
  const cases = [
    [],
    [keptRow(ACME, "1.0.1")],
    [keptRow(ACME, "1.0.0", { archive: Buffer.from("other").toString("base64") })],
    [keptRow(ACME, "1.0.0", { archive: packed(ACME, "1.0.0").archive.replace(/=*$/, "") + "\n" })],
    [keptRow(ACME, "1.0.0", { integrity: "sha512-x" })],
    [keptRow(ACME, "1.0.0", { engines: "[]" })],
  ];
  for (const rows of cases) expect(notKept([redis, ...rows], PINS)).toEqual([acmePin]);
  expect(notKept([], [])).toEqual([]);
});

test("packages that are kept without a catalog are named at a start, and by no plan after it", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "kept-set-"));
  const warn = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    const rows = [keptRow(ACME, "1.0.0"), keptRow(REDIS, "0.1.3")];
    const store = async () => ({ readKeptPackages: async () => rows, keepPackages: async () => {} });
    await handKept(store, PINS, scratch, false);
    expect(warn.mock.calls).toEqual([]);
    await handKept(store, PINS, path.join(scratch), true);
    expect(warn.mock.calls.map(([line]) => line)).toEqual([
      "No provider catalog is kept with the provider packages, so a withdrawal since this Studio was built may not be known",
    ]);
  } finally {
    warn.mockRestore();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

describe("a run over a store that stops answering", () => {
  // docs/HELM_CHART.md and docs/PROVIDER_HOST.md add it up twice beside the other waits of a start.
  test("waits for ten seconds", () => {
    expect(KEPT_STORE_MS).toBe(10_000);
  });

  const UNREAD = "The kept provider packages could not be read, so they are downloaded";
  const NOT_KEPT = "The downloaded provider packages may not have been kept, so the next start may download them again";
  const LATE = { route: "provider-install", error: `No answer within ${KEPT_STORE_MS} ms` };
  const NOTHING: HandedPack = { pack: null, heldCatalog: undefined, rows: new Map() };
  let scratch: string;
  let warn: ReturnType<typeof spyOn<typeof logger, "warn">>;

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "kept-set-"));
    warn = spyOn(logger, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    warn.mockRestore();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  /** A store whose calls of `part` stay open until the test ends one, and whose other calls answer. */
  function silentStore(part: keyof KeptPackageStore) {
    const open = Promise.withResolvers<never>();
    const rows = [keptCatalogRow("1.3.0"), keptRow(ACME, "1.0.0")];
    const store: KeptPackageStore = {
      readKeptPackages: async () => rows,
      keepPackages: async () => {},
      [part]: () => open.promise,
    };
    return { store: async () => store, end: open.reject };
  }

  /** Runs `start` up to one millisecond before the bound and on to it, and answers what it gave. */
  async function throughTheBound<T>(start: () => Promise<T>): Promise<T> {
    jest.useFakeTimers();
    const ended = jest.fn();
    const run = start();
    void run.then(ended);
    const settle = async () => {
      // oxlint-disable-next-line no-await-in-loop -- each turn lets one link of the run's chain settle.
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    };
    await settle();
    jest.advanceTimersByTime(KEPT_STORE_MS - 1);
    await settle();
    expect(ended).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    return run;
  }

  test("at the read: after the bound the run is handed nothing and one line says so, and a later failure is nobody's", async () => {
    const { store, end } = silentStore("readKeptPackages");
    expect(await throughTheBound(() => handKept(store, PINS, scratch, true))).toEqual(NOTHING);
    expect(warn.mock.calls).toEqual([[UNREAD, LATE]]);
    jest.useRealTimers();
    end(new Error("the connection ended"));
    await Bun.sleep(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("at the write: after the bound the run goes on and one line says that it may not be kept, and a later failure is nobody's", async () => {
    const file = path.join(scratch, "keep.json");
    fs.writeFileSync(file, packText(packOf("1.4.0", [packed(ACME, "1.0.0")])));
    const { store, end } = silentStore("keepPackages");
    expect(await throughTheBound(() => keepUsed(store, file, NOTHING, () => []))).toBe("not-kept");
    expect(warn.mock.calls).toEqual([[NOT_KEPT, LATE]]);
    jest.useRealTimers();
    end(new Error("the connection ended"));
    await Bun.sleep(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("a pack that cannot be written leaves the run without one, and the catalog the store holds stays known", async () => {
    const { store } = silentStore("keepPackages");
    const given = await handKept(store, PINS, path.join(scratch, "gone"), true);
    expect([given.pack, given.heldCatalog, [...given.rows.keys()]]).toEqual([null, "1.3.0", [ACME]]);
  });
});
