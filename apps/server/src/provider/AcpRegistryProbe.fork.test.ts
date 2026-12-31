// oxlint-disable effecttsgo/node-builtin-import -- resolves fixture agent script paths from import.meta.url at module load
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH } from "@t3tools/contracts/acpRegistry";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpRegistryProbeResult,
  listAcpRegistrySessions,
  logoutAcpRegistry,
  makeAcpRegistryTextGeneration,
  normalizeAcpRegistryAuthMethods,
  normalizeAcpRegistryCommands,
  probeAcpRegistryConfiguration,
} from "@t3tools/provider-acp-registry/testing";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";

const instanceId = ProviderInstanceId.make("acpRegistry_codex");
const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../scripts/acp-mock-agent.ts");
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

describe("ACP Registry probe", () => {
  it("omits unsafe truncated auth commands instead of publishing broken shell", () => {
    const methods = normalizeAcpRegistryAuthMethods(
      [
        {
          id: "login",
          name: "Terminal login",
          type: "terminal",
          args: ["x".repeat(2_048)],
        },
      ],
      { command: "/opt/agents/devin", args: ["--acp"] },
    );

    expect(methods[0]).not.toHaveProperty("command");
  });

  it("omits overlong opaque model ids instead of publishing mutated ids", () => {
    const result = acpRegistryProbeResult(instanceId, {
      sessionId: "probe-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {
        sessionId: "probe-session",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "x".repeat(129),
            options: [
              { value: "x".repeat(129), name: "Too long" },
              { value: "valid", name: "Valid" },
            ],
          },
        ],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

    expect(result.models).toEqual([{ id: "valid", name: "Valid", description: null }]);
    expect(result.currentModelId).toBeNull();
  });

  it.each(["config option", "session model state"] as const)(
    "keeps a current model that a large catalog lists last from %s",
    (source) => {
      const models = Array.from({ length: 257 }, (_, index) => ({
        modelId: `model-${index}`,
        name: `Model ${index}`,
      }));
      const result = acpRegistryProbeResult(instanceId, {
        sessionId: "probe-session",
        initializeResult: { protocolVersion: 1 },
        sessionSetupResult: {
          sessionId: "probe-session",
          ...(source === "config option"
            ? {
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "model-256",
                    options: models.map(({ modelId, name }) => ({ value: modelId, name })),
                  },
                ],
              }
            : { models: { currentModelId: "model-256", availableModels: models } }),
        },
        modelConfigId: source === "config option" ? "model" : undefined,
      } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

      expect(result.models).toHaveLength(257);
      expect(result.models[0]?.id).toBe("model-0");
      expect(result.models.at(-1)?.id).toBe("model-256");
      expect(result.currentModelId).toBe("model-256");
    },
  );

  it("keeps every distinct advertised command and de-duplicates the rest", () => {
    const commands = normalizeAcpRegistryCommands([
      {
        name: "create_plan",
        description: " Create a plan ",
        input: { type: "text", hint: " topic " },
      },
      { name: "CREATE_PLAN", description: "duplicate" },
      ...Array.from({ length: 140 }, (_, index) => ({
        name: `command_${index}`,
        description: "",
      })),
      { name: "$late-skill", description: "Advertised after 128 commands" },
    ]);

    expect(commands.slashCommands).toHaveLength(141);
    expect(commands.slashCommands.at(-1)).toEqual({ name: "command_139" });
    expect(commands.slashCommands[0]).toEqual({
      name: "create_plan",
      description: "Create a plan",
      input: { hint: "topic" },
    });
    expect(
      commands.slashCommands.filter((command) => command.name.toLowerCase() === "create_plan"),
    ).toHaveLength(1);
    expect(commands.skills.map((skill) => skill.name)).toEqual(["late-skill"]);
  });

  it("routes advertised commands that match discovered skills into the skill menu", () => {
    expect(
      normalizeAcpRegistryCommands(
        [
          { name: "compact", description: "Compact the conversation" },
          { name: "principle-fix-root-causes", description: "Apply when debugging" },
        ],
        [
          {
            name: "principle-fix-root-causes",
            description: "from disk",
            path: "/home/dev/.agents/skills/principle-fix-root-causes/SKILL.md",
            scope: "user",
          },
          {
            name: "only-on-disk",
            path: "/home/dev/.agents/skills/only-on-disk/SKILL.md",
            scope: "user",
          },
        ],
      ),
    ).toEqual({
      slashCommands: [{ name: "compact", description: "Compact the conversation" }],
      skills: [
        {
          name: "principle-fix-root-causes",
          description: "Apply when debugging",
          path: "/home/dev/.agents/skills/principle-fix-root-causes/SKILL.md",
          scope: "user",
          enabled: true,
        },
      ],
    });
  });

  const pathCase = it.effect.each(["project", "project "]);
  pathCase("preserves edge whitespace in native session directory paths (%j)", (name) => {
    const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
      search: () => Effect.die("unused search"),
      prepare: () => Effect.die("unused prepare"),
      refreshIndex: () => Effect.succeed(false),
      invalidateIndex: () => Effect.void,
      inspect: () => Effect.die("unused inspect"),
      uninstallManagedBinary: () => Effect.die("unused uninstall"),
      resolve: () =>
        Effect.succeed({
          agent: {
            id: "mock-agent",
            name: "Mock Agent",
            version: "1.0.0",
            description: "ACP session management test agent",
            distribution: { npx: { package: "mock-agent@1.0.0" } },
          },
          distribution: "npx" as const,
          spawn: {
            command: "node",
            args: [mockAgentPath],
            env: {
              ...process.env,
              T3_ACP_SESSION_LIFECYCLE: "1",
              T3_ACP_AUTH_METHOD_ID: "mock-login",
              T3_ACP_LIST_ADDITIONAL_DIRECTORY: "/tmp/extra ",
            },
          },
        }),
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-session-path-" });
      const cwd = NodePath.join(directory, name);
      yield* fs.makeDirectory(cwd);
      const input = {
        instanceId,
        settings: decodeSettings({ agentId: "mock-agent" }),
        cwd,
        environment: process.env,
      };
      const listed = yield* listAcpRegistrySessions(input);
      expect(listed).toMatchObject({
        canLoad: true,
        canResume: true,
        nextCursor: null,
        sessions: [
          {
            sessionId: "mock-session-1",
            cwd,
            additionalDirectories: ["/tmp/extra "],
            importedThreadId: null,
          },
        ],
      });
      yield* logoutAcpRegistry(input);
    }).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
  });

  it.effect.each([
    {
      name: "an empty cursor",
      cursor: "",
      expected: ["", undefined],
    },
    {
      name: "an unaltered cursor at the limit",
      cursor: ` ${"c".repeat(ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH - 2)} `,
      expected: [null, ` ${"c".repeat(ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH - 2)} `],
    },
    {
      name: "an error for a cursor past the limit",
      cursor: "c".repeat(ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH + 1),
      expected: "The ACP agent returned a session page cursor that is too long.",
    },
  ])("returns $name for the next session page", ({ cursor, expected }) => {
    const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
      search: () => Effect.die("unused search"),
      prepare: () => Effect.die("unused prepare"),
      refreshIndex: () => Effect.succeed(false),
      invalidateIndex: () => Effect.void,
      inspect: () => Effect.die("unused inspect"),
      uninstallManagedBinary: () => Effect.die("unused uninstall"),
      resolve: () =>
        Effect.succeed({
          agent: {
            id: "mock-agent",
            name: "Mock Agent",
            version: "1.0.0",
            description: "ACP session paging test agent",
            distribution: { npx: { package: "mock-agent@1.0.0" } },
          },
          distribution: "npx" as const,
          spawn: {
            command: "node",
            args: [mockAgentPath],
            env: {
              ...process.env,
              T3_ACP_SESSION_LIFECYCLE: "1",
              T3_ACP_SESSION_LIST_NEXT_CURSOR: cursor,
            },
          },
        }),
    });

    return listAcpRegistrySessions({
      instanceId,
      settings: decodeSettings({ agentId: "mock-agent" }),
      cwd: process.cwd(),
      environment: process.env,
    }).pipe(
      Effect.match({
        onSuccess: (listed) => [listed.nextCursor, listed.longNextCursor],
        onFailure: (error) => error.message,
      }),
      Effect.map((nextCursor) => expect(nextCursor).toEqual(expected)),
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
  });

  it.live.each(["succeeds", "fails"] as const)(
    "deletes its health-probe session when deletion is advertised and %s",
    (deleteOutcome) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-probe-delete-" });
        const requestLogPath = NodePath.join(directory, "requests.ndjson");
        const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
          search: () => Effect.die("unused search"),
          prepare: () => Effect.die("unused prepare"),
          refreshIndex: () => Effect.succeed(false),
          invalidateIndex: () => Effect.void,
          inspect: () => Effect.die("unused inspect"),
          uninstallManagedBinary: () => Effect.die("unused uninstall"),
          resolve: () =>
            Effect.succeed({
              agent: {
                id: "mock-agent",
                name: "Mock Agent",
                version: "1.0.0",
                description: "ACP probe cleanup test agent",
                distribution: { npx: { package: "mock-agent@1.0.0" } },
              },
              distribution: "npx" as const,
              spawn: {
                command: "node",
                args: [mockAgentPath],
                env: {
                  ...process.env,
                  T3_ACP_V2_MANAGEMENT: "1",
                  T3_ACP_REQUEST_LOG_PATH: requestLogPath,
                  ...(deleteOutcome === "fails" ? { T3_ACP_FAIL_DELETE_SESSION: "1" } : {}),
                },
              },
            }),
        });

        const result = yield* probeAcpRegistryConfiguration({
          instanceId,
          settings: decodeSettings({ agentId: "mock-agent" }),
          cwd: process.cwd(),
          environment: process.env,
        }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));
        expect(result.probe.ready).toBe(true);
        expect(result.probe.sessionManagement.canDelete).toBe(true);

        const requests = (yield* fs.readFileString(requestLogPath))
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line));
        expect(requests.filter((request) => request.method === "session/delete")).toEqual([
          expect.objectContaining({ params: { sessionId: "mock-session-1" } }),
        ]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("keeps commands an agent advertises a moment after session/new answers", () =>
    Effect.gen(function* () {
      const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
        search: () => Effect.die("unused search"),
        prepare: () => Effect.die("unused prepare"),
        refreshIndex: () => Effect.succeed(false),
        invalidateIndex: () => Effect.void,
        inspect: () => Effect.die("unused inspect"),
        uninstallManagedBinary: () => Effect.die("unused uninstall"),
        resolve: () =>
          Effect.succeed({
            agent: {
              id: "mock-agent",
              name: "Mock Agent",
              version: "1.0.0",
              description: "ACP probe delayed commands test agent",
              distribution: {},
            },
            distribution: "local" as const,
            spawn: {
              command: "node",
              args: [mockAgentPath],
              env: {
                ...process.env,
                T3_ACP_AVAILABLE_COMMANDS: "review,$triage",
                T3_ACP_AVAILABLE_COMMANDS_DELAY_MS: "1500",
              },
            },
          }),
      });

      const result = yield* probeAcpRegistryConfiguration({
        instanceId,
        settings: decodeSettings({ agentId: "mock-agent" }),
        cwd: process.cwd(),
        environment: process.env,
      }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));

      expect(result.slashCommands).toEqual([{ name: "review", description: "review command" }]);
      expect(result.skills.map((skill) => skill.name)).toEqual(["triage"]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("keeps DeepSeek Harness probe history in a temporary directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-probe-dsh-" });
      const launcher = NodePath.join(directory, "dsh-fixture.mjs");
      const launchLog = NodePath.join(directory, "launch.json");
      yield* fs.writeFileString(
        launcher,
        `
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [,, agentPath, logPath, ...args] = process.argv;
const patchFlag = args.lastIndexOf("--patch");
const patchPath = patchFlag === -1 ? null : args[patchFlag + 1];
const patch = patchPath === null ? null : JSON.parse(readFileSync(patchPath, "utf8"));
writeFileSync(logPath, JSON.stringify({ args, patch }));
await import(pathToFileURL(agentPath).href);
`,
      );
      const userPatch = NodePath.join(directory, "user-patch.json");
      yield* fs.writeFileString(userPatch, "[]");
      const commandArgs = ["--profile", "acp", "--patch", userPatch];
      const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
        search: () => Effect.die("unused search"),
        prepare: () => Effect.die("unused prepare"),
        refreshIndex: () => Effect.succeed(false),
        invalidateIndex: () => Effect.void,
        inspect: () => Effect.die("unused inspect"),
        uninstallManagedBinary: () => Effect.die("unused uninstall"),
        resolve: () =>
          Effect.succeed({
            distribution: "local",
            spawn: {
              command: process.execPath,
              args: [launcher, mockAgentPath, launchLog, ...commandArgs],
            },
          }),
      });
      const result = yield* probeAcpRegistryConfiguration({
        instanceId,
        settings: decodeSettings({ source: "local", commandPath: "dsh", commandArgs }),
        cwd: directory,
        environment: process.env,
      }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));
      expect(result.probe.ready).toBe(true);
      expect(result.probe.models.length).toBeGreaterThan(0);

      const { args, patch } = JSON.parse(yield* fs.readFileString(launchLog));
      expect(args).toEqual([...commandArgs, "--patch", expect.any(String)]);
      const probeDirectory = NodePath.dirname(args.at(-1));
      expect(patch).toEqual([
        {
          id: "session-persistence-jsonl",
          config: { root: NodePath.join(probeDirectory, "sessions") },
        },
        { id: "session-projection-cache", disabled: true },
      ]);
      expect(yield* fs.exists(probeDirectory)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live.each([
    { model: "default", omitModelOptions: false, customModels: [], writes: 0 },
    { model: "composer-2", omitModelOptions: false, customModels: [], writes: 1 },
    { model: "retired-model", omitModelOptions: false, customModels: [], writes: 0 },
    { model: "composer-2", omitModelOptions: true, customModels: [], writes: 0 },
    { model: "custom-model", omitModelOptions: false, customModels: ["custom-model"], writes: 1 },
  ])(
    "generates text and deletes its session with $model and omitted options $omitModelOptions",
    ({ model, omitModelOptions, customModels, writes }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-title-" });
        const requestLogPath = NodePath.join(directory, "requests.ndjson");
        let failResolution = false;
        const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
          search: () => Effect.die("unused search"),
          prepare: () => Effect.die("unused prepare"),
          refreshIndex: () => Effect.succeed(false),
          invalidateIndex: () => Effect.void,
          inspect: () => Effect.die("unused inspect"),
          uninstallManagedBinary: () => Effect.die("unused uninstall"),
          resolve: (_settings, cwd) =>
            failResolution
              ? Effect.fail(
                  new AcpRegistrySupport.AcpRegistryError({
                    reason: "runner_unavailable",
                    detail: "private provider failure",
                  }),
                )
              : Effect.succeed({
                  distribution: "local" as const,
                  spawn: {
                    command: "node",
                    args: [mockAgentPath],
                    env: {
                      ...process.env,
                      T3_ACP_SESSION_LIFECYCLE: "1",
                      T3_ACP_V2_MANAGEMENT: "1",
                      T3_ACP_REQUEST_LOG_PATH: requestLogPath,
                      T3_ACP_PROMPT_RESPONSE_TEXT: '{"title":"Migrate Sessions to Postgres"}',
                      T3_ACP_OMIT_MODEL_OPTIONS: omitModelOptions ? "1" : "0",
                    },
                  },
                }).pipe(
                  Effect.tap(() =>
                    fs.realPath(cwd).pipe(
                      Effect.orDie,
                      Effect.map((canonicalCwd) => expect(cwd).toBe(canonicalCwd)),
                    ),
                  ),
                ),
        });
        const textGeneration = yield* makeAcpRegistryTextGeneration({
          instanceId,
          settings: decodeSettings({ agentId: "mock-agent", customModels }),
          environment: process.env,
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            makeTempDirectoryScoped: (options) =>
              fs
                .makeTempDirectoryScoped(options)
                .pipe(Effect.map((scratch) => `${scratch}${NodePath.sep}.`)),
          }),
        );

        const result = yield* textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Move session storage from Redis to Postgres",
          modelSelection: { instanceId, model },
        });

        expect(result.title).toBe("Migrate Sessions to Postgres");
        failResolution = true;
        const failure = yield* textGeneration
          .generateThreadTitle({
            cwd: process.cwd(),
            message: "Generate a title",
            modelSelection: { instanceId, model: "default" },
          })
          .pipe(Effect.result);
        expect(failure).toMatchObject({
          _tag: "Failure",
          failure: { detail: "The ACP text generation request failed." },
        });
        const requests = (yield* fs.readFileString(requestLogPath))
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line));
        expect(
          requests.filter((request) => request.method === "session/set_config_option"),
        ).toHaveLength(writes);
        expect(requests.filter((request) => request.method === "session/set_model")).toHaveLength(
          0,
        );
        expect(requests.filter((request) => request.method === "session/delete")).toEqual([
          expect.objectContaining({ params: { sessionId: "mock-session-1" } }),
        ]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
