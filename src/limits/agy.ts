import { existsSync, statSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import type { Root } from "../sources/roots.ts";
import {
  AgyUnavailable,
  type Capture,
  LimitFetchError,
  normalizeAgyLimits,
  SignedOut,
} from "./capture.ts";
import { findOnPath, RefusedClient, refuseRealClient } from "./clients.ts";

/**
 * Antigravity's current limits, from its own CLI: `agy usage --json` prints each model
 * group's 5-hour and weekly window (what is left of it, and when it resets). agy signs in
 * by itself, with a login it keeps in the OS keyring; tokenhud never touches it.
 *
 * `agy usage` is not light: it starts agy's whole language server (about 3 s) and refreshes
 * its login. So an agy account is asked less often than the others (src/limits/service.ts).
 *
 * agy also checks for its own update once its last check is 15 minutes old, in a process of
 * its own with a console of its own: on Windows that is a terminal window that opens over
 * whatever the person is doing and takes the keyboard from it, for about a second. Asked
 * every 15 minutes, agy would do that on every ask, so tokenhud's runs turn the updater off
 * (AGY_CLI_DISABLE_AUTO_UPDATE, which agy 1.5.30 reads as "true"); agy run by the person
 * still updates itself. WSL hands a Windows program only the variables that WSLENV names,
 * so for the Windows agy started from WSL the variable is named there too.
 *
 * agy has one data dir per OS user and no way to point it elsewhere, so only a root that is
 * some user's own data dir can be asked: the default one, and under WSL a Windows user's,
 * through that user's `agy.exe` (which runs as a Windows program, with the Windows
 * profile). A root declared in config is history only.
 */

const DEFAULT_TIMEOUT_MS = 45_000;
const KILL_WAIT_MS = 3_000;
/** How long an agy that has exited is given to finish its output. */
const DRAIN_MS = 500;
/** Output kept for telling a refused login from another failure; never logged or stored. */
const OUTPUT_LIMIT = 1024 * 1024;

/** How agy words a missing login; from the strings of agy 1.5.29. */
const SIGNED_OUT_TEXT = /not (logged|signed) in|unauthenticated|please sign in|agy login/i;
const WINDOWS_DRIVE = /^\/mnt\/[a-z]\//i;
/** Turns off agy's update check; agy 1.5.30 takes "true" and ignores "1". */
const NO_UPDATE = "AGY_CLI_DISABLE_AUTO_UPDATE";

export interface AgyRun {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface AgyOutput {
  /** The exit code; null when the run was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
}

export type AgyRunner = (run: AgyRun) => Promise<AgyOutput>;

export interface AgyFetchOptions {
  timeoutMs?: number;
  /** The executable; found for the root when absent. */
  executable?: string | null;
  run?: AgyRunner;
  env?: Readonly<Record<string, string | undefined>>;
  /** Where tokenhud runs; this process's platform when absent. */
  platform?: NodeJS.Platform;
  /** Epoch ms. */
  now?: () => number;
  /** Aborting kills agy and ends the fetch at once. */
  signal?: AbortSignal;
}

/** Whether `root` is an OS user's own agy data dir, the only kind `agy usage` speaks for. */
export function agyAskable(root: Pick<Root, "provider" | "source">): boolean {
  return root.provider === "agy" && (root.source === "auto" || root.source === "wsl");
}

/**
 * The `agy` that reports on `root`'s account, or null. For a Windows user's data dir seen
 * from WSL that is the Windows `agy.exe`: on PATH (WSL appends the Windows PATH), else
 * where agy's installer puts it under that user's profile. Natively it is `agy` on PATH,
 * else on Windows the installer's place.
 */
export function agyExecutable(
  root: Pick<Root, "path">,
  which: (name: string) => string | null = findOnPath,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string | null {
  const windowsSide = platform !== "win32" && WINDOWS_DRIVE.test(root.path);
  const names = windowsSide
    ? ["agy.exe"]
    : platform === "win32"
      ? ["agy.exe", "agy.cmd", "agy"]
      : ["agy"];
  for (const name of names) {
    const found = which(name);
    if (found) return found;
  }
  if (!windowsSide && platform !== "win32") return null;
  // <profile>/.gemini/antigravity-cli -> <profile>/AppData/Local/agy/bin/agy.exe
  const path = platform === "win32" ? win32 : posix;
  const profile = path.dirname(path.dirname(root.path));
  const installed = path.join(profile, "AppData", "Local", "agy", "bin", "agy.exe");
  return exists(installed) ? installed : null;
}

/**
 * When the account last did anything here, as a stand-in for a credential file's mtime: agy
 * keeps its login in the OS keyring, so no file says it changed. The `conversations` dir
 * changes when a conversation starts, which a signed-out agy cannot do, so an account found
 * signed out is checked again as soon as it is used. Only stat-ed.
 */
export function agyActivityMtime(dataDir: string): number | null {
  try {
    return statSync(join(dataDir, "conversations")).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * `list` (a WSLENV value: names separated by colons, each with optional /flags) with `name`
 * passed from WSL to Windows programs, whatever the list said of it before.
 */
function wslEnvWith(list: string | undefined, name: string): string {
  const others = (list ?? "").split(":").filter((entry) => {
    return entry !== "" && entry.split("/")[0] !== name;
  });
  return [...others, `${name}/w`].join(":");
}

/** Reads a stream into text, up to `OUTPUT_LIMIT`, until it ends or is cancelled. */
function collect(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => {
    try {
      for (;;) {
        const { done: ended, value } = await reader.read();
        if (ended) return;
        if (text.length < OUTPUT_LIMIT) text += decoder.decode(value, { stream: true });
      }
    } catch {
      // Cancelled, or the pipe broke: what was read so far stands.
    }
  })();
  return { done, text: () => text, cancel: () => void reader.cancel().catch(() => {}) };
}

/**
 * Runs agy and returns what it printed. A run that is killed (the timeout, or the caller's
 * abort) ends at once, and one that has exited is given a moment for its output and no
 * more: agy starts helpers (its updater) that can outlive it holding its pipes, and a fetch
 * must not wait on those.
 */
const defaultRun: AgyRunner = async ({ argv, cwd, env, timeoutMs, signal }) => {
  refuseRealClient(argv[0] as string);
  const proc = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const stdout = collect(proc.stdout);
  const stderr = collect(proc.stderr);
  let onKilled: () => void = () => {};
  const killed = new Promise<null>((resolve) => {
    onKilled = () => resolve(null);
  });
  const kill = () => {
    proc.kill();
    setTimeout(() => proc.kill(9), KILL_WAIT_MS).unref();
    onKilled();
  };
  const timer = setTimeout(kill, timeoutMs);
  signal?.addEventListener("abort", kill, { once: true });
  if (signal?.aborted) kill();
  try {
    const code = await Promise.race([proc.exited, killed]);
    if (code !== null)
      await Promise.race([Promise.all([stdout.done, stderr.done]), Bun.sleep(DRAIN_MS)]);
    return { code, stdout: stdout.text(), stderr: stderr.text() };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", kill);
    stdout.cancel();
    stderr.cancel();
  }
};

/**
 * Fetches and normalises the limits of `root`'s agy account. Throws `AgyUnavailable` when
 * there is no agy to ask, `SignedOut` when agy says it has no login, and `LimitFetchError`
 * for anything else. No message carries any part of what agy printed.
 */
export async function fetchAgyLimits(
  root: Pick<Root, "path">,
  options: AgyFetchOptions = {},
): Promise<Capture> {
  const executable = options.executable === undefined ? agyExecutable(root) : options.executable;
  if (!executable) throw new AgyUnavailable("agy is not installed here");
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.env ?? process.env)) {
    if (value !== undefined) env[name] = value;
  }
  // No update check from tokenhud's runs: its window would take the keyboard (see above).
  env[NO_UPDATE] = "true";
  const windowsFromWsl =
    (options.platform ?? process.platform) !== "win32" && /\.exe$/i.test(executable);
  if (windowsFromWsl) env.WSLENV = wslEnvWith(env.WSLENV, NO_UPDATE);
  let output: AgyOutput;
  try {
    output = await (options.run ?? defaultRun)({
      argv: [executable, "usage", "--json"],
      // A directory the Windows agy can stand in, when it is started from WSL.
      cwd: root.path,
      env,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof RefusedClient) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new AgyUnavailable(
      `agy could not be started (${typeof code === "string" ? code : "error"})`,
    );
  }
  if (output.code === null) throw new LimitFetchError("agy usage timed out");
  let data: unknown = null;
  try {
    data = JSON.parse(output.stdout);
  } catch {
    // Not JSON: an error message, read below only for what kind it is.
  }
  const status =
    typeof data === "object" && data !== null ? Reflect.get(data, "status") : undefined;
  if (output.code === 0 && status === "SUCCESS") {
    return normalizeAgyLimits(data, (options.now ?? Date.now)() / 1000);
  }
  if (SIGNED_OUT_TEXT.test(`${output.stdout}\n${output.stderr}`)) {
    throw new SignedOut("agy is not signed in here");
  }
  throw new LimitFetchError(`agy usage failed (exit ${output.code})`);
}
