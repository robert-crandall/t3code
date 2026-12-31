import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { hasUnseenSideChatCompletion, partitionSidebarSideChats } from "./SidebarSideChats.logic";

const ENV_ID = EnvironmentId.make("env-1");
const PARENT_ID = ThreadId.make("parent-1");

function makeSideChat(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-1"),
    title: `Side chat ${id}`,
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    lastVisitedAt: "2026-01-01T00:10:00.000Z",
    lineage: {
      parentThreadId: PARENT_ID,
      relationshipToParent: "fork",
      rootThreadId: PARENT_ID,
      sideChat: true,
    },
    runtime: null,
    latestRun: {
      runId: RunId.make(`run-${id}`),
      status: "completed",
      requestedAt: "2026-01-01T00:01:00.000Z",
      startedAt: "2026-01-01T00:01:00.000Z",
      completedAt: "2026-01-01T00:02:00.000Z",
      assistantMessageId: null,
    },
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    remoteWorking: false,
    hasActionableProposedPlan: false,
    connectionPhase: "connected",
    ...overrides,
  } as EnvironmentThreadShell;
}

describe("hasUnseenSideChatCompletion", () => {
  it("treats a completed side chat with null lastVisitedAt as unread", () => {
    const sideChat = makeSideChat("never-opened", { lastVisitedAt: null });
    expect(hasUnseenSideChatCompletion(sideChat)).toBe(true);
  });

  it("ignores interrupted or cancelled runs", () => {
    const interrupted = makeSideChat("stopped", {
      lastVisitedAt: null,
      latestRun: {
        runId: RunId.make("run-stopped"),
        status: "interrupted",
        requestedAt: "2026-01-01T00:01:00.000Z",
        startedAt: "2026-01-01T00:01:00.000Z",
        completedAt: "2026-01-01T00:02:00.000Z",
        assistantMessageId: null,
      },
    });
    expect(hasUnseenSideChatCompletion(interrupted)).toBe(false);
  });
});

describe("partitionSidebarSideChats", () => {
  it("always surfaces running, unread, failed, and selected side chats while collapsing older read ones", () => {
    const running = makeSideChat("running", {
      runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
      latestRun: {
        runId: RunId.make("run-running"),
        status: "running",
        requestedAt: "2026-01-01T00:05:00.000Z",
        startedAt: "2026-01-01T00:05:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
    });
    const unread = makeSideChat("unread", { lastVisitedAt: null });
    const failed = makeSideChat("failed", {
      lastVisitedAt: null,
      runtime: { status: "failed" } as EnvironmentThreadShell["runtime"],
      latestRun: {
        runId: RunId.make("run-failed"),
        status: "failed",
        requestedAt: "2026-01-01T00:04:00.000Z",
        startedAt: "2026-01-01T00:04:00.000Z",
        completedAt: "2026-01-01T00:04:30.000Z",
        assistantMessageId: null,
      },
    });
    const olderRead = makeSideChat("older-read");
    const openInPanel = makeSideChat("open-in-panel");

    const collapsed = partitionSidebarSideChats([olderRead, unread, running, failed, openInPanel], {
      localLastVisitedAtByKey: {},
      routeThreadKey: null,
      activeRightPanelThreadId: openInPanel.id,
      allowOlderDisclosure: true,
      expanded: false,
    });

    expect(collapsed.visible.map((item) => item.thread.id)).toEqual([
      running.id,
      failed.id,
      unread.id,
      openInPanel.id,
    ]);
    expect(collapsed.olderCount).toBe(1);
    expect(collapsed.showDisclosure).toBe(true);

    const expanded = partitionSidebarSideChats([olderRead, unread, running, failed, openInPanel], {
      localLastVisitedAtByKey: {},
      routeThreadKey: null,
      activeRightPanelThreadId: openInPanel.id,
      allowOlderDisclosure: true,
      expanded: true,
    });
    expect(expanded.visible.map((item) => item.thread.id)).toContain(olderRead.id);
  });

  it("keeps a running side chat visible while disconnected/reconnecting", () => {
    const runningOffline = makeSideChat("offline-running", {
      connectionPhase: "reconnecting",
      runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
      latestRun: {
        runId: RunId.make("run-offline"),
        status: "running",
        requestedAt: "2026-01-01T00:05:00.000Z",
        startedAt: "2026-01-01T00:05:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
    });
    const result = partitionSidebarSideChats([runningOffline], {
      localLastVisitedAtByKey: {},
      routeThreadKey: null,
      activeRightPanelThreadId: null,
      allowOlderDisclosure: false,
      expanded: false,
    });
    expect(result.visible.map((item) => item.thread.id)).toEqual([runningOffline.id]);
    expect(result.olderCount).toBe(0);
  });

  it("hides the disclosure toggle under snoozed/settled parents while still surfacing active ones", () => {
    const olderRead = makeSideChat("older-read");
    const result = partitionSidebarSideChats([olderRead], {
      localLastVisitedAtByKey: {},
      routeThreadKey: null,
      activeRightPanelThreadId: null,
      allowOlderDisclosure: false,
      expanded: false,
    });
    expect(result.visible).toEqual([]);
    expect(result.olderCount).toBe(1);
    expect(result.showDisclosure).toBe(false);
  });

  it("respects server lastVisitedAt over stale local watermarks", () => {
    const sideChat = makeSideChat("rewound", {
      lastVisitedAt: "2026-01-01T00:01:00.000Z",
      latestRun: {
        runId: RunId.make("run-rewound"),
        status: "completed",
        requestedAt: "2026-01-01T00:01:00.000Z",
        startedAt: "2026-01-01T00:01:00.000Z",
        completedAt: "2026-01-01T00:02:00.000Z",
        assistantMessageId: null,
      },
    });
    const key = scopedThreadKey(scopeThreadRef(ENV_ID, sideChat.id));
    const result = partitionSidebarSideChats([sideChat], {
      localLastVisitedAtByKey: { [key]: "2026-01-01T00:30:00.000Z" },
      routeThreadKey: null,
      activeRightPanelThreadId: null,
      allowOlderDisclosure: true,
      expanded: false,
    });
    expect(result.visible).toHaveLength(1);
    expect(result.visible[0]?.isUnread).toBe(true);
  });
});
