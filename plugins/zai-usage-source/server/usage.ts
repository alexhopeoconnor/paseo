import { promises as fs } from "node:fs";
import { hostname, homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  hashAccountKey,
  isWrapperLaunch,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import {
  inputSchema,
  READ_INTEGRATION,
  zaiIntegrationOf,
  ZAI_INTEGRATIONS,
  type UsageInput,
  type ZaiIntegration,
} from "../shared/input.js";
import {
  installedOpenCode,
  listsOwnLogins,
  readLogins,
  storeSelectors,
  withSelectors,
  type OpenCodeInstall,
  type OpenCodeLogin,
  type StoreSelectors,
} from "./opencode.js";

const PLAN_URL = "https://api.z.ai/api/biz/subscription/list";
const QUOTA_URL = "https://api.z.ai/api/monitor/usage/quota/limit";
/** Each request keeps this long. OpenCode's two commands take at most 15 seconds before them. */
const REQUEST_MS = 15_000;
const MIN_REQUEST_MS = 2_000;
const ENV_LOCATORS = ["Z_AI_API_KEY", "ZAI_API_KEY", "GLM_API_KEY"] as const;
const ASSOCIATION = /^[A-Za-z0-9._-]{1,64}$/;
const SHARED_LABEL = "Shared account";
const credits = new Intl.NumberFormat("en-US", { maximumFractionDigits: 8 });

type LegacyInput = Extract<UsageInput, { store: "env" | "file" }>;
type OpenCodeInput = Extract<UsageInput, { store: "opencode" }>;
type UnsupportedInput = Extract<UsageInput, { store: "unsupported" }>;

const ApiOptionalStringSchema = z.preprocess(
  (value) => (value == null ? undefined : value),
  z.coerce.string().optional(),
);

const ZaiRejectedLoginSchema = z.object({
  success: z.literal(false),
  code: z.literal([401, 403]),
});

const ZaiUsageResponseSchema = z.object({
  data: z
    .array(
      z.object({
        productName: ApiOptionalStringSchema,
        status: ApiOptionalStringSchema,
        purchaseTime: ApiOptionalStringSchema,
        valid: ApiOptionalStringSchema,
      }),
    )
    .optional(),
});

/** The credentials file the `glm-acp-agent` CLI writes. */
const ZaiCredentialsSchema = z.object({
  z_ai_api_key: z.string().optional(),
});

/** A request the service refused without an HTTP status. */
const ZaiServiceErrorSchema = z.object({ success: z.literal(false), code: z.number() });

const ZaiQuotaResponseSchema = z.object({
  success: z.literal(true),
  code: z.literal(200),
  data: z.object({ limits: z.array(z.unknown()) }),
});

/** A limit row is checked one field at a time, so a changed row cannot pass as a limit. */
const ZaiLimitRowSchema = z.object({
  type: z.unknown(),
  unit: z.unknown(),
  number: z.unknown(),
  usage: z.unknown().optional(),
  currentValue: z.unknown().optional(),
  remaining: z.unknown().optional(),
  percentage: z.unknown().optional(),
  nextResetTime: z.unknown().optional(),
});
type LimitRow = z.infer<typeof ZaiLimitRowSchema>;

/**
 * The Coding Plan limits Z.ai reports, in the order the card lists them whatever order the
 * response uses. A `(type, unit, number)` triple names a limit; nothing else is interpreted.
 */
const LIMITS = [
  {
    id: "five_hour",
    label: "Five-hour",
    shortLabel: "5h",
    durationSeconds: 18_000,
    type: "CREDIT_LIMIT",
    unit: 3,
    number: 5,
  },
  {
    id: "weekly",
    label: "Weekly",
    shortLabel: "wk",
    durationSeconds: 604_800,
    type: "CREDIT_LIMIT",
    unit: 6,
    number: 1,
  },
] as const;

/** One plan limit in the shape the card shows. `notes` say what the numbers leave open. */
interface LimitReading {
  window: UsageWindow;
  balance: UsageBalance | null;
  notes: UsageDetail[];
}

export async function fetchUsage(
  input: unknown,
  fetchApi: typeof fetch = fetch,
  install: OpenCodeInstall = installedOpenCode(),
): Promise<UsageReport> {
  const located = inputSchema.safeParse(input);
  if (!located.success) throw new Error("Z.ai usage input is not one this source discovered");
  const locatedInput = located.data;
  if (locatedInput.store === "unsupported")
    return unavailable({ kind: "no_quota", detail: unsupportedDetail(locatedInput) });
  if (locatedInput.store === "opencode") return readOpenCode(locatedInput, fetchApi, install);
  return readLegacy(locatedInput, fetchApi);
}

/** An OpenCode login this source does not read says why, and nothing is sent anywhere. */
function unsupportedDetail(input: UnsupportedInput): string {
  if (input.reason === "credential") return credentialDetail(input.integration);
  if (input.integration === "zhipuai" || input.integration === "zhipuai-coding-plan")
    return `Z.ai quota is read from api.z.ai only. The ${input.integration} login is a regional integration, and its key is not sent there.`;
  return `Z.ai quota is read for a ${READ_INTEGRATION} login only. The ${input.integration} login is not read.`;
}

function credentialDetail(integration: ZaiIntegration): string {
  return `OpenCode keeps a credential other than an API key for ${integration}. Only an API key is read.`;
}

async function readLegacy(input: LegacyInput, fetchApi: typeof fetch): Promise<UsageReport> {
  const token = await readToken(input);
  if (!token) throw new Error("Z.ai login store no longer exists");
  return fetchPlanLimits(token, fetchApi, REQUEST_MS);
}

/**
 * The login OpenCode serves the integration with, read again so a key that rotated since
 * discovery is used. Nothing else stands in for it: the limits decide, and a plan the
 * subscription list accepts does not stand in for limits that did not arrive.
 */
async function readOpenCode(
  input: OpenCodeInput,
  fetchApi: typeof fetch,
  install: OpenCodeInstall,
): Promise<UsageReport> {
  const started = Date.now();
  const target = withSelectors(install, input);
  if (!(await listsOwnLogins(target))) throw new Error("Z.ai login no longer exists in OpenCode");
  const login = selectLogin(await readLogins(target), input.integration, input.credentialId);
  if (!login) throw new Error("Z.ai login no longer exists in OpenCode");
  if (login.credential.kind !== "key")
    return unavailable({ kind: "no_quota", detail: credentialDetail(input.integration) });
  const key = login.credential.key;
  // The daemon gives a refresh 20 seconds. OpenCode's commands share that time with the requests.
  const requestMs = Math.max(MIN_REQUEST_MS, REQUEST_MS - (Date.now() - started));
  return fetchPlanLimits(key, fetchApi, requestMs);
}

// A plan label may decorate a quota reading. It cannot establish freshness.
async function fetchPlanLimits(
  key: string,
  fetchApi: typeof fetch,
  requestMs: number,
): Promise<UsageReport> {
  const [quota, plan] = await Promise.all([
    attempt(() => readQuota(key, fetchApi, requestMs)),
    attempt(() => readPlan(key, fetchApi, requestMs)),
  ]);
  if (!quota.ok) throw quota.error;
  // An empty subscription list cannot turn a failed refresh into a missing account.
  if (quota.value === null) {
    if (plan.ok && plan.value.status === "unavailable" && plan.value.problem.kind === "no_quota")
      return plan.value;
    throw new Error("Z.ai quota response has no readable limit");
  }
  if (quota.value.status !== "available") return quota.value;
  return withPlan(quota.value, plan.ok ? plan.value : undefined);
}

/** Quota limits carry the plan's name and details when the subscription list arrived with them. */
function withPlan(limits: UsageReport, plan: UsageReport | undefined): UsageReport {
  if (limits.status !== "available") return limits;
  const named = plan?.status === "available" ? plan : undefined;
  return {
    ...limits,
    planLabel: named?.planLabel,
    details: [...(named?.details ?? []), ...(limits.details ?? [])],
  };
}

/** A reading and whether it arrived, so a second one gets its turn before a failure passes on. */
type Attempt<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function attempt<T>(read: () => Promise<T>): Promise<Attempt<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    return { ok: false, error };
  }
}

