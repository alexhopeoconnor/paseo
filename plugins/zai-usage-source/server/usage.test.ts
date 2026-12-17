import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashAccountKey, type UsageReport } from "@getpaseo/plugin/server/usage";
import { inputSchema } from "../shared/input.js";
import { type OpenCodeInstall } from "./opencode.js";
import { discover, discoverSession, fetchUsage } from "./usage.js";

const PLAN_URL = "https://api.z.ai/api/biz/subscription/list";
const QUOTA_URL = "https://api.z.ai/api/monitor/usage/quota/limit";
/** A local account key. It names one login on one host and holds nothing readable. */
const LOCAL_KEY = expect.stringMatching(/^[a-f0-9]{64}$/);
const ENV_KEY = { store: "env", locator: "ZAI_API_KEY" } as const;
/** Far enough ahead that no test run sees it pass. */
const WEEKLY_RESET = Date.UTC(2100, 0, 4, 8, 0, 0);
const WEEKLY_RESET_ISO = new Date(WEEKLY_RESET).toISOString();
const RETRY_AFTER = "Fri, 01 Jan 2100 00:00:00 GMT";

/** The rows the Personal Coding Plan key returned, as Z.ai reports them. */
const SAMPLE = {
  code: 200,
  success: true,
  data: {
    limits: [
      {
        type: "CREDIT_LIMIT",
        unit: 3,
        number: 5,
        usage: 2000,
        currentValue: 0,
        remaining: 2000,
        percentage: 0,
      },
      {
        type: "CREDIT_LIMIT",
        unit: 6,
        number: 1,
        usage: 10000,
        currentValue: 12,
        remaining: 9987,
        percentage: 1,
        nextResetTime: WEEKLY_RESET,
      },
    ],
  },
};
const FIVE_HOUR = SAMPLE.data.limits[0];
const WEEKLY = SAMPLE.data.limits[1];
const SAMPLE_WINDOWS = [
  {
    id: "five_hour",
    label: "Five-hour",
    shortLabel: "5h",
    usedPct: 0,
    remainingPct: 100,
    resetsAt: null,
    durationSeconds: 18_000,
    tone: "ok",
  },
  {
    id: "weekly",
    label: "Weekly",
    shortLabel: "wk",
    usedPct: 1,
    remainingPct: 99,
    resetsAt: WEEKLY_RESET_ISO,
    durationSeconds: 604_800,
    tone: "ok",
  },
];
const SAMPLE_BALANCES = [
  {
    id: "five_hour_credits",
    label: "Five-hour",
    shortLabel: "5h",
    used: 0,
    remaining: 2000,
    limit: 2000,
    unit: "credits",
    resetsAt: null,
    tone: "ok",
  },
  {
    id: "weekly_credits",
    label: "Weekly",
    shortLabel: "wk",
    used: 12,
    remaining: 9987,
    limit: 10000,
    unit: "credits",
    resetsAt: WEEKLY_RESET_ISO,
    tone: "ok",
  },
];

