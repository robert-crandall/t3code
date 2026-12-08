import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  RelayAgentActivityAggregateState as RelayAgentActivityAggregateStateSchema,
  type RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { makeAggregateState } from "./agentActivityAggregate.ts";
import {
  attentionTransitionRows,
  parseDeliveryBaseline,
  shouldAlertForActivity,
  terminalTransitionRows,
  withObservedTerminals,
} from "./agentActivityAlerts.ts";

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
});
