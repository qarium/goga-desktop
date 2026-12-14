import { useCallback, useEffect, useRef, useState } from "react";
import {
  LEGACY_CLAUDE_ACCOUNT_ID,
  type AssistantAPI,
  type AssistantClaudeNativeAccount,
  type AssistantConnection,
  type ClaudeNativeAccountStatus,
  type ClaudeNativeSignInRequest,
} from "../../shared/assistant";
import { t } from "../../shared/i18n";
import {
  AssistantAccountRow,
  AssistantAccountSection,
} from "./AssistantAccountSection";
import { claudeNativeAccountDisplayName } from "./connection-form-model";
import {
  type AccountConnectAction,
  AccountSignOutDialog,
  useAccountPicker,
} from "./AssistantAccountsSection";
import { RuntimeImport } from "./RuntimeImport";

const statusKeys = {
  unsupported: "assistant.claudeNativeUnsupported",
  "runtime-required": "assistant.claudeNativeRuntimeRequired",
  "signed-out": "assistant.claudeNativeSignedOut",
  "signing-in": "assistant.claudeNativeWaiting",
  connected: "assistant.accountConnected",
  failed: "assistant.claudeNativeFailed",
} as const;
type Action = "signIn" | "cancel" | "signOut";
type Request = ClaudeNativeSignInRequest;

export function claudeNativeStatusText(
  status: ClaudeNativeAccountStatus | undefined,
) {
  return t(
    status ? statusKeys[status.state] : "assistant.claudeNativeChecking",
  );
}

export function useClaudeNativeAccount(api: AssistantAPI | undefined) {
  const inspect = api?.claudeNativeAccountStatus;
  const list = api?.listClaudeNativeAccounts;
  const [status, setStatus] = useState<ClaudeNativeAccountStatus>();
  const [accounts, setAccounts] = useState<AssistantClaudeNativeAccount[]>([]);
  const [loading, setLoading] = useState(!!list);
  const [listError, setListError] = useState(false);
  const [action, setAction] = useState<Action>();
  const [error, setError] = useState<"signIn" | "action">();
  const alive = useRef(false);
  const revision = useRef(0);
  const operation = useRef<Action | undefined>(undefined);
  const localSignIn = useRef<{ accountId?: string } | undefined>(undefined);
  const listedSignIn = accounts.find(({ state }) => state === "signing-in")?.id;
  const signingIn =
    action === "signIn" ||
    action === "cancel" ||
    !!listedSignIn ||
    (!list && status?.state === "signing-in");

  const refresh = useCallback(
    (background = false) => {
      if (operation.current) return;
      const id = ++revision.current;
      const current = () => alive.current && revision.current === id;
      void inspect?.().then(
        (next) => {
          if (current()) setStatus(next);
        },
        () => {
          if (current()) setStatus({ state: "failed" });
        },
      );
      if (!list) return;
      if (!background) setLoading(true);
      void list().then(
        (next) => {
          if (!current()) return;
          setAccounts(next);
          setListError(false);
          setLoading(false);
        },
        () => {
          if (!current()) return;
          setListError(true);
          setLoading(false);
        },
      );
    },
    [inspect, list],
  );

  useEffect(() => {
    alive.current = true;
    refresh();
    return () => {
      alive.current = false;
      ++revision.current;
      operation.current = undefined;
      localSignIn.current = undefined;
    };
  }, [refresh]);

  // The native runtime can keep waiting in the browser after Settings closes.
  useEffect(() => {
    if (action || !signingIn) return;
    const timer = setTimeout(() => refresh(true), 1500);
    return () => clearTimeout(timer);
  }, [accounts, status, action, signingIn, refresh]);

  function run(
    next: "signIn",
    request?: Request,
    onConnected?: (status: ClaudeNativeAccountStatus) => void,
  ): void;
  function run(next: "signOut", accountId?: string): void;
  function run(next: "cancel"): void;
  function run(
    next: Action,
    value?: Request | string,
    onConnected?: (status: ClaudeNativeAccountStatus) => void,
  ) {
    if (!api) return;
    if (next === "cancel") {
      if (
        (!localSignIn.current && !signingIn) ||
        operation.current === "cancel"
      )
        return;
    } else if (
      operation.current ||
      signingIn ||
      (list && (loading || listError))
    )
      return;

    let start: () => Promise<ClaudeNativeAccountStatus>;
    if (next === "signIn") {
      const signIn = api.signInClaudeNativeAccount;
      if (!signIn) return;
      start = () => (typeof value === "object" ? signIn(value) : signIn());
    } else if (next === "signOut") {
      const signOut = api.signOutClaudeNativeAccount;
      if (!signOut) return;
      start = () => (typeof value === "string" ? signOut(value) : signOut());
    } else {
      const cancel = api.cancelClaudeNativeAccountSignIn;
      if (!cancel) return;
      // A new account has not returned an ID yet. No ID cancels the one
      // active browser attempt; reconnecting an existing account is targeted.
      const accountId = localSignIn.current
        ? localSignIn.current.accountId
        : listedSignIn;
      start = () => (accountId ? cancel(accountId) : cancel());
    }
    if (next === "signIn") {
      localSignIn.current = {
        accountId: typeof value === "object" ? value.accountId : undefined,
      };
      if (!list) setStatus({ state: "signing-in" });
    }
    operation.current = next;
    const id = ++revision.current;
    setAction(next);
    setError(undefined);
    const current = () => alive.current && revision.current === id;
    void start()
      .then(
        (result) => {
          if (!current()) return;
          if (!list) setStatus(result);
          else if (
            next === "signOut" &&
            typeof value === "string" &&
            result.state === "signed-out"
          ) {
            // A confirmed sign-out is already authoritative. Don't keep
            // showing the previous account email if reloading the list fails.
            setAccounts((rows) =>
              rows.map((row) =>
                row.id === value ? { id: row.id, state: "signed-out" } : row,
              ),
            );
          } else if (next === "signIn" && result.state !== "connected")
            setError("signIn");
          else if (next === "signOut" && result.state !== "signed-out")
            setError("action");
          if (next === "signIn" && result.state === "connected")
            onConnected?.(result);
          if (result.state === "connected" || result.state === "signed-out")
            window.dispatchEvent(new Event("goga-assistant-connections"));
        },
        () => {
          if (!current()) return;
          if (!list && next === "signIn") setStatus({ state: "failed" });
          else setError(next === "signIn" ? "signIn" : "action");
        },
      )
      .finally(() => {
        if (!current()) return;
        operation.current = undefined;
        localSignIn.current = undefined;
        setAction(undefined);
        if (list) refresh();
      });
  }

  return {
    available: !!inspect || !!list,
    multiple: !!list,
    status,
    accounts,
    loading,
    listError,
    action,
    signingIn,
    error,
    refresh,
    run,
  };
}

