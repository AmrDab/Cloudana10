/**
 * Cold start (2026-12-08): ensureSchema() used to run ~120 sequential statements in every new isolate, stalling
 * requests 5–20 s. Once a database carries the current schema fingerprint, a new isolate runs only a few SELECTs; a
 * changed fingerprint (a new table or column) runs the full migration again.
 */
import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

process.env.CLOUDANA_DB_PATH = ":memory:";
process.env.JWT_SECRET ??= "x".repeat(40);

describe("schema fingerprint", () => {
  it("a warm database costs a new isolate a few statements; a stale fingerprint migrates again", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "cld-schema-")), "schema.sql");
    writeFileSync(file, readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
    const { createSqliteD1, createSqliteKV } = await import("../src/lib/sqlite-d1.js");
    const d1 = createSqliteD1(pathToFileURL(file));
    const kv = createSqliteKV();
    let statements = 0;
    const counting = new Proxy(d1, {
      get(target, prop, receiver) {
        if (prop === "prepare") return (sql: string) => (statements++, target.prepare(sql));
        return Reflect.get(target, prop, receiver);
      },
    });
    const isolate = async () => {
      vi.resetModules();
      (await import("../src/lib/storage.js")).initStorage(counting, kv);
      const schema = await import("../src/lib/schema.js");
      statements = 0;
      await schema.ensureSchema();
      return schema;
    };

    const first = await isolate();
    expect(statements).toBeGreaterThan(50); // the full migration, then the fingerprint is stored
    expect(await d1.prepare("SELECT value FROM schema_meta WHERE key = 'schema_hash'").first()).toEqual({ value: first.SCHEMA_HASH });

    await isolate();
    expect(statements).toBeLessThanOrEqual(5); // fingerprint + the two env-dependent checks

    await d1.prepare("UPDATE schema_meta SET value = 'stale' WHERE key = 'schema_hash'").run();
    await isolate();
    expect(statements).toBeGreaterThan(50);
  });
});
