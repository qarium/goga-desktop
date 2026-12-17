import {assistantTraceObservationSchema} from "../shared/assistant-trace-observation";
import {validShellSender} from "./security";
import {configureAssistantDebugTrace,isAssistantTraceRequested,traceAssistantEvent,flushAssistantDebugTrace,assistantTraceEnabled} from "../host/assistant/assistant-debug-trace";
import {createTerminalPresetCrypto} from "./terminal-preset-crypto";
import {ChatGPTSignIn} from "../host/assistant/siwc";
import {TerminalPrivateFile,PrivateFileError} from "../host/terminal-private-file";
import {lstat,realpath} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import {AssistantSkillLibrary} from "../host/assistant/skill-library";
import { createDesktopAssistant } from "./assistant-composition";
import {createPrivateClaudeInstaller,importPrivateClaude} from "../host/assistant/private-claude";
import {createClaudeNativeAccounts} from "../host/assistant/claude-native-accounts";
import type { AssistantDemoResolution } from "../host/assistant/demo-access";
import type { ScopeRef } from "../shared/context";
import { resolvePackagedOpenCodeGuestAssets } from "../host/assistant/opencode-bundle-assets";
import { desktopOpenCodeChatGPTQualified, mountDesktopOpenCode } from "./opencode-chatgpt";
import { desktopNativeOpenCodeDirect } from "./opencode-native-build-seal";
import { bundledOpenCodeSDK } from "./opencode-bundled-runtime";
import { openCodePublicationArgument } from "../shared/opencode-editor-publication";
import {safeStorage} from "electron";
import { DesktopLanguagePreference } from "./interface-language";
import { getLocale, setLocale, t } from "../shared/i18n";
import {Demonstrations} from "../host/demonstrations/runtime";
import {createWindowDemonstrations} from "./demo-window";
import { OverviewExitGuard } from "./overview-close";
import { createWindowTerminal } from "./terminal-bootstrap";
import { ShutdownCoordinator } from "./shutdown-coordinator";
import { installShutdownHandlers } from "./shutdown-handlers";
import { confirmCloseRun } from "./confirm-close";
import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  Notification,
  shell,
} from "electron";
import path from "node:path";
import os from "node:os";
import { existsSync, mkdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createFileClipboard } from "./file-clipboard";
import { HostService } from "../host/service";
import { SettingsStore } from "../host/settings";
import { TopicPopup } from "./topic-popup";
import { readDashboardIdentity } from "../shared/dashboard-connection";
import { WindowDashboards } from "./dashboard-window";
import { DashboardViews } from "./views";
import { registerIPC } from "./ipc";
import { loadShell } from "./load-shell";
import { prepareRendererAssets } from "./renderer-assets";
import { handleDesktopStartupFailure } from "./desktop-state-startup";
import { installApplicationIcon } from "./app-icon";
import { NotificationCenter } from "../host/notifications/store";
import { DesktopDiagnosticsJournal, createDesktopDiagnosticReports, createDesktopDiagnosticsFilePersistence } from "../host/desktop-diagnostics";
import {desktopDiagnosticsArgument,type DesktopDiagnosticOperation} from "../shared/desktop-diagnostics";
import { NotificationMonitor } from "./notification-monitor";
import { NotificationDelivery } from "./notification-delivery";
import { NotificationNavigation, installNotificationViewLifecycle, notificationWindowForeground, registerNotificationIPC } from "./notification-ipc";
import type { NotificationSnapshot } from "../shared/notifications";

