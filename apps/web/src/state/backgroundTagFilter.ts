import {
  activeBackgroundThreadTags,
  DEFAULT_BACKGROUND_THREAD_TAGS,
} from "@t3tools/contracts/threadTags";
import * as Atom from "effect/reactivity/Atom";

import {
  getClientSettings,
  persistClientSettingsPatch,
  subscribeClientSettings,
} from "../hooks/useSettings";

function readActiveBackgroundTags(): ReadonlyArray<string> | null {
  const settings = getClientSettings();
  return activeBackgroundThreadTags({
    showBackgroundThreads: settings.showBackgroundThreads === true,
    backgroundThreadTags: settings.backgroundThreadTags ?? DEFAULT_BACKGROUND_THREAD_TAGS,
  });
}

export const backgroundHiddenThreadTagsAtom = Atom.make((get) => {
  get.addFinalizer(subscribeClientSettings(() => get.setSelf(readActiveBackgroundTags())));
  return readActiveBackgroundTags();
}).pipe(
  Atom.withEquality(
    (a: ReadonlyArray<string> | null, b: ReadonlyArray<string> | null) =>
      a === b ||
      (a !== null && b !== null && a.length === b.length && a.every((tag, i) => tag === b[i])),
  ),
  Atom.withLabel("web-background-hidden-thread-tags"),
);

export function toggleShowBackgroundThreads(): Promise<void> {
  return persistClientSettingsPatch({
    showBackgroundThreads: !getClientSettings().showBackgroundThreads,
  });
}
