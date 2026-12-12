import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { configDir } from "./paths.ts";

/**
 * App config, `~/.config/tokenhud/config.json`, ported from cc-usage's `config.py`. Every
 * value is checked against its allowed set on load; anything unexpected falls back to its
 * default, so a hand-edited or damaged file never crashes tokenhud.
 *
 * Keys keep cc-usage's snake_case spelling, so a cc-usage user recognises the file.
 */

export const REFRESH_CHOICES: readonly number[] = [2, 5, 10, 30];
export const WINDOW_CHOICES = [
  "today",
  "this_week",
  "this_month",
  "all",
  "1h",
  "5h",
  "24h",
] as const;
export const THEME_CHOICES = ["dark", "light", "high-contrast"] as const;
/** `time_zone` value meaning the system's zone (which honours TZ). */
export const SYSTEM_TIME_ZONE = "system";

export type Window = (typeof WINDOW_CHOICES)[number];
export type Theme = (typeof THEME_CHOICES)[number];

/** A transcript root declared by hand, as in cc-usage's `claude_roots` / `codex_roots`. */
export interface RootEntry {
  path: string;
  label?: string;
  enabled?: boolean;
}

export interface Config {
  refresh_interval: number;
  default_window: Window;
  show_cost: boolean;
  theme: Theme;
  /** The last-selected scope: "all" or an account label (checked against live accounts at runtime). */
  account_scope: string;
  /** "system", or an IANA zone name for calendar periods (today, this week, ...). */
  time_zone: string;
  claude_roots: RootEntry[];
  codex_roots: RootEntry[];
  /** Antigravity CLI data dirs (new in tokenhud; cc-usage had no such provider). */
  agy_roots: RootEntry[];
  /** Root paths (any provider) the user switched off. */
  disabled_roots: string[];
  /**
   * Root identities shown for history only: no limits are fetched for them (an account
   * that now runs on another machine). See ARCHITECTURE.md, "history-only accounts".
   */
  history_only_roots: string[];
  /**
   * Roots (by identity) on one subscription account, linked by hand: each entry lists two
   * or more roots of one provider that share their limits. Wins over auto-detection.
   */
  same_account: string[][];
  /**
   * Root pairs (by identity) never treated as one account, whatever auto-detection finds.
   * A pair here wins over one in `same_account`.
   */
  separate_accounts: string[][];
  /** Whether the TUI may ask GitHub, once a day, if a newer release is out (tokenhud update). */
  update_check: boolean;
}

export function defaultConfig(): Config {
  return {
    refresh_interval: 5,
    default_window: "all",
    show_cost: true,
    theme: "dark",
    account_scope: "all",
    time_zone: SYSTEM_TIME_ZONE,
    claude_roots: [],
    codex_roots: [],
    agy_roots: [],
    disabled_roots: [],
    history_only_roots: [],
    same_account: [],
    separate_accounts: [],
    update_check: true,
  };
}

export function configPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  return join(configDir(env, home), "config.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function oneOf<T>(choices: readonly T[], value: unknown, fallback: T): T {
  return choices.includes(value as T) ? (value as T) : fallback;
}

/**
 * cc-usage's `_sanitize_roots`: keeps entries with a non-empty string `path`. Of the
 * optional fields only well-typed ones survive (a non-empty string `label`, a boolean
 * `enabled`); cc-usage kept the raw object and ignored bad fields when reading it, which
 * reads the same.
 */
function sanitizeRoots(value: unknown): RootEntry[] {
  if (!Array.isArray(value)) return [];
  const out: RootEntry[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.path !== "string" || entry.path === "") continue;
    const root: RootEntry = { path: entry.path };
    if (typeof entry.label === "string" && entry.label !== "") root.label = entry.label;
    if (typeof entry.enabled === "boolean") root.enabled = entry.enabled;
    out.push(root);
  }
  return out;
}