function request(token: string, timeoutMs: number): RequestInit {
  return {
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  };
}

/**
 * The Coding Plan limits. The percentage is Z.ai's own; `usage` is the capacity, not the amount
 * used, and each number is kept as reported because the fields round separately.
 */
async function readQuota(
  token: string,
  fetchApi: typeof fetch,
  timeoutMs: number,
  now = Date.now(),
): Promise<UsageReport | null> {
  const response = await fetchApi(QUOTA_URL, request(token, timeoutMs)).catch(() => {
    throw new Error("Z.ai quota request did not complete");
  });
  if (response.status === 401 || response.status === 403)
    return unavailable({ kind: "rejected", status: response.status });
  if (response.status === 429) return rateLimited(response, "quota", now);
  if (!response.ok) throw new Error(`Z.ai quota API returned ${response.status}`);
  const body = await decode(response, "Z.ai quota response is not JSON");
  const refused = ZaiServiceErrorSchema.safeParse(body);
  if (refused.success) return serviceFailure(refused.data.code, "quota");
  const quota = ZaiQuotaResponseSchema.safeParse(body);
  if (!quota.success) throw new Error("Z.ai quota response has no limits list");
  if (quota.data.data.limits.length === 0) return null;
  return reportLimits(quota.data.data.limits, now);
}

