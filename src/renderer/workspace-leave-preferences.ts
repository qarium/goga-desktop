import { t as msg } from "../shared/i18n";

// Desktop preferences, not project settings. Never opt a user in to writing
// files if storage is missing, unreadable, or contains an unexpected value.
function autoSavePreference(key: string, changed: string) {
  function read() {
    try {
      return window.localStorage.getItem(key) === "true";
    } catch {
      return false;
    }
  }

  function set(enabled: boolean) {
    try {
      window.localStorage.setItem(key, String(enabled));
    } catch {
      throw Error(msg("workspace.couldNotSaveTheAutosavePreferenceOnThisComputer"));
    }
    window.dispatchEvent(new Event(changed));
  }

  function subscribe(notify: () => void) {
    const storage = (event: StorageEvent) => {
      if (event.key === key || event.key === null) notify();
    };
    window.addEventListener(changed, notify);
    window.addEventListener("storage", storage);
    return () => {
      window.removeEventListener(changed, notify);
      window.removeEventListener("storage", storage);
    };
  }

  return { read, set, subscribe };
}

export const {
  read: readAutoSaveOnLeave,
  set: setAutoSaveOnLeave,
  subscribe: subscribeAutoSaveOnLeave,
} = autoSavePreference("goga.desktop.autoSaveOnLeave.v1", "goga:auto-save-on-leave-changed");

export const {
  read: readAutoSaveOnClose,
  set: setAutoSaveOnClose,
  subscribe: subscribeAutoSaveOnClose,
} = autoSavePreference("goga.desktop.autoSaveOnClose.v1", "goga:auto-save-on-close-changed");
