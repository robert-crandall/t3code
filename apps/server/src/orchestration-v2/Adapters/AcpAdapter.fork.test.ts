import {
  extractCopilotSubagentUpdate,
  makeCopilotSubagentRouting,
  normalizeDevinSessionUpdate,
} from "@t3tools/provider-acp-registry/testing";
// oxlint-disable effecttsgo/node-builtin-import -- one case serves a real node:http endpoint; fixture files are read and their paths joined inline
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DocumentText from "../../provider/DocumentText.ts";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  ACP_EMPTY_OPTION_VALUE,
  ACP_LITERAL_EMPTY_OPTION_VALUE,
  acpProviderOptionDescriptors,
} from "@t3tools/provider-acp/server/sessionConfig";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeTurnInput } from "./AcpAdapter.testkit.ts";
import {
  type AcpAdapterExtensionContext,
  type AcpAdapterSubagentUpdate,
  AcpProviderCapabilities,
  acpScopedNativeId,
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
} from "@t3tools/provider-acp/server/adapter";

const layerHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerTest = Layer.mergeAll(
  DocumentText.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
// Node spends ~0.5s loading the agent scripts' TypeScript module graph on every spawn;
// a bundle built once per file starts in ~0.15s. Tests still talk to a real subprocess.
const bundledAgents = Deferred.makeUnsafe<{
  readonly mock: string;
  readonly replay: string;
  readonly compileCache: string;
}>();
const bundledMockAgentPath = Deferred.await(bundledAgents).pipe(
  Effect.map((agents) => agents.mock),
);
const bundleAgents = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const outDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-agents-" });
  const input = {
    mock: yield* path.fromFileUrl(new URL("../../../scripts/acp-mock-agent.ts", import.meta.url)),
    replay: yield* path.fromFileUrl(
      new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
    ),
  };
  const { build } = yield* Effect.promise(() => import("vite-plus"));
  yield* Effect.promise(() =>
    build({
      configFile: false,
      logLevel: "silent",
      root: path.dirname(input.mock),
      ssr: { noExternal: true },
      build: {
        ssr: true,
        outDir,
        rollupOptions: { input, output: { format: "es", entryFileNames: "[name].mjs" } },
      },
    }),
  );
  yield* Deferred.succeed(bundledAgents, {
    mock: path.join(outDir, "mock.mjs"),
    replay: path.join(outDir, "replay.mjs"),
    compileCache: path.join(outDir, "compile-cache"),
  });
}).pipe(Effect.provide(NodeServices.layer));

const ACP_TEST_DRIVER = ProviderDriverKind.make("acp-test");
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function makeMockRuntime(input: {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly mockAgentPath: string;
  readonly environment?:
    | Readonly<Record<string, string>>
    | ((runtimeOrdinal: number) => Readonly<Record<string, string>>);
  readonly protocolEvents?: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>;
  readonly acceptsUnadvertisedHttpMcp?: boolean;
  readonly cancelBehavior?: AcpSessionRuntime.AcpSessionRuntimeOptions["cancelBehavior"];
  // Also opts into replay-idle readiness, which runtimes leave off by default.
  readonly sessionLoadReplayIdleGap?: Duration.Input;
  readonly ownDescendantProcessGroups?: boolean;
  readonly ownDetachedProcessGroup?: boolean;
  readonly processGroupPlatform?: NodeJS.Platform;
  readonly processGroupTerminationGrace?: Duration.Input;
  readonly agentTerminationGrace?: Duration.Input;
  readonly linuxCgroupController?: AcpSessionRuntime.AcpSessionRuntimeOptions["linuxCgroupController"];
  readonly posixProcessTreeController?: AcpSessionRuntime.AcpSessionRuntimeOptions["posixProcessTreeController"];
  readonly windowsProcessTreeTerminator?: AcpSessionRuntime.AcpSessionRuntimeOptions["windowsProcessTreeTerminator"];
  readonly wrapCancel?: (
    cancel: AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"];
  readonly wrapOutgoingResponse?: (
    onOutgoingResponse: NonNullable<AcpAdapterRuntimeInput["onOutgoingResponse"]>,
  ) => NonNullable<AcpAdapterRuntimeInput["onOutgoingResponse"]>;
  readonly wrapRuntime?: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    runtimeOrdinal: number,
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"];
}): AcpAdapterFlavor["makeRuntime"] {
  let runtimeOrdinal = 0;
  return (runtimeInput) =>
    Effect.gen(function* () {
      runtimeOrdinal += 1;
      const protocolEvents = input.protocolEvents;
      const protocolLogging =
        protocolEvents === undefined
          ? runtimeInput.protocolLogging
          : {
              ...runtimeInput.protocolLogging,
              logIncoming: true,
              logOutgoing: true,
              logger: (event: EffectAcpProtocol.AcpProtocolLogEvent) =>
                Queue.offer(protocolEvents, event).pipe(
                  Effect.andThen(runtimeInput.protocolLogging.logger?.(event) ?? Effect.void),
                  Effect.asVoid,
                ),
            };
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...runtimeInput,
          ...(input.acceptsUnadvertisedHttpMcp === undefined
            ? {}
            : { acceptsUnadvertisedHttpMcp: input.acceptsUnadvertisedHttpMcp }),
          ...(input.cancelBehavior === undefined ? {} : { cancelBehavior: input.cancelBehavior }),
          ...(input.sessionLoadReplayIdleGap === undefined
            ? {}
            : {
                sessionLoadReplayIdleGap: input.sessionLoadReplayIdleGap,
                sessionLoadReplayIdleReadiness: true,
              }),
          ...(input.ownDetachedProcessGroup === undefined
            ? {}
            : { ownDetachedProcessGroup: input.ownDetachedProcessGroup }),
          ...(input.ownDescendantProcessGroups === undefined
            ? {}
            : { ownDescendantProcessGroups: input.ownDescendantProcessGroups }),
          ...(input.ownDetachedProcessGroup === true
            ? { processGroupPlatform: input.processGroupPlatform ?? "linux" }
            : {}),
          ...(input.agentTerminationGrace === undefined
            ? {}
            : { agentTerminationGrace: input.agentTerminationGrace }),
          ...(input.processGroupTerminationGrace === undefined
            ? {}
            : { processGroupTerminationGrace: input.processGroupTerminationGrace }),
          ...(input.linuxCgroupController === undefined
            ? {}
            : { linuxCgroupController: input.linuxCgroupController }),
          ...(input.posixProcessTreeController === undefined
            ? {}
            : { posixProcessTreeController: input.posixProcessTreeController }),
          ...(input.windowsProcessTreeTerminator === undefined
            ? {}
            : { windowsProcessTreeTerminator: input.windowsProcessTreeTerminator }),
          protocolLogging,
          spawn: {
            command: process.execPath,
            args: [input.mockAgentPath],
            cwd: runtimeInput.cwd,
            env: {
              T3_ACP_SESSION_LIFECYCLE: "1",
              NODE_COMPILE_CACHE: (yield* Deferred.await(bundledAgents)).compileCache,
              ...(typeof input.environment === "function"
                ? input.environment(runtimeOrdinal)
                : input.environment),
            },
          },
          authMethodId: "test",
          ...(input.wrapOutgoingResponse === undefined ||
          runtimeInput.onOutgoingResponse === undefined
            ? {}
            : {
                onOutgoingResponse: input.wrapOutgoingResponse(runtimeInput.onOutgoingResponse),
              }),
        }).pipe(
          Layer.provide(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
          ),
        ),
      );
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
      const wrapped = {
        ...runtime,
        ...(input.wrapCancel === undefined ? {} : { cancel: input.wrapCancel(runtime.cancel) }),
      };
      return input.wrapRuntime?.(wrapped, runtimeOrdinal) ?? wrapped;
    });
}

const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);

