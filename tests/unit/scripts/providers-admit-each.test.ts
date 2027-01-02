/**
 * The child admission of a start, which leaves out each package that breaks it (scripts/providers-admit-each.ts), over
 * the real child admission. Every package that loops or never settles does so in that child, which is killed for it, and
 * ends on its own well before this file's own bound, so a run without the kill fails on its result and leaves nothing.
 */
import { afterAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import path from "node:path";
import { LOCK_FILE_NAME } from "@/lib/provider-host/providers-lock-format";
import { type AdmissionLimits, admitEach, START_LIMITS } from "../../../scripts/providers-admit-each";
import { main as lockMain } from "../../../scripts/providers-lock";
import { type SessionPackage, sessionPackageFiles } from "../../helpers/package-session-fixture";
import { platformTimeoutMs } from "../../helpers/platform-timeout";
import { FIXTURE_ENTRY, removeScratch, scratchDirectory } from "../../helpers/provider-artifacts";

const PROGRAM = path.resolve(import.meta.dir, "..", "..", "..", "scripts", "providers-admit.ts");
const scratch = fs.realpathSync.native(scratchDirectory("libredb-providers-admit-each-test-"));
let counter = 0;

setDefaultTimeout(platformTimeoutMs(60_000));

afterAll(() => {
  removeScratch(scratch);
});

const LIMITS: AdmissionLimits = { endMs: 30_000, silenceMs: 1_500, laterRunsMs: 20_000 };

const SPINS = "for (const end = Date.now() + 20_000; Date.now() < end; ) {}";
const NEVER_SETTLES = "await new Promise((resolve) => setTimeout(resolve, 20_000));";
const ENDS = "process.exit(0);";

/** A package named `name` whose entry runs `top` before anything of its own. */
type Planted = { readonly name: string; readonly top?: string; readonly edit?: SessionPackage["edit"] };

const nameOf = (name: string) => `@libredb/provider-${name}`;

/** A providers directory holding `packages` at 1.0.0, locked by the lock command. */
function directory(packages: readonly Planted[]): string {
  counter += 1;
  const providers = path.join(scratch, `providers-${counter}`);
  fs.mkdirSync(providers);
  for (const { name, top = "", edit } of packages) {
    const pkg = { name: nameOf(name), engine: `acme${name}`, ...(edit === undefined ? {} : { edit }) };
    const files = sessionPackageFiles(pkg);
    for (const [file, text] of Object.entries({
      "package.json": `${JSON.stringify({ name: pkg.name, version: "1.0.0", type: "module" })}\n`,
      ...files,
      [FIXTURE_ENTRY]: `${top}\n${files[FIXTURE_ENTRY]}`,
    })) {
      const into = path.join(providers, ...pkg.name.split("/"), "1.0.0", ...file.split("/"));
      fs.mkdirSync(path.dirname(into), { recursive: true });
      fs.writeFileSync(into, text);
    }
  }
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(lockMain(["--dir", providers])).toBe(0);
  } finally {
    log.mockRestore();
  }
  return providers;
}

const BUNDLED = directory([]);

/** The names in the lock of `providers` and the package directories it holds, which agree. */
function held(providers: string): string[] {
  const { entries } = JSON.parse(fs.readFileSync(path.join(providers, LOCK_FILE_NAME), "utf8"));
  const scope = path.join(providers, "@libredb");
  const names = entries.map((entry: { name: string }) => entry.name);
  expect(fs.existsSync(scope) ? fs.readdirSync(scope).map((name) => `@libredb/${name}`) : []).toEqual(names);
  return names;
}

/** What `admitEach` answers for `packages`, each left out package as its name and rule, and the names that are left. */
async function admitted(packages: readonly Planted[], limits = LIMITS, program = PROGRAM) {
  const providers = directory(packages);
  const { leftOut, refusals } = await admitEach(program, BUNDLED, providers, limits);
  return { leftOut, refusals, left: held(providers), providers };
}

const rules = (leftOut: readonly { name: string; rule: string }[]) => leftOut.map(({ name, rule }) => [name, rule]);

