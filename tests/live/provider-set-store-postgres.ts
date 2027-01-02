/**
 * Opt-in live run of the provider set storage contract against a real PostgreSQL.
 *
 * WHY THIS EXISTS, AND WHY IT CANNOT BE A UNIT TEST. Two admins applying a plan or saving a choice at once rest on
 * PostgreSQL semantics a mocked `pg` cannot show: the plan row lock taken by `SELECT ... FOR UPDATE`, the EXCLUSIVE lock
 * on `provider_set_versions` that makes a second apply or save wait and then read the version the first wrote, and the
 * primary key behind it. tests/unit/lib/storage/providers/postgres.test.ts pins only the driver mechanics; this script runs
 * every case of `PROVIDER_SET_STORE_CONTRACT`, the same list
 * tests/unit/lib/storage/providers/sqlite-provider-set.test.ts runs on SQLite, against a server, where the case of eight
 * applies at once runs on eight pools truly at once. After them it runs `SERVER_CASES`, what only a server can show: a
 * server process killed between a plan and its packages, a keep that waits on a lock, and a store of 2.6.0 that gains
 * its new table with the documented rights alone (docs/STORAGE.md, "Required privileges").
 *
 * As the superuser in the URL, the script creates a throwaway database, runs each case on it with the four provider
 * set tables and every `connections` row emptied first, prints one line per case, exits non-zero on the first failure,
 * and drops the database again either way. It is NOT in `bun run test`: the runner excludes `tests/live/` by name
 * (`EXCLUDED` in `tests/runner/discover.ts`). CI runs it in the "Functional Smoke (PostgreSQL)" job of
 * .github/workflows/ci.yml, against a throwaway postgres:17.
 *
 *   LIBREDB_LIVE_POSTGRES_URL='postgresql://postgres:pk@127.0.0.1:55432/postgres?sslmode=disable' \
 *     bun tests/live/provider-set-store-postgres.ts
 *
 * Point it at a DISPOSABLE server, as a superuser: it creates and drops a database.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import { Client } from "pg";
import { PostgresStorageProvider } from "../../src/lib/storage/providers/postgres";
import type { ServerStorageProvider } from "../../src/lib/storage/types";
import { KILLED_PLAN } from "../helpers/provider-plan-killed";
import { PROVIDER_SET_STORE_CONTRACT, type ProviderSetContractStore } from "../helpers/provider-set-store-contract";
import { STORE_2_6_0 } from "../helpers/store-schema-2-6-0";

function superuserUrl(): string {
  const raw = process.env.LIBREDB_LIVE_POSTGRES_URL;
  if (!raw) {
    throw new Error(
      "Set LIBREDB_LIVE_POSTGRES_URL to a disposable PostgreSQL superuser URL, such as " +
        "postgresql://postgres:pk@127.0.0.1:55432/postgres?sslmode=disable. " +
        "The script creates and drops a database on that server.",
    );
  }
  return raw;
}

/** The same server and options as `base`, on `database`. */
function urlFor(base: string, database: string): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
}