const makePromptInactivityHarness = Effect.fnUntraced(function* (input: {
  readonly environment: (runtimeOrdinal: number) => Readonly<Record<string, string>>;
  readonly runtimeMode?: "full-access" | "approval-required";
  readonly watchPromptOutcome?: AcpAdapterFlavor["watchPromptOutcome"];
  readonly readPromptBackgroundActivity?: AcpAdapterFlavor["readPromptBackgroundActivity"];
  /** Ends replies with `usage_update` and verifies a silent prompt this long after one. */
  readonly unsettledReplyVerifyGrace?: Duration.Input;
  readonly wrapPrompt?: (
    prompt: AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"];
  readonly cancelled?: Deferred.Deferred<void>;
  readonly followAgentWorkState?: boolean;
  readonly sessionScope?: Scope.Scope;
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const natives: Array<AcpSessionRuntime.AcpSessionRuntime["Service"]> = [];
  const runtimeInputs: AcpAdapterRuntimeInput[] = [];
  const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
  const instanceId = ProviderInstanceId.make("acp-prompt-inactivity");
  const baseMakeRuntime = makeMockRuntime({
    childProcessSpawner,
    mockAgentPath: yield* bundledMockAgentPath,
    environment: input.environment,
    wrapRuntime: (runtime) => {
      natives.push(runtime);
      return {
        ...runtime,
        prompt: input.wrapPrompt?.(runtime.prompt) ?? runtime.prompt,
        cancel:
          input.cancelled === undefined
            ? runtime.cancel
            : Deferred.succeed(input.cancelled, undefined).pipe(Effect.andThen(runtime.cancel)),
      };
    },
  });
  const adapter = yield* makeAcpAdapter({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilities,
      promptInactivityTimeout: "15 minutes",
      ...(input.watchPromptOutcome === undefined
        ? {}
        : { watchPromptOutcome: input.watchPromptOutcome }),
      ...(input.readPromptBackgroundActivity === undefined
        ? {}
        : { readPromptBackgroundActivity: input.readPromptBackgroundActivity }),
      ...(input.unsettledReplyVerifyGrace === undefined
        ? {}
        : {
            replyEndsWithUsageUpdate: true,
            unsettledReplyVerifyGrace: input.unsettledReplyVerifyGrace,
          }),
      ...(input.followAgentWorkState === true ? { followAgentWorkState: true } : {}),
      makeRuntime: (runtimeInput) =>
        Effect.sync(() => {
          runtimeInputs.push(runtimeInput);
        }).pipe(Effect.andThen(baseMakeRuntime(runtimeInput))),
    },
    selfInvocation: yield* resolveSelfInvocation(),
    ...(input.followAgentWorkState === true
      ? { continuationRequests: { offer: () => Effect.void } }
      : {}),
    testHooks: {
      onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
    },
  });
  const threadId = ThreadId.make("thread-acp-prompt-inactivity");
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const opened = adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-inactivity"),
    modelSelection,
    runtimePolicy,
  });
  const runtime = yield* input.sessionScope === undefined
    ? opened
    : opened.pipe(Effect.provideService(Scope.Scope, input.sessionScope));
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const startTurn = (ordinal: number) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
        ),
      ),
    );
  return {
    runtime,
    natives,
    inactivityChecks,
    providerThread,
    startTurn,
    /** A turn still running makes the next start fail, without waiting on time. */
    nextTurnRejected: (ordinal: number) =>
      startTurn(ordinal).pipe(
        Effect.flip,
        Effect.map(
          (error) =>
            isProviderAdapterProtocolError(error.cause) &&
            error.cause.reason === "previous_turn_active",
        ),
        Effect.catchCause(() => Effect.succeed(false)),
      ),
    emitUpdate: (notification: EffectAcpSchema.SessionNotification) =>
      natives.at(-1)!.request("_test/emit-update", notification),
    /** Reports the latest runtime's transport as lost while its process keeps running. */
    terminate: () =>
      runtimeInputs
        .at(-1)!
        .onTermination(
          new EffectAcpErrors.AcpTransportError({ detail: "Injected termination", cause: "test" }),
        ),
    terminals: (count: number) =>
      runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.take(count),
        Stream.runCollect,
        Effect.map((events) =>
          Array.from(events, (event) => {
            if (event.type !== "turn.terminal") throw new Error("Expected a turn terminal");
            return event;
          }),
        ),
      ),
  };
});

function rawProtocolMethod(event: EffectAcpProtocol.AcpProtocolLogEvent): string | undefined {
  if (event.stage !== "raw" || typeof event.payload !== "string") return undefined;
  for (const line of event.payload.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeUnknownJson(trimmed));
    if (typeof decoded === "object" && decoded !== null && "method" in decoded) {
      const method = (decoded as { readonly method?: unknown }).method;
      if (typeof method === "string") return method;
    }
  }
  return undefined;
}

function rawProtocolRequest(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
): { readonly method?: unknown; readonly params?: unknown } | undefined {
  if (event.stage !== "raw" || typeof event.payload !== "string") return undefined;
  for (const line of event.payload.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeUnknownJson(trimmed));
    if (typeof decoded === "object" && decoded !== null && "method" in decoded) {
      return decoded;
    }
  }
  return undefined;
}

function rawProtocolRequestParam(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
  key: string,
): unknown {
  const params = rawProtocolRequest(event)?.params;
  return typeof params === "object" && params !== null ? Reflect.get(params, key) : undefined;
}

function rawProtocolPromptTextBlocks(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
): Array<{ type: "text"; text: string }> {
  const prompt = rawProtocolRequestParam(event, "prompt");
  if (!Array.isArray(prompt)) return [];
  return prompt.flatMap((block) =>
    typeof block === "object" &&
    block !== null &&
    Reflect.get(block, "type") === "text" &&
    typeof Reflect.get(block, "text") === "string"
      ? [{ type: "text" as const, text: Reflect.get(block, "text") as string }]
      : [],
  );
}

const pollProtocolMethods = (events: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>) =>
  Effect.gen(function* () {
    const methods: string[] = [];
    let polled = 0;
    let event = yield* Queue.poll(events);
    while (Option.isSome(event) && polled < 256) {
      polled += 1;
      const method = rawProtocolMethod(event.value);
      if (method !== undefined) methods.push(method);
      event = yield* Queue.poll(events);
    }
    return methods;
  });

