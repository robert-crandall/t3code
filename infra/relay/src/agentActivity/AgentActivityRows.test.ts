import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { makePgliteRelayDb } from "../../testkit/PGliteRelayDb.ts";
import { relayAgentActivityRows } from "../persistence/schema.ts";
import * as AgentActivityRows from "./AgentActivityRows.ts";

describe("AgentActivityRows", () => {
  it.effect("prunes finished rows after 30 minutes and any row the read side has expired", () =>
    Effect.gen(function* () {
      const now = Date.parse("2026-06-01T00:00:00.000Z");
      yield* TestClock.setTime(now);
      const minutesAgo = (minutes: number) =>
        DateTime.formatIso(DateTime.makeUnsafe(now - minutes * 60_000));
      const { db, layer } = yield* makePgliteRelayDb;
      const row = (
        threadId: string,
        phase: RelayAgentActivityState["phase"],
        updatedAt: string,
      ) => ({
        environmentId: "env-1",
        environmentPublicKey: "key-1",
        threadId,
        stateJson: { phase, updatedAt } as RelayAgentActivityState,
        updatedAt,
        createdAt: updatedAt,
      });
      yield* Effect.promise(() =>
        db
          .insert(relayAgentActivityRows)
          .values([
            row("old-completed", "completed", minutesAgo(31)),
            row("recent-completed", "completed", minutesAgo(29)),
            row("abandoned-running", "running", minutesAgo(24 * 60 + 1)),
            row("waiting", "waiting_for_input", minutesAgo(24 * 60 - 1)),
          ]),
      );
      const rows = yield* Effect.service(AgentActivityRows.AgentActivityRows).pipe(
        Effect.provide(AgentActivityRows.layer.pipe(Layer.provide(layer))),
      );

      yield* rows.prune;
      const remaining = yield* Effect.promise(() => db.select().from(relayAgentActivityRows));
      expect(remaining.map((remainingRow) => remainingRow.threadId).toSorted()).toEqual([
        "recent-completed",
        "waiting",
      ]);
    }),
  );

  it.effect("refuses a proof the thread already applied, per environment key", () =>
    Effect.gen(function* () {
      const start = Date.parse("2026-06-01T00:00:00.000Z");
      yield* TestClock.setTime(start);
      const { db, layer } = yield* makePgliteRelayDb;
      const rows = yield* Effect.service(AgentActivityRows.AgentActivityRows).pipe(
        Effect.provide(AgentActivityRows.layer.pipe(Layer.provide(layer))),
      );
      const running: RelayAgentActivityState = {
        environmentId: "env-1" as RelayAgentActivityState["environmentId"],
        threadId: "thread-1" as RelayAgentActivityState["threadId"],
        projectTitle: "Project",
        threadTitle: "Thread",
        modelTitle: "gpt-5.4",
        phase: "running",
        headline: "Running",
        updatedAt: "2026-06-01T00:00:00.000Z",
        deepLink: "/threads/env-1/thread-1",
      };
      const write = (
        proofJti: string,
        state: RelayAgentActivityState | null,
        environmentPublicKey = "key-1",
      ) =>
        rows.write({
          environmentId: "env-1",
          environmentPublicKey,
          threadId: "thread-1",
          state,
          proofJti,
        });

      expect(yield* write("proof-1", running)).toBe(true);
      expect(yield* write("proof-2", null)).toBe(true);
      expect(yield* write("proof-1", running)).toBe(false);
      const stored = yield* Effect.promise(() => db.select().from(relayAgentActivityRows));
      expect(stored.map((row) => row.stateJson)).toEqual([null]);

      expect(yield* write("proof-1", running, "key-2")).toBe(true);

      // A proof stays valid for up to seven minutes, so one from the last window must still fail.
      yield* TestClock.setTime(start + 9 * 60_000);
      expect(yield* write("proof-3", running)).toBe(true);
      yield* TestClock.setTime(start + 11 * 60_000);
      expect(yield* write("proof-4", running)).toBe(true);
      expect(yield* write("proof-3", null)).toBe(false);
    }),
  );
});
