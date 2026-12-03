// Synthetic harness only: relay bounds, never a shell command, path or page URL.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("fixtureSurface", {
  bounds: (kind, box) => ipcRenderer.invoke("fixture:surface", kind, box),
});
