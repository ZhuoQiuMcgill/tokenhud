// agy conversations through the engine: a third provider whose transcripts are SQLite files
// in WAL mode, read whole whenever the file or its log changes, and polled, not watched.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { defaultConfig } from "../../src/config.ts";
import type { EngineOptions } from "../../src/ingest/engine.ts";
import { listDir, SQLITE_SUFFIX, statFiles, walk } from "../../src/ingest/files.ts";
import { ledgerKey } from "../../src/store/key.ts";
import { guard } from "../guard.ts";
import {
  insertRequests,
  openConversation,
  stepBlob,
  writeConversation,
} from "../sources/agy-helpers.ts";
import { claudeLine, cleanup, openEngine, storedRows, tempDir } from "./helpers.ts";

guard();

afterEach(cleanup);

const T0 = Date.parse("2026-12-10T22:02:16.000Z");
const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const key = (response: string) => ledgerKey(`a\x1f${response}`);

/** A home with an agy data dir; returns the home and its `conversations` dir. */
function agyHome(): { home: string; conversations: string } {
  const home = join(tempDir(), "home");
  const conversations = join(home, ".gemini", "antigravity-cli", "conversations");
  mkdirSync(conversations, { recursive: true });
  return { home, conversations };
}

function engineFor(home: string, over: Partial<EngineOptions> = {}) {
  return openEngine([], { discover: { home, env: {}, wslUsersDir: null }, ...over });
}

