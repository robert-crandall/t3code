import { useGT } from "gt-react-native";

import { AppBar, type AppBarMenu } from "../../components/ui/AppBar";
import type { AppBarAction } from "../../components/ui/AppBar.types";
import { SheetHeader } from "../../components/ui/SheetHeader";

/** A thread shown outside its route: in the inspector pane, or presented full screen with a close. */
export type ThreadInspectorPresentation =
  | { readonly onMaximize: () => void; readonly onBack?: () => void }
  | { readonly onClose: () => void };

export function ThreadInspectorHeader(
  props: ThreadInspectorPresentation & {
    readonly title: string;
    readonly subtitle?: string;
    readonly onPromoteSideChat?: () => void;
    readonly promotingSideChat?: boolean;
    readonly activityMenu?: AppBarMenu | null;
  },
) {
  const gt = useGT();
  const menus = props.activityMenu ? [props.activityMenu] : [];
  const promoteActions: AppBarAction[] = props.onPromoteSideChat
    ? [
        {
          accessibilityLabel: gt`Promote to thread`,
          icon: "arrow.up.right.circle",
          loading: props.promotingSideChat,
          disabled: props.promotingSideChat,
          onPress: props.onPromoteSideChat,
        },
      ]
    : [];
  if ("onMaximize" in props) {
    return (
      <AppBar
        title={props.title}
        subtitle={props.subtitle}
        onBack={props.onBack}
        menus={menus}
        actions={[
          ...promoteActions,
          {
            accessibilityLabel: gt`Maximize thread`,
            icon: "arrow.up.left.and.arrow.down.right",
            onPress: props.onMaximize,
          },
        ]}
      />
    );
  }
  return (
    <SheetHeader
      title={props.title}
      subtitle={props.subtitle}
      onClose={props.onClose}
      menus={menus}
      accessibilityLabel={gt`Close thread`}
      actions={promoteActions.length > 0 ? promoteActions : undefined}
    />
  );
}
