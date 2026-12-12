// The Overview's view model ("limits first", T11): a limits card per enabled account (one per
// subscription account, for roots that share one: T16), the MCP agents, spend, activity and
// top models over 5 h / 24 h / 7 d, and the week's limit events. Computed in the view-model
// Worker (and by `--once`), never on the UI thread.

import {
  isWeekly,
  projectAtReset,
  roughly,
  type SpendSource,
  spendFromQueries,
} from "../../limits/derive.ts";
import { dedupeEvents } from "../../limits/events.ts";
import type { AccountLimits, LimitWindow } from "../../limits/index.ts";
import { windowScope } from "../../mcp/decide.ts";
import type { Range } from "../../query/types.ts";
import type { Zone } from "../../query/tz.ts";
import { modelName } from "../format.ts";
import {
  ALL_TIME,
  amount,
  type ComputeContext,
  type Computed,
  ROLLING_REFRESH_MS,
  scoped,
  sharedGroups,
} from "./compute.ts";
import type {
  AccountInfo,
  ActivitySeries,
  ActivityWindow,
  Amount,
  LimitCard,
  LimitMeter,
  OverviewEvent,
  OverviewVM,
  SpendColumn,
  TopModel,
  TopModels,
  Verdict,
} from "./types.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Each chart's span and finest bucket. The view sums neighbouring buckets into the largest
 * whole number of columns that fits (15 min on a 105-column screen, 20 min at 80) and
 * spreads them over the chart's width, so the finest bucket is the one that divides into
 * the most useful sizes.
 */
export const ACTIVITY: Readonly<Record<ActivityWindow, { span: number; bucket: number }>> = {
  "5h": { span: 5 * HOUR, bucket: MINUTE },
  "24h": { span: DAY, bucket: 5 * MINUTE },
  "7d": { span: 7 * DAY, bucket: HOUR },
};
/** The limit windows a card shows, by length: 5 hours and a week. */
const FIVE_HOURS_S = 5 * 3600;
const WEEK_S = 7 * 24 * 3600;
const TOP_MODELS = 5;
const EVENT_SPAN = 7 * DAY;
/**
 * A weekly window projected to end at or above this share, without reaching 100 %, is
 * called out as "week ends ~N%" rather than "safe until reset", and an idle card names a
 * window this full. It is the threshold of T8's `passed_80` event.
 */
export const WEEK_WARNING = 0.8;

/** A chart's range: whole buckets, the last one holding now. */
export function activityRange(now: number, window: ActivityWindow): Range {
  const { span, bucket } = ACTIVITY[window];
  const to = (Math.floor(now / bucket) + 1) * bucket;
  return { from: to - span, to };
}

function series(ctx: ComputeContext, window: ActivityWindow): ActivitySeries {
  const range = activityRange(ctx.now, window);
  const { span, bucket } = ACTIVITY[window];
  const activity = ctx.q.activity({ range, buckets: span / bucket, ...scoped(ctx) });
  return {
    from: range.from,
    bucketMs: bucket,
    cost: activity.buckets.map((b) => b.cost),
    tokens: activity.buckets.map((b) => b.tokens),
  };
}

/**
 * What the pace means for the account-wide windows (`Verdict`), in this order: a window at
 * 100 % now; the earliest projected to reach it; a weekly window projected to end at
 * `WEEK_WARNING` or more; no spend in the last 30 minutes (naming the fullest window when
 * one is at `WEEK_WARNING` or more, so a nearly full week never reads as fine); every
 * projection lasting to its reset; else too little data to say. All but the first are
 * T8's estimates, each window's at its own pace (T18): with a weekly window's average
 * pace, a quiet half hour no longer hides where the week is heading, so its projections
 * come before `idle`. Also the window the verdict is about, whose pace the card shows.
 */
