import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { normalizeThreadTagList, ThreadTag } from "@t3tools/contracts/threadTags";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings, persistClientSettingsPatch } from "../../hooks/useSettings";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const isValidThreadTag = Schema.is(ThreadTag);

export function BackgroundThreadSettingsRows() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const showBackgroundThreads = useClientSettings((s) => s.showBackgroundThreads);
  const backgroundThreadTags = useClientSettings((s) => s.backgroundThreadTags);
  const [draftTag, setDraftTag] = useState("");
  const [error, setError] = useState<string | null>(null);

  const addTag = () => {
    const trimmed = draftTag.trim();
    if (trimmed.length === 0) return;
    if (!isValidThreadTag(trimmed)) {
      setError(gt`Tags must be a single line up to 64 characters.`);
      return;
    }
    const next = normalizeThreadTagList([...backgroundThreadTags, trimmed]);
    setDraftTag("");
    setError(null);
    if (!Equal.equals(next, backgroundThreadTags)) {
      void persistClientSettingsPatch({ backgroundThreadTags: [...next] });
    }
  };

  const removeTag = (tagToRemove: string) => {
    const next = backgroundThreadTags.filter((tag) => tag !== tagToRemove);
    void persistClientSettingsPatch({ backgroundThreadTags: next });
  };

  return (
    <>
      <SettingsRow
        {...setting("show-background-threads")}
        description={
          <T>
            Show background-tagged threads in the sidebar on this device. While hidden, completions
            stay silent and alerts still fire when a thread needs you.
          </T>
        }
        resetAction={
          showBackgroundThreads !== DEFAULT_UNIFIED_SETTINGS.showBackgroundThreads ? (
            <SettingResetButton
              ariaLabel={gt`Reset show background threads to default`}
              onClick={() =>
                void persistClientSettingsPatch({
                  showBackgroundThreads: DEFAULT_UNIFIED_SETTINGS.showBackgroundThreads,
                })
              }
            />
          ) : null
        }
        control={
          <Switch
            checked={showBackgroundThreads}
            onCheckedChange={(checked) =>
              void persistClientSettingsPatch({ showBackgroundThreads: Boolean(checked) })
            }
            aria-label={gt`Show background threads`}
          />
        }
      />
      <SettingsRow
        {...setting("background-thread-tags")}
        description={
          <T>
            Threads with any of these tags stay hidden from the sidebar until toggled on. Direct
            thread links still open. Clear all tags to turn filtering off on this device.
          </T>
        }
        resetAction={
          !Equal.equals(backgroundThreadTags, DEFAULT_UNIFIED_SETTINGS.backgroundThreadTags) ? (
            <SettingResetButton
              ariaLabel={gt`Reset background thread tags to default`}
              onClick={() => {
                setError(null);
                void persistClientSettingsPatch({
                  backgroundThreadTags: [...DEFAULT_UNIFIED_SETTINGS.backgroundThreadTags],
                });
              }}
            />
          ) : null
        }
        control={
          <div className="flex w-full flex-col gap-2 sm:w-64">
            <div className="flex items-center gap-1.5">
              <Input
                size="sm"
                value={draftTag}
                onChange={(event) => {
                  setDraftTag(event.currentTarget.value);
                  if (error !== null) setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addTag();
                  }
                }}
                placeholder={gt`Add tag…`}
                aria-label={gt`Add background thread tag`}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={draftTag.trim().length === 0}
                onClick={addTag}
              >
                {gt`Add`}
              </Button>
            </div>
            {error !== null ? <p className="text-xs text-destructive">{error}</p> : null}
            {backgroundThreadTags.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {backgroundThreadTags.map((tag) => (
                  <Badge key={tag} variant="secondary">
                    <span>{tag}</span>
                    <button
                      type="button"
                      aria-label={gt`Remove tag ${{ tag }}`}
                      className="ml-0.5 inline-flex items-center rounded-sm opacity-70 hover:opacity-100"
                      onClick={() => removeTag(tag)}
                    >
                      <XIcon className="size-3" />
                    </button>
                  </Badge>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                <T>No background tags configured.</T>
              </p>
            )}
          </div>
        }
      />
    </>
  );
}
