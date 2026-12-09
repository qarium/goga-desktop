import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import {
  LEGACY_CLAUDE_ACCOUNT_ID,
  type AssistantClaudeNativeAccount,
  type ClaudeNativeAccountStatus,
  type ClaudeNativeSignInRequest,
} from "../../shared/assistant";
import { t } from "../../shared/i18n";
import {
  createClaudeAccountRuntimePool,
  createClaudeNativeAccount,
  type ClaudeNativeAccount,
  type ClaudeNativeAccountOptions,
} from "./claude-native-account";

const accountLimit = 8;
const catalogLimit = 8 * 1024;
const accountIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
type RecordKey = { id: string };
type Catalog = { version: 1; accounts: RecordKey[] };
type Change = {
  row: RecordKey;
  action: "login" | "logout";
  cancelled: boolean;
  preflight: AbortController;
  authStarted: boolean;
  result: Promise<AssistantClaudeNativeAccount>;
};
type RegistryOptions = Omit<ClaudeNativeAccountOptions, "runtimePool"> & {
  retire?: (accountId: string) => Promise<void>;
};
const unavailable = () => Error(t("assistantRuntime.claudeNativeConnectRequired"));
const failed = { state: "failed" } as const;

function validId(value: unknown): value is string {
  return typeof value === "string" && accountIdPattern.test(value);
}
function account(row: RecordKey, status: ClaudeNativeAccountStatus): AssistantClaudeNativeAccount {
  return { id: row.id, state: status.state,
    ...(status.state === "connected" && status.email ? { email: status.email } : {}) };
}
function parseCatalog(raw: string): Catalog {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null ||
      Object.keys(parsed).length !== 2 || !("version" in parsed) || parsed.version !== 1 ||
      !("accounts" in parsed) || !Array.isArray(parsed.accounts) ||
      parsed.accounts.length >= accountLimit) throw unavailable();
  const ids = new Set<string>([LEGACY_CLAUDE_ACCOUNT_ID]);
  const accounts = parsed.accounts.map((row: unknown): RecordKey => {
    if (typeof row !== "object" || row === null || !("id" in row) || !validId(row.id) ||
        Object.keys(row).some(key => key !== "id" && key !== "label")) throw unavailable();
    const id = row.id;
    if (ids.has(id) || ("label" in row && typeof row.label !== "string")) throw unavailable();
    ids.add(id);
    // Version 1 originally included a user-entered label. It is not used
    // for credentials or path selection; do not export or write it back.
    return { id };
  });
  return { version: 1, accounts };
}

/** Only IDs are Goga metadata. The existing native profile stays exactly
 * where it was; every added account gets a host-generated UUID directory.
 * Never inspect those directories' contents, even on cancellation. */
