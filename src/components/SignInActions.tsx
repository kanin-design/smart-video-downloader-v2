import {
  Action,
  ActionPanel,
  Icon,
  open,
  openExtensionPreferences,
} from "@raycast/api";
import type { CookieFailure } from "../cookie-errors.js";

const FULL_DISK_ACCESS_SETTINGS =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";

interface SignInActionsProps {
  failure: CookieFailure;
  onRetry: () => void;
}

// Shown when a site needs the user signed in and reading the browser's
// cookies didn't get past it.
export function SignInActions({ failure, onRetry }: SignInActionsProps) {
  return (
    <ActionPanel.Section>
      <Action
        title="Try Again"
        icon={Icon.ArrowClockwise}
        shortcut={{ modifiers: ["cmd"], key: "r" }}
        onAction={onRetry}
      />
      {failure.kind === "blocked" && (
        <Action
          title="Open Full Disk Access"
          icon={Icon.Lock}
          onAction={() => open(FULL_DISK_ACCESS_SETTINGS)}
        />
      )}
      {failure.kind === "no-browser" && (
        <Action
          title="Open Extension Preferences"
          icon={Icon.Gear}
          onAction={openExtensionPreferences}
        />
      )}
    </ActionPanel.Section>
  );
}
