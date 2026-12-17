import { z } from "zod";

/**
 * The OpenCode integrations that carry Z.ai models. A session's model names one of them before
 * its slash, as in `zai-coding-plan/glm-4.7`.
 */
export const ZAI_INTEGRATIONS = [
  "zai-coding-plan",
  "zai",
  "zhipuai",
  "zhipuai-coding-plan",
] as const;
export type ZaiIntegration = (typeof ZAI_INTEGRATIONS)[number];

/** The integration whose key is read: a Coding Plan key served by api.z.ai. */
export const READ_INTEGRATION: ZaiIntegration = "zai-coding-plan";

export function zaiIntegrationOf(model: string | undefined): ZaiIntegration | undefined {
  const provider = model?.includes("/") ? model.split("/", 1)[0] : undefined;
  return ZAI_INTEGRATIONS.find((integration) => integration === provider);
}

const credentialId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);

/**
 * `env` and `file` locate the key of the GLM CLI and of the daemon's environment. `opencode`
 * locates the login OpenCode 2 keeps for one integration: non-secret store locators and
 * OpenCode's own record id, never the key. `unsupported` is an OpenCode login whose key is not
 * sent to Z.ai.
 */
export const inputSchema = z.discriminatedUnion("store", [
  z.object({ store: z.enum(["env", "file"]), locator: z.string().min(1) }).strict(),
  z
    .object({
      store: z.literal("opencode"),
      integration: z.literal("zai-coding-plan"),
      credentialId: credentialId.optional(),
      dataHome: z.string().min(1).optional(),
      database: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      store: z.literal("unsupported"),
      integration: z.enum(ZAI_INTEGRATIONS),
      reason: z.enum(["integration", "credential"]),
    })
    .strict(),
]);
export type UsageInput = z.infer<typeof inputSchema>;
