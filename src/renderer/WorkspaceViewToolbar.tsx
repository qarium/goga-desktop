import type { LucideIcon } from "lucide-react";
import "./WorkspaceViewToolbar.css";

type ViewOption<T extends string> = {
  value: T;
  label: string;
  icon: LucideIcon;
};

/** Presentation only: the workspace owns the selected view and its persistence. */
export function WorkspaceViewSwitch<T extends string>({
  label, value, options, onChange, className,
}: {
  label: string;
  value: T;
  options: readonly ViewOption<T>[];
  onChange: (view: T) => void;
  className?: string;
}) {
  return (
    <div role="group" aria-label={label} className={className ? `wv-switch ${className}` : "wv-switch"}>
      {options.map(({ value: option, label: name, icon: Icon }) => (
        <button key={option} type="button" className="wv-option"
          aria-pressed={value === option} onClick={() => onChange(option)}>
          <Icon size={14} aria-hidden="true" />{name}
        </button>
      ))}
    </div>
  );
}