/** Whether `name` is a time zone Intl knows (an IANA id or alias). */
export function isIanaZone(name: string): boolean {
  if (name === "") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/**
 * Lists of root identities: each entry's non-empty strings, without repeats, kept when at
 * least two remain; with `pairs`, only entries of exactly two.
 */
function identityLists(value: unknown, pairs: boolean): string[][] {
  if (!Array.isArray(value)) return [];
  const out: string[][] = [];
  for (const entry of value) {
    const ids = [...new Set(strings(entry).filter((id) => id !== ""))];
    if (pairs ? ids.length === 2 : ids.length >= 2) out.push(ids);
  }
  return out;
}

/** cc-usage's `_validate` over a parsed config object: every bad or missing value becomes its default. */
export function validateConfig(raw: unknown): Config {
  const config = defaultConfig();
  if (!isRecord(raw)) return config;
  config.refresh_interval = oneOf(REFRESH_CHOICES, raw.refresh_interval, 5);
  config.default_window = oneOf(WINDOW_CHOICES, raw.default_window, "all");
  if (typeof raw.show_cost === "boolean") config.show_cost = raw.show_cost;
  config.theme = oneOf(THEME_CHOICES, raw.theme, "dark");
  if (typeof raw.account_scope === "string" && raw.account_scope !== "") {
    config.account_scope = raw.account_scope;
  }
  if (
    typeof raw.time_zone === "string" &&
    (raw.time_zone === SYSTEM_TIME_ZONE || isIanaZone(raw.time_zone))
  ) {
    config.time_zone = raw.time_zone;
  }
  config.claude_roots = sanitizeRoots(raw.claude_roots);
  config.codex_roots = sanitizeRoots(raw.codex_roots);
  config.agy_roots = sanitizeRoots(raw.agy_roots);
  config.disabled_roots = strings(raw.disabled_roots);
  config.history_only_roots = strings(raw.history_only_roots);
  config.same_account = identityLists(raw.same_account, false);
  config.separate_accounts = identityLists(raw.separate_accounts, true);
  if (typeof raw.update_check === "boolean") config.update_check = raw.update_check;
  return config;
}

/** The config at `path`; defaults if it is missing, unreadable or not valid JSON. */
export function loadConfig(path: string = configPath()): Config {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return defaultConfig();
  }
  try {
    return validateConfig(JSON.parse(text));
  } catch {
    return defaultConfig();
  }
}

/**
 * The config at `path`, read again whenever the file changes (one stat per call): for a
 * long-running process that must see edits made elsewhere, such as account links saved by
 * the TUI's settings.
 */
export function liveConfig(path: string = configPath()): () => Config {
  let stamp: string | null = null;
  let config = defaultConfig();
  return () => {
    let now = "";
    try {
      const st = statSync(path);
      now = `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch {
      // missing: the defaults
    }
    if (now !== stamp) {
      stamp = now;
      config = loadConfig(path);
    }
    return config;
  };
}

/**
 * Writes `config` (validated first) atomically: to `config.json.tmp`, then renamed over
 * the file, so a crash never leaves a half-written config.
 */
export function saveConfig(config: Config, path: string = configPath()): void {
  const valid = validateConfig(config);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(valid, null, 2)}\n`, "utf8");
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

// ── cc-usage ─────────────────────────────────────────────────────────────────────

/**
 * cc-usage's own config dir, `$XDG_CONFIG_HOME/cc-usage` else `~/.config/cc-usage`,
 * spelled exactly as cc-usage's `paths.py` (which, unlike tokenhud, takes a relative
 * XDG_CONFIG_HOME as it is). Its files are only ever read.
 */
export function ccUsageDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "cc-usage");
}

/** cc-usage's window choices that tokenhud renamed. */
const CC_USAGE_WINDOWS: Readonly<Record<string, Window>> = { "7d": "this_week" };

/** Each provider's default root (under home) and the env var that adds one, as cc-usage. */
const FIXED_ROOTS = {
  claude_roots: [".claude", "CLAUDE_CONFIG_DIR"],
  codex_roots: [".codex", "CODEX_HOME"],
} as const;

