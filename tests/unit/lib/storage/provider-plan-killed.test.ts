/**
 * A plan and the packages its trial passed are written together (`ProviderSetStore.writeProviderPlan`): a server that is
 * killed between the two leaves neither, and one that is killed right after them both. tests/helpers/provider-plan-killed.ts
 * is the process that dies. PostgreSQL is held by tests/live/provider-set-store-postgres.ts.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LibreDBStorageProvider } from "@/lib/storage/providers/libredb";
import { SQLiteStorageProvider } from "@/lib/storage/providers/sqlite";
import { platformTimeoutMs } from "../../../helpers/platform-timeout";
import { KILLED_PLAN } from "../../../helpers/provider-plan-killed";

const DYING = join(import.meta.dir, "../../../helpers/provider-plan-killed.ts");

const STORES = { sqlite: SQLiteStorageProvider, libredb: LibreDBStorageProvider };

describe("a server killed while it writes a plan", () => {
  for (const kind of ["sqlite", "libredb"] as const) {
    for (const [moment, printed, held] of [
      ["first", "", false],
      ["second", "written\n", true],
    ] as const) {
      test(
        `${kind}: killed ${held ? "after the packages, both are there" : "between the plan and its packages, neither is there"}`,
        async () => {
          const dir = mkdtempSync(join(tmpdir(), "libredb-plan-killed-"));
          const file = join(dir, "store.db");
          try {
            const child = Bun.spawn([process.execPath, DYING, kind, file, moment], { cwd: dir, stderr: "inherit" });
            expect(await new Response(child.stdout).text()).toBe(printed);
            expect(await child.exited).not.toBe(0);
            const provider = new STORES[kind](file);
            await provider.initialize();
            try {
              expect((await provider.readProviderPlan(KILLED_PLAN.id)) !== null).toBe(held);
              const kept = await provider.readKeptPackages([{ name: "@libredb/provider-redis", version: "0.1.4" }]);
              expect(kept).toHaveLength(held ? 1 : 0);
            } finally {
              await provider.close();
            }
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        },
        platformTimeoutMs(60_000),
      );
    }
  }
});
