import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunAttemptId,
  RunId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import {
  derivePendingBackgroundWork,
  pendingBackgroundTurnItems,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import {
  makeProviderReplayGate,
  type ProviderReplayGate,
} from "@t3tools/provider-testing/replayGate";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ServerSettings from "../../serverSettings.ts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { decodeAcpReplayTranscript, makeAcpReplayRuntime } from "./AcpAdapter.testkit.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AcpRegistryAdapterDriver } from "@t3tools/provider-acp-registry/server";
import { AcpRegistryDriver } from "@t3tools/provider-acp-registry/server/driver";
import {
  ACP_REGISTRY_PROVIDER,
  makeAcpRegistryAdapter,
} from "@t3tools/provider-acp-registry/testing";

const decodeAcpRegistryAdapterSettings = Schema.decodeUnknownEffect(AcpRegistryDriver.configSchema);

const layerHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerRegistry = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({
          version: "1.0.0",
          agents: [
            {
              id: "fixture-agent",
              name: "Fixture Agent",
              version: "1.0.0",
              description: "ACP V2 adapter fixture",
              distribution: {
                binary: {
                  "darwin-aarch64": {
                    archive: "https://registry.test/unused",
                    cmd: "fixture-agent",
                    args: [],
                  },
                  "linux-x86_64": {
                    archive: "https://registry.test/unused",
                    cmd: "fixture-agent",
                    args: [],
                  },
                },
              },
            },
          ],
        }),
      ),
    ),
  ),
);

const makeTestAcpRegistryCatalog = (
  catalog: Pick<AcpRegistrySupport.AcpRegistryCatalog["Service"], "resolve">,
): Layer.Layer<AcpRegistrySupport.AcpRegistryCatalog> =>
  Layer.succeed(
    AcpRegistrySupport.AcpRegistryCatalog,
    AcpRegistrySupport.AcpRegistryCatalog.of({
      search: () => Effect.die("unexpected catalog.search"),
      prepare: () => Effect.die("unexpected catalog.prepare"),
      refreshIndex: () => Effect.die("unexpected catalog.refreshIndex"),
      invalidateIndex: () => Effect.die("unexpected catalog.invalidateIndex"),
      inspect: () => Effect.die("unexpected catalog.inspect"),
      uninstallManagedBinary: () => Effect.die("unexpected catalog.uninstallManagedBinary"),
      ...catalog,
    }),
  );

const layerInjectedRuntimeCatalog = makeTestAcpRegistryCatalog({
  resolve: () => Effect.die("the runtime is injected"),
});

const layerTest = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
  layerRegistry,
  ServerSettings.layerTest(),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const CLAUDE_ROOT_SESSION = "claude-session";

/** Replay frames of Claude Agent (claude-agent-acp 0.90.0) on ACP v2. */
const claudeFrames = {
  open: [
    { type: "expect_outbound", frame: { kind: "request", method: "initialize", params: "<any>" } },
    {
      type: "emit_inbound",
      frame: {
        kind: "response",
        method: "initialize",
        result: {
          protocolVersion: 2,
          info: { name: "@agentclientprotocol/claude-agent-acp", version: "0.90.0" },
          capabilities: { session: {} },
          authMethods: [],
        },
      },
    },
    { type: "expect_outbound", frame: { kind: "request", method: "session/new", params: "<any>" } },
    {
      type: "emit_inbound",
      frame: {
        kind: "response",
        method: "session/new",
        result: { sessionId: CLAUDE_ROOT_SESSION },
      },
    },
  ],
  update: (sessionId: string, sessionUpdate: Record<string, unknown>) => ({
    type: "emit_inbound",
    frame: {
      kind: "notification",
      method: "session/update",
      params: { sessionId, update: sessionUpdate },
    },
  }),
  childState: (parent: string, child: string, state: string) =>
    claudeFrames.update(parent, {
      sessionUpdate: "subagent_update",
      sessionId: child,
      state: { state },
    }),
  /** A prompt Claude takes in and works on. */
  prompt: (ordinal: number) => [
    {
      type: "expect_outbound",
      frame: { kind: "request", method: "session/prompt", params: "<any>" },
    },
    claudeFrames.update(CLAUDE_ROOT_SESSION, {
      sessionUpdate: "user_message",
      messageId: `user-${ordinal}`,
      content: [{ type: "text", text: "test prompt" }],
    }),
    {
      type: "emit_inbound",
      frame: {
        kind: "response",
        method: "session/prompt",
        result: { messageId: `user-${ordinal}` },
      },
    },
    claudeFrames.update(CLAUDE_ROOT_SESSION, { sessionUpdate: "state_update", state: "running" }),
  ],
  idle: (stopReason: string) =>
    claudeFrames.update(CLAUDE_ROOT_SESSION, {
      sessionUpdate: "state_update",
      state: "idle",
      stopReason,
    }),
  closeRequest: {
    type: "expect_outbound",
    frame: {
      kind: "request",
      method: "session/close",
      params: { sessionId: CLAUDE_ROOT_SESSION },
    },
  },
  closed: {
    type: "emit_inbound",
    frame: { kind: "response", method: "session/close", result: {} },
  },
};

const openClaudeReplaySession = Effect.fn("openClaudeReplaySession")(function* (
  entries: ReadonlyArray<unknown>,
  replayGate?: ProviderReplayGate,
  continuationEnabled = true,
  agentId: string | Record<string, unknown> = "claude-acp",
  replacementEntries?: ReadonlyArray<unknown>,
  runtimeMode: "approval-required" | "full-access" = "approval-required",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const replayDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-lifecycle-" });
  const scriptPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
  );
  const makeReplay = Effect.fn("openClaudeReplaySession.makeReplay")(function* (
    entries: ReadonlyArray<unknown>,
    name: string,
  ) {
    const transcript = yield* decodeAcpReplayTranscript(
      {
        provider: ACP_REGISTRY_PROVIDER,
        protocol: "acp.ndjson-jsonrpc",
        version: "1",
        scenario: name,
        entries: entries as never,
      },
      ACP_REGISTRY_PROVIDER,
    );
    return makeAcpReplayRuntime({
      transcript,
      statusPath: path.join(replayDir, `${name}.json`),
      scriptPath,
      childProcessSpawner,
      fileSystem,
      ...(replayGate === undefined ? {} : { replayGate }),
    });
  });
  const offers: Array<ProviderContinuationRequest> = [];
  const offered = yield* Queue.unbounded<void>();
  const continuationRequests = {
    offer: (request: ProviderContinuationRequest) =>
      Effect.sync(() => {
        offers.push(request);
      }).pipe(Effect.andThen(Queue.offer(offered, undefined)), Effect.asVoid),
  };
  const instanceId = ProviderInstanceId.make("claude-lifecycle");
  const outgoing = yield* Queue.unbounded<unknown>();
  const promptSettled = yield* Queue.unbounded<void>();
  let onTermination: NonNullable<
    AcpSessionRuntime.AcpSessionRuntimeOptions["onTermination"]
  > = () => Effect.die("Runtime has not started");
  const replayRuntime = yield* makeReplay(entries, "claude-lifecycle");
  const replacementRuntime =
    replacementEntries === undefined
      ? replayRuntime
      : yield* makeReplay(replacementEntries, "replacement");
  let started = false;
  let retiredRuntimes = 0;
  const adapterOptions = {
    selfInvocation: yield* resolveSelfInvocation(),
    instanceId,
    settings: yield* decodeAcpRegistryAdapterSettings(
      typeof agentId === "string" ? { agentId } : agentId,
    ),
    environment: {},
    ...(continuationEnabled ? { continuationRequests } : {}),
    testHooks: {
      afterPromptCallback: () => Queue.offer(promptSettled, undefined).pipe(Effect.asVoid),
    },
    makeRuntime: (runtimeInput: Parameters<typeof replayRuntime>[0]) => {
      onTermination = runtimeInput.onTermination;
      const replay = started ? replacementRuntime : replayRuntime;
      started = true;
      return replay({
        ...runtimeInput,
        protocolLogging: {
          logIncoming: false,
          logOutgoing: true,
          logger: (event) =>
            event.stage === "raw" && typeof event.payload === "string"
              ? Queue.offer(outgoing, JSON.parse(event.payload)).pipe(Effect.asVoid)
              : Effect.void,
        },
      }).pipe(
        Effect.tap(() =>
          Effect.addFinalizer(() =>
            Effect.sync(() => {
              retiredRuntimes += 1;
            }),
          ),
        ),
      );
    },
  };
  const adapter = yield* makeAcpRegistryAdapter(adapterOptions).pipe(
    Effect.provide(layerInjectedRuntimeCatalog),
  );
  const threadId = ThreadId.make("thread-claude-lifecycle");
  const modelSelection = { instanceId, model: "default" } as const;
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode,
    interactionMode: "default",
    cwd: replayDir,
  });
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("session-claude-lifecycle"),
    modelSelection,
    runtimePolicy,
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => replayGate?.releaseAll()));
  if (continuationEnabled && agentId === "claude-acp") {
    assert.isDefined(
      runtime.hasPendingBackgroundWork,
      "Claude ACP v2 must report background work after foreground idle",
    );
  }
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const now = yield* DateTime.now;
  const turnInput = (
    ordinal: number,
    options: { readonly continuation?: boolean } = {},
  ): ProviderAdapter.ProviderAdapterTurnInput => ({
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make(`project-claude-lifecycle`),
      title: "Claude Agent",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThread.id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    threadId,
    runId: RunId.make(`run-claude-lifecycle-${ordinal}`),
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`attempt-claude-lifecycle-${ordinal}`),
    rootNodeId: NodeId.make(`node-claude-lifecycle-${ordinal}`),
    providerThread,
    message: {
      ...(options.continuation === true
        ? { createdBy: "agent" as const, creationSource: "provider" as const }
        : { createdBy: "user" as const, creationSource: "web" as const }),
      messageId: MessageId.make(`message-claude-lifecycle-${ordinal}`),
      text: "test prompt",
      attachments: [],
    },
    modelSelection,
    runtimePolicy,
  });
  const until = (predicate: (event: ProviderAdapter.ProviderAdapterEvent) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<ProviderAdapter.ProviderAdapterEvent> = [];
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (predicate(event)) return seen;
      }
    });
  const throughMarker = (title: string) =>
    until(
      (event) =>
        event.type === "provider_thread.updated" &&
        event.providerThread.nativeMetadata?.title === title,
    );
  const terminal = until((event) => event.type === "turn.terminal").pipe(
    Effect.map((seen) => {
      const event = seen.at(-1)!;
      if (event.type !== "turn.terminal") throw new Error("Missing terminal");
      return event;
    }),
  );
  return {
    runtime,
    providerThread,
    turnInput,
    until,
    throughMarker,
    terminal,
    offers,
    offered,
    outgoing,
    promptSettled,
    retiredRuntimes: () => retiredRuntimes,
    terminate: () =>
      onTermination(
        new EffectAcpErrors.AcpTransportError({
          detail: "Injected fixture process exit",
          cause: "test",
        }),
      ),
  };
});

const claudeMarker = (title: string) =>
  claudeFrames.update(CLAUDE_ROOT_SESSION, {
    sessionUpdate: "session_info_update",
    title,
  });
const claudeChild = [
  claudeFrames.update(CLAUDE_ROOT_SESSION, {
    sessionUpdate: "tool_call_update",
    toolCallId: "agent-1",
    name: "Agent",
    title: "Review",
    kind: "think",
    status: "in_progress",
    rawInput: { prompt: "Review the code", description: "Review", run_in_background: true },
  }),
  claudeFrames.childState(CLAUDE_ROOT_SESSION, "child-1", "running"),
  claudeFrames.update("child-1", {
    sessionUpdate: "session_message",
    messageId: "agent-1",
    senderSessionId: CLAUDE_ROOT_SESSION,
    recipientSessionId: "child-1",
    content: [{ type: "text", text: "Review the code" }],
  }),
  claudeFrames.update(CLAUDE_ROOT_SESSION, {
    sessionUpdate: "tool_call_update",
    toolCallId: "agent-1",
    status: "completed",
    _meta: { claudeCode: { toolResponse: { isAsync: true } } },
  }),
];

const claudeUnrelatedChildren = [
  claudeFrames.childState("unknown-parent", "unrelated-child", "running"),
  claudeFrames.update("unrelated-child", {
    sessionUpdate: "session_message",
    messageId: "agent-1",
    senderSessionId: "unknown-parent",
    content: [{ type: "text", text: "Unrelated delegation" }],
  }),
  claudeFrames.update("unlinked-child", {
    sessionUpdate: "agent_message_chunk",
    messageId: "unlinked-reply",
    content: { type: "text", text: "Unlinked output" },
  }),
];

