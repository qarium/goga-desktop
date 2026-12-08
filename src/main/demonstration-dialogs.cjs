"use strict";

// Electron 44.9.1 installs its private listener before web-contents-created.
// With disableDialogs it immediately rejects the real Chromium dialog; with
// the flag off it shows an unparented macOS box that CDP cannot close. Keep
// disableDialogs and bypass that listener only for opted-in offscreen confirm.
// Version/listener drift leaves the original, safe behavior in place.
function installDialogDelegate(contents, version) {
  if (
    version !== "44.9.1" ||
    contents.getType() !== "offscreen" ||
    contents.getLastWebPreferences()?.disableDialogs !== true
  )
    return;
  const [stock, extra] = contents.listeners("-run-dialog");
  if (!stock || extra) return;

  let enabled = false;
  let pending;
  const cancel = () => {
    const callback = pending;
    pending = undefined;
    // Chromium gives Electron and CDP the same once-only native completion.
    // If CDP already resolved this dialog, this exact callback is a no-op;
    // unlike a delayed CDP dismiss it can never dismiss a later dialog.
    callback?.(false, "");
  };
  contents.removeListener("-run-dialog", stock);
  contents.on("-run-dialog", function (info, callback) {
    if (!enabled || info?.dialogType !== "confirm")
      return stock.call(this, info, callback);
    cancel();
    pending = callback;
  });
  contents.on("-cancel-dialogs", cancel);
  contents.once("destroyed", () => {
    enabled = false;
    pending = undefined;
  });
  return (next) => {
    enabled = next;
    if (!enabled) cancel();
  };
}

module.exports = { installDialogDelegate };
