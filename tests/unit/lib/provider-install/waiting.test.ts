/**
 * Which engines are told to open at the next start (src/lib/provider-install/waiting.ts): read from the newest version of
 * the set and the kept rows, once for each version, and never where the server installs nothing from its store.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { logger } from "@/lib/logger";
import { forgetNotLoaded, recordNotLoaded } from "@/lib/provider-host/not-loaded";
import { forgetProviderPackageStates, recordProviderPackageStates } from "@/lib/provider-host/package-states";
import { forgetWaitingEngines, waitingEngines } from "@/lib/provider-host/waiting-engines";
import { forgetProviderInstallConfig, recordProviderInstallConfig } from "@/lib/provider-install/install-outcome";
import { readWaitingEngines } from "@/lib/provider-install/waiting";
import { packageOnServer } from "../../../helpers/engines-page";
import {
  ACME,
  choiceVersion,
  FakeProviderSetStore,
  integrity,
  KAFKA,
  REDIS,
  setVersion,
} from "../../../helpers/provider-install-screen";

const REDIS_PIN = { name: REDIS, version: "0.1.4", integrity: integrity("R") };
const ACME_PIN = { name: ACME, version: "2.0.0", integrity: integrity("A") };
const REDIS_ENGINE = { id: "redis", name: "Redis", products: ["Valkey"] };

let store: FakeProviderSetStore;
let warn: ReturnType<typeof spyOn>;

const keep = (pin: { name: string; version: string; integrity: string }, engines: unknown) =>
  store.keepPackages([
    { ...pin, archive: "AA==", proof: null, engines: JSON.stringify(engines), keptAt: "2027-01-02T00:00:00.000Z" },
  ]);
const read = () => readWaitingEngines(async () => store);

beforeEach(() => {
  delete process.env.LIBREDB_ENABLED_PROVIDERS;
  store = new FakeProviderSetStore();
  recordProviderInstallConfig({ directory: "/d", grantsFile: null, installer: "/i.mjs", bundledDirectory: "/b" });
  recordProviderPackageStates([]);
  warn = spyOn(logger, "warn").mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.LIBREDB_ENABLED_PROVIDERS;
  forgetProviderInstallConfig();
  forgetProviderPackageStates();
  forgetNotLoaded();
  forgetWaitingEngines();
  warn.mockRestore();
});

describe("the engines that wait for the restart", () => {
  test("are those of the newest version's packages that are not here, named by their kept rows", async () => {
    expect(waitingEngines()).toEqual([]);
    store.versions.push(setVersion(1, [ACME_PIN, REDIS_PIN]));
    await keep(REDIS_PIN, [REDIS_ENGINE]);
    recordProviderPackageStates([packageOnServer(ACME, ["acme"], { directory: "operator" })]);

    await read();

    expect(waitingEngines()).toEqual([REDIS_ENGINE]);
  });

  test("are named by the ids a package was published with where its row is not kept", async () => {
    store.versions.push(setVersion(1, [REDIS_PIN]));
    await read();
    expect(waitingEngines()).toEqual([{ id: "redis", name: "redis", products: [] }]);
  });

  test("leave out a package this start tried and did not load, until the set pins another version of it", async () => {
    const tried = { kind: "kept-damaged", rule: "install-kept-damaged", sentence: "s", about: {} } as const;
    recordNotLoaded([{ name: REDIS, version: "0.1.4", engines: [REDIS_ENGINE], ...tried }], null);
    store.versions.push(setVersion(1, [REDIS_PIN]));
    await read();
    expect(waitingEngines()).toEqual([]);

    store.versions.push(setVersion(2, [{ ...REDIS_PIN, version: "0.1.5" }]));
    await read();
    expect(waitingEngines().map(({ id }) => id)).toEqual(["redis"]);
  });

  test("leave out a package the choice does not use, and every engine the variable does not list", async () => {
    store.versions.push(
      choiceVersion(
        1,
        [
          { package: KAFKA, inUse: false },
          { package: REDIS, inUse: true },
        ],
        [{ name: KAFKA, version: "1.0.0", integrity: integrity("K") }, REDIS_PIN],
      ),
    );
    await read();
    expect(waitingEngines().map(({ id }) => id)).toEqual(["redis"]);

    forgetWaitingEngines();
    process.env.LIBREDB_ENABLED_PROVIDERS = "kafka";
    await read();
    expect(waitingEngines().map(({ id }) => id)).toEqual(["kafka"]);
  });

  test("are read again only for another version, and the same ones stay the same list", async () => {
    store.versions.push(setVersion(1, [REDIS_PIN]));
    const kept = spyOn(store, "readKeptPackages");
    await read();
    const first = waitingEngines();
    await read();
    expect(kept).toHaveBeenCalledTimes(1);

    store.versions.push(choiceVersion(2, [{ package: REDIS, inUse: true }], [REDIS_PIN]));
    await read();
    expect(kept).toHaveBeenCalledTimes(2);
    expect(waitingEngines()).toBe(first);

    store.versions.push(setVersion(3, [ACME_PIN]));
    recordProviderPackageStates([packageOnServer(ACME, ["acme"], { directory: "operator" })]);
    await read();
    expect(waitingEngines()).toEqual([]);
  });

  test("are none where no version is saved or the newest one cannot be read", async () => {
    await read();
    expect(waitingEngines()).toEqual([]);
    for (const spoil of [
      () => store.versions.push({ ...setVersion(2, [ACME_PIN]), document: "{" }),
      () => {
        store.versions.push(setVersion(3, [REDIS_PIN]));
        store.damaged.add(3);
      },
    ]) {
      store.versions.push(setVersion(1, [REDIS_PIN]));
      await read();
      expect(waitingEngines()).toHaveLength(1);
      spoil();
      await read();
      expect(waitingEngines()).toEqual([]);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  test("stay as they are when the store fails, with one line that says so", async () => {
    store.versions.push(setVersion(1, [REDIS_PIN]));
    await read();
    await readWaitingEngines(async () => {
      throw new Error("store down");
    });
    spyOn(store, "readDesiredProviderSet").mockRejectedValue("gone");
    await read();
    expect(waitingEngines()).toHaveLength(1);
    expect(warn.mock.calls.map((call: unknown[]) => (call[1] as { error: string }).error)).toEqual([
      "store down",
      "gone",
    ]);
  });

  test("are not read where the server installs nothing from its store", async () => {
    forgetProviderInstallConfig();
    let asked = false;
    await readWaitingEngines(async () => {
      asked = true;
      return store;
    });
    expect([asked, waitingEngines()]).toEqual([false, []]);
  });
});