describe("AcpRegistryAdapter", () => {
  it.effect("steers Copilot by interrupting and restarting its prompt", () =>
    Effect.gen(function* () {
      const steering = Effect.fn("steering")(function* (config: Record<string, unknown>) {
        const adapter = yield* AcpRegistryAdapterDriver.create({
          instanceId: ProviderInstanceId.make("acp-registry-steering"),
          displayName: undefined,
          environment: [],
          enabled: true,
          config: yield* decodeAcpRegistryAdapterSettings(config),
        }).pipe(
          Effect.provide(layerInjectedRuntimeCatalog),
          Effect.provideService(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
        );
        const { turns } = yield* adapter.getCapabilities();
        return {
          supportsInterrupt: turns.supportsInterrupt,
          supportsActiveSteering: turns.supportsActiveSteering,
          supportsSteeringByInterruptRestart: turns.supportsSteeringByInterruptRestart,
        };
      });
      const expected = {
        supportsInterrupt: true,
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: true,
      };

      assert.deepEqual(yield* steering({ agentId: "github-copilot-cli" }), expected);
      assert.deepEqual(
        yield* steering({ source: "local", commandPath: "C:\\tools\\copilot.cmd" }),
        expected,
      );
      assert.deepEqual(
        yield* steering({
          source: "local",
          commandPath: "C:\\tools\\github-copilot-cli.exe",
        }),
        expected,
      );
      assert.deepEqual(yield* steering({ agentId: "gemini" }), expected);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("gives HTTP-capable agents T3's MCP server over HTTP", () =>
    Effect.gen(function* () {
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* (yield* Path.Path).fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const endpoint = "http://127.0.0.1:43123/mcp";
      const sessionMcpServers = Effect.fn("sessionMcpServers")(function* (
        config: Record<string, unknown>,
        agentEnvironment: Record<string, string> = {},
      ) {
        const requests: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
        const instanceId = ProviderInstanceId.make("acp-registry-mcp-transport");
        const threadId = ThreadId.make("thread-acp-registry-mcp-transport");
        const mcpSession = {
          environmentId: EnvironmentId.make("environment-acp-registry-mcp-transport"),
          threadId,
          providerSessionId: "mcp-session-acp-registry-mcp-transport",
          providerInstanceId: instanceId,
          endpoint,
          browserToolsAvailable: false,
        };
        yield* mcpSessions.set({ ...mcpSession, authorizationHeader: "Bearer opened-token" });
        const adapter = yield* makeAcpRegistryAdapter({
          selfInvocation,
          instanceId,
          settings: yield* decodeAcpRegistryAdapterSettings(config),
          environment: {},
          nativeLogging: () => ({
            requestLogger: (event) =>
              Effect.sync(() => {
                if (event.status === "started") requests.push(event);
              }),
          }),
        }).pipe(
          Effect.provide(
            makeTestAcpRegistryCatalog({
              resolve: () =>
                Effect.succeed({
                  distribution: "local" as const,
                  spawn: {
                    command: process.execPath,
                    args: [mockAgentPath],
                    env: { T3_ACP_SESSION_LIFECYCLE: "1", ...agentEnvironment },
                  },
                }),
            }),
          ),
        );
        const modelSelection = { instanceId, model: "default" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-registry-mcp-transport"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* mcpSessions.set({ ...mcpSession, authorizationHeader: "Bearer rotated-token" });
        yield* runtime.resumeThread({
          providerThread: {
            ...providerThread,
            nativeThreadRef: {
              driver: ACP_REGISTRY_PROVIDER,
              nativeId: "mock-session-2",
              strength: "strong",
            },
          },
        });
        const sent = (method: string) => {
          const payload = requests.find((event) => event.method === method)?.payload;
          return typeof payload === "object" && payload !== null
            ? Reflect.get(payload, "mcpServers")
            : undefined;
        };
        return { new: sent("session/new"), load: sent("session/load") };
      });
      const proxyHttp = (authorization: string) => [
        {
          type: "http",
          name: "t3-code",
          url: endpoint,
          headers: [
            { name: "Authorization", value: authorization },
            { name: "t3-tool-exposure", value: "deferred-proxy" },
          ],
        },
      ];
      const http = (authorization: string) => [
        {
          type: "http",
          name: "t3-code",
          url: endpoint,
          headers: [
            { name: "Authorization", value: authorization },
            { name: "t3-tool-exposure", value: "deferred-proxy" },
          ],
        },
      ];
      const stdio = (authorization: string) => [
        {
          name: "t3-code",
          command: selfInvocation.command,
          args: [...selfInvocationArgs(selfInvocation, ["acp-mcp-bridge"])],
          env: [
            { name: "ELECTRON_RUN_AS_NODE", value: "1" },
            { name: "T3_ACP_MCP_ENDPOINT", value: endpoint },
            { name: "T3_ACP_MCP_AUTHORIZATION", value: authorization },
          ],
        },
      ];
      const proxyStdio = (authorization: string) => [
        {
          ...stdio(authorization)[0]!,
          env: [
            ...stdio(authorization)[0]!.env,
            { name: "T3_ACP_MCP_TOOL_EXPOSURE", value: "deferred-proxy" },
          ],
        },
      ];

      assert.deepEqual(
        yield* sessionMcpServers({ agentId: "github-copilot-cli" }, { T3_ACP_MCP_HTTP: "1" }),
        { new: http("Bearer opened-token"), load: http("Bearer rotated-token") },
      );
      const acp = [{ type: "acp", name: "t3-code", serverId: "t3-code" }];
      assert.deepEqual(
        yield* sessionMcpServers(
          { agentId: "github-copilot-cli" },
          { T3_ACP_MCP_HTTP: "1", T3_ACP_MCP_ACP: "1" },
        ),
        { new: acp, load: acp },
      );
      assert.deepEqual(yield* sessionMcpServers({ agentId: "github-copilot-cli" }), {
        new: proxyStdio("Bearer opened-token"),
        load: proxyStdio("Bearer rotated-token"),
      });
      assert.deepEqual(
        yield* sessionMcpServers({ agentId: "kimi-code" }, { T3_ACP_MCP_HTTP: "1" }),
        {
          new: proxyHttp("Bearer opened-token"),
          load: proxyHttp("Bearer rotated-token"),
        },
      );
      // Local agy / antigravity commands defer optional tools through tool_call, as the Antigravity provider does.
      const expectedAgyStdio = proxyStdio("Bearer opened-token");
      assert.deepEqual(
        (yield* sessionMcpServers({ source: "local", commandPath: "agy", commandArgs: ["acp"] }))
          .new,
        expectedAgyStdio,
      );
      assert.deepEqual(
        (yield* sessionMcpServers({
          source: "local",
          commandPath: "antigravity",
          commandArgs: ["acp"],
        })).new,
        expectedAgyStdio,
      );
      const localAgent = {
        source: "local",
        commandPath: "C:\\tools\\node.exe",
        commandArgs: ["agent.mjs"],
      };
      // Non-Claude ACP Registry agents defer optional tools via deferred-proxy.
      assert.deepEqual(yield* sessionMcpServers(localAgent, { T3_ACP_MCP_HTTP: "1" }), {
        new: proxyHttp("Bearer opened-token"),
        load: proxyHttp("Bearer rotated-token"),
      });
      assert.deepEqual(yield* sessionMcpServers(localAgent), {
        new: proxyStdio("Bearer opened-token"),
        load: proxyStdio("Bearer rotated-token"),
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "passes --max-ai-credits only to registry Copilot ACP sessions and preserves argument separators",
    () =>
      Effect.gen(function* () {
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* (yield* Path.Path).fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

        const spawnArgsFor = (
          config: Record<string, unknown>,
          resolvedArgs: ReadonlyArray<string>,
        ) =>
          Effect.gen(function* () {
            const spawnedArgs: Array<ReadonlyArray<string>> = [];
            const capturingSpawner = ChildProcessSpawner.make((command) =>
              Effect.sync(() => {
                if (command._tag === "StandardCommand") {
                  spawnedArgs.push(command.args.map(String));
                }
              }).pipe(Effect.andThen(spawner.spawn(command))),
            );
            const withCapturedSpawns = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              effect.pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capturingSpawner),
              );
            const instanceId = ProviderInstanceId.make("acp-registry-max-ai-credits");
            const threadId = ThreadId.make("thread-acp-registry-max-ai-credits");
            const adapter = yield* withCapturedSpawns(
              makeAcpRegistryAdapter({
                selfInvocation,
                instanceId,
                settings: yield* decodeAcpRegistryAdapterSettings(config),
                environment: {},
              }).pipe(
                Effect.provide(
                  makeTestAcpRegistryCatalog({
                    resolve: () =>
                      Effect.succeed({
                        distribution: "local" as const,
                        spawn: {
                          command: process.execPath,
                          args: resolvedArgs,
                          env: { T3_ACP_SESSION_LIFECYCLE: "1" },
                        },
                      }),
                  }),
                ),
              ),
            );
            const modelSelection = { instanceId, model: "default" } as const;
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: process.cwd(),
            });
            const runtime = yield* withCapturedSpawns(
              adapter.openSession({
                threadId,
                providerSessionId: ProviderSessionId.make(
                  "provider-session-acp-registry-max-ai-credits",
                ),
                modelSelection,
                runtimePolicy,
              }),
            );
            yield* withCapturedSpawns(
              runtime.ensureThread({ threadId, modelSelection, runtimePolicy }),
            );
            return spawnedArgs.find((args) => args[0] === mockAgentPath);
          });

        // Legacy configs without maxAiCredits decode to "" and pass args unchanged.
        assert.equal(
          (yield* decodeAcpRegistryAdapterSettings({ agentId: "github-copilot-cli" })).maxAiCredits,
          "",
        );
        assert.equal(
          (yield* decodeAcpRegistryAdapterSettings({
            agentId: "github-copilot-cli",
            maxAiCredits: " 30.5 ",
          })).maxAiCredits,
          "30.5",
        );
        assert.isTrue(
          yield* decodeAcpRegistryAdapterSettings({
            agentId: "github-copilot-cli",
            maxAiCredits: "29",
          }).pipe(Effect.isFailure),
        );

        assert.deepEqual(
          yield* spawnArgsFor({ agentId: "github-copilot-cli", maxAiCredits: " 30.5 " }, [
            mockAgentPath,
          ]),
          [mockAgentPath, "--max-ai-credits=30.5"],
        );
        assert.deepEqual(
          yield* spawnArgsFor({ agentId: "github-copilot-cli", maxAiCredits: "50" }, [
            mockAgentPath,
            "--",
            "--extra",
          ]),
          [mockAgentPath, "--max-ai-credits=50", "--", "--extra"],
        );
        assert.deepEqual(yield* spawnArgsFor({ agentId: "github-copilot-cli" }, [mockAgentPath]), [
          mockAgentPath,
        ]);
        assert.deepEqual(
          yield* spawnArgsFor({ agentId: "devin", maxAiCredits: "50" }, [mockAgentPath]),
          [mockAgentPath],
        );
        assert.deepEqual(
          yield* spawnArgsFor(
            {
              source: "local",
              commandPath: "copilot",
              commandArgs: [mockAgentPath],
              agentId: "github-copilot-cli",
              maxAiCredits: "50",
            },
            [mockAgentPath],
          ),
          [mockAgentPath],
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("settles Claude's accepted foreground reply while retaining child output", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["accepted", "child-output", "wake"]);
      const { update, idle, prompt } = claudeFrames;
      const session = yield* openClaudeReplaySession(
        [
          ...claudeFrames.open,
          prompt(1)[0],
          idle("end_turn"),
          claudeMarker("before acceptance"),
          { ...prompt(1)[1], label: "accepted" },
          ...prompt(1).slice(2),
          update(CLAUDE_ROOT_SESSION, {
            sessionUpdate: "tool_call_update",
            toolCallId: "agent-1",
            name: "Agent",
            title: "Review",
            kind: "think",
            status: "pending",
            rawInput: { description: "Review" },
          }),
          update(CLAUDE_ROOT_SESSION, {
            sessionUpdate: "tool_call_update",
            toolCallId: "malformed-agent",
            name: "Agent",
            title: "Incomplete agent",
            kind: "think",
            status: "pending",
            rawInput: { description: "Never receives a prompt" },
          }),
          update(CLAUDE_ROOT_SESSION, {
            sessionUpdate: "tool_call_update",
            toolCallId: "failed-task",
            name: "Task",
            title: "Malformed task",
            kind: "think",
            status: "failed",
            rawInput: { description: "Missing prompt" },
          }),
          ...claudeChild.slice(0, 2),
          update("child-1", {
            sessionUpdate: "agent_message_chunk",
            messageId: "early-reply",
            content: { type: "text", text: "First review result." },
          }),
          claudeFrames.childState(CLAUDE_ROOT_SESSION, "child-1", "idle"),
          ...claudeChild.slice(2),
          update("child-1", { sessionUpdate: "state_update", state: "running" }),
          ...claudeUnrelatedChildren,
          update(CLAUDE_ROOT_SESSION, {
            sessionUpdate: "agent_message_chunk",
            messageId: "reply",
            content: { type: "text", text: "The review is running." },
          }),
          idle("end_turn"),
          {
            ...update("child-1", {
              sessionUpdate: "agent_message_chunk",
              messageId: "child-reply",
              content: { type: "text", text: "Found the regression." },
            }),
            label: "child-output",
          },
          update("child-1", {
            sessionUpdate: "usage_update",
            used: 2_500,
            size: 10_000,
            cost: { amount: 0.42, currency: "USD" },
          }),
          update("child-1", {
            sessionUpdate: "session_info_update",
            title: "Child review",
            updatedAt: "2026-10-19T00:00:00Z",
          }),
          update("child-1", {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "end_turn",
            usage: { totalTokens: 3_000, inputTokens: 2_500, outputTokens: 500, thoughtTokens: 0 },
          }),
          claudeMarker("child output"),
          {
            ...update(CLAUDE_ROOT_SESSION, {
              sessionUpdate: "user_message",
              messageId: "wake-user",
              content: [{ type: "text", text: "Continue the review." }],
            }),
            label: "wake",
          },
          idle("end_turn"),
          claudeMarker("continuation idle"),
          claudeFrames.closeRequest,
          claudeFrames.closed,
        ],
        gate,
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      assert.isUndefined(session.runtime.recycleStalledBackgroundWork);
      const beforeAcceptance = yield* session.throughMarker("before acceptance");
      assert.isFalse(beforeAcceptance.some((event) => event.type === "turn.terminal"));
      gate.release("accepted");
      const foreground = yield* session.until((event) => event.type === "turn.terminal");
      const foregroundTerminal = foreground.at(-1)!;
      if (foregroundTerminal.type !== "turn.terminal")
        throw new Error("Missing foreground terminal");
      assert.equal(foregroundTerminal.status, "completed");
      const earlyResult = foreground.findLast(
        (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
      );
      assert.isDefined(earlyResult, "a child can finish before its spawn acknowledgement");
      if (earlyResult?.type !== "subagent.updated") throw new Error("Missing early result");
      assert.equal(earlyResult.subagent.result, "First review result.");
      const earlyItem = foreground.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "subagent" &&
          event.turnItem.status === "completed",
      );
      if (earlyItem?.type !== "turn_item.updated" || earlyItem.turnItem.type !== "subagent")
        throw new Error("Missing early parent item");
      assert.equal(earlyItem.turnItem.result, "First review result.");
      assert.isTrue(yield* session.runtime.hasPendingBackgroundWork!);
      gate.release("child-output");
      const childOutput = yield* session.throughMarker("child output");
      const message = childOutput.find(
        (event) =>
          event.type === "message.updated" && event.message.text === "Found the regression.",
      );
      assert.isDefined(message, "child output survives foreground completion");
      if (message?.type !== "message.updated") throw new Error("Missing child output");
      assert.notEqual(message.message.threadId, session.turnInput(1).threadId);
      const childThreads = childOutput.flatMap((event) =>
        event.type === "provider_thread.updated" &&
        event.providerThread.appThreadId === message.message.threadId
          ? [event.providerThread]
          : [],
      );
      assert.deepEqual(
        childThreads.map((thread) => thread.contextUsage),
        [
          { usedTokens: 2_500, maxTokens: 10_000, cost: { amount: 0.42, currency: "USD" } },
          { usedTokens: 2_500, maxTokens: 10_000, cost: { amount: 0.42, currency: "USD" } },
        ],
      );
      assert.deepEqual(childThreads.at(-1)?.nativeMetadata, {
        title: "Child review",
        updatedAt: "2026-10-19T00:00:00Z",
      });
      assert.isFalse(childOutput.some((event) => event.type === "turn.terminal"));
      assert.isTrue(
        childOutput.some(
          (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
        ),
      );
      const latestChild = childOutput.findLast((event) => event.type === "subagent.updated");
      if (latestChild?.type !== "subagent.updated") throw new Error("Missing current child result");
      assert.equal(latestChild.subagent.result, "Found the regression.");
      const rootItems = new Map(
        [...foreground, ...childOutput].flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.threadId === session.turnInput(1).threadId
            ? [[event.turnItem.id, event.turnItem] as const]
            : [],
        ),
      );
      const generic = [...rootItems.values()].filter((item) => item.type === "dynamic_tool");
      assert.isFalse(
        generic.some((item) => item.nativeItemRef?.nativeId === "agent-1"),
        "native subagents never project a duplicate generic tool",
      );
      const malformed = generic.find((item) => item.nativeItemRef?.nativeId === "malformed-agent");
      assert.isDefined(malformed, "unclassified tools still project on foreground completion");
      assert.equal(malformed?.status, "completed");
      const failed = generic.find((item) => item.nativeItemRef?.nativeId === "failed-task");
      assert.isDefined(failed, "unclassified terminal tools retain ordinary failures");
      assert.equal(failed?.status, "failed");
      assert.isFalse(
        [...rootItems.values()].some((item) => item.type === "user_message"),
        "the submitted root prompt is already owned by the app",
      );
      assert.deepEqual(pendingBackgroundTurnItems({ turnItems: [...rootItems.values()] }), []);
      assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
      gate.release("wake");
      yield* Queue.take(session.offered);
      yield* session.throughMarker("continuation idle");
      const offer = session.offers[0]!;
      yield* offer.dispatchIfCurrent!(Effect.void);
      yield* session.runtime.startTurn(session.turnInput(2, { continuation: true }));
      const continuation = yield* session.until((event) => event.type === "turn.terminal");
      const terminal = continuation.at(-1)!;
      if (terminal.type !== "turn.terminal") throw new Error("Missing continuation terminal");
      assert.equal(
        terminal.status,
        "completed",
        "buffered acceptance preserves the latest live idle",
      );
      assert.isFalse(
        continuation.some(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "user_message",
        ),
        "autonomous root echoes only signal acceptance",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "pins Copilot sessions between assistant.idle and session.idle even if session/prompt cancels",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate([
          "after-foreground-idle",
          "after-subagent-idle",
          "after-cancelled-prompt-settled",
          "after-cancelled-prompt",
        ]);
        const sessionId = "copilot-session";
        const sessionEvent = (
          type: string,
          data: Record<string, unknown> = {},
          agentId?: string,
        ) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId,
              type,
              ...(agentId === undefined ? {} : { agentId }),
              data,
            },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            update({
              sessionUpdate: "tool_call",
              toolCallId: "shell-1",
              title: "sleep 120",
              kind: "execute",
              status: "completed",
              rawInput: { command: "sleep 120", mode: "async", detach: false },
            }),
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Running in background." },
            }),
            sessionEvent("assistant.idle"),
            update({ sessionUpdate: "session_info_update", title: "after foreground idle" }),
            // Subagent session.idle must not clear the root session's pending work.
            {
              ...sessionEvent("session.idle", { mode: "interactive" }, "subagent-1"),
              label: "after-foreground-idle",
            },
            update({ sessionUpdate: "session_info_update", title: "after subagent session idle" }),
            // Cancelling session/prompt leaves attached async shells alive until root session.idle.
            {
              type: "emit_inbound",
              label: "after-subagent-idle",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "cancelled" },
              },
            },
            {
              ...update({ sessionUpdate: "session_info_update", title: "after cancelled prompt" }),
              label: "after-cancelled-prompt-settled",
            },
            // Shell finishes, wakes the root, and finally emits root session.idle.
            {
              ...sessionEvent("assistant.turn_start"),
              label: "after-cancelled-prompt",
            },
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Shell finished." },
            }),
            sessionEvent("assistant.idle"),
            sessionEvent("session.idle", { mode: "interactive" }),
            update({ sessionUpdate: "session_info_update", title: "after root session idle" }),
          ],
          gate,
          true,
          "github-copilot-cli",
        );

        yield* session.runtime.startTurn(session.turnInput(1));
        const foreground = yield* session.throughMarker("after foreground idle");
        assert.isDefined(foreground.find((event) => event.type === "turn.terminal"));
        assert.isTrue(
          yield* session.runtime.hasPendingBackgroundWork!,
          "attached background shell keeps session pinned after assistant.idle",
        );

        gate.release("after-foreground-idle");
        yield* session.throughMarker("after subagent session idle");
        assert.isTrue(
          yield* session.runtime.hasPendingBackgroundWork!,
          "subagent session.idle must not clear root pending work",
        );

        gate.release("after-subagent-idle");
        yield* Queue.take(session.promptSettled);
        gate.release("after-cancelled-prompt-settled");
        yield* session.throughMarker("after cancelled prompt");
        assert.isTrue(
          yield* session.runtime.hasPendingBackgroundWork!,
          "cancelled session/prompt must keep session pinned until root session.idle",
        );

        gate.release("after-cancelled-prompt");
        yield* session.throughMarker("after root session idle");
        assert.isAbove(session.offers.length, 0);
        yield* session.runtime.startTurn(session.turnInput(2, { continuation: true }));
        const continuation = yield* session.until((event) => event.type === "turn.terminal");
        assert.include(JSON.stringify(continuation), "Shell finished.");
        assert.isFalse(
          yield* session.runtime.hasPendingBackgroundWork!,
          "root session.idle clears pending work once the wake turn drains",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "holds completion in pendingBackgroundTasks across Copilot intermediate assistant.idle wakes until session.idle",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["after-turn-1", "after-turn-2"]);
        const sessionId = "copilot-session";
        const sessionEvent = (type: string, data: Record<string, unknown> = {}) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, data },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            update({
              sessionUpdate: "tool_call",
              toolCallId: "shell-1",
              title: "watch-ci",
              kind: "execute",
              status: "completed",
              rawInput: { command: "watch-ci", mode: "async", detach: false },
            }),
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Watching CI and CCR." },
            }),
            sessionEvent("assistant.idle"),
            update({ sessionUpdate: "session_info_update", title: "after turn 1" }),
            // Intermediate wake finishes while another async watcher stays attached (no session.idle).
            { ...sessionEvent("assistant.turn_start"), label: "after-turn-1" },
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "CCR clean; still waiting on CI." },
            }),
            sessionEvent("assistant.idle"),
            update({ sessionUpdate: "session_info_update", title: "after intermediate wake" }),
            // Final async shell ends and session.idle arrives after continuation turn 2 settled.
            {
              ...sessionEvent("session.idle", { mode: "interactive" }),
              label: "after-turn-2",
            },
          ],
          gate,
          true,
          "github-copilot-cli",
        );

        const awarenessPhaseFor = (
          providerThread: Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_thread.updated" }
          >["providerThread"],
          runOrdinal: number,
        ) => {
          const threadId = providerThread.appThreadId ?? ThreadId.make("thread:copilot-async");
          const pendingBackgroundTasks = derivePendingBackgroundWork({
            latestRun: {
              id: RunId.make(`run:copilot:${runOrdinal}`),
              ordinal: runOrdinal,
              status: "completed",
            },
            providerThreads: [providerThread],
            turnItems: [],
            activeProviderThreadId: providerThread.id,
          });
          return projectThreadAwarenessV2({
            environmentId: EnvironmentId.make("env:local"),
            project: { title: "t3code" },
            thread: {
              id: threadId,
              title: "Copilot async shells",
              status: "completed",
              activityRunStatus: null,
              lineage: {
                parentThreadId: null,
                rootThreadId: threadId,
                relationshipToParent: null,
              },
              latestRunBackgroundWake: false,
              latestRunStopRequested: false,
              modelSelection: {
                instanceId: ProviderInstanceId.make("acpRegistry_github_copilot"),
                model: "gpt-5",
              },
              pendingBackgroundTasks: [...pendingBackgroundTasks],
              pendingRuntimeRequest: null,
              settledOverride: null,
              updatedAt: providerThread.updatedAt,
            },
          })?.phase;
        };

        const lastProviderThreadUpdate = (
          events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
        ) =>
          events.findLast(
            (
              event,
            ): event is Extract<
              ProviderAdapter.ProviderAdapterEvent,
              { readonly type: "provider_thread.updated" }
            > => event.type === "provider_thread.updated",
          );

        yield* session.runtime.startTurn(session.turnInput(1));
        const turn1Events = yield* session.throughMarker("after turn 1");
        const turn1ThreadUpdate = lastProviderThreadUpdate(turn1Events);
        assert.isDefined(turn1ThreadUpdate);
        assert.deepEqual(turn1ThreadUpdate.providerThread.pendingBackgroundTasks, [
          { taskId: `acp-session-work:${sessionId}`, kind: "background_task" },
        ]);
        assert.equal(awarenessPhaseFor(turn1ThreadUpdate.providerThread, 1), "running");

        gate.release("after-turn-1");
        yield* session.throughMarker("after intermediate wake");
        assert.isAbove(session.offers.length, 0);
        yield* session.runtime.startTurn(session.turnInput(2, { continuation: true }));
        const turn2Events = yield* session.until((event) => event.type === "turn.terminal");
        const turn2ThreadUpdate = lastProviderThreadUpdate(turn2Events);
        assert.isDefined(turn2ThreadUpdate);
        assert.deepEqual(turn2ThreadUpdate.providerThread.pendingBackgroundTasks, [
          { taskId: `acp-session-work:${sessionId}`, kind: "background_task" },
        ]);
        assert.equal(awarenessPhaseFor(turn2ThreadUpdate.providerThread, 2), "running");

        gate.release("after-turn-2");
        const idleEvents = yield* session.until(
          (event) =>
            event.type === "provider_thread.updated" &&
            (event.providerThread.pendingBackgroundTasks?.length ?? 0) === 0,
        );
        const clearedUpdate = lastProviderThreadUpdate(idleEvents);
        assert.isDefined(clearedUpdate);
        assert.isUndefined(clearedUpdate.sessionScoped);
        assert.deepEqual(clearedUpdate.providerThread.pendingBackgroundTasks, []);
        assert.equal(awarenessPhaseFor(clearedUpdate.providerThread, 2), "completed");
        assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["session.idle", "clean session/prompt return"] as const)(
    "clears Copilot pendingBackgroundTasks after assistant.idle on %s",
    (clearTrigger) =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["after-foreground-idle"]);
        const sessionId = "copilot-session";
        const sessionEvent = (type: string, data: Record<string, unknown> = {}) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, data },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "All done." },
            }),
            sessionEvent("assistant.idle"),
            update({ sessionUpdate: "session_info_update", title: "after foreground idle" }),
            ...(clearTrigger === "session.idle"
              ? [
                  {
                    ...sessionEvent("session.idle", { mode: "interactive" }),
                    label: "after-foreground-idle",
                  },
                ]
              : []),
            {
              type: "emit_inbound",
              ...(clearTrigger === "clean session/prompt return"
                ? { label: "after-foreground-idle" }
                : {}),
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
          ],
          gate,
          true,
          "github-copilot-cli",
        );

        yield* session.runtime.startTurn(session.turnInput(1));
        const turn1Events = yield* session.throughMarker("after foreground idle");
        const heldUpdate = turn1Events.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_thread.updated" }
          > => event.type === "provider_thread.updated",
        );
        assert.deepEqual(heldUpdate?.providerThread.pendingBackgroundTasks, [
          { taskId: `acp-session-work:${sessionId}`, kind: "background_task" },
        ]);

        gate.release("after-foreground-idle");
        const clearEvents = yield* session.until(
          (event) =>
            event.type === "provider_thread.updated" &&
            (event.providerThread.pendingBackgroundTasks?.length ?? 0) === 0,
        );
        const clearedUpdate = clearEvents.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_thread.updated" }
          > => event.type === "provider_thread.updated",
        );
        assert.isDefined(clearedUpdate);
        assert.isUndefined(clearedUpdate.sessionScoped);
        assert.deepEqual(clearedUpdate.providerThread.pendingBackgroundTasks, []);
        yield* Queue.take(session.promptSettled);
        assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("clears Copilot pendingBackgroundTasks on idle stop after assistant.idle", () =>
    Effect.gen(function* () {
      const sessionId = "copilot-session";
      const sessionEvent = (type: string, data: Record<string, unknown> = {}) => ({
        type: "emit_inbound" as const,
        frame: {
          kind: "notification" as const,
          method: "github.com/copilot/sessionEvent",
          params: { sessionId, type, data },
        },
      });
      const update = (sessionUpdate: Record<string, unknown>) =>
        claudeFrames.update(sessionId, sessionUpdate);
      const session = yield* openClaudeReplaySession(
        [
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "initialize", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "initialize",
              result: {
                protocolVersion: 1,
                agentInfo: { name: "Copilot", version: "1.0.121" },
                agentCapabilities: { loadSession: true },
                authMethods: [],
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/new", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: { kind: "response", method: "session/new", result: { sessionId } },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/prompt", params: "<any>" },
          },
          sessionEvent("assistant.turn_start"),
          sessionEvent("assistant.idle"),
          update({ sessionUpdate: "session_info_update", title: "after foreground idle" }),
        ],
        undefined,
        true,
        "github-copilot-cli",
      );

      const turn1 = session.turnInput(1);
      yield* session.runtime.startTurn(turn1);
      const turn1Events = yield* session.throughMarker("after foreground idle");
      const turn1Terminal = turn1Events.findLast(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterEvent,
          { readonly type: "turn.terminal" }
        > => event.type === "turn.terminal",
      );
      const heldUpdate = turn1Events.findLast(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterEvent,
          { readonly type: "provider_thread.updated" }
        > => event.type === "provider_thread.updated",
      );
      assert.isDefined(turn1Terminal);
      assert.deepEqual(heldUpdate?.providerThread.pendingBackgroundTasks, [
        { taskId: `acp-session-work:${sessionId}`, kind: "background_task" },
      ]);

      yield* session.runtime.interruptTurn({
        providerThread: turn1.providerThread,
        providerTurnId: turn1Terminal.providerTurnId,
        requestRuntimeRestart: true,
      });

      const clearEvents = yield* session.until(
        (event) =>
          event.type === "provider_thread.updated" &&
          (event.providerThread.pendingBackgroundTasks?.length ?? 0) === 0,
      );
      const clearedUpdate = clearEvents.findLast(
        (
          event,
        ): event is Extract<
          ProviderAdapter.ProviderAdapterEvent,
          { readonly type: "provider_thread.updated" }
        > => event.type === "provider_thread.updated",
      );
      assert.isDefined(clearedUpdate);
      assert.isUndefined(clearedUpdate.sessionScoped);
      assert.deepEqual(clearedUpdate.providerThread.pendingBackgroundTasks, []);
      assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "clears Copilot pendingBackgroundTasks when a soft interrupt settles before session.idle",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["after-turn-start", "after-interrupted-terminal"]);
        const sessionId = "copilot-session";
        const sessionEvent = (type: string, data: Record<string, unknown> = {}) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, data },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            {
              type: "expect_outbound",
              label: "after-turn-start",
              frame: { kind: "notification", method: "session/cancel", params: "<any>" },
            },
            // session/prompt settles cancelled before session.idle arrives.
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "cancelled" },
              },
            },
            // Late metadata after an interrupted turn must stay session-scoped and keep [].
            {
              ...update({ sessionUpdate: "session_info_update", title: "after soft interrupt" }),
              label: "after-interrupted-terminal",
            },
          ],
          gate,
          true,
          "github-copilot-cli",
        );

        const turn1 = session.turnInput(1);
        yield* session.runtime.startTurn(turn1);
        const started = yield* session.until(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        );
        const runningTurn = started.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_turn.updated" }
          > => event.type === "provider_turn.updated",
        );
        assert.isDefined(runningTurn);

        gate.release("after-turn-start");
        yield* session.runtime.interruptTurn({
          providerThread: turn1.providerThread,
          providerTurnId: runningTurn.providerTurn.id,
        });
        const settled = yield* session.until((event) => event.type === "turn.terminal");
        const terminal = settled.findLast((event) => event.type === "turn.terminal");
        const lastThread = settled.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_thread.updated" }
          > => event.type === "provider_thread.updated",
        );
        assert.equal(terminal?.type === "turn.terminal" ? terminal.status : null, "interrupted");
        assert.deepEqual(lastThread?.providerThread.pendingBackgroundTasks, []);
        assert.isTrue(
          yield* session.runtime.hasPendingBackgroundWork!,
          "soft interrupt keeps the session pinned while an attached shell may still run",
        );

        gate.release("after-interrupted-terminal");
        const lateEvents = yield* session.throughMarker("after soft interrupt");
        const lateThread = lateEvents.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_thread.updated" }
          > => event.type === "provider_thread.updated",
        );
        assert.isTrue(lateThread?.sessionScoped);
        assert.deepEqual(lateThread?.providerThread.pendingBackgroundTasks, []);
      }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "clears Copilot pending work on aborted session.idle without settling the turn as completed",
    () =>
      Effect.gen(function* () {
        const sessionId = "copilot-session";
        const sessionEvent = (type: string, data: Record<string, unknown> = {}) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, data },
          },
        });
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            sessionEvent("assistant.idle", { aborted: true }),
            sessionEvent("session.idle", { aborted: true, mode: "interactive" }),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "cancelled" },
              },
            },
          ],
          undefined,
          true,
          "github-copilot-cli",
        );

        yield* session.runtime.startTurn(session.turnInput(1));
        const events = yield* session.until((event) => event.type === "turn.terminal");
        const terminal = events.find((event) => event.type === "turn.terminal");
        assert.equal(terminal?.type === "turn.terminal" ? terminal.status : null, "cancelled");
        assert.isFalse(
          yield* session.runtime.hasPendingBackgroundWork!,
          "aborted session.idle clears pending work when no attached shell survived",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("settles an aborted Copilot wake turn once session.idle marks the root quiescent", () =>
    Effect.gen(function* () {
      const sessionId = "copilot-session";
      const sessionEvent = (type: string, data: Record<string, unknown> = {}) => ({
        type: "emit_inbound" as const,
        frame: {
          kind: "notification" as const,
          method: "github.com/copilot/sessionEvent",
          params: { sessionId, type, data },
        },
      });
      const update = (sessionUpdate: Record<string, unknown>) =>
        claudeFrames.update(sessionId, sessionUpdate);
      const session = yield* openClaudeReplaySession(
        [
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "initialize", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "initialize",
              result: {
                protocolVersion: 1,
                agentInfo: { name: "Copilot", version: "1.0.121" },
                agentCapabilities: { loadSession: true },
                authMethods: [],
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/new", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: { kind: "response", method: "session/new", result: { sessionId } },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/prompt", params: "<any>" },
          },
          sessionEvent("assistant.turn_start"),
          sessionEvent("assistant.idle"),
          update({ sessionUpdate: "session_info_update", title: "after turn 1" }),
          // Background wake streams a chunk, then aborts before a clean assistant.idle.
          sessionEvent("assistant.turn_start"),
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Partial wake" },
          }),
          sessionEvent("assistant.idle", { aborted: true }),
          sessionEvent("session.idle", { aborted: true, mode: "interactive" }),
          update({ sessionUpdate: "session_info_update", title: "after aborted wake" }),
        ],
        undefined,
        true,
        "github-copilot-cli",
      );

      yield* session.runtime.startTurn(session.turnInput(1));
      yield* session.throughMarker("after turn 1");
      yield* session.throughMarker("after aborted wake");
      assert.isAbove(session.offers.length, 0);

      yield* session.runtime.startTurn(session.turnInput(2, { continuation: true }));
      const continuation = yield* session.until((event) => event.type === "turn.terminal");
      assert.include(JSON.stringify(continuation), "Partial wake");
      assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "finalizes an active Copilot continuation turn when an aborted wake emits session.idle",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["after-continuation-started"]);
        const sessionId = "copilot-session";
        const sessionEvent = (type: string, data: Record<string, unknown> = {}) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, data },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            sessionEvent("assistant.idle"),
            update({ sessionUpdate: "session_info_update", title: "after turn 1" }),
            // Background wake starts and triggers continuation while still running.
            sessionEvent("assistant.turn_start"),
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Live partial wake" },
            }),
            update({ sessionUpdate: "session_info_update", title: "after wake chunk" }),
            // Wake then aborts after the continuation turn is already active.
            {
              ...sessionEvent("assistant.idle", { aborted: true }),
              label: "after-continuation-started",
            },
            sessionEvent("session.idle", { aborted: true, mode: "interactive" }),
          ],
          gate,
          true,
          "github-copilot-cli",
        );

        yield* session.runtime.startTurn(session.turnInput(1));
        yield* session.throughMarker("after turn 1");
        yield* session.throughMarker("after wake chunk");
        assert.isAbove(session.offers.length, 0);

        yield* session.runtime.startTurn(session.turnInput(2, { continuation: true }));
        yield* session.until(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        );
        gate.release("after-continuation-started");

        const continuation = yield* session.until((event) => event.type === "turn.terminal");
        assert.include(JSON.stringify(continuation), "Live partial wake");
        assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "clears Copilot pending work if the runtime terminates after assistant.idle before session.idle",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["foreground-running"]);
        const sessionId = "copilot-session";
        const sessionEvent = (type: string, data: Record<string, unknown> = {}) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, data },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            update({ sessionUpdate: "session_info_update", title: "foreground running" }),
            { ...sessionEvent("assistant.idle"), label: "foreground-running" },
            update({ sessionUpdate: "session_info_update", title: "after foreground idle" }),
          ],
          gate,
          true,
          "github-copilot-cli",
        );

        yield* session.runtime.startTurn(session.turnInput(1));
        yield* session.throughMarker("foreground running");
        assert.isFalse(
          yield* session.runtime.hasPendingBackgroundWork!,
          "the open turn's own work must not block an in-turn worktree handoff",
        );
        gate.release("foreground-running");
        const turn1Events = yield* session.throughMarker("after foreground idle");
        const heldUpdate = turn1Events.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_thread.updated" }
          > => event.type === "provider_thread.updated",
        );
        assert.deepEqual(heldUpdate?.providerThread.pendingBackgroundTasks, [
          { taskId: `acp-session-work:${sessionId}`, kind: "background_task" },
        ]);
        assert.isTrue(yield* session.runtime.hasPendingBackgroundWork!);

        yield* session.terminate();
        const clearedEvents = yield* session.until(
          (event) =>
            event.type === "provider_thread.updated" &&
            (event.providerThread.pendingBackgroundTasks?.length ?? 0) === 0,
        );
        const clearedUpdate = clearedEvents.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_thread.updated" }
          > => event.type === "provider_thread.updated",
        );
        assert.isUndefined(clearedUpdate?.sessionScoped);
        assert.deepEqual(clearedUpdate?.providerThread.pendingBackgroundTasks, []);
        assert.isFalse(
          yield* session.runtime.hasPendingBackgroundWork!,
          "runtime termination must release pending work pin when session.idle will never arrive",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "finalizes an active Copilot continuation turn on runtime termination and clears pending work",
    () =>
      Effect.gen(function* () {
        const sessionId = "copilot-session";
        const sessionEvent = (type: string, data: Record<string, unknown> = {}) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, data },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            sessionEvent("assistant.idle"),
            update({ sessionUpdate: "session_info_update", title: "after turn 1" }),
            sessionEvent("assistant.turn_start"),
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "In-progress wake" },
            }),
            update({ sessionUpdate: "session_info_update", title: "after wake chunk" }),
          ],
          undefined,
          true,
          "github-copilot-cli",
        );

        yield* session.runtime.startTurn(session.turnInput(1));
        yield* session.throughMarker("after turn 1");
        yield* session.throughMarker("after wake chunk");

        yield* session.runtime.startTurn(session.turnInput(2, { continuation: true }));
        yield* session.until(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        );

        yield* session.terminate();
        const settled = yield* session.until((event) => event.type === "turn.terminal");
        const terminal = settled.findLast((event) => event.type === "turn.terminal");
        assert.equal(terminal?.type === "turn.terminal" ? terminal.status : null, "failed");
        assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "clears Copilot pending work and restarts the runtime on post-assistant.idle lost-session error",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["after-foreground-idle"]);
        const sessionId = "copilot-session";
        const sessionEvent = (type: string, data: Record<string, unknown> = {}) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, data },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            sessionEvent("assistant.idle"),
            update({ sessionUpdate: "session_info_update", title: "after foreground idle" }),
            {
              type: "emit_inbound",
              label: "after-foreground-idle",
              frame: {
                kind: "response",
                method: "session/prompt",
                error: {
                  code: -32603,
                  message:
                    "Request session.send failed with message: session event delivery failed: session not found: copilot-session",
                },
              },
            },
          ],
          gate,
          true,
          "github-copilot-cli",
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/new",
                result: { sessionId: "restarted" },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/load", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/load", result: {} },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            sessionEvent("assistant.idle"),
            sessionEvent("session.idle", { mode: "interactive" }),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
          ],
        );

        yield* session.runtime.startTurn(session.turnInput(1));
        const turn1Events = yield* session.throughMarker("after foreground idle");
        const heldUpdate = turn1Events.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_thread.updated" }
          > => event.type === "provider_thread.updated",
        );
        assert.deepEqual(heldUpdate?.providerThread.pendingBackgroundTasks, [
          { taskId: `acp-session-work:${sessionId}`, kind: "background_task" },
        ]);
        assert.isTrue(yield* session.runtime.hasPendingBackgroundWork!);

        gate.release("after-foreground-idle");
        yield* Queue.take(session.promptSettled);
        const clearedEvents = yield* session.until(
          (event) =>
            event.type === "provider_thread.updated" &&
            (event.providerThread.pendingBackgroundTasks?.length ?? 0) === 0,
        );
        const clearedUpdate = clearedEvents.findLast(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_thread.updated" }
          > => event.type === "provider_thread.updated",
        );
        assert.isUndefined(clearedUpdate?.sessionScoped);
        assert.deepEqual(clearedUpdate?.providerThread.pendingBackgroundTasks, []);
        assert.isFalse(
          yield* session.runtime.hasPendingBackgroundWork!,
          "lost-session prompt error after assistant.idle must clear pending work",
        );

        // Next turn succeeds on the restarted replacement runtime.
        yield* session.runtime.startTurn(session.turnInput(2));
        const turn2 = yield* session.until((event) => event.type === "turn.terminal");
        const terminal2 = turn2.findLast((event) => event.type === "turn.terminal");
        assert.equal(terminal2?.type === "turn.terminal" ? terminal2.runOrdinal : null, 2);
        assert.equal(terminal2?.type === "turn.terminal" ? terminal2.status : null, "completed");
        yield* Queue.take(session.promptSettled);
        assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "does not let a delayed session/prompt callback clear pending work from a newer background wake",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["after-wake-foreground-idle", "after-delayed-prompt"]);
        const sessionId = "copilot-session";
        const sessionEvent = (type: string, data: Record<string, unknown> = {}) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, data },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            sessionEvent("assistant.idle"),
            update({ sessionUpdate: "session_info_update", title: "after turn 1" }),
            // Newer background wake starts another attached shell and becomes foreground-idle
            // before turn 1's session/prompt callback settles.
            sessionEvent("assistant.turn_start"),
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Wake started another shell." },
            }),
            sessionEvent("assistant.idle"),
            update({ sessionUpdate: "session_info_update", title: "after wake foreground idle" }),
            {
              type: "emit_inbound",
              label: "after-wake-foreground-idle",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
            {
              ...sessionEvent("session.idle", { mode: "interactive" }),
              label: "after-delayed-prompt",
            },
            update({ sessionUpdate: "session_info_update", title: "after root session idle" }),
          ],
          gate,
          true,
          "github-copilot-cli",
        );

        yield* session.runtime.startTurn(session.turnInput(1));
        yield* session.throughMarker("after turn 1");
        yield* session.throughMarker("after wake foreground idle");
        assert.isAbove(session.offers.length, 0);

        yield* session.runtime.startTurn(session.turnInput(2, { continuation: true }));
        const continuation = yield* session.until((event) => event.type === "turn.terminal");
        assert.include(JSON.stringify(continuation), "Wake started another shell.");
        assert.isTrue(yield* session.runtime.hasPendingBackgroundWork!);

        gate.release("after-wake-foreground-idle");
        yield* Queue.take(session.promptSettled);
        assert.isTrue(
          yield* session.runtime.hasPendingBackgroundWork!,
          "delayed session/prompt callback must not clear pending work from a newer background wake",
        );

        gate.release("after-delayed-prompt");
        yield* session.throughMarker("after root session idle");
        assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "clears Copilot pending work on a post-wake lost-session prompt error and restarts cleanly",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["after-wake-foreground-idle"]);
        const sessionId = "copilot-session";
        const sessionEvent = (type: string, data: Record<string, unknown> = {}) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, data },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            sessionEvent("assistant.idle"),
            update({ sessionUpdate: "session_info_update", title: "after turn 1" }),
            sessionEvent("assistant.turn_start"),
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Background wake before lost session." },
            }),
            sessionEvent("assistant.idle"),
            update({ sessionUpdate: "session_info_update", title: "after wake foreground idle" }),
            {
              type: "emit_inbound",
              label: "after-wake-foreground-idle",
              frame: {
                kind: "response",
                method: "session/prompt",
                error: {
                  code: -32603,
                  message:
                    "Request session.send failed with message: session event delivery failed: session not found: copilot-session",
                },
              },
            },
          ],
          gate,
          true,
          "github-copilot-cli",
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/new",
                result: { sessionId: "restarted" },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/load", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/load", result: {} },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            sessionEvent("assistant.idle"),
            sessionEvent("session.idle", { mode: "interactive" }),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
          ],
        );

        yield* session.runtime.startTurn(session.turnInput(1));
        yield* session.throughMarker("after turn 1");
        yield* session.throughMarker("after wake foreground idle");
        yield* session.runtime.startTurn(session.turnInput(2, { continuation: true }));
        yield* session.until((event) => event.type === "turn.terminal");
        assert.isTrue(yield* session.runtime.hasPendingBackgroundWork!);

        gate.release("after-wake-foreground-idle");
        yield* Queue.take(session.promptSettled);
        assert.isFalse(
          yield* session.runtime.hasPendingBackgroundWork!,
          "post-wake lost-session prompt error must clear pending work",
        );

        yield* session.runtime.startTurn(session.turnInput(3));
        const turn3 = yield* session.until((event) => event.type === "turn.terminal");
        const terminal3 = turn3.findLast((event) => event.type === "turn.terminal");
        assert.equal(terminal3?.type === "turn.terminal" ? terminal3.runOrdinal : null, 3);
        assert.equal(terminal3?.type === "turn.terminal" ? terminal3.status : null, "completed");
        yield* Queue.take(session.promptSettled);
        assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "fails an active Copilot wake continuation on a lost-session prompt error so the next turn restarts cleanly",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["after-continuation-started"]);
        const sessionId = "copilot-session";
        const sessionEvent = (type: string, data: Record<string, unknown> = {}) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, data },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            sessionEvent("assistant.idle"),
            update({ sessionUpdate: "session_info_update", title: "after turn 1" }),
            // Background wake starts and triggers an active continuation turn that never receives idle.
            sessionEvent("assistant.turn_start"),
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "In-flight wake before lost session." },
            }),
            update({ sessionUpdate: "session_info_update", title: "after wake chunk" }),
            {
              type: "emit_inbound",
              label: "after-continuation-started",
              frame: {
                kind: "response",
                method: "session/prompt",
                error: {
                  code: -32603,
                  message:
                    "Request session.send failed with message: session event delivery failed: session not found: copilot-session",
                },
              },
            },
          ],
          gate,
          true,
          "github-copilot-cli",
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/new",
                result: { sessionId: "restarted" },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/load", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/load", result: {} },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            sessionEvent("assistant.idle"),
            sessionEvent("session.idle", { mode: "interactive" }),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
          ],
        );

        yield* session.runtime.startTurn(session.turnInput(1));
        yield* session.throughMarker("after turn 1");
        yield* session.throughMarker("after wake chunk");

        yield* session.runtime.startTurn(session.turnInput(2, { continuation: true }));
        yield* session.until(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        );

        gate.release("after-continuation-started");
        yield* Queue.take(session.promptSettled);
        const turn2 = yield* session.until((event) => event.type === "turn.terminal");
        const terminal2 = turn2.findLast((event) => event.type === "turn.terminal");
        assert.equal(terminal2?.type === "turn.terminal" ? terminal2.runOrdinal : null, 2);
        assert.equal(terminal2?.type === "turn.terminal" ? terminal2.status : null, "failed");
        assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);

        yield* session.runtime.startTurn(session.turnInput(3));
        const turn3 = yield* session.until((event) => event.type === "turn.terminal");
        const terminal3 = turn3.findLast((event) => event.type === "turn.terminal");
        assert.equal(terminal3?.type === "turn.terminal" ? terminal3.runOrdinal : null, 3);
        assert.equal(terminal3?.type === "turn.terminal" ? terminal3.status : null, "completed");
        yield* Queue.take(session.promptSettled);
        assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("interrupting an active Copilot wake turn settles without timing out", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["after-wake-start"]);
      const sessionId = "copilot-session";
      const sessionEvent = (type: string, data: Record<string, unknown> = {}) => ({
        type: "emit_inbound" as const,
        frame: {
          kind: "notification" as const,
          method: "github.com/copilot/sessionEvent",
          params: { sessionId, type, data },
        },
      });
      const update = (sessionUpdate: Record<string, unknown>) =>
        claudeFrames.update(sessionId, sessionUpdate);
      const session = yield* openClaudeReplaySession(
        [
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "initialize", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "initialize",
              result: {
                protocolVersion: 1,
                agentInfo: { name: "Copilot", version: "1.0.121" },
                agentCapabilities: { loadSession: true },
                authMethods: [],
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/new", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: { kind: "response", method: "session/new", result: { sessionId } },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/prompt", params: "<any>" },
          },
          sessionEvent("assistant.turn_start"),
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Waiting on background agent." },
          }),
          sessionEvent("assistant.idle"),
          update({ sessionUpdate: "session_info_update", title: "after foreground idle" }),
          // Background agent finishes and wakes the root; wake turn stays running.
          sessionEvent("assistant.turn_start"),
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Starting wake reply" },
          }),
          update({ sessionUpdate: "session_info_update", title: "after wake start" }),
          {
            type: "expect_outbound",
            label: "after-wake-start",
            frame: { kind: "notification", method: "session/cancel", params: { sessionId } },
          },
          sessionEvent("assistant.idle", { aborted: true }),
        ],
        gate,
        true,
        "github-copilot-cli",
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      const foreground = yield* session.throughMarker("after foreground idle");
      assert.isDefined(foreground.find((event) => event.type === "turn.terminal"));
      yield* session.throughMarker("after wake start");
      assert.isAbove(session.offers.length, 0);

      const wakeInput = session.turnInput(2, { continuation: true });
      yield* session.runtime.startTurn(wakeInput);
      const startedWake = yield* session.until(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const wakeTurn = startedWake.findLast(
        (event): event is Extract<typeof event, { readonly type: "provider_turn.updated" }> =>
          event.type === "provider_turn.updated",
      );
      assert.isDefined(wakeTurn);
      gate.release("after-wake-start");

      yield* session.runtime.interruptTurn({
        providerThread: wakeInput.providerThread,
        providerTurnId: wakeTurn.providerTurn.id,
      });
      const settled = yield* session.until((event) => event.type === "turn.terminal");
      const terminal = settled.findLast((event) => event.type === "turn.terminal");
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : null, "interrupted");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "re-emits a running Copilot background subagent across a same-run steering restart",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["after-attempt-1-subagent", "after-attempt-2-start"]);
        const sessionId = "copilot-session";
        const sessionEvent = (
          type: string,
          data: Record<string, unknown> = {},
          agentId?: string,
        ) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, ...(agentId === undefined ? {} : { agentId }), data },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            sessionEvent("subagent.started", { toolCallId: "task-1" }, "agent-1"),
            update({
              sessionUpdate: "tool_call",
              toolCallId: "task-1",
              title: "Explore repo",
              kind: "other",
              status: "completed",
              rawInput: {
                agent_type: "explore",
                description: "Explore repo",
                prompt: "Inspect files",
                mode: "background",
              },
            }),
            update({ sessionUpdate: "session_info_update", title: "after attempt 1 subagent" }),
            {
              type: "expect_outbound",
              label: "after-attempt-1-subagent",
              frame: { kind: "notification", method: "session/cancel", params: { sessionId } },
            },
            sessionEvent("assistant.idle", { aborted: true }),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "cancelled" },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            { ...sessionEvent("assistant.turn_start"), label: "after-attempt-2-start" },
            sessionEvent("subagent.completed", { toolCallId: "task-1" }, "agent-1"),
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Steered reply" },
            }),
            sessionEvent("assistant.idle"),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
          ],
          gate,
          true,
          "github-copilot-cli",
        );

        const attempt1 = session.turnInput(1);
        yield* session.runtime.startTurn(attempt1);
        const attempt1Events = yield* session.throughMarker("after attempt 1 subagent");
        const attempt1Turn = attempt1Events.findLast(
          (event): event is Extract<typeof event, { readonly type: "provider_turn.updated" }> =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "running",
        );
        const launchedSubagent = attempt1Events.findLast(
          (event): event is Extract<typeof event, { readonly type: "subagent.updated" }> =>
            event.type === "subagent.updated" && event.subagent.status === "running",
        );
        assert.isDefined(attempt1Turn);
        assert.isDefined(launchedSubagent);

        gate.release("after-attempt-1-subagent");
        yield* session.runtime.interruptTurn({
          providerThread: attempt1.providerThread,
          providerTurnId: attempt1Turn.providerTurn.id,
        });
        const interrupted = yield* session.until((event) => event.type === "turn.terminal");
        const interruptedTerminal = interrupted.findLast(
          (event): event is Extract<typeof event, { readonly type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        );
        assert.equal(interruptedTerminal?.status, "interrupted");

        const attempt2 = {
          ...session.turnInput(2),
          runId: attempt1.runId,
          runOrdinal: attempt1.runOrdinal,
        };
        yield* session.runtime.startTurn(attempt2);
        const adopted = yield* session.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.subagentId === launchedSubagent.subagent.id &&
            event.turnItem.status === "running",
        );
        assert.isDefined(
          adopted.find(
            (event) =>
              event.type === "node.updated" &&
              event.node.id === launchedSubagent.subagent.id &&
              event.node.status === "running",
          ),
        );
        assert.isDefined(
          adopted.find(
            (event) =>
              event.type === "node.updated" &&
              event.node.kind === "root_turn" &&
              event.node.threadId === launchedSubagent.subagent.childThreadId &&
              event.node.status === "running",
          ),
        );
        assert.isDefined(
          adopted.find(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.id === launchedSubagent.subagent.id &&
              event.subagent.status === "running",
          ),
        );

        gate.release("after-attempt-2-start");
        const finished = yield* session.until((event) => event.type === "turn.terminal");
        assert.isDefined(
          finished.find(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.id === launchedSubagent.subagent.id &&
              event.subagent.status === "completed",
          ),
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "re-emits a same-run Copilot carryover terminal when attempt 1 completed before interrupt",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["after-attempt-2-start"]);
        const sessionId = "copilot-session";
        const sessionEvent = (
          type: string,
          data: Record<string, unknown> = {},
          agentId?: string,
        ) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, ...(agentId === undefined ? {} : { agentId }), data },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            sessionEvent("subagent.started", { toolCallId: "task-1" }, "agent-1"),
            update({
              sessionUpdate: "tool_call",
              toolCallId: "task-1",
              title: "Explore repo",
              kind: "other",
              status: "completed",
              rawInput: {
                agent_type: "explore",
                description: "Explore repo",
                prompt: "Inspect files",
                mode: "background",
              },
            }),
            sessionEvent("assistant.idle"),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
            // Subagent finishes after attempt 1 completed (while no consumer may be attached).
            sessionEvent("subagent.completed", { toolCallId: "task-1" }, "agent-1"),
            update({ sessionUpdate: "session_info_update", title: "after gap completion" }),
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            { ...sessionEvent("assistant.turn_start"), label: "after-attempt-2-start" },
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Steered reply" },
            }),
            sessionEvent("assistant.idle"),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
          ],
          gate,
          true,
          "github-copilot-cli",
        );

        const attempt1 = session.turnInput(1);
        yield* session.runtime.startTurn(attempt1);
        const attempt1Events = yield* session.until((event) => event.type === "turn.terminal");
        const launchedSubagent = attempt1Events.findLast(
          (event): event is Extract<typeof event, { readonly type: "subagent.updated" }> =>
            event.type === "subagent.updated" && event.subagent.status === "running",
        );
        assert.isDefined(launchedSubagent);
        yield* session.throughMarker("after gap completion");

        const attempt2 = {
          ...session.turnInput(2),
          runId: attempt1.runId,
          runOrdinal: attempt1.runOrdinal,
        };
        yield* session.runtime.startTurn(attempt2);
        const reattached = yield* session.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.subagentId === launchedSubagent.subagent.id &&
            event.turnItem.status === "completed",
        );
        assert.isUndefined(
          reattached.find(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.id === launchedSubagent.subagent.id &&
              event.subagent.status === "running",
          ),
        );

        gate.release("after-attempt-2-start");
        yield* session.until((event) => event.type === "turn.terminal");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "retires Copilot carryover subagents when requestRuntimeRestart arrives after the turn settled",
    () =>
      Effect.gen(function* () {
        const sessionId = "copilot-session";
        const sessionEvent = (
          type: string,
          data: Record<string, unknown> = {},
          agentId?: string,
        ) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, ...(agentId === undefined ? {} : { agentId }), data },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            sessionEvent("subagent.started", { toolCallId: "task-1" }, "agent-1"),
            update({
              sessionUpdate: "tool_call",
              toolCallId: "task-1",
              title: "Explore repo",
              kind: "other",
              status: "completed",
              rawInput: {
                agent_type: "explore",
                description: "Explore repo",
                prompt: "Inspect files",
                mode: "background",
              },
            }),
            sessionEvent("assistant.idle"),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
          ],
          undefined,
          true,
          "github-copilot-cli",
        );

        const attempt1 = session.turnInput(1);
        yield* session.runtime.startTurn(attempt1);
        const attempt1Events = yield* session.until((event) => event.type === "turn.terminal");
        const attempt1Turn = attempt1Events.findLast(
          (event): event is Extract<typeof event, { readonly type: "provider_turn.updated" }> =>
            event.type === "provider_turn.updated",
        );
        const launchedSubagent = attempt1Events.findLast(
          (event): event is Extract<typeof event, { readonly type: "subagent.updated" }> =>
            event.type === "subagent.updated" && event.subagent.status === "running",
        );
        assert.isDefined(attempt1Turn);
        assert.isDefined(launchedSubagent);
        assert.isTrue(session.runtime.backgroundTasksEndWithProcess);
        assert.isTrue(session.runtime.recycleStalledBackgroundWork);
        assert.isTrue(
          yield* session.runtime.hasPendingBackgroundWorkForThread!(attempt1.providerThread, {
            includeSubagents: true,
          }),
        );

        yield* session.runtime.interruptTurn({
          providerThread: attempt1.providerThread,
          providerTurnId: attempt1Turn.providerTurn.id,
          requestRuntimeRestart: true,
        });
        const retired = yield* session.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.subagentId === launchedSubagent.subagent.id &&
            event.turnItem.status === "interrupted",
        );
        assert.isDefined(
          retired.find(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.id === launchedSubagent.subagent.id &&
              event.subagent.status === "interrupted",
          ),
        );
        assert.isFalse(
          yield* session.runtime.hasPendingBackgroundWorkForThread!(attempt1.providerThread, {
            includeSubagents: true,
          }),
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("clears a listed terminal the agent drops right after the turn ends", () =>
    Effect.gen(function* () {
      const { update } = claudeFrames;
      const idle = (background: ReadonlyArray<unknown>) =>
        update(CLAUDE_ROOT_SESSION, {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "end_turn",
          background,
        });
      const session = yield* openClaudeReplaySession(
        [
          ...claudeFrames.open,
          ...claudeFrames.prompt(1),
          update(CLAUDE_ROOT_SESSION, {
            sessionUpdate: "terminal_update",
            terminalId: "term-1",
            command: "sleep 60",
          }),
          idle([{ type: "terminal", terminalId: "term-1" }]),
          idle([]),
        ],
        undefined,
        true,
        { source: "local", commandPath: "/opt/bin/local-acp" },
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      // The fork's turn start always publishes an explicit (empty) roster, so wait for the
      // idle roster the agent's empty snapshot produces after the turn settles.
      const events = yield* session.until(
        (event) =>
          event.type === "provider_thread.updated" &&
          event.providerThread.status === "idle" &&
          event.providerThread.pendingBackgroundTasks?.length === 0,
      );
      const rosters = events.flatMap((event) =>
        event.type === "provider_thread.updated" || event.type === "turn.terminal" ? [event] : [],
      );
      const [closing, terminal, cleared] = rosters.slice(-3);
      if (closing?.type !== "provider_thread.updated") throw new Error("Missing closing roster");
      assert.deepEqual(closing.providerThread.pendingBackgroundTasks, [
        { taskId: "term-1", kind: "command", description: "sleep 60" },
      ]);
      assert.equal(terminal?.type, "turn.terminal");
      if (cleared?.type !== "provider_thread.updated") throw new Error("Missing cleared roster");
      assert.isUndefined(cleared.sessionScoped);
      assert.equal(cleared.providerThread.status, "idle");
      assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "projects Copilot carryover subagent progress after root settle and closes open child tools on late failure",
    () =>
      Effect.gen(function* () {
        const sessionId = "copilot-carryover-session";
        const copilotEvent = (type: string, data: Record<string, unknown>, agentId?: string) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId,
              type,
              ...(agentId === undefined ? {} : { agentId }),
              data,
            },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.114" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            copilotEvent("assistant.turn_start", {}),
            update({
              sessionUpdate: "tool_call",
              toolCallId: "task-bg-1",
              title: "Manage PR",
              kind: "other",
              status: "completed",
              rawInput: {
                agent_type: "general-purpose",
                prompt: "Manage PR #20",
                description: "Manage PR",
                mode: "background",
              },
            }),
            copilotEvent("subagent.started", { toolCallId: "task-bg-1" }, "agent-bg-1"),
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Started background subagent." },
            }),
            copilotEvent("assistant.idle", {}),
            update({ sessionUpdate: "session_info_update", title: "after root settle" }),
            // Post-settle child tool + message arrive while activeTurn is null.
            update({
              sessionUpdate: "tool_call",
              toolCallId: "child-bash-1",
              title: "gh pr checks",
              kind: "execute",
              status: "in_progress",
              rawInput: { command: "gh pr checks 20" },
              _meta: { "github.com/copilot": { agentId: "agent-bg-1" } },
            }),
            copilotEvent(
              "assistant.message_delta",
              { deltaContent: "Checking CI status" },
              "agent-bg-1",
            ),
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Checking CI status" },
            }),
            update({ sessionUpdate: "session_info_update", title: "after child progress" }),
            // Subagent fails without closing child-bash-1 first.
            copilotEvent(
              "subagent.failed",
              { toolCallId: "task-bg-1", error: "subagent crashed" },
              "agent-bg-1",
            ),
            update({ sessionUpdate: "session_info_update", title: "after child failed" }),
          ],
          undefined,
          false,
          "github-copilot-cli",
        );

        assert.isTrue(session.runtime.backgroundTasksEndWithProcess);
        yield* session.runtime.startTurn(session.turnInput(1));
        const settled = yield* session.throughMarker("after root settle");
        assert.isTrue(
          settled.some((event) => event.type === "turn.terminal" && event.status === "completed"),
        );
        const spawnedSubagent = settled.find(
          (event) => event.type === "subagent.updated" && event.subagent.status === "running",
        );
        assert.isDefined(spawnedSubagent);
        const rootThreadId =
          spawnedSubagent?.type === "subagent.updated" ? spawnedSubagent.subagent.threadId : null;
        assert.isNotNull(rootThreadId);
        const childThreadId =
          spawnedSubagent?.type === "subagent.updated"
            ? spawnedSubagent.subagent.childThreadId
            : null;
        assert.isNotNull(childThreadId);

        const progress = yield* session.throughMarker("after child progress");
        assert.isTrue(
          progress.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.threadId === childThreadId &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.status === "running" &&
              JSON.stringify(event.turnItem.input).includes("gh pr checks 20"),
          ),
          "post-settle child tool call must project onto the child thread",
        );
        assert.isTrue(
          progress.some(
            (event) =>
              event.type === "message.updated" &&
              event.message.threadId === childThreadId &&
              event.message.text.includes("Checking CI status"),
          ),
          "post-settle child text must project onto the child thread",
        );
        assert.isFalse(
          progress.some(
            (event) =>
              event.type === "message.updated" &&
              event.message.threadId === rootThreadId &&
              event.message.text.includes("Checking CI status"),
          ),
          "child text must not leak onto the root thread",
        );

        const failed = yield* session.throughMarker("after child failed");
        const toolInterruptedIdx = failed.findIndex(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.status === "interrupted",
        );
        const subagentFailedIdx = failed.findIndex(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === rootThreadId &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "failed",
        );
        assert.isAtLeast(toolInterruptedIdx, 0, "open child tool must close on carryover failure");
        assert.isAtLeast(subagentFailedIdx, 0, "parent subagent item must transition to failed");
        assert.isBelow(
          toolInterruptedIdx,
          subagentFailedIdx,
          "open child tool must close before publishing the child terminal",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "projects nested Copilot subagent task tool calls during active turns and carryover without settling the parent subagent",
    () =>
      Effect.gen(function* () {
        const sessionId = "copilot-nested-task-session";
        const copilotEvent = (type: string, data: Record<string, unknown>, agentId?: string) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: {
              sessionId,
              type,
              ...(agentId === undefined ? {} : { agentId }),
              data,
            },
          },
        });
        const update = (sessionUpdate: Record<string, unknown>) =>
          claudeFrames.update(sessionId, sessionUpdate);
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.121" },
                  agentCapabilities: { loadSession: true },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            copilotEvent("assistant.turn_start", {}),
            update({
              sessionUpdate: "tool_call",
              toolCallId: "task-bg-1",
              title: "Manage PR",
              kind: "other",
              status: "completed",
              rawInput: {
                agent_type: "general-purpose",
                prompt: "Manage PR #60",
                description: "Manage PR",
                mode: "background",
              },
            }),
            copilotEvent("subagent.started", { toolCallId: "task-bg-1" }, "agent-bg-1"),
            // Nested task invoked while root turn is still active.
            update({
              sessionUpdate: "tool_call",
              toolCallId: "nested-task-active",
              title: "Pre-check review",
              kind: "other",
              status: "in_progress",
              rawInput: {
                agent_type: "code-review:main",
                prompt: "Review pre-check diff",
                description: "Pre-check review",
                mode: "sync",
              },
              _meta: { "github.com/copilot": { agentId: "agent-bg-1" } },
            }),
            copilotEvent(
              "subagent.started",
              { toolCallId: "nested-task-active" },
              "agent-nested-active",
            ),
            copilotEvent(
              "subagent.completed",
              { toolCallId: "nested-task-active" },
              "agent-nested-active",
            ),
            update({
              sessionUpdate: "tool_call_update",
              toolCallId: "nested-task-active",
              status: "completed",
              rawOutput: { content: "No issues" },
              _meta: { "github.com/copilot": { agentId: "agent-bg-1" } },
            }),
            update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Started background subagent." },
            }),
            copilotEvent("assistant.idle", {}),
            update({ sessionUpdate: "session_info_update", title: "after root settle" }),
            // Nested task invoked after root turn settles (carryover path).
            update({
              sessionUpdate: "tool_call",
              toolCallId: "nested-task-carryover",
              title: "Local review of PR #60 fix",
              kind: "other",
              status: "in_progress",
              rawInput: {
                agent_type: "code-review:main",
                prompt: "Review PR #60 fix",
                description: "Local review of PR #60 fix",
                mode: "sync",
              },
              _meta: { "github.com/copilot": { agentId: "agent-bg-1" } },
            }),
            copilotEvent(
              "subagent.started",
              { toolCallId: "nested-task-carryover" },
              "agent-nested-1",
            ),
            update({ sessionUpdate: "session_info_update", title: "after nested carryover start" }),
            copilotEvent(
              "subagent.completed",
              { toolCallId: "nested-task-carryover" },
              "agent-nested-1",
            ),
            update({
              sessionUpdate: "tool_call_update",
              toolCallId: "nested-task-carryover",
              status: "completed",
              rawOutput: { content: "Clean" },
              _meta: { "github.com/copilot": { agentId: "agent-bg-1" } },
            }),
            update({
              sessionUpdate: "session_info_update",
              title: "after nested carryover complete",
            }),
            copilotEvent("subagent.completed", { toolCallId: "task-bg-1" }, "agent-bg-1"),
            update({ sessionUpdate: "session_info_update", title: "after bg complete" }),
          ],
          undefined,
          false,
          "github-copilot-cli",
        );

        yield* session.runtime.startTurn(session.turnInput(1));
        const settled = yield* session.throughMarker("after root settle");
        const spawnedSubagent = settled.find(
          (event) => event.type === "subagent.updated" && event.subagent.status === "running",
        );
        assert.isDefined(spawnedSubagent);
        const childThreadId =
          spawnedSubagent?.type === "subagent.updated"
            ? spawnedSubagent.subagent.childThreadId
            : null;
        assert.isNotNull(childThreadId);
        assert.isTrue(
          settled.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.threadId === childThreadId &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.status === "completed" &&
              event.turnItem.title === "Pre-check review",
          ),
          "nested task invoked during active root turn must project onto the child thread",
        );
        assert.isFalse(
          settled.some(
            (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
          ),
          "completing a nested task during the active turn must not settle the parent subagent",
        );

        const nestedStarted = yield* session.throughMarker("after nested carryover start");
        assert.isTrue(
          nestedStarted.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.threadId === childThreadId &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.status === "running" &&
              event.turnItem.title === "Local review of PR #60 fix",
          ),
          "carryover nested task start must project onto the child thread",
        );

        const nestedDone = yield* session.throughMarker("after nested carryover complete");
        assert.isTrue(
          nestedDone.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.threadId === childThreadId &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.status === "completed" &&
              event.turnItem.title === "Local review of PR #60 fix",
          ),
          "carryover nested task completion must update the child thread tool item",
        );
        assert.isFalse(
          nestedDone.some(
            (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
          ),
          "completing a nested task must not settle the parent background subagent",
        );

        const bgDone = yield* session.throughMarker("after bg complete");
        assert.isTrue(
          bgDone.some(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.childThreadId === childThreadId &&
              event.subagent.status === "completed",
          ),
          "parent background subagent must still settle when its own subagent.completed arrives",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("preserves carryover child projection across an unrelated failed turn", () =>
    Effect.gen(function* () {
      const sessionId = "copilot-carryover-failed-turn";
      const copilotEvent = (type: string, data: Record<string, unknown>, agentId?: string) => ({
        type: "emit_inbound" as const,
        frame: {
          kind: "notification" as const,
          method: "github.com/copilot/sessionEvent",
          params: {
            sessionId,
            type,
            ...(agentId === undefined ? {} : { agentId }),
            data,
          },
        },
      });
      const update = (sessionUpdate: Record<string, unknown>) =>
        claudeFrames.update(sessionId, sessionUpdate);
      const session = yield* openClaudeReplaySession(
        [
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "initialize", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "initialize",
              result: {
                protocolVersion: 1,
                agentInfo: { name: "Copilot", version: "1.0.114" },
                agentCapabilities: { loadSession: true },
                authMethods: [],
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/new", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: { kind: "response", method: "session/new", result: { sessionId } },
          },
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/prompt", params: "<any>" },
          },
          copilotEvent("assistant.turn_start", {}),
          update({
            sessionUpdate: "tool_call",
            toolCallId: "task-bg-keep",
            title: "Keep projecting",
            kind: "other",
            status: "completed",
            rawInput: {
              agent_type: "general-purpose",
              prompt: "Background worker",
              description: "Keep projecting",
              mode: "background",
            },
          }),
          copilotEvent("subagent.started", { toolCallId: "task-bg-keep" }, "agent-keep"),
          copilotEvent("assistant.idle", {}),
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "session/prompt",
              result: { stopReason: "end_turn" },
            },
          },
          update({ sessionUpdate: "session_info_update", title: "turn 1 settled" }),
          // Turn 2 fails with a prompt RPC error; turn 1's background child must keep projecting.
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/prompt", params: "<any>" },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "session/prompt",
              error: { code: -32000, message: "transient prompt failure" },
            },
          },
          update({ sessionUpdate: "session_info_update", title: "turn 2 failed" }),
          update({
            sessionUpdate: "tool_call",
            toolCallId: "child-tool-after-t2",
            title: "Still running",
            kind: "other",
            status: "completed",
            rawInput: { marker: "after-t2" },
            _meta: { "github.com/copilot": { agentId: "agent-keep" } },
          }),
          copilotEvent("subagent.completed", { toolCallId: "task-bg-keep" }, "agent-keep"),
          update({ sessionUpdate: "session_info_update", title: "child finished" }),
        ],
        undefined,
        false,
        "github-copilot-cli",
      );

      yield* session.runtime.startTurn(session.turnInput(1));
      const turn1 = yield* session.throughMarker("turn 1 settled");
      const spawned = turn1.find(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      const rootThreadId = spawned?.type === "subagent.updated" ? spawned.subagent.threadId : null;
      assert.isNotNull(rootThreadId);
      const childThreadId =
        spawned?.type === "subagent.updated" ? spawned.subagent.childThreadId : null;
      assert.isNotNull(childThreadId);

      yield* session.runtime.startTurn(session.turnInput(2));
      const turn2 = yield* session.throughMarker("turn 2 failed");
      const afterFail = yield* session.throughMarker("child finished");
      const isFailedTerminal = (event: ProviderAdapter.ProviderAdapterEvent) =>
        event.type === "turn.terminal" && event.status === "failed";
      // The prompt error settles turn 2 asynchronously, so its terminal can trail the marker.
      if (![...turn2, ...afterFail].some(isFailedTerminal)) {
        yield* session.until(isFailedTerminal);
      }
      assert.isTrue(
        afterFail.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.title === "Still running",
        ),
        "run A's child must keep projecting progress even after unrelated run B fails",
      );
      assert.isTrue(
        afterFail.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === rootThreadId &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed",
        ),
        "run A's child terminal must still project after unrelated run B fails",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("advertises interactive Copilot client capabilities on initialize", () =>
    Effect.gen(function* () {
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* (yield* Path.Path).fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const requests: Array<{ readonly method: string; readonly payload: unknown }> = [];
      const instanceId = ProviderInstanceId.make("copilot-interactive-capabilities");
      const adapter = yield* makeAcpRegistryAdapter({
        selfInvocation,
        instanceId,
        settings: yield* decodeAcpRegistryAdapterSettings({ agentId: "github-copilot-cli" }),
        environment: {},
        nativeLogging: () => ({
          requestLogger: (event) =>
            Effect.sync(() => {
              if (event.status === "started") requests.push(event);
            }),
        }),
      }).pipe(
        Effect.provide(
          makeTestAcpRegistryCatalog({
            resolve: () =>
              Effect.succeed({
                distribution: "local" as const,
                spawn: {
                  command: process.execPath,
                  args: [mockAgentPath],
                  env: { T3_ACP_SESSION_LIFECYCLE: "1" },
                },
              }),
          }),
        ),
      );
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const threadId = ThreadId.make("thread-copilot-interactive-capabilities");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-copilot-interactive"),
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });

      const initializePayload = requests.find((event) => event.method === "initialize")?.payload as
        | {
            readonly clientCapabilities?: {
              readonly _meta?: Record<
                string,
                { readonly interactive?: unknown; readonly events?: unknown }
              >;
            };
          }
        | undefined;
      const copilotMeta = initializePayload?.clientCapabilities?._meta?.["github.com/copilot"];
      assert.equal(copilotMeta?.interactive, true);
      assert.isTrue(Array.isArray(copilotMeta?.events) && copilotMeta.events.length > 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "negotiates native ACP steering for Copilot only when initialize advertises _meta.steering.supported",
    () =>
      Effect.gen(function* () {
        const openWithMeta = (meta?: Record<string, unknown>) =>
          openClaudeReplaySession(
            [
              {
                type: "expect_outbound",
                frame: { kind: "request", method: "initialize", params: "<any>" },
              },
              {
                type: "emit_inbound",
                frame: {
                  kind: "response",
                  method: "initialize",
                  result: {
                    protocolVersion: 1,
                    agentInfo: { name: "Copilot", version: "1.0.125" },
                    agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
                    authMethods: [],
                    ...(meta === undefined ? {} : { _meta: meta }),
                  },
                },
              },
              {
                type: "expect_outbound",
                frame: { kind: "request", method: "session/new", params: "<any>" },
              },
              {
                type: "emit_inbound",
                frame: {
                  kind: "response",
                  method: "session/new",
                  result: { sessionId: "copilot-steer-negotiation" },
                },
              },
            ],
            undefined,
            false,
            "github-copilot-cli",
          );

        const supported = yield* openWithMeta({ steering: { supported: true } });
        assert.isTrue(supported.runtime.providerSession.capabilities.turns.supportsActiveSteering);

        const disabled = yield* openWithMeta({ steering: { supported: false } });
        assert.isFalse(disabled.runtime.providerSession.capabilities.turns.supportsActiveSteering);

        const legacy = yield* openWithMeta();
        assert.isFalse(legacy.runtime.providerSession.capabilities.turns.supportsActiveSteering);
        const turn1 = legacy.turnInput(1);
        const unsupported = yield* Effect.flip(
          legacy.runtime.steerTurn({
            threadId: turn1.threadId,
            runId: turn1.runId,
            providerThread: legacy.providerThread,
            providerTurnId: (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
              driver: ACP_REGISTRY_PROVIDER,
              nativeTurnId: "unused",
            }),
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("copilot-steer-unsupported"),
              text: "follow up",
              attachments: [],
            },
          }),
        );
        assert.equal(unsupported._tag, "ProviderAdapterSteerRunUnsupportedError");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "steers an active Copilot turn via _session/steering and handles injected, promptRequired, and unexpected outcomes",
    () =>
      Effect.gen(function* () {
        const sessionId = "copilot-steer-active";
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const pngBase64 =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
        const attachmentId = "copilot-steer-img.png";
        const attachmentPath = path.join(host.paths.attachmentsDir, attachmentId);
        yield* fileSystem.writeFile(attachmentPath, Buffer.from(pngBase64, "base64"));

        const sessionEvent = (type: string) => ({
          type: "emit_inbound",
          frame: {
            kind: "notification",
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, data: {} },
          },
        });
        const steerExchange = (
          prompt: ReadonlyArray<Record<string, unknown>>,
          result: Record<string, unknown>,
        ) => [
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "_session/steering", params: { sessionId, prompt } },
          },
          {
            type: "emit_inbound",
            frame: { kind: "response", method: "_session/steering", result },
          },
        ];
        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Copilot", version: "1.0.125" },
                  agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
                  authMethods: [],
                  _meta: { steering: { supported: true } },
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            claudeFrames.update(sessionId, {
              sessionUpdate: "session_info_update",
              title: "running before steer",
            }),
            ...steerExchange(
              [
                {
                  type: "text",
                  text: `Check this image with /deploy-check\n\n[Attached image "red.png" is saved at: ${attachmentPath}]`,
                },
                { type: "image", data: pngBase64, mimeType: "image/png" },
              ],
              { outcome: "injected" },
            ),
            ...steerExchange(
              [
                {
                  type: "text",
                  text: "<external_note>Note A</external_note>\n\nToo late to steer",
                },
              ],
              { outcome: "promptRequired", reason: "noRunningTurn" },
            ),
            ...steerExchange([{ type: "text", text: "Unexpected outcome steer" }], {
              outcome: "unexpected",
            }),
            claudeFrames.update(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "steered reply" },
            }),
            sessionEvent("assistant.idle"),
            sessionEvent("session.idle"),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            sessionEvent("assistant.idle"),
            sessionEvent("session.idle"),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
          ],
          undefined,
          false,
          "github-copilot-cli",
        );

        const turn1 = session.turnInput(1);
        if (turn1.runtimePolicy.cwd === null) throw new Error("Missing test cwd");
        const skillDir = path.join(turn1.runtimePolicy.cwd, ".github", "skills", "deploy-check");
        yield* fileSystem.makeDirectory(skillDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(skillDir, "SKILL.md"),
          "---\nname: deploy-check\n---\n",
        );
        yield* session.runtime.startTurn(turn1);
        const started = yield* session.throughMarker("running before steer");
        const running = started.findLast((event) => event.type === "provider_turn.updated");
        if (running?.type !== "provider_turn.updated") {
          throw new Error("Missing active Copilot turn");
        }

        const steerBase = {
          threadId: turn1.threadId,
          runId: turn1.runId,
          providerThread: session.providerThread,
          providerTurnId: running.providerTurn.id,
        };

        const imageAttachment = {
          type: "image" as const,
          id: attachmentId,
          name: "red.png",
          mimeType: "image/png",
          sizeBytes: Buffer.from(pngBase64, "base64").byteLength,
        };

        const declinedSkill = yield* Effect.flip(
          session.runtime.steerTurn({
            ...steerBase,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("copilot-steer-skill-command"),
              text: "$deploy-check now",
              attachments: [imageAttachment],
            },
          }),
        );
        assert.equal(declinedSkill._tag, "ProviderAdapterSteerDeclinedError");

        yield* session.runtime.steerTurn({
          ...steerBase,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("copilot-steer-injected-1"),
            text: "Check this image with $deploy-check",
            attachments: [imageAttachment],
          },
        });

        const declined = yield* Effect.flip(
          session.runtime.steerTurn({
            ...steerBase,
            appContext: [{ key: "note", text: "Note A" }],
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("copilot-steer-declined"),
              text: "Too late to steer",
              attachments: [],
            },
          }),
        );
        assert.equal(declined._tag, "ProviderAdapterSteerDeclinedError");

        const unexpected = yield* Effect.flip(
          session.runtime.steerTurn({
            ...steerBase,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("copilot-steer-unexpected"),
              text: "Unexpected outcome steer",
              attachments: [],
            },
          }),
        );
        assert.equal(unexpected._tag, "ProviderAdapterSteerRunError");

        assert.equal((yield* session.terminal).status, "completed");

        const turn2 = session.turnInput(2);
        yield* session.runtime.startTurn({
          ...turn2,
          appContext: [{ key: "note", text: "Note A" }],
          message: { ...turn2.message, text: "Too late to steer" },
        });
        assert.equal((yield* session.terminal).status, "completed");

        const outbound = yield* Queue.takeAll(session.outgoing);
        const prompts = outbound.filter(
          (
            frame,
          ): frame is {
            readonly method: string;
            readonly params?: {
              readonly prompt?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
            };
          } =>
            typeof frame === "object" &&
            frame !== null &&
            "method" in frame &&
            frame.method === "session/prompt",
        );
        const fallbackText =
          prompts
            .at(-1)
            ?.params?.prompt?.flatMap((block) =>
              block.type === "text" && block.text ? [block.text] : [],
            )
            .join("\n") ?? "";
        assert.include(fallbackText, "<external_note>Note A</external_note>");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "handles Copilot read-only shell permission metadata across auto-accept-edits and approval-required turns",
    () =>
      Effect.gen(function* () {
        const sessionId = "copilot-readonly-shell-session";
        const sessionEvent = (type: string) => ({
          type: "emit_inbound" as const,
          frame: {
            kind: "notification" as const,
            method: "github.com/copilot/sessionEvent",
            params: { sessionId, type, data: {} },
          },
        });
        const readOnlyOptions = [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_once", kind: "reject_once", name: "Deny" },
        ];
        const standardOptions = [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "allow_always", kind: "allow_always", name: "Always allow" },
          { optionId: "reject_once", kind: "reject_once", name: "Deny" },
        ];

        const session = yield* openClaudeReplaySession(
          [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: false },
                  _meta: { "github.com/copilot": { approveReadOnlyShellCommands: false } },
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            // Turn 1: auto-accept-edits auto-allows read-only shell (even ID-only) and asks on mutating shell.
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            claudeFrames.update(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: "ro-1",
              title: "pwd",
              kind: "execute",
              status: "pending",
            }),
            {
              type: "emit_inbound",
              frame: {
                kind: "request",
                method: "session/request_permission",
                params: {
                  sessionId,
                  toolCall: { toolCallId: "ro-1", title: "pwd" },
                  options: readOnlyOptions,
                  _meta: { "github.com/copilot": { readOnly: true } },
                },
              },
            },
            {
              type: "expect_outbound",
              frame: {
                kind: "response",
                method: "session/request_permission",
                result: { outcome: { outcome: "selected", optionId: "allow_once" } },
              },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "request",
                method: "session/request_permission",
                params: {
                  sessionId,
                  toolCall: { toolCallId: "mut-1", title: "touch /tmp/x", kind: "execute" },
                  options: standardOptions,
                },
              },
            },
            {
              type: "expect_outbound",
              frame: {
                kind: "response",
                method: "session/request_permission",
                result: { outcome: { outcome: "selected", optionId: "allow_always" } },
              },
            },
            sessionEvent("assistant.idle"),
            sessionEvent("session.idle"),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
            // Turn 2: approval-required on the same runtime prompts without session-wide approval.
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            sessionEvent("assistant.turn_start"),
            {
              type: "emit_inbound",
              frame: {
                kind: "request",
                method: "session/request_permission",
                params: {
                  sessionId,
                  toolCall: { toolCallId: "ro-2", title: "pwd", kind: "execute" },
                  options: readOnlyOptions,
                  _meta: { "github.com/copilot": { readOnly: true } },
                },
              },
            },
            {
              type: "expect_outbound",
              frame: {
                kind: "response",
                method: "session/request_permission",
                result: { outcome: { outcome: "selected", optionId: "allow_once" } },
              },
            },
            sessionEvent("assistant.idle"),
            sessionEvent("session.idle"),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
          ],
          undefined,
          false,
          "github-copilot-cli",
        );

        const baseTurn1 = session.turnInput(1);
        yield* session.runtime.startTurn({
          ...baseTurn1,
          appThread: { ...baseTurn1.appThread, runtimeMode: "auto-accept-edits" },
          runtimePolicy: { ...baseTurn1.runtimePolicy, runtimeMode: "auto-accept-edits" },
        });
        const turn1ApprovalEvents = yield* session.until(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        );
        const turn1ApprovalItem = turn1ApprovalEvents.at(-1)!;
        if (
          turn1ApprovalItem.type !== "turn_item.updated" ||
          turn1ApprovalItem.turnItem.type !== "approval_request"
        ) {
          throw new Error("Missing mutating shell approval card");
        }
        assert.equal(turn1ApprovalItem.turnItem.nativeItemRef?.nativeId, "mut-1");
        assert.isUndefined(turn1ApprovalItem.turnItem.options);
        yield* session.runtime.respondToRuntimeRequest({
          requestId: turn1ApprovalItem.turnItem.requestId,
          decision: "acceptForSession",
        });
        assert.equal((yield* session.terminal).status, "completed");

        const baseTurn2 = session.turnInput(2);
        yield* session.runtime.startTurn({
          ...baseTurn2,
          appThread: { ...baseTurn2.appThread, runtimeMode: "approval-required" },
          runtimePolicy: { ...baseTurn2.runtimePolicy, runtimeMode: "approval-required" },
        });
        const turn2ApprovalEvents = yield* session.until(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        );
        const turn2ApprovalItem = turn2ApprovalEvents.at(-1)!;
        if (
          turn2ApprovalItem.type !== "turn_item.updated" ||
          turn2ApprovalItem.turnItem.type !== "approval_request"
        ) {
          throw new Error("Missing read-only shell approval card");
        }
        assert.equal(turn2ApprovalItem.turnItem.nativeItemRef?.nativeId, "ro-2");
        assert.deepEqual(
          turn2ApprovalItem.turnItem.options?.map((option) => option.decision),
          ["accept", "decline", "cancel"],
        );
        // Even a stale acceptForSession answer must downgrade to single-run allow_once.
        yield* session.runtime.respondToRuntimeRequest({
          requestId: turn2ApprovalItem.turnItem.requestId,
          decision: "acceptForSession",
        });
        assert.equal((yield* session.terminal).status, "completed");

        const outbound = yield* Queue.takeAll(session.outgoing);
        const initialize = outbound.find(
          (
            frame,
          ): frame is {
            readonly method: string;
            readonly params?: {
              readonly clientCapabilities?: {
                readonly _meta?: Record<string, Record<string, unknown>>;
              };
            };
          } =>
            typeof frame === "object" &&
            frame !== null &&
            "method" in frame &&
            frame.method === "initialize",
        );
        assert.isUndefined(
          initialize?.params?.clientCapabilities?._meta?.["github.com/copilot"]
            ?.approveReadOnlyShellCommands,
        );
      }).pipe(Effect.provide(layerTest)),
  );
});
