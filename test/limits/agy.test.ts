// agy's limits: `agy usage --json` (src/limits/agy.ts), its normaliser, which windows are
// the account's, and how the service paces an agy account. No test runs a real agy: the
// runner is injected, or a stub script made under the test temp root.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import {
  type AgyRun,
  agyActivityMtime,
  agyAskable,
  agyExecutable,
  fetchAgyLimits,
} from "../../src/limits/agy.ts";
import { loadLimitsCache } from "../../src/limits/cache.ts";
import {
  AgyUnavailable,
  type Capture,
  LimitFetchError,
  normalizeAgyLimits,
  orderedBuckets,
  parseCapture,
  SignedOut,
  windowMinutes,
} from "../../src/limits/capture.ts";
import { detectLimitEvents } from "../../src/limits/events.ts";
import { agyAccountWide, windowScope } from "../../src/limits/scope.ts";
import { failover, LimitsService, type LimitsServiceOptions } from "../../src/limits/service.ts";
import type { Root } from "../../src/sources/roots.ts";
import { guard } from "../guard.ts";
import { cleanup, fakeRoot, posixOnly, stubExecutable, tempDir } from "./helpers.ts";

guard();

afterEach(cleanup);

const NOW = Date.parse("2026-12-12T06:00:00Z");
const MIN = 60_000;

/** `agy usage --json` as agy 1.5.29 prints it, with made-up numbers. */
const usage = (over: { gemini5h?: object; third?: object[] } = {}) => ({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t73%\t2026-12-17T22:02:16Z\n",
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.75,
              reset_time: "2026-12-17T22:02:16Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.0625,
              reset_time: "2026-12-12T06:19:00Z",
              ...over.gemini5h,
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: over.third ?? [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
            },
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
});

const at = (iso: string) => Date.parse(iso) / 1000;

describe("normalising agy usage", () => {
  test("each group's windows: used is what is not left; the Gemini group's are the account's", () => {
    const capture = normalizeAgyLimits(usage(), NOW / 1000);
    expect(capture).toEqual({
      captured_at: NOW / 1000,
      source: "agy",
      via: "cli",
      rate_limits: {
        "gemini-weekly": {
          label: "WEEKLY",
          used_percentage: 25,
          resets_at: at("2026-12-17T22:02:16Z"),
          window_minutes: 10_080,
        },
        "gemini-5h": {
          label: "5-HOUR",
          used_percentage: 93.75,
          resets_at: at("2026-12-12T06:19:00Z"),
          window_minutes: 300,
        },
        // Never drawn on: no reset time, so not started. 0 %, and a reset that has passed.
        "3p-weekly": {
          label: "CLAUDE/GPT WEEKLY",
          used_percentage: 0,
          resets_at: 0,
          window_minutes: 10_080,
        },
        "3p-5h": {
          label: "CLAUDE/GPT 5-HOUR",
          used_percentage: 0,
          resets_at: 0,
          window_minutes: 300,
        },
      },
    });
    // It survives limits.json, and its windows keep their lengths.
    expect(parseCapture(JSON.parse(JSON.stringify(capture)))).toEqual(capture);
    expect(orderedBuckets(capture).map(([key, b]) => [key, windowMinutes(key, b)])).toEqual([
      ["3p-5h", 300],
      ["3p-weekly", 10_080],
      ["gemini-5h", 300],
      ["gemini-weekly", 10_080],
    ]);
  });

  test("a window in use with no reset time gets the latest reset it could have", () => {
    const capture = normalizeAgyLimits(
      usage({ gemini5h: { remaining_fraction: 0.5, reset_time: undefined } }),
      NOW / 1000,
    );
    expect(capture.rate_limits["gemini-5h"]).toMatchObject({
      used_percentage: 50,
      resets_at: NOW / 1000 + 300 * 60,
    });
  });

  test("more left than the whole is 0 % used; a bucket with no fraction is dropped", () => {
    const capture = normalizeAgyLimits(
      usage({
        gemini5h: { remaining_fraction: 1.2 },
        third: [
          { id: "3p-5h", window: "5h" },
          {
            id: "3p-weekly",
            window: "weekly",
            remaining_fraction: 0.5,
            reset_time: "2026-12-18T00:00:00Z",
          },
        ],
      }),
      NOW / 1000,
    );
    expect(capture.rate_limits["gemini-5h"]?.used_percentage).toBe(0);
    expect(Object.keys(capture.rate_limits)).toEqual(["gemini-weekly", "gemini-5h", "3p-weekly"]);
    expect(capture.rate_limits["3p-weekly"]?.used_percentage).toBe(50);
  });

  test("a window of another length is labelled by it; one of no known length needs a reset", () => {
    const capture = normalizeAgyLimits(
      usage({
        third: [
          {
            id: "3p-daily",
            window: "1d",
            remaining_fraction: 0.9,
            reset_time: "2026-12-13T00:00:00Z",
          },
          { id: "3p-odd", window: "sometimes", remaining_fraction: 0.9 },
          { id: "3p-odd-idle", window: "sometimes", remaining_fraction: 1 },
        ],
      }),
      NOW / 1000,
    );
    expect(capture.rate_limits["3p-daily"]).toMatchObject({
      label: "CLAUDE/GPT 1-DAY",
      window_minutes: 1_440,
    });
    expect(capture.rate_limits["3p-odd"]).toBeUndefined();
    expect(capture.rate_limits["3p-odd-idle"]).toMatchObject({ used_percentage: 0, resets_at: 0 });
  });

  test("anything else is an invalid response, with nothing of it in the message", () => {
    for (const bad of [null, "SECRET", {}, { command: { data: { groups: "SECRET" } } }]) {
      expect(() => normalizeAgyLimits(bad)).toThrow(LimitFetchError);
    }
    const none = { command: { data: { groups: [{ name: "SECRET", buckets: [] }] } } };
    expect(() => normalizeAgyLimits(none)).toThrow("agy returned no usable usage limits");
  });
});

