import { createElement, type ComponentPropsWithoutRef } from "react";

type SettingsSelectProps = Omit<ComponentPropsWithoutRef<"select">, "className" | "multiple" | "size">;

// Keep the native single-select and its keyboard behavior. An explicit label
// can shrink and ellipsize before the chevron, unlike Chromium's anonymous one.
export function SettingsSelect({ children, ...props }: SettingsSelectProps) {
  return (
    <select {...props} className="settings-select">
      <button type="button" tabIndex={-1} aria-hidden="true">
        {createElement("selectedcontent")}
      </button>
      {children}
    </select>
  );
}
