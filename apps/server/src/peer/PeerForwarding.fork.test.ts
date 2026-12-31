import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf } from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");

it.effect(
  "omits background:false when forwarding t3_thread_launch but preserves background:true",
  () =>
    Effect.gen(function* () {
      const sent: Array<Record<string, unknown>> = [];
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: laptop.environmentId,
        requestNamespace: "client:session-bg",
        thread: undefined,
        client: { sessionId: "session-bg", label: "Test", access: "auto" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const layer = PeerForwarding.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.mock(PeerLinks.PeerLinks)({
              disabled: undefined,
              get: () => Effect.succeedNone,
            }),
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (input) => {
                sent.push(input.arguments);
                return Effect.succeed({} as never);
              },
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({}),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const forwarding = yield* PeerForwarding.PeerForwarding;
        yield* forwarding.call(scope, ProjectToolkit.tools.t3_thread_launch, box.environmentId, {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Foreground",
          background: false,
        });
        yield* forwarding.call(scope, ProjectToolkit.tools.t3_thread_launch, box.environmentId, {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Background",
          background: true,
        });
      }).pipe(Effect.provide(layer));

      expect(sent).toHaveLength(2);
      expect("background" in sent[0]!).toBe(false);
      expect(sent[1]!.background).toBe(true);
    }),
);