export function createClaudeNativeAccounts(
  privateRuntimeRoot: string,
  legacyProfileRoot: string,
  options: RegistryOptions = {},
) {
  const appData = path.dirname(legacyProfileRoot);
  const registryRoot = path.join(appData, "assistant-claude-accounts");
  const catalog = path.join(registryRoot, "accounts.json");
  const pool = createClaudeAccountRuntimePool(privateRuntimeRoot, options.verifyRuntime);
  const slots = new Map<string, ClaudeNativeAccount>();
  const changes = new Map<string, Change>();
  const epochs = new Map<string, symbol>();
  let browser: Change | undefined;
  let storage: Promise<unknown> = Promise.resolve();
  let closed = false;
  let shuttingDown: Promise<void> | undefined;

  function slot(id: string) {
    if (closed || !validId(id)) throw unavailable();
    let current = slots.get(id);
    if (!current) {
      current = createClaudeNativeAccount(privateRuntimeRoot,
        id === LEGACY_CLAUDE_ACCOUNT_ID ? legacyProfileRoot : path.join(registryRoot, id), {
          platformSupported: options.platformSupported,
          invoke: options.invoke,
          runtimePool: pool,
        });
      slots.set(id, current);
    }
    return current;
  }
  async function safeRoot(create: boolean) {
    if (path.resolve(legacyProfileRoot) !== legacyProfileRoot || registryRoot === legacyProfileRoot ||
        appData === path.dirname(appData) || await realpath(appData) !== appData) throw unavailable();
    const parent = await lstat(appData);
    if (!parent.isDirectory() || parent.uid !== userInfo().uid || (parent.mode & 0o022))
      throw unavailable();
    if (create) await mkdir(registryRoot, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "EEXIST") throw e;
    });
    const root = await lstat(registryRoot).catch((e: NodeJS.ErrnoException) => {
      if (!create && e.code === "ENOENT") return;
      throw e;
    });
    if (!root) return false;
    if (!root.isDirectory() || root.uid !== parent.uid || (root.mode & 0o077) ||
        await realpath(registryRoot) !== registryRoot) throw unavailable();
    return true;
  }
  async function readMetadata(): Promise<Catalog> {
    if (!await safeRoot(false)) return { version: 1, accounts: [] };
    const file = await open(catalog, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
    if (!file) return { version: 1, accounts: [] };
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== userInfo().uid || (info.mode & 0o077) ||
          info.nlink !== 1 || info.size > catalogLimit) throw unavailable();
      const bytes = Buffer.alloc(catalogLimit + 1);
      const got = await file.read(bytes, 0, bytes.length, 0);
      const after = await file.stat();
      if (got.bytesRead !== info.size || after.ctimeMs !== info.ctimeMs || after.size !== info.size)
        throw unavailable();
      return parseCatalog(bytes.subarray(0, got.bytesRead).toString("utf8"));
    } finally { await file.close(); }
  }
  async function read(): Promise<Catalog> {
    try { return await readMetadata(); }
    catch { throw unavailable(); }
  }
  function mutate(update: (current: Catalog) => void) {
    const active = storage.then(async () => {
      await safeRoot(true);
      const current = await read();
      update(current);
      const text = JSON.stringify(current);
      if (Buffer.byteLength(text) > catalogLimit) throw unavailable();
      parseCatalog(text);
      const draft = path.join(registryRoot, ".accounts-" + randomUUID() + ".tmp");
      try {
        const file = await open(draft, "wx", 0o600);
        try { await file.writeFile(text); await file.sync(); }
        finally { await file.close(); }
        await safeRoot(false);
        await rename(draft, catalog);
      } finally { await rm(draft, { force: true }).catch(() => {}); }
    });
    storage = active.catch(() => {});
    return active;
  }
  async function find(id: string): Promise<RecordKey | undefined> {
    if (!validId(id) || closed) return;
    if (id === LEGACY_CLAUDE_ACCOUNT_ID) return { id };
    await storage;
    const metadata = await read();
    if (closed) return;
    return metadata.accounts.find(row => row.id === id);
  }
  async function requireRow(id: string) {
    const row = await find(id);
    if (!row) throw unavailable();
    return row;
  }
  async function has(id: string) {
    if (id === LEGACY_CLAUDE_ACCOUNT_ID) return !closed;
    return !!await find(id).catch(() => undefined);
  }
  function statusFor(id: string): Promise<ClaudeNativeAccountStatus> {
    if (closed) return Promise.resolve({ state: "unsupported" });
    const active = changes.get(id);
    if (active?.action === "login") return Promise.resolve({ state: "signing-in" });
    if (active) return active.result.then(({ state, email }) => email ? { state, email } : { state });
    return slot(id).status();
  }
  async function list() {
    await storage;
    const rows = (await read()).accounts;
    const pending = browser?.row;
    // Settings may reopen before login preflight has registered the slot.
    // Surface that live row without treating it as a registered connection.
    if (pending && pending.id !== LEGACY_CLAUDE_ACCOUNT_ID && !rows.some(row => row.id === pending.id))
      rows.push(pending);
    return Promise.all([{ id: LEGACY_CLAUDE_ACCOUNT_ID }, ...rows]
      .map(async row => account(row, await statusFor(row.id))));
  }
  function start(row: RecordKey, action: Change["action"], run: (current: Change) => Promise<AssistantClaudeNativeAccount>) {
    if (closed) throw unavailable();
    const existing = changes.get(row.id);
    if (existing) return existing.action === action ? existing.result : Promise.resolve(account(row, failed));
    if (action === "login" && browser) return Promise.resolve(account(row, failed));
    const current: Change = { row, action, cancelled: false, preflight: new AbortController(),
      authStarted: false, result: Promise.resolve(account(row, failed)) };
    changes.set(row.id, current);
    epochs.set(row.id, Symbol());
    if (action === "login") browser = current;
    current.result = Promise.resolve().then(() => run(current)).catch(() => account(row, failed)).finally(() => {
      if (changes.get(row.id) === current) changes.delete(row.id);
      if (browser === current) browser = undefined;
    });
    return current.result;
  }
  async function signIn(request?: ClaudeNativeSignInRequest) {
    const adding = request?.add === true;
    if (request !== undefined && (adding ? request.accountId !== undefined : !validId(request.accountId)))
      throw unavailable();
    const row = adding ? { id: randomUUID() } : await requireRow(request?.accountId ?? LEGACY_CLAUDE_ACCOUNT_ID);
    return start(row, "login", async current => {
      let registered = false;
      let report = failed as ClaudeNativeAccountStatus;
      const control = slot(row.id);
      try {
        if (adding) {
          const stored = await read();
          const count = stored.accounts.length + 1;
          if (count >= accountLimit || current.cancelled || closed) return account(row, failed);
          await safeRoot(true);
        }
        const before = await control.status(current.preflight.signal);
        if (adding && current.cancelled) return account(row, { state: "signed-out" });
        if (before.state !== "signed-out" || current.cancelled || closed) return account(row, before);
        if (adding) {
          // Register before launching a browser, so a Desktop/process crash
          // between native credential save and result never loses its owner ID.
          await mutate(meta => { meta.accounts.push(row); });
          registered = true;
        }
        if (!adding && !current.cancelled && !closed) await options.retire?.(row.id);
        if (current.cancelled || closed) return account(row, before);
        current.authStarted = true;
        report = await control.signIn();
        return account(row, report);
      } finally {
        if (adding && report.state !== "connected") {
          // A cancellation can race the native Keychain save. Keep the slot
          // if the status cannot prove it is signed out.
          const latest = registered && !closed ? await control.status().catch(() => failed) : undefined;
          if (!registered || latest?.state === "signed-out") {
            if (registered) await mutate(meta => { meta.accounts = meta.accounts.filter(record => record.id !== row.id); });
            slots.delete(row.id);
            epochs.delete(row.id);
            await control.close();
          }
        }
      }
    });
  }
  async function cancel(id?: string) {
    const active = browser;
    if (active && (id === undefined || active.row.id === id)) {
      active.cancelled = true;
      active.preflight.abort();
      if (active.authStarted) await slots.get(active.row.id)?.cancel();
      return active.result;
    }
    const row = await requireRow(id ?? LEGACY_CLAUDE_ACCOUNT_ID);
    return account(row, await statusFor(row.id));
  }
  async function signOut(id = LEGACY_CLAUDE_ACCOUNT_ID) {
    const row = await requireRow(id);
    return start(row, "logout", async () => {
      const control = slot(id);
      const before = await control.status();
      if (before.state !== "connected" || closed) return account(row, before);
      await options.retire?.(id);
      return account(row, closed ? failed : await control.signOut());
    });
  }
  async function assertConnected(id: string, signal?: AbortSignal) {
    if (closed || changes.has(id)) throw unavailable();
    const epoch = epochs.get(id);
    await requireRow(id);
    if (closed || changes.has(id) || epochs.get(id) !== epoch) throw unavailable();
    const context = await slot(id).assertConnected(signal);
    if (closed || changes.has(id) || epochs.get(id) !== epoch) throw unavailable();
    return context;
  }
  function close() {
    return shuttingDown ??= (async () => {
      closed = true;
      if (browser) browser.cancelled = true;
      pool.abort();
      await Promise.allSettled([
        ...Array.from(slots.values(), control => control.close()),
        ...Array.from(changes.values(), change => change.result),
        storage,
      ]);
      await pool.close();
    })();
  }
  return {
    list, has, status: () => statusFor(LEGACY_CLAUDE_ACCOUNT_ID),
    signIn, cancel, signOut, assertConnected, close,
  };
}
