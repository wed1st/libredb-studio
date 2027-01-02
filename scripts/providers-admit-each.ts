/**
 * How the provider installer runs the child admission (scripts/providers-admit.ts) over its staging directory, in the
 * two ways it installs:
 *
 * - `admit`, of an install by hand and of a trial: one run, and any refusal is the run's. A person is there and decides.
 * - `admitEach`, of a server's start (`providers install --each`): each package the admission cannot take is left out by
 *   itself, its lock entry and its directory removed, and the others are admitted.
 *
 * With `admitEach` the child says which package it is about to import (`--progress-fd`), so one that breaks the run is
 * known:
 *
 * | The run | Then |
 * | --- | --- |
 * | ends admitted | done |
 * | ends and names refused packages | they are left out, and no run follows: the others passed in this one |
 * | is at one package for longer than `silenceMs` | it is killed, the package is left out as `install-admission-silent` |
 * | ends while it is at one package | the package is left out as `install-admission-ended` |
 * | ends outside every import with another code, or with a result that does not agree with its code | raised |
 * | takes longer than `endMs` before its first word or after its last | `install-admission-timeout`, of the whole |
 * | changed the staging directory | `install-admission-tampered`, of the whole: nobody can say which package did it |
 *
 * Every run imports every package that is left, so each package that will serve passed in the last one, beside any that
 * one refused. After the first run a package broke there is always a second; a further one begins only within
 * `laterRunsMs` of the first, and when that time is over without a run that ended the set is refused as a whole,
 * `install-admission-unfinished`, so a start stays within its time whatever the packages do.
 *
 * The child has the installer's own runtime flags, its heap bound among them, so a package that fills the heap ends the
 * child and not the machine. It is killed alone. A process a package's top level starts stays in the installer's process
 * group, which the server kills when the installer has ended (src/lib/provider-install/installer-child.ts).
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { artifactDigest, walkArtifact } from "../src/lib/provider-host/provider-artifact";
import type { RunRefusal } from "../src/lib/provider-install/report";
import { dropLockEntries } from "./providers-lock";

/** How long a run of the child admission and its packages may take. */
export interface AdmissionLimits {
  /** How long the child has outside the imports: before its first word, and again after its last. */
  readonly endMs: number;
  /** How long one package may take to be imported. */
  readonly silenceMs: number;
  /** Until when after the first run began a third or later one may begin. */
  readonly laterRunsMs: number;
}

/**
 * The limits of a start. The slowest package takes 0.05 s on two CPUs and 1.5 s on a tenth of one, and the child's first
 * word comes after 0.5 s and 7.3 s, so 3 s of silence is a package's own and no slow machine's.
 */
export const START_LIMITS: AdmissionLimits = Object.freeze({ endMs: 30_000, silenceMs: 3_000, laterRunsMs: 8_000 });

/** A package the admission of a start left out, and why. */
export interface LeftOutPackage {
  readonly name: string;
  readonly version: string;
  readonly rule: string;
  readonly sentence: string;
}

export interface EachAdmission {
  readonly leftOut: readonly LeftOutPackage[];
  /** The refusals of the whole, none when the packages that are left were admitted. */
  readonly refusals: readonly RunRefusal[];
}

/** The child admission's result document (scripts/providers-admit.ts, `AdmissionResult`). */
interface AdmissionResult {
  readonly admitted: boolean;
  readonly lock: { readonly directory: string; readonly code: string; readonly rule: string } | null;
  readonly refusals: readonly {
    readonly directory: string;
    readonly name: string;
    readonly version: string;
    readonly code: string;
    readonly rule: string;
  }[];
}

/** The exit code of each answer of the child admission (scripts/providers-admit.ts). */
const ADMITTED_EXIT = 0;
const REFUSED_EXIT = 3;

/** How long what a child wrote on its progress descriptor is waited for once it has ended. */
const LAST_WORDS_MS = 1_000;

/** How one run of the child ended. */
interface ChildEnd {
  /** Its exit code, or the signal that ended it. */
  readonly code: number | NodeJS.Signals;
  /** Whether it was killed for taking too long. */
  readonly isKilled: boolean;
  /** The package it was importing when it ended, as `<name>@<version>`, or null outside every import. */
  readonly at: string | null;
}

/**
 * Runs `program` with `args` under this process's runtime and flags; answers how it ended, once it has. It is killed
 * (SIGKILL, so a top level that never yields ends too) when it takes longer than `endMs`. Where `silenceMs` is stated it
 * says its progress, `endMs` is then the time before its first word and again after its last, and `silenceMs` the time
 * of each package between them.
 */