/** The plan's name and details. A login the list rejects or lists without a plan is unavailable. */
async function readPlan(
  token: string,
  fetchApi: typeof fetch,
  timeoutMs: number,
  now = Date.now(),
): Promise<UsageReport> {
  const response = await fetchApi(PLAN_URL, request(token, timeoutMs));
  if (response.status === 401 || response.status === 403)
    return unavailable({ kind: "rejected", status: response.status });
  if (response.status === 429) return rateLimited(response, "usage", now);
  if (!response.ok) throw new Error(`Z.ai usage API returned ${response.status}`);
  const body: unknown = await decode(response, "Z.ai plan response is not JSON");
  const rejected = ZaiRejectedLoginSchema.safeParse(body);
  if (rejected.success) return unavailable({ kind: "rejected", status: rejected.data.code });
  const refused = ZaiServiceErrorSchema.safeParse(body);
  if (refused.success) return serviceFailure(refused.data.code, "usage");
  const resp = ZaiUsageResponseSchema.parse(body);
  const sub = resp.data?.[0];
  if (!sub) return unavailable({ kind: "no_quota", detail: "No active coding plan" });

  const details: UsageDetail[] = [];
  if (sub.status) details.push({ id: "status", label: "Status", value: sub.status });
  if (sub.valid) details.push({ id: "valid", label: "Valid", value: sub.valid });
  if (sub.purchaseTime) {
    details.push({ id: "purchase_time", label: "Purchased", value: sub.purchaseTime });
  }

  return {
    status: "available",
    planLabel: sub.productName || undefined,
    windows: [],
    balances: [],
    details,
  };
}

function serviceFailure(code: number, api: string): UsageReport {
  if (code === 401 || code === 403) return unavailable({ kind: "rejected", status: code });
  throw new Error(`Z.ai ${api} API returned code ${code}`);
}

/** A rate limit fails until the time the service names. The daemon waits for it. */
function rateLimited(response: Response, api: string, now: number): UsageReport {
  const retryAt = retryAfter(response, now);
  return {
    status: "error",
    error: `Z.ai ${api} API returned 429`,
    ...(retryAt ? { retryAt } : {}),
  };
}

function retryAfter(response: Response, now: number): string | undefined {
  const header = response.headers.get("retry-after");
  if (header === null) return undefined;
  const trimmed = header.trim();
  const seconds = /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  const at = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(trimmed);
  return Number.isFinite(at) && at > now && at <= 8.64e15 ? new Date(at).toISOString() : undefined;
}

async function decode(response: Response, failure: string): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error(failure);
  }
}

