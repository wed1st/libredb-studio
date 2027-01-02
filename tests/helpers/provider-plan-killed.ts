/**
 * A server process that dies between the two halves of a plan: it writes a plan with one kept package, and the moment
 * the store reads the package's archive, which is after the plan's own row, it kills itself. So the store holds both or
 * neither once it is opened again.
 *
 *   bun provider-plan-killed.ts <sqlite|libredb|postgres> <store file, or the variable that holds the URL> <first|second>
 *
 * With `first` it dies between the two, and with `second` right after the plan is written. It prints "written" before the
 * second, so that whoever waits knows which of the two it was.
 */
import { LibreDBStorageProvider } from "@/lib/storage/providers/libredb";
import { PostgresStorageProvider } from "@/lib/storage/providers/postgres";
import { SQLiteStorageProvider } from "@/lib/storage/providers/sqlite";
import type { KeptPackage, StoredProviderPlan } from "@/lib/storage/types";

export const KILLED_PLAN: StoredProviderPlan = {
  id: "d".repeat(32),
  baseVersion: 0,
  document: '{"schema":"libredb.provider-set/1"}',
  digest: "a".repeat(64),
  action: "install",
  subject: "@libredb/provider-redis 0.1.4",
  report: "{}",
  author: "admin",
  createdAt: "2026-12-15T00:00:00.000Z",
  expiresAt: "2026-12-15T00:15:00.000Z",
};

const PACKAGE: KeptPackage = {
  name: "@libredb/provider-redis",
  version: "0.1.4",
  integrity: `sha512-${"A".repeat(86)}==`,
  archive: "AAAA",
  proof: null,
  engines: "[]",
  keptAt: KILLED_PLAN.createdAt,
};

const die = () => process.kill(process.pid, "SIGKILL");

async function main(kind: string, location: string, moment: string): Promise<void> {
  const provider =
    kind === "sqlite"
      ? new SQLiteStorageProvider(location)
      : kind === "libredb"
        ? new LibreDBStorageProvider(location)
        : new PostgresStorageProvider(process.env[location] as string);
  await provider.initialize();
  const dying: KeptPackage = {
    ...PACKAGE,
    get archive() {
      if (moment === "first") die();
      return PACKAGE.archive;
    },
  };
  await provider.writeProviderPlan(KILLED_PLAN, KILLED_PLAN.createdAt, [dying]);
  process.stdout.write("written\n", die);
}

if (import.meta.main) await main(process.argv[2], process.argv[3], process.argv[4]);