function runChild(
  program: string,
  args: readonly string[],
  endMs: number,
  silenceMs: number | null,
): Promise<ChildEnd> {
  return new Promise((resolve, reject) => {
    const [stdio, flags] =
      silenceMs === null
        ? (["inherit", []] as const)
        : ([
            ["inherit", "inherit", "inherit", "pipe"],
            ["--progress-fd", "3"],
          ] as const);
    const child = spawn(process.execPath, [...process.execArgv, program, ...args, ...flags], {
      stdio: typeof stdio === "string" ? stdio : [...stdio],
    });
    let isKilled = false;
    let at: string | null = null;
    let heard = 0;
    let timer: NodeJS.Timeout | undefined;
    const allow = (ms: number) => {
      clearTimeout(timer);
      const before = heard;
      timer = setTimeout(() => {
        // A word that came while this process did not run is read before this, so a slow machine is no package's fault.
        setImmediate(() => {
          if (heard !== before) return;
          isKilled = true;
          child.kill("SIGKILL");
        });
      }, ms);
    };
    allow(endMs);
    const progress = silenceMs === null ? null : (child.stdio[3] as Readable);
    if (progress !== null && silenceMs !== null) {
      let text = "";
      progress.setEncoding("utf8").on("data", (chunk: string) => {
        const lines = (text + chunk).split("\n");
        text = lines.pop() as string;
        for (const line of lines) {
          heard += 1;
          at = line.startsWith("at ") ? line.slice("at ".length) : null;
          allow(at === null ? endMs : silenceMs);
        }
      });
    }
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", () => {
      clearTimeout(timer);
      // A process the package left behind may hold the descriptor open.
      timer = setTimeout(() => progress?.destroy(), LAST_WORDS_MS);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      heard += 1;
      resolve({ code: code ?? (signal as NodeJS.Signals), isKilled, at });
    });
  });
}

/** What a run of the child admission that ended outside every import refused. */
interface RunFindings {
  readonly packages: readonly LeftOutPackage[];
  readonly whole: readonly RunRefusal[];
}

/** One run to make: the child's program, the two providers directories and the time it has outside the imports. */
interface RunRequest {
  readonly program: string;
  readonly bundled: string;
  readonly operator: string;
  readonly endMs: number;
}