// Finder does not inherit a shell's PATH. No login shell/eval is executed.
process.env.PATH = [
  path.join(os.homedir(), ".local/bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  process.env.PATH ?? "/usr/bin:/bin",
].join(path.delimiter);
app.setName("Goga Desktop");
// An explicit disposable path is useful for isolated acceptance tests, never changes Goga home.
if (process.env.GOGA_DESKTOP_DATA_DIR) {
  mkdirSync(process.env.GOGA_DESKTOP_DATA_DIR, { recursive: true });
  app.setPath("userData", process.env.GOGA_DESKTOP_DATA_DIR);
}
let exiting = false;
let rendererAssets: Awaited<ReturnType<typeof prepareRendererAssets>> | undefined;
let desktopDiagnostics: DesktopDiagnosticsJournal | undefined;
function diagnosticsJournal() {
  return desktopDiagnostics ??= new DesktopDiagnosticsJournal({
    persistence: createDesktopDiagnosticsFilePersistence(
      path.join(app.getPath("userData"),"desktop-diagnostics.json"), createTerminalPresetCrypto(safeStorage)),
  });
}
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void app
    .whenReady()
    .then(async () => {
      configureAssistantDebugTrace(app.getPath("userData"),isAssistantTraceRequested(process.resourcesPath,process.env.GOGA_ASSISTANT_DEBUG_TRACE));
      traceAssistantEvent("app.start");
      const languagePreference = new DesktopLanguagePreference(app.getPath("userData"));
      setLocale(languagePreference.read());
      nativeTheme.themeSource = "dark";
      const icon = installApplicationIcon(app, __dirname);
      // Keep the shell's entire lazy-import graph stable for this window's
      // lifetime. Local rebuilds may replace dist without replacing this app.
      rendererAssets = await prepareRendererAssets(
        path.join(__dirname, "../dist"),
        app.isPackaged,
      );
      const { html } = rendererAssets;
      const sdk = bundledOpenCodeSDK(app.isPackaged, process.resourcesPath);
      const guest = !sdk && desktopOpenCodeChatGPTQualified && process.platform === "darwin" && process.arch === "arm64"
        ? await resolvePackagedOpenCodeGuestAssets(app.isPackaged, process.resourcesPath)
        : undefined;
      const openCodeRuntime = sdk ?? (guest ? {type:"docker" as const,resources:guest} : undefined);
      const diagnosticsSupported = process.platform === "darwin" && process.arch === "arm64";
      const win = new BrowserWindow({
        width: 1320,
        height: 900,
        minWidth: 920,
        minHeight: 700,
        title: "Goga Desktop",
        icon,
        titleBarStyle: "hiddenInset",
        backgroundColor: "#0a0e1a",
        webPreferences: {
          preload: path.join(__dirname, "preload.cjs"),
          additionalArguments: ["--goga-interface-language=" + getLocale(),
            ...(assistantTraceEnabled()?["--goga-assistant-debug-ui"]:[]),
            ...(diagnosticsSupported ? [desktopDiagnosticsArgument] : []),
            ...(openCodeRuntime && !(openCodeRuntime.type === "sdk" && openCodeRuntime.direct)
              ? [openCodePublicationArgument] : [])],
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          devTools: !app.isPackaged,
        },
      });
      win.once("closed", () => {
        void rendererAssets?.dispose().catch(() => {});
      });
      const refreshMenu = () => Menu.setApplicationMenu(
        Menu.buildFromTemplate([
          {
            label: "Goga Desktop",
            submenu: [
              { role: "about", label: t("native.menuAbout") },
              { type: "separator" },
              { role: "hide", label: t("native.menuHide") },
              { role: "hideOthers", label: t("native.menuHideOthers") },
              { role: "unhide", label: t("native.menuUnhide") },
              { type: "separator" },
              { role: "quit", label: t("native.menuQuit") },
            ],
          },
          {
            label: t("native.editMenu"),
            submenu: [
              { role: "undo", label: t("native.menuUndo") },
              { role: "redo", label: t("native.menuRedo") },
              { type: "separator" },
              { role: "cut", label: t("native.menuCut") },
              { role: "copy", label: t("native.menuCopy") },
              { role: "paste", label: t("native.menuPaste") },
              { role: "selectAll", label: t("native.menuSelectAll") },
            ],
          },
          { label: t("native.windowMenu"), submenu: [{ role: "minimize", label: t("native.menuMinimize") }, { role: "front", label: t("native.menuFront") }] },
        ]),
      );
      refreshMenu();
      const settings = new SettingsStore(os.homedir());
      const demos = new Demonstrations({settingsFile:path.join(app.getPath("userData"),"demonstrations.json")});
      const playwright = app.isPackaged
        ? path.join(process.resourcesPath, "assistant-runtimes", "playwright-core", "index.js")
        : path.join(app.getAppPath(), "node_modules", "playwright-core", "index.js");
      const resolveDemo = async (scope: ScopeRef): Promise<AssistantDemoResolution> => {
        // No automatic installation, show launch, or use of a project-supplied
        // browser client. Missing application resources disable this capability.
        if (!(await lstat(playwright).catch(() => undefined))?.isFile()) return { unavailable: "client-missing" };
        const result = await demos.assistantEndpointResolution(scope);
        if (!result.address) return { unavailable: result.unavailable };
        return Object.freeze({ ...result.address, playwright, node: process.execPath });
      };
      const demoAccess = async (scope: ScopeRef) => {
        const result = await resolveDemo(scope);
        return "unavailable" in result ? undefined : result;
      };
      const assistantHome = os.homedir();
      const assistantCrypto = createTerminalPresetCrypto(safeStorage);
      const diagnostics = diagnosticsSupported
        ? diagnosticsJournal() : undefined;
      const service = new HostService({
        environmentCrypto: assistantCrypto,
        navigationInstalled:
          !app.isPackaged || existsSync(path.join(process.resourcesPath, "navigation-runtimes")),
        navigationResources: app.isPackaged
          ? path.join(process.resourcesPath, "navigation-runtimes")
          : path.join(app.getAppPath(), "dist-electron", "navigation-runtimes", process.arch),
        demonstrationActive:(projectId,contextId)=>contextId?
          demos.shows().some(s=>typeof s.scope!=="string" && s.scope.projectId===projectId && s.scope.contextId===contextId):demos.hasProject(projectId),
        dataDir: app.getPath("userData"),
        diagnostics,
        settings,
        fileClipboard: createFileClipboard(clipboard, data => new ClipboardItem(data)),
        showItemInFolder: (absolutePath) =>
          shell.showItemInFolder(absolutePath),
        trashItem: (absolutePath) =>
          shell.trashItem(path.resolve(absolutePath)),
      });
      const releaseNavigation = () => { void service.stopOverviewNavigation().catch(()=>{}); };
      win.webContents.on("render-process-gone",releaseNavigation);
      win.webContents.on("destroyed",releaseNavigation);
      win.webContents.on("did-start-navigation", ({isMainFrame,isSameDocument}) => { if (isMainFrame && !isSameDocument) releaseNavigation(); });
      await service.initialize();
      const send = (channel: string, value: unknown) => {
        if (!win.isDestroyed()) win.webContents.send(`goga:${channel}`, value);
      };
      const diagnosticReports = diagnostics && createDesktopDiagnosticReports(diagnostics,scope=>service.assistantOwner(scope));
      const appDiagnostic = async (operation:DesktopDiagnosticOperation,message:string) => {
        const ref = await diagnosticReports?.report({scope:null,operation,occurrence:randomUUID()});
        if (!ref || win.isDestroyed() || win.webContents.isLoadingMainFrame()) return false;
        send("desktop-diagnostic-failure",{ref,operation,message});
        return true;
      };
      const notifications = new NotificationCenter(app.getPath("userData"));
      // Broken notification storage must never prevent the app/pipeline UI loading.
      await notifications.initialize().catch(()=>{});
      let panels:WindowDashboards;
      const explicitDashboard = new Set<string>();
      async function dashboardFailure(id:string,error:string) {
        if (explicitDashboard.has(id)) return;
        const diagnostic = id.startsWith("attached:")
          ? await panels.dashboardFailed(id).catch(()=>undefined)
          : await service.dashboardFailed(id,error).catch(()=>undefined);
        send("view-error",{id,error,diagnosticRef:diagnostic?.errorRef});
      }
      async function dashboardAction(id:string, operation:"run.dashboard.restore"|"run.dashboard.refresh",
        action:()=>Promise<void>) {
        if (explicitDashboard.has(id)) throw Error(t("native.runDashboardUnavailable"));
        explicitDashboard.add(id);
        try {
          const attempt = await service.beginRunDashboardDiagnostic(id,operation).catch(()=>undefined);
          try {
            await action();
            service.finishDashboardDiagnostic(attempt,"succeeded");
          } catch(error) {
            const reference = service.finishDashboardDiagnostic(attempt,"failed");
            if (!reference) throw error;
            const key = operation === "run.dashboard.restore" ? "native.restorePanelFailed" : "native.refreshPanelFailed";
            return {diagnosticFailure:{message:t(key),ref:reference.errorRef}};
          }
        } finally { explicitDashboard.delete(id); }
      }
      const views = new DashboardViews(
        win,
        (id) => send("focus-run", id),
        (id, error) => { void dashboardFailure(id,error); },
        (id, url) => id.startsWith("attached:")?panels.opened(id,url):service.dashboardLoaded(id, url),
        id=>send("dashboard-refresh",id),
      );
      panels=new WindowDashboards(service,views,rows=>send("attached-dashboards",rows));
      const shellURL = pathToFileURL(html).href;
      if(assistantTraceEnabled()){
        const record=(e:Electron.IpcMainEvent,input:unknown)=>{
          if(!validShellSender(e.sender.id,win.webContents.id,e.senderFrame?.url??"",shellURL,e.senderFrame?.parent===null))return;
          const row=assistantTraceObservationSchema.safeParse(input);
          if(row.success)traceAssistantEvent("ui.tool.state",{source:"renderer",...row.data});
        };
        ipcMain.on("goga:assistant-trace-ui",record);
        win.once("closed",()=>ipcMain.removeListener("goga:assistant-trace-ui",record));
      }
      const notificationNavigation = new NotificationNavigation({
        center: notifications,
        runs: () => service.runCatalog(),
        isSelected: (id) => views.isSelected(id),
        focusStage: (id, stage) => views.focusStage(id, stage),
        cancelStage: () => views.cancelStageNavigation(),
        isForeground: () => notificationWindowForeground(win),
      });
      const disposeNotificationViewing = installNotificationViewLifecycle(
        win,
        notificationNavigation,
      );
      let deliveryError="";
      const monitorErrors=new Map<string,string>();
      const withNotificationErrors=(snapshot:NotificationSnapshot):NotificationSnapshot=>({...snapshot,...(!snapshot.error&&(deliveryError||monitorErrors.size)?{error:deliveryError||t("native.notificationsUnavailable")}:{})});
      const delivery=new NotificationDelivery({
        create: options=>{
          if(!Notification.isSupported())throw Error("Unsupported notifications");
          return new Notification(options);
        },
        badge: count=>app.dock?.setBadge(count),
        find:id=>notifications.find(id),
        isViewing:id=>win.isFocused()&&notificationNavigation.isViewing(id),
        open:id=>{
          if(win.isDestroyed())return;
          if(win.isMinimized())win.restore();
          win.show();win.focus();send("open-notification",id);
        },
        onError: error=>{if(deliveryError!==error){deliveryError=error;send("notifications",withNotificationErrors(notifications.snapshot()));}},
      });
      delivery.update(notifications.snapshot());
      if(process.platform==="darwin"&&notifications.snapshot().systemEnabled)
        void Notification.getHistory().then(history=>delivery.restore(history)).catch(()=>{});
      const unsubscribeNotifications=notifications.onChanged((snapshot,added)=>{
        delivery.update(snapshot,added);
        send("notifications",withNotificationErrors(snapshot));
      });
      const monitor=new NotificationMonitor({
        add:input=>notifications.add(input,()=>notificationNavigation.isViewingRecord(input)),
        onError:(id,error)=>{
          const previous=monitorErrors.get(id);
          if(error)monitorErrors.set(id,error);else monitorErrors.delete(id);
          if((previous??null)!==error)send("notifications",withNotificationErrors(notifications.snapshot()));
        },
      });
      monitor.reconcile(service.runCatalog());
      registerNotificationIPC(ipcMain,{center:notifications,navigation:notificationNavigation,window:win,shellURL,getSnapshot:(limit,before)=>withNotificationErrors(notifications.snapshot(limit,before))});
      const overviewExit = new OverviewExitGuard(async (paths) => {
        const result = await dialog.showMessageBox(win, {
          type: "warning",
          message: t("native.unsavedOverview"),
          detail:
            paths.join("\n") +
            t("native.unsavedOverviewDetail"),
          buttons: [t("native.returnToApp"), t("native.quitWithoutSaving")],
          defaultId: 0,
          cancelId: 0,
        });
        return result.response === 1;
      });
      const topicPopup = new TopicPopup(win, shellURL);
      const privateRuntimeRoot=path.join(app.getPath("userData"), "assistant-private-runtimes");
      const privateClaudeRuntime = createPrivateClaudeInstaller(privateRuntimeRoot);
      const nativeClaude = createClaudeNativeAccounts(
        privateRuntimeRoot,
        path.join(app.getPath("userData"), "assistant-claude-account"),
        { retire: (id): Promise<void> => assistant.retireClaudeNativeAccount(id) },
      );
      let importingPrivateRuntime=false;
      const messages={
        invalid:t("assistantHost.invalid"),
        conflict:t("assistantHost.changed"),
        unavailable:t("assistantHost.unavailable"),
      };
      const privateAccounts=new TerminalPrivateFile(assistantHome,"assistant-chatgpt",messages);
      // An installation ID is not an account identifier or bearer credential.
      const hostIdentity=new TerminalPrivateFile(assistantHome,"assistant-host-id",messages);
      const hostId=()=>hostIdentity.run((raw,changed)=>{
        if(changed)throw new PrivateFileError(t("assistantHost.changed"));
        if(raw===undefined){
          const uuid="urn:uuid:"+randomUUID();
          return {value:uuid,next:{version:1,id:uuid}};
        }
        const entry=JSON.parse(raw);
        if(entry.version!==1||typeof entry.id!=="string"||!/^urn:uuid:[0-9a-f-]{36}$/.test(entry.id))
          throw new PrivateFileError(t("assistantHost.invalid"));
        return {value:entry.id as string};
      });
      const openBrowser=async(url:string)=>{
        const destination=new URL(url);
        if(destination.origin!=="https://auth.openai.com" || destination.pathname!=="/api/accounts/authorize" || destination.username || destination.password)
          throw Error(t("assistantHost.invalid"));
        await shell.openExternal(destination.href);
      };
      const browserSupported=process.platform==="darwin" && process.arch==="arm64";
      const chatGPT=browserSupported ? new ChatGPTSignIn({
        hostId, openBrowser,
        storage:{
          load:()=>privateAccounts.run((raw,changed)=>{
            if(changed) throw new PrivateFileError(t("assistantHost.changed"));
            if(raw===undefined) return {value:null};
            try{return {value:assistantCrypto.open(JSON.parse(raw).sealed)}}
            catch{throw new PrivateFileError(t("assistantHost.invalid"))}
          }),
          save:(value)=>privateAccounts.run((_,changed)=>{
            if(changed)throw new PrivateFileError(t("assistantHost.changed"));
            return {value:undefined,next:{version:1,sealed:assistantCrypto.seal(value)}};
          }),
        },
      }):undefined;
      const skillLibrary=new AssistantSkillLibrary(assistantHome);
      const assistant = await createDesktopAssistant({
        skillLibrary,
        home: assistantHome, userData: app.getPath("userData"),
        appPath: app.getAppPath(), resourcesPath: process.resourcesPath,
        packaged: app.isPackaged, executable: process.execPath,
        translatedIntelBuild: app.runningUnderARM64Translation,
        privateRuntimeRoot, service, crypto: assistantCrypto, nativeClaude, chatGPT,
        diagnostics, demoAccess: resolveDemo,
      });
      const nativeOpenCode = openCodeRuntime ? mountDesktopOpenCode({
        ipc: ipcMain, window: win, shellURL, legacy: assistant, home: assistantHome, skillLibrary,
        crypto: assistantCrypto, service, runtime: openCodeRuntime, account: chatGPT, diagnostics,
        demoAccess, providerCredential: (profile,signal) => assistant.openCodeEndpointCredential(profile,signal),
        ...(diagnostics && {diagnosticsWorkspace:path.join(await realpath(app.getPath("userData")),"diagnostics-workspace")}),
      }) : undefined;
      win.once("closed", () => {
        void privateClaudeRuntime.close();
        void nativeClaude.close();
        void nativeOpenCode?.dispose().catch(() => {});
        assistant.dispose();
        chatGPT?.close();
      });
      registerIPC(ipcMain, {
        assistant: nativeOpenCode?.assistant ?? assistant, skillLibrary,
        async pickSkillDirectory(){
          const choice=await dialog.showOpenDialog(win,{title:t("assistant.skillChooseFolder"),properties:["openDirectory","dontAddToRecent"]});
          return choice.canceled ? null : choice.filePaths[0] ?? null;
        },
        privateClaudeRuntime,
        nativeClaudeAccount: nativeClaude,
        ...(diagnostics && {
          async getStartupDiagnostic() {
            await diagnostics.ready();
            const ref = diagnostics.pendingStartupNotice();
            return ref ? {ref,message:t("native.previousStartupDiagnostic")} : undefined;
          },
          acknowledgeStartupDiagnostic:ref=>diagnostics.acknowledgeStartupNotice(ref),
        }),
        importPrivateClaude:async()=>{
          if(importingPrivateRuntime||process.platform!=="darwin"||process.arch!=="arm64")throw Error(t("assistantRuntime.invalid"));
          importingPrivateRuntime=true;
          try{
            const info=await dialog.showMessageBox(win,{type:"info",message:t("assistantRuntime.import"),detail:t("assistantRuntime.notice"),buttons:[t("assistantRuntime.cancel"),t("assistantRuntime.continue")],defaultId:0,cancelId:0});
            if(info.response!==1)return "cancelled";
            const pick=await dialog.showOpenDialog(win,{title:t("assistantRuntime.choose"),properties:["openDirectory"]});
            if(pick.canceled||pick.filePaths.length!==1)return "cancelled";
            await importPrivateClaude(pick.filePaths[0],privateRuntimeRoot); return "installed";
          }finally{importingPrivateRuntime=false;}
        },
        interfaceLanguage: {
          get: getLocale,
          set: (tag) => {
            const language = languagePreference.write(tag);
            if (language !== getLocale()) {
              setLocale(language);
              refreshMenu();
              send("interface-language-changed", language);
              terminal.setLanguage(language);
            }
            return language;
          },
        },
        topicPopup,
        overviewCloseState: (paths, busy) => overviewExit.update(paths, busy),
        service,
        settings,
        window: win,
        shellURL,
        choose: async () => {
          const result = await dialog.showOpenDialog(win, {
            title: t("native.chooseProject"),
            properties: ["openDirectory"],
          });
          return result.canceled ? null : (result.filePaths[0] ?? null);
        },
        chooseProjectLocation: async () => {
          const result = await dialog.showOpenDialog(win, {
            title: t("native.chooseProjectLocation"), properties: ["openDirectory"],
          });
          return result.canceled ? null : (result.filePaths[0] ?? null);
        },
        confirmClose: (run) => confirmCloseRun(win, run),
        panels,
        refreshDashboard:async id=>{
          const run=service.runCatalog().find(r=>r.id===id);
          if(!run?.url||run.status!=="running"||run.kind==="build"||run.recovery==="unverified")
            throw Error(t("native.runDashboardUnavailable"));
          const {url,dashboardRunId:pin}=run;
          return dashboardAction(id,"run.dashboard.refresh",async()=>{
          const verify=async()=>{
            if(pin&&await readDashboardIdentity(url)!==pin)return false;
            const current=service.runCatalog().find(r=>r.id===id);
            return current?.status==="running"&&current.url===url&&current.recovery!=="unverified"&&(!pin||current.dashboardRunId===pin);
          };
          if(!await views.refresh(id,verify))throw Error(t("native.refreshPanelFailed"));
          });
        },
        restoreDashboard: (id) => dashboardAction(id,"run.dashboard.restore",async()=>{
          const url=await service.prepareDashboardReconnect(id);
          if(!(await views.restore(id,url)))throw Error(t("native.restorePanelFailed"));
        }),
        select: (id) => views.select(id),
        viewport: (bounds) => views.setViewport(bounds),
        stop: async (id) => {
          const result = await dialog.showMessageBox(win, {
            type: "warning",
            message: t("native.stopRunQuestion"),
            detail:
              t("native.stopRunDetail"),
            buttons: [t("native.cancel"), t("native.stop")],
            defaultId: 0,
            cancelId: 0,
          });
          if (result.response === 1) await service.stop(id);
        },
      });
      const presentRuns = (runs: ReturnType<HostService["runs"]>) => {
        monitor.reconcile(runs);
        panels.reconcile(runs);
        send("runs", runs);
        for (const run of runs) {
          if (
            !run.dashboardOpened &&
            (run.error || !["starting", "running"].includes(run.status))
          )
            views.remove(run.id);
          else if (run.url)
            void views.ensure(run.id, run.url).catch(() => {
              const error = t("native.invalidDashboardURL");
              void dashboardFailure(run.id,error);
            });
        }
      };
      // Only a revision crosses the shell boundary on stdout. No native view,
      // notification monitor or catalog update is needed for journal-only data.
      service.on("run-output", (id: string, sequence: number) => send("run-output", { id, sequence }));
      service.on("runs", presentRuns);
      service.on("project-creation", (value) => send("project-creation", value));
      presentRuns(service.runCatalog());
      win.webContents.on("will-navigate", (event) => event.preventDefault());
      win.webContents.on("will-attach-webview", (event) =>
        event.preventDefault(),
      );
      win.webContents.session.setPermissionRequestHandler((_c, _p, cb) =>
        cb(false),
      );
      win.webContents.session.setPermissionCheckHandler(() => false);
      const terminal = createWindowTerminal({
        reportExternalLinkFailure:()=>appDiagnostic("terminal.link.open",t("native.openLinkFailed")),
        window: win,
        shellURL,
        home: os.homedir(),
        appRoot: app.getAppPath(),
        resources: process.resourcesPath,
        packaged: app.isPackaged,
        host: service,
        canFocus: () => !topicPopup.isOpen,
      });
      const demonstrations = createWindowDemonstrations(ipcMain,{window:win,shellURL,runtime:demos,service,openExternal:url=>shell.openExternal(url)});
      const shutdown = new ShutdownCoordinator({
        participants: [
          { kind: "project-creation", prepare: () => service.prepareProjectCreationShutdown() },
          { kind: "runs", prepare: () => service.prepareShutdown() },
          { kind: "terminals", prepare: () => terminal.sessions.prepareShutdown() },
          { kind: "demonstrations", prepare: () => demonstrations.prepare() },
        ],
        confirm: async (items) => {
          const answer = await dialog.showMessageBox(win, {
            type: "warning",
            message: t("native.quitQuestion"),
            detail:
              items.map((item) => item.label).join("\n") +
              t("native.quitDetail"),
            buttons: [t("native.stay"), t("native.keepRunsAndQuit"), t("native.stopAndQuit")],
            defaultId: 0,
            cancelId: 0,
          });
          return answer.response === 1 ? "keep" : answer.response === 2;
        },
        finalize: async () => {
          overviewExit.validate();
          await assistant.shutdownBackgroundTasks();
          await privateClaudeRuntime.close();
          await nativeClaude.close();
          // Keep Main alive until the native worker has stopped and its owned
          // runtime/projection is gone. The closed handler is a fallback only.
          if (openCodeRuntime?.type === "sdk") await nativeOpenCode?.dispose();
          await service.finalizeShutdown();
          if(assistantTraceEnabled()){
            traceAssistantEvent("app.shutdown");
            await Promise.race([flushAssistantDebugTrace(),new Promise<void>(resolve=>setTimeout(resolve,250).unref())]);
          }
          // Diagnostics never controls shutdown, even if encrypted storage is unavailable.
          await Promise.race([diagnostics?.flush().catch(()=>{}), new Promise<void>(resolve => setTimeout(resolve,250).unref())]);
          await demonstrations.close();
          terminal.sessions.finalizeShutdown();
          terminal.disposeAfterExit();
          topicPopup.dispose();
          panels.dispose();
          views.dispose();
          monitor.dispose();
          unsubscribeNotifications();
          disposeNotificationViewing();
          delivery.dispose();
          await rendererAssets?.dispose().catch(() => {});
          exiting = true;
          app.quit();
        },
      });
      installShutdownHandlers({
        app,
        window: win,
        shutdown,
        isExiting: () => exiting,
        beforeClose: () => overviewExit.beforeClose(),
        report: async (result) => {
          const detail = (result.message ?? t("native.staysOpen")) +
            (result.inventoryComplete === false
              ? t("native.quitNotConfirmed")
              : t("native.processCounts", { completed: result.completed.length, remaining: result.remaining.length }) + (result.retained?.length ? t("native.processRetained", { count: result.retained.length }) : ""));
          if (await appDiagnostic("app.shutdown", t("native.quitFailed") + "\n\n" + detail)) return;
          await dialog.showMessageBox(win, {
            type: "error",
            message: t("native.quitFailed"),
            detail,
            buttons: [t("native.close")],
          });
        },
      });
      await loadShell(win, html);
      app.on("second-instance", () => {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      });
      app.on("activate", () => {
        win.show();
        win.focus();
      });
    })
    .catch(async (error) => {
      await rendererAssets?.dispose().catch(() => {});
      if (app.isReady() && app.isPackaged && desktopNativeOpenCodeDirect) {
        const journal = diagnosticsJournal();
        const reports = createDesktopDiagnosticReports(journal,async()=> '["local","general"]');
        await Promise.race([
          reports.report({scope:null,operation:"app.startup",occurrence:randomUUID()}).then(()=>journal.flush()).catch(()=>{}),
          new Promise<void>(resolve=>setTimeout(resolve,350).unref()),
        ]);
      }
      return handleDesktopStartupFailure(error, {
        confirmRecovery: async () => {
          const answer = await dialog.showMessageBox({
            type: "warning",
            title: "Goga Desktop",
            message: t("native.recoverLockTitle"),
            detail: t("native.recoverLockDetail"),
            buttons: [t("native.close"), t("native.verifyRecover")],
            defaultId: 0,
            cancelId: 0,
          });
          return answer.response === 1;
        },
        showError: (message) => dialog.showErrorBox("Goga Desktop", message),
        relaunch: () => app.relaunch(),
        exit: (code) => app.exit(code),
      });
    });
}
