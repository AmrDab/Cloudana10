/**
 * Self-hosted API (Node runtime, ARTIFACTS_DIR): job artifacts as files, with R2's semantics (missing → null, delete of a
 * missing key is a no-op), safe keys only, atomic writes; the artifacts cron moves finished jobs into it.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fsArtifacts, safeArtifactKey, setArtifactStore } from "../src/lib/artifacts.js";
import { getD1 } from "../src/lib/storage.js";
import { jobMatrices, moveJobArtifacts } from "../src/services/jobs.service.js";

let root: string;
const text = (b: Uint8Array | null) => (b ? new TextDecoder().decode(b) : null);

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true" });
  root = mkdtempSync(path.join(tmpdir(), "cloudana-artifacts-"));
});
afterAll(() => {
  setArtifactStore(null);
  rmSync(root, { recursive: true, force: true });
});

/** Every file under `dir`, relative, with / separators. */
function files(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(path.join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`],
  );
}

describe("fsArtifacts", () => {
  it("puts, reads, overwrites and deletes like R2; a missing key is null", async () => {
    const store = fsArtifacts(root);
    expect(await store.get("jobs/none.json")).toBeNull();
    await store.put("jobs/a.json", '{"n":1}');
    expect(text(await store.get("jobs/a.json"))).toBe('{"n":1}');
    await store.put("jobs/a.json", new TextEncoder().encode('{"n":2}'));
    expect(text(await store.get("jobs/a.json"))).toBe('{"n":2}');
    await store.put("jobs/a.input.json", new Uint8Array([0, 1, 2, 255]));
    expect([...(await store.get("jobs/a.input.json"))!]).toEqual([0, 1, 2, 255]);
    expect(files(root).sort()).toEqual(["jobs/a.input.json", "jobs/a.json"]); // no temporary file left behind
    await store.delete("jobs/a.json");
    expect(await store.get("jobs/a.json")).toBeNull();
    await store.delete("jobs/a.json"); // deleting a missing key is not an error
  });

  it("refuses keys that could leave the directory or are not plain names", async () => {
    const store = fsArtifacts(root);
    for (const key of ["", "../x.json", "jobs/../../x.json", "/etc/passwd", "jobs\\x.json", "C:/x.json", "jobs//x.json", "jobs/.hidden", ".", "jobs/x.json\0", "a/./b"]) {
      expect(safeArtifactKey(key)).toBe(false);
      await expect(store.put(key, "x")).rejects.toThrow(/unsafe artifact key/);
      await expect(store.get(key)).rejects.toThrow(/unsafe artifact key/);
      await expect(store.delete(key)).rejects.toThrow(/unsafe artifact key/);
    }
    expect(safeArtifactKey(`jobs/${crypto.randomUUID()}.input.json`)).toBe(true);
    expect(existsSync(path.join(root, "..", "x.json"))).toBe(false);
  });

  // POSIX rename replaces atomically (the self-hosted servers); Windows refuses to rename over a file another rename holds.
  it.skipIf(process.platform === "win32")("concurrent puts of one key leave one whole body", async () => {
    const store = fsArtifacts(root);
    const bodies = Array.from({ length: 8 }, (_, i) => String(i).repeat(50_000));
    await Promise.all(bodies.map((b) => store.put("jobs/race.json", b)));
    expect(bodies).toContain(text(await store.get("jobs/race.json")));
    expect(files(root).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("the artifacts cron on the Node runtime", () => {
  it("moves a finished job's matrices into the directory and reads them back", async () => {
    const store = fsArtifacts(root);
    setArtifactStore(store);
    const id = `job-${crypto.randomUUID()}`;
    await getD1()
      .prepare(
        "INSERT INTO work_jobs (id, owner, work_type, n, a_json, b_json, price_ucld, public, status, result_json, created_at, completed_at) " +
          "VALUES (?, ?, 'matmul', 2, '[1,2,3,4]', '[5,6,7,8]', 100, 1, 'done', '[19,22,43,50]', ?, ?)",
      )
      .bind(id, "0x" + "a1".repeat(20), Date.now(), Date.now())
      .run();
    expect(await moveJobArtifacts()).toBe(1);
    expect(existsSync(path.join(root, "jobs", `${id}.json`))).toBe(true);
    const row = await getD1().prepare("SELECT * FROM work_jobs WHERE id = ?").bind(id).first<Record<string, any>>();
    expect(row).toMatchObject({ a_json: null, artifact: `jobs/${id}.json` });
    expect(await jobMatrices(row as any)).toEqual({ n: 2, matrixA: [1, 2, 3, 4], matrixB: [5, 6, 7, 8], matrixC: [19, 22, 43, 50] });
  });
});