describe("which windows are the account's", () => {
  test("the Gemini group's by their key; another group's are its models' own", () => {
    expect(agyAccountWide("gemini-5h")).toBe(true);
    expect(agyAccountWide("gemini-weekly")).toBe(true);
    expect(agyAccountWide("3p-5h")).toBe(false);
    expect(agyAccountWide("geminiish")).toBe(false);
    expect(windowScope("agy", { kind: "gemini-5h", label: "5-HOUR" })).toBeNull();
    expect(windowScope("agy", { kind: "gemini-weekly", label: "WEEKLY" })).toBeNull();
    expect(windowScope("agy", { kind: "3p-5h", label: "CLAUDE/GPT 5-HOUR" })).toBe("CLAUDE/GPT");
    expect(windowScope("agy", { kind: "3p-weekly", label: "CLAUDE/GPT WEEKLY" })).toBe(
      "CLAUDE/GPT",
    );
    // Another provider's window of that name is not agy's.
    expect(windowScope("claude", { kind: "gemini-5h", label: "5-HOUR" })).toBeNull();
  });

  test("limit events: a full or high window is recorded; one not started decides nothing", () => {
    const capture = normalizeAgyLimits(
      usage({
        gemini5h: { remaining_fraction: 0 },
        third: [
          {
            id: "3p-weekly",
            window: "weekly",
            remaining_fraction: 0.1,
            reset_time: "2026-12-18T00:00:00Z",
          },
          { id: "3p-5h", window: "5h", remaining_fraction: 1 },
        ],
      }),
      NOW / 1000,
    );
    expect(detectLimitEvents(capture, []).insert.map((e) => [e.kind, e.window, e.label])).toEqual([
      ["passed_80", "3p-weekly", "CLAUDE/GPT WEEKLY"],
      ["reached", "gemini-5h", "5-HOUR"],
    ]);
  });
});

