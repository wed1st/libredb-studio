/**
 * The boot install's outcome (src/lib/provider-install/install-outcome.ts): recorded once per process on globalThis, its
 * failure logged once at error with the digest and each rule and sentence, the bundled packages served alone, and an
 * installed set whose lock admission refuses as a whole turned into an explicit `install-directory-refused` failure.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { logger } from "@/lib/logger";
import {
  forgetProviderInstallConfig,
  forgetProviderInstallOutcome,
  providerInstallConfig,
  recordProviderInstallConfig,
  logInstallFailure,
  missingOfFailure,
  providerInstallOutcome,
  recordProviderInstallOutcome,
  refuseInstalledSet,
} from "@/lib/provider-install/install-outcome";

const DIGEST = "a".repeat(64);
let error: ReturnType<typeof spyOn>;

beforeEach(() => {
  forgetProviderInstallOutcome();
  error = spyOn(logger, "error").mockImplementation(() => {});
});

afterEach(() => {
  error.mockRestore();
  forgetProviderInstallOutcome();
});

describe("the store-mode config", () => {
  test("is null in off mode, kept on globalThis once the boot install records what the preflight checked, and forgotten", () => {
    forgetProviderInstallConfig();
    expect(providerInstallConfig()).toBeNull();
    const config = { directory: "/srv/i", grantsFile: null, installer: "/opt/i.mjs", bundledDirectory: "/app/p" };
    recordProviderInstallConfig(config);
    expect(providerInstallConfig()).toEqual(config);
    expect(Object.isFrozen(providerInstallConfig())).toBe(true);
    expect((globalThis as Record<symbol, unknown>)[Symbol.for("libredb-studio.provider-install-config")]).toEqual(
      config,
    );
    forgetProviderInstallConfig();
    expect(providerInstallConfig()).toBeNull();
  });
});

describe("the outcome", () => {
  test("is null before a boot install, kept on globalThis under a registered symbol once recorded, and forgotten", () => {
    expect(providerInstallOutcome()).toBeNull();
    const outcome = { bootedAt: "2026-12-15T00:00:00.000Z", served: null, applied: null, failure: null };
    recordProviderInstallOutcome(outcome);
    expect(providerInstallOutcome()).toEqual(outcome);
    expect(Object.isFrozen(providerInstallOutcome())).toBe(true);
    expect((globalThis as Record<symbol, unknown>)[Symbol.for("libredb-studio.provider-install-outcome")]).toEqual(
      outcome,
    );
    forgetProviderInstallOutcome();
    expect(providerInstallOutcome()).toBeNull();
  });

  test("a failure is logged once at error with the failed digest, each rule and sentence, the bundled packages served alone", () => {
    logInstallFailure({
      failedDigest: DIGEST,
      refusals: [{ rule: "install-registry", sentence: "the registry did not answer" }],
    });
    expect(error.mock.calls).toEqual([
      [
        "The desired provider set could not be installed, so this replica serves the bundled provider packages alone",
        undefined,
        {
          route: "provider-install",
          failedDigest: DIGEST,
          refusals: ["install-registry: the registry did not answer"],
        },
      ],
    ]);
  });
});

const WANTED = [
  { name: "@libredb/provider-one", version: "1.0.0", engines: [{ id: "one", name: "One", products: [] }] },
  { name: "@libredb/provider-two", version: "2.0.0", engines: [] },
];

describe("what a failed install leaves without", () => {
  test("is each package by its own refusal, and the others by the refusal of no package, with its subject", () => {
    const own = { rule: "install-withdrawn", subject: "@libredb/provider-two@2.0.0", sentence: "it is withdrawn" };
    const whole = { rule: "install-output", subject: "/out", sentence: "it exists" };
    const [one, two] = WANTED;
    const ofOne = { ...one, rule: "install-output", sentence: "/out: it exists", about: {}, kind: "whole" };
    const ofTwo = { ...two, rule: "install-withdrawn", sentence: "it is withdrawn", about: {} };
    expect(missingOfFailure(WANTED, [own, whole])).toEqual([ofOne, ofTwo]);
    expect(missingOfFailure(WANTED, [own])).toEqual([ofTwo]);
    expect(missingOfFailure(WANTED, [{ ...whole, subject: null, sentence: "late" }])[0]?.sentence).toBe("late");
  });

  test("blames no package for what is wrong with the catalog, and names the permissions file where that is the cause", () => {
    const kinds = (rule: string, subject: string) =>
      missingOfFailure(WANTED, [{ rule, subject, sentence: "no" }]).map(({ kind }) => kind);
    expect(kinds("install-registry-signature", "@libredb/provider-catalog@1.3.1")).toEqual(["whole", "whole"]);
    expect(kinds("install-grants", "/etc/grants.json")).toEqual(["permissions-file", "permissions-file"]);
    expect(kinds("install-registry-signature", "@libredb/provider-one@1.0.0")).toEqual([undefined]);
  });
});

describe("an installed set whose lock admission refuses as a whole", () => {
  test("is recorded and logged as install-directory-refused, the bundled packages served alone", () => {
    recordProviderInstallOutcome({
      bootedAt: "2026-12-15T00:00:00.000Z",
      served: {
        version: 4,
        digest: DIGEST,
        directory: "/install/set-a",
        packages: WANTED,
        missing: { packages: [], problem: null },
      },
      applied: { version: 4, digest: DIGEST },
      failure: null,
    });
    expect(refuseInstalledSet("/install/set-a", "the lock is not JSON")).toBe(true);
    const failure = {
      failedDigest: DIGEST,
      refusals: [{ rule: "install-directory-refused", sentence: "/install/set-a: the lock is not JSON" }],
      missing: WANTED.map((pkg) => ({
        ...pkg,
        rule: "install-directory-refused",
        sentence: "/install/set-a: the lock is not JSON",
        about: {},
        kind: "whole" as const,
      })),
    };
    expect(providerInstallOutcome()).toEqual({
      bootedAt: "2026-12-15T00:00:00.000Z",
      served: null,
      applied: null,
      failure,
    });
    expect(error.mock.calls).toEqual([
      [
        "The desired provider set could not be installed, so this replica serves the bundled provider packages alone",
        undefined,
        {
          route: "provider-install",
          failedDigest: DIGEST,
          refusals: ["install-directory-refused: /install/set-a: the lock is not JSON"],
        },
      ],
    ]);
  });

  test("an operator directory that is no adopted set is not the install's: nothing changes", () => {
    expect(refuseInstalledSet("/operator", "bad")).toBe(false);
    recordProviderInstallOutcome({ bootedAt: "2026-12-15T00:00:00.000Z", served: null, applied: null, failure: null });
    expect(refuseInstalledSet("/operator", "bad")).toBe(false);
    recordProviderInstallOutcome({
      bootedAt: "2026-12-15T00:00:00.000Z",
      served: {
        version: 1,
        digest: DIGEST,
        directory: "/install/set-a",
        packages: WANTED,
        missing: { packages: [], problem: null },
      },
      applied: { version: 1, digest: DIGEST },
      failure: null,
    });
    expect(refuseInstalledSet("/operator", "bad")).toBe(false);
    expect(providerInstallOutcome()?.failure).toBeNull();
    expect(error).not.toHaveBeenCalled();
  });
});