/** Resolves with `probe()`'s first truthy value, checking every 10 ms; rejects after `ms`. */
async function waitFor<T>(probe: () => T | undefined | null | false, ms: number): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out after ${ms} ms`);
    await Bun.sleep(10);
  }
}

describe("finding and stat-ing conversations", () => {
  test("a .db's stat counts its write-ahead log; other files' stats are their own", async () => {
    const { conversations } = agyHome();
    const open = join(conversations, `${ID(1)}.db`);
    const closed = join(conversations, `${ID(2)}.db`);
    writeConversation(closed, [{ idx: 0, responseId: "fake-closed", inp: 1, outp: 1 }]);
    const db = openConversation(open, [{ idx: 0, responseId: "fake-open", inp: 1, outp: 1 }]);
    try {
      const log = `${open}-wal`;
      const [openStat, closedStat, logStat] = await statFiles([open, closed, log]);
      expect(openStat?.size).toBe(statSync(open).size + statSync(log).size);
      expect(openStat?.mtimeMs).toBe(Math.max(statSync(open).mtimeMs, statSync(log).mtimeMs));
      expect(closedStat?.size).toBe(statSync(closed).size);
      expect(logStat?.size).toBe(statSync(log).size);
      // More rows: the .db stays as it was, and the stat still moves.
      const own = statSync(open).size;
      insertRequests(db, [{ idx: 1, responseId: "fake-open-1", inp: 1, outp: 1 }]);
      const [later] = await statFiles([open]);
      expect(statSync(open).size).toBe(own);
      expect(later?.size).toBeGreaterThan(openStat?.size ?? 0);
    } finally {
      db.close();
    }
  });

  test("the suffix says what is listed: *.db for agy, never its -wal or -shm", () => {
    const { conversations } = agyHome();
    const db = openConversation(join(conversations, `${ID(1)}.db`));
    try {
      const names = (paths: string[]) => paths.map((p) => p.slice(conversations.length + 1));
      expect(names(walk(conversations, SQLITE_SUFFIX).files)).toEqual([`${ID(1)}.db`]);
      expect(names(listDir(conversations, SQLITE_SUFFIX).files)).toEqual([`${ID(1)}.db`]);
      expect(walk(conversations).files).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("a full pass over an agy account", () => {
  test("every request becomes a row of the account `agy`, beside the other providers'", async () => {
    const { home, conversations } = agyHome();
    writeConversation(join(conversations, `${ID(1)}.db`), [
      { idx: 0, responseId: "fake-a0", inp: 10_837, outp: 179, steps: [T0] },
      { idx: 1, responseId: "fake-a1", inp: 2_628, outp: 341, cr: 52_368, steps: [T0 + 60_000] },
    ]);
    writeConversation(join(conversations, `${ID(2)}.db`), [
      { idx: 0, responseId: "fake-b0", model: "gemini-4-carbon", inp: 5, outp: 6, steps: [T0 + 1] },
    ]);
    const projects = join(home, ".claude", "projects", "proj");
    mkdirSync(projects, { recursive: true });
    await Bun.write(join(projects, "s.jsonl"), claudeLine("1", "1", 100));
    const engine = engineFor(home);
    const report = await engine.fullPass();
    expect(report?.roots.map((r) => [r.provider, r.label, r.files, r.read, r.records])).toEqual([
      ["claude", "personal", 1, 1, 1],
      ["agy", "agy", 2, 2, 3],
    ]);
    const rows = storedRows(engine.store);
    expect(rows.get(key("fake-a1"))).toMatchObject({
      label: "agy",
      model: "gemini-4-neon",
      ts: T0 + 60_000,
      inp: 2_628,
      outp: 341,
      cr: 52_368,
      cc: 0,
      e5: null,
      e1: null,
      tier: 0,
    });
    expect(rows.get(key("fake-b0"))).toMatchObject({ label: "agy", model: "gemini-4-carbon" });
    const agy = [...engine.store.accounts().values()].find((a) => a.provider === "agy");
    expect(agy).toMatchObject({
      label: "agy",
      identity: engine.roots.find((r) => r.provider === "agy")?.identity,
    });
    // Nothing changed: nothing is read again.
    const again = await engine.fullPass();
    expect(again?.roots.map((r) => [r.provider, r.read])).toEqual([
      ["claude", 0],
      ["agy", 0],
    ]);
    expect(again?.event).toBeNull();
  });

  test("an open conversation: rows in its log are read, and new ones as the log grows", async () => {
    const { home, conversations } = agyHome();
    const path = join(conversations, `${ID(1)}.db`);
    const db = openConversation(path, [
      { idx: 0, responseId: "fake-0", inp: 1, outp: 2, steps: [T0] },
    ]);
    try {
      const engine = engineFor(home);
      await engine.fullPass();
      expect([...storedRows(engine.store).keys()]).toEqual([key("fake-0")]);
      const size = statSync(path).size;
      insertRequests(db, [{ idx: 1, responseId: "fake-1", inp: 3, outp: 4, steps: [T0 + 5_000] }]);
      // Only the log grew.
      expect(statSync(path).size).toBe(size);
      const report = await engine.fullPass();
      expect(report?.roots.find((r) => r.provider === "agy")).toMatchObject({
        read: 1,
        records: 2,
        inserted: 1,
        changed: 0,
      });
      expect(report?.event).toMatchObject({ fromTs: T0 + 5_000, toTs: T0 + 5_000 });
    } finally {
      db.close();
    }
  });

  test("a request waits for its first step, and is stored once that is written", async () => {
    const { home, conversations } = agyHome();
    const path = join(conversations, `${ID(1)}.db`);
    const db = openConversation(path, [{ idx: 0, responseId: "fake-0", inp: 1, outp: 2 }]);
    try {
      const engine = engineFor(home);
      await engine.fullPass();
      expect(storedRows(engine.store).size).toBe(0);
      db.query("INSERT INTO steps (idx, metadata) VALUES (0, ?1)").run(stepBlob(T0, 0, 0));
      await engine.fullPass();
      expect(storedRows(engine.store).get(key("fake-0"))).toMatchObject({ ts: T0, inp: 1 });
    } finally {
      db.close();
    }
  });

  test("a file that is not a conversation is an unread file, and the rest are stored", async () => {
    const { home, conversations } = agyHome();
    writeConversation(join(conversations, `${ID(1)}.db`), [
      { idx: 0, responseId: "fake-0", inp: 1, outp: 2, steps: [T0] },
    ]);
    await Bun.write(join(conversations, "junk.db"), "not a database, just text\n");
    const logs: string[] = [];
    const engine = engineFor(home, { log: (level, message) => logs.push(`${level}: ${message}`) });
    const report = await engine.fullPass();
    expect(report?.roots.find((r) => r.provider === "agy")).toMatchObject({
      files: 2,
      read: 1,
      errors: 1,
    });
    expect(storedRows(engine.store).size).toBe(1);
    expect(logs.filter((l) => l.includes("could not be read"))).toHaveLength(1);
  });

  test("a deleted conversation's usage stays", async () => {
    const { home, conversations } = agyHome();
    const path = join(conversations, `${ID(1)}.db`);
    writeConversation(path, [{ idx: 0, responseId: "fake-0", inp: 1, outp: 2, steps: [T0] }]);
    const engine = engineFor(home);
    await engine.fullPass();
    rmSync(path);
    await engine.fullPass();
    expect(storedRows(engine.store).size).toBe(1);
  });
});

describe("live", () => {
  test("an agy root is polled: a growing conversation is stored without a sweep", async () => {
    const { home, conversations } = agyHome();
    const path = join(conversations, `${ID(1)}.db`);
    const db = openConversation(path, [
      { idx: 0, responseId: "fake-0", inp: 1, outp: 2, steps: [Date.now()] },
    ]);
    try {
      const engine = engineFor(home, { timing: { pollMs: 30, fastPollMs: 20, agyRereadMs: 0 } });
      await engine.startLive();
      expect(storedRows(engine.store).size).toBe(1);
      insertRequests(db, [{ idx: 1, responseId: "fake-1", inp: 3, outp: 4, steps: [Date.now()] }]);
      await waitFor(() => storedRows(engine.store).has(key("fake-1")), 5_000);
      // A conversation started after the last sweep is found by its directory's change.
      const second = openConversation(join(conversations, `${ID(2)}.db`), [
        { idx: 0, responseId: "fake-second", inp: 5, outp: 6, steps: [Date.now()] },
      ]);
      try {
        await waitFor(() => storedRows(engine.store).has(key("fake-second")), 5_000);
      } finally {
        second.close();
      }
    } finally {
      db.close();
    }
  });

  test("a conversation that keeps changing is read again only after the re-read gap", async () => {
    const { home, conversations } = agyHome();
    const path = join(conversations, `${ID(1)}.db`);
    const db = openConversation(path, [
      { idx: 0, responseId: "fake-0", inp: 1, outp: 2, steps: [Date.now()] },
    ]);
    try {
      let passes = 0;
      const engine = engineFor(home, {
        timing: { pollMs: 20, fastPollMs: 20, agyRereadMs: 600 },
        onPass: () => passes++,
      });
      await engine.startLive();
      insertRequests(db, [{ idx: 1, responseId: "fake-1", inp: 3, outp: 4, steps: [Date.now()] }]);
      await waitFor(() => storedRows(engine.store).has(key("fake-1")), 5_000);
      const read = performance.now();
      const before = passes;
      insertRequests(db, [{ idx: 2, responseId: "fake-2", inp: 5, outp: 6, steps: [Date.now()] }]);
      await Bun.sleep(250);
      // Many polls saw the change; none read the conversation again yet.
      expect(passes).toBe(before);
      expect(storedRows(engine.store).has(key("fake-2"))).toBe(false);
      await waitFor(() => storedRows(engine.store).has(key("fake-2")), 5_000);
      expect(performance.now() - read).toBeGreaterThanOrEqual(500);
    } finally {
      db.close();
    }
  });
});

test("an agy_roots entry adds a data dir kept elsewhere", async () => {
  const base = tempDir();
  const copied = join(base, "copied");
  mkdirSync(join(copied, "conversations"), { recursive: true });
  writeConversation(join(copied, "conversations", `${ID(1)}.db`), [
    { idx: 0, responseId: "fake-0", inp: 1, outp: 2, steps: [T0] },
  ]);
  const engine = openEngine([], {
    config: { ...defaultConfig(), agy_roots: [{ path: copied, label: "old-laptop" }] },
  });
  await engine.fullPass();
  expect(storedRows(engine.store).get(key("fake-0"))).toMatchObject({ label: "old-laptop" });
});