/** Runs the child admission once, as `runChild` does, and answers what `read` makes of its end and its result file. */
async function runAdmission<Found>(
  request: RunRequest,
  silenceMs: number | null,
  read: (end: ChildEnd, result: string) => Found,
): Promise<Found> {
  const { program, bundled, operator, endMs } = request;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "libredb-providers-install-"));
  try {
    const result = path.join(scratch, "admission.json");
    const args = ["--bundled", bundled, "--operator", operator, "--result", result];
    return read(await runChild(program, args, endMs, silenceMs), result);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * What a run that ended outside every import refused, by its result file `result`. An exit other than 0 or 3, and one
 * that does not agree with its result (0 with a result that refuses, 3 with one that admits), are raised.
 */
function findings(
  { program, bundled, operator, endMs }: RunRequest,
  { code, isKilled }: ChildEnd,
  result: string,
): RunFindings {
  if (isKilled) {
    const sentence = `the child admission did not end within ${endMs} ms, so it was killed`;
    return { packages: [], whole: [{ rule: "install-admission-timeout", subject: program, sentence }] };
  }
  if (code !== ADMITTED_EXIT && code !== REFUSED_EXIT) {
    throw new Error(`the child admission ${program} ended with exit code ${code}`);
  }
  const read = JSON.parse(fs.readFileSync(result, "utf8")) as AdmissionResult;
  if (read.admitted !== (code === ADMITTED_EXIT)) {
    const says = read.admitted ? "admits" : "refuses";
    throw new Error(
      `the child admission ${program} ended with exit code ${code} and a result that ${says} the operator directory`,
    );
  }
  if (read.admitted) return { packages: [], whole: [] };
  if (read.lock !== null) {
    const subject = read.lock.directory === "bundled" ? bundled : operator;
    const sentence = `the child admission refused the ${read.lock.directory} lock as ${read.lock.code} (${read.lock.rule})`;
    return { packages: [], whole: [{ rule: "install-admission", subject, sentence }] };
  }
  const packages = read.refusals
    .filter((refusal) => refusal.directory === "operator")
    .map(({ name, version, code: refused, rule }) => ({
      name,
      version,
      rule: "install-admission",
      sentence: `the child admission refused it as ${refused} (${rule})`,
    }));
  return { packages, whole: [] };
}

/** The package `at`, stated as `<name>@<version>`, that broke a run which then ended as `end` says. */
function brokenPackage(at: string, { code, isKilled }: ChildEnd, silenceMs: number): LeftOutPackage {
  const separator = at.lastIndexOf("@");
  const named = { name: at.slice(0, separator), version: at.slice(separator + 1) };
  if (isKilled) {
    const sentence = `its import was not through after ${silenceMs} ms, so the child admission was killed`;
    return { ...named, rule: "install-admission-silent", sentence };
  }
  const ended = typeof code === "number" ? `with exit code ${code}` : `by ${code}`;
  const sentence = `the child admission ended ${ended} while it imported the package`;
  return { ...named, rule: "install-admission-ended", sentence };
}

/**
 * The state of the staging tree: the artifact digest (src/lib/provider-host/provider-artifact.ts) of every regular file
 * below it, the lock and each package's files alike, by path and SHA-256 of its bytes, and the path of every directory;
 * or null when the walk refuses the tree (a link, a special file, a name outside the artifact form, a file it cannot
 * read).
 */
function stagingState(staging: string): string | null {
  const walked = walkArtifact(staging);
  if (!walked.ok) return null;
  const directories = fs
    .readdirSync(staging, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.relative(staging, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
  return `${artifactDigest(walked.files, [])}\n${directories.join("\n")}`;
}

/** The state of the staging directory as the installer wrote it, which it can always walk. */
function writtenState(staging: string): string {
  const written = stagingState(staging);
  if (written === null) throw new Error(`the staging directory ${staging} the installer wrote cannot be walked`);
  return written;
}

const tampered = (staging: string): RunRefusal => ({
  rule: "install-admission-tampered",
  subject: staging,
  sentence:
    "the child admission changed the staging directory, which holds only what the installer wrote before it ran",
});

/** One run over `staging`, all or nothing: every refusal it found, none when it is admitted and still as it was written. */
export async function admit(
  program: string,
  bundled: string,
  staging: string,
  endMs: number,
): Promise<readonly RunRefusal[]> {
  const written = writtenState(staging);
  const request = { program, bundled, operator: staging, endMs };
  const { packages, whole } = await runAdmission(request, null, (end, result) => findings(request, end, result));
  const refusals = packages.map(({ name, version, rule, sentence }) => ({
    rule,
    subject: `${name}@${version}`,
    sentence,
  }));
  return [...whole, ...refusals, ...(stagingState(staging) === written ? [] : [tampered(staging)])];
}

/** Removes the directories of the packages `names` from `staging`, and a scope's directory that is empty then. */
export function removePackages(staging: string, names: readonly string[]): void {
  for (const name of names) {
    const directory = path.join(staging, ...name.split("/"));
    fs.rmSync(directory, { recursive: true });
    const parent = path.dirname(directory);
    if (parent !== staging && fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
  }
}

/** Takes `packages` out of `staging`: their lock entries and their directories; how many packages are left. */
function leaveOut(staging: string, packages: readonly LeftOutPackage[]): number {
  const names = packages.map(({ name }) => name);
  const left = dropLockEntries(staging, names);
  removePackages(staging, names);
  return left;
}

/** Runs over `staging`, each package alone; see the module's docblock. */
export async function admitEach(
  program: string,
  bundled: string,
  staging: string,
  { endMs, silenceMs, laterRunsMs }: AdmissionLimits,
): Promise<EachAdmission> {
  const request = { program, bundled, operator: staging, endMs };
  const leftOut: LeftOutPackage[] = [];
  const started = performance.now();
  for (let runs = 1; ; runs += 1) {
    const written = writtenState(staging);
    // oxlint-disable-next-line no-await-in-loop -- each run is over what the one before left.
    const run = await runAdmission(request, silenceMs, (end, result) =>
      end.at === null ? findings(request, end, result) : brokenPackage(end.at, end, silenceMs),
    );
    if (stagingState(staging) !== written) return { leftOut, refusals: [tampered(staging)] };
    if ("whole" in run) {
      if (run.packages.length > 0) leaveOut(staging, run.packages);
      return { leftOut: [...leftOut, ...run.packages], refusals: run.whole };
    }
    leftOut.push(run);
    if (leaveOut(staging, [run]) === 0) return { leftOut, refusals: [] };
    if (runs > 1 && performance.now() - started >= laterRunsMs) {
      const names = new Intl.ListFormat("en").format(leftOut.map(({ name, version }) => `${name} ${version}`));
      const sentence = `${names} did not get through their start, and no time was left to try the others`;
      return {
        leftOut,
        refusals: [{ rule: "install-admission-unfinished", subject: "the child admission", sentence }],
      };
    }
  }
}