async function withClient<T>(url: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

const REDIS = { name: "@libredb/provider-redis", version: "0.1.4" };
const KEPT = { ...REDIS, integrity: "i", archive: "AAAA", proof: null, engines: "[]", keptAt: "t" };

interface ServerCase {
  name: string;
  /** `url` is the database as a superuser, `roleUrl` as a role that owns nothing and has the documented rights. */
  run(url: string, roleUrl: string): Promise<void>;
}

async function withProvider(url: string, run: (provider: PostgresStorageProvider) => Promise<void>): Promise<void> {
  const provider = new PostgresStorageProvider(url);
  await provider.initialize();
  try {
    await run(provider);
  } finally {
    await provider.close();
  }
}

const SERVER_CASES: readonly ServerCase[] = [
  {
    name: "a server killed between a plan and its packages leaves neither, and one killed after them both",
    run: async (url) => {
      for (const [moment, held] of [
        ["first", 0],
        ["second", 1],
      ] as const) {
        const args = [
          path.join(import.meta.dir, "../helpers/provider-plan-killed.ts"),
          "postgres",
          "STORE_URL",
          moment,
        ];
        const child = spawn(process.execPath, args, { env: { ...process.env, STORE_URL: url }, stdio: "inherit" });
        // oxlint-disable-next-line no-await-in-loop -- one process at a time.
        assert.deepEqual(await once(child, "exit"), [null, "SIGKILL"]);
        // oxlint-disable-next-line no-await-in-loop -- as above.
        await withProvider(url, async (provider) => {
          // The server ends the transaction of a client that is gone, and until then the keep waits for its lock.
          await provider.keepPackages([]);
          assert.equal((await provider.readProviderPlan(KILLED_PLAN.id)) === null, held === 0);
          assert.equal((await provider.readKeptPackages([REDIS])).length, held);
        });
      }
    },
  },
  {
    name: "a keep gives up after 2 seconds while another program holds the versions table",
    run: (url) =>
      withClient(url, async (holder) => {
        await holder.query("BEGIN; LOCK TABLE provider_set_versions IN ACCESS EXCLUSIVE MODE");
        await withProvider(url, async (provider) => {
          const started = performance.now();
          await assert.rejects(provider.keepPackages([KEPT]), { code: "57014" });
          assert.ok(performance.now() - started < 4000);
        });
      }),
  },
  {
    name: "a 2.6.0 store gains the table under the documented rights alone, its rows stay, and 2.6.0 goes on from it",
    run: async (url, roleUrl) => {
      const role = new URL(roleUrl).username;
      await withClient(url, async (client) => {
        await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
        await client.query(STORE_2_6_0.postgres);
        await client.query(
          "INSERT INTO provider_set_versions (version, document, digest, author, action, subject, created_at) VALUES (1, 'd', 'x', 'a', 'install', 's', 't')",
        );
        await client.query(
          `GRANT CREATE, USAGE ON SCHEMA public TO ${role};
           GRANT REFERENCES ON accounts TO ${role};
           GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`,
        );
      });
      await withProvider(roleUrl, async (provider) => {
        assert.equal((await provider.listProviderSetVersions())[0]?.version, 1);
        await provider.keepPackages([KEPT]);
        assert.deepEqual(await provider.readKeptPackages([REDIS]), [KEPT]);
      });
      await withClient(url, (client) => client.query(STORE_2_6_0.postgres));
      await withProvider(roleUrl, async (provider) => {
        assert.deepEqual(await provider.readKeptPackages([REDIS]), [KEPT]);
      });
    },
  },
];

async function main(): Promise<void> {
  // The store's schema is the database's default one here: STORAGE_POSTGRES_SCHEMA is cleared, and a checkout's .env,
  // which bun loads in script runs, may set it.
  delete process.env.STORAGE_POSTGRES_SCHEMA;
  const admin = superuserUrl();
  const database = `provider_set_${randomBytes(4).toString("hex")}`;
  const url = urlFor(admin, database);
  const roleUrl = new URL(url);
  roleUrl.username = `${database}_role`;
  roleUrl.password = randomBytes(16).toString("hex");
  await withClient(admin, async (client) => {
    await client.query(`CREATE DATABASE ${database}`);
    await client.query(`CREATE ROLE ${roleUrl.username} LOGIN PASSWORD '${roleUrl.password}'`);
  });
  try {
    const open = async (): Promise<ProviderSetContractStore> => {
      const opened: ServerStorageProvider[] = [];
      const connect = async (): Promise<ServerStorageProvider> => {
        const provider = new PostgresStorageProvider(url);
        opened.push(provider);
        await provider.initialize();
        return provider;
      };
      const provider = await connect();
      await withClient(url, async (client) => {
        await client.query("TRUNCATE provider_set_versions, provider_set_plans, provider_replicas, provider_packages");
        await client.query("DELETE FROM user_storage");
      });
      return {
        provider,
        peer: connect,
        keptPackages: () =>
          withClient(url, async (client) => (await client.query("SELECT * FROM provider_packages")).rows),
        insertRaw: (table, row) =>
          withClient(url, async (client) => {
            const columns = Object.keys(row);
            await client.query(
              `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(", ")})`,
              Object.values(row),
            );
          }),
        async close() {
          await Promise.all(opened.map((each) => each.close()));
        },
      };
    };

    const cases = [
      ...PROVIDER_SET_STORE_CONTRACT.map(({ name, run }) => ({ name, run: () => run(open) })),
      ...SERVER_CASES.map(({ name, run }) => ({ name, run: () => run(url, roleUrl.toString()) })),
    ];
    for (const [index, each] of cases.entries()) {
      const label = `${index + 1}/${cases.length} ${each.name}`;
      try {
        // oxlint-disable-next-line no-await-in-loop -- sequential on purpose: one case per line, stop at the first failure.
        await each.run();
      } catch (error) {
        console.error(`FAIL ${label}`);
        console.error(error);
        process.exitCode = 1;
        break;
      }
      console.log(`ok   ${label}`);
    }
  } finally {
    await withClient(admin, (client) => client.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`));
    await withClient(admin, (client) => client.query(`DROP ROLE IF EXISTS ${roleUrl.username}`));
  }
  if (process.exitCode !== 1) {
    console.log(
      `All ${PROVIDER_SET_STORE_CONTRACT.length + SERVER_CASES.length} provider set store cases passed on PostgreSQL.`,
    );
  }
}

await main();