describe("the agy to ask", () => {
  const which = (found: Record<string, string>) => (name: string) => found[name] ?? null;

  test("only an OS user's own data dir can be asked", () => {
    expect(agyAskable({ provider: "agy", source: "auto" })).toBe(true);
    expect(agyAskable({ provider: "agy", source: "wsl" })).toBe(true);
    expect(agyAskable({ provider: "agy", source: "config" })).toBe(false);
    expect(agyAskable({ provider: "codex", source: "auto" })).toBe(false);
  });

  test("natively: agy on PATH", () => {
    const root = { path: "/home/someone/.gemini/antigravity-cli" };
    expect(agyExecutable(root, which({ agy: "/usr/bin/agy" }), "linux")).toBe("/usr/bin/agy");
    expect(agyExecutable(root, which({ "agy.exe": "/mnt/c/x/agy.exe" }), "linux")).toBeNull();
    expect(agyExecutable(root, which({}), "darwin", () => true)).toBeNull();
  });

  test("a Windows user's data dir seen from WSL: the Windows agy.exe, on PATH or installed", () => {
    const root = { path: "/mnt/c/Users/someone/.gemini/antigravity-cli" };
    const onPath = which({ agy: "/usr/bin/agy", "agy.exe": "/mnt/c/tools/agy.exe" });
    expect(agyExecutable(root, onPath, "linux")).toBe("/mnt/c/tools/agy.exe");
    const installed = "/mnt/c/Users/someone/AppData/Local/agy/bin/agy.exe";
    // A Linux agy is another account's: never it.
    const linuxOnly = which({ agy: "/usr/bin/agy" });
    expect(agyExecutable(root, linuxOnly, "linux", (p) => p === installed)).toBe(installed);
    expect(agyExecutable(root, linuxOnly, "linux", () => false)).toBeNull();
  });

  test("on Windows: agy.exe on PATH, else where its installer puts it", () => {
    const root = { path: "C:\\Users\\someone\\.gemini\\antigravity-cli" };
    expect(agyExecutable(root, which({ "agy.exe": "C:\\bin\\agy.exe" }), "win32")).toBe(
      "C:\\bin\\agy.exe",
    );
    const seen: string[] = [];
    agyExecutable(root, which({}), "win32", (p) => {
      seen.push(p);
      return false;
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.replaceAll("\\", "/")).toMatch(/\/AppData\/Local\/agy\/bin\/agy\.exe$/);
  });

  test("activity: the conversations dir's mtime, or null when there is none", () => {
    const dir = tempDir();
    expect(agyActivityMtime(dir)).toBeNull();
    mkdirSync(join(dir, "conversations"));
    utimesSync(join(dir, "conversations"), 1_700_000_000, 1_700_000_000);
    expect(agyActivityMtime(dir)).toBe(1_700_000_000_000);
  });
});

describe("fetching", () => {
  const root = { path: "/home/someone/.gemini/antigravity-cli" };
  const runs: AgyRun[] = [];
  const reply = (code: number | null, stdout: string, stderr = "") =>
    ({
      executable: "/fake/agy",
      now: () => NOW,
      run: async (run: AgyRun) => {
        runs.push(run);
        return { code, stdout, stderr };
      },
    }) as const;

  test("runs `agy usage --json` in the data dir and normalises what it prints", async () => {
    runs.length = 0;
    const capture = await fetchAgyLimits(root, {
      ...reply(0, JSON.stringify(usage())),
      env: { PATH: "/bin", GONE: undefined },
    });
    expect(capture.captured_at).toBe(NOW / 1000);
    expect(capture.rate_limits["gemini-5h"]?.used_percentage).toBe(93.75);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      argv: ["/fake/agy", "usage", "--json"],
      cwd: root.path,
    });
    expect(runs[0]?.env).toEqual({ PATH: "/bin", AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
  });

  test("agy's own update check is off, whatever the environment says", async () => {
    runs.length = 0;
    await fetchAgyLimits(root, {
      ...reply(0, JSON.stringify(usage())),
      env: { PATH: "/bin", AGY_CLI_DISABLE_AUTO_UPDATE: "false" },
    });
    expect(runs[0]?.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
  });

  test("the Windows agy started from WSL: WSLENV carries the switch across", async () => {
    const windowsAgy = "/mnt/c/Users/someone/AppData/Local/agy/bin/agy.exe";
    const envOf = async (
      executable: string,
      platform: NodeJS.Platform,
      env: Record<string, string>,
    ) => {
      runs.length = 0;
      await fetchAgyLimits(root, {
        ...reply(0, JSON.stringify(usage())),
        executable,
        platform,
        env,
      });
      return runs[0]?.env;
    };
    expect(await envOf(windowsAgy, "linux", { PATH: "/bin" })).toEqual({
      PATH: "/bin",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      WSLENV: "AGY_CLI_DISABLE_AUTO_UPDATE/w",
    });
    // What the list already names stays; an entry of the switch's own is replaced.
    const listed = await envOf(windowsAgy, "linux", {
      PATH: "/bin",
      WSLENV: "EDITOR:AGY_CLI_DISABLE_AUTO_UPDATE/u:HOME_DIR/p:",
    });
    expect(listed?.WSLENV).toBe("EDITOR:HOME_DIR/p:AGY_CLI_DISABLE_AUTO_UPDATE/w");
    // A native agy reads its environment as it is: nothing for WSL to carry.
    expect(await envOf("/fake/agy", "linux", { PATH: "/bin" })).not.toHaveProperty("WSLENV");
    expect(await envOf("C:\\bin\\agy.exe", "win32", { PATH: "C:\\bin" })).not.toHaveProperty(
      "WSLENV",
    );
  });

  test("no agy, or one that cannot start: unavailable, which holds the account back", async () => {
    const missing = fetchAgyLimits(root, { executable: null });
    await expect(missing).rejects.toBeInstanceOf(AgyUnavailable);
    const broken = fetchAgyLimits(root, {
      executable: "/fake/agy",
      run: async () => {
        throw Object.assign(new Error("spawn"), { code: "ENOENT" });
      },
    });
    await expect(broken).rejects.toThrow("agy could not be started (ENOENT)");
    expect(failover(new AgyUnavailable("x"))).toBe("hold");
  });

  test("agy saying it has no login is SignedOut, on either stream", async () => {
    for (const [stdout, stderr] of [
      ["", "Error: not logged in. Run `agy login`."],
      [JSON.stringify({ status: "ERROR", response: "You are not signed in." }), ""],
      ["rpc error: code = Unauthenticated", ""],
    ] as const) {
      await expect(fetchAgyLimits(root, reply(1, stdout, stderr))).rejects.toBeInstanceOf(
        SignedOut,
      );
    }
  });

  test("any other failure names the exit code and nothing agy printed", async () => {
    const secret = "SECRET-TEXT-FROM-AGY";
    for (const output of [
      reply(1, secret, secret),
      reply(0, secret),
      reply(0, JSON.stringify({ status: "FAILED", response: secret })),
      reply(3, JSON.stringify(usage())),
    ]) {
      const error = await fetchAgyLimits(root, output).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(LimitFetchError);
      expect(error).not.toBeInstanceOf(SignedOut);
      expect((error as Error).message).toMatch(/^agy usage failed \(exit \d\)$/);
      expect((error as Error).message).not.toContain(secret);
    }
    await expect(fetchAgyLimits(root, reply(null, ""))).rejects.toThrow("agy usage timed out");
  });

  test.skipIf(posixOnly)(
    "a real child: its output read, and killed when it runs too long",
    async () => {
      const dir = tempDir();
      const body = JSON.stringify(usage()).replaceAll("'", "");
      const ok = stubExecutable(
        "agy",
        `[ "$1 $2" = "usage --json" ] || exit 9\nprintf '%s' '${body}'`,
      );
      const capture = await fetchAgyLimits({ path: dir }, { executable: ok, now: () => NOW });
      expect(capture.rate_limits["gemini-weekly"]?.used_percentage).toBe(25);
      // Killed at the timeout: the fetch ends then, though the script's own child (the
      // sleep) still holds its pipes for seconds more, as agy's helpers can.
      const hangs = stubExecutable("agy", "sleep 4");
      const t0 = performance.now();
      await expect(
        fetchAgyLimits({ path: dir }, { executable: hangs, timeoutMs: 100 }),
      ).rejects.toThrow("agy usage timed out");
      expect(performance.now() - t0).toBeLessThan(2_000);
      // Exited with its output written, a child still holding the pipes: read all the same.
      const lingers = stubExecutable("agy", `printf '%s' '${body}'\nsleep 4 &`);
      const t1 = performance.now();
      const late = await fetchAgyLimits({ path: dir }, { executable: lingers, now: () => NOW });
      expect(late.rate_limits["gemini-5h"]?.used_percentage).toBe(93.75);
      expect(performance.now() - t1).toBeLessThan(2_000);
    },
  );
});

describe("the service paces an agy account", () => {
  const agyRoot = (over: Partial<Root> = {}) =>
    fakeRoot("agy", "agy", "/home/x/.gemini/antigravity-cli", { source: "auto", ...over });
  const good = (now: number): Capture => normalizeAgyLimits(usage(), now / 1000);

  function harness(roots: Root[], over: Partial<LimitsServiceOptions> = {}) {
    const clock = { now: NOW };
    const calls: string[] = [];
    const state = {
      agy: (async () => good(clock.now)) as (root: Root) => Promise<Capture>,
      mtime: 1 as number | null,
      logs: [] as string[],
    };
    const limitsPath = join(tempDir(), "limits.json");
    const service = new LimitsService({
      limitsPath,
      roots: () => roots,
      fetchAgy: (root) => {
        calls.push(root.label);
        return state.agy(root);
      },
      credentialsMtime: () => state.mtime,
      log: (level, message) => state.logs.push(`${level}: ${message}`),
      now: () => clock.now,
      ...over,
    });
    return { service, clock, calls, state, file: () => loadLimitsCache(limitsPath) };
  }

  test("every 15 minutes on schedule, and its capture is kept", async () => {
    const root = agyRoot();
    const h = harness([root]);
    expect(await h.service.refreshDue()).toBe(5 * MIN);
    expect(h.calls).toEqual(["agy"]);
    expect(h.file().providers[root.identity]?.rate_limits["gemini-5h"]?.used_percentage).toBe(
      93.75,
    );
    expect(h.file().status[root.identity]?.next_at).toBe(NOW + 15 * MIN);
    h.clock.now += 14 * MIN;
    await h.service.refreshDue();
    expect(h.calls).toEqual(["agy"]);
    h.clock.now += 1 * MIN;
    await h.service.refreshDue();
    expect(h.calls).toEqual(["agy", "agy"]);
  });

  test("on demand: at most once per 5 minutes, however stale the caller finds it", async () => {
    const root = agyRoot();
    const h = harness([root]);
    await h.service.refresh(root.identity, 60);
    h.clock.now += 4 * MIN;
    const held = await h.service.refresh(root.identity, 60);
    expect(h.calls).toEqual(["agy"]);
    expect(held).toEqual([{ account: root.identity, fetched: false, error: null }]);
    h.clock.now += 1 * MIN;
    await h.service.refresh(root.identity, 60);
    expect(h.calls).toEqual(["agy", "agy"]);
  });

  test("a root declared in config, or marked history only, is never asked", async () => {
    const h = harness([
      agyRoot({ source: "config", label: "elsewhere" }),
      agyRoot({ historyOnly: true, label: "old" }),
    ]);
    await h.service.refreshDue();
    await h.service.refresh(null, 0);
    expect(h.calls).toEqual([]);
  });

  test("no agy to ask: latched off for the process, with the failure kept", async () => {
    const root = agyRoot();
    const h = harness([root]);
    h.state.agy = async () => {
      throw new AgyUnavailable("agy is not installed here");
    };
    await h.service.refreshDue();
    h.clock.now += 60 * MIN;
    await h.service.refreshDue();
    await h.service.refresh(root.identity, 0);
    expect(h.calls).toEqual(["agy"]);
    expect(h.file().status[root.identity]?.last_error).toBe("agy is not installed here");
    expect(h.state.logs).toEqual([
      "warn: limits: agy: agy is not installed here; not asking agy again",
    ]);
  });

  test("signed out: history only, checked again daily or once a conversation starts", async () => {
    const root = agyRoot();
    const h = harness([root]);
    h.state.agy = async () => {
      throw new SignedOut("agy is not signed in here");
    };
    await h.service.refreshDue();
    expect(h.file().status[root.identity]).toMatchObject({
      signed_in: false,
      history_only: "detected",
    });
    h.clock.now += 60 * MIN;
    await h.service.refreshDue();
    expect(h.calls).toEqual(["agy"]);
    // The data dir's conversations changed: someone is using agy again.
    h.state.mtime = 2;
    h.state.agy = async () => good(h.clock.now);
    await h.service.refreshDue();
    expect(h.calls).toEqual(["agy", "agy"]);
    expect(h.file().status[root.identity]).toMatchObject({ signed_in: true, history_only: null });
  });

  test("a failure backs off, and the last capture stays", async () => {
    const root = agyRoot();
    const h = harness([root]);
    await h.service.refreshDue();
    h.clock.now += 15 * MIN;
    h.state.agy = async () => {
      throw new LimitFetchError("agy usage failed (exit 1)");
    };
    await h.service.refreshDue();
    const file = h.file();
    expect(file.status[root.identity]).toMatchObject({
      errors: 1,
      last_error: "agy usage failed (exit 1)",
      next_at: h.clock.now + 30_000,
    });
    expect(file.providers[root.identity]?.captured_at).toBe(NOW / 1000);
  });
});