function mockFetch(handlers: Map<string, () => Response>): typeof fetch {
  return vi.fn(async (url: RequestInfo | URL) => {
    const key = url.toString();
    const handler = handlers.get(key);
    if (key === QUOTA_URL) return jsonResponse(SAMPLE);
    if (!handler) throw new Error(`Unmocked fetch: ${key}`);
    return handler();
  }) as unknown as typeof fetch;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** Answers each URL and records what was asked. A URL without an answer is not found. */
function upstream(answers: Record<string, () => Response>) {
  const requests: Array<{ url: string; authorization: string | null }> = [];
  const fetchApi = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const authorization = new Headers(init?.headers).get("Authorization");
    requests.push({ url: url.toString(), authorization });
    const answer = answers[url.toString()];
    return answer ? answer() : new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  return { requests, fetchApi };
}

const planList = () => jsonResponse({ data: [{ productName: "GLM Coding Lite" }] });
const limitsOf =
  (limits: unknown[]): (() => Response) =>
  () =>
    jsonResponse({ code: 200, success: true, data: { limits } });

/** Reads the quota endpoint through an environment key. The subscription list is not answered. */
async function readLimits(answer: () => Response) {
  process.env["ZAI_API_KEY"] = "fixture-quota";
  const { requests, fetchApi } = upstream({ [QUOTA_URL]: answer });
  const report = await fetchUsage(ENV_KEY, fetchApi);
  return { report, requests };
}

function windowsOf(report: UsageReport) {
  if (report.status !== "available") throw new Error(`Expected limits, got ${report.status}`);
  return report.windows;
}

function balancesOf(report: UsageReport) {
  if (report.status !== "available") throw new Error(`Expected limits, got ${report.status}`);
  return report.balances ?? [];
}

function detailsOf(report: UsageReport) {
  if (report.status !== "available") throw new Error(`Expected details, got ${report.status}`);
  return report.details ?? [];
}

describe("zai usage source", () => {
  let homeDir: string;
  let absent: OpenCodeInstall;
  let legacyFetch: typeof fetch;
  let originalEnv: Record<string, string | undefined>;
  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "usage-home-"));
    absent = { command: join(homeDir, "absent-opencode"), args: [], env: process.env };
    originalEnv = { ...process.env };
    process.env["HOME"] = homeDir;
    process.env["USERPROFILE"] = homeDir;
    for (const key of [
      "APPDATA",
      "XDG_CONFIG_HOME",
      "COPILOT_TOKEN",
      "GITHUB_TOKEN",
      "GITHUB_PAT",
      "CURSOR_ACCESS_TOKEN",
      "CURSOR_TOKEN",
      "Z_AI_API_KEY",
      "ZAI_API_KEY",
      "GLM_API_KEY",
      "GROK_API_KEY",
      "GROK_TOKEN",
      "KIMI_TOKEN",
      "KIMI_API_KEY",
      "KIMI_CODE_HOME",
      "MINIMAX_API_KEY",
      "MINIMAX_BASE_URL",
      "ZAI_USAGE_ACCOUNT",
    ])
      delete process.env[key];
    legacyFetch = mockFetch(new Map());
  });
  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    for (const key in originalEnv) process.env[key] = originalEnv[key];
  });
  async function fetchFirst(api: typeof fetch) {
    const accounts = await discover(process.env, absent);
    const account = accounts[0];
    if (!account) throw new Error("No configured account");
    return fetchUsage(account.input, api, absent);
  }
  function service() {
    return {
      listUsage: async () => {
        const report = await fetchFirst((url, init) => legacyFetch(url, init));
        return {
          providers: [
            {
              providerId: "zai",
              ...report,
              error: report.status === "error" ? report.error : null,
              planLabel: report.status === "available" ? (report.planLabel ?? null) : null,
            },
          ],
        };
      },
    };
  }
  function findProvider(
    result: { providers: Array<{ providerId: string } & UsageReport> },
    id: string,
  ) {
    const report = result.providers.find((item) => item.providerId === id);
    if (!report) throw new Error(`Missing usage source ${id}`);
    return report;
  }
  it("fetches Z.ai usage from ZAI_API_KEY", async () => {
    process.env["ZAI_API_KEY"] = "zai_test_token";
    legacyFetch = mockFetch(
      new Map([
        [
          PLAN_URL,
          () =>
            jsonResponse({
              data: [
                {
                  productName: "GLM Coding Max",
                  status: "VALID",
                  purchaseTime: "2026-01-12 16:55:13",
                  valid: "2026-02-12 16:55:13-2026-03-12 16:55:13",
                },
              ],
            }),
        ],
      ]),
    );

    const zai = findProvider(await service().listUsage(), "zai");

    expect(zai).toMatchObject({
      status: "available",
      planLabel: "GLM Coding Max",
      details: expect.arrayContaining([{ id: "status", label: "Status", value: "VALID" }]),
    });
  });

  it("fetches Z.ai usage from Z_AI_API_KEY, the name the glm-acp-agent CLI uses", async () => {
    process.env["Z_AI_API_KEY"] = "zai_cli_token";
    let authorization: string | null = null;
    legacyFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      if (_url === QUOTA_URL) return jsonResponse(SAMPLE);
      return jsonResponse({ data: [{ productName: "GLM Coding Max", status: "VALID" }] });
    }) as unknown as typeof fetch;

    const zai = findProvider(await service().listUsage(), "zai");

    expect(authorization).toBe("Bearer zai_cli_token");
    expect(zai).toMatchObject({ status: "available", planLabel: "GLM Coding Max" });
  });

  it("reads Z.ai usage from the credentials file the glm-acp-agent CLI writes", async () => {
    const configDir = join(homeDir, ".config", "glm-acp-agent");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "credentials.json"),
      JSON.stringify({ z_ai_api_key: "zai_file_token" }),
    );
    let authorization: string | null = null;
    legacyFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      if (_url === QUOTA_URL) return jsonResponse(SAMPLE);
      return jsonResponse({ data: [{ productName: "GLM Coding Max", status: "VALID" }] });
    }) as unknown as typeof fetch;

    const zai = findProvider(await service().listUsage(), "zai");

    expect(authorization).toBe("Bearer zai_file_token");
    expect(zai).toMatchObject({ status: "available" });
  });

  it("honours XDG_CONFIG_HOME for the credentials file", async () => {
    const configDir = join(homeDir, "xdg", "glm-acp-agent");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "credentials.json"),
      JSON.stringify({ z_ai_api_key: "zai_xdg_token" }),
    );
    process.env["XDG_CONFIG_HOME"] = join(homeDir, "xdg");
    let authorization: string | null = null;
    legacyFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      if (_url === QUOTA_URL) return jsonResponse(SAMPLE);
      return jsonResponse({ data: [{ productName: "GLM Coding Max", status: "VALID" }] });
    }) as unknown as typeof fetch;

    const zai = findProvider(await service().listUsage(), "zai");

    expect(authorization).toBe("Bearer zai_xdg_token");
    expect(zai).toMatchObject({ status: "available" });
  });

  it.each([401, 403])(
    "reports a rejected login from a successful HTTP response with code %i",
    async (code) => {
      process.env["ZAI_API_KEY"] = "fixture-rejected-login";
      const report = await fetchFirst(async () =>
        jsonResponse({ success: false, code, msg: "token expired or incorrect" }),
      );
      expect(report).toEqual({
        status: "unavailable",
        problem: { kind: "rejected", status: code },
      });
    },
  );

  it("reports no quota for a successful response with an empty subscription list", async () => {
    process.env["ZAI_API_KEY"] = "fixture-empty-plan";
    const report = await fetchFirst(async (url) =>
      url === QUOTA_URL
        ? jsonResponse({ success: true, code: 200, data: { limits: [] } })
        : jsonResponse({ success: true, code: 200, data: [] }),
    );
    expect(report).toEqual({
      status: "unavailable",
      problem: { kind: "no_quota", detail: "No active coding plan" },
    });
  });

  it("discovery returns a locator when fetch finds zai credentials", async () => {
    process.env["ZAI_API_KEY"] = "fixture-token";
    let requested = false;
    await fetchFirst(async () => {
      requested = true;
      return new Response(null, { status: 401 });
    });
    expect(requested).toBe(true);
    expect(await discover(process.env, absent)).toEqual([
      { key: "default", input: { store: "env", locator: "ZAI_API_KEY" } },
    ]);
  });

  it("reads both Coding Plan limits with the plan's name", async () => {
    process.env["ZAI_API_KEY"] = "fixture-quota";
    const { requests, fetchApi } = upstream({
      [QUOTA_URL]: () => jsonResponse(SAMPLE),
      [PLAN_URL]: () =>
        jsonResponse({ data: [{ productName: "GLM Coding Lite", status: "VALID" }] }),
    });

    const report = await fetchUsage(ENV_KEY, fetchApi);

    // `usage` is the capacity, and the weekly fields round separately: 12 + 9,987 is not 10,000.
    expect(report).toEqual({
      status: "available",
      planLabel: "GLM Coding Lite",
      windows: SAMPLE_WINDOWS,
      balances: SAMPLE_BALANCES,
      details: expect.arrayContaining([
        { id: "status", label: "Status", value: "VALID" },
        {
          id: "five_hour_remaining",
          label: "Five-hour",
          value: "2,000 credits left of 2,000; reset time not supplied",
        },
        { id: "weekly_remaining", label: "Weekly", value: "9,987 credits left of 10,000" },
      ]),
    });
    // Two limits of one allowance: nothing is added across them, and the key goes to Z.ai only.
    expect(requests.map((request) => request.url).sort()).toEqual([PLAN_URL, QUOTA_URL]);
    expect(requests.map((request) => request.authorization)).toEqual([
      "Bearer fixture-quota",
      "Bearer fixture-quota",
    ]);
  });

  it("lists limits in the card's order whatever order the response uses", async () => {
    const { report } = await readLimits(limitsOf([WEEKLY, FIVE_HOUR]));
    expect(windowsOf(report).map((window) => [window.id, window.usedPct, window.resetsAt])).toEqual(
      [
        ["five_hour", 0, null],
        ["weekly", 1, WEEKLY_RESET_ISO],
      ],
    );
    expect(balancesOf(report).map((balance) => balance.id)).toEqual([
      "five_hour_credits",
      "weekly_credits",
    ]);
  });

  it("reads the capacity from the response instead of assuming a plan's allowance", async () => {
    const { report } = await readLimits(
      limitsOf([{ ...WEEKLY, usage: 50_000, currentValue: 12, remaining: 49_987 }]),
    );
    expect(windowsOf(report)[1]).toMatchObject({ id: "weekly", usedPct: 1 });
    expect(balancesOf(report)).toEqual([
      expect.objectContaining({ id: "weekly_credits", used: 12, remaining: 49_987, limit: 50_000 }),
    ]);
  });

  it("keeps a limit it cannot read as a note beside the limits it can", async () => {
    const { report } = await readLimits(
      limitsOf([FIVE_HOUR, { type: "TOKEN_LIMIT", unit: 3, number: 5, usage: 1 }, WEEKLY]),
    );
    expect(windowsOf(report).map((window) => window.usedPct)).toEqual([0, 1]);
    expect(detailsOf(report)).toContainEqual({
      id: "other_limit_0",
      label: "Other limit",
      value: "TOKEN_LIMIT / 3 / 5 is not interpreted",
    });
    expect(balancesOf(report)).toHaveLength(2);
  });

  it("shows zero remaining as spent", async () => {
    const { report } = await readLimits(
      limitsOf([{ ...FIVE_HOUR, currentValue: 2000, remaining: 0, percentage: 100 }]),
    );
    expect(windowsOf(report)[0]).toMatchObject({
      id: "five_hour",
      usedPct: 100,
      remainingPct: 0,
      tone: "danger",
    });
    expect(balancesOf(report)[0]).toMatchObject({ used: 2000, remaining: 0, limit: 2000 });
  });

  it("shows zero capacity without dividing by it", async () => {
    const { report } = await readLimits(
      limitsOf([{ ...FIVE_HOUR, usage: 0, currentValue: 0, remaining: 0, percentage: 100 }]),
    );
    expect(windowsOf(report)[0]).toMatchObject({ id: "five_hour", usedPct: 100 });
    expect(balancesOf(report)[0]).toMatchObject({ used: 0, remaining: 0, limit: 0 });
  });

  it("leaves a number that is not a number unknown instead of zero", async () => {
    const { report } = await readLimits(
      limitsOf([{ ...FIVE_HOUR, usage: "2000", percentage: "0" }, WEEKLY]),
    );
    expect(windowsOf(report)[0]).toMatchObject({
      id: "five_hour",
      usedPct: null,
      tone: "default",
    });
    // The fields that are numbers stay as reported. The others are unknown, not computed.
    expect(balancesOf(report)[0]).toEqual({
      id: "five_hour_credits",
      label: "Five-hour",
      shortLabel: "5h",
      used: 0,
      remaining: 2000,
      limit: null,
      unit: "credits",
      resetsAt: null,
      tone: "default",
    });
    expect(detailsOf(report)).toContainEqual({
      id: "five_hour_unreadable",
      label: "Five-hour",
      value: "Reported in a form this source cannot read",
    });
    expect(windowsOf(report)[1]).toMatchObject({ id: "weekly", usedPct: 1 });
  });

  it("shows a limit the response leaves out as not reported", async () => {
    const { report } = await readLimits(limitsOf([WEEKLY]));
    expect(windowsOf(report)).toEqual(
      expect.arrayContaining([
        {
          id: "five_hour",
          label: "Five-hour",
          shortLabel: "5h",
          usedPct: null,
          remainingPct: null,
          resetsAt: null,
          durationSeconds: 18_000,
          tone: "default",
        },
      ]),
    );
    expect(detailsOf(report)).toContainEqual({
      id: "five_hour_missing",
      label: "Five-hour",
      value: "Not reported by Z.ai",
    });
    expect(balancesOf(report).map((balance) => balance.id)).toEqual(["weekly_credits"]);
  });

  it.each([
    ["absent", undefined],
    ["a string", "soon"],
    ["negative", -1],
  ])("leaves a reset time that is %s unknown", async (_name, nextResetTime) => {
    const { report } = await readLimits(limitsOf([{ ...WEEKLY, nextResetTime }]));
    expect(windowsOf(report)[1]).toMatchObject({ id: "weekly", resetsAt: null });
  });

  it("follows a reset time that changes between responses", async () => {
    const moved = Date.UTC(2100, 0, 11, 8, 0, 0);
    const { report } = await readLimits(limitsOf([{ ...WEEKLY, nextResetTime: moved }]));
    expect(windowsOf(report)[1]).toMatchObject({
      id: "weekly",
      resetsAt: new Date(moved).toISOString(),
    });
  });

  it("notes a reset time that has passed instead of showing the old allowance as current", async () => {
    const { report } = await readLimits(
      limitsOf([{ ...WEEKLY, nextResetTime: Date.UTC(2000, 0, 1) }]),
    );
    expect(detailsOf(report)).toContainEqual({
      id: "weekly_reset",
      label: "Weekly",
      value: "Reset time has passed. The next refresh shows the new allowance",
    });
  });

  it.each([401, 200])(
    "keeps quota errors when the optional plan response is %i",
    async (status) => {
      process.env.ZAI_API_KEY = "fixture-quota";
      const { fetchApi } = upstream({
        [QUOTA_URL]: () => new Response(null, { status: 503 }),
        [PLAN_URL]: () =>
          status === 200
            ? jsonResponse({ success: true, code: 200, data: [] })
            : new Response(null, { status }),
      });
      await expect(fetchUsage(ENV_KEY, fetchApi)).rejects.toThrow("Z.ai quota API returned 503");
    },
  );

  it("fails a refresh if only the plan arrived", async () => {
    process.env.ZAI_API_KEY = "fixture-quota";
    const { fetchApi } = upstream({ [QUOTA_URL]: limitsOf([]), [PLAN_URL]: planList });
    await expect(fetchUsage(ENV_KEY, fetchApi)).rejects.toThrow("no readable limit");
  });

  it.each([401, 429, 503])("keeps valid quota when plan lookup returns %i", async (status) => {
    process.env.ZAI_API_KEY = "fixture-quota";
    const { fetchApi } = upstream({
      [QUOTA_URL]: () => jsonResponse(SAMPLE),
      [PLAN_URL]: () => new Response(null, { status }),
    });
    expect(await fetchUsage(ENV_KEY, fetchApi)).toMatchObject({
      status: "available",
      balances: SAMPLE_BALANCES,
      windows: SAMPLE_WINDOWS,
    });
  });

  it.each([
    { ...SAMPLE, code: 403 },
    { ...SAMPLE, success: false },
    { ...SAMPLE, data: { limits: [WEEKLY, WEEKLY] } },
    { ...SAMPLE, data: { limits: [{ ...WEEKLY, remaining: 11111 }] } },
    { ...SAMPLE, data: { limits: [{ ...WEEKLY, percentage: 101 }] } },
  ])("rejects invalid service data or ambiguous limits", async (bad) => {
    await expect(readLimits(() => jsonResponse(bad))).rejects.toThrow();
  });

  it("reads limits when the subscription list fails", async () => {
    process.env["ZAI_API_KEY"] = "fixture-quota";
    const { fetchApi } = upstream({
      [QUOTA_URL]: () => jsonResponse(SAMPLE),
      [PLAN_URL]: () => new Response(null, { status: 503 }),
    });
    const report = await fetchUsage(ENV_KEY, fetchApi);
    expect(report).toMatchObject({ windows: SAMPLE_WINDOWS, balances: SAMPLE_BALANCES });
    expect(report.status === "available" && report.planLabel).toBeUndefined();
  });

  it("fails without the key when neither endpoint answers", async () => {
    process.env["ZAI_API_KEY"] = "fixture-quota";
    const { fetchApi } = upstream({
      [QUOTA_URL]: () => new Response(null, { status: 500 }),
      [PLAN_URL]: () => new Response(null, { status: 502 }),
    });
    const error = await fetchUsage(ENV_KEY, fetchApi).catch((reason: unknown) => reason);
    expect(String(error)).toBe("Error: Z.ai quota API returned 500");
  });

  it("reports a rate limit with the time the service names", async () => {
    process.env["ZAI_API_KEY"] = "fixture-quota";
    const { fetchApi } = upstream({
      [QUOTA_URL]: () => jsonResponse({}, 429, { "Retry-After": RETRY_AFTER }),
      [PLAN_URL]: () => new Response(null, { status: 503 }),
    });
    expect(await fetchUsage(ENV_KEY, fetchApi)).toEqual({
      status: "error",
      error: "Z.ai quota API returned 429",
      retryAt: "2100-01-01T00:00:00.000Z",
    });
  });

  it("reads no environment variable other than the three Z.ai key names", async () => {
    process.env["ANOTHER_SECRET"] = "another-secret";
    const error = await fetchUsage({ store: "env", locator: "ANOTHER_SECRET" }, async () => {
      throw new Error("must not fetch");
    }).catch((reason: unknown) => reason);
    expect(String(error)).toBe("Error: Z.ai login store no longer exists");
  });
});

