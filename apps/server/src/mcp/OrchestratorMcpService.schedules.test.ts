import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProviderAdapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Secrets from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const dependencies = Layer.mergeAll(
  NodeCrypto.layer,
  NodeServices.layer,
  Sqlite.layerMemory,
  ServerSettings.layerTest(),
  ManagedPolicy.layerTest(),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/projects",
    isScratchProject: () => Effect.succeed(false),
  }),
  Layer.mock(Projects.ProjectService)({}),
  Layer.mock(Providers.ProviderRegistry)({}),
  Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({}),
  Layer.mock(Threads.ThreadManagementService)({}),
  Layer.mock(Launch.ThreadLaunchService)({}),
  Layer.mock(Git.GitVcsDriver)({}),
  Layer.mock(Secrets.SecretRequests)({}),
  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
  Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
);

const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId: ProjectId.make("project"),
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});

const layer = Schedules.layer.pipe(Layer.provideMerge(dependencies));

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = {
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    };
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, enabled: false }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layer)),
);

it.effect("updates a scheduled task to a cron schedule via MCP", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const mcp = yield* Mcp.OrchestratorMcpService;
    const updated = yield* mcp.updateScheduledTask(client, {
      scheduledTaskId: id,
      schedule: { type: "cron", expression: "  */30   9-17 * * 1-5 " },
    });
    expect(updated.schedule).toEqual({ type: "cron", expression: "*/30 9-17 * * 1-5" });
    expect(updated.nextRunAt).not.toBeNull();
    expect((yield* schedules.list()).tasks[0]?.schedule).toEqual({
      type: "cron",
      expression: "*/30 9-17 * * 1-5",
    });
  }).pipe(Effect.provide(Mcp.layer.pipe(Layer.provideMerge(layer)))),
);

it.effect(
  "schedules and updates background tasks via MCP without hijacking the caller thread",
  () => {
    const projectId = ProjectId.make("project");
    const callerThreadId = ThreadId.make("thread:foreground-caller");
    const threadCaller: McpInvocationScope = {
      ...client,
      thread: {
        threadId: callerThreadId,
        providerSessionId: ProviderSessionId.make("provider-session:test"),
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
    };
    const mcpDeps = Layer.mergeAll(
      NodeCrypto.layer,
      NodeServices.layer,
      Sqlite.layerMemory,
      ServerSettings.layerTest(),
      ManagedPolicy.layerTest(),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(Projects.ProjectService)({
        getById: (id) =>
          Effect.succeed(
            id === projectId
              ? Option.some({
                  id: projectId,
                  title: "Project",
                  workspaceRoot: "/tmp/project",
                  defaultModelSelection: null,
                } as never)
              : Option.none(),
          ),
      }),
      Layer.mock(Providers.ProviderRegistry)({}),
      Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({}),
      Layer.mock(Threads.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.succeed(
            id === callerThreadId
              ? ({ id: callerThreadId, projectId, archivedAt: null, deletedAt: null } as never)
              : null,
          ),
        getThreadRecords: () =>
          Effect.succeed({
            thread: {
              id: callerThreadId,
              projectId,
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
              runtimeMode: "full-access",
              interactionMode: "default",
            },
            runs: [],
          } as never),
      }),
      Layer.mock(Launch.ThreadLaunchService)({
        isNonGitProject: () => Effect.succeed(true),
      }),
      Layer.mock(Git.GitVcsDriver)({
        resolvePrimaryRemoteName: () => Effect.succeed("origin"),
        resolveDefaultBranchName: () => Effect.succeed("main"),
        resolveCommit: () => Effect.succeed("deadbeef" as never),
      }),
      Layer.mock(Secrets.SecretRequests)({}),
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
    );
    const fullLayer = Mcp.layer.pipe(
      Layer.provideMerge(Schedules.layer.pipe(Layer.provideMerge(mcpDeps))),
    );

    return Effect.gen(function* () {
      const mcp = yield* Mcp.OrchestratorMcpService;
      const created = yield* mcp.scheduleTask(threadCaller, {
        prompt: "Check CI silently",
        schedule: { type: "interval", everyMs: 60_000 },
        background: true,
        clientRequestId: "bg-create-1",
      });
      expect(created.background).toBe(true);
      expect(created.boundThreadId).toBeNull();

      // Update omitting background preserves true.
      const renamed = yield* mcp.updateScheduledTask(threadCaller, {
        scheduledTaskId: created.scheduledTaskId,
        title: "Quiet CI check",
      });
      expect(renamed.background).toBe(true);

      // Explicit false clears background.
      const foreground = yield* mcp.updateScheduledTask(threadCaller, {
        scheduledTaskId: created.scheduledTaskId,
        background: false,
      });
      expect(foreground.background).toBe(false);

      // Replaying an earlier create that omitted background preserves a later background: true edit.
      const unbound = yield* mcp.scheduleTask(threadCaller, {
        prompt: "Check CI on replay",
        schedule: { type: "interval", everyMs: 60_000 },
        bindToCurrentThread: false,
        clientRequestId: "bg-replay-preserve",
      });
      expect(unbound.background).toBe(false);
      expect(unbound.boundThreadId).toBeNull();
      const edited = yield* mcp.updateScheduledTask(threadCaller, {
        scheduledTaskId: unbound.scheduledTaskId,
        background: true,
      });
      expect(edited.background).toBe(true);
      const replayed = yield* mcp.scheduleTask(threadCaller, {
        prompt: "Check CI on replay",
        schedule: { type: "interval", everyMs: 60_000 },
        bindToCurrentThread: false,
        clientRequestId: "bg-replay-preserve",
      });
      expect(replayed.background).toBe(true);
      expect(replayed.boundThreadId).toBeNull();
    }).pipe(Effect.provide(fullLayer));
  },
);
