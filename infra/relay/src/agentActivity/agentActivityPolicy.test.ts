import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  RelayAgentActivityAggregateState as RelayAgentActivityAggregateStateSchema,
  type RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { makeAggregateState } from "./agentActivityAggregate.ts";
import * as AgentActivityAlerts from "./agentActivityAlerts.ts";
import {
  attentionTransitionRows,
  parseDeliveryBaseline,
  shouldAlertForActivity,
  terminalTransitionRows,
  withObservedTerminals,
} from "./agentActivityAlerts.ts";
import { androidActivityData, fitFcmData } from "./fcmPayloads.ts";

const decodePlainAggregate = Schema.decodeUnknownOption(
  Schema.fromJsonString(RelayAgentActivityAggregateStateSchema),
);

const state: RelayAgentActivityState = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  projectTitle: "Project",
  threadTitle: "Thread",
  modelTitle: "Model",
  headline: "Working",
  phase: "running",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/threads/env/thread",
};
const preferences = {
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};
const aggregate = (states: RelayAgentActivityState[]) =>
  makeAggregateState({ activeStates: states, terminalState: null, nowMs: 0 })!;

describe("shared agent activity policy", () => {
  it.each(["waiting_for_approval", "waiting_for_input"] as const)(
    "keeps an older %s ahead of five running rows",
    (phase) => {
      const running = Array.from({ length: 5 }, (_, i) => ({
        ...state,
        threadId: ThreadId.make(`running-${i}`),
      }));
      const waiting = { ...state, phase, updatedAt: "1969-12-31T23:59:00.000Z" };
      const next = aggregate([...running, waiting]);
      expect(next.activities[0]?.threadId).toBe(state.threadId);
      expect(next.activeCount).toBe(6);
      expect(next.activities).toHaveLength(5);
      expect(
        attentionTransitionRows({
          previousAggregate: aggregate(running),
          nextAggregate: next,
          preferences,
        }),
      ).toMatchObject([{ threadId: state.threadId }]);
    },
  );

  it("allows fresh unobserved completions for events, but not reconciliation or repeats", () => {
    const previousAggregate = aggregate([
      { ...state, threadId: ThreadId.make("old"), phase: "completed" },
    ]);
    const nextAggregate = aggregate([{ ...state, phase: "completed" }]);
    const input = { previousAggregate, nextAggregate, preferences, nowMs: 0 };
    expect(terminalTransitionRows(input)).toEqual([]);
    expect(terminalTransitionRows({ ...input, includeUnobserved: true })).toHaveLength(1);
    expect(
      terminalTransitionRows({
        ...input,
        includeUnobserved: true,
        previousAggregate: nextAggregate,
      }),
    ).toEqual([]);
    expect(terminalTransitionRows({ ...input, includeUnobserved: true, nowMs: 180_000 })).toEqual(
      [],
    );
  });

  it("suppresses evicted terminal re-entry while allowing delayed completions and new runs", () => {
    const completedA: RelayAgentActivityState = {
      ...state,
      threadId: ThreadId.make("thread-a"),
      phase: "completed",
      updatedAt: "1969-12-31T23:59:50.000Z",
    };
    const active = [1, 2, 3, 4, 5].map((n) => ({
      ...state,
      threadId: ThreadId.make(`active-${n}`),
      updatedAt: "1969-12-31T23:59:55.000Z",
    }));
    const deliveredWithA = withObservedTerminals({
      previousBaseline: null,
      aggregate: aggregate([...active.slice(0, 4), completedA]),
      nowMs: 0,
    });
    const deliveredAfterEviction = withObservedTerminals({
      previousBaseline: parseDeliveryBaseline(JSON.stringify(deliveredWithA)),
      aggregate: aggregate([...active, completedA]),
      nowMs: 0,
    });
    const evictedBaseline = parseDeliveryBaseline(JSON.stringify(deliveredAfterEviction))!;
    // Re-entering thread-a is suppressed even though it was evicted from previousAggregate.activities.
    expect(
      terminalTransitionRows({
        previousAggregate: evictedBaseline.aggregate,
        nextAggregate: aggregate([...active.slice(0, 4), completedA]),
        preferences,
        nowMs: 0,
        includeUnobserved: true,
        observedTerminals: evictedBaseline.observedTerminals,
      }),
    ).toEqual([]);
    // A delayed quick completion (older than an unrelated active row) and a new run of thread-a both alert.
    const delayedB: RelayAgentActivityState = {
      ...state,
      threadId: ThreadId.make("delayed-b"),
      phase: "completed",
      updatedAt: "1969-12-31T23:59:52.000Z",
    };
    const rerunA: RelayAgentActivityState = {
      ...completedA,
      updatedAt: "1970-01-01T00:00:00.000Z",
    };
    expect(
      terminalTransitionRows({
        previousAggregate: evictedBaseline.aggregate,
        nextAggregate: aggregate([...active.slice(0, 3), delayedB, rerunA]),
        preferences,
        nowMs: 0,
        includeUnobserved: true,
        observedTerminals: evictedBaseline.observedTerminals,
      }).map((row) => row.threadId),
    ).toEqual([rerunA.threadId, delayedB.threadId]);
    // A retained completed row whose title/updatedAt changes on metadata edits must not re-alert.
    const retainedBaseline = parseDeliveryBaseline(JSON.stringify(deliveredWithA))!;
    expect(
      terminalTransitionRows({
        previousAggregate: retainedBaseline.aggregate,
        nextAggregate: aggregate([
          ...active.slice(0, 4),
          { ...completedA, threadTitle: "Renamed thread", updatedAt: "1970-01-01T00:00:00.000Z" },
        ]),
        preferences,
        nowMs: 0,
        includeUnobserved: true,
        observedTerminals: retainedBaseline.observedTerminals,
      }),
    ).toEqual([]);
    // Older decoders reading RelayAgentActivityAggregateState directly remain compatible on rollback.
    expect(Option.isSome(decodePlainAggregate(JSON.stringify(deliveredAfterEviction)))).toBe(true);
    // Expired observations are pruned past the 2-minute window and overflow retains the newest 64.
    const pruned = withObservedTerminals({
      previousBaseline: evictedBaseline,
      aggregate: aggregate(active),
      nowMs: 180_000,
    });
    expect(pruned?.observedTerminals).toBeUndefined();
    const overflowBaseline = {
      aggregate: aggregate(active),
      observedTerminals: Array.from({ length: 70 }, (_, i) => ({
        environmentId: "env",
        threadId: `done-${i}`,
        phase: "completed" as const,
        updatedAt: "1970-01-01T00:00:00.000Z",
      })),
    };
    const capped = withObservedTerminals({
      previousBaseline: overflowBaseline,
      aggregate: aggregate(active),
      nowMs: 0,
    });
    expect(capped?.observedTerminals).toHaveLength(64);
    expect(capped?.observedTerminals?.[0]?.threadId).toBe("done-6");
    expect(capped?.observedTerminals?.at(-1)?.threadId).toBe("done-69");
  });

  it("distinguishes equal thread IDs across environments", () => {
    const waiting = { ...state, phase: "waiting_for_input" as const };
    const other = { ...waiting, environmentId: EnvironmentId.make("other") };
    expect(
      attentionTransitionRows({
        previousAggregate: aggregate([waiting]),
        nextAggregate: aggregate([waiting, other]),
        preferences,
      }),
    ).toMatchObject([{ environmentId: other.environmentId }]);
  });

  it("checks current permission, event preferences, and freshness together", () => {
    const input = { ...state, phase: "completed" as const, preferences, nowMs: 0 };
    expect(shouldAlertForActivity(input)).toBe(true);
    expect(
      shouldAlertForActivity({
        ...input,
        preferences: { ...preferences, notificationsEnabled: false },
      }),
    ).toBe(false);
    expect(
      shouldAlertForActivity({
        ...input,
        preferences: { ...preferences, notifyOnCompletion: false },
      }),
    ).toBe(false);
    expect(shouldAlertForActivity({ ...input, nowMs: 180_000 })).toBe(false);
  });

  const hourMs = 60 * 60 * 1_000;

  it("drops expired rows from the aggregate", () => {
    const fresh: RelayAgentActivityState = {
      ...state,
      threadId: ThreadId.make("thread-fresh"),
      updatedAt: "1970-01-01T03:00:00.000Z",
    };
    const next = makeAggregateState({
      activeStates: [state, fresh],
      terminalState: null,
      nowMs: 3 * hourMs,
    });
    expect(next?.activeCount).toBe(1);
    expect(next?.activities).toMatchObject([{ threadId: "thread-fresh" }]);
  });

  it("still reports the terminal state when active rows have expired", () => {
    const terminalState: RelayAgentActivityState = {
      ...state,
      phase: "completed",
      updatedAt: "1970-01-01T03:00:00.000Z",
    };
    const next = makeAggregateState({
      activeStates: [state],
      terminalState,
      nowMs: 3 * hourMs,
    });
    expect(next?.activeCount).toBe(0);
    expect(next?.activities).toMatchObject([{ phase: "completed" }]);
  });

  it("keeps a recently finished thread visible as Done beside active agents", () => {
    const active: RelayAgentActivityState = {
      ...state,
      threadId: ThreadId.make("thread-active"),
      updatedAt: "1970-01-01T00:58:00.000Z",
    };
    const justCompleted: RelayAgentActivityState = {
      ...state,
      threadId: ThreadId.make("thread-done"),
      phase: "completed",
      updatedAt: "1970-01-01T00:59:00.000Z",
    };
    const next = makeAggregateState({
      activeStates: [active, justCompleted],
      terminalState: null,
      nowMs: hourMs,
    });
    expect(next?.activeCount).toBe(1);
    expect(next?.subtitle).toBe("Agent work in progress");
    expect(next?.activities).toMatchObject([
      { threadId: "thread-active", phase: "running" },
      { threadId: "thread-done", phase: "completed", status: "Done" },
    ]);
    expect(next?.updatedAt).toBe("1970-01-01T00:59:00.000Z");
  });

  it("keeps showing recently finished work when nothing is active and expires it after 15 minutes", () => {
    const lingeringCompleted: RelayAgentActivityState = {
      ...state,
      phase: "completed",
      updatedAt: "1970-01-01T00:59:00.000Z",
    };
    const next = makeAggregateState({
      activeStates: [lingeringCompleted],
      terminalState: null,
      nowMs: hourMs,
    });
    expect(next).toMatchObject({
      activeCount: 0,
      subtitle: "Agent work completed",
      activities: [{ phase: "completed", status: "Done" }],
    });
    expect(
      makeAggregateState({
        activeStates: [{ ...lingeringCompleted, updatedAt: "1970-01-01T00:44:00.000Z" }],
        terminalState: null,
        nowMs: hourMs,
      }),
    ).toBeNull();
  });

  it("alerts on attention transitions and terminal transitions, staying silent without a baseline", () => {
    const base = aggregate([state]);
    const attentionRow = {
      ...base.activities[0]!,
      threadId: ThreadId.make("thread-2"),
      threadTitle: "Blocked thread",
      phase: "waiting_for_approval" as const,
      status: "Approval",
    };
    expect(
      AgentActivityAlerts.alertForAttentionTransition({
        previousAggregate: base,
        nextAggregate: { ...base, activeCount: 2, activities: [...base.activities, attentionRow] },
        preferences,
      }),
    ).toEqual({ title: "Blocked thread", body: "Approval: Project" });
    expect(
      AgentActivityAlerts.alertForAttentionTransition({
        previousAggregate: null,
        nextAggregate: { ...base, activities: [attentionRow] },
        preferences,
      }),
    ).toBeNull();

    const doneRow = { ...base.activities[0]!, phase: "completed" as const, status: "Done" };
    const next = { ...base, activeCount: 0, activities: [attentionRow, doneRow] };
    expect(
      AgentActivityAlerts.alertForNewlyTerminal({
        previousAggregate: base,
        nextAggregate: next,
        preferences,
        nowMs: 0,
      }),
    ).toEqual({ title: "Thread", body: "Done: Project" });
    expect(
      AgentActivityAlerts.alertForNewlyTerminal({
        previousAggregate: base,
        nextAggregate: next,
        preferences: { ...preferences, notifyOnCompletion: false },
        nowMs: 0,
      }),
    ).toBeNull();
  });

  it("fits five Unicode rows and a grouped alert in the FCM budget without corrupting text or routes", () => {
    const longTitle = '🤖漢字"\\'.repeat(30);
    const fiveRows = aggregate(
      Array.from({ length: 5 }, (_, i) => ({
        ...state,
        threadId: ThreadId.make(`thread-${i}`),
        threadTitle: longTitle,
        projectTitle: longTitle,
      })),
    );
    const data = fitFcmData({
      ...androidActivityData(fiveRows),
      t3_kind: "agent_activity",
      device_id: "d".repeat(128),
      user_id: "u".repeat(128),
      updated_at: "1788780000000",
      alert_id: "a".repeat(64),
      alert_title: "5 agents finished",
      alert_body: Array(5).fill(longTitle).join(", "),
      alert_path: "/threads/env/thread",
    });
    expect(new TextEncoder().encode(JSON.stringify(data)).length).toBeLessThanOrEqual(3800);
    expect(data.alert_path).toBe("/threads/env/thread");
    expect(data.activity_path).toBe("/threads/env/thread");
    expect(data.alert_id).toBe("a".repeat(64));
    expect(data.activity_line_4).toContain("Working\t");
    for (const value of Object.values(data)) {
      expect(new TextDecoder().decode(new TextEncoder().encode(value))).toBe(value);
    }
  });
});
