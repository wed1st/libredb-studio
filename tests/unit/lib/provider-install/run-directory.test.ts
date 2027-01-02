/**
 * The directory a process installs into (src/lib/provider-install/run-directory.ts): its own, made when something needs
 * it and removed when the process ends. The ending is shown by processes that really end.
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import path from "node:path";
import { logger } from "@/lib/logger";
import { emptyReplicaDirectory, runDirectory } from "@/lib/provider-install/run-directory";
import { removeScratch, scratchDirectory } from "../../../helpers/provider-artifacts";

const scratch = scratchDirectory("libredb-run-directory-");
const FIXTURE = path.join(import.meta.dir, "../../../fixtures/provider-install-boot/take-run-directory.ts");
/** What runs at this process's exit before the module takes a directory. */
const exitsBefore = process.listeners("exit");
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(scratch, "install-"));
});

afterAll(() => {
  removeScratch(scratch);
});

/** Runs the fixture to its end; answers its directory, its exit code and what it wrote. */
async function ended(how: string) {
  const child = Bun.spawn([process.execPath, FIXTURE, root, how], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { own: out.split("\n").find((line) => line.startsWith(root)) as string, output: out + err, code };
}

describe("in this process", () => {
  test("the directory is made once, under the replica's, and again when somebody removed it", () => {
    const own = runDirectory(root, "studio-0");
    expect(path.dirname(own)).toBe(path.join(root, "studio-0"));
    expect(path.basename(own)).toMatch(/^[0-9a-f]{16}$/);
    expect(runDirectory(root, "studio-0")).toBe(own);
    fs.rmSync(own, { recursive: true });
    expect(runDirectory(root, "studio-0")).toBe(own);
    expect(fs.existsSync(own)).toBe(true);
    expect(path.dirname(runDirectory(root, "studio-1"))).toBe(path.join(root, "studio-1"));
  });

  test("a start empties the replica's directory and no other, and makes none", () => {
    const info = spyOn(logger, "info").mockImplementation(() => {});
    try {
      emptyReplicaDirectory(root, "studio-0");
      expect(fs.readdirSync(root)).toEqual([]);
      fs.mkdirSync(path.join(root, "studio-0", "0123456789abcdef"), { recursive: true });
      fs.mkdirSync(path.join(root, "studio-1", "fedcba9876543210"), { recursive: true });
      emptyReplicaDirectory(root, "studio-0");
      expect(fs.readdirSync(path.join(root, "studio-0"))).toEqual([]);
      expect(fs.readdirSync(path.join(root, "studio-1"))).toEqual(["fedcba9876543210"]);
      expect(info.mock.calls.length).toBe(1);
    } finally {
      info.mockRestore();
    }
  });

  test("one listener removes at the exit whatever directories were taken, and leaves a neighbour's", () => {
    const own = [runDirectory(root, "studio-0"), runDirectory(root, "studio-1"), runDirectory(root, "studio-2")];
    for (const directory of own) fs.writeFileSync(path.join(directory, "package.js"), "of this process\n");
    fs.mkdirSync(path.join(root, "studio-1", "neighbour"));
    // A replica's directory that became a file cannot be removed as a directory; Windows calls that one gone.
    fs.rmSync(path.join(root, "studio-2"), { recursive: true });
    fs.writeFileSync(path.join(root, "studio-2"), "no directory\n");
    const added = process.listeners("exit").filter((listener) => !exitsBefore.includes(listener));
    expect(added.length).toBe(1);
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      added[0]?.call(process, 0);
      expect(fs.readdirSync(root).sort()).toEqual(["studio-1", "studio-2"]);
      expect(fs.readdirSync(path.join(root, "studio-1"))).toEqual(["neighbour"]);
      const named = warn.mock.calls.map(([, context]) => (context as { path: string }).path);
      expect(named).toEqual(process.platform === "win32" ? [] : [own[2] as string]);
    } finally {
      warn.mockRestore();
    }
  });

  // Windows makes a link only for an administrator, and root passes over the permission.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a replica's directory that is a link stays without a word, and one that cannot be removed is named by itself",
    () => {
      fs.mkdirSync(path.join(root, "elsewhere"));
      fs.symlinkSync(path.join(root, "elsewhere"), path.join(root, "linked"));
      const closed = path.join(root, "closed");
      const own = [runDirectory(root, "linked"), runDirectory(closed, "studio-0")];
      fs.chmodSync(closed, 0o555);
      const added = process.listeners("exit").filter((listener) => !exitsBefore.includes(listener));
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        added[0]?.call(process, 0);
        expect(own.map((directory) => fs.existsSync(directory))).toEqual([false, false]);
        expect(fs.readdirSync(path.join(root, "linked"))).toEqual([]);
        const named = warn.mock.calls.map(([, context]) => (context as { path: string }).path);
        expect(named.filter((name) => name.startsWith(root))).toEqual([path.join(closed, "studio-0")]);
      } finally {
        warn.mockRestore();
        fs.chmodSync(closed, 0o755);
      }
    },
  );

  test("a replica id that is not one path segment is raised", () => {
    for (const replica of ["", ".", "..", "a/b", "a\\b", "a\0b"]) {
      expect(() => runDirectory(root, replica)).toThrow("is not one path segment");
      expect(() => emptyReplicaDirectory(root, replica)).toThrow("is not one path segment");
    }
  });
});

describe("when the process ends", () => {
  test("its directory goes with it, by itself and by an exit, and the replica's when that is empty", async () => {
    for (const [how, code] of [
      ["end", 0],
      ["exit", 3],
      ["gone", 0],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- each process uses the same install directory.
      const run = await ended(how);
      expect([run.code, run.own.startsWith(path.join(root, "studio-0"))]).toEqual([code, true]);
      expect(fs.readdirSync(root)).toEqual([]);
      expect(run.output).not.toContain("could not be removed");
    }
  });

  // Windows ends a process without a word to it: what it leaves goes at the next start, as after a kill elsewhere.
  test.skipIf(process.platform === "win32")("its directory goes with it by a signal", async () => {
    const child = Bun.spawn([process.execPath, FIXTURE, root, "hang"], { stdout: "pipe" });
    const reader = child.stdout.getReader();
    await reader.read();
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  test("what another process took stays", async () => {
    const { own } = await ended("beside");
    expect(fs.readdirSync(path.join(root, "studio-0"))).toEqual(["neighbour"]);
    expect(fs.existsSync(own)).toBe(false);
  });

  // Windows has no such permission, and root passes over it.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "one that cannot be removed is a line at warn, and the process ends as it would",
    async () => {
      const run = await ended("locked");
      fs.chmodSync(path.join(root, "studio-0"), 0o755);
      expect(run.code).toBe(0);
      expect(run.output).toContain("This process's install directory could not be removed");
    },
  );
});
