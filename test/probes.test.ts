import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

// Source files use NodeNext-style `.js` import specifiers; map them to the `.ts` sources when
// running directly under --experimental-strip-types (no build step needed).
register(
  "data:text/javascript," +
    encodeURIComponent(`
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
export async function resolve(specifier, context, next) {
  if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL && context.parentURL.startsWith("file:")) {
    const candidate = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
    if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
  }
  return next(specifier, context);
}
`),
  import.meta.url,
);

const probes = await import("../src/probes/index.ts");
const {
  parseAnthropicUsageResponse,
  parseOpenAIUsageResponse,
  parseAntigravityUsageOutput,
  computeAccountStatus,
  clampPercent,
  claudeKeychainServiceName,
  humanizeOpenAIPlan,
  computeBackoffMs,
} = probes;

const thresholds = { exhaust: 100, warning: 80 };
const checkedAt = "2026-12-10T07:00:00.000Z";

function bucket(utilization: number, resetsAt: string, precise?: number) {
  return {
    utilization,
    utilization_precise: precise ?? utilization,
    resets_at: resetsAt,
    limit_dollars: null,
    used_dollars: null,
    remaining_dollars: null,
    locked_reason: null,
  };
}

describe("parseAnthropicUsageResponse", () => {
  it("parses a Team 5x account with 5h + 7d windows (centeva)", () => {
    const parsed = parseAnthropicUsageResponse(
      {
        five_hour: bucket(1.0, "2026-12-10T08:40:00.405212+00:00", 0.5),
        seven_day: bucket(69.0, "2026-12-13T23:00:00.405235+00:00"),
        seven_day_opus: null,
        seven_day_sonnet: null,
        seven_day_cowork: null,
        extra_usage: { is_enabled: false, utilization: null },
        cedar_ember: { eligible: false, ineligible_reason: "surface", grants: [] },
        limits: [
          { kind: "session", percent: 1, resets_at: "2026-12-10T08:40:00+00:00", scope: null },
          { kind: "weekly_all", percent: 69, resets_at: "2026-12-13T23:00:00+00:00", scope: null },
        ],
      },
      checkedAt,
      thresholds,
    );
    assert.equal(parsed.windows.length, 2);
    const [five, seven] = parsed.windows;
    assert.deepEqual(five, {
      id: "five_hour",
      kind: "session",
      label: "5-hour session",
      usedPercent: 1,
      usedPercentPrecise: 0.5,
      resetsAt: "2026-12-10T08:40:00.405Z",
      windowDurationMins: 300,
      exhausted: false,
    });
    assert.equal(seven?.id, "seven_day");
    assert.equal(seven?.kind, "weekly");
    assert.equal(seven?.label, "Weekly");
    assert.equal(seven?.windowDurationMins, 10080);
    assert.equal(seven?.usedPercent, 69);
    assert.equal(seven?.exhausted, false);
    assert.equal(parsed.resetCredits, undefined);
    assert.equal(parsed.resetCreditsEligible, false);
  });

  it("parses a Max 20x account with five_hour: null and an exhausted 7d window (kraken)", () => {
    const parsed = parseAnthropicUsageResponse(
      { five_hour: null, seven_day: bucket(100, "2026-12-12T00:00:00Z"), extra_usage: null },
      checkedAt,
      thresholds,
    );
    assert.equal(parsed.windows.length, 1);
    assert.equal(parsed.windows[0]?.id, "seven_day");
    assert.equal(parsed.windows[0]?.exhausted, true);
    assert.equal(computeAccountStatus(parsed.windows, undefined, thresholds), "exhausted");
  });

  it("treats locked buckets as exhausted and ignores non-numeric utilization", () => {
    const parsed = parseAnthropicUsageResponse(
      {
        five_hour: { ...bucket(40, "2026-12-10T08:00:00Z"), locked_reason: "limit" },
        seven_day: { utilization: null, resets_at: null },
      },
      checkedAt,
      thresholds,
    );
    assert.equal(parsed.windows.length, 1);
    assert.equal(parsed.windows[0]?.exhausted, true);
  });

  it("parses model-scoped buckets and weekly_scoped limits without duplicates", () => {
    const parsed = parseAnthropicUsageResponse(
      {
        five_hour: bucket(10, "2026-12-10T08:00:00Z"),
        seven_day: bucket(20, "2026-12-13T23:00:00Z"),
        seven_day_opus: bucket(55, "2026-12-13T23:00:00Z"),
        seven_day_sonnet: null,
        limits: [
          { kind: "weekly_all", percent: 20, scope: null },
          {
            kind: "weekly_scoped",
            percent: 42,
            percent_precise: 41.6,
            resets_at: "2026-12-13T23:00:00.405434+00:00",
            scope: { model: { id: null, display_name: "Fable" }, surface: null },
          },
          { kind: "weekly_scoped", percent: 55, scope: { model: { display_name: "Opus" } } },
        ],
        extra_usage: { is_enabled: true, utilization: 12.5, spend_limit_reached: false },
      },
      checkedAt,
      thresholds,
    );
    const ids = parsed.windows.map((w) => w.id);
    assert.deepEqual(ids, ["five_hour", "seven_day", "seven_day_opus", "weekly_scoped:fable", "extra_usage"]);
    const fable = parsed.windows.find((w) => w.id === "weekly_scoped:fable");
    assert.equal(fable?.kind, "model");
    assert.equal(fable?.label, "Fable · Weekly");
    assert.equal(fable?.usedPercent, 42);
    assert.equal(fable?.usedPercentPrecise, 41.6);
    assert.equal(fable?.resetsAt, "2026-12-13T23:00:00.405Z");
    const opus = parsed.windows.find((w) => w.id === "seven_day_opus");
    assert.equal(opus?.label, "Opus · Weekly");
    const extra = parsed.windows.find((w) => w.id === "extra_usage");
    assert.equal(extra?.usedPercent, 13);
    assert.equal(extra?.usedPercentPrecise, 12.5);
  });

  it("parses cedar_ember banked reset credits", () => {
    const parsed = parseAnthropicUsageResponse(
      {
        seven_day: bucket(100, "2026-12-13T23:00:00Z"),
        cedar_ember: {
          eligible: true,
          grants: [
            { id: "late", paused: false, usable_now: true, ends_at: "2026-12-30T00:00:00Z" },
            { id: "soon", paused: false, usable_now: true, ends_at: "2026-12-15T00:00:00Z" },
            { id: "paused", paused: true, usable_now: true, ends_at: "2026-12-11T00:00:00Z" },
            { id: "not-usable", paused: false, usable_now: false, ends_at: "2026-12-11T00:00:00Z" },
            { id: "expired", paused: false, usable_now: true, ends_at: "2026-12-01T00:00:00Z" },
          ],
        },
      },
      checkedAt,
      thresholds,
    );
    assert.equal(parsed.resetCreditsEligible, true);
    assert.deepEqual(parsed.resetCredits, {
      availableCount: 2,
      nextExpiresAt: "2026-12-15T00:00:00.000Z",
      nextCreditId: "soon",
    });
  });

  it("returns no windows for non-object input", () => {
    assert.deepEqual(parseAnthropicUsageResponse(null, checkedAt, thresholds), { windows: [], resetCreditsEligible: false });
  });
});