function verdict(
  windows: readonly LimitWindow[],
  limits: AccountLimits,
  accts: readonly number[],
  spent: (from: number, to: number) => number,
  now: number,
  zone: Zone,
): { verdict: Verdict; window: LimitWindow | null } {
  const full = windows.filter((w) => w.utilization >= 1 && w.resets_at > now);
  // Work resumes only once every full window has reset.
  if (full.length > 0) {
    const until = Math.max(...full.map((w) => w.resets_at));
    return { verdict: { kind: "full", until }, window: null };
  }
  let first: { at: number; window: LimitWindow } | null = null;
  for (const w of windows) {
    const at = w.projected_exhaustion_at;
    if (typeof at === "number" && (first === null || at < first.at)) first = { at, window: w };
  }
  if (first !== null) {
    const { at, window } = first;
    const rough = isWeekly(window.window_s === null ? null : window.window_s * 1000)
      ? roughly(at, now, (t) => zone.offset(t))
      : null;
    return { verdict: { kind: "hits", at, rough }, window };
  }
  const week = windows.find((w) => w.window_s === WEEK_S);
  if (week?.pace_cost_per_h != null && accts.length > 0 && limits.as_of !== null) {
    const end = projectAtReset({
      utilization: week.utilization,
      capturedAt: limits.as_of,
      resetsAt: week.resets_at,
      windowMs: WEEK_S * 1000,
      costPerHour: week.pace_cost_per_h,
      now,
      spent,
    });
    if (end !== null && end >= WEEK_WARNING) {
      return { verdict: { kind: "week", utilization: end }, window: week };
    }
  }
  if (!((limits.pace?.cost_per_h ?? 0) > 0)) {
    let high: LimitWindow | null = null;
    for (const w of windows) {
      const shown = w.window_s === FIVE_HOURS_S || w.window_s === WEEK_S;
      if (!shown || w.resets_at <= now || w.utilization < WEEK_WARNING) continue;
      if (high === null || w.utilization > high.utilization) high = w;
    }
    const named =
      high === null
        ? null
        : {
            window: high.window_s === WEEK_S ? ("week" as const) : ("5h" as const),
            utilization: high.utilization,
          };
    return { verdict: { kind: "idle", high: named }, window: null };
  }
  if (windows.some((w) => w.projected_exhaustion_at === "safe")) {
    return { verdict: { kind: "safe" }, window: null };
  }
  return { verdict: { kind: "unknown" }, window: null };
}

/**
 * A card for an account: a root's, or one for every root on a subscription account they
 * share (`limits.group`), titled with their labels joined by " + ".
 */
export function limitCard(
  limits: AccountLimits,
  byIdentity: ReadonlyMap<string, AccountInfo>,
  spend: SpendSource,
  now: number,
  zone: Zone,
): LimitCard {
  // The verdict reads account-wide windows only: a model's own weekly limit binds that
  // model alone (T9). The card shows those too, each on its own row.
  const signedIn = limits.account.signed_in ? limits.windows : [];
  const windows = signedIn.filter((w) => windowScope(limits.account.provider, w) === null);
  const meterOf = (w: LimitWindow): LimitMeter => ({
    utilization: w.utilization,
    resetsAt: w.resets_at,
  });
  const meter = (seconds: number): LimitMeter | null => {
    const w = windows.find((x) => x.window_s === seconds);
    return w === undefined ? null : meterOf(w);
  };
  const scoped = signedIn.flatMap((w) => {
    const scope = windowScope(limits.account.provider, w);
    return scope === null ? [] : [{ scope: scope.toLowerCase(), window: w }];
  });
  // A scope with several windows (agy's other model group has a 5-hour and a weekly one)
  // names each by its first model and its length: "claude 5h", "claude wk".
  const shared = (scope: string) => scoped.filter((s) => s.scope === scope).length > 1;
  const span = (w: LimitWindow) =>
    w.window_s === FIVE_HOURS_S ? "5h" : w.window_s === WEEK_S ? "wk" : w.label.toLowerCase();
  const models = scoped.map(({ scope, window }) => ({
    name: shared(scope) ? `${scope.split("/")[0]} ${span(window)}` : scope,
    meter: meterOf(window),
  }));
  const members = limits.group?.members ?? [{ id: limits.account.id, label: limits.account.label }];
  const stored = members.map((m) => byIdentity.get(m.id));
  const accts = stored.flatMap((a) => (a === undefined ? [] : [a.id]));
  const spent = (from: number, to: number) => spend.cost(accts, from, to);
  const judged = verdict(windows, limits, accts, spent, now, zone);
  // The pace the verdict comes from: its window's, else the last 30 minutes.
  const w = judged.window;
  const pace =
    w?.pace_basis != null
      ? { cost: w.pace_cost_per_h ?? 0, tokens: w.pace_tokens_per_h ?? 0, basis: w.pace_basis }
      : {
          cost: limits.pace?.cost_per_h ?? 0,
          tokens: limits.pace?.tokens_per_h ?? 0,
          basis: "30m" as const,
        };
  return {
    account: accts[0] ?? null,
    // The labels every other view shows (a configured one, else the store's).
    label: members.map((m, i) => stored[i]?.label ?? m.label).join(" + "),
    provider: limits.account.provider,
    signedIn: limits.account.signed_in,
    fiveHour: meter(FIVE_HOURS_S),
    week: meter(WEEK_S),
    models,
    pace,
    verdict: judged.verdict,
    capturedAt: limits.as_of,
  };
}

/**
 * A window's top models over its chart's range (T27): all three are worked out here, each a
 * small aggregate, so `a`/`d` switch the list as they do the chart, without a query.
 */
