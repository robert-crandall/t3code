import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_BACKGROUND_THREAD_TAGS,
  normalizeThreadTagList,
  ThreadTag,
} from "@t3tools/contracts/threadTags";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { resolveMobileBackgroundTagSettings } from "../../persistence/mobile-preferences";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const isValidThreadTag = Schema.is(ThreadTag);

export function BackgroundThreadsSettingsSection() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const { showBackgroundThreads, backgroundThreadTags } = resolveMobileBackgroundTagSettings(
    AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value : null,
  );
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
      void savePreferences({ backgroundThreadTags: [...next] });
    }
  };

  const removeTag = (tagToRemove: string) => {
    void savePreferences({
      backgroundThreadTags: backgroundThreadTags.filter((tag) => tag !== tagToRemove),
    });
  };

  return (
    <View className="gap-3">
      <SettingsSection title={gt`Background threads`}>
        <SettingsSwitchRow
          icon="eye"
          label={gt`Show background threads`}
          value={showBackgroundThreads}
          onValueChange={(value) => {
            void savePreferences({ showBackgroundThreads: value });
          }}
        />
        <View className="gap-2.5 border-t border-border px-4 py-3">
          <View className="flex-row items-center gap-2">
            <AppTextInput
              value={draftTag}
              onChangeText={(value) => {
                setDraftTag(value);
                if (error !== null) setError(null);
              }}
              onSubmitEditing={addTag}
              placeholder={gt`Add background tag…`}
              accessibilityLabel={gt`Add background thread tag`}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="done"
              className="flex-1 rounded-xl border border-border bg-surface-subtle px-3 py-2 text-sm text-foreground"
            />
            <Button
              label={gt`Add`}
              tone="secondary"
              size="compact"
              disabled={draftTag.trim().length === 0}
              onPress={addTag}
            />
          </View>
          {error !== null ? <Text className="text-xs text-destructive">{error}</Text> : null}
          {backgroundThreadTags.length > 0 ? (
            <View className="flex-row flex-wrap gap-1.5">
              {backgroundThreadTags.map((tag) => (
                <Chip
                  key={tag}
                  label={tag}
                  size="small"
                  trailingIcon="xmark"
                  accessibilityLabel={gt`Remove tag ${{ tag }}`}
                  onPress={() => removeTag(tag)}
                />
              ))}
            </View>
          ) : (
            <Text className="text-xs text-foreground-muted">
              <T>No background tags configured.</T>
            </Text>
          )}
          {!Equal.equals(backgroundThreadTags, DEFAULT_BACKGROUND_THREAD_TAGS) ? (
            <View className="items-start">
              <Button
                label={gt`Reset to default`}
                tone="text"
                size="compact"
                onPress={() => {
                  setError(null);
                  void savePreferences({
                    backgroundThreadTags: [...DEFAULT_BACKGROUND_THREAD_TAGS],
                  });
                }}
              />
            </View>
          ) : null}
        </View>
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Threads with any of these tags stay hidden from the thread list on this device until
          toggled on. Direct links and search still find them. Push notifications are still
          controlled by the server.
        </T>
      </Text>
    </View>
  );
}
