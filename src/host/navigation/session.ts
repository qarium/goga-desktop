import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { channel } from "node:diagnostics_channel";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CancellationTokenSource,
  createMessageConnection,
  type MessageConnection,
} from "vscode-jsonrpc/node";
import type {
  NavDocument,
  NavLanguage,
  NavPoint,
  NavResult,
} from "../../shared/overview-navigation";
import { definitionTargets, documentUri } from "./paths";

export interface NavigationLaunch {
  root: string;
  language: NavLanguage;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  initializationOptions?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  /** Host-owned Gradle visibility. Never derived from a renderer document list. */
  documentVisible?: (relativePath: string) => boolean;
}

export function interruptible<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const interrupt = () => reject(signal.reason);
    signal.addEventListener("abort", interrupt, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", interrupt);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", interrupt);
        reject(error);
      },
    );
    if (signal.aborted) interrupt();
  });
}
const rootTrace = channel("goga.overviewNavigation.root");
const timeout = (ms: number) => AbortSignal.timeout(ms);
const lastPosition = (text: string): NavPoint => {
  const lines = text.split(/\r\n|\r|\n/);
  return { line: lines.length - 1, character: lines.at(-1)!.length };
};
function setting(settings: Record<string, unknown>, section: unknown): unknown {
  if (section === undefined || section === "") return settings;
  if (typeof section !== "string") return null;
  let value: unknown = settings;
  for (const key of section.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key))
      return null;
    value = (value as Record<string, unknown>)[key];
  }
  return value ?? null;
}

type ServerCapabilities = {
  positionEncoding?: string;
  definitionProvider?: unknown;
  textDocumentSync?: number | { change?: number; openClose?: boolean };
};

export class NavigationSession {
  private child: ChildProcessWithoutNullStreams;
  private rpc: MessageConnection;
  private dead = new AbortController();
  private initialized = false;
  private syncKind = 0;
  private documents = new Map<string, NavDocument>();
  private shutdown?: Promise<void>;
  private closed: Promise<void>;
  private requests = 0;
  private fail: () => void;

  constructor(
    readonly launch: NavigationLaunch,
    onFailure: () => void,
  ) {
    this.child = spawn(launch.command, launch.args, {
      cwd: launch.root,
      env: launch.env,
      stdio: "pipe",
      shell: false,
      detached: true,
    });
    this.child.stderr.resume(); // Never forward diagnostics, project text or environment details to the UI.
    this.closed = new Promise((resolve) =>
      this.child.once("close", () => resolve()),
    );
    this.rpc = createMessageConnection(this.child.stdout, this.child.stdin);
    const lost = (this.fail = () => {
      if (this.dead.signal.aborted) return;
      this.dead.abort();
      this.rpc.dispose();
      onFailure();
    });
    this.child.once("error", lost);
    this.child.once("exit", lost);
    this.rpc.onError(lost);
    this.rpc.onClose(lost);
    this.rpc.onRequest("workspace/configuration", ({ items }) =>
      Array.isArray(items)
        ? items.map((item) =>
            setting(this.launch.settings ?? {}, item?.section),
          )
        : [],
    );
    const folders = this.folders();
    this.rpc.onRequest("workspace/workspaceFolders", () => folders);
    this.rpc.onRequest("window/workDoneProgress/create", () => null);
    this.rpc.listen();
  }
  private trace(
    event: "initialize" | "ready" | "retired",
    uri = this.folders()[0].uri,
  ) {
    if (rootTrace.hasSubscribers && this.child.pid)
      rootTrace.publish({ event, uri, pid: this.child.pid });
  }
  private folders() {
    return [
      {
        uri: pathToFileURL(this.launch.root).href,
        name: path.basename(this.launch.root),
      },
    ];
  }
  get healthy() {
    return this.initialized && !this.dead.signal.aborted && !this.shutdown;
  }