function topModels(ctx: ComputeContext, window: ActivityWindow): TopModels {
  const range = activityRange(ctx.now, window);
  const models = ctx.q.byModel({ range, ...scoped(ctx) }).map(
    (m): TopModel => ({
      ...amount(m.usage),
      model: m.model,
      name: modelName(m.model),
      tier: m.tier,
      input: m.usage.tokens.input,
      output: m.usage.tokens.output,
      cache: m.usage.tokens.cacheRead + m.usage.tokens.cacheWrite,
      rates:
        m.rates === null
          ? null
          : { input: m.rates.input, output: m.rates.output, cacheRead: m.rates.cacheRead },
      share: m.share,
      status: m.status,
    }),
  );
  const tokens = models.reduce((n, m) => n + m.tokens, 0);
  const byTokens = [...models]
    .sort((a, b) => b.tokens - a.tokens || b.cost - a.cost)
    .slice(0, TOP_MODELS)
    .map((m) => ({ ...m, share: tokens > 0 ? m.tokens / tokens : 0 }));
  return { byCost: models.slice(0, TOP_MODELS), byTokens };
}

export function computeOverview(ctx: ComputeContext): Computed<OverviewVM> {
  const { q } = ctx;
  const filter = scoped(ctx);
  const spend = {} as Record<SpendColumn, Amount>;
  let pricedShare = 1;
  for (const period of ["1h", "5h", "today", "this_week", "this_month", "all"] as const) {
    const totals = q.totals({ period, ...filter });
    spend[period] = amount(totals.usage);
    if (period === "all") pricedShare = totals.usage.coverage.pricedShare;
  }
  const activity = {
    "5h": series(ctx, "5h"),
    "24h": series(ctx, "24h"),
    "7d": series(ctx, "7d"),
  };
  const top = {
    "5h": topModels(ctx, "5h"),
    "24h": topModels(ctx, "24h"),
    "7d": topModels(ctx, "7d"),
  };

  const byIdentity = new Map(ctx.accounts.map((a) => [a.identity, a]));
  const byId = new Map(ctx.accounts.map((a) => [a.id, a]));
  const scope = ctx.accounts.find((a) => a.id === ctx.scope) ?? null;
  // The one limits source the Accounts view reads too (T13's); null: not known yet.
  const limits = ctx.sources?.limits ?? null;
  let cards: LimitCard[] | null = null;
  // An MCP call names its account by the label it resolved to: the root's.
  const scopeLabels = new Set(scope === null ? [] : [scope.label]);
  if (limits !== null) {
    const source = spendFromQueries(q);
    // One card per subscription account: roots that share one show as its first member.
    const groups = new Set<string>();
    const shown = limits.getLimits().filter((l) => {
      const members = l.group?.members.map((m) => m.id) ?? [l.account.id];
      if (scope !== null && !members.includes(scope.identity)) return false;
      if (l.group === null) return true;
      if (groups.has(l.group.id)) return false;
      groups.add(l.group.id);
      return true;
    });
    if (scope !== null) {
      for (const l of shown) {
        for (const m of l.group?.members ?? [l.account]) {
          scopeLabels.add(byIdentity.get(m.id)?.label ?? m.label);
          scopeLabels.add(m.label);
        }
      }
    }
    cards = shown.map((l) => limitCard(l, byIdentity, source, ctx.now, ctx.zone));
  }
  // The store's limit events, read as History reads them (T12's), newest first; one per
  // window instance for roots on one account, labelled as their card is.
  const shared = sharedGroups(ctx);
  const inScope = new Set(
    scope === null ? [] : (shared.get(scope.identity)?.identities ?? [scope.identity]),
  );
  const events: OverviewEvent[] = dedupeEvents(
    ctx.limitEvents?.({ from: ctx.now - EVENT_SPAN, to: ctx.now + 1 }) ?? [],
    (identity) => shared.get(identity)?.id ?? null,
  )
    .filter((e) => scope === null || inScope.has(e.account.id))
    .reverse()
    .map((e) => ({
      at: e.at,
      account:
        shared.get(e.account.id)?.label ??
        (e.acct === null ? undefined : byId.get(e.acct)?.label) ??
        e.account.label,
      kind: e.kind,
      window: e.label,
      resetsAt: e.resets_at,
      resumedAt: e.resumed_at,
    }));
  const mcp = ctx.sources?.mcp ?? null;
  const agents =
    mcp === null || (mcp.servers === 0 && mcp.latest.length === 0)
      ? null
      : {
          servers: mcp.servers,
          calls: mcp.latest
            .filter((c) => scope === null || (c.account !== null && scopeLabels.has(c.account)))
            .map((c) => ({ tool: c.tool, account: c.account, project: c.project, at: c.at })),
        };

  const vm: OverviewVM = {
    asOf: ctx.now,
    cards,
    agents,
    spend,
    activity,
    topModels: top,
    events,
    pricedShare,
  };
  return {
    vm,
    deps: [ALL_TIME],
    // Countdowns, the pace and the rolling columns move with the clock.
    validUntil: ctx.now + ROLLING_REFRESH_MS,
  };
}