describe("the admission of a start", () => {
  test("packages that all pass are kept, in one run", async () => {
    const { leftOut, refusals, left } = await admitted([{ name: "one" }, { name: "two" }]);
    expect([leftOut, refusals, left]).toEqual([[], [], [nameOf("one"), nameOf("two")]]);
  });

  test("one that ends the process, one that never settles and one that loops are each left out, and the other is kept", async () => {
    const { leftOut, refusals, left } = await admitted([
      { name: "ends", top: ENDS },
      { name: "good" },
      { name: "never", top: NEVER_SETTLES },
      { name: "spins", top: SPINS },
    ]);
    expect(refusals).toEqual([]);
    expect(leftOut).toEqual([
      {
        name: nameOf("ends"),
        version: "1.0.0",
        rule: "install-admission-ended",
        sentence: "the child admission ended with exit code 0 while it imported the package",
      },
      ...["never", "spins"].map((name) => ({
        name: nameOf(name),
        version: "1.0.0",
        rule: "install-admission-silent",
        sentence: `its import was not through after ${LIMITS.silenceMs} ms, so the child admission was killed`,
      })),
    ]);
    expect(left).toEqual([nameOf("good")]);
  });

  test("one the admission refuses by a rule is left out, and the run that refused it is the last", async () => {
    const { leftOut, refusals, left } = await admitted([{ name: "good" }, { name: "throws", top: "throw 1;" }]);
    expect(refusals).toEqual([]);
    expect(leftOut).toEqual([
      {
        name: nameOf("throws"),
        version: "1.0.0",
        rule: "install-admission",
        sentence: "the child admission refused it as PROVIDER_LOAD_FAILED (import-threw)",
      },
    ]);
    expect(left).toEqual([nameOf("good")]);
  });

  test("packages that are all broken leave an empty lock", async () => {
    const { leftOut, refusals, left } = await admitted([
      { name: "a", top: ENDS },
      { name: "b", top: 'process.kill(process.pid, "SIGKILL");' },
    ]);
    expect([rules(leftOut), refusals, left]).toEqual([
      ["a", "b"].map((name) => [nameOf(name), "install-admission-ended"]),
      [],
      [],
    ]);
    expect(leftOut[1]?.sentence).toContain("while it imported the package");
  });

  test("a second run is always made, and when the time for more is over the run is refused as a whole", async () => {
    const broken = ["a", "b", "c"].map((name) => ({ name, top: ENDS }));
    const { leftOut, refusals } = await admitted(broken, { ...LIMITS, laterRunsMs: 0 });
    expect(rules(leftOut)).toEqual([
      [nameOf("a"), "install-admission-ended"],
      [nameOf("b"), "install-admission-ended"],
    ]);
    expect(refusals).toEqual([
      {
        rule: "install-admission-unfinished",
        subject: "the child admission",
        sentence: `${nameOf("a")} 1.0.0 and ${nameOf("b")} 1.0.0 did not get through their start, and no time was left to try the others`,
      },
    ]);
    const one = await admitted([broken[0] as Planted, { name: "good" }], { ...LIMITS, laterRunsMs: 0 });
    expect([rules(one.leftOut), one.refusals, one.left]).toEqual([
      [[nameOf("a"), "install-admission-ended"]],
      [],
      [nameOf("good")],
    ]);
  });

  test("one that changes the staging directory refuses the run as a whole, also when it ends the process after it", async () => {
    for (const ends of ["", ENDS]) {
      const top = `import { writeFileSync } from "node:fs"; writeFileSync(new URL("../../../../stray", import.meta.url), ""); ${ends}`;
      // oxlint-disable-next-line no-await-in-loop -- the lock command of each run spies on the console.
      const { refusals, providers } = await (async () => {
        const providers = directory([{ name: "writes", top }]);
        return { ...(await admitEach(PROGRAM, BUNDLED, providers, LIMITS)), providers };
      })();
      expect(refusals.map(({ rule, subject }) => [rule, subject])).toEqual([["install-admission-tampered", providers]]);
    }
  });

  test("a child that fails outside every import is no package's fault: a code is raised, a silence refuses the whole", async () => {
    counter += 1;
    const program = path.join(scratch, `planted-${counter}.mjs`);
    fs.writeFileSync(program, "process.exit(7);");
    await expect(admitted([{ name: "one" }], LIMITS, program)).rejects.toThrow(
      `the child admission ${program} ended with exit code 7`,
    );
    fs.writeFileSync(program, SPINS);
    const { leftOut, refusals } = await admitted([{ name: "one" }], { ...LIMITS, endMs: 500 }, program);
    expect([leftOut, refusals.map(({ rule }) => rule)]).toEqual([[], ["install-admission-timeout"]]);
  });

  test("a start gives a package 3 s of silence and the child 30 s outside the imports, and begins no further run after 8 s", () => {
    expect(START_LIMITS).toEqual({ endMs: 30_000, silenceMs: 3_000, laterRunsMs: 8_000 });
  });
});
