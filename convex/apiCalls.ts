import { internalMutation, query } from "./_generated/server";
import { v } from "convex/values";

const APP_NAMES = v.union(
  v.literal("yatra-ai-next"),
  v.literal("digital-twin"),
  v.literal("skybot"),
  v.literal("dalal-street-ai"),
  v.literal("yatra-ai"),
  v.literal("rootcause-ai"),
  v.literal("pcmace-ai"),
  v.literal("doubtmail-ai"),
  v.literal("forgeflow-claude")
);

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ROWS_PER_CALL = 8000;

function checkPassword(dashboardPassword: string) {
  const expected = process.env.DASHBOARD_PASSWORD;
  if (!expected) {
    throw new Error("Convex is missing DASHBOARD_PASSWORD - run `npx convex env set DASHBOARD_PASSWORD=your_password`.");
  }
  if (dashboardPassword !== expected) {
    throw new Error("Incorrect dashboard password.");
  }
}

// Records a batch of API-call events. Only caller is http.ts's /logApiCalls action, which checks the
// shared secret first. A client timestamp is trusted only when it is from the last day and not in the
// future, so a wrong clock cannot scatter rows across the chart.
export const logApiCalls = internalMutation({
  args: {
    appName: APP_NAMES,
    events: v.array(
      v.object({
        kind: v.union(v.literal("endpoint"), v.literal("external")),
        service: v.string(),
        operation: v.string(),
        status: v.optional(v.number()),
        latencyMs: v.number(),
        success: v.boolean(),
        errorMessage: v.optional(v.string()),
        createdAt: v.optional(v.number()),
      })
    ),
  },
  handler: async (ctx, { appName, events }) => {
    const now = Date.now();
    for (const e of events) {
      const ts = e.createdAt !== undefined && e.createdAt <= now + 60_000 && e.createdAt >= now - DAY_MS ? e.createdAt : now;
      await ctx.db.insert("apiCalls", { appName, ...e, createdAt: ts });
    }
  },
});

// Newest API-call records, for a request explorer. Same shared-password gate as the usage queries.
export const getApiCallRecords = query({
  args: {
    dashboardPassword: v.string(),
    appName: v.optional(APP_NAMES),
    service: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, { dashboardPassword, appName, service, limit }) => {
    checkPassword(dashboardPassword);
    const take = Math.min(limit ?? 500, 2000);
    if (service) {
      return await ctx.db
        .query("apiCalls")
        .withIndex("by_service_and_createdAt", (q) => q.eq("service", service))
        .order("desc")
        .filter((q) => (appName ? q.eq(q.field("appName"), appName) : true))
        .take(take);
    }
    if (appName) {
      return await ctx.db
        .query("apiCalls")
        .withIndex("by_appName_and_createdAt", (q) => q.eq("appName", appName))
        .order("desc")
        .take(take);
    }
    return await ctx.db.query("apiCalls").withIndex("by_createdAt").order("desc").take(take);
  },
});

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

// One row per (kind, service, operation): calls, errors, average / p95 / max latency. Reads at most
// MAX_ROWS_PER_CALL rows of the window (newest first) so a chart load cannot hit Convex read limits;
// `truncated` says when older rows were left out.
export const getApiCallSummary = query({
  args: {
    dashboardPassword: v.string(),
    appName: v.optional(APP_NAMES),
    startTime: v.optional(v.number()),
    endTime: v.optional(v.number()),
  },
  handler: async (ctx, { dashboardPassword, appName, startTime, endTime }) => {
    checkPassword(dashboardPassword);
    const from = startTime ?? Date.now() - 7 * DAY_MS;
    const to = endTime ?? Date.now();

    const base = appName
      ? ctx.db
          .query("apiCalls")
          .withIndex("by_appName_and_createdAt", (q) => q.eq("appName", appName).gte("createdAt", from).lte("createdAt", to))
      : ctx.db.query("apiCalls").withIndex("by_createdAt", (q) => q.gte("createdAt", from).lte("createdAt", to));
    const rows = await base.order("desc").take(MAX_ROWS_PER_CALL + 1);
    const truncated = rows.length > MAX_ROWS_PER_CALL;
    if (truncated) rows.pop();

    const groups = new Map<string, { kind: string; service: string; operation: string; latencies: number[]; errors: number }>();
    for (const r of rows) {
      const key = `${r.kind}|${r.service}|${r.operation}`;
      const g = groups.get(key) ?? { kind: r.kind, service: r.service, operation: r.operation, latencies: [], errors: 0 };
      g.latencies.push(r.latencyMs);
      if (!r.success) g.errors += 1;
      groups.set(key, g);
    }

    const summary = [...groups.values()].map((g) => {
      const sorted = [...g.latencies].sort((a, b) => a - b);
      const total = sorted.reduce((s, x) => s + x, 0);
      return {
        kind: g.kind,
        service: g.service,
        operation: g.operation,
        calls: sorted.length,
        errors: g.errors,
        errorRate: sorted.length ? g.errors / sorted.length : 0,
        avgMs: sorted.length ? Math.round(total / sorted.length) : 0,
        p95Ms: percentile(sorted, 95),
        maxMs: sorted.length ? sorted[sorted.length - 1] : 0,
      };
    });
    summary.sort((a, b) => b.calls - a.calls);
    return { summary, truncated, rowsRead: rows.length };
  },
});

// Deletes API-call rows older than `days` (default 30), up to 500 per run. Not scheduled yet: run it
// from the Convex dashboard, or add a cron, so the table cannot grow without limit.
export const purgeOldApiCalls = internalMutation({
  args: { days: v.optional(v.number()) },
  handler: async (ctx, { days }) => {
    const cutoff = Date.now() - (days ?? 30) * DAY_MS;
    const old = await ctx.db.query("apiCalls").withIndex("by_createdAt", (q) => q.lt("createdAt", cutoff)).take(500);
    for (const r of old) await ctx.db.delete(r._id);
    return { deleted: old.length };
  },
});