function reportLimits(rows: unknown[], now: number): UsageReport {
  const matched = new Map<string, LimitRow>();
  const other: string[] = [];
  for (const row of rows) {
    const parsed = ZaiLimitRowSchema.safeParse(row);
    if (!parsed.success) {
      other.push("an unreadable limit is not interpreted");
      continue;
    }
    const definition = LIMITS.find((candidate) => isLimit(parsed.data, candidate));
    if (definition && matched.has(definition.id))
      throw new Error("Z.ai returned a duplicate quota window");
    if (definition) matched.set(definition.id, parsed.data);
    else other.push(`${describeLimit(parsed.data)} is not interpreted`);
  }
  const readings = LIMITS.map((definition) =>
    readLimit(definition, matched.get(definition.id), now),
  );
  const unreadable = other.length ? `: ${other.join("; ")}` : "";
  if (
    !readings.some(
      (reading) => reading.window.usedPct !== null || reading.balance?.remaining != null,
    )
  )
    throw new Error(`Z.ai quota response has no readable limit${unreadable}`);
  return {
    status: "available",
    windows: readings.map((reading) => reading.window),
    balances: readings.flatMap((reading) => (reading.balance ? [reading.balance] : [])),
    details: [
      {
        id: "allowance",
        label: "Allowance",
        value:
          "One plan allowance. The five-hour and weekly limits apply at the same time and are not added together.",
      },
      ...other.map(
        (value, index): UsageDetail => ({
          id: `other_limit_${index}`,
          label: "Other limit",
          value,
        }),
      ),
      ...readings.flatMap((reading) => reading.notes),
    ],
  };
}

function isLimit(row: LimitRow, definition: (typeof LIMITS)[number]): boolean {
  return (
    row.type === definition.type && row.unit === definition.unit && row.number === definition.number
  );
}

/**
 * Names a limit this source cannot read. It comes from the response, so it is kept short and
 * plain.
 */
function describeLimit(row: LimitRow): string {
  return [row.type, row.unit, row.number]
    .map((part) =>
      String(part ?? "?")
        .replace(/[^A-Za-z0-9_.-]/g, "")
        .slice(0, 24),
    )
    .join(" / ");
}

function validPercentage(raw: unknown): number | null {
  if (typeof raw !== "number") return null;
  if (!Number.isFinite(raw) || raw < 0 || raw > 100) {
    throw new Error("Z.ai returned a percentage outside 0–100");
  }
  return raw;
}

function readLimit(
  definition: (typeof LIMITS)[number],
  row: LimitRow | undefined,
  now: number,
): LimitReading {
  const { id, label, shortLabel, durationSeconds } = definition;
  const percentage = validPercentage(row?.percentage);
  const capacity = count(row?.usage);
  const used = count(row?.currentValue);
  const remaining = count(row?.remaining);
  if (capacity !== null && ((used ?? 0) > capacity || (remaining ?? 0) > capacity)) {
    throw new Error("Z.ai returned a credit amount above capacity");
  }
  const resetsAt = resetTime(row?.nextResetTime);
  const tone = toneFromUsedPct(percentage);
  const usageWindow = windowFromUsedPct({
    id,
    label,
    shortLabel,
    durationSeconds,
    utilizationPct: percentage,
    resetsAt,
    tone,
  });
  const balance: UsageBalance | null =
    capacity === null && used === null && remaining === null
      ? null
      : {
          id: `${id}_credits`,
          label,
          shortLabel,
          used,
          remaining,
          limit: capacity,
          unit: "credits",
          resetsAt,
          tone,
        };
  const notes: UsageDetail[] = [];
  if (!row) notes.push({ id: `${id}_missing`, label, value: "Not reported by Z.ai" });
  else if (percentage === null)
    notes.push({
      id: `${id}_unreadable`,
      label,
      value: "Reported in a form this source cannot read",
    });
  if (balance) notes.push(remainingNote(id, label, balance, resetsAt));
  // A reading from before the reset does not show the allowance after it.
  if (resetsAt !== null && Date.parse(resetsAt) <= now)
    notes.push({
      id: `${id}_reset`,
      label,
      value: "Reset time has passed. The next refresh shows the new allowance",
    });
  return { window: usageWindow, balance, notes };
}

/** The remaining allowance in words, because the balance bar shows the used side by default. */
function remainingNote(
  id: string,
  label: string,
  balance: UsageBalance,
  resetsAt: string | null,
): UsageDetail {
  const reset = resetsAt === null ? "; reset time not supplied" : "";
  return { id: `${id}_remaining`, label, value: `${allowance(balance)}${reset}` };
}

