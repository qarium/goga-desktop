import { observeAFMLinks, afmLinkChannel } from "./afm-links";
import { initializeAFM } from "./afm-preferences";
import { initializeAFMFeedFocus } from "./afm-feed-focus";
import { selectAFMStage } from "./afm-stage-navigation";
import { ipcRenderer } from "electron";
// Only main supplies this argument. Never expose process, require or IPC to AFM.
const prefix = "--goga-afm-origin=";
const origin =
  process.argv
    .find((value) => value.startsWith(prefix))
    ?.slice(prefix.length) ?? "";
initializeAFM(window, origin, process.isMainFrame);
if(process.isMainFrame&&origin&&window.location.origin===origin){
  observeAFMLinks(window, origin, (url) => {
    void ipcRenderer.invoke(afmLinkChannel, url).catch(() => {}); // A run can close during the click.
  });

  // Reading the per-run preference on every document also covers reloads and
  // repaired panels. No bridge is exposed to the dashboard's main world.
  const focusChannel = "goga:afm-focus-preference";
  let generation = 0;
  let stopFocus: (() => void) | undefined;
  const startFocus = async () => {
    const current = ++generation;
    const initial: unknown = await ipcRenderer.invoke(focusChannel);
    if (current !== generation || typeof initial !== "boolean" || window.location.origin !== origin) return;
    stopFocus = initializeAFMFeedFocus(window, {
      initial,
      onChoice: (enabled) => {
        if (current === generation && window.location.origin === origin)
          void ipcRenderer.invoke(focusChannel, enabled).catch(() => {});
      },
    });
  };
  window.addEventListener("pagehide", () => { ++generation; stopFocus?.(); stopFocus = undefined; });
  window.addEventListener("pageshow", (event) => { if (event.persisted) void startFocus().catch(() => {}); });
  void startFocus().catch(() => {}); // An unavailable/detached panel stays a normal AFM page.

  const commands=new Map<string,AbortController>();
  ipcRenderer.on("goga:afm-cancel-stage",(_event,requestId:unknown)=>{if(typeof requestId==="string")commands.get(requestId)?.abort();});
  ipcRenderer.on("goga:afm-select-stage",(_event,command:unknown)=>{
    if(!command||typeof command!=="object"||window.location.origin!==origin)return;
    const {requestId,stageId}=command as {requestId?:unknown;stageId?:unknown};
    if(typeof requestId!=="string"||!/^[a-f0-9-]{36}$/.test(requestId)||typeof stageId!=="string"||commands.has(requestId)||commands.size>=8)return;
    const controller=new AbortController();commands.set(requestId,controller);
    void selectAFMStage(document,stageId,2000,controller.signal).then(selected=>{
      commands.delete(requestId);
      if(window.location.origin===origin)ipcRenderer.send("goga:afm-stage-selected",{requestId,stageId,selected});
    });
  });
}
