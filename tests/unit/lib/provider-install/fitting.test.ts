/**
 * The newest version of a package that this Studio can install, and the newer one that only a newer Studio takes
 * (src/lib/provider-install/fitting.ts), over the rows of the installer's catalog report.
 */
import { expect, test } from "bun:test";
import { newestThatFits } from "@/lib/provider-install/fitting";

const NEED = { rule: "install-needs-newer-studio", sentence: "it needs LibreDB Studio 99.0.0 or newer." };
const WITHDRAWN = { rule: "install-withdrawn", sentence: "it was withdrawn" };

const row = (version: string, ...reasons: { rule: string; sentence: string }[]) => ({
  version,
  reasons,
  installable: reasons.length === 0,
});

const versions = (...rows: ReturnType<typeof row>[]) => {
  const { fits, beyond } = newestThatFits(rows);
  return [fits?.version ?? null, beyond?.version ?? null];
};

test("fits is the highest installable version, whatever the order of the rows", () => {
  expect(versions(row("0.1.9"), row("0.1.10"), row("0.1.10-rc.1"))).toEqual(["0.1.10", null]);
  expect(versions(row("0.2.0", WITHDRAWN), row("0.1.9"))).toEqual(["0.1.9", null]);
});

test("beyond is the highest version above it that nothing but its need keeps from here", () => {
  expect(versions(row("0.2.9"), row("0.2.11", NEED), row("0.2.10", NEED), row("0.2.8", NEED))).toEqual([
    "0.2.9",
    "0.2.11",
  ]);
  expect(versions(row("0.2.9"), row("0.2.10", WITHDRAWN, NEED))).toEqual(["0.2.9", null]);
  expect(versions(row("0.2.9"), row("0.2.8", NEED))).toEqual(["0.2.9", null]);
});

test("without a version that fits, beyond is the highest of all that need a newer Studio, and nothing is nothing", () => {
  expect(versions(row("0.2.10", NEED), row("0.2.9", NEED), row("0.2.11", WITHDRAWN))).toEqual([null, "0.2.10"]);
  expect(versions()).toEqual([null, null]);
});