describe("claudeKeychainServiceName", () => {
  it("hashes the expanded dir with sha256 (first 8 hex chars)", () => {
    const name = claudeKeychainServiceName("/Users/example/.config/opencode/claude-accounts/centeva");
    assert.match(name, /^Claude Code-credentials-[0-9a-f]{8}$/);
  });
});

describe("parseOpenAIUsageResponse", () => {
  it("parses a weekly-only Pro plan (primary_window 604800s)", () => {
    const parsed = parseOpenAIUsageResponse(
      {
        email: "dev@example.com",
        plan_type: "pro",
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: { used_percent: 76, limit_window_seconds: 604800, reset_after_seconds: 140, reset_at: 1796887635 },
          secondary_window: null,
        },
        code_review_rate_limit: null,
      },
      undefined,
      checkedAt,
      thresholds,
    );
    assert.equal(parsed.email, "dev@example.com");
    assert.equal(parsed.plan, "ChatGPT Pro");
    assert.equal(parsed.windows.length, 1);
    assert.deepEqual(parsed.windows[0], {
      id: "primary",
      kind: "weekly",
      label: "Weekly",
      usedPercent: 76,
      usedPercentPrecise: 76,
      resetsAt: new Date(1796887635 * 1000).toISOString(),
      windowDurationMins: 10080,
      exhausted: false,
    });
    assert.equal(parsed.resetCredits, undefined);
  });

  it("parses a 5h + weekly Plus plan with code review window", () => {
    const parsed = parseOpenAIUsageResponse(
      {
        plan_type: "plus",
        rate_limit: {
          limit_reached: false,
          primary_window: { used_percent: 85.4, limit_window_seconds: 18000, reset_at: 1796880000 },
          secondary_window: { used_percent: 30, limit_window_seconds: 604800, reset_at: 1797400000 },
        },
        code_review_rate_limit: {
          primary_window: { used_percent: 5, limit_window_seconds: 604800, reset_at: 1797400000 },
        },
      },
      undefined,
      checkedAt,
      thresholds,
    );
    assert.equal(parsed.plan, "ChatGPT Plus");
    assert.deepEqual(
      parsed.windows.map((w) => [w.id, w.kind, w.label, w.windowDurationMins, w.usedPercent]),
      [
        ["primary", "session", "Session", 300, 85],
        ["secondary", "weekly", "Weekly", 10080, 30],
        ["code_review", "other", "Code review", 10080, 5],
      ],
    );
    assert.equal(computeAccountStatus(parsed.windows, undefined, thresholds), "warning");
  });

  it("falls back to reset_after_seconds and maps monthly windows", () => {
    const parsed = parseOpenAIUsageResponse(
      {
        plan_type: "team",
        rate_limit: {
          limit_reached: true,
          primary_window: { used_percent: 100, limit_window_seconds: 2592000, reset_after_seconds: 3600 },
        },
      },
      undefined,
      checkedAt,
      thresholds,
    );
    assert.equal(parsed.plan, "ChatGPT Team");
    const w = parsed.windows[0];
    assert.equal(w?.kind, "monthly");
    assert.equal(w?.label, "Monthly");
    assert.equal(w?.resetsAt, "2026-12-10T08:00:00.000Z");
    assert.equal(w?.exhausted, true);
  });

  it("flags the most-used window exhausted when limit_reached is reported", () => {
    const parsed = parseOpenAIUsageResponse(
      {
        rate_limit: {
          limit_reached: true,
          primary_window: { used_percent: 99.5, limit_window_seconds: 18000, reset_after_seconds: 10 },
          secondary_window: { used_percent: 40, limit_window_seconds: 604800, reset_after_seconds: 10 },
        },
      },
      undefined,
      checkedAt,
      thresholds,
    );
    assert.deepEqual(parsed.windows.map((w) => w.exhausted), [true, false]);
  });

  it("filters and sorts available reset credits", () => {
    const parsed = parseOpenAIUsageResponse(
      { rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: 1797400000 } } },
      {
        credits: [
          { id: "later", reset_type: "codex_rate_limits", status: "available", expires_at: "2026-12-26T05:50:16.973086Z" },
          { id: "sooner", reset_type: "codex_rate_limits", status: "available", expires_at: "2026-12-12T22:18:37.087231Z" },
          { id: "redeemed", reset_type: "codex_rate_limits", status: "redeemed", expires_at: "2026-12-11T00:00:00Z" },
          { id: "expired", reset_type: "codex_rate_limits", status: "available", expires_at: "2026-12-01T00:00:00Z" },
          { id: "other", reset_type: "something_else", status: "available", expires_at: "2026-12-11T00:00:00Z" },
        ],
        available_count: 2,
      },
      checkedAt,
      thresholds,
    );
    assert.deepEqual(parsed.resetCredits, {
      availableCount: 2,
      nextExpiresAt: "2026-12-12T22:18:37.087Z",
      nextCreditId: "sooner",
    });
  });

  it("humanizes plan types", () => {
    assert.equal(humanizeOpenAIPlan("free"), "Free");
    assert.equal(humanizeOpenAIPlan("pro"), "ChatGPT Pro");
    assert.equal(humanizeOpenAIPlan(undefined), undefined);
  });
});

