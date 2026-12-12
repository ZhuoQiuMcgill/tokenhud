// Builds made-up agy conversations for tests: a SQLite file with the two tables tokenhud
// reads, whose blobs are protobuf messages encoded here field by field. Nothing in it comes
// from a real conversation: ids are obviously fake.
import { Database } from "bun:sqlite";

function varint(value: number): number[] {
  const out: number[] = [];
  let v = value;
  while (v >= 128) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}

/** A varint field. */
export function num(field: number, value: number): number[] {
  return [...varint(field * 8), ...varint(value)];
}

/** A length-delimited field: a string, or the bytes of a nested message. */
export function bytes(field: number, value: string | number[]): number[] {
  const body = typeof value === "string" ? [...new TextEncoder().encode(value)] : value;
  return [...varint(field * 8 + 2), ...varint(body.length), ...body];
}

export interface FakeRequest {
  /** `gen_metadata.idx`. */
  idx: number;
  /** The provider's response id; left out when undefined. */
  responseId?: string;
  model?: string;
  inp: number;
  outp: number;
  cr?: number;
  cc?: number;
  /** The times (epoch ms) of the steps the request produced; none when empty. */
  steps?: number[];
}

/** A `gen_metadata.data` blob as agy writes it: field 2 first, then the metadata in field 1. */
export function requestBlob(r: FakeRequest): Uint8Array {
  const thinking = Math.floor(r.outp / 3);
  const usage = [
    ...num(1, 1532),
    ...num(2, r.inp),
    ...num(3, r.outp),
    ...(r.cc ? num(4, r.cc) : []),
    ...(r.cr ? num(5, r.cr) : []),
    ...num(6, 24),
    ...(r.responseId === undefined ? [] : bytes(7, r.responseId)),
    ...num(9, thinking),
    ...num(10, r.outp - thinking),
  ];
  const meta = [
    ...num(3, 1532),
    ...bytes(4, usage),
    ...bytes(19, r.model ?? "gemini-4-neon"),
    ...bytes(21, "Gemini 4 Neon (High)"),
  ];
  return new Uint8Array([...bytes(2, "J"), ...bytes(1, meta)]);
}

/** A `steps.metadata` blob: when the step was made, and the request it came from. */
export function stepBlob(ts: number, step: number, request: number): Uint8Array {
  const made = [...num(1, Math.floor(ts / 1000)), ...num(2, (ts % 1000) * 1_000_000)];
  // Protobuf leaves out a zero: request 0's steps carry no field 3.
  const origin = [
    ...bytes(1, "fake-trajectory"),
    ...num(2, step),
    ...(request ? num(3, request) : []),
  ];
  return new Uint8Array([...bytes(1, made), ...num(3, 2), ...bytes(20, origin)]);
}

const SCHEMA = [
  "CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, metadata blob)",
  "CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0)",
];

/** Writes `requests` and their steps through `db`. */
export function insertRequests(db: Database, requests: readonly FakeRequest[]): void {
  const step = db.query("INSERT INTO steps (idx, metadata) VALUES (?1, ?2)");
  const gen = db.query("INSERT INTO gen_metadata (idx, data) VALUES (?1, ?2)");
  let next = Number(
    db.query<{ n: number }, []>("SELECT coalesce(max(idx), -1) + 1 AS n FROM steps").get()?.n ?? 0,
  );
  for (const r of requests) {
    gen.run(r.idx, requestBlob(r));
    for (const ts of r.steps ?? []) {
      step.run(next, stepBlob(ts, next, r.idx));
      next++;
    }
  }
}

/**
 * A conversation at `path`, in WAL mode as agy's are. The connection is returned open, with
 * automatic checkpoints off: what it writes stays in `<path>-wal` until it is closed, as
 * while agy has the conversation open.
 */
export function openConversation(path: string, requests: readonly FakeRequest[] = []): Database {
  const db = new Database(path, { create: true, readwrite: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA wal_autocheckpoint = 0");
  for (const sql of SCHEMA) db.run(sql);
  insertRequests(db, requests);
  return db;
}

/** A closed conversation at `path`: everything in the `.db`, no log beside it. */
export function writeConversation(path: string, requests: readonly FakeRequest[]): void {
  openConversation(path, requests).close();
}
