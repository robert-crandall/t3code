import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  isMissedFixedTimeRun,
  isSameSchedule,
  makeSlotCorrections,
  nextScheduledRunAt,
  rezonedFixedTimeSlot,
} from "./Schedule.ts";

describe("scheduled task schedule calculation", () => {
  it("skips to the next matching fixed-time weekday", () => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
      DateTime.makeZonedUnsafe(
        {
          year: 2026,
          month: 7,
          day: 3,
          hour: 10,
          minute: 0,
          second: 0,
          millisecond: 0,
        },
        { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
      ),
    );
    const parts = next ? DateTime.toParts(next) : null;
    expect(parts?.weekDay).toBe(1);
    expect(parts?.hour).toBe(9);
    expect(parts?.minute).toBe(0);
  });

  it("does not lose a Saturday run when a clock change skips the starting wall hour", () => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", weekdays: [6] },
      // Friday at 23:30. The following Saturday has no 23:30 because the clock jumps to Sunday.
      DateTime.makeZonedUnsafe("2026-03-28T01:30:00.000Z", { timeZone: "America/Nuuk" }),
    );
    expect(next ? DateTime.formatIso(next) : null).toBe("2026-03-28T11:00:00.000Z");
  });

  it.each([
    { from: "2026-11-01T05:00:00.000Z", expected: "2026-11-01T05:30:00.000Z" },
    { from: "2026-11-01T05:31:00.000Z", expected: "2026-11-08T06:30:00.000Z" },
    { from: "2026-11-01T06:00:00.000Z", expected: "2026-11-08T06:30:00.000Z" },
  ])("schedules a repeated fall-back time once from $from", ({ from, expected }) => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "01:30", weekdays: [0] },
      DateTime.makeZonedUnsafe(from, { timeZone: "America/New_York" }),
    );
    expect(next ? DateTime.formatIso(next) : null).toBe(expected);
  });

  it("keeps an interval on the cadence of the slot that was due", () => {
    const hourly = { type: "interval", everyMs: 3_600_000 } as const;
    const dueAt = DateTime.makeUnsafe("2026-07-01T09:00:00.000Z");
    const at = (iso: string) =>
      DateTime.formatIso(
        nextScheduledRunAt(hourly, DateTime.makeUnsafe(iso), dueAt) ?? DateTime.makeUnsafe(0),
      );
    // A run that started late still leads to the next whole slot.
    expect(at("2026-07-01T09:00:02.000Z")).toBe("2026-07-01T10:00:00.000Z");
    // After a long delay, slots that already passed are skipped, not run back to back.
    expect(at("2026-07-01T11:30:00.000Z")).toBe("2026-07-01T12:00:00.000Z");
    // A slot still ahead, such as one saved by an edit during the run, is kept.
    expect(at("2026-07-01T08:59:00.000Z")).toBe("2026-07-01T09:00:00.000Z");
  });

  it.each([
    // The next Monday slot, saved in UTC+8, moves an hour later for UTC+7 instead of adding a run.
    { saved: "2026-12-13T23:30:00.000Z", zone: "Asia/Bangkok", moved: "2026-12-14T00:30:00.000Z" },
    { saved: "2026-12-14T00:30:00.000Z", zone: "Asia/Shanghai", moved: "2026-12-13T23:30:00.000Z" },
    // No Monday 07:30 is near a slot saved in UTC-8, so the saved slot stands.
    { saved: "2026-12-14T15:30:00.000Z", zone: "Asia/Tokyo", moved: null },
    { saved: "2026-12-13T23:30:00.000Z", zone: "Asia/Shanghai", moved: null },
  ])("moves a slot saved at $saved to the nearest one in $zone", ({ saved, zone, moved }) => {
    const slot = rezonedFixedTimeSlot(
      { type: "fixed_time", timeOfDay: "07:30", weekdays: [1] },
      DateTime.makeUnsafe(saved),
      DateTime.makeZonedUnsafe("2026-12-12T00:00:00.000Z", { timeZone: zone }),
    );
    expect(slot ? DateTime.formatIso(slot) : null).toBe(moved);
  });

  it("does not schedule a day again when the zone moves west after that day's run", () => {
    // Monday's 07:30 ran in UTC+8; at 06:45 Monday in UTC+7 the saved slot is Tuesday's.
    const slot = rezonedFixedTimeSlot(
      { type: "fixed_time", timeOfDay: "07:30" },
      DateTime.makeUnsafe("2026-12-14T23:30:00.000Z"),
      DateTime.makeZonedUnsafe("2026-12-13T23:45:00.000Z", { timeZone: "Asia/Bangkok" }),
    );
    expect(slot ? DateTime.formatIso(slot) : null).toBe("2026-12-15T00:30:00.000Z");
  });

  it.each([
    // A day ahead, the clock passed over the next day's run.
    { savedAt: "2026-12-25T23:13:00.000Z", now: "2026-12-24T23:13:10.000Z", slot: 26, moved: 25 },
    // Seconds ahead, today's 22:13 has just run and must not run again.
    { savedAt: "2026-12-24T22:13:02.000Z", now: "2026-12-24T22:12:58.000Z", slot: 25, moved: null },
  ])("a daily slot saved at $savedAt moves to $moved at $now", ({ savedAt, now, slot, moved }) => {
    const corrected = makeSlotCorrections().correct(
      "daily",
      { type: "fixed_time", timeOfDay: "22:13" },
      DateTime.makeUnsafe(`2026-12-${slot}T22:13:00.000Z`),
      DateTime.makeZonedUnsafe(now, { timeZone: "UTC" }),
      DateTime.makeUnsafe(savedAt),
    );
    expect(corrected ? DateTime.formatIso(corrected) : null).toBe(
      moved === null ? null : `2026-12-${moved}T22:13:00.000Z`,
    );
  });

  it("compares schedules structurally", () => {
    expect(
      isSameSchedule(
        { type: "once", runAt: "2026-11-01T03:00:00-05:00" },
        { type: "once", runAt: "2026-11-01T08:00:00.000Z" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 60_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 30_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 120_000 }),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [5, 1] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 5, 5] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [] },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:30" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "interval", everyMs: 60_000 },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "cron", expression: "0 9-17 * * 1-5" },
        { type: "cron", expression: "  0   9-17  *  *  1-5 " },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "cron", expression: "0 9-17 * * 1-5" },
        { type: "cron", expression: "*/30 9-17 * * 1-5" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "cron", expression: "0 9 * * 1-5" },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
      ),
    ).toBe(false);
  });

  it("advances weekday working-hours cron schedules across weekends and within hours", () => {
    // Friday 2026-07-03 17:30 -> Monday 2026-07-06 09:00
    const afterHours = nextScheduledRunAt(
      { type: "cron", expression: "0 9-17 * * 1-5" },
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day: 3, hour: 17, minute: 30, second: 0, millisecond: 0 },
        { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
      ),
    );
    const afterHoursParts = afterHours ? DateTime.toParts(afterHours) : null;
    expect(afterHoursParts?.year).toBe(2026);
    expect(afterHoursParts?.month).toBe(7);
    expect(afterHoursParts?.day).toBe(6);
    expect(afterHoursParts?.weekDay).toBe(1);
    expect(afterHoursParts?.hour).toBe(9);
    expect(afterHoursParts?.minute).toBe(0);

    // Monday 2026-07-06 09:00 -> Monday 2026-07-06 09:30
    const nextSlot = nextScheduledRunAt(
      { type: "cron", expression: "*/30 9-16 * * MON-FRI" },
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day: 6, hour: 9, minute: 0, second: 0, millisecond: 0 },
        { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
      ),
    );
    const nextSlotParts = nextSlot ? DateTime.toParts(nextSlot) : null;
    expect(nextSlotParts?.day).toBe(6);
    expect(nextSlotParts?.hour).toBe(9);
    expect(nextSlotParts?.minute).toBe(30);
  });

  it("preserves local wall clock across DST spring-forward and does not double-fire on fall-back", () => {
    // Spring-forward: 2026-03-08 in America/Los_Angeles
    const springNext = nextScheduledRunAt(
      { type: "cron", expression: "0 9 * * *" },
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 3, day: 7, hour: 10, minute: 0, second: 0, millisecond: 0 },
        { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
      ),
    );
    const springParts = springNext ? DateTime.toParts(springNext) : null;
    expect(springParts?.month).toBe(3);
    expect(springParts?.day).toBe(8);
    expect(springParts?.hour).toBe(9);
    expect(springParts?.minute).toBe(0);

    // Spring-forward skipped hour: 2026-03-29 02:30 does not exist in Europe/Berlin
    // (clocks jump 02:00 -> 03:00). Skip the nonexistent occurrence rather than shifting to 03:30.
    const skippedHourNext = nextScheduledRunAt(
      { type: "cron", expression: "30 2 * * *" },
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 3, day: 28, hour: 10, minute: 0, second: 0, millisecond: 0 },
        { timeZone: "Europe/Berlin", adjustForTimeZone: true },
      ),
    );
    const skippedHourParts = skippedHourNext ? DateTime.toParts(skippedHourNext) : null;
    expect(skippedHourParts?.month).toBe(3);
    expect(skippedHourParts?.day).toBe(30);
    expect(skippedHourParts?.hour).toBe(2);
    expect(skippedHourParts?.minute).toBe(30);

    // Partial-hour spring-forward: 2026-10-04 jumps 02:00 -> 02:30 in Australia/Lord_Howe.
    // Nonexistent 02:15 must be skipped without overshooting the valid 02:30 run,
    // even when the shifted wall time (02:45) itself matches the cron.
    const lordHoweBefore = DateTime.makeZonedUnsafe(
      { year: 2026, month: 10, day: 3, hour: 10, minute: 0, second: 0, millisecond: 0 },
      { timeZone: "Australia/Lord_Howe", adjustForTimeZone: true },
    );
    for (const expression of ["15,30 2 * * *", "15,30,45 2 * * *"]) {
      const partialGapNext = nextScheduledRunAt({ type: "cron", expression }, lordHoweBefore);
      const partialGapParts = partialGapNext ? DateTime.toParts(partialGapNext) : null;
      expect(partialGapParts?.month).toBe(10);
      expect(partialGapParts?.day).toBe(4);
      expect(partialGapParts?.hour).toBe(2);
      expect(partialGapParts?.minute).toBe(30);
    }

    // Fall-back: 2026-11-01 01:30 occurs twice in America/Los_Angeles
    const firstOverlap = nextScheduledRunAt(
      { type: "cron", expression: "30 1 * * *" },
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 11, day: 1, hour: 0, minute: 30, second: 0, millisecond: 0 },
        { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
      ),
    );
    expect(firstOverlap).not.toBeNull();
    const afterOverlap = nextScheduledRunAt(
      { type: "cron", expression: "30 1 * * *" },
      firstOverlap!,
    );
    const afterOverlapParts = afterOverlap ? DateTime.toParts(afterOverlap) : null;
    expect(afterOverlapParts?.month).toBe(11);
    expect(afterOverlapParts?.day).toBe(2);
    expect(afterOverlapParts?.hour).toBe(1);
    expect(afterOverlapParts?.minute).toBe(30);
  });

  it("returns null for unmatchable cron expressions instead of throwing", () => {
    const from = DateTime.makeUnsafe("2026-07-03T16:00:00.000Z");
    expect(nextScheduledRunAt({ type: "cron", expression: "0 0 30 2 *" }, from)).toBeNull();
  });

  it("applies the missed-run grace window to cron schedules", () => {
    const dueAt = DateTime.makeUnsafe("2026-07-03T16:00:00.000Z");
    const schedule = { type: "cron", expression: "0 9-17 * * 1-5" } as const;
    expect(isMissedFixedTimeRun(schedule, dueAt, DateTime.add(dueAt, { minutes: 5 }))).toBe(false);
    expect(isMissedFixedTimeRun(schedule, dueAt, DateTime.add(dueAt, { minutes: 11 }))).toBe(true);
  });
});