const makeInstructionCompactionHarness = Effect.fnUntraced(function* (
  environment: Readonly<Record<string, string>>,
  followAgentWorkState = false,
  drainPromptEvents = true,
  prepareAttachments = false,
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const selfInvocation = yield* resolveSelfInvocation();
  const mockAgentPath = yield* bundledMockAgentPath;
  const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
  const instanceId = ProviderInstanceId.make("acp-test-instruction-compaction");
  const threadId = ThreadId.make("thread-acp-instruction-compaction");
  let rejectLoad = false;
  yield* (yield* McpProviderSessions.McpProviderSessions).set({
    environmentId: EnvironmentId.make("environment-acp-instruction-compaction"),
    threadId,
    providerSessionId: "mcp-session-acp-instruction-compaction",
    providerInstanceId: instanceId,
    endpoint: "http://127.0.0.1:43123/mcp",
    authorizationHeader: "Bearer instruction-compaction-token",
    browserToolsAvailable: true,
    capabilities: new Set(["preview"]),
  });
  type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
  let sessionUpdate: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
  let copilotSessionEvent:
    | ((event: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>)
    | undefined;
  let duringNextPreparation: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
  let nextPromptStopReason: "cancelled" | "refusal" | "error" | undefined;
  let duringNextPrompt: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
  let afterNextPromptCallback: Effect.Effect<void> = Effect.void;
  let native: Runtime | undefined;
  const prepare = Effect.suspend(() => {
    const during = duringNextPreparation;
    duringNextPreparation = Effect.void;
    return during.pipe(Effect.orDie);
  });
  const adapter = yield* makeAcpAdapter({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilities,
      supportsCompaction: true,
      followAgentWorkState,
      rewriteUserText: (text) =>
        prepareAttachments ? Effect.succeed(text) : prepare.pipe(Effect.as(text)),
      ...(prepareAttachments
        ? {
            buildAttachmentPrompt: () => prepare.pipe(Effect.as([])),
          }
        : {}),
      registerExtensions: makeCopilotSubagentRouting().registerExtensions,
      // Routes updates tagged with a Devin subagent context to that child session.
      normalizeSessionUpdate: normalizeDevinSessionUpdate,
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment,
        wrapRuntime: (runtime) => ({
          ...runtime,
          // The captured handlers deliver frames between turns, while no prompt is in flight.
          handleSessionUpdate: (next) =>
            Effect.sync(() => {
              sessionUpdate = next;
              native = runtime;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
          loadSession: (sessionId, options) =>
            rejectLoad
              ? Effect.fail(EffectAcpErrors.AcpRequestError.internalError("Mock load failure"))
              : runtime.loadSession(sessionId, options),
          handleExtNotification: (method, payload, next) =>
            Effect.sync(() => {
              if (method === "github.com/copilot/sessionEvent") {
                copilotSessionEvent = next as typeof copilotSessionEvent;
              }
            }).pipe(Effect.andThen(runtime.handleExtNotification(method, payload, next))),
          // Make compaction during prompt completion deterministic at the adapter boundary.
          prompt: (payload, options) =>
            runtime.prompt(payload, options).pipe(
              Effect.tap(() => (drainPromptEvents ? runtime.drainEvents : Effect.void)),
              Effect.tap(() => {
                const during = duringNextPrompt;
                duringNextPrompt = Effect.void;
                return during;
              }),
              // Grok's local cancel reports `cancelled` even when the agent never saw the prompt.
              Effect.map((result) => {
                if (nextPromptStopReason === undefined) return result;
                const stopReason = nextPromptStopReason;
                nextPromptStopReason = undefined;
                return { ...result, stopReason };
              }),
            ),
        }),
      }),
    },
    selfInvocation,
    continuationRequests: { offer: () => Effect.void },
    testHooks: {
      afterPromptCallback: () => {
        const after = afterNextPromptCallback;
        afterNextPromptCallback = Effect.void;
        return after;
      },
    },
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const open = Effect.fnUntraced(function* (initialNativeThreadId?: string) {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const runtime = yield* adapter
      .openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-instruction-compaction"),
        modelSelection,
        runtimePolicy,
        ...(initialNativeThreadId === undefined ? {} : { initialNativeThreadId }),
      })
      .pipe(Effect.provideService(Scope.Scope, scope));
    return { runtime, scope };
  });
  let session = yield* open();
  let providerThread = yield* session.runtime.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy,
  });
  const now = yield* DateTime.now;
  let ordinal = 0;
  const sessionId = "mock-session-1";
  let lastTurnEvents: ReadonlyArray<Stream.Success<typeof session.runtime.events>> = [];
  return {
    lastTurnEvents: () => lastTurnEvents,
    runTurn: Effect.fnUntraced(function* (
      messageText: string,
      expectedStatus = "completed",
      reopen:
        | boolean
        | "rollback"
        | "compact"
        | "resume-compact-reopen"
        | "resume-info-reopen" = false,
      interactionMode: "default" | "plan" = "default",
    ) {
      const turnRuntimePolicy = { ...runtimePolicy, interactionMode };
      if (reopen === "compact") {
        if (sessionUpdate === undefined) return yield* Effect.die("Missing session handler");
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (sessionId == null) return yield* Effect.die("Missing native session");
        yield* sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "compaction_update",
            compactionId: "idle-compact",
            status: "completed",
          },
        });
      }
      if (reopen === "rollback") {
        const result = yield* session.runtime.rollbackThread({
          providerThread,
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("instruction-rollback"),
            appRunOrdinal: 0,
          },
        });
        providerThread = result.providerThread;
      }
      const resume = Effect.fnUntraced(function* () {
        const nativeSessionId = providerThread.nativeThreadRef?.nativeId;
        if (nativeSessionId == null)
          return yield* Effect.die("Expected a persisted native session");
        yield* Scope.close(session.scope, Exit.void);
        session = yield* open(nativeSessionId);
        providerThread = yield* session.runtime.resumeThread({
          providerThread,
          modelSelection,
          runtimePolicy: turnRuntimePolicy,
        });
      });
      if (reopen === true || reopen === "resume-compact-reopen" || reopen === "resume-info-reopen")
        yield* resume();
      if (reopen === "resume-info-reopen") {
        if (sessionUpdate === undefined) return yield* Effect.die("Missing session handler");
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (sessionId == null) return yield* Effect.die("Missing native session");
        yield* sessionUpdate({
          sessionId,
          update: { sessionUpdate: "session_info_update", title: "Updated native title" },
        });
        const updated = yield* session.runtime.events.pipe(
          Stream.filter((event) => event.type === "provider_thread.updated"),
          Stream.runHead,
        );
        providerThread = Option.getOrThrow(updated).providerThread;
        yield* resume();
      }
      if (reopen === "resume-compact-reopen") {
        if (sessionUpdate === undefined) return yield* Effect.die("Missing session handler");
        const stored = providerThread;
        const nativeRef = stored.nativeThreadRef;
        if (nativeRef?.nativeId == null) return yield* Effect.die("Missing native session");
        const sessionId = nativeRef.nativeId;
        yield* sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "compaction_update",
            compactionId: "resumed-idle-compact",
            status: "completed",
          },
        });
        const pendingInvalidations = yield* session.runtime.readInstructionInvalidations!;
        const updated = yield* session.runtime.events.pipe(
          Stream.filter((event) => event.type === "provider_thread.updated"),
          Stream.runHead,
        );
        providerThread = Option.getOrThrow(updated).providerThread;
        assert.isNull(providerThread.nativeMetadata?.deliveredInstructions);
        assert.deepEqual(pendingInvalidations, [providerThread]);
        yield* session.runtime.resumeThread({
          providerThread: {
            ...stored,
            id: ProviderThreadId.make("acp-alternate-thread"),
            nativeThreadRef: { ...nativeRef, nativeId: "mock-session-2" },
            nativeMetadata: null,
          },
        });
        rejectLoad = true;
        const failedResume = yield* Effect.exit(
          session.runtime.resumeThread({ providerThread: stored }),
        );
        rejectLoad = false;
        assert.isTrue(Exit.isFailure(failedResume));
        const afterFailure = yield* session.runtime.readInstructionInvalidations!;
        assert.isNull(
          afterFailure.find((thread) => thread.id === stored.id)?.nativeMetadata
            ?.deliveredInstructions,
        );
        yield* resume();
      }
      const { runtime } = session;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy: turnRuntimePolicy,
          now,
          ordinal: ++ordinal,
          messageText,
        }),
      );
      lastTurnEvents = Array.from(
        yield* runtime.events.pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type === "provider_thread.updated") providerThread = event.providerThread;
            }),
          ),
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const terminal = lastTurnEvents.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" ? terminal.status : undefined,
        expectedStatus,
      );
      while (true) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
          return rawProtocolPromptTextBlocks(event);
        }
      }
    }),
    idleSessionUpdate: Effect.fnUntraced(function* (update: EffectAcpSchema.SessionUpdate) {
      assert.isDefined(sessionUpdate);
      yield* sessionUpdate({ sessionId, update });
    }),
    reportNextPromptStopped: (stopReason: "cancelled" | "refusal" | "error") =>
      Effect.sync(() => {
        nextPromptStopReason = stopReason;
      }),
    exitAgentAfterNextPrompt: Effect.sync(() => {
      afterNextPromptCallback = Effect.suspend(() => {
        assert.isDefined(native);
        return native.notify("_test/exit", {});
      }).pipe(Effect.orDie);
    }),
    sessionUpdateDuringNextPrompt: (update: EffectAcpSchema.SessionUpdate) =>
      Effect.sync(() => {
        duringNextPrompt = Effect.suspend(() => {
          assert.isDefined(sessionUpdate);
          return sessionUpdate({ sessionId, update });
        });
      }),
    sessionUpdateDuringNextPreparation: (update: EffectAcpSchema.SessionUpdate) =>
      Effect.sync(() => {
        duringNextPreparation = Effect.suspend(() => {
          assert.isDefined(sessionUpdate);
          return sessionUpdate({ sessionId, update });
        });
      }),
    idleCopilotSessionEvent: Effect.fnUntraced(function* (event: {
      readonly type: string;
      readonly agentId?: string;
      readonly data: Record<string, unknown>;
    }) {
      assert.isDefined(copilotSessionEvent);
      yield* copilotSessionEvent({ sessionId, ...event });
    }),
  };
});

function assertReinjectedInstructions(
  blocks: Array<{ type: "text"; text: string }>,
  request: string,
) {
  const text = blocks[0]?.text ?? "";
  assert.include(text, "T3 Code interaction mode: Default");
  assert.include(text, "## T3 Code browser");
  assert.include(text, "T3 Code orchestration");
  assert.include(text, `<user_request>\n${request}\n</user_request>`);
  assert.include(blocks[1]?.text ?? "", "<runtime_info>");
}