  private async request<R>(
    method: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<R> {
    signal.throwIfAborted();
    // An uncooperative server may never reply even after $/cancelRequest. Don't retain unbounded RPCs.
    if (this.requests >= 8) {
      this.fail();
      throw Error("server-unresponsive");
    }
    const token = new CancellationTokenSource();
    const cancel = () => {
      if (!this.dead.signal.aborted) token.cancel();
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      this.requests++;
      const response = this.rpc
        .sendRequest<R>(method, params, token.token)
        .finally(() => {
          this.requests--;
          token.dispose();
        });
      return await interruptible(response, signal);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
  async initialize(abort: AbortSignal) {
    const signal = AbortSignal.any([abort, this.dead.signal, timeout(45_000)]);
    const folders = this.folders();
    this.trace("initialize", folders[0].uri);
    const response = await this.request<{ capabilities: ServerCapabilities }>(
      "initialize",
      {
        processId: process.pid,
        rootUri: folders[0].uri,
        workspaceFolders: folders,
        capabilities: {
          general: { positionEncodings: ["utf-16"] },
          // The root is immutable for this connection. Never negotiate dynamic folders.
          workspace: { configuration: true, workspaceFolders: false },
          window: { workDoneProgress: true },
          textDocument: { definition: { linkSupport: true } },
        },
        ...(this.launch.initializationOptions && {
          initializationOptions: this.launch.initializationOptions,
        }),
      },
      signal,
    );
    const caps = response?.capabilities;
    if (
      !caps?.definitionProvider ||
      (caps.positionEncoding && caps.positionEncoding !== "utf-16")
    )
      throw Error("unsupported-server-capabilities");
    const sync = caps.textDocumentSync;
    this.syncKind = typeof sync === "number" ? sync : (sync?.change ?? 0);
    if (
      ![1, 2].includes(this.syncKind) ||
      (typeof sync === "object" && !sync.openClose)
    )
      throw Error("unsupported-document-sync");
    await interruptible(this.rpc.sendNotification("initialized", {}), signal);
    if (this.launch.settings)
      await interruptible(
        this.rpc.sendNotification("workspace/didChangeConfiguration", {
          settings: this.launch.settings,
        }),
        signal,
      );
    this.initialized = true;
    this.trace("ready");
  }

  private async notify(method: string, params: unknown, signal: AbortSignal) {
    signal.throwIfAborted();
    try {
      await interruptible(this.rpc.sendNotification(method, params), signal);
    } catch (error) {
      // A cancelled/backpressured write may have partially reached the peer. Its
      // document version is unknowable; discard this session and replay drafts.
      this.fail();
      throw error;
    }
  }
  private async sync(docs: NavDocument[], signal: AbortSignal) {
    const next = new Map<string, NavDocument>();
    for (const document of docs) {
      signal.throwIfAborted();
      const uri = await documentUri(this.launch.root, document.path);
      if (next.has(uri)) throw Error("duplicate-buffer");
      next.set(uri, document);
    }
    for (const [uri, old] of this.documents) {
      signal.throwIfAborted();
      if (next.get(uri)?.languageId === old.languageId) continue;
      await this.notify(
        "textDocument/didClose",
        { textDocument: { uri } },
        signal,
      );
      this.documents.delete(uri);
    }
    for (const [uri, doc] of next) {
      signal.throwIfAborted();
      const old = this.documents.get(uri);
      if (!old) {
        await this.notify(
          "textDocument/didOpen",
          {
            textDocument: {
              uri,
              text: doc.text,
              version: doc.version,
              languageId: doc.languageId,
            },
          },
          signal,
        );
        this.documents.set(uri, doc);
      } else if (old.text !== doc.text) {
        const version = Math.max(old.version + 1, doc.version);
        const change =
          this.syncKind === 2
            ? {
                text: doc.text,
                range: {
                  start: { line: 0, character: 0 },
                  end: lastPosition(old.text),
                },
              }
            : { text: doc.text };
        await this.notify(
          "textDocument/didChange",
          { textDocument: { uri, version }, contentChanges: [change] },
          signal,
        );
        this.documents.set(uri, { ...doc, version });
      }
    }
  }
  async definition(
    docs: NavDocument[],
    file: string,
    point: NavPoint,
    abort: AbortSignal,
  ): Promise<NavResult> {
    const signal = AbortSignal.any([abort, this.dead.signal, timeout(25_000)]);
    const uri = await documentUri(this.launch.root, file);
    const source = docs.find((doc) => doc.path === file);
    const visible = this.launch.documentVisible ?? (() => true);
    if (!source || !visible(file))
      return { kind: "unavailable", reason: "file-refused" };
    const languages =
      this.launch.language === "javascript"
        ? ["javascript", "typescript", "javascriptreact", "typescriptreact"]
        : [this.launch.language === "golang" ? "go" : this.launch.language];
    if (!languages.includes(source.languageId))
      return { kind: "unavailable", reason: "unsupported-language" };
    await this.sync(
      docs.filter(
        (doc) => languages.includes(doc.languageId) && visible(doc.path),
      ),
      signal,
    );
    const result = await this.request<unknown>(
      "textDocument/definition",
      { textDocument: { uri }, position: point },
      signal,
    );
    const resolved = await definitionTargets(this.launch.root, result, signal);
    const targets = resolved.targets.filter((t) => visible(t.path));
    signal.throwIfAborted();
    return targets.length
      ? { kind: "found", targets }
      : { kind: "missing", reason: resolved.outsideWorkspace ? "outside-workspace" : "no-definition" };
  }

  stop(): Promise<void> {
    // On failure keep ownership. A future call may retry process-group cleanup.
    return (this.shutdown ??= this.stopOwned().catch((error) => {
      this.shutdown = undefined;
      throw error;
    }));
  }
  private async stopOwned() {
    const child = this.child;
    if (this.initialized && !this.dead.signal.aborted) {
      const budget = timeout(1200);
      try {
        for (const uri of this.documents.keys()) {
          budget.throwIfAborted();
          await interruptible(
            this.rpc.sendNotification("textDocument/didClose", {
              textDocument: { uri },
            }),
            budget,
          );
        }
        await interruptible(this.rpc.sendRequest("shutdown"), budget);
        await interruptible(this.rpc.sendNotification("exit"), budget);
        await interruptible(this.closed, budget);
      } catch {
        /* A stalled/crashed server must not hold the next root. */
      }
    }
    this.documents.clear();
    this.rpc.dispose();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    // A new POSIX group per spawned server includes its private helpers (e.g. tsserver).
    // Never inspect or signal unrelated PIDs, shared build daemons, or system toolchains.
    const signalGroup = (signal: NodeJS.Signals | 0) => {
      if (!child.pid) return false;
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ESRCH") return false;
        // Darwin reports EPERM between pipe EOF and waitpid for a zombie group leader.
        // It is not proof of exit: poll and fail closed if the group remains.
        if (code === "EPERM") return true;
        throw error;
      }
    };
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      if (!signalGroup(signal)) break;
      const until = Date.now() + 1000;
      while (signalGroup(0) && Date.now() < until) await sleep(20);
    }
    if (signalGroup(0)) throw Error("server-still-running");
    await interruptible(this.closed, timeout(1500));
    this.trace("retired");
  }
}
