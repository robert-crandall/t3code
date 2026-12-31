import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { toastManager } from "../components/ui/toast";
import { useRightPanelStore } from "../rightPanelStore";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";

export { canPromoteSideChatThread } from "./useThreadActions";

export function usePromoteSideChat() {
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const promoteMutation = useAtomCommand(threadEnvironment.promoteSideChat, {
    reportFailure: false,
  });
  const [promoting, setPromoting] = useState(false);

  const promote = async (
    threadRef: ScopedThreadRef,
    options?: {
      readonly panelRef?: ScopedThreadRef | null;
      readonly surfaceId?: string;
      readonly navigateToThread?: boolean;
    },
  ): Promise<boolean> => {
    if (promoting) return false;
    setPromoting(true);
    const result = await promoteMutation({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    setPromoting(false);
    if (result._tag === "Success") {
      if (options?.panelRef != null) {
        const surfaceId = options.surfaceId ?? `thread:${threadRef.threadId}`;
        useRightPanelStore.getState().closeSurface(options.panelRef, surfaceId);
      }
      if (options?.navigateToThread !== false) {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        });
      }
      return true;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not promote the side chat`,
        description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
      });
    }
    return false;
  };

  return { promote, promoting };
}
