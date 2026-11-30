import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Tags match by exact spelling and case after trimming. */
export const ThreadTag = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.makeFilter((value) =>
    /[\p{Cc}]/u.test(value) ? "A thread tag must be a single line of text." : true,
  ),
);
export type ThreadTag = typeof ThreadTag.Type;

/** Tags read back from storage or a peer. Lenient so a later tag rule never fails a whole thread. */
export const StoredThreadTags = Schema.Array(Schema.String).pipe(
  Schema.catchDecoding(() => Effect.succeedSome([])),
);

export const DEFAULT_BACKGROUND_THREAD_TAGS: ReadonlyArray<ThreadTag> = [
  ThreadTag.make("background"),
];

const isThreadTag = Schema.is(ThreadTag);

export function normalizeThreadTagList(values: ReadonlyArray<unknown>): ReadonlyArray<ThreadTag> {
  const seen = new Set<string>();
  const normalized: ThreadTag[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!isThreadTag(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

export function activeBackgroundThreadTags(input: {
  readonly showBackgroundThreads: boolean;
  readonly backgroundThreadTags: ReadonlyArray<string>;
}): ReadonlyArray<ThreadTag> | null {
  if (input.showBackgroundThreads) return null;
  const tags = normalizeThreadTagList(input.backgroundThreadTags);
  return tags.length > 0 ? tags : null;
}

export function hasAnyThreadTag(
  tags: ReadonlyArray<string> | undefined,
  targetTags: ReadonlyArray<string>,
): boolean {
  if (tags === undefined || tags.length === 0 || targetTags.length === 0) return false;
  return targetTags.some((tag) => tags.includes(tag));
}
