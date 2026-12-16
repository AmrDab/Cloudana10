/**
 * Testnet balances are not carried over (tasks/todo.md M3): a mainnet API runs only on a fresh database, which it stamps
 * chain 8453 on its first request; it refuses a database holding testnet data before any migration touches it, and a
 * testnet API refuses a mainnet database. Each "isolate" is a fresh module graph (as a new Worker isolate) over one
 * SQLite file, so ensureSchema really runs again.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SCHEMA = new URL("../schema.sql", import.meta.url);
process.env.JWT_SECRET ??= "x".repeat(40);
const saved = { CHAIN_ID: process.env.CHAIN_ID, CHAIN_NETWORK: process.env.CHAIN_NETWORK, EPOCH_SECONDS: process.env.EPOCH_SECONDS, DB: process.env.CLOUDANA_DB_PATH };
let close: (() => void) | null = null;

afterEach(() => {
  close?.();
  close = null;
  for (const [k, v] of Object.entries({ CHAIN_ID: saved.CHAIN_ID, CHAIN_NETWORK: saved.CHAIN_NETWORK, EPOCH_SECONDS: saved.EPOCH_SECONDS, CLOUDANA_DB_PATH: saved.DB })) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function isolate(env: Record<string, string | undefined>, opts: { schemaSql?: boolean; db?: D1Database } = {}) {
  close?.();
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const { createSqliteD1, createSqliteKV } = await import("../src/lib/sqlite-d1.js");
  const storage = await import("../src/lib/storage.js");
  close = (await import("../src/lib/sqlite.js")).closeSqlite;
  storage.initStorage(opts.db ?? createSqliteD1(opts.schemaSql === false ? undefined : SCHEMA), createSqliteKV());
  const schema = await import("../src/lib/schema.js");
  return { schema, db: storage.getD1() };
}

const freshFile = () => path.join(mkdtempSync(path.join(tmpdir(), "cld-guard-")), "db.sqlite");
const MAINNET = { CHAIN_ID: "8453", CHAIN_NETWORK: undefined };
const TESTNET = { CHAIN_ID: undefined, CHAIN_NETWORK: undefined, EPOCH_SECONDS: "3600" };
const meta = (db: D1Database, key: string) => db.prepare("SELECT value FROM schema_meta WHERE key = ?").bind(key).first<{ value: string }>();

describe("fresh database guard", () => {
  it("stamps an empty database on mainnet's first request; later isolates pass; a testnet API refuses it", async () => {
    process.env.CLOUDANA_DB_PATH = freshFile();
    let { schema, db } = await isolate(MAINNET);
    await schema.ensureSchema();
    expect(await meta(db, "chain_id")).toEqual({ value: "8453" });
    expect(await meta(db, "epoch_seconds")).toEqual({ value: "86400" });
    await db.prepare("INSERT INTO balances (address, balance, updated_at, balance_ucld, held_ucld) VALUES ('0xab', 0, 'now', 5, 0)").run();

    ({ schema, db } = await isolate(MAINNET));
    await schema.ensureSchema(); // stamped: data is fine now
    expect(await meta(db, "chain_id")).toEqual({ value: "8453" });

    ({ schema } = await isolate(TESTNET));
    await expect(schema.ensureSchema()).rejects.toThrow(/belongs to Base mainnet/);
  });

  it("refuses a testnet database on mainnet, before any migration touches its rows", async () => {
    process.env.CLOUDANA_DB_PATH = freshFile();
    let { schema, db } = await isolate(TESTNET);
    await schema.ensureSchema();
    expect(await meta(db, "chain_id")).toBeNull(); // testnet writes no stamp
    await db
      .prepare(
        "INSERT INTO reward_entries (id, job_id, epoch, address, lane, work_type, amount_ucld, vests_at, status, created_at) " +
          "VALUES ('e1', 'j', 5, '0xa', 'A', 'matmul', 9, 0, 'pending', 0)",
      )
      .run();
    await db.prepare("INSERT INTO balances (address, balance, updated_at, balance_ucld, held_ucld) VALUES ('0xab', 0, 'now', 10000000, 0)").run();

    for (const hash of ["current", "stale"]) {
      ({ schema, db } = await isolate(MAINNET));
      if (hash === "stale") await db.prepare("UPDATE schema_meta SET value = 'stale' WHERE key = 'schema_hash'").run(); // the full migration path too
      await expect(schema.ensureSchema()).rejects.toThrow(/fresh D1/);
      expect(await db.prepare("SELECT status, epoch FROM reward_entries WHERE id = 'e1'").first()).toEqual({ status: "pending", epoch: 5 });
      expect(await meta(db, "epoch_seconds")).toEqual({ value: "3600" });
      expect(await meta(db, "chain_id")).toBeNull();
      expect(await db.prepare("SELECT balance_ucld FROM balances WHERE address = '0xab'").first()).toEqual({ balance_ucld: 10_000_000 });
    }

    // Back on testnet the database works exactly as before.
    ({ schema, db } = await isolate(TESTNET));
    await schema.ensureSchema();
    expect(await db.prepare("SELECT status FROM reward_entries WHERE id = 'e1'").first()).toEqual({ status: "pending" });
  });

  it("a mismatched database serves nothing (503 not_configured) and the Worker cron runs no job", async () => {
    process.env.CLOUDANA_DB_PATH = freshFile();
    let { schema, db } = await isolate(TESTNET);
    await schema.ensureSchema();
    await db.prepare("INSERT INTO balances (address, balance, updated_at, balance_ucld, held_ucld) VALUES ('0xab', 0, 'now', 10000000, 0)").run();

    // HTTP: a mainnet API on this testnet database.
    ({ db } = await isolate(MAINNET));
    const { buildApp } = await import("../src/app.js");
    const app = buildApp({ runtime: "node" });
    const res = await app.request("/v1/network", { headers: { "cf-connecting-ip": "10.5.0.1" } });
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("not_configured");

    // Cron: the Worker's scheduled() with mainnet bindings over the same database runs no job.
    ({ db } = await isolate(TESTNET)); // process.env says testnet; the bindings must win
    const { createSqliteKV } = await import("../src/lib/sqlite-d1.js");
    const worker = (await import("../src/worker.js")).default;
    const waitUntil = vi.fn();
    await worker.scheduled({} as ScheduledController, { DB: db, CLOUDANA_KV: createSqliteKV(), CHAIN_ID: "8453" } as never, { waitUntil } as never);
    expect(waitUntil).not.toHaveBeenCalled();
    expect(await meta(db, "chain_id")).toBeNull();

    // The matching network runs the jobs as before.
    delete process.env.CHAIN_ID;
    ({ db } = await isolate(TESTNET));
    const testnetWorker = (await import("../src/worker.js")).default;
    const ran = vi.fn((p: Promise<unknown>) => p);
    await testnetWorker.scheduled({} as ScheduledController, { DB: db, CLOUDANA_KV: createSqliteKV() } as never, { waitUntil: ran } as never);
    expect(ran).toHaveBeenCalledTimes(1);
    await ran.mock.results[0].value;
  }, 60_000); // three fresh module graphs (app, worker twice): slow under a full parallel run

  it("checks the network before any DDL, and adds last_request_id to an older escrow_refunds", async () => {
    process.env.CLOUDANA_DB_PATH = freshFile();
    let { schema, db } = await isolate(TESTNET);
    await schema.ensureSchema();
    // An escrow_refunds of the first M3 commit (no last_request_id), with a stale schema hash.
    await db.prepare("DROP TABLE escrow_refunds").run();
    await db
      .prepare("CREATE TABLE escrow_refunds (id TEXT PRIMARY KEY, address TEXT NOT NULL, amount_ucld INTEGER NOT NULL, epoch INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL)")
      .run();
    await db.prepare("INSERT INTO balances (address, balance, updated_at, balance_ucld, held_ucld) VALUES ('0xab', 0, 'now', 1, 0)").run();
    await db.prepare("DROP TABLE oauth_clients").run().catch(() => undefined);
    await db.prepare("DELETE FROM schema_meta WHERE key = 'schema_hash'").run();
    const tables = async () => (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()).results!.map((t) => t.name).sort();
    const before = await tables();

    // Mainnet over it: refused before a single CREATE ran.
    ({ schema, db } = await isolate(MAINNET, { schemaSql: false }));
    await expect(schema.ensureSchema()).rejects.toBeInstanceOf(schema.NetworkMismatch);
    expect(await tables()).toEqual(before);

    // Testnet migrates it: the column and its index arrive.
    ({ schema, db } = await isolate(TESTNET, { schemaSql: false }));
    await schema.ensureSchema();
    const cols = (await db.prepare("SELECT name FROM pragma_table_info('escrow_refunds')").all<{ name: string }>()).results!.map((c) => c.name);
    expect(cols).toContain("last_request_id");
    expect(await db.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_escrow_refunds_request'").first()).toBeTruthy();
  });

  it("on mainnet a database that cannot be checked serves nothing; testnet keeps going as before", async () => {
    const down = { prepare: () => { throw new Error("D1 unavailable"); }, batch: async () => { throw new Error("D1 unavailable"); } } as unknown as D1Database;
    let { schema } = await isolate(MAINNET, { db: down });
    expect(await schema.schemaGate()).toBe("unverified");
    const { buildApp } = await import("../src/app.js");
    const res = await buildApp({ runtime: "node" }).request("/v1/network", { headers: { "cf-connecting-ip": "10.5.0.2" } });
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("not_configured");

    ({ schema } = await isolate(TESTNET, { db: down }));
    expect(await schema.schemaGate()).toBe("ok"); // transient on testnet: swallowed and retried, as before

    // Once the network passed in this isolate, a later transient failure no longer blocks mainnet.
    process.env.CLOUDANA_DB_PATH = freshFile();
    const fresh = await isolate(MAINNET);
    expect(await fresh.schema.schemaGate()).toBe("ok");
  }, 60_000);
});