const AGY_OUTPUT = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t16%\t2026-12-12T22:19:05Z\n",
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.16253626346588135, reset_time: "2026-12-12T22:19:05Z" },
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.9791647791862488, reset_time: "2026-12-10T09:08:52Z" },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.9097481369972229, reset_time: "2026-12-17T04:18:07Z" },
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0, reset_time: "2026-12-10T09:18:07Z" },
          ],
        },
      ],
    },
  },
});

describe("parseAntigravityUsageOutput", () => {
  it("parses groups and buckets from agy /usage JSON", () => {
    const parsed = parseAntigravityUsageOutput(AGY_OUTPUT, checkedAt, thresholds);
    assert.equal(parsed.error, undefined);
    assert.deepEqual(
      parsed.windows.map((w) => [w.id, w.kind, w.label, w.group, w.windowDurationMins, w.usedPercent, w.usedPercentPrecise, w.exhausted]),
      [
        ["gemini-weekly", "weekly", "Gemini · Weekly", "Gemini Models", 10080, 84, 83.7, false],
        ["gemini-5h", "session", "Gemini · 5h", "Gemini Models", 300, 2, 2.1, false],
        ["3p-weekly", "weekly", "Claude/GPT · Weekly", "Claude and GPT models", 10080, 9, 9, false],
        ["3p-5h", "session", "Claude/GPT · 5h", "Claude and GPT models", 300, 100, 100, true],
      ],
    );
    assert.equal(parsed.windows[0]?.resetsAt, "2026-12-12T22:19:05.000Z");
  });

  it("tolerates leading noise before the JSON payload", () => {
    const parsed = parseAntigravityUsageOutput(`warning: something\n${AGY_OUTPUT}\n`, checkedAt, thresholds);
    assert.equal(parsed.windows.length, 4);
  });

  it("reports an error for invalid output", () => {
    assert.ok(parseAntigravityUsageOutput("not json", checkedAt, thresholds).error);
    assert.ok(parseAntigravityUsageOutput(JSON.stringify({ status: "ERROR" }), checkedAt, thresholds).error);
  });
});