function allowance(balance: UsageBalance): string {
  const of = balance.limit == null ? "" : ` of ${amount(balance.limit)}`;
  if (balance.remaining != null) return `${amount(balance.remaining)} credits left${of}`;
  if (balance.used != null)
    return `${amount(balance.used)} credits used${of}; remaining not supplied`;
  return `limit ${amount(balance.limit)} credits`;
}

function amount(value: number | null | undefined): string {
  return value == null ? "an unknown number of" : credits.format(value);
}

/** A number as the response reports it. Anything else is unknown, never zero. */
function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** A reset time arrives in milliseconds. A missing or unusable one stays unknown. */
function resetTime(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1e11 || value > 8.64e15)
    return null;
  return new Date(value).toISOString();
}

/**
 * The Z.ai logins of the daemon's own OpenCode store. A store that cannot be read is not a store
 * without a login: the Coding Plan login is kept, and `fetch` reports the failure on its card
 * while the other logins of this source are unaffected.
 */
async function discoverDefaultStore(install: OpenCodeInstall): Promise<UsageAccount[]> {
  let logins: OpenCodeLogin[];
  try {
    if (!(await listsOwnLogins(install))) return [];
    logins = await readLogins(install);
  } catch {
    return [openCodeAccount(READ_INTEGRATION, undefined, {})];
  }
  return ZAI_INTEGRATIONS.flatMap((integration) => {
    const login = selectLogin(logins, integration);
    return login ? [openCodeAccount(integration, login, {})] : [];
  });
}

/**
 * The Z.ai logins a session uses. An OpenCode session on a Z.ai model uses the login of the
 * store its environment selects. OpenCode 1, a missing OpenCode
 * leaves the key of the environment or the GLM CLI, as before. A store that cannot be read names
 * no login, so nothing else is put in its place.
 */
export async function discoverSession(
  scope: Extract<UsageScope, { kind: "session" }>,
  install: OpenCodeInstall = installedOpenCode(),
): Promise<UsageAccount[]> {
  if (scope.provider === "zai") return discoverFromEnv(scope.env, { matchHostEnv: true });
  if (
    scope.provider !== "opencode" ||
    scope.env.PASEO_OPENCODE_SERVER_URL ||
    isWrapperLaunch({ launch: scope.launch, expectedBinary: "opencode" })
  )
    return [];
  const selectors = storeSelectors(scope.env);
  // Configured provider discovery has locators but no model. Only inspect
  // distinct stores here. Global discovery covers the daemon's own store.
  const configuredStore = !scope.model && (selectors.dataHome || selectors.database);
  const integration = configuredStore ? READ_INTEGRATION : zaiIntegrationOf(scope.model);
  if (!integration) return [];
  const target = withSelectors(install, selectors);
  const inherited = () =>
    configuredStore ? [] : discoverFromEnv(scope.env, { matchHostEnv: true });
  let logins: OpenCodeLogin[];
  try {
    if (!(await listsOwnLogins(target))) return inherited();
    logins = await readLogins(target);
  } catch {
    return [openCodeAccount(integration, undefined, selectors)];
  }
  const login = selectLogin(logins, integration);
  return login ? [openCodeAccount(integration, login, selectors)] : [];
}

export async function discover(
  env: NodeJS.ProcessEnv = process.env,
  install: OpenCodeInstall = installedOpenCode(),
): Promise<UsageAccount[]> {
  const legacy = await discoverFromEnv(env);
  if (env.PASEO_OPENCODE_SERVER_URL) return legacy;
  return [...legacy, ...(await discoverDefaultStore(install))];
}

