import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import {
  agentActivityExpiresAt,
  isExpiredAgentActivityState,
  isTerminalPhase,
  MAX_ACTIVITY_ROWS,
  sanitizeAgentActivityAggregateState,
} from "./agentActivityPayloads.ts";

export function statusForPhase(phase: RelayAgentActivityState["phase"]): string {
  switch (phase) {
    case "waiting_for_approval":
      return "Approval";
    case "waiting_for_input":
      return "Input";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "starting":
      // Match the web sidebar's wording in Sidebar.logic.ts.
      return "Connecting";
    case "running":
      return "Working";
    case "stale":
      return "Waiting";
  }
}

function aggregateRowForState(state: RelayAgentActivityState) {
  return {
    environmentId: state.environmentId,
    threadId: state.threadId,
    projectTitle: state.projectTitle,
    threadTitle: state.threadTitle,
    modelTitle: state.modelTitle,
    phase: state.phase,
    status: statusForPhase(state.phase),
    updatedAt: state.updatedAt,
    deepLink: state.deepLink,
  };
}

function updatedAtMs(updatedAt: string): number {
  return Option.match(DateTime.make(updatedAt), {
    onNone: () => Number.NaN,
    onSome: (dt) => dt.epochMilliseconds,
  });
}

function stateKey(state: Pick<RelayAgentActivityState, "environmentId" | "threadId">): string {
  return JSON.stringify([state.environmentId, state.threadId]);
}

export const TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS = 15 * 60 * 1_000;

function isRecentTerminalState(state: RelayAgentActivityState, nowMs: number): boolean {
  if (!isTerminalPhase(state)) {
    return false;
  }
  const timestampMs = updatedAtMs(state.updatedAt);
  if (Number.isNaN(timestampMs)) {
    return false;
  }
  return nowMs - timestampMs <= TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS;
}

/** When the relay stops showing every row of the aggregate, in epoch milliseconds. */
export function aggregateExpiresAt(aggregate: RelayAgentActivityAggregateState): number {
  return Math.max(
    0,
    ...aggregate.activities.map((row) =>
      row.phase === "completed" || row.phase === "failed"
        ? Date.parse(row.updatedAt) + TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS
        : agentActivityExpiresAt(row),
    ),
  );
}

export function makeAggregateState(input: {
  readonly activeStates: ReadonlyArray<RelayAgentActivityState>;
  readonly terminalState: RelayAgentActivityState | null;
  readonly nowMs: number;
}): RelayAgentActivityAggregateState | null {
  const terminalState = input.terminalState;
  const terminalKey = terminalState ? stateKey(terminalState) : null;
  const hasNewerState =
    terminalState !== null &&
    input.activeStates.some(
      (state) =>
        stateKey(state) === terminalKey &&
        updatedAtMs(state.updatedAt) > updatedAtMs(terminalState.updatedAt),
    );
  const states =
    terminalState === null || hasNewerState
      ? input.activeStates
      : [terminalState, ...input.activeStates.filter((state) => stateKey(state) !== terminalKey)];
  const activeStates = states.filter(
    (state) => !isTerminalPhase(state) && !isExpiredAgentActivityState(state, input.nowMs),
  );
  const recentTerminalStates = states
    .filter((state) => isRecentTerminalState(state, input.nowMs))
    .sort((a, b) => updatedAtMs(b.updatedAt) - updatedAtMs(a.updatedAt));
  const publishedTerminal =
    terminalState !== null && !hasNewerState && isRecentTerminalState(terminalState, input.nowMs)
      ? terminalState
      : null;
  const orderedTerminalStates =
    publishedTerminal === null
      ? recentTerminalStates
      : [
          publishedTerminal,
          ...recentTerminalStates.filter((state) => stateKey(state) !== terminalKey),
        ];
  if (activeStates.length === 0) {
    const newest = recentTerminalStates[0];
    if (!newest) {
      return null;
    }
    const lead = publishedTerminal ?? newest;
    return sanitizeAgentActivityAggregateState({
      title: "T3 Code",
      subtitle: lead.phase === "failed" ? "Agent work failed" : "Agent work completed",
      activeCount: 0,
      updatedAt: newest.updatedAt,
      activities: orderedTerminalStates.slice(0, MAX_ACTIVITY_ROWS).map(aggregateRowForState),
    });
  }
  const displayedStates = [
    ...activeStates
      .toSorted((a, b) => activityPhasePriority(a.phase) - activityPhasePriority(b.phase))
      .slice(0, MAX_ACTIVITY_ROWS),
    ...orderedTerminalStates,
  ].slice(0, MAX_ACTIVITY_ROWS);
  const updatedAt = [...activeStates, ...recentTerminalStates].reduce((latest, state) =>
    updatedAtMs(state.updatedAt) > updatedAtMs(latest.updatedAt) ? state : latest,
  ).updatedAt;
  return sanitizeAgentActivityAggregateState({
    title: "T3 Code",
    subtitle: "Agent work in progress",
    activeCount: activeStates.length,
    updatedAt,
    activities: displayedStates.map(aggregateRowForState),
  });
}

export function activityPhasePriority(phase: RelayAgentActivityState["phase"]): number {
  if (phase === "waiting_for_approval" || phase === "waiting_for_input") return 0;
  if (phase === "failed") return 1;
  if (phase === "starting" || phase === "running") return 2;
  return 3;
}