export function claudeAccountConnectAction(
  account: ReturnType<typeof useClaudeNativeAccount>,
  api: AssistantAPI,
  busy: boolean,
  onConnected?: (status: ClaudeNativeAccountStatus) => void,
): AccountConnectAction | undefined {
  const state = account.status?.state;
  if (
    !account.available ||
    !api.signInClaudeNativeAccount ||
    state === "unsupported" ||
    state === "runtime-required" ||
    account.signingIn ||
    (!account.multiple && state !== "signed-out" && state !== "failed")
  )
    return;
  return {
    label: t(
      account.multiple
        ? "assistant.claudeNativeAddAccount"
        : "assistant.claudeNativeSignIn",
    ),
    disabled:
      busy ||
      !!account.action ||
      account.loading ||
      account.listError ||
      (!account.status && !!api.claudeNativeAccountStatus),
    onConnect: () =>
      account.run(
        "signIn",
        account.multiple ? { add: true } : undefined,
        onConnected,
      ),
  };
}

export function ClaudeNativeAccountCard({
  account,
  busy,
  api,
  showInstaller,
  connections = [],
}: {
  account: ReturnType<typeof useClaudeNativeAccount>;
  busy: boolean;
  api: AssistantAPI;
  showInstaller: boolean;
  connections?: readonly AssistantConnection[];
}) {
  const managed = useAccountPicker();
  const connect = claudeAccountConnectAction(account, api, busy);
  const [confirmSignOut, setConfirmSignOut] = useState<string>();
  const {
    status,
    action,
    error,
    refresh,
    run,
    accounts,
    multiple,
    signingIn,
    loading,
    listError,
  } = account;
  const state = status?.state;
  const ready = state !== "runtime-required" && state !== "unsupported";
  const disabled =
    busy ||
    signingIn ||
    !!action ||
    loading ||
    listError ||
    (!status && !!api.claudeNativeAccountStatus);
  const rows = multiple
    ? accounts
    : status?.state === "connected"
      ? [{ id: LEGACY_CLAUDE_ACCOUNT_ID, ...status }]
      : [];
  if (
    managed &&
    multiple &&
    ready &&
    !rows.length &&
    !signingIn &&
    !loading &&
    !listError &&
    !error &&
    state !== "failed" &&
    (!api.claudeNativeAccountStatus || !!state)
  )
    return null;
  return (
    <AssistantAccountSection
      provider="claude"
      title={t(
        multiple
          ? "assistant.claudeNativeAccounts"
          : "assistant.modeClaudeAccount",
      )}
      actions={
        signingIn ? (
          <>
            <span role="status">{t("assistant.claudeNativeWaiting")}</span>
            {api.cancelClaudeNativeAccountSignIn && (
              <button
                type="button"
                disabled={action === "cancel"}
                onClick={() => run("cancel")}
              >
                {t("assistant.claudeNativeCancel")}
              </button>
            )}
          </>
        ) : !managed && connect ? (
          <button
            type="button"
            disabled={connect.disabled}
            onClick={() => {
              setConfirmSignOut(undefined);
              connect.onConnect();
            }}
          >
            {connect.label}
          </button>
        ) : undefined
      }
    >
      {(!ready ||
        (multiple && state === "failed" && !rows.length) ||
        (!multiple && state !== "connected" && !signingIn)) && (
        <p
          className="assistant-connection-status"
          role={state === "failed" ? "alert" : "status"}
          data-kind={state === "failed" ? "attention" : undefined}
        >
          {claudeNativeStatusText(status)}
        </p>
      )}
      {multiple && loading && !listError && !signingIn && (
        <p className="assistant-connection-status" role="status">
          {t("assistant.claudeNativeAccountsLoading")}
        </p>
      )}
      {multiple && listError && (
        <div className="assistant-connection-actions">
          <p className="error" role="alert">
            {t("assistant.claudeNativeAccountsFailed")}
          </p>
          <button
            type="button"
            disabled={loading || !!action}
            onClick={() => refresh()}
          >
            {t("assistant.chatGPTRefreshAccounts")}
          </button>
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {t(
            error === "signIn"
              ? "assistant.claudeNativeFailed"
              : "assistant.claudeNativeActionFailed",
          )}
        </p>
      )}
      {state === "runtime-required" && showInstaller && (
        <RuntimeImport onInstalled={() => refresh()} offerReinstall />
      )}
      {rows.length > 0 && (
        <ul className="assistant-account-list">
          {rows.map((row, index) => {
            const displayName = claudeNativeAccountDisplayName(row, index);
            const links = connections
              .filter(
                (c) =>
                  c.auth === "claude-account" &&
                  (c.claudeNativeAccountId ?? LEGACY_CLAUDE_ACCOUNT_ID) ===
                    row.id,
              )
              .map((c) => c.name);
            const confirming =
              confirmSignOut === row.id && row.state === "connected";
            const canReconnect =
              row.state === "signed-out" || row.state === "failed";
            return (
              <AssistantAccountRow
                key={row.id}
                label={displayName}
                connections={links}
                connected={row.state === "connected"}
                status={
                  <span role="status">{claudeNativeStatusText(row)}</span>
                }
                actions={
                  row.state === "connected" &&
                  api.signOutClaudeNativeAccount &&
                  !confirming ? (
                    <button
                      type="button"
                      className="quiet"
                      disabled={disabled}
                      onClick={() => setConfirmSignOut(row.id)}
                    >
                      {t(
                        multiple
                          ? "assistant.chatGPTSignOutOpen"
                          : "assistant.claudeNativeSignOutOpen",
                      )}
                    </button>
                  ) : multiple &&
                    ready &&
                    canReconnect &&
                    api.signInClaudeNativeAccount ? (
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        setConfirmSignOut(undefined);
                        run("signIn", { accountId: row.id });
                      }}
                    >
                      {t("assistant.chatGPTReauthorize")}
                    </button>
                  ) : undefined
                }
              >
                {confirming && (
                  <AccountSignOutDialog
                    label={displayName}
                    scope={t(
                      multiple
                        ? "assistant.claudeNativeSignOutAccountConfirm"
                        : "assistant.claudeNativeSignOutConfirm",
                      { name: displayName },
                    )}
                    links={links}
                    busy={disabled}
                    confirm={t(
                      multiple
                        ? "assistant.chatGPTSignOut"
                        : "assistant.claudeNativeSignOut",
                    )}
                    onClose={() => setConfirmSignOut(undefined)}
                    onConfirm={() => {
                      setConfirmSignOut(undefined);
                      run("signOut", multiple ? row.id : undefined);
                    }}
                  />
                )}
              </AssistantAccountRow>
            );
          })}
        </ul>
      )}
    </AssistantAccountSection>
  );
}