async function discoverFromEnv(
  env: NodeJS.ProcessEnv,
  { matchHostEnv = false }: { matchHostEnv?: boolean } = {},
): Promise<UsageAccount[]> {
  for (const locator of ENV_LOCATORS) {
    const value = env[locator];
    if (value && (!matchHostEnv || value === process.env[locator])) {
      const input: LegacyInput = { store: "env", locator };
      return [{ key: "default", input }];
    }
  }
  // File store reflects the host CLI login (matching Host -> Usage).
  const home = matchHostEnv ? env.HOME || env.USERPROFILE || homedir() : homedir();
  const credentialsPath = join(
    env.XDG_CONFIG_HOME || join(home, ".config"),
    "glm-acp-agent",
    "credentials.json",
  );
  const credentials: LegacyInput = { store: "file", locator: credentialsPath };
  if (!(await readToken(credentials))) return [];
  const primary = join(
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "glm-acp-agent",
    "credentials.json",
  );
  return [
    {
      key: credentialsPath === primary ? "default" : accountIdentity(credentials).key,
      input: credentials,
    },
  ];
}

/** What `fetch` needs to find the login again. A key is never part of it. */
function loginInput(
  integration: ZaiIntegration,
  login: OpenCodeLogin | undefined,
  selectors: StoreSelectors,
): UsageInput {
  if ((!login || login.credential.kind === "key") && integration === "zai-coding-plan") {
    const credentialId = login?.credentialId;
    return {
      store: "opencode",
      integration,
      ...(credentialId ? { credentialId } : {}),
      ...selectors,
    };
  }
  return {
    store: "unsupported",
    integration,
    reason: integration === READ_INTEGRATION ? "credential" : "integration",
  };
}

function openCodeAccount(
  integration: ZaiIntegration,
  login: OpenCodeLogin | undefined,
  selectors: StoreSelectors,
): UsageAccount {
  const input = loginInput(integration, login, selectors);
  const { key, label } = accountIdentity(input);
  return {
    key,
    ...(label ? { label } : {}),
    harness: "OpenCode",
    provider: "opencode",
    input,
  };
}

/** The login OpenCode serves an integration with. A record discovery named is picked first. */
function selectLogin(
  logins: readonly OpenCodeLogin[],
  integration: ZaiIntegration,
  credentialId?: string,
): OpenCodeLogin | undefined {
  const active = logins.filter((login) => login.integrationID === integration);
  const named = credentialId
    ? active.find((login) => login.credentialId === credentialId)
    : undefined;
  if (credentialId) return named;
  if (active.length > 1) throw new Error("OpenCode has multiple active Z.ai logins");
  return active[0];
}

/**
 * The account a login belongs to. `ZAI_USAGE_ACCOUNT` names one account for the Coding Plan
 * login of the daemon's own OpenCode store, so each host that sets it shows the same account.
 * Every other login is a local account: two hosts or two stores whose locators look alike are
 * not assumed to share one, and nothing is added across them.
 */
function accountIdentity(input: UsageInput): { key: string; label?: string } {
  const named = association(process.env);
  if (named && isDefaultStoreLogin(input))
    return { key: `shared.${hashAccountKey(named)}`, label: SHARED_LABEL };
  const locator: UsageInput = input.store === "opencode" ? withoutRecord(input) : input;
  return { key: hashAccountKey(JSON.stringify({ host: hostname(), input: locator })) };
}

function association(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.ZAI_USAGE_ACCOUNT;
  return value && ASSOCIATION.test(value) ? value : undefined;
}

function isDefaultStoreLogin(input: UsageInput): boolean {
  return (
    input.store === "opencode" &&
    input.integration === READ_INTEGRATION &&
    !input.dataHome &&
    !input.database
  );
}

/** The account outlives OpenCode's record: a new sign-in must not look like a new account. */
function withoutRecord({ credentialId: _record, ...locator }: OpenCodeInput): OpenCodeInput {
  return locator;
}

/**
 * The key comes from the environment or from the credentials file the `glm-acp-agent` CLI
 * writes. The CLI names the variable `Z_AI_API_KEY`; the older `ZAI_API_KEY` spelling is still
 * accepted. Only the three names discovery uses are read, so a locator cannot name another secret.
 */
async function readToken(input: LegacyInput): Promise<string | undefined> {
  if (input.store === "env") {
    return (ENV_LOCATORS as readonly string[]).includes(input.locator)
      ? process.env[input.locator]
      : undefined;
  }
  try {
    const raw: unknown = JSON.parse(await fs.readFile(input.locator, "utf8"));
    return ZaiCredentialsSchema.parse(raw).z_ai_api_key;
  } catch {
    return undefined;
  }
}
