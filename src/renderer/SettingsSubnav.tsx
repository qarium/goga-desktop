import type { LucideIcon } from "lucide-react";
import "./SettingsSubnav.css";

type SettingsOption<T extends string> = {
  value: T;
  label: string;
  icon: LucideIcon;
};

/** Second-level navigation within a settings tab. */
export function SettingsSubnav<T extends string>({
  label, value, options, onChange, className,
}: {
  label: string;
  value: T;
  options: readonly SettingsOption<T>[];
  onChange: (value: T) => void;
  className: string;
}) {
  return (
    <nav className={`settings-subnav ${className}`} aria-label={label}>
      <div className="settings-subnav-buttons">
        {options.map(({ value: key, label: name, icon: Icon }) => (
          <button
            type="button"
            key={key}
            data-page={key}
            aria-current={value === key ? "page" : undefined}
            onClick={() => onChange(key)}
          >
            <Icon size={16} aria-hidden="true" />
            {name}
          </button>
        ))}
      </div>
    </nav>
  );
}
