import { expect, it } from "vite-plus/test";

import { isFirstClassAcpAgent } from "./acpAgents.ts";

it("offers Copilot over ACP beside the built-in provider", () => {
  expect(isFirstClassAcpAgent({ id: "github-copilot-cli" })).toBe(false);
  expect(isFirstClassAcpAgent({ id: "claude-acp" })).toBe(true);
});
