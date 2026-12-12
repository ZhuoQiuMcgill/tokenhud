import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ledgerKey } from "../store/key.ts";
import { type FileEntry, KEY_SEP, type ReadStats } from "./claude.ts";

/**
 * Antigravity CLI (`agy`) conversations: one SQLite file per conversation,
 * `<data dir>/conversations/<uuid>.db`, whose rows hold protobuf messages.
 *
 * **The format is not published.** What follows was read off agy 1.5.29's own files, field
 * number by field number, and holds on every row of the conversations it was checked
 * against; a later agy may change it, and then rows stop being counted (never miscounted:
 * a row that does not decode as below is skipped and reported as malformed).
 *
 * - `gen_metadata(idx, data)`: one row per model request. `data`'s field 1 is the request's
 *   metadata; in it, field 4 is its usage and field 19 the model's API id
 *   (`gemini-4-neon`). The usage message: 2 = input tokens that were not a cache hit,
 *   3 = output tokens (thinking included: on every row checked, 3 = 9 + 10, the thinking
 *   and the reply), 4 = cache-write tokens, 5 = cache-read tokens, 7 = the provider's
 *   response id. Field 4 was 0 on every row checked (Gemini caches implicitly and bills no
 *   write), so its meaning rests on the field's position alone: an assumption.
 * - `steps(idx, metadata)`: the conversation's steps. `metadata`'s field 1 is when the step
 *   was made (a protobuf Timestamp: 1 = seconds, 2 = nanos) and field 20's field 3 the
 *   `gen_metadata.idx` of the request that produced it (absent for request 0, as protobuf
 *   leaves out a zero). A request's time is its earliest step's.
 *
 * One request is one usage event, keyed by its response id (which no two requests of the
 * conversations checked share), else by the conversation and the request's index. A
 * request none of whose steps is written yet has no time: it is left for the next read.
 *
 * **Reading never touches agy's files.** The databases are in WAL mode, and an open
 * conversation's newest rows sit in `<name>.db-wal`, not in the `.db`. SQLite can only read
 * such a log by taking locks and writing a `-shm` file beside it, even on a read-only
 * connection, which tokenhud must not do in a provider's directory (and cannot do well
 * across WSL's 9P mount). So each read copies the `.db` and its log into a temp dir, lets
 * SQLite recover the copy there, reads it and deletes it. agy may write while the copy is
 * taken: the pair is copied again when either file changed meanwhile, and a pair that is
 * torn all the same fails to open or to decode, which is an unread file this pass and a
 * read on the next.
 */

/** Prefix of the temp dirs a read copies a conversation into. */
export const AGY_SCRATCH_PREFIX = "tokenhud-agy-";
const WAL_SUFFIX = "-wal";
/** How often a pair that changed while it was copied is copied again. */
const COPY_TRIES = 3;

export interface AgyRead {
  /** Always 0: a conversation is read whole every time it changes. */
  offset: number;
  entries: FileEntry[];
  stats: ReadStats;
}

// ── protobuf ───────────────────────────────────────────────────────────────────────

type Value = number | Uint8Array;

/** A message cut short or with a wire type this reader does not know. */
class Malformed extends Error {}

/**
 * The top-level fields of a protobuf message: number -> values in order. Varints are read
 * as doubles, exact up to 2^53 (token counts and epoch seconds are far below); fixed-width
 * fields are skipped.
 */
export function protoFields(buf: Uint8Array): Map<number, Value[]> {
  const out = new Map<number, Value[]>();
  let i = 0;
  const varint = (): number => {
    let value = 0;
    let scale = 1;
    for (;;) {
      if (i >= buf.length) throw new Malformed("truncated varint");
      const byte = buf[i++] as number;
      value += (byte & 0x7f) * scale;
      if ((byte & 0x80) === 0) return value;
      scale *= 128;
      if (scale > 2 ** 70) throw new Malformed("varint too long");
    }
  };
  while (i < buf.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    let value: Value | null = null;
    if (wire === 0) value = varint();
    else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else if (wire === 2) {
      const length = varint();
      if (i + length > buf.length) throw new Malformed("truncated field");
      value = buf.subarray(i, i + length);
      i += length;
    } else throw new Malformed(`wire type ${wire}`);
    if (i > buf.length) throw new Malformed("truncated field");
    if (value === null) continue;
    const seen = out.get(field);
    if (seen === undefined) out.set(field, [value]);
    else seen.push(value);
  }
  return out;
}

function message(fields: Map<number, Value[]>, field: number): Map<number, Value[]> | null {
  const value = fields.get(field)?.[0];
  return value instanceof Uint8Array ? protoFields(value) : null;
}

function count(fields: Map<number, Value[]>, field: number): number {
  const value = fields.get(field)?.[0];
  return typeof value === "number" && Number.isSafeInteger(value) ? value : 0;
}

const utf8 = new TextDecoder("utf-8", { fatal: false });

function text(fields: Map<number, Value[]>, field: number): string {
  const value = fields.get(field)?.[0];
  return value instanceof Uint8Array ? utf8.decode(value) : "";
}

/** What one `gen_metadata` row says of its request, or null when it carries no usage. */
export interface AgyRequest {
  /** The provider's response id; "" when the row has none. */
  responseId: string;
  model: string;
  inp: number;
  outp: number;
  cr: number;
  cc: number;
}

