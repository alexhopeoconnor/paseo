import { isWrapperLaunch } from "@getpaseo/plugin/server/usage";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

/**
 * Standard non-secret OS and XDG directory locator environment variables read by usage
 * sources during host discovery. Source-specific locator variables are declared via
 * `UsageSourceRegistration.locatorEnvKeys`.
 *
 * Only these base locator keys plus each source's explicitly declared `locatorEnvKeys`
 * are forwarded into `scope.env`; undeclared provider env entries (such as auth tokens,
 * API keys, and arbitrary custom variables) are excluded by default.
 */
export const BASE_USAGE_DISCOVERY_LOCATOR_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "USER",
  "APPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
] as const;

/** Keep non-owning usage sources from attributing a wrapper/remote OpenCode login to this host. */
export function suppressNonOwningOpenCodeUsage(
  provider: string,
  env: Readonly<Record<string, string | undefined>>,
  launch?: Pick<ProviderLaunch, "command" | "args">,
): boolean {
  return (
    provider === "opencode" &&
    (Boolean(env.PASEO_OPENCODE_SERVER_URL?.trim()) ||
      isWrapperLaunch({ launch, expectedBinary: "opencode" }))
  );
}

export interface SelectProviderUsageEnvInput {
  env: Readonly<Record<string, string | undefined>>;
  configuredEnvKeys?: readonly string[];
  locatorEnvKeys?: readonly string[];
}

/**
 * Resolve the sanitized locator environment for configured-provider host discovery
 * against `BASE_USAGE_DISCOVERY_LOCATOR_ENV_KEYS` plus the source's declared `locatorEnvKeys`,
 * or `null` when the provider configures none of those locator variables.
 */
export function selectProviderUsageEnv({
  env,
  configuredEnvKeys,
  locatorEnvKeys,
}: SelectProviderUsageEnvInput): Record<string, string> | null {
  const allowedKeys = locatorEnvKeys?.length
    ? [...BASE_USAGE_DISCOVERY_LOCATOR_ENV_KEYS, ...locatorEnvKeys]
    : BASE_USAGE_DISCOVERY_LOCATOR_ENV_KEYS;
  const allowedSet: ReadonlySet<string> = new Set(allowedKeys);
  if (
    configuredEnvKeys !== undefined &&
    !configuredEnvKeys.some((key) => env[key] !== undefined && allowedSet.has(key))
  ) {
    return null;
  }
  const filtered: Record<string, string> = {};
  for (const key of allowedSet) {
    const value = env[key];
    if (value !== undefined) filtered[key] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : null;
}
