import { render } from "../../../test/render";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettingsPatch } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";

const state = vi.hoisted(() => ({
  showBackgroundThreads: false,
  backgroundThreadTags: ["background"] as ReadonlyArray<string>,
  persistPatch: vi.fn<(patch: ClientSettingsPatch) => Promise<void>>(),
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: ((selector: (s: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    selector({
      ...DEFAULT_CLIENT_SETTINGS,
      showBackgroundThreads: state.showBackgroundThreads,
      backgroundThreadTags: state.backgroundThreadTags,
    })) as never,
  persistClientSettingsPatch: ((patch: ClientSettingsPatch) => state.persistPatch(patch)) as never,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsRow: ({ control, resetAction }) => (
    <div>
      {control}
      {resetAction}
    </div>
  ),
}));

import { BackgroundThreadSettingsRows } from "./BackgroundThreadSettingsRows";

describe("BackgroundThreadSettingsRows", () => {
  it("adds, validates, deduplicates, removes, resets tags, and toggles visibility", async () => {
    state.showBackgroundThreads = false;
    state.backgroundThreadTags = ["background"];
    await using screen = await render(<BackgroundThreadSettingsRows />, { router: false });
    state.persistPatch.mockReset().mockImplementation(async (patch) => {
      if (patch.showBackgroundThreads !== undefined) {
        state.showBackgroundThreads = patch.showBackgroundThreads;
      }
      if (patch.backgroundThreadTags !== undefined) {
        state.backgroundThreadTags = patch.backgroundThreadTags;
      }
      await screen.rerender(<BackgroundThreadSettingsRows />);
    });

    // Toggling visibility persists showBackgroundThreads.
    await userEvent.click(page.getByRole("switch", { name: "Show background threads" }));
    expect(state.showBackgroundThreads).toBe(true);

    // Rejects tags longer than 64 chars.
    const input = page.getByRole("textbox", { name: "Add background thread tag" });
    await userEvent.fill(input, "a".repeat(65));
    await userEvent.click(page.getByRole("button", { name: "Add" }));
    await expect.element(page.getByText(/64 characters/)).toBeVisible();
    expect(state.backgroundThreadTags).toEqual(["background"]);

    // Adds a valid tag and ignores duplicates.
    await userEvent.fill(input, " deploy ");
    await userEvent.click(page.getByRole("button", { name: "Add" }));
    expect(state.backgroundThreadTags).toEqual(["background", "deploy"]);

    const persistCountBeforeDuplicate = state.persistPatch.mock.calls.length;
    await userEvent.fill(input, "deploy");
    await userEvent.click(page.getByRole("button", { name: "Add" }));
    expect(state.persistPatch.mock.calls.length).toBe(persistCountBeforeDuplicate);

    // Removing all tags disables filtering cleanly and shows empty state.
    await userEvent.click(page.getByRole("button", { name: "Remove tag deploy" }));
    await userEvent.click(page.getByRole("button", { name: "Remove tag background" }));
    expect(state.backgroundThreadTags).toEqual([]);
    await expect.element(page.getByText("No background tags configured.")).toBeVisible();

    // Resetting restores default ["background"].
    await userEvent.click(
      page.getByRole("button", { name: "Reset background thread tags to default" }),
    );
    expect(state.backgroundThreadTags).toEqual(["background"]);
  });
});