/** Decodes a `gen_metadata.data` blob. Throws on bytes that are not a protobuf message. */
export function decodeRequest(data: Uint8Array): AgyRequest | null {
  const meta = message(protoFields(data), 1);
  if (meta === null) return null;
  const usage = message(meta, 4);
  if (usage === null) return null;
  return {
    responseId: text(usage, 7),
    model: text(meta, 19),
    inp: count(usage, 2),
    outp: count(usage, 3),
    cr: count(usage, 5),
    cc: count(usage, 4),
  };
}

/** A step's time (epoch ms) and the request it belongs to, from a `steps.metadata` blob. */
export function decodeStep(metadata: Uint8Array): { ts: number; request: number } | null {
  const fields = protoFields(metadata);
  const made = message(fields, 1);
  const origin = message(fields, 20);
  if (made === null || origin === null) return null;
  const seconds = count(made, 1);
  if (seconds <= 0) return null;
  return {
    ts: seconds * 1000 + Math.floor(count(made, 2) / 1_000_000),
    request: count(origin, 3),
  };
}

// ── reading a conversation ─────────────────────────────────────────────────────────

/** The size and mtime of a file, or null when it is not there. */
function stamp(path: string): string | null {
  try {
    const st = statSync(path);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

/**
 * Copies `path` and its write-ahead log into `dir`; returns the copy. Tried again while
 * either file changes under the copy.
 */
function copyPair(path: string, dir: string): string {
  const log = `${path}${WAL_SUFFIX}`;
  const copy = join(dir, "conversation.db");
  for (let attempt = 1; ; attempt++) {
    const before = [stamp(path), stamp(log)];
    rmSync(`${copy}${WAL_SUFFIX}`, { force: true });
    copyFileSync(path, copy);
    if (before[1] !== null) {
      try {
        copyFileSync(log, `${copy}${WAL_SUFFIX}`);
      } catch (error) {
        // Checkpointed and removed since the stat: the file itself now holds its rows.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const after = [stamp(path), stamp(log)];
    const same = before[0] === after[0] && before[1] === after[1];
    if (same || attempt === COPY_TRIES) return copy;
  }
}

/** What Windows says while a file just closed is still held, or its delete still pending. */
const HELD = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);

/**
 * Removes a read's temp dir. On Windows the copy can stay held for a moment after SQLite
 * closes it, and Bun ignores `rmSync`'s `maxRetries`, so this retries for up to a second.
 * A dir that still cannot go is left in the temp dir: the read's result matters more.
 */
function removeScratch(dir: string): void {
  const deadline = performance.now() + 1_000;
  for (let delay = 10; ; delay = Math.min(2 * delay, 200)) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!HELD.has(code) || performance.now() + delay > deadline) return;
      Bun.sleepSync(delay);
    }
  }
}

/** The conversation's id: the file's name without `.db`. */
function conversationId(path: string): string {
  return basename(path).replace(/\.db$/i, "");
}

interface Row {
  idx: number;
  data: Uint8Array | null;
}

/** Reads the conversation at `path`. Throws when it cannot be copied or opened. */
export function readAgyFile(path: string, scratchRoot: string = tmpdir()): AgyRead {
  const stats: ReadStats = {
    bytes: 0,
    lines: 0,
    candidates: 0,
    malformed: 0,
    usageLines: 0,
    unkeyed: 0,
  };
  const dir = mkdtempSync(join(scratchRoot, AGY_SCRATCH_PREFIX));
  let db: Database | null = null;
  try {
    const copy = copyPair(path, dir);
    const log = statSync(`${copy}${WAL_SUFFIX}`, { throwIfNoEntry: false });
    stats.bytes = statSync(copy).size + (log?.size ?? 0);
    // Read-write: recovering the copy's log writes to the copy, which is ours.
    db = new Database(copy, { readwrite: true, create: false });
    const times = new Map<number, number>();
    for (const row of db
      .query<{ metadata: Uint8Array | null }, []>(
        "SELECT metadata FROM steps WHERE metadata IS NOT NULL",
      )
      .iterate()) {
      if (row.metadata === null) continue;
      try {
        const step = decodeStep(row.metadata);
        if (step === null) continue;
        const known = times.get(step.request);
        if (known === undefined || step.ts < known) times.set(step.request, step.ts);
      } catch {
        // A step this reader cannot decode gives its request no time; another may.
      }
    }
    const conversation = conversationId(path);
    const entries: FileEntry[] = [];
    for (const row of db
      .query<Row, []>("SELECT idx, data FROM gen_metadata ORDER BY idx")
      .iterate()) {
      stats.lines++;
      if (row.data === null) continue;
      stats.candidates++;
      let request: AgyRequest | null;
      try {
        request = decodeRequest(row.data);
      } catch {
        stats.malformed++;
        continue;
      }
      if (request === null) {
        stats.malformed++;
        continue;
      }
      stats.usageLines++;
      const material = request.responseId
        ? `a${KEY_SEP}${request.responseId}`
        : `a${KEY_SEP}${conversation}${KEY_SEP}${row.idx}`;
      entries.push({
        key: ledgerKey(material),
        pre: null,
        ts: times.get(Number(row.idx)) ?? null,
        model: request.model,
        post: {
          inp: request.inp,
          outp: request.outp,
          cr: request.cr,
          cc: request.cc,
          e5: null,
          e1: null,
          tier: 0,
        },
      });
    }
    return { offset: 0, entries, stats };
  } finally {
    try {
      db?.close();
    } finally {
      removeScratch(dir);
    }
  }
}
