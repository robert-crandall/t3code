import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const AcpRegistryDistributionPreference = Schema.Literals(["auto", "binary", "npx", "uvx"]);
export type AcpRegistryDistributionPreference = typeof AcpRegistryDistributionPreference.Type;

const MAX_AI_CREDITS_PATTERN = /^(?:|\d+(?:\.\d+)?)$/;
const MIN_COPILOT_AI_CREDITS = 30;

export const AcpRegistrySettings = makeProviderSettingsSchema(
  {
    source: Schema.Literals(["registry", "local"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("registry")),
      Schema.annotateKey({
        title: "ACP source",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "registry", label: "ACP Registry" },
            { value: "local", label: "Local command" },
          ],
        },
      }),
    ),
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    agentId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Registry agent ID",
        description: "Agent identifier from the official ACP Registry, for example 'devin'.",
        providerSettingsForm: { placeholder: "devin", clearWhenEmpty: "persist" },
      }),
    ),
    commandPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Executable override",
        description:
          "Executable on this environment. For registry agents, this overrides the distribution executable while keeping its arguments and environment.",
        providerSettingsForm: { placeholder: "Registry default", clearWhenEmpty: "omit" },
      }),
    ),
    commandArgs: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    authMethodId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Authentication method",
        description:
          "Optional ACP authentication method ID. By default, the first agent-managed method is selected.",
        providerSettingsForm: { placeholder: "auto", clearWhenEmpty: "omit" },
      }),
    ),
    maxAiCredits: TrimmedString.check(
      Schema.isMaxLength(32),
      Schema.isPattern(MAX_AI_CREDITS_PATTERN),
      Schema.makeFilter(
        (value) =>
          value === "" ||
          (Number.isFinite(Number(value)) && Number(value) >= MIN_COPILOT_AI_CREDITS) ||
          `Max AI credits must be at least ${MIN_COPILOT_AI_CREDITS}.`,
      ),
    ).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Max AI credits",
        description:
          "Soft AI credit limit per Copilot CLI session (minimum 30, requires Copilot CLI 1.0.119+). Leave empty for no limit.",
        providerSettingsForm: {
          placeholder: "Optional",
          clearWhenEmpty: "omit",
          visibleWhen: { field: "agentId", values: ["github-copilot-cli"] },
        },
      }),
    ),
    distribution: AcpRegistryDistributionPreference.pipe(
      Schema.withDecodingDefault(Effect.succeed("auto")),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["source", "agentId", "commandPath", "authMethodId", "maxAiCredits"],
  },
);
export type AcpRegistrySettings = typeof AcpRegistrySettings.Type;

export function isCopilotAcpRegistrySettings(
  settings: Pick<AcpRegistrySettings, "source" | "agentId" | "commandPath">,
): boolean {
  // Local installs launch the binary directly with no registry id, named either
  // for the CLI or for its registry id.
  return settings.source === "local"
    ? /^(?:copilot|github-copilot-cli)(\.exe|\.cmd)?$/i.test(
        settings.commandPath.split(/[\\/]/).pop() ?? "",
      )
    : settings.agentId === "github-copilot-cli";
}
