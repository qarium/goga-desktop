import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";

// One-shot admission for the observed OpenCode 2.4.1 native search wire.
// An HTTPS-aware host transport must pass the original target, method and
// bounded raw body and forward ONLY the request returned here. A CONNECT
// tunnel cannot call this a security boundary: it cannot inspect the body.
const endpoint = "https://mcp.exa.ai/mcp";
const grantLifetimeMs = 30_000;
const maxQueryCharacters = 240;
const maxWireBytes = 2_048;
const validQuery = (query: unknown): query is string =>
  typeof query === "string" &&
  !!query &&
  query.trim() === query &&
  query.length <= maxQueryCharacters &&
  !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(query);

interface ExaNativeWireRequest {
  endpoint: string;
  method: string;
  body: Uint8Array;
}

interface ExaApproval {
  grant: symbol;
  issuedAt: number;
  body: string;
}

export class ExaWireAdmission {
  readonly #pending = new WeakMap<object, ExaApproval>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  // Only call after exact, public-query approval. Both identities are host
  // capabilities: do not accept a session or grant value from the worker.
  issue(session: object, approvedQuery: string): symbol | undefined {
    if (!validQuery(approvedQuery)) return;
    const issuedAt = this.now();
    if (!Number.isFinite(issuedAt)) return;

    const grant = Symbol();
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "web_search_exa",
        arguments: { query: approvedQuery, numResults: 8 },
      },
    });
    this.#pending.set(session, { grant, issuedAt, body });
    return grant;
  }

  revoke(session: object): void {
    this.#pending.delete(session);
  }

  consume(
    session: object,
    grant: symbol | undefined,
    raw: ExaNativeWireRequest,
  ) {
    const approved = this.#pending.get(session);
    if (!approved || approved.grant !== grant) return;
    const age = this.now() - approved.issuedAt;
    if (!Number.isFinite(age) || age < 0 || age >= grantLifetimeMs) {
      this.revoke(session);
      return;
    }
    if (
      raw.method !== "POST" ||
      raw.endpoint !== endpoint ||
      !(raw.body instanceof Uint8Array) ||
      raw.body.byteLength > maxWireBytes ||
      !Buffer.from(approved.body).equals(raw.body)
    )
      return;

    // Consume synchronously before any upstream I/O; no automatic retries.
    this.revoke(session);
    return {
      endpoint,
      method: "POST" as const,
      body: approved.body,
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
    };
  }
}

/** Exact, inspectable text only. The ACP session calls activate after its
 * final owner check; the per-turn signal removes the capability on exit. */
export function prepareOpenCodeExaApproval(
  admission: ExaWireAdmission,
  session: object,
  confirm: (query: string, signal: AbortSignal) => Promise<boolean>,
) {
  let grant: symbol | undefined;
  let removeCloseListener: (() => void) | undefined;
  function revoke() {
    removeCloseListener?.();
    removeCloseListener = undefined;
    grant = undefined;
    admission.revoke(session);
  }
  return {
    getGrant: () => grant,
    revoke,
    async approve(request: RequestPermissionRequest, signal: AbortSignal) {
      const call = request.toolCall;
      const raw = call.rawInput;
      if (
        signal.aborted ||
        call.kind !== "other" ||
        !raw ||
        typeof raw !== "object" ||
        Array.isArray(raw) ||
        Object.keys(raw).length !== 1 ||
        !Object.hasOwn(raw, "query")
      )
        return false as const;
      const query = (raw as { query: unknown }).query;
      if (
        !validQuery(query) ||
        !(await confirm(query, signal)) ||
        signal.aborted
      )
        return false as const;
      return {
        activate() {
          if (signal.aborted) throw Error("Exa approval cancelled");
          revoke();
          grant = admission.issue(session, query);
          if (!grant) throw Error("Exa approval unavailable");
          signal.addEventListener("abort", revoke, { once: true });
          removeCloseListener = () =>
            signal.removeEventListener("abort", revoke);
        },
      };
    },
  };
}
