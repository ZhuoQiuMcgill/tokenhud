// agy conversations: SQLite files of protobuf rows (src/sources/agy.ts). The fixtures are
// built here, field by field, the way agy 1.5.29's own files were found to be laid out.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_SCRATCH_PREFIX,
  decodeRequest,
  decodeStep,
  protoFields,
  readAgyFile,
} from "../../src/sources/agy.ts";
import { ledgerKey } from "../../src/store/key.ts";
import { guard } from "../guard.ts";
import { removeTempDir } from "../temp.ts";
import {
  bytes,
  insertRequests,
  num,
  openConversation,
  requestBlob,
  stepBlob,
  writeConversation,
} from "./agy-helpers.ts";

guard();

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) removeTempDir(dir);
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokenhud-agy-test-"));
  made.push(dir);
  return dir;
}

const T0 = Date.parse("2026-12-10T22:02:16.172Z");
const ID = "00000000-0000-4000-8000-000000000001";

/** A fingerprint of every file in `dir`: its name and its bytes. */
function fingerprint(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [
        name,
        createHash("sha256")
          .update(readFileSync(join(dir, name)))
          .digest("hex"),
      ]),
  );
}

describe("protobuf", () => {
  test("fields by number, in order: varints, nested messages, fixed-width ones skipped", () => {
    const message = new Uint8Array([
      ...num(1, 300),
      ...bytes(2, "hi"),
      // A 64-bit and a 32-bit fixed field (wire types 1 and 5), which nothing reads.
      ...[3 * 8 + 1, 1, 2, 3, 4, 5, 6, 7, 8],
      ...[4 * 8 + 5, 1, 2, 3, 4],
      ...num(1, 7),
      ...num(5, 2 ** 40),
    ]);
    const fields = protoFields(message);
    expect(fields.get(1)).toEqual([300, 7]);
    expect(new TextDecoder().decode(fields.get(2)?.[0] as Uint8Array)).toBe("hi");
    expect(fields.has(3)).toBe(false);
    expect(fields.has(4)).toBe(false);
    expect(fields.get(5)).toEqual([2 ** 40]);
  });

  test("bytes that are not a message throw: a cut field, a cut varint, a group", () => {
    expect(() => protoFields(new Uint8Array([...bytes(2, "hello")].slice(0, 4)))).toThrow();
    expect(() => protoFields(new Uint8Array([8, 0x80]))).toThrow();
    expect(() => protoFields(new Uint8Array([1 * 8 + 3]))).toThrow();
  });

  test("a request: its usage, its model and its response id", () => {
    const blob = requestBlob({
      idx: 3,
      responseId: "fake-response-3",
      model: "gemini-4-carbon",
      inp: 2_267,
      outp: 623,
      cr: 55_338,
    });
    expect(decodeRequest(blob)).toEqual({
      responseId: "fake-response-3",
      model: "gemini-4-carbon",
      inp: 2_267,
      outp: 623,
      cr: 55_338,
      cc: 0,
    });
    // Cache writes are field 4, which the rows checked never set.
    expect(decodeRequest(requestBlob({ idx: 0, inp: 1, outp: 2, cc: 9 }))?.cc).toBe(9);
    // A row with no usage message says nothing of a request.
    expect(decodeRequest(new Uint8Array([...bytes(1, bytes(19, "gemini-4-neon"))]))).toBeNull();
    expect(decodeRequest(new Uint8Array([...bytes(2, "J")]))).toBeNull();
  });

  test("a step: its time to the millisecond and its request, 0 when the field is absent", () => {
    expect(decodeStep(stepBlob(T0, 5, 2))).toEqual({ ts: T0, request: 2 });
    expect(decodeStep(stepBlob(T0 + 1, 0, 0))).toEqual({ ts: T0 + 1, request: 0 });
    // No time, or no origin: not a step of a request.
    expect(decodeStep(new Uint8Array([...num(3, 2)]))).toBeNull();
    expect(decodeStep(new Uint8Array([...bytes(1, num(1, 100))]))).toBeNull();
  });
});