describe("computeAccountStatus", () => {
  const w = (usedPercent: number, exhausted = false) => ({
    id: `w${usedPercent}`,
    kind: "session" as const,
    label: "w",
    usedPercent,
    exhausted,
  });
  it("is healthy below warning", () => {
    assert.equal(computeAccountStatus([w(10), w(79)], undefined, thresholds), "healthy");
  });
  it("is warning at/above warning threshold", () => {
    assert.equal(computeAccountStatus([w(10), w(80)], undefined, thresholds), "warning");
  });
  it("is exhausted when any window is exhausted or at the exhaust threshold", () => {
    assert.equal(computeAccountStatus([w(10), w(100)], undefined, thresholds), "exhausted");
    assert.equal(computeAccountStatus([w(10, true)], undefined, thresholds), "exhausted");
    assert.equal(computeAccountStatus([w(95)], undefined, { exhaust: 95, warning: 80 }), "exhausted");
  });
  it("is unavailable with an error and no windows, unknown with neither", () => {
    assert.equal(computeAccountStatus([], "boom", thresholds), "unavailable");
    assert.equal(computeAccountStatus([], undefined, thresholds), "unknown");
  });
  it("keeps window-derived status when preserved windows accompany an error", () => {
    assert.equal(computeAccountStatus([w(50)], "HTTP 429", thresholds), "healthy");
  });
});

describe("helpers", () => {
  it("clampPercent clamps, rounds, and handles non-finite input", () => {
    assert.equal(clampPercent(-5), 0);
    assert.equal(clampPercent(150), 100);
    assert.equal(clampPercent(83.7), 84);
    assert.equal(clampPercent(Number.NaN), 0);
  });
  it("computeBackoffMs grows 30s -> 60s -> 120s and caps at 15m", () => {
    assert.equal(computeBackoffMs(1), 30_000);
    assert.equal(computeBackoffMs(2), 60_000);
    assert.equal(computeBackoffMs(3), 120_000);
    assert.equal(computeBackoffMs(20), 15 * 60_000);
    assert.equal(computeBackoffMs(1, 90_000), 90_000);
  });
});