import type { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { findAppBarMenuItem } from "../../components/ui/menuActionItems";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import { buildHomeListFilterMenuItems, homeListFilterEnvironments } from "./home-list-filter-menu";

function environment(
  environmentId: string,
  environmentLabel: string,
  isEnabled: boolean,
): WorkspaceEnvironment {
  return {
    environmentId: environmentId as EnvironmentId,
    environmentLabel,
    displayUrl: "",
    isRelayManaged: false,
    isEnabled,
    connectionState: isEnabled ? "connected" : "available",
    connectionError: null,
    connectionErrorTraceId: null,
  };
}

it("offers only switched-on environments, sorted by label", () => {
  expect(
    homeListFilterEnvironments([
      environment("env-studio", "Studio", true),
      environment("env-laptop", "Laptop", false),
      environment("env-desk", "Desk", true),
    ]),
  ).toEqual([
    { environmentId: "env-desk", label: "Desk", connectionState: "connected" },
    { environmentId: "env-studio", label: "Studio", connectionState: "connected" },
  ]);
});

it("adds the background visibility toggle to the filter menu when configured", () => {
  const onToggle = vi.fn();
  const items = buildHomeListFilterMenuItems({
    environments: [],
    projects: [],
    selectedEnvironmentId: null,
    selectedProjectKey: null,
    onEnvironmentChange: vi.fn(),
    onProjectChange: vi.fn(),
    backgroundFilter: {
      showBackgroundThreads: true,
      onToggleShowBackgroundThreads: onToggle,
    },
  });
  const toggleItem = items.find((item) => item.id === "background:toggle");
  expect(toggleItem).toMatchObject({
    id: "background:toggle",
    selected: true,
  });
  if (toggleItem && "onPress" in toggleItem) {
    toggleItem.onPress();
  }
  expect(onToggle).toHaveBeenCalledTimes(1);
});

it("filters to an environment whose ID is all instead of resetting on Android", () => {
  const changes: (EnvironmentId | null)[] = [];
  const items = buildHomeListFilterMenuItems({
    environments: [{ environmentId: "all" as EnvironmentId, label: "Alpha" }],
    projects: [],
    selectedEnvironmentId: null,
    selectedProjectKey: null,
    onEnvironmentChange: (environmentId) => changes.push(environmentId),
    onProjectChange: () => {},
  });
  findAppBarMenuItem(items, "environment:all")?.onPress();
  expect(changes).toEqual(["all"]);
});