describe("reading a conversation", () => {
  test("one event per request: its counts, model, earliest step's time and key", () => {
    const dir = tempDir();
    const path = join(dir, `${ID}.db`);
    writeConversation(path, [
      { idx: 0, responseId: "fake-response-0", inp: 10_837, outp: 179, steps: [T0 + 500, T0] },
      {
        idx: 1,
        responseId: "fake-response-1",
        model: "gemini-4-hydrogen",
        inp: 2_628,
        outp: 341,
        cr: 52_368,
        steps: [T0 + 60_000, T0 + 61_000],
      },
    ]);
    const read = readAgyFile(path);
    expect(read.offset).toBe(0);
    expect(read.entries).toEqual([
      {
        key: ledgerKey("a\x1ffake-response-0"),
        pre: null,
        ts: T0,
        model: "gemini-4-neon",
        post: { inp: 10_837, outp: 179, cr: 0, cc: 0, e5: null, e1: null, tier: 0 },
      },
      {
        key: ledgerKey("a\x1ffake-response-1"),
        pre: null,
        ts: T0 + 60_000,
        model: "gemini-4-hydrogen",
        post: { inp: 2_628, outp: 341, cr: 52_368, cc: 0, e5: null, e1: null, tier: 0 },
      },
    ]);
    expect(read.stats).toMatchObject({ lines: 2, candidates: 2, usageLines: 2, malformed: 0 });
    expect(read.stats.bytes).toBeGreaterThan(0);
  });

  test("a request with no response id is keyed by its conversation and index", () => {
    const dir = tempDir();
    const path = join(dir, `${ID}.db`);
    writeConversation(path, [{ idx: 4, inp: 1, outp: 2, steps: [T0] }]);
    expect(readAgyFile(path).entries.map((e) => e.key)).toEqual([ledgerKey(`a\x1f${ID}\x1f4`)]);
  });

  test("a request none of whose steps is written yet has no time: it waits for the next read", () => {
    const dir = tempDir();
    const path = join(dir, `${ID}.db`);
    writeConversation(path, [
      { idx: 0, responseId: "fake-response-0", inp: 1, outp: 2, steps: [T0] },
      { idx: 1, responseId: "fake-response-1", inp: 3, outp: 4 },
    ]);
    expect(readAgyFile(path).entries.map((e) => e.ts)).toEqual([T0, null]);
  });

  test("rows that do not decode are skipped and counted, never guessed", () => {
    const dir = tempDir();
    const path = join(dir, `${ID}.db`);
    const db = openConversation(path, [
      { idx: 0, responseId: "fake-response-0", inp: 5, outp: 6, steps: [T0] },
    ]);
    const gen = db.query("INSERT INTO gen_metadata (idx, data) VALUES (?1, ?2)");
    gen.run(1, new Uint8Array([0xff, 0xff, 0xff]));
    gen.run(2, new Uint8Array([...bytes(2, "J")]));
    gen.run(3, null);
    db.query("INSERT INTO steps (idx, metadata) VALUES (90, ?1)").run(new Uint8Array([0xff]));
    db.close();
    const read = readAgyFile(path);
    expect(read.entries.map((e) => e.key)).toEqual([ledgerKey("a\x1ffake-response-0")]);
    expect(read.stats).toMatchObject({ lines: 4, candidates: 3, usageLines: 1, malformed: 2 });
  });

  test("an open conversation: the rows still in its write-ahead log are read", () => {
    const dir = tempDir();
    const path = join(dir, `${ID}.db`);
    const db = openConversation(path, [
      { idx: 0, responseId: "fake-response-0", inp: 5, outp: 6, steps: [T0] },
    ]);
    try {
      // The log holds everything so far; the .db itself has no table yet.
      expect(readdirSync(dir)).toContain(`${ID}.db-wal`);
      expect(readAgyFile(path).entries).toHaveLength(1);
      insertRequests(db, [
        { idx: 1, responseId: "fake-response-1", inp: 7, outp: 8, steps: [T0 + 1_000] },
      ]);
      expect(readAgyFile(path).entries.map((e) => [e.ts, e.post?.inp])).toEqual([
        [T0, 5],
        [T0 + 1_000, 7],
      ]);
    } finally {
      db.close();
    }
    // Closed: checkpointed into the .db, and read the same.
    expect(readAgyFile(path).entries).toHaveLength(2);
  });

  test("reading changes nothing beside the conversation and leaves no temp dir", () => {
    const dir = tempDir();
    const scratch = tempDir();
    const open = join(dir, `${ID}.db`);
    const closed = join(dir, "00000000-0000-4000-8000-000000000002.db");
    writeConversation(closed, [
      { idx: 0, responseId: "fake-closed", inp: 1, outp: 1, steps: [T0] },
    ]);
    const db = openConversation(open, [
      { idx: 0, responseId: "fake-open", inp: 2, outp: 2, steps: [T0] },
    ]);
    try {
      const before = fingerprint(dir);
      expect(readAgyFile(open, scratch).entries).toHaveLength(1);
      expect(readAgyFile(closed, scratch).entries).toHaveLength(1);
      // No -shm or -wal made for the closed one, and not a byte of any file changed.
      expect(fingerprint(dir)).toEqual(before);
      expect(readdirSync(scratch).filter((n) => n.startsWith(AGY_SCRATCH_PREFIX))).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a file that is missing, or is not a database, throws and leaves no temp dir", () => {
    const dir = tempDir();
    const scratch = tempDir();
    expect(() => readAgyFile(join(dir, "nope.db"), scratch)).toThrow();
    const junk = join(dir, "junk.db");
    writeFileSync(junk, "this is not a SQLite file, only some text of about that length\n");
    expect(() => readAgyFile(junk, scratch)).toThrow();
    expect(readdirSync(scratch)).toEqual([]);
  });
});