/** Where the cc-usage config being imported was used: its user's home and environment. */
export interface CcUsagePlace {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
}

/**
 * cc-usage listed the default root and the env-var root before its config entries and
 * ignored any entry that resolved to one of them, label and `enabled` included. tokenhud
 * applies such entries (they relabel the account), so importing them would rename
 * accounts cc-usage showed, and stored, under their default label. They are dropped.
 * Paths are compared after `~` expansion and normalisation; symlinks are not followed.
 */
function withoutFixedRoots(
  value: unknown,
  key: keyof typeof FIXED_ROOTS,
  place: CcUsagePlace,
): unknown {
  if (!Array.isArray(value)) return value;
  const expand = (raw: string) =>
    resolve(raw === "~" ? place.home : raw.startsWith("~/") ? join(place.home, raw.slice(2)) : raw);
  const [dir, envVar] = FIXED_ROOTS[key];
  const fixed = new Set([resolve(place.home, dir)]);
  const envDir = place.env[envVar];
  if (envDir) fixed.add(expand(envDir));
  return value.filter(
    (entry) =>
      !(isRecord(entry) && typeof entry.path === "string" && fixed.has(expand(entry.path))),
  );
}

/**
 * tokenhud's config from cc-usage's parsed `config.json`: root labels and paths, disabled
 * roots, theme, show-cost, refresh interval and default window (`7d` becomes
 * `this_week`). The account scope is left at "all": labels can differ between the apps.
 * With `place`, root entries cc-usage ignored there are left out (see withoutFixedRoots).
 */
export function configFromCcUsage(json: unknown, place?: CcUsagePlace): Config {
  if (!isRecord(json)) return defaultConfig();
  const window =
    typeof json.default_window === "string"
      ? (CC_USAGE_WINDOWS[json.default_window] ?? json.default_window)
      : undefined;
  return validateConfig({
    refresh_interval: json.refresh_interval,
    default_window: window,
    show_cost: json.show_cost,
    theme: json.theme,
    claude_roots: place
      ? withoutFixedRoots(json.claude_roots, "claude_roots", place)
      : json.claude_roots,
    codex_roots: place
      ? withoutFixedRoots(json.codex_roots, "codex_roots", place)
      : json.codex_roots,
    disabled_roots: json.disabled_roots,
  });
}

/** The config a run starts with, and whether this run created it from cc-usage's. */
export interface StartupConfig {
  config: Config;
  /** This run found no config of tokenhud's and created it from cc-usage's `config.json`. */
  imported: boolean;
  /** Why the imported config could not be saved (it is still used for this run). */
  saveError: string | null;
}

/**
 * The config tokenhud runs with. tokenhud owns `config.json`: on the first run without
 * one, a cc-usage user's `config.json` is imported once through `configFromCcUsage` (root
 * paths with their labels, disabled roots, theme, show-cost, refresh, window) and saved
 * atomically; after that cc-usage's file is never read again. With neither file the run
 * uses the defaults and writes nothing, so a cc-usage config that appears later is still
 * imported on its first run.
 */
export function ensureConfig(
  path: string = configPath(),
  ccUsageConfig: string = join(ccUsageDir(), "config.json"),
  place: CcUsagePlace = { home: homedir(), env: process.env },
): StartupConfig {
  if (existsSync(path)) return { config: loadConfig(path), imported: false, saveError: null };
  let text: string;
  try {
    text = readFileSync(ccUsageConfig, "utf8");
  } catch {
    return { config: defaultConfig(), imported: false, saveError: null };
  }
  let config: Config;
  try {
    config = configFromCcUsage(JSON.parse(text), place);
  } catch {
    // cc-usage itself runs on its defaults when its file does not parse.
    config = defaultConfig();
  }
  try {
    saveConfig(config, path);
    return { config, imported: true, saveError: null };
  } catch (error) {
    return { config, imported: true, saveError: (error as Error).message };
  }
}
