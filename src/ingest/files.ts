import { type Dirent, readdirSync, type Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * Finding and stat-ing transcripts. `walk` matches cc-usage's `projects.rglob("*.jsonl")`
 * under CPython 3.14: hidden files and directories included, symlinked directories not
 * descended into, names matched case-sensitively, and every entry named `*.jsonl` listed
 * whatever its type (a directory or broken symlink so named is dropped later, when it
 * does not stat as a file).
 *
 * agy's transcripts are SQLite files, `*.db` (src/sources/agy.ts), so both take the suffix
 * to list. An open conversation's newest rows are in its write-ahead log, `<name>.db-wal`,
 * while the `.db` itself stays as it was: a `.db`'s stat counts its log's bytes and takes
 * the later of the two mtimes, so a cursor sees the conversation grow.
 */

export interface Walk {
  files: string[];
  /** Every directory walked, the root included: polled roots watch their mtimes. */
  dirs: string[];
}

/** What Claude's and Codex's transcripts are named. */
export const JSONL_SUFFIX = ".jsonl";
/** What agy's conversations are named. */
export const SQLITE_SUFFIX = ".db";
const WAL_SUFFIX = "-wal";

function matches(name: string, suffix: string): boolean {
  return process.platform === "win32" ? name.toLowerCase().endsWith(suffix) : name.endsWith(suffix);
}

/** Lists `root` recursively; unreadable directories (and a missing root) are skipped. */
export function walk(root: string, suffix: string = JSONL_SUFFIX): Walk {
  const out: Walk = { files: [], dirs: [] };
  const visit = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    out.dirs.push(dir);
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (matches(entry.name, suffix)) out.files.push(path);
      if (entry.isDirectory()) visit(path);
    }
  };
  visit(root);
  return out;
}

/** Lists one directory (not recursively): its entries named `*<suffix>` and subdirectories. */
export function listDir(
  dir: string,
  suffix: string = JSONL_SUFFIX,
): { files: string[]; dirs: string[] } {
  const out = { files: [] as string[], dirs: [] as string[] };
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (matches(entry.name, suffix)) out.files.push(path);
    if (entry.isDirectory()) out.dirs.push(path);
  }
  return out;
}

export interface FileStat {
  dev: string;
  ino: string;
  size: number;
  mtimeMs: number;
  isFile: boolean;
}

function toFileStat(st: Stats): FileStat {
  return {
    dev: String(st.dev),
    ino: String(st.ino),
    size: st.size,
    mtimeMs: st.mtimeMs,
    isFile: st.isFile(),
  };
}

/** Folds a SQLite file's write-ahead log, when it has one, into its stat. */
async function addLog(st: FileStat, path: string): Promise<void> {
  try {
    const log = await stat(`${path}${WAL_SUFFIX}`);
    st.size += log.size;
    st.mtimeMs = Math.max(st.mtimeMs, log.mtimeMs);
  } catch {
    // No log: the conversation is closed and the file holds all of it.
  }
}

/**
 * Stats many paths, `concurrency` at a time. Over WSL's 9P mount, overlapping the round
 * trips cuts a poll's wall time several-fold at the same CPU cost.
 */
export async function statFiles(
  paths: readonly string[],
  concurrency = 16,
): Promise<(FileStat | null)[]> {
  const out: (FileStat | null)[] = new Array(paths.length).fill(null);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < paths.length) {
      const i = next++;
      const path = paths[i] as string;
      try {
        const st = toFileStat(await stat(path));
        if (st.isFile && matches(path, SQLITE_SUFFIX)) await addLog(st, path);
        out[i] = st;
      } catch {
        out[i] = null;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, paths.length) }, worker));
  return out;
}