describe("AcpAdapter", () => {
  beforeAll(() => bundleAgents);

  it.live.each([false, true])(
    "invalidates old instructions after a failed mode change (reopen: %s)",
    (reopen) =>
      Effect.gen(function* () {
        const { runTurn } = yield* makeInstructionCompactionHarness({
          T3_ACP_FAIL_PROMPT_ORDINAL: "2",
        });
        assert.include(
          (yield* runTurn("Plan first.", "completed", false, "plan"))[0]?.text ?? "",
          "T3 Code interaction mode: Plan",
        );
        yield* runTurn("Implement now.", "failed");
        assert.include(
          (yield* runTurn("Plan again.", "completed", reopen, "plan"))[0]?.text ?? "",
          "T3 Code interaction mode: Plan",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("reports sign-in instead of opening a fresh session when resume needs auth", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-resume-needs-auth");
      const adapter = yield* makeAcpAdapter({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilities,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: () => ({
              T3_ACP_AUTH_METHOD_ID: "test",
              T3_ACP_REQUIRE_AUTH: "1",
              T3_ACP_FAIL_AUTHENTICATE: "1",
            }),
          }),
        },
        selfInvocation,
      });
      const error = yield* adapter
        .openSession({
          threadId: ThreadId.make("thread-acp-resume-needs-auth"),
          providerSessionId: ProviderSessionId.make("provider-session-acp-resume-needs-auth"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
          initialNativeThreadId: "signed-out-session",
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterOpenSessionError");
      assert.isTrue(error._tag === "ProviderAdapterOpenSessionError" && error.requiresSignIn);
      const methods = yield* pollProtocolMethods(protocolEvents);
      assert.deepEqual(methods, ["initialize", "session/resume", "auth/login"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("retries instruction delivery after a cancelled prompt before and after reopen", () =>
    Effect.gen(function* () {
      const { runTurn } = yield* makeInstructionCompactionHarness({
        T3_ACP_VIBE_RETRY_OUTCOME: "cancelled",
      });
      yield* runTurn("Start work.", "cancelled");
      assertReinjectedInstructions(
        yield* runTurn("Continue after compact.", "cancelled", "compact"),
        "Continue after compact.",
      );
      assertReinjectedInstructions(yield* runTurn("Continue work.", "cancelled"), "Continue work.");
      assertReinjectedInstructions(
        yield* runTurn("Continue after reopen.", "cancelled", true),
        "Continue after reopen.",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("records instructions before ACP work-state completion ends the run", () =>
    Effect.gen(function* () {
      const { runTurn } = yield* makeInstructionCompactionHarness(
        { T3_ACP_ECHO_ACCEPTED_PROMPT: "1" },
        true,
      );
      assertReinjectedInstructions(yield* runTurn("Start work."), "Start work.");
      assert.equal(
        (yield* runTurn("Continue work.", "completed", true))[0]?.text,
        "Continue work.",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("persists idle compaction after resume before another turn", () =>
    Effect.gen(function* () {
      const { runTurn } = yield* makeInstructionCompactionHarness({});
      yield* runTurn("Start work.");
      assertReinjectedInstructions(
        yield* runTurn("Continue after idle compaction.", "completed", "resume-compact-reopen"),
        "Continue after idle compaction.",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each(["native", "focused", "protocol"] as const)(
    "retains ACP instructions across reopen but reinjects after %s compaction",
    (compaction) =>
      Effect.gen(function* () {
        const { runTurn } = yield* makeInstructionCompactionHarness(
          compaction === "protocol"
            ? {
                T3_ACP_COMPACTION_PROMPT_ORDINALS: "2",
              }
            : {},
        );
        assertReinjectedInstructions(yield* runTurn("Start work."), "Start work.");
        assert.equal(
          (yield* runTurn("Continue work.", "completed", true))[0]?.text,
          "Continue work.",
        );
        yield* runTurn(
          compaction === "native"
            ? "/compact"
            : compaction === "focused"
              ? "/compact keep the plan"
              : "Compact while working.",
        );
        assertReinjectedInstructions(
          yield* runTurn("Continue after compact.", "completed", true),
          "Continue after compact.",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each(["cancelled", "refusal", "error"] as const)(
    "reinjects ACP instructions after protocol compaction, during reinjection, prompt preparation, or while idle (%s)",
    (stopReason) =>
      Effect.gen(function* () {
        const {
          runTurn,
          idleSessionUpdate,
          idleCopilotSessionEvent,
          sessionUpdateDuringNextPreparation,
          reportNextPromptStopped,
        } = yield* makeInstructionCompactionHarness(
          {
            T3_ACP_COMPACTION_PROMPT_ORDINALS: "2,4",
            T3_ACP_OPEN_COMPACTION_PROMPT_ORDINALS: "13",
          },
          false,
          true,
          stopReason === "error",
        );
        const expectedStatus = stopReason === "cancelled" ? "cancelled" : "failed";
        yield* reportNextPromptStopped(stopReason);
        assertReinjectedInstructions(yield* runTurn("Start work.", expectedStatus), "Start work.");
        assertReinjectedInstructions(
          yield* runTurn("Continue until context compacts."),
          "Continue until context compacts.",
        );
        assert.deepEqual(yield* runTurn("  /repro-skill"), [
          { type: "text", text: stopReason === "error" ? "/repro-skill" : "  /repro-skill" },
        ]);
        assertReinjectedInstructions(
          yield* runTurn("Continue after compaction."),
          "Continue after compaction.",
        );
        assertReinjectedInstructions(
          yield* runTurn("Continue after the second compaction."),
          "Continue after the second compaction.",
        );
        assert.deepEqual(yield* runTurn("Finish work."), [{ type: "text", text: "Finish work." }]);

        yield* idleSessionUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "compact-idle",
          status: "completed",
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after idle compaction."),
          "Continue after idle compaction.",
        );
        yield* idleSessionUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "compact-idle",
          status: "completed",
        });
        assert.deepEqual(yield* runTurn("Continue after a repeated compaction update."), [
          { type: "text", text: "Continue after a repeated compaction update." },
        ]);
        const copilotCompaction = { success: true, outcome: "applied", trigger: "threshold" };
        yield* idleCopilotSessionEvent({
          type: "session.compaction_complete",
          agentId: "agent-a",
          data: copilotCompaction,
        });
        assert.deepEqual(yield* runTurn("Continue after subagent compaction."), [
          { type: "text", text: "Continue after subagent compaction." },
        ]);
        yield* idleCopilotSessionEvent({
          type: "session.compaction_complete",
          data: copilotCompaction,
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after Copilot compaction."),
          "Continue after Copilot compaction.",
        );
        yield* idleCopilotSessionEvent({
          type: "session.compaction_complete",
          data: { success: true, trigger: "threshold" },
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after legacy Copilot compaction."),
          "Continue after legacy Copilot compaction.",
        );
        yield* idleSessionUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "compact-child",
          status: "completed",
          _meta: { "cognition.ai/subagent_context": { parentAgentId: "agent-b" } },
        });
        assert.deepEqual(yield* runTurn("Continue after child compaction."), [
          { type: "text", text: "Continue after child compaction." },
        ]);
        yield* runTurn("End this turn while compaction is still running.");
        assertReinjectedInstructions(
          yield* runTurn("Continue after the turn ended mid-compaction."),
          "Continue after the turn ended mid-compaction.",
        );
        yield* idleSessionUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "compact-13",
          status: "completed",
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after the compaction really finished."),
          "Continue after the compaction really finished.",
        );
        yield* sessionUpdateDuringNextPreparation({
          sessionUpdate: "compaction_update",
          compactionId: "compact-while-preparing",
          status: "completed",
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after a compaction during prompt preparation."),
          "Continue after a compaction during prompt preparation.",
        );
        assert.deepEqual(yield* runTurn("Finish after that reinjection."), [
          { type: "text", text: "Finish after that reinjection." },
        ]);
        yield* idleSessionUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "compact-before-undelivered-prompt",
          status: "completed",
        });
        yield* reportNextPromptStopped(stopReason);
        assertReinjectedInstructions(
          yield* runTurn("Do not retain this prompt.", expectedStatus),
          "Do not retain this prompt.",
        );
        assertReinjectedInstructions(
          yield* runTurn("Continue after the undelivered prompt."),
          "Continue after the undelivered prompt.",
        );
        const fragment = '    if ready:\n        print("go")';
        assert.deepEqual(yield* runTurn(`\n${fragment}\n`), [
          { type: "text", text: stopReason === "error" ? fragment : `\n${fragment}\n` },
        ]);
      }).pipe(Effect.provide(layerTest)),
  );

  it.live.each([
    { ending: "agent stays alive", agentExits: false },
    { ending: "agent exits", agentExits: true },
  ])("settles a prompt the agent cancels when nobody stopped it ($ending)", ({ agentExits }) =>
    Effect.gen(function* () {
      const harness = yield* makeInstructionCompactionHarness({});
      yield* harness.sessionUpdateDuringNextPrompt({
        sessionUpdate: "tool_call",
        toolCallId: "orphaned-tool",
        title: "sleep 300",
        kind: "execute",
        status: "in_progress",
      });
      yield* harness.reportNextPromptStopped("cancelled");
      if (agentExits) yield* harness.exitAgentAfterNextPrompt;
      yield* harness.runTurn("Start a long command.", agentExits ? "failed" : "cancelled");
      const events = harness.lastTurnEvents();
      const terminal = events.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" ? terminal.failure?.class : undefined,
        agentExits ? "transport_error" : undefined,
      );
      if (agentExits) {
        assert.equal(
          terminal?.type === "turn.terminal" ? terminal.failure?.message : undefined,
          "The provider event stream closed unexpectedly: the provider process exited with code 19. Check the server logs for the provider's output, then retry the turn.",
        );
      }
      const statuses = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === "orphaned-tool"
          ? [event.turnItem.status]
          : [],
      );
      assert.equal(statuses[0], "running");
      assert.equal(statuses.at(-1), agentExits ? "failed" : "interrupted");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live.each(["termination", "active termination", "unowned termination", "rollback"] as const)(
    "handles Copilot runtime tasks on %s",
    (replacement) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const runtimeInputs: AcpAdapterRuntimeInput[] = [];
        let runtimeOrdinalSeen = 0;
        const owned = replacement !== "unowned termination";
        const activeTermination = replacement === "active termination" || !owned;
        // Rollback keeps the agent process and opens a new session on it.
        const keepsProcess = replacement === "rollback";
        let rolledBack = false;
        let prompts = 0;
        const activePrompt = yield* Deferred.make<void>();
        const releaseActivePrompt = yield* Deferred.make<void>();
        const handlers: Array<
          Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
        > = [];
        const routing = makeCopilotSubagentRouting();
        const runtimes: Array<AcpSessionRuntime.AcpSessionRuntime["Service"]> = [];
        const rawHandlers: Array<
          (event: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>
        > = [];
        const baseMakeRuntime = makeMockRuntime({
          childProcessSpawner,
          mockAgentPath,
          wrapRuntime: (runtime) => {
            const wrapped: AcpSessionRuntime.AcpSessionRuntime["Service"] = {
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  handlers.push(handler);
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              handleExtNotification: (method, schema, handler) =>
                Effect.sync(() => {
                  if (method === "github.com/copilot/sessionEvent")
                    rawHandlers.push(handler as (typeof rawHandlers)[number]);
                }).pipe(Effect.andThen(runtime.handleExtNotification(method, schema, handler))),
              prompt: () =>
                Effect.gen(function* () {
                  prompts += 1;
                  if (activeTermination && prompts === 2) {
                    yield* handlers[0]!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "tool_call",
                        toolCallId: "root-command",
                        title: "Detached root command",
                        kind: "execute",
                        status: "in_progress",
                        rawInput: { command: "sleep 80" },
                      },
                    });
                    yield* Deferred.succeed(activePrompt, undefined);
                    yield* Deferred.await(releaseActivePrompt);
                    return { stopReason: "end_turn" as const };
                  }
                  if (runtimeOrdinalSeen === 1 && !rolledBack) {
                    yield* handlers[0]!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "tool_call",
                        toolCallId: "task-bg",
                        title: "Background task",
                        kind: "other",
                        status: "pending",
                        rawInput: {
                          description: "Background task",
                          prompt: "Do work",
                          agent_type: "explore",
                          mode: "background",
                        },
                      },
                    });
                    yield* handlers[0]!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "task-bg",
                        status: "completed",
                      },
                    });
                  } else if (keepsProcess) {
                    yield* handlers[0]!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "replacement output" },
                      },
                    });
                  } else {
                    yield* handlers[0]!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "stale runtime output" },
                      },
                    });
                    yield* handlers[1]!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "replacement output" },
                      },
                    });
                  }
                  return { stopReason: "end_turn" as const };
                }),
            };
            runtimes.push(wrapped);
            return wrapped;
          },
          environment: (runtimeOrdinal) => {
            runtimeOrdinalSeen = runtimeOrdinal;
            return {};
          },
        });
        const instanceId = ProviderInstanceId.make("acp-test-unexpected-termination");
        const adapter = yield* makeAcpAdapter({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilities,
            registerExtensions: routing.registerExtensions,
            normalizeSessionUpdate: routing.normalizeSessionUpdate,
            extractSubagentUpdate: extractCopilotSubagentUpdate,
            subagentsOwnedByRuntime: owned,
            enablePostSettleContinuation: true,
            makeRuntime: (runtimeInput) =>
              Effect.sync(() => {
                runtimeInputs.push(runtimeInput);
              }).pipe(Effect.andThen(baseMakeRuntime(runtimeInput))),
          },
          selfInvocation,
          continuationRequests: { offer: () => Effect.void },
        });
        const threadId = ThreadId.make("thread-acp-unexpected-termination");
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-unexpected-termination"),
          modelSelection,
          runtimePolicy,
        });
        assert.isUndefined(runtime.recycleStalledBackgroundWork);
        let providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        const initialEvents: ProviderAdapter.ProviderAdapterEvent[] = [];
        while (true) {
          const event = yield* Queue.take(events);
          initialEvents.push(event);
          if (event.type === "turn.terminal") break;
        }
        assert.isTrue(
          initialEvents.some(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.nativeTaskRef?.nativeId === "task-bg" &&
              event.subagent.status === "running",
          ),
        );
        assert.equal(runtimeOrdinalSeen, 1);
        assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
        if (activeTermination) {
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 2,
            }),
          );
          yield* Deferred.await(activePrompt);
        }
        if (replacement !== "rollback") {
          yield* runtimeInputs[0]!.onTermination!(
            new EffectAcpErrors.AcpTransportError({
              detail: "Injected unexpected writer termination",
              cause: "test",
            }),
          );
        } else {
          const rollback = yield* runtime.rollbackThread({
            providerThread,
            providerThreadTurns: [],
            target: {
              type: "thread_start",
              checkpointId: CheckpointId.make("checkpoint-copilot-runtime-tasks"),
              appRunOrdinal: 0,
            },
          });
          providerThread = rollback.providerThread;
          rolledBack = true;
        }
        assert.equal(
          yield* runtime.hasPendingBackgroundWork!,
          !owned,
          "termination must retire only runtime-owned tasks rehydrated into the active turn",
        );
        if (activeTermination) {
          yield* Deferred.succeed(releaseActivePrompt, undefined);
          const activeEvents: ProviderAdapter.ProviderAdapterEvent[] = [];
          while (true) {
            const event = yield* Queue.take(events);
            activeEvents.push(event);
            if (event.type === "turn.terminal") break;
          }
          assert.deepEqual(
            activeEvents.flatMap((event) =>
              event.type === "subagent.updated" &&
              event.subagent.nativeTaskRef?.nativeId === "task-bg"
                ? [event.subagent.status]
                : [],
            ),
            owned ? ["interrupted"] : [],
          );
          assert.isFalse(
            activeEvents.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.nativeItemRef?.nativeId === "root-command" &&
                event.turnItem.status === "interrupted",
            ),
            "runtime-owned retirement must leave root commands alone",
          );
        }

        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 3,
          }),
        );
        const observed: ProviderAdapter.ProviderAdapterEvent[] = [];
        while (true) {
          const event = yield* Queue.take(events);
          observed.push(event);
          if (event.type === "turn.terminal") break;
        }
        const statuses = observed.flatMap((event) =>
          event.type === "subagent.updated" && event.subagent.nativeTaskRef?.nativeId === "task-bg"
            ? [event.subagent.status]
            : [],
        );
        assert.deepEqual(
          statuses,
          activeTermination ? [] : [replacement === "rollback" ? "interrupted" : "failed"],
        );
        const replacementMessages = observed.flatMap((event) =>
          event.type === "message.updated" && event.message.role === "assistant"
            ? [event.message.text]
            : [],
        );
        assert.include(replacementMessages, "replacement output");
        assert.isFalse(replacementMessages.some((text) => text.includes("stale runtime output")));
        if (keepsProcess) {
          assert.equal(runtimeOrdinalSeen, 1);
          assert.lengthOf(runtimeInputs, 1);
          return;
        }
        yield* rawHandlers[0]!({
          sessionId: "mock-session-1",
          type: "subagent.started",
          agentId: "stale-agent",
          data: { toolCallId: "task-bg" },
        });
        const update = {
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call" as const,
            toolCallId: "new-tool",
            title: "New",
            _meta: { "github.com/copilot": { agentId: "stale-agent" } },
          },
        };
        assert.equal(
          routing.normalizeSessionUpdate(update, runtimes[1]!).sessionId,
          "mock-session-1",
        );

        assert.equal(runtimeOrdinalSeen, 2);
        assert.lengthOf(runtimeInputs, 2);
      }).pipe(Effect.provide(layerTest)),
  );

  it.live("clears the launch step once a replacement session replaces a terminated agent", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const runtimeInputs: AcpAdapterRuntimeInput[] = [];
      const baseMakeRuntime = makeMockRuntime({ childProcessSpawner, mockAgentPath });
      const instanceId = ProviderInstanceId.make("acp-test-replacement-clears-launch");
      const adapter = yield* makeAcpAdapter({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilities,
          makeRuntime: (runtimeInput) =>
            Effect.sync(() => {
              runtimeInputs.push(runtimeInput);
            }).pipe(Effect.andThen(baseMakeRuntime(runtimeInput))),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-replacement-clears-launch");
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-replacement-clears-launch"),
        modelSelection,
        runtimePolicy,
      });
      const original = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
      yield* runtimeInputs[0]!.onTermination!(
        new EffectAcpErrors.AcpTransportError({ detail: "Injected termination", cause: "test" }),
      );
      assert.equal(runtime.providerSession.startupPhase, "launch");

      yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
        existingProviderThread: { ...original, nativeThreadRef: null },
        forceNewNativeThread: true,
      });
      // The replacement agent is running, so the next send does not show it starting.
      assert.isUndefined(runtime.providerSession.startupPhase);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("drops an approval its finished turn left open when the runtime is replaced", () =>
    Effect.gen(function* () {
      const approvalSeen = yield* Deferred.make<void>();
      let prompts = 0;
      const harness = yield* makePromptInactivityHarness({
        environment: (runtimeOrdinal) =>
          runtimeOrdinal === 1
            ? { T3_ACP_EMIT_TOOL_CALLS: "1" }
            : { T3_ACP_HANG_PROMPT_FOREVER: "1" },
        runtimeMode: "approval-required",
        // The first prompt returns while its approval is still unanswered.
        wrapPrompt: (prompt) => (request, options) =>
          (prompts += 1) === 1
            ? Effect.raceFirst(
                prompt(request, options),
                Deferred.await(approvalSeen).pipe(
                  Effect.as({ stopReason: "end_turn" } satisfies EffectAcpSchema.PromptResponse),
                ),
              )
            : prompt(request, options),
      });
      yield* harness.startTurn(1);
      yield* harness.runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        ),
        Stream.runHead,
      );
      yield* Deferred.succeed(approvalSeen, undefined);
      yield* harness.terminals(1);
      yield* harness.terminate();

      // A leftover approval would pause the replacement's inactivity deadline.
      yield* harness.startTurn(2);
      yield* TestClock.adjust("15 minutes");
      assert.isFalse(yield* harness.nextTurnRejected(3));
      const [silent] = yield* harness.terminals(1);
      assert.equal(silent?.status, "failed");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("counts a running ACP agent for port discovery until its session closes", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const instanceId = ProviderInstanceId.make("acp-test-track-agent");
      const threadId = ThreadId.make("thread-acp-track-agent");
      let running = 0;
      yield* Effect.gen(function* () {
        const adapter = yield* makeAcpAdapter({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilities,
            makeRuntime: makeMockRuntime({ childProcessSpawner, mockAgentPath }),
          },
          selfInvocation,
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-track-agent"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        assert.equal(running, 1);
        yield* runtime.rollbackThread({
          providerThread,
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-acp-track-agent"),
            appRunOrdinal: 0,
          },
        });
        assert.equal(running, 1, "the replacement agent must stay counted");
      }).pipe(
        Effect.scoped,
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          trackAgent: () => {
            running += 1;
            return () => {
              running -= 1;
            };
          },
        }),
      );
      assert.equal(running, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "resends T3 notes after rollback when the abandoned session's prompt settles late",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let firstSessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const firstPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const firstPromptCallbackDone = yield* Deferred.make<void>();
        const replacementPromptText = yield* Deferred.make<string>();
        const instanceId = ProviderInstanceId.make("acp-test-late-prompt-rollback");
        const adapter = yield* makeAcpAdapter({
          instanceId,
          testHooks: {
            afterPromptCallback: () =>
              Deferred.succeed(firstPromptCallbackDone, undefined).pipe(Effect.asVoid),
          },
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilities,
            followAgentWorkState: true,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              // Rollback keeps the process, so the first prompt and the next one share a runtime.
              wrapRuntime: (runtime) => {
                let prompts = 0;
                return {
                  ...runtime,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      firstSessionUpdate ??= handler;
                    }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                  prompt: (payload, options) =>
                    ++prompts === 1
                      ? Deferred.await(firstPromptGate)
                      : Deferred.succeed(
                          replacementPromptText,
                          payload.prompt
                            .flatMap((block) => (block.type === "text" ? [block.text] : []))
                            .join("\n"),
                        ).pipe(Effect.andThen(runtime.prompt(payload, options))),
                };
              },
            }),
          },
          selfInvocation,
          continuationRequests: { offer: () => Effect.void },
        });
        const threadId = ThreadId.make("thread-acp-late-prompt-rollback");
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-late-prompt-rollback"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        if (firstSessionUpdate === undefined) {
          return yield* Effect.die("the first runtime's session handler must be wired");
        }
        // The agent goes idle while its prompt RPC is still open, which ends the turn.
        yield* firstSessionUpdate({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "echo" } },
        });
        yield* firstSessionUpdate({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
        });
        while ((yield* Queue.take(events)).type !== "turn.terminal") {}

        const rolledBack = yield* runtime.rollbackThread({
          providerThread,
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-acp-late-prompt-rollback"),
            appRunOrdinal: 0,
          },
        });
        // The replaced runtime's prompt settles late. A successful result would record delivery
        // without the generation check; a cancelled one never records it, so it proves nothing.
        // Its completion callback must finish before the next turn reads delivery state.
        yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });
        yield* Deferred.await(firstPromptCallbackDone);
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread: rolledBack.providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
          }),
        );
        const replacementPrompt = yield* Deferred.await(replacementPromptText);
        assert.include(replacementPrompt, "T3 Code interaction mode: Default");
        assert.include(replacementPrompt, "<runtime_info>");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("quarantines callbacks from a failed rollback replacement before retrying", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const sessionUpdateHandlers: Array<
        Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined
      > = [];
      const backgroundMutationHandlers: Array<
        AcpAdapterExtensionContext["applyBackgroundTaskMutation"] | undefined
      > = [];
      const availableCommandUpdates: Array<ReadonlyArray<EffectAcpSchema.AvailableCommand>> = [];
      let registeredExtensionOrdinal = 0;
      let runtimeOrdinalSeen = 0;
      const warmUpFailed = yield* Deferred.make<void>();
      const runtimeInputs: AcpAdapterRuntimeInput[] = [];
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        wrapRuntime: (runtime, runtimeOrdinal) => {
          runtimeOrdinalSeen = runtimeOrdinal;
          return {
            ...runtime,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                sessionUpdateHandlers[runtimeOrdinal - 1] = handler;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            ...(runtimeOrdinal === 2
              ? {
                  start: () =>
                    Deferred.succeed(warmUpFailed, undefined).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new EffectAcpErrors.AcpTransportError({
                            detail: "Forced first rollback replacement failure",
                            cause: "test",
                          }),
                        ),
                      ),
                    ),
                }
              : runtimeOrdinal === 3
                ? {
                    start: () =>
                      Effect.suspend(() => {
                        const stagedSessionUpdate = sessionUpdateHandlers[2];
                        if (stagedSessionUpdate === undefined) {
                          return Effect.die("replacement startup must buffer session updates");
                        }
                        return stagedSessionUpdate({
                          sessionId: "mock-session-3",
                          update: {
                            sessionUpdate: "available_commands_update",
                            availableCommands: [
                              {
                                name: "staged-command",
                                description: "published while the replacement starts",
                              },
                            ],
                          },
                        }).pipe(Effect.andThen(runtime.start()));
                      }),
                  }
                : {}),
          };
        },
      });
      const instanceId = ProviderInstanceId.make("acp-test-rollback-retry-generation");
      const adapter = yield* makeAcpAdapter({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilities,
          enablePostSettleContinuation: true,
          onAvailableCommandsUpdate: (commands) =>
            Effect.sync(() => {
              availableCommandUpdates.push(commands);
            }),
          registerExtensions: (context) =>
            Effect.sync(() => {
              backgroundMutationHandlers[registeredExtensionOrdinal] =
                context.applyBackgroundTaskMutation;
              registeredExtensionOrdinal += 1;
            }),
          makeRuntime: (runtimeInput) =>
            Effect.sync(() => {
              runtimeInputs.push(runtimeInput);
            }).pipe(Effect.andThen(makeRuntime(runtimeInput))),
        },
        selfInvocation,
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-rollback-retry-generation");
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-rollback-retry-generation"),
        modelSelection,
        runtimePolicy,
      });
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("ACP runtime must expose background work state");
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });

      // Rollback reuses a live agent process, so end it first to force a replacement.
      yield* runtimeInputs[0]!.onTermination!(
        new EffectAcpErrors.AcpTransportError({
          detail: "Injected agent exit before rollback",
          cause: "test",
        }),
      );
      const rolledBack = yield* runtime.rollbackThread({
        providerThread,
        providerThreadTurns: [],
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("checkpoint-acp-rollback-retry-generation"),
          appRunOrdinal: 0,
        },
      });
      assert.isNull(rolledBack.providerThread.nativeThreadRef);

      // The warm-up after the rollback fails, so the next turn starts another replacement.
      yield* TestClock.adjust("150 millis");
      yield* Deferred.await(warmUpFailed);
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: rolledBack.providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      while ((yield* Queue.take(events)).type !== "turn.terminal") {}

      assert.equal(runtimeOrdinalSeen, 3);
      assert.deepEqual(
        availableCommandUpdates.map((commands) => commands.map((command) => command.name)),
        [["staged-command"]],
      );
      const failedReplacementHandler = sessionUpdateHandlers[1];
      const failedBackgroundMutationHandler = backgroundMutationHandlers[1];
      assert.isDefined(failedReplacementHandler);
      assert.isDefined(failedBackgroundMutationHandler);
      while (Option.isSome(yield* Queue.poll(events))) {}
      yield* failedReplacementHandler!({
        sessionId: "failed-replacement-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "stale failed replacement callback" },
        },
      });
      assert.isTrue(Option.isNone(yield* Queue.poll(events)));
      yield* failedBackgroundMutationHandler!({
        sessionId: "mock-session-3",
        taskId: "stale-failed-replacement-task",
        status: "running",
      });
      assert.isFalse(yield* hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "does not deadlock rollback when an orphaned elicitation fiber runs in the replaced scope",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const instanceId = ProviderInstanceId.make("acp-test-rollback-elicitation-deadlock");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeCount = 0;
        let firstRuntimeScope: Scope.Scope | undefined;
        let firstHandleElicitation: Parameters<RuntimeService["handleElicitation"]>[0] | undefined;
        const firstPromptStarted = yield* Deferred.make<void>();
        const firstPromptOutcome = yield* Deferred.make<never, EffectAcpErrors.AcpError>();
        const ackTimerStarted = yield* Deferred.make<void>();
        const makeBaseRuntime = makeMockRuntime({
          childProcessSpawner,
          mockAgentPath,
          environment: { T3_ACP_PROMPT_DELAY_MS: "0" },
        });
        const adapter = yield* makeAcpAdapter({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilities,
            makeRuntime: (runtimeInput) =>
              Effect.gen(function* () {
                const index = runtimeCount++;
                const scope = yield* Scope.Scope;
                if (index === 0) {
                  firstRuntimeScope = scope;
                }
                const nativeRuntime = yield* makeBaseRuntime(runtimeInput);
                if (index !== 0) {
                  return nativeRuntime;
                }
                return {
                  ...nativeRuntime,
                  handleElicitation: (handler) =>
                    Effect.sync(() => {
                      firstHandleElicitation = handler;
                    }).pipe(Effect.andThen(nativeRuntime.handleElicitation(handler))),
                  prompt: () =>
                    Deferred.succeed(firstPromptStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(firstPromptOutcome)),
                    ),
                };
              }),
          },
          selfInvocation,
          testHooks: {
            onNativeResponseLifecycle: (event) =>
              event.type === "timer_started"
                ? Deferred.succeed(ackTimerStarted, undefined).pipe(Effect.asVoid)
                : Effect.void,
          },
        });
        const threadId = ThreadId.make("thread-acp-rollback-elicitation-deadlock");
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-rollback-elicitation-deadlock",
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const firstSessionId = providerThread.nativeThreadRef?.nativeId;
        if (
          firstSessionId == null ||
          firstRuntimeScope === undefined ||
          firstHandleElicitation === undefined
        ) {
          return yield* Effect.die("Expected initial ACP runtime scope and elicitation handler");
        }

        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        yield* Deferred.await(firstPromptStarted);

        const elicitationFiber = yield* firstHandleElicitation(
          {
            mode: "form",
            sessionId: firstSessionId,
            message: "Choose an option",
            requestedSchema: {
              type: "object",
              properties: {
                choice: {
                  type: "string",
                  enum: ["first", "second"],
                },
              },
              required: ["choice"],
            },
          },
          { requestId: "elicitation-before-rollback", method: "elicitation/create" },
        ).pipe(Effect.forkIn(firstRuntimeScope));

        while (true) {
          const event = yield* Queue.take(events);
          if (
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.status === "pending"
          ) {
            break;
          }
        }

        yield* Deferred.fail(
          firstPromptOutcome,
          new EffectAcpErrors.AcpRequestError({
            code: -32603,
            errorMessage: "Simulated prompt failure while elicitation is open",
          }),
        );
        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, `${firstSessionId}:turn:1`),
        });
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            assert.equal(event.status, "failed");
            break;
          }
        }

        const targetThreadId = ThreadId.make("thread-acp-rollback-elicitation-deadlock-target");
        // The rolled back thread gets its session on the next turn, which replaces the scope.
        const turnFiber = yield* runtime
          .rollbackThread({
            providerThread: { ...providerThread, appThreadId: targetThreadId },
            providerThreadTurns: [],
            target: {
              type: "thread_start",
              checkpointId: CheckpointId.make("checkpoint-acp-rollback-elicitation-deadlock"),
              appRunOrdinal: 0,
            },
          })
          .pipe(
            Effect.flatMap((rolledBack) =>
              Effect.flatMap(DateTime.now, (now) =>
                runtime.startTurn(
                  makeTurnInput({
                    threadId: targetThreadId,
                    providerThread: rolledBack.providerThread,
                    instanceId,
                    runtimePolicy,
                    now,
                  }),
                ),
              ),
            ),
            Effect.forkScoped,
          );
        yield* Deferred.await(ackTimerStarted);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(turnFiber);
        assert.equal(runtimeCount, 2);
        yield* Fiber.await(elicitationFiber);
      }).pipe(Effect.provide(layerTest)),
  );

  // An agent that never answered session/new also ignored the SIGTERM sent when its failed
  // session closed, and outlived the session for hours.
  it.effect("kills an agent that ignores SIGTERM after session/new times out", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "acp-sigterm-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
      );
      const pidPath = NodePath.join(tempDir, "agent.pid");
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapter({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilities,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: {
              T3_ACP_NEW_SESSION_NEVER_REPLIES: "1",
              T3_ACP_IGNORE_SIGTERM: "1",
              T3_ACP_PID_PATH: pidPath,
            },
            agentTerminationGrace: "100 millis",
          }),
        },
        selfInvocation,
      });
      const sessionScope = yield* Scope.make();
      const opening = yield* adapter
        .openSession({
          threadId: ThreadId.make("thread-acp-sigterm"),
          providerSessionId: ProviderSessionId.make("provider-session-acp-sigterm"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope), Effect.forkDetach);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) => event.direction === "outgoing" && rawProtocolMethod(event) === "session/new",
        ),
        Stream.runHead,
      );
      const pid = Number(NodeFS.readFileSync(pidPath, "utf8"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }),
      );
      yield* TestClock.adjust("91 seconds");
      const opened = yield* Fiber.await(opening).pipe(
        Effect.timeoutOption("5 seconds"),
        TestClock.withLive,
      );
      assert.isTrue(Option.isSome(opened) && Exit.isFailure(opened.value));

      const closed = yield* Scope.close(sessionScope, Exit.void).pipe(
        Effect.timeoutOption("5 seconds"),
        TestClock.withLive,
      );
      assert.isTrue(Option.isSome(closed));
      const alive = (() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      })();
      assert.isFalse(alive);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps an agent's empty-valued default choice selectable", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      let agentDescriptor: ProviderOptionDescriptor | undefined;
      const adapter = yield* makeAcpAdapter({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilities,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_EMPTY_DEFAULT_AGENT_OPTION: "1" },
            protocolEvents,
          }),
          onSessionConfigurationUpdate: (configOptions, modeState) =>
            Effect.sync(() => {
              agentDescriptor = acpProviderOptionDescriptors({ configOptions, modeState }).find(
                (descriptor) => descriptor.id === "agent",
              );
            }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-empty-default-agent");
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const customAgentSelection = {
        instanceId,
        model: "default",
        options: [{ id: "agent", value: "example" }],
      } satisfies ModelSelection;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-empty-default-agent"),
        modelSelection: customAgentSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: customAgentSelection,
        runtimePolicy,
      });
      assert.deepEqual(agentDescriptor, {
        id: "agent",
        label: "Agent",
        type: "select",
        options: [
          { id: ACP_EMPTY_OPTION_VALUE, label: "Copilot" },
          { id: "example", label: "example" },
          { id: ACP_LITERAL_EMPTY_OPTION_VALUE, label: "Literal" },
        ],
        currentValue: "example",
      });

      const runAgentTurn = (value: string) =>
        Effect.gen(function* () {
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection: { instanceId, model: "default", options: [{ id: "agent", value }] },
              now: yield* DateTime.now,
            }),
          );
          yield* runtime.events.pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          );
          return agentDescriptor?.type === "select" ? agentDescriptor.currentValue : undefined;
        });

      assert.equal(
        yield* runAgentTurn(ACP_LITERAL_EMPTY_OPTION_VALUE),
        ACP_LITERAL_EMPTY_OPTION_VALUE,
      );
      assert.equal(yield* runAgentTurn(ACP_EMPTY_OPTION_VALUE), ACP_EMPTY_OPTION_VALUE);
      const sentAgentValues = Array.from(yield* Queue.takeAll(protocolEvents))
        .filter(
          (event) =>
            event.direction === "outgoing" &&
            rawProtocolMethod(event) === "session/set_config_option" &&
            rawProtocolRequestParam(event, "configId") === "agent",
        )
        .map((event) => rawProtocolRequestParam(event, "value"));
      assert.deepEqual(sentAgentValues, ["example", "_t3/empty", ""]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("cancels a permission request the agent sends after an interrupt settled", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapter({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilities,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TOOL_CALLS: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleRequestPermission: (handler) =>
                Effect.sync(() => {
                  requestPermission = handler;
                }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-late-permission-after-interrupt");
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-late-permission-after-interrupt",
        ),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );
      const pendingRequest = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pendingRequest.type !== "runtime_request.updated" ||
        pendingRequest.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected a pending ACP permission request with a provider turn");
      }
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: pendingRequest.runtimeRequest.providerTurnId,
      });
      Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      if (requestPermission === undefined) {
        return yield* Effect.die("ACP runtime must register a permission handler");
      }

      // An ask that raced session/cancel arrives after the turn settled; ACP expects `cancelled`.
      const lateResponse = yield* Effect.exit(
        requestPermission(
          {
            sessionId: "mock-session-1",
            toolCall: { toolCallId: "raced-tool", title: "Bash", kind: "execute" },
            options: [
              { optionId: "allow-once", name: "Allow", kind: "allow_once" },
              { optionId: "reject-once", name: "Reject", kind: "reject_once" },
            ],
          },
          { requestId: "raced-permission", method: "session/request_permission" },
        ),
      );
      assert.deepStrictEqual(lateResponse, Exit.succeed({ outcome: { outcome: "cancelled" } }));
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("keeps hard teardown excluded until a permission response is enqueued", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const responseEnqueued = yield* Deferred.make<void>();
      const releaseResponseAcknowledgement = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapter({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilities,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TOOL_CALLS: "1" },
            wrapOutgoingResponse: (onOutgoingResponse) => (requestId) =>
              Deferred.succeed(responseEnqueued, undefined).pipe(
                Effect.andThen(Deferred.await(releaseResponseAcknowledgement)),
                Effect.andThen(onOutgoingResponse(requestId)),
              ),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-response-wins-permission");
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-response-wins-permission"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pending.type !== "runtime_request.updated" ||
        pending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected a pending permission request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "accept" })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(responseEnqueued);
      const interruptFiber = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId: pending.runtimeRequest.providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      assert.isUndefined(responseFiber.pollUnsafe());
      assert.isUndefined(interruptFiber.pollUnsafe());

      yield* Deferred.succeed(releaseResponseAcknowledgement, undefined);
      yield* Fiber.join(responseFiber);
      yield* Fiber.join(interruptFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "carries a live subagent lineage across an interrupt so the next turn can complete it",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const instanceId = ProviderInstanceId.make("acp-test");
        let subagentPhase: "spawn" | "complete" = "spawn";
        const promptSettled = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapter({
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
          },
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilities,
            deferFinalizeForBackgroundWork: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "running",
                      childSessionId: null,
                      result: null,
                    }
                  : {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId: null,
                      result: "SUB_DONE",
                    },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-subagent-carryover");
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-subagent-carryover"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        yield* Deferred.await(promptSettled);

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });

        let subagentTurnItemId: string | null = null;
        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn_item.updated" && event.turnItem.type === "subagent") {
            subagentTurnItemId = event.turnItem.id;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        assert.notEqual(subagentTurnItemId, null);

        subagentPhase = "complete";
        const secondNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: secondNow,
            ordinal: 2,
          }),
        );
        const secondProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let carriedItemStatus: string | null = null;
        let secondTerminalStatus: string | null = null;
        while (secondTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.id === subagentTurnItemId
          ) {
            carriedItemStatus = event.turnItem.status;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
            secondTerminalStatus = event.status;
          }
        }
        assert.equal(carriedItemStatus, "completed");
        assert.equal(secondTerminalStatus, "completed");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "projects a child terminal in the completed-root finalization window exactly once",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const baseClock = yield* Clock.Clock;
        const finalizationClockRead = yield* Deferred.make<void>();
        const releaseFinalizationClockRead = yield* Deferred.make<void>();
        let blockNextClockRead = false;
        const blockingClock: Clock.Clock = {
          ...baseClock,
          currentTimeMillis: Effect.suspend(() => {
            if (!blockNextClockRead) return baseClock.currentTimeMillis;
            blockNextClockRead = false;
            return Deferred.succeed(finalizationClockRead, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFinalizationClockRead)),
              Effect.andThen(baseClock.currentTimeMillis),
            );
          }),
        };
        yield* Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("acp-test");
          const firstChildSessionId = "mock-child-session-finalize-window-first";
          const secondChildSessionId = "mock-child-session-finalize-window-second";
          let firstSubagentStatus: "running" | "completed" = "running";
          let secondSubagentStatus: "waiting" | "completed" = "waiting";
          let backgroundTurn = false;
          type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
          let sessionUpdateHandler:
            | Parameters<RuntimeService["handleSessionUpdate"]>[0]
            | undefined;
          const promptSettled = yield* Deferred.make<void>();
          const finalizationScheduled = yield* Deferred.make<void>();
          const adapter = yield* makeAcpAdapter({
            testHooks: {
              afterPromptSettledWithBackgroundWork: () =>
                Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
              onDeferredFinalizeScheduled: () =>
                Deferred.succeed(finalizationScheduled, undefined).pipe(Effect.asVoid),
            },
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilities,
              deferFinalizeForBackgroundWork: true,
              enablePostSettleContinuation: true,
              extractSubagentUpdate: (toolCall) => {
                if (!backgroundTurn) return undefined;
                if (toolCall.toolCallId === "tool-call-generic-1") {
                  return {
                    nativeTaskId: "task-finalize-window-first",
                    prompt: "first background subagent",
                    title: "first background subagent",
                    model: null,
                    status: firstSubagentStatus,
                    childSessionId: firstChildSessionId,
                    result: firstSubagentStatus === "completed" ? "FIRST_DONE" : null,
                    suppressNormalTool: true,
                  };
                }
                if (toolCall.toolCallId === "tool-call-generic-2") {
                  return {
                    nativeTaskId: "task-finalize-window-second",
                    prompt: "second background subagent",
                    title: "second background subagent",
                    model: null,
                    status: secondSubagentStatus,
                    childSessionId: secondChildSessionId,
                    result: secondSubagentStatus === "completed" ? "SECOND_DONE" : null,
                    suppressNormalTool: true,
                  } as AcpAdapterSubagentUpdate;
                }
                return undefined;
              },
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
                wrapRuntime: (runtime) => ({
                  ...runtime,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      sessionUpdateHandler = handler;
                    }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                }),
              }),
            },
            selfInvocation,
            continuationRequests: { offer: () => Effect.void },
          });
          const threadId = ThreadId.make("thread-acp-subagent-finalize-window");
          const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          });
          const modelSelection = { instanceId, model: "default" } as const;
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(
              "provider-session-acp-subagent-finalize-window",
            ),
            modelSelection,
            runtimePolicy,
          });
          if (runtime.hasPendingBackgroundWork === undefined) {
            return yield* Effect.die(
              "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
            );
          }
          const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkScoped,
          );
          let providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          const now = yield* DateTime.now;
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
          );
          while (true) {
            const event = yield* Queue.take(events);
            if (event.type === "provider_thread.updated") providerThread = event.providerThread;
            if (event.type === "turn.terminal") break;
          }
          assert.isOk(providerThread.nativeMetadata?.deliveredInstructions);
          backgroundTurn = true;
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
          );
          yield* Deferred.await(promptSettled);
          yield* TestClock.adjust("1 second");
          assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

          firstSubagentStatus = "completed";
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-call-generic-1",
              title: "first background subagent",
              kind: "other",
              status: "completed",
              rawOutput: { content: "FIRST_DONE" },
            },
          }).pipe(Effect.provideService(Clock.Clock, blockingClock));
          yield* Deferred.await(finalizationScheduled);

          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-call-generic-2",
              title: "second background subagent",
              kind: "other",
              status: "in_progress",
              rawOutput: {},
            },
          });
          assert.isTrue(yield* hasPendingBackgroundWork);

          blockNextClockRead = true;
          const adjustFiber = yield* TestClock.adjust("3 seconds").pipe(Effect.forkScoped);
          yield* Deferred.await(finalizationClockRead);
          secondSubagentStatus = "completed";
          yield* sessionUpdateHandler!({
            sessionId: secondChildSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-call-generic-2",
              title: "second background subagent",
              kind: "other",
              status: "completed",
              rawOutput: { content: "SECOND_DONE" },
            },
          });
          const compactFiber = yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "compaction_update",
              compactionId: "finalization-window",
              status: "completed",
            },
          }).pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.succeed(releaseFinalizationClockRead, undefined);
          yield* Fiber.join(adjustFiber);
          yield* Fiber.join(compactFiber);

          const providerTurnId = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
          });
          let completedSubagentUpdates = 0;
          let rootTerminalStatus: string | null = null;
          while (
            rootTerminalStatus === null ||
            providerThread.nativeMetadata?.deliveredInstructions !== null
          ) {
            const event = yield* Queue.take(events);
            if (event.type === "provider_thread.updated") providerThread = event.providerThread;
            if (
              event.type === "turn_item.updated" &&
              event.turnItem.type === "subagent" &&
              event.turnItem.nativeItemRef?.nativeId === "task-finalize-window-second" &&
              event.turnItem.status === "completed"
            ) {
              completedSubagentUpdates += 1;
            }
            if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
              rootTerminalStatus = event.status;
            }
          }
          assert.equal(rootTerminalStatus, "completed");
          assert.isNull(providerThread.nativeMetadata?.deliveredInstructions);
          assert.equal(completedSubagentUpdates, 1);
          assert.isFalse(
            yield* hasPendingBackgroundWork,
            "finalize-window terminal must clear the carryover pin",
          );
        }).pipe(Effect.provideService(Clock.Clock, blockingClock));
      }).pipe(Effect.provide(layerTest)),
  );
});