describe("account discovery", () => {
  it.each(["empty home", "unrelated files"])("returns no accounts for %s", async (scenario) => {
    const directory = await mkdtemp(join(tmpdir(), "usage-empty-"));
    const original = { ...process.env };
    try {
      for (const key of Object.keys(process.env)) delete process.env[key];
      process.env.HOME = directory;
      process.env.USERPROFILE = directory;
      if (scenario === "unrelated files") await writeFile(join(directory, "unrelated.json"), "{}");
      expect(
        await discover(process.env, {
          command: join(directory, "absent-opencode"),
          args: [],
          env: process.env,
        }),
      ).toEqual([]);
    } finally {
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, original);
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it.each([401, 403])("reports an existing login rejected with HTTP %i", async (status) => {
  const previous = process.env["ZAI_API_KEY"];
  try {
    process.env["ZAI_API_KEY"] = "fixture-rejected-login";
    const report = await fetchUsage(
      { store: "env", locator: "ZAI_API_KEY" },
      async () => new Response(null, { status }),
    );
    expect(report).toEqual({ status: "unavailable", problem: { kind: "rejected", status } });
  } finally {
    if (previous === undefined) delete process.env["ZAI_API_KEY"];
    else process.env["ZAI_API_KEY"] = previous;
  }
});

describe("usage input", () => {
  it("holds no key, and no field a fetch cannot resolve", () => {
    const refused = [
      { store: "opencode", integration: "zai-coding-plan", key: "unused" },
      { store: "opencode", integration: "zai-coding-plan", apiKey: "unused" },
      { store: "credentials" },
      { store: "env" },
      { store: "opencode", integration: "my-zai" },
      {},
    ];
    for (const input of refused) expect(inputSchema.safeParse(input).success).toBe(false);
    expect(
      inputSchema.safeParse({
        store: "opencode",
        integration: "zai-coding-plan",
        credentialId: "cred_0",
      }).success,
    ).toBe(true);
    expect(
      inputSchema.safeParse({ store: "unsupported", integration: "zai", reason: "integration" })
        .success,
    ).toBe(true);
  });

  it("is refused at fetch when it is not one this source discovered", async () => {
    const error = await fetchUsage(
      { store: "opencode", integration: "zai-coding-plan", key: "unused" },
      async () => {
        throw new Error("must not fetch");
      },
    ).catch((reason: unknown) => reason);
    expect(String(error)).toBe("Error: Z.ai usage input is not one this source discovered");
  });
});

describe("session discovery", () => {
  it.each([
    "zai-coding-plan/glm-4.7",
    "zai/glm-4.7",
    "zhipuai/glm-4.7",
    "zhipuai-coding-plan/glm-4.7",
  ])(
    "discovers the environment account for OpenCode model %s when no OpenCode holds a login",
    async (model) => {
      const dir = mkdtempSync(join(tmpdir(), "zai-session-"));
      const previous = process.env["ZAI_API_KEY"];
      try {
        process.env["ZAI_API_KEY"] = "session-zai-key";
        const install: OpenCodeInstall = {
          command: join(dir, "absent-opencode"),
          args: [],
          env: process.env,
        };
        expect(
          await discoverSession(
            {
              kind: "session",
              provider: "opencode",
              model,
              env: { HOME: dir, ZAI_API_KEY: "session-zai-key" },
            },
            install,
          ),
        ).toEqual([{ key: "default", input: { store: "env", locator: "ZAI_API_KEY" } }]);
        expect(
          await discoverSession(
            {
              kind: "session",
              provider: "opencode",
              model: "openai/gpt-5.4",
              env: { HOME: dir, ZAI_API_KEY: "session-zai-key" },
            },
            install,
          ),
        ).toEqual([]);
      } finally {
        if (previous === undefined) delete process.env["ZAI_API_KEY"];
        else process.env["ZAI_API_KEY"] = previous;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

// Stands in for the OpenCode CLI: it answers the two commands the source runs, the way OpenCode
// 2.6.0 answers them, and logs every call with the store it was asked about.
const OPENCODE_CLI = `
import { appendFileSync, readFileSync } from "node:fs";
const state = JSON.parse(readFileSync(new URL("./opencode-state.json", import.meta.url), "utf8"));
const command = process.argv.slice(2).join(" ");
const colors = process.env.FORCE_COLOR && !process.env.NO_COLOR;
const store = { dataHome: process.env.XDG_DATA_HOME ?? null, database: process.env.OPENCODE_DB ?? null, colored: Boolean(colors) };
appendFileSync(new URL("./opencode-calls.log", import.meta.url), JSON.stringify({ command, ...store }) + "\\n");
const isolated = (state.byDataHome ?? {})[process.env.XDG_DATA_HOME];
if (command === "--version" && state.hangs) setInterval(() => {}, 60_000);
else if (command === "--version" && state.version)
  console.log(colors && state.coloredVersion ? state.coloredVersion : state.version);
else if (command === "auth export --standalone" && isolated !== undefined) process.stdout.write(isolated);
else if (command === "auth export --standalone" && state.exported !== undefined)
  process.stdout.write(state.exported);
else {
  console.error("opencode auth");
  process.exit(1);
}
`;

interface Credential {
  id?: string;
  integrationID: string;
  value: unknown;
  active?: boolean;
}

interface State {
  version?: string;
  exported?: string;
  byDataHome?: Record<string, string>;
  hangs?: boolean;
}

interface Call {
  command: string;
  dataHome: string | null;
  database: string | null;
  colored: boolean;
}

const STORE_LOGIN = { store: "opencode", integration: "zai-coding-plan", credentialId: "cred_0" };
/** What discovery records for a store it could not read: no record, no key. */
const UNREAD_STORE = { store: "opencode", integration: "zai-coding-plan" };
const STORE_ACCOUNT = {
  key: LOCAL_KEY,
  harness: "OpenCode",
  provider: "opencode",
  input: STORE_LOGIN,
};

let fixtureDirectory: string;
let install: OpenCodeInstall;
let savedEnv: Record<string, string | undefined>;
const MANAGED_ENV = [
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "Z_AI_API_KEY",
  "ZAI_API_KEY",
  "GLM_API_KEY",
  "ZAI_USAGE_ACCOUNT",
  "PASEO_OPENCODE_SERVER_URL",
];

async function installState(state: State) {
  await writeFile(join(fixtureDirectory, "opencode-state.json"), JSON.stringify(state));
}

/** OpenCode 2 lists its own logins, one record per sign-in. */
function openCode2(credentials: Credential[]) {
  return installState({
    version: "opencode v2.6.0",
    exported: JSON.stringify(
      credentials.map((credential, index) => ({
        id: `cred_${index}`,
        label: "API key",
        active: true,
        ...credential,
      })),
    ),
  });
}

const planLogin = (key: string, active = true): Credential => ({
  integrationID: "zai-coding-plan",
  value: { type: "key", key },
  active,
});

async function openCodeCalls(): Promise<Call[]> {
  const log = await readFile(join(fixtureDirectory, "opencode-calls.log"), "utf8").catch(() => "");
  return log
    .trimEnd()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Call);
}

/** The environment an OpenCode session inherits from the daemon. */
const sessionEnv = (extra: Record<string, string> = {}) =>
  ({ ...process.env, ...extra }) as Record<string, string>;
const session = (model: string, env: Record<string, string> = sessionEnv()) => ({
  kind: "session" as const,
  provider: "opencode",
  model,
  env,
});

describe("OpenCode login", () => {
  beforeEach(async () => {
    fixtureDirectory = await mkdtemp(join(tmpdir(), "zai-opencode-"));
    savedEnv = Object.fromEntries(MANAGED_ENV.map((key) => [key, process.env[key]]));
    for (const key of MANAGED_ENV) delete process.env[key];
    process.env.HOME = fixtureDirectory;
    process.env.USERPROFILE = fixtureDirectory;
    const cli = join(fixtureDirectory, "opencode.mjs");
    await writeFile(cli, OPENCODE_CLI);
    install = { command: process.execPath, args: [cli], env: process.env };
  });
  afterEach(async () => {
    for (const key of MANAGED_ENV) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await rm(fixtureDirectory, { recursive: true, force: true });
  });

  it("reads the active Coding Plan login and ignores an inactive duplicate", async () => {
    await openCode2([planLogin("inactive-key", false), planLogin("active-key")]);
    const accounts = await discover(process.env, install);
    expect(accounts).toEqual([
      {
        key: LOCAL_KEY,
        harness: "OpenCode",
        provider: "opencode",
        input: { store: "opencode", integration: "zai-coding-plan", credentialId: "cred_1" },
      },
    ]);
    expect(JSON.stringify(accounts)).not.toContain("active-key");
    const { requests, fetchApi } = upstream({
      [QUOTA_URL]: () => jsonResponse(SAMPLE),
      [PLAN_URL]: planList,
    });
    const report = await fetchUsage(accounts[0]!.input, fetchApi, install);
    expect(report).toMatchObject({
      status: "available",
      planLabel: "GLM Coding Lite",
      windows: SAMPLE_WINDOWS,
      balances: SAMPLE_BALANCES,
    });
    expect(requests.map((request) => request.authorization)).toEqual([
      "Bearer active-key",
      "Bearer active-key",
    ]);
    expect(JSON.stringify(report)).not.toContain("active-key");
    // --standalone keeps the listing from starting OpenCode's background service.
    expect((await openCodeCalls()).map((call) => call.command)).toEqual([
      "--version",
      "auth export --standalone",
      "--version",
      "auth export --standalone",
    ]);
  });

  it("reads the store again on refresh, so a rotated key is used", async () => {
    await openCode2([planLogin("first-key", false), planLogin("second-key")]);
    const accounts = await discover(process.env, install);
    await openCode2([planLogin("first-key", false), planLogin("rotated-key")]);
    expect(await discover(process.env, install)).toEqual(accounts);
    const { requests, fetchApi } = upstream({ [QUOTA_URL]: () => jsonResponse(SAMPLE) });
    const report = await fetchUsage(accounts[0]!.input, fetchApi, install);
    expect(report.status).toBe("available");
    expect(requests.map((request) => request.authorization)).toEqual([
      "Bearer rotated-key",
      "Bearer rotated-key",
    ]);
    expect(JSON.stringify(report)).not.toContain("rotated-key");
  });

  it("keeps the account through a new sign-in, which changes OpenCode's record", async () => {
    await installState({
      version: "opencode v2.6.0",
      exported: JSON.stringify([
        { id: "cred_old", label: "API key", active: true, ...planLogin("old-key") },
      ]),
    });
    const [before] = await discover(process.env, install);
    await openCode2([planLogin("new-key")]);
    const [after] = await discover(process.env, install);
    expect(before!.input).toEqual({ ...STORE_LOGIN, credentialId: "cred_old" });
    expect(after!.input).toEqual(STORE_LOGIN);
    expect(after!.key).toBe(before!.key);
  });

  it("reads the record discovery named when an integration has two active logins", async () => {
    await openCode2([planLogin("first-key"), planLogin("second-key")]);
    await expect(discover(process.env, install)).rejects.toThrow("multiple active");
    const { requests, fetchApi } = upstream({ [QUOTA_URL]: () => jsonResponse(SAMPLE) });
    await fetchUsage({ ...STORE_LOGIN, credentialId: "cred_1" }, fetchApi, install);
    expect(requests.map((request) => request.authorization)).toEqual([
      "Bearer second-key",
      "Bearer second-key",
    ]);
  });

  it("gives an OpenCode session on a Coding Plan model the store login, not the environment's key", async () => {
    await openCode2([planLogin("store-key")]);
    process.env["ZAI_API_KEY"] = "environment-key";
    const accounts = await discoverSession(session("zai-coding-plan/glm-4.7"), install);
    expect(accounts).toEqual([STORE_ACCOUNT]);
    expect(JSON.stringify(accounts)).not.toContain("environment-key");
    const { requests, fetchApi } = upstream({ [QUOTA_URL]: () => jsonResponse(SAMPLE) });
    await fetchUsage(accounts[0]!.input, fetchApi, install);
    expect(requests.map((request) => request.authorization)).toEqual([
      "Bearer store-key",
      "Bearer store-key",
    ]);
  });

  it("leaves other models and providers alone without invoking the CLI", async () => {
    await openCode2([planLogin("plan-key")]);
    for (const scope of [
      session("openai/gpt-5.4"),
      { kind: "session" as const, provider: "opencode", env: sessionEnv() },
      {
        kind: "session" as const,
        provider: "claude",
        model: "zai-coding-plan/glm-4.7",
        env: sessionEnv(),
      },
    ]) {
      expect(await discoverSession(scope, install)).toEqual([]);
    }
    expect(await openCodeCalls()).toEqual([]);
  });

  it("reads the store a session's data home and database select", async () => {
    const customData = join(fixtureDirectory, "session-data");
    const database = join(fixtureDirectory, "session.db");
    const listing = (id: string, key: string) =>
      JSON.stringify([{ id, label: "API key", active: true, ...planLogin(key) }]);
    await installState({
      version: "opencode v2.6.0",
      exported: listing("cred_default", "default-key"),
      byDataHome: { [customData]: listing("cred_isolated", "isolated-key") },
    });
    const env = sessionEnv({ XDG_DATA_HOME: customData, OPENCODE_DB: database });
    const accounts = await discoverSession(session("zai-coding-plan/glm-4.7", env), install);
    expect(accounts).toEqual([
      {
        key: LOCAL_KEY,
        harness: "OpenCode",
        provider: "opencode",
        input: {
          store: "opencode",
          integration: "zai-coding-plan",
          credentialId: "cred_isolated",
          dataHome: customData,
          database,
        },
      },
    ]);
    const { requests, fetchApi } = upstream({ [QUOTA_URL]: () => jsonResponse(SAMPLE) });
    expect((await fetchUsage(accounts[0]!.input, fetchApi, install)).status).toBe("available");
    expect(requests.map((request) => request.authorization)).toEqual([
      "Bearer isolated-key",
      "Bearer isolated-key",
    ]);
    // Discovery and fetch ask about the session's store, not the daemon's.
    const asked = { dataHome: customData, database, colored: false };
    expect(await openCodeCalls()).toEqual([
      { command: "--version", ...asked },
      { command: "auth export --standalone", ...asked },
      { command: "--version", ...asked },
      { command: "auth export --standalone", ...asked },
    ]);
  });

  it("does not substitute the daemon key for an empty OpenCode 2 store", async () => {
    await openCode2([{ integrationID: "openai", value: { type: "key", key: "other-key" } }]);
    process.env.ZAI_API_KEY = "environment-key";
    expect(await discoverSession(session("zai-coding-plan/glm-4.7"), install)).toEqual([]);
  });

  it("selects a distinct configured store without a model and refuses relative stores", async () => {
    const dataHome = join(fixtureDirectory, "other");
    await openCode2([planLogin("test-only")]);
    const account = await discoverSession(
      { kind: "session", provider: "opencode", env: { XDG_DATA_HOME: dataHome } },
      install,
    );
    expect(account[0]?.input).toMatchObject({
      store: "opencode",
      integration: "zai-coding-plan",
      dataHome,
    });
    await expect(
      discoverSession(session("zai-coding-plan/glm-5.4", { OPENCODE_DB: "session.db" }), install),
    ).rejects.toThrow("session-relative");
    expect(
      await discoverSession(
        { ...session("zai-coding-plan/glm-5.4"), launch: { command: "unrelated", args: [] } },
        install,
      ),
    ).toEqual([]);
  });

  it("gives a session on OpenCode 1 the environment key", async () => {
    await installState({ version: "1.19.5" });
    process.env["ZAI_API_KEY"] = "environment-key";
    expect(await discoverSession(session("zai-coding-plan/glm-4.7"), install)).toEqual([
      { key: "default", input: { store: "env", locator: "ZAI_API_KEY" } },
    ]);
  });

  it("does not hand a session another account's environment key", async () => {
    await openCode2([{ integrationID: "openai", value: { type: "key", key: "other-key" } }]);
    expect(
      await discoverSession(
        session("zai-coding-plan/glm-4.7", sessionEnv({ ZAI_API_KEY: "session-only" })),
        install,
      ),
    ).toEqual([]);
  });

  it("reads no login for a session on an explicit OpenCode server", async () => {
    await openCode2([planLogin("plan-key")]);
    process.env["ZAI_API_KEY"] = "environment-key";
    expect(
      await discoverSession(
        session(
          "zai-coding-plan/glm-4.7",
          sessionEnv({ PASEO_OPENCODE_SERVER_URL: "http://127.0.0.1:4096" }),
        ),
        install,
      ),
    ).toEqual([]);
    expect(await openCodeCalls()).toEqual([]);
  });

  it.each<[string, State | null]>([
    ["is not installed", null],
    ["is OpenCode 1", { version: "1.19.5" }],
    ["does not answer its version", {}],
  ])("reads no OpenCode login when OpenCode %s", async (_name, state) => {
    if (state) await installState(state);
    const target: OpenCodeInstall = state
      ? install
      : { ...install, command: join(fixtureDirectory, "absent-opencode"), args: [] };
    expect(await discover(process.env, target)).toEqual([]);
  });

  it.each<[string, State]>([
    ["has no login listing", { version: "opencode v2.0.10" }],
    ["answers with something else", { version: "opencode v2.6.0", exported: "not JSON" }],
    [
      "lists logins in another shape",
      {
        version: "opencode v2.6.0",
        exported: JSON.stringify({ "zai-coding-plan": "listed-secret" }),
      },
    ],
  ])("keeps a card for the Coding Plan login when OpenCode 2 %s", async (_name, state) => {
    await installState(state);
    process.env["ZAI_API_KEY"] = "environment-key";
    const accounts = await discover(process.env, install);
    // The environment login is unaffected by a store that cannot be read.
    expect(accounts.map((account) => account.input)).toEqual([
      { store: "env", locator: "ZAI_API_KEY" },
      UNREAD_STORE,
    ]);
    const { requests, fetchApi } = upstream({ [QUOTA_URL]: () => jsonResponse(SAMPLE) });
    const failure = await fetchUsage(accounts[1]!.input, fetchApi, install).catch(
      (reason: unknown) => reason,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain("OpenCode could not list its logins");
    expect(JSON.stringify(failure, Object.getOwnPropertyNames(failure))).not.toContain(
      "listed-secret",
    );
    expect(requests).toEqual([]);
  });

  it("puts no other login in place of a session's store that cannot be read", async () => {
    await installState({ version: "opencode v2.6.0", exported: "not JSON" });
    process.env["ZAI_API_KEY"] = "environment-key";
    const accounts = await discoverSession(session("zai-coding-plan/glm-4.7"), install);
    expect(accounts).toEqual([
      { key: LOCAL_KEY, harness: "OpenCode", provider: "opencode", input: UNREAD_STORE },
    ]);
    expect(JSON.stringify(accounts)).not.toContain("environment-key");
  });

  it("keeps the card when OpenCode does not answer its version check", async () => {
    await installState({ hangs: true });
    const [account] = await discover(process.env, install);
    expect(account!.input).toEqual(UNREAD_STORE);
    await expect(
      fetchUsage(account!.input, async () => jsonResponse(SAMPLE), install),
    ).rejects.toThrow("did not report its version in time");
  }, 20_000);

  it.each<[string, string, unknown, string]>([
    [
      "the legacy zai integration",
      "zai",
      { type: "key", key: "legacy-secret" },
      "Z.ai quota is read for a zai-coding-plan login only. The zai login is not read.",
    ],
    [
      "the regional zhipuai integration",
      "zhipuai",
      { type: "key", key: "regional-secret" },
      "Z.ai quota is read from api.z.ai only. The zhipuai login is a regional integration, and its key is not sent there.",
    ],
    [
      "the regional zhipuai-coding-plan integration",
      "zhipuai-coding-plan",
      { type: "key", key: "regional-secret" },
      "Z.ai quota is read from api.z.ai only. The zhipuai-coding-plan login is a regional integration, and its key is not sent there.",
    ],
    [
      "a sign-in on zai-coding-plan",
      "zai-coding-plan",
      { type: "oauth", access: "oauth-access", refresh: "oauth-refresh", expires: 0 },
      "OpenCode keeps a credential other than an API key for zai-coding-plan. Only an API key is read.",
    ],
  ])(
    "says why the login on %s is not read, without a request",
    async (_name, integrationID, value, detail) => {
      await openCode2([{ integrationID, value }]);
      const [account] = await discover(process.env, install);
      expect(account).toMatchObject({
        key: /^[a-f0-9]{64}$/,
        harness: "OpenCode",
        provider: "opencode",
      });
      expect(JSON.stringify(account)).not.toMatch(
        /legacy-secret|regional-secret|oauth-access|oauth-refresh/,
      );
      const { requests, fetchApi } = upstream({});
      expect(await fetchUsage(account!.input, fetchApi, install)).toEqual({
        status: "unavailable",
        problem: { kind: "no_quota", detail },
      });
      expect(requests).toEqual([]);
    },
  );

  it("treats a key login without a key as no login, and a login it cannot read as unsupported", async () => {
    await openCode2([planLogin("")]);
    expect(await discover(process.env, install)).toEqual([]);
    await openCode2([{ integrationID: "zai-coding-plan", value: "unreadable-secret-shape" }]);
    const [account] = await discover(process.env, install);
    expect(account!.input).toEqual({
      store: "unsupported",
      integration: "zai-coding-plan",
      reason: "credential",
    });
    expect(JSON.stringify(account)).not.toContain("unreadable-secret-shape");
  });

  it("reads no login on an integration it does not know", async () => {
    await openCode2([{ integrationID: "my-zai", value: { type: "key", key: "custom-secret" } }]);
    const accounts = await discover(process.env, install);
    expect(accounts).toEqual([]);
    expect(JSON.stringify(accounts)).not.toContain("custom-secret");
  });

  it("joins the daemon's Coding Plan login to the account ZAI_USAGE_ACCOUNT names", async () => {
    await openCode2([planLogin("plan-key")]);
    process.env["ZAI_USAGE_ACCOUNT"] = "alex-personal-plan";
    // The key comes from the name alone, so every host that sets it shows this one account.
    const shared = {
      ...STORE_ACCOUNT,
      key: `shared.${hashAccountKey("alex-personal-plan")}`,
      label: "Shared account",
    };
    expect(await discover(process.env, install)).toEqual([shared]);
    expect(await discoverSession(session("zai-coding-plan/glm-4.7"), install)).toEqual([shared]);
  });

  it("applies the association to the daemon's own Coding Plan login only", async () => {
    const customData = join(fixtureDirectory, "isolated-data");
    const listing = (id: string, key: string) =>
      JSON.stringify([{ id, label: "API key", active: true, ...planLogin(key) }]);
    await installState({
      version: "opencode v2.6.0",
      exported: listing("cred_0", "plan-key"),
      byDataHome: { [customData]: listing("cred_1", "isolated-key") },
    });
    const [local] = await discover(process.env, install);
    process.env["ZAI_USAGE_ACCOUNT"] = "alex-personal-plan";
    process.env["ZAI_API_KEY"] = "environment-key";
    const shared = `shared.${hashAccountKey("alex-personal-plan")}`;
    const [environment, store] = await discover(process.env, install);
    expect(environment!.key).not.toBe(shared);
    expect(store!.key).toBe(shared);
    const isolatedEnv = sessionEnv({ XDG_DATA_HOME: customData });
    const [isolated] = await discoverSession(
      session("zai-coding-plan/glm-4.7", isolatedEnv),
      install,
    );
    expect(isolated!.key).not.toBe(shared);
    expect(isolated!.key).not.toBe(local!.key);
    // A session's environment does not configure the daemon, and a malformed name names nothing.
    delete process.env["ZAI_USAGE_ACCOUNT"];
    const namedEnv = sessionEnv({ ZAI_USAGE_ACCOUNT: "alex-personal-plan" });
    const [namedBySession] = await discoverSession(
      session("zai-coding-plan/glm-4.7", namedEnv),
      install,
    );
    expect(namedBySession!.key).toBe(local!.key);
    process.env["ZAI_USAGE_ACCOUNT"] = "has spaces";
    expect((await discover(process.env, install))[1]!.key).toBe(local!.key);
  });

  it("keeps each login a separate local account", async () => {
    await openCode2([planLogin("plan-key")]);
    process.env["ZAI_API_KEY"] = "environment-key";
    const [environment, store] = await discover(process.env, install);
    expect(environment!.key).not.toBe(store!.key);
    // The same store seen through a session is the same account.
    const [seen] = await discoverSession(session("zai-coding-plan/glm-4.7"), install);
    expect(seen!.key).toBe(store!.key);
  });

  it.each<[string, () => Response, RegExp]>([
    ["is not JSON", () => new Response("not JSON"), /Z\.ai quota response is not JSON/],
    ["has no limits", limitsOf([]), /no readable limit/],
    [
      "lists only limits it cannot read",
      limitsOf([{ type: "TOKEN_LIMIT", unit: 1, number: 1, usage: 1 }]),
      /no readable limit: TOKEN_LIMIT \/ 1 \/ 1 is not interpreted/,
    ],
    [
      "is a service error",
      () => jsonResponse({ success: false, code: 500, msg: "boom" }),
      /Z\.ai quota API returned code 500/,
    ],
    [
      "fails with HTTP 503",
      () => new Response(null, { status: 503 }),
      /Z\.ai quota API returned 503/,
    ],
  ])(
    "does not let plan metadata stand in for a quota response that %s",
    async (_name, answer, failure) => {
      await openCode2([planLogin("plan-key")]);
      const [account] = await discover(process.env, install);
      const { requests, fetchApi } = upstream({ [QUOTA_URL]: answer, [PLAN_URL]: planList });
      const error = await fetchUsage(account!.input, fetchApi, install).catch(
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toMatch(failure);
      expect(String(error)).not.toContain("plan-key");
      expect(requests.map((request) => request.url)).toEqual([QUOTA_URL, PLAN_URL]);
    },
  );

  it("reports no plan when both endpoints list none", async () => {
    await openCode2([planLogin("plan-key")]);
    const [account] = await discover(process.env, install);
    const { fetchApi } = upstream({
      [QUOTA_URL]: () => jsonResponse({ success: true, code: 200, data: { limits: [] } }),
      [PLAN_URL]: () => jsonResponse({ success: true, code: 200, data: [] }),
    });
    expect(await fetchUsage(account!.input, fetchApi, install)).toEqual({
      status: "unavailable",
      problem: { kind: "no_quota", detail: "No active coding plan" },
    });
  });

  it("reports a login the quota endpoint rejects even when the subscription list accepts it", async () => {
    await openCode2([planLogin("plan-key")]);
    const [account] = await discover(process.env, install);
    const { fetchApi } = upstream({
      [QUOTA_URL]: () => new Response(null, { status: 403 }),
      [PLAN_URL]: planList,
    });
    expect(await fetchUsage(account!.input, fetchApi, install)).toEqual({
      status: "unavailable",
      problem: { kind: "rejected", status: 403 },
    });
  });

  it("reports a rate limit with the time the service names", async () => {
    await openCode2([planLogin("plan-key")]);
    const [account] = await discover(process.env, install);
    const { fetchApi } = upstream({
      [QUOTA_URL]: () => jsonResponse({}, 429, { "Retry-After": RETRY_AFTER }),
      [PLAN_URL]: planList,
    });
    expect(await fetchUsage(account!.input, fetchApi, install)).toEqual({
      status: "error",
      error: "Z.ai quota API returned 429",
      retryAt: "2100-01-01T00:00:00.000Z",
    });
  });

  it("fails when the login left the store between discovery and fetch", async () => {
    await openCode2([planLogin("plan-key")]);
    const [account] = await discover(process.env, install);
    await openCode2([{ integrationID: "openai", value: { type: "key", key: "other-key" } }]);
    const { requests, fetchApi } = upstream({});
    await expect(fetchUsage(account!.input, fetchApi, install)).rejects.toThrow(
      "Z.ai login no longer exists in OpenCode",
    );
    await installState({ version: "1.19.5" });
    await expect(fetchUsage(account!.input, fetchApi, install)).rejects.toThrow(
      "Z.ai login no longer exists in OpenCode",
    );
    expect(requests).toEqual([]);
  });
});
