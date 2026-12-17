import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { execCommand } from "@getpaseo/plugin/server";
import { ZAI_INTEGRATIONS, type ZaiIntegration } from "../shared/input.js";

/** The OpenCode installed for the daemon's user. */
export interface OpenCodeInstall {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/** Non-secret locators that select an OpenCode store other than the daemon's own. */
export interface StoreSelectors {
  dataHome?: string;
  database?: string;
}

/** What OpenCode 2 keeps for one login, reduced to what a single Z.ai read needs. */
export interface OpenCodeLogin {
  integrationID: ZaiIntegration;
  /** OpenCode's record id. It changes when the user signs in again, not when a key rotates. */
  credentialId?: string;
  /** `key` lives for one read. Discovery never returns it. */
  credential: { kind: "key"; key: string } | { kind: "other" };
}

const VERSION = /^(?:opencode\s+)?v?(\d+)\./i;
const CREDENTIAL_ID = /^[A-Za-z0-9._-]{1,128}$/;
const exportSchema = z.array(
  z.object({
    id: z.string().optional(),
    integrationID: z.string(),
    active: z.boolean(),
    value: z.unknown(),
  }),
);
type ExportedLogin = z.infer<typeof exportSchema>[number];
/** The error of a process that Node stopped at its timeout. */
const stoppedSchema = z.object({ killed: z.literal(true) });
const keySchema = z.object({ type: z.literal("key"), key: z.string().min(1) });
const namedKeySchema = z.object({ type: z.literal("key") });

export function installedOpenCode(env: NodeJS.ProcessEnv = process.env): OpenCodeInstall {
  return { command: "opencode", args: [], env };
}

function dataDirectory(env: NodeJS.ProcessEnv): string {
  return env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share");
}

/** The parts of `env` that point OpenCode at another store than `base` does. */
export function storeSelectors(
  env: NodeJS.ProcessEnv,
  base: NodeJS.ProcessEnv = process.env,
): StoreSelectors {
  const dataHome = dataDirectory(env);
  const database = env.OPENCODE_DB;
  if (!isAbsolute(dataHome) || (database && !isAbsolute(database))) {
    throw new Error("Cannot resolve a session-relative OpenCode store");
  }
  return {
    ...(dataHome !== dataDirectory(base) ? { dataHome } : {}),
    ...(database && database !== base.OPENCODE_DB ? { database } : {}),
  };
}

/** The same OpenCode, asked about the store an isolated session uses. */
export function withSelectors(
  install: OpenCodeInstall,
  selectors: StoreSelectors,
): OpenCodeInstall {
  if (!selectors.dataHome && !selectors.database) return install;
  if (selectors.dataHome && !selectors.database && install.env.OPENCODE_DB) {
    throw new Error("The session store conflicts with the daemon database override");
  }
  return {
    ...install,
    env: {
      ...install.env,
      ...(selectors.dataHome ? { XDG_DATA_HOME: selectors.dataHome } : {}),
      ...(selectors.database ? { OPENCODE_DB: selectors.database } : {}),
    },
  };
}

/**
 * Asks OpenCode where it keeps its logins. Only OpenCode 2 lists them itself, and that listing
 * is the only store this source reads: OpenCode 1, a missing OpenCode and an OpenCode that does
 * not answer its version name no store. A version check that is cut off shows nothing, so it
 * throws instead of letting a card disappear.
 */
export async function listsOwnLogins(install: OpenCodeInstall): Promise<boolean> {
  let version: string;
  try {
    const { stdout } = await run(install, ["--version"], { timeout: 5_000 });
    version = stdout.trim();
  } catch (error) {
    if (!stoppedSchema.safeParse(error).success) return false;
    // The command error can include private stderr. Do not retain it.
    // oxlint-disable-next-line preserve-caught-error
    throw new Error("OpenCode did not report its version in time.");
  }
  return Number(VERSION.exec(version)?.[1] ?? 1) === 2;
}

/**
 * The active Z.ai logins of OpenCode 2, selected in memory from a listing that holds every
 * secret OpenCode keeps. The listing is never logged or returned, and a login on an integration
 * this source does not know is dropped with its value. A failed listing throws, because it does
 * not show which logins OpenCode has.
 */
export async function readLogins(install: OpenCodeInstall): Promise<OpenCodeLogin[]> {
  let listed: ExportedLogin[];
  try {
    // Without --standalone the command starts OpenCode's background service and leaves it running.
    const { stdout } = await run(install, ["auth", "export", "--standalone"], {
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const parsed = exportSchema.safeParse(JSON.parse(stdout));
    if (!parsed.success) throw new Error("unreadable listing");
    listed = parsed.data;
  } catch {
    // The command's output holds every secret, so its error is not passed on.
    throw new Error("OpenCode could not list its logins. OpenCode 2.0.20 or newer is required.");
  }
  return listed.flatMap(toLogin);
}

/** Runs OpenCode for plain output. OpenCode 2 colors it when the environment forces colors. */
function run(
  install: OpenCodeInstall,
  args: string[],
  options: { timeout: number; maxBuffer?: number },
) {
  return execCommand(install.command, [...install.args, ...args], {
    ...options,
    env: { ...install.env, NO_COLOR: "1" },
  });
}

function isZaiIntegration(value: string): value is ZaiIntegration {
  return (ZAI_INTEGRATIONS as readonly string[]).includes(value);
}

function toLogin(entry: ExportedLogin): OpenCodeLogin[] {
  if (!entry.active || !isZaiIntegration(entry.integrationID)) return [];
  const credentialId = entry.id && CREDENTIAL_ID.test(entry.id) ? entry.id : undefined;
  const key = keySchema.safeParse(entry.value);
  if (key.success) {
    return [
      {
        integrationID: entry.integrationID,
        credentialId,
        credential: { kind: "key", key: key.data.key },
      },
    ];
  }
  // A `key` login without a usable key is no login. Anything else is not read.
  if (namedKeySchema.safeParse(entry.value).success) return [];
  return [{ integrationID: entry.integrationID, credentialId, credential: { kind: "other" } }];
}
