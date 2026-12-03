import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { getLocale, t } from "../../shared/i18n";
import {
  ASSISTANT_CODEX_REASONING_EFFORTS,
  type AssistantChatGPTModel,
  type AssistantCodexReasoningEffort,
} from "../../shared/assistant";

// Registration, OAuth, and inference are separate. No credential from a Codex
// CLI, browser profile, process environment, or renderer is accepted here.
// https://developers.openai.com/siwc/token-sharing-open-source/sign-in
const issuer = "https://auth.openai.com",
  authUrl = issuer + "/api/accounts/authorize",
  tokenUrl = issuer + "/api/accounts/oauth/token",
  discoveryUrl = issuer + "/.well-known/openid-configuration",
  jwksUrl = issuer + "/.well-known/jwks.json",
  resource = "https://api.openai.com/v1",
  callbackPath = "/auth/callback",
  dynamicClient = "dynamic_agent_client",
  planScope = "chatgpt.tokens.use.direct",
  invokeScope = "resource.invoke",
  scopes =
    "openid email profile offline_access " + invokeScope + " " + planScope;
export const chatGPTAgentIdentity = "goga-desktop";

export interface ChatGPTAccount {
  id: string;
  email?: string;
  connected: boolean;
  planPermission: boolean;
}
export type ChatGPTModel = AssistantChatGPTModel;

// The account catalog does not guarantee reasoning metadata. For exact IDs only,
// fall back to confirmed levels from OpenAI's deployment guide or the pinned
// Codex 0.159.3 catalog; never infer capabilities from a model name prefix.
// https://developers.openai.com/api/docs/guides/deployment-checklist
const mainReasoning = ["low", "medium", "high", "xhigh", "max"] as const;
const knownReasoning = new Map<string, readonly AssistantCodexReasoningEffort[]>([
  ...[
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "gpt-6.1-terra",
    "gpt-6.1-sol",
    "gpt-6-astra",
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
  ].map((id) => [id, mainReasoning] as const),
  ["gpt-5.5", ["low", "medium", "high", "xhigh"]],
]);
const reasoningLevelsShape = z.array(z.unknown()).max(32);
const reasoningEntry = z.object({
  effort: z.enum(ASSISTANT_CODEX_REASONING_EFFORTS),
});
function usableContextWindow(size: unknown, percent: unknown): number | undefined {
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return;
  if (percent === undefined) return size;
  if (typeof percent !== "number" || !Number.isInteger(percent) || percent <= 0 || percent > 100) return;
  return Math.floor(size / 100) * percent + Math.floor((size % 100) * percent / 100) || undefined;
}

function modelReasoningEfforts(id: string, metadata: unknown) {
  if (metadata === undefined) return knownReasoning.get(id);
  const parsed = reasoningLevelsShape.safeParse(metadata);
  if (!parsed.success) return;
  const supported = new Set(
    parsed.data.flatMap((entry) => {
      const input = reasoningEntry.safeParse(entry);
      return input.success ? [input.data.effort] : [];
    }),
  );
  // Levels that introduce a different execution mode (e.g. ultra) are not in
  // the allowlist. An explicit catalog never gets choices added by a fallback.
  const choices = ASSISTANT_CODEX_REASONING_EFFORTS.filter((effort) =>
    supported.has(effort),
  );
  return choices.length ? choices : undefined;
}
type ErrorCode =
  | "cancelled"
  | "busy"
  | "denied"
  | "incomplete"
  | "invalidIdentity"
  | "notAuthorized"
  | "reauth"
  | "network"
  | "refreshResponse"
  | "modelCatalog"
  | "unavailable"
  | "invalidClient";
export class ChatGPTSignInError extends Error {
  constructor(readonly code: ErrorCode) {
    super(t(`assistantHost.siwc.${code}`));
    this.name = "ChatGPTSignInError";
  }
}
/** The endpoint accepted the refresh, but its replacement could not be
 * decoded. In contrast, an explicit HTTP authorization rejection is final for
 * this attempt and must not use the old access token as a fallback. */
class UnreadableRefresh extends ChatGPTSignInError {
  constructor() { super("refreshResponse"); }
}
const error = (code: ErrorCode) => new ChatGPTSignInError(code),
  fail = (code: ErrorCode): never => {
    throw error(code);
  };

interface ChatGPTStorage {
  load(): Promise<string | null>;
  save(value: string): Promise<void>;
}
interface ChatGPTOptions {
  storage: ChatGPTStorage;
  openBrowser: (url: string) => Promise<void>;
  hostId?: () => Promise<string>;
  fetch?: typeof fetch;
  now?: () => number;
}
const uuid = z.uuid();
const opaque = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[!-~]+$/);
const jwt = z
  .string()
  .max(48_000)
  .regex(/^[\w-]+\.[\w-]+\.[\w-]+$/);
const issuedId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{4,256}$/)
  .refine((value) => value !== dynamicClient);
const subject = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[!-~]+$/);
const safeLabel = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((value) => !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value));
const token = z
  .string()
  .min(1)
  .max(48_000)
  .regex(/^[\w.~+/=-]+$/);
const scopeList = z.array(z.string().regex(/^[\w.:-]{1,128}$/)).max(64);
const credentials = z
  .object({
    idToken: jwt,
    access: token.optional(),
    refresh: token.optional(),
    expires: z.number().int().nonnegative(),
    notBeforeRefresh: z.number().int().nonnegative().optional(),
  })
  .strict();
const registration = z
  .object({
    id: uuid,
    clientId: issuedId,
    subject,
    email: safeLabel.optional(),
    scopes: scopeList,
    credentials: credentials.optional(),
  })
  .strict();
const stateSchema = z
  .object({
    version: z.literal(1),
    hostId: z.string().regex(/^urn:uuid:[a-f0-9-]{36}$/i),
    accounts: z.array(registration).max(32),
  })
  .strict();
type Registration = z.infer<typeof registration>;
type State = z.infer<typeof stateSchema>;
type Credentials = z.infer<typeof credentials>;
const returnedTokens = z.object({
  id_token: jwt.optional(),
  access_token: token.optional(),
  refresh_token: token.optional(),
  token_type: z
    .string()
    .regex(/^bearer$/i)
    .optional(),
  expires_in: z.number().int().positive().max(86_400).optional(),
  earliest_refresh_at: z.union([z.number(), z.string()]).optional(),
  scope: z.string().max(4096).optional(),
});
const idClaims = z.object({
  iss: z.literal(issuer),
  sub: subject,
  aud: z.union([issuedId, z.array(issuedId).min(1).max(8)]),
  azp: issuedId.optional(),
  exp: z.number().int().positive(),
  iat: z.number().int().positive(),
  nbf: z.number().int().positive().optional(),
  nonce: opaque(512).optional(),
  at_hash: opaque(128).optional(),
  email: z.unknown().optional(),
  email_verified: z.unknown().optional(),
});
type Identity = z.infer<typeof idClaims>;
const keyHeader = z
  .object({
    alg: z.literal("RS256"),
    kid: opaque(256),
    typ: z.literal("JWT").optional(),
  })
  .strict();
const rsaKey = z.object({
  kty: z.literal("RSA"),
  kid: opaque(256),
  n: z
    .string()
    .min(342)
    .max(1400)
    .regex(/^[\w-]+$/),
  e: z
    .string()
    .min(2)
    .max(8)
    .regex(/^[\w-]+$/),
  use: z.literal("sig").optional(),
  alg: z.literal("RS256").optional(),
  key_ops: z.tuple([z.literal("verify")]).optional(),
});
function hasPlan(scopes: string[]) {
  return scopes.includes(planScope) && scopes.includes(invokeScope);
}
function summary(p: Registration): ChatGPTAccount {
  return {
    id: p.id,
    ...(p.email ? { email: p.email } : {}),
    connected: !!p.credentials,
    planPermission: hasPlan(p.scopes),
  };
}
function sameSecret(a: string, b: string) {
  const aa = Buffer.from(a),
    bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
function jsonSegment(value: string): unknown {
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) throw error("invalidIdentity");
  return JSON.parse(decoded.toString("utf8"));
}
async function boundedJSON(
  response: Response,
  limit = 128 * 1024,
  decode = (bytes: Buffer) => bytes.toString("utf8"),
): Promise<unknown> {
  if (!response.body) throw error("incomplete");
  const reader = response.body.getReader();
  try {
    let size = 0;
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw error("incomplete");
      chunks.push(value);
    }
    return JSON.parse(decode(Buffer.concat(chunks, size)));
  } catch {
    await reader.cancel().catch(() => {});
    throw error("incomplete");
  } finally {
    reader.releaseLock();
  }
}

function loopback(
  state: string,
  resolveCallback: (params: URLSearchParams, response: ServerResponse) => void,
) {
  const html = (res: ServerResponse, status: number, message: string) => {
    const language = getLocale() === "ru" ? "ru" : "en";
    const text = message
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      Connection: "close",
    });
    res.end(
      `<!doctype html><html lang="${language}"><meta charset="utf-8"><title>Goga Desktop</title><p>${text}</p></html>`,
    );
  };
  let consumed = false;
  const deny = (res: ServerResponse) =>
    html(res, 400, t("assistantHost.siwc.callbackFailed"));
  const done = (res: ServerResponse) =>
    html(res, 200, t("assistantHost.siwc.callbackDone"));
  const server = createServer(
    { maxHeaderSize: 24_576, requestTimeout: 12_000, headersTimeout: 8_000 },
    (req, res) => {
      try {
        const address = server.address(),
          target = req.url ?? "";
        if (
          !address ||
          typeof address === "string" ||
          req.method !== "GET" ||
          req.headers.host !== "127.0.0.1:" + address.port ||
          !target.startsWith(callbackPath + "?") ||
          target.length > 16_384
        )
          return deny(res);
        const params = new URLSearchParams(
          target.slice(callbackPath.length + 1),
        );
        if (
          consumed ||
          params.getAll("state").length !== 1 ||
          !sameSecret(params.get("state")!, state)
        )
          return deny(res);
        consumed = true;
        resolveCallback(params, res);
      } catch {
        deny(res);
      }
    },
  );
  server.maxConnections = 12;
  const close = () => {
    server.close();
    // Close idle sockets; let an already accepted callback receive its static page.
    server.closeIdleConnections();
  };
  const start = new Promise<string>((resolve, reject) => {
    server.once("error", () => reject(error("unavailable")));
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const a = server.address();
      if (!a || typeof a === "string") reject(error("unavailable"));
      else resolve("http://127.0.0.1:" + a.port + callbackPath);
    });
  });
  return { start, close, deny, done };
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => {});
    return Promise.reject(error("cancelled"));
  }
  return new Promise((resolve, reject) => {
    const stop = () => reject(error("cancelled"));
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", stop);
    });
  });
}
const noRefresh = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);
const reauthError = Symbol("refresh credential invalid");
// One user turn may read the models and then obtain its own bearer. Do not
// start another opportunistic refresh immediately after handing out a still-
// valid bearer, especially when a previous rotation response may have been lost.
const earlyRefreshRetryMs = 15_000;


export class ChatGPTSignIn {
  readonly #network: typeof fetch;
  readonly #now: () => number;
  readonly #options: ChatGPTOptions;
  readonly #shutdown = new AbortController();
  #initial?: Promise<State>;
  #tail: Promise<unknown> = Promise.resolve();
  #attempt?: AbortController;
  #attemptAccount?: string;
  #keys?: { until: number; list: unknown[] };
  #renew = new Map<string, Promise<string>>();
  #earlyRefresh = new Map<string, { credentials: Credentials; until: number }>();
  #revoking = new Map<string, Promise<{ remoteRevoked: boolean }>>();
  #blocked = new Set<string>();
  constructor(options: ChatGPTOptions) {
    this.#options = options;
    this.#network = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
  }
  async #state() {
    if (this.#shutdown.signal.aborted) fail("unavailable");
    if (this.#initial) return this.#initial;
    const opened = (async () => {
      try {
        const raw = await this.#options.storage.load();
        const state: State =
          raw === null
            ? {
                version: 1,
                hostId: z
                  .string()
                  .regex(/^urn:uuid:[a-f0-9-]{36}$/i)
                  .parse(
                    await (this.#options.hostId?.() ??
                      Promise.resolve("urn:uuid:" + randomUUID())),
                  ),
                accounts: [],
              }
            : stateSchema.parse(JSON.parse(raw));
        if (
          new Set(state.accounts.map((a) => a.id)).size !==
            state.accounts.length ||
          new Set(state.accounts.map((a) => a.clientId)).size !==
            state.accounts.length
        )
          fail("unavailable");
        // Keep an absent catalog absent. Only a real account mutation
        // needs to persist encrypted state.
        return state;
      } catch {
        return fail("unavailable");
      }
    })();
    this.#initial = opened;
    void opened.catch(() => {
      if (this.#initial === opened) this.#initial = undefined;
    });
    return opened;
  }
  #mutate<T>(
    change: (prev: State) => { next: State; value: T },
    beforeWrite?: AbortSignal,
  ) {
    const result = this.#tail.then(async () => {
      const state = await this.#state();
      const { next, value } = change(state);
      if (beforeWrite?.aborted || this.#shutdown.signal.aborted)
        fail("cancelled");
      if (next !== state) {
        try {
          await this.#options.storage.save(JSON.stringify(next));
        } catch {
          fail("unavailable");
        }
        this.#initial = Promise.resolve(next);
      }
      return value;
    });
    this.#tail = result.catch(() => {});
    return result;
  }
  async #request(url: string, init: RequestInit, signal: AbortSignal) {
    try {
      return await this.#network(url, {
        ...init,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([
          signal,
          this.#shutdown.signal,
          AbortSignal.timeout(15_000),
        ]),
      });
    } catch {
      return fail(
        signal.aborted || this.#shutdown.signal.aborted
          ? "cancelled"
          : "network",
      );
    }
  }
  #form(values: Record<string, string>): RequestInit {
    return {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": chatGPTAgentIdentity,
      },
      body: new URLSearchParams(values),
    };
  }
  async #publicKeys(signal: AbortSignal, reload = false) {
    if (!reload && this.#keys && this.#now() < this.#keys.until)
      return this.#keys.list;
    const response = await this.#request(jwksUrl, {}, signal);
    if (!response.ok) fail("network");
    const result = z
      .object({ keys: z.array(z.unknown()).max(48) })
      .safeParse(await boundedJSON(response));
    if (!result.success) return fail("invalidIdentity");
    this.#keys = { until: this.#now() + 300_000, list: result.data.keys };
    return result.data.keys;
  }
  async #identity(
    raw: string,
    clientId: string,
    signal: AbortSignal,
    bindings: { nonce?: string; validateNonce: boolean; access?: string },
  ): Promise<Identity> {
    const [h, p, s] = raw.split(".");
    let claims: Identity;
    let header;
    try {
      header = keyHeader.parse(jsonSegment(h));
      claims = idClaims.parse(jsonSegment(p));
    } catch {
      return fail("invalidIdentity");
    }
    const select = (keys: unknown[]) =>
      keys.flatMap((candidate) => {
        const parsed = rsaKey.safeParse(candidate);
        return parsed.success && parsed.data.kid === header.kid
          ? [parsed.data]
          : [];
      });
    const hadCache = !!this.#keys && this.#keys.until > this.#now();
    let matching = select(await this.#publicKeys(signal));
    if (hadCache && matching.length === 0)
      matching = select(await this.#publicKeys(signal, true));
    if (matching.length !== 1) fail("invalidIdentity");
    const { kty, n, e } = matching[0];
    try {
      const key = createPublicKey({ key: { kty, n, e }, format: "jwk" });
      const sig = Buffer.from(s, "base64url");
      if (
        sig.toString("base64url") !== s ||
        !verify("RSA-SHA256", Buffer.from(h + "." + p), key, sig)
      )
        fail("invalidIdentity");
    } catch {
      fail("invalidIdentity");
    }
    const now = this.#now() / 1000,
      aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (
      !aud.includes(clientId) ||
      (aud.length > 1 && claims.azp !== clientId) ||
      (claims.azp && claims.azp !== clientId) ||
      claims.exp <= now - 5 ||
      claims.exp <= claims.iat ||
      claims.iat > now + 5 ||
      (claims.nbf !== undefined && claims.nbf > now + 5) ||
      (bindings.validateNonce &&
        (!claims.nonce ||
          !bindings.nonce ||
          !sameSecret(claims.nonce, bindings.nonce))) ||
      (claims.at_hash &&
        bindings.access &&
        !sameSecret(
          claims.at_hash,
          createHash("sha256")
            .update(bindings.access)
            .digest()
            .subarray(0, 16)
            .toString("base64url"),
        ))
    )
      fail("invalidIdentity");
    return claims;
  }
  async #tokens(values: Record<string, string>, signal: AbortSignal) {
    const response = await this.#request(tokenUrl, this.#form(values), signal);
    if (!response.ok) {
      // A proxy or a temporary service failure cannot authoritatively revoke
      // a grant, even if it relays a body containing an OAuth-shaped error.
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        await response.body?.cancel().catch(() => {});
        return fail("network");
      }
      const refresh = values.grant_type === "refresh_token";
      const data = await boundedJSON(response).catch(() => null);
      const auth = z.object({
        error: z.union([z.string(), z.object({ code: z.string() })]),
      }).safeParse(data);
      if (response.status >= 400 && response.status < 500 && auth.success) {
        const code = typeof auth.data.error === "string" ? auth.data.error : auth.data.error.code;
        if (code === "invalid_client") return fail("invalidClient");
        if (refresh && noRefresh.has(code)) throw reauthError;
      }
      return fail(refresh ? "refreshResponse" : "incomplete");
    }
    const result = returnedTokens.safeParse(await boundedJSON(response));
    if (!result.success) return fail("incomplete");
    return result.data;
  }
  #credentialData(
    data: z.infer<typeof returnedTokens>,
    idToken: string,
    required: boolean,
  ): Credentials {
    const realAccess = data.token_type && data.access_token && data.expires_in;
    if (required && !realAccess) fail("incomplete");
    const earliest = data.earliest_refresh_at;
    const parsed =
      typeof earliest === "number"
        ? earliest * 1000
        : earliest && /^[0-9]+$/.test(earliest)
          ? Number(earliest) * 1000
          : typeof earliest === "string"
            ? Date.parse(earliest)
            : NaN;
    return {
      idToken,
      ...(realAccess ? { access: data.access_token } : {}),
      ...(data.refresh_token ? { refresh: data.refresh_token } : {}),
      expires: realAccess ? this.#now() + data.expires_in! * 1000 : this.#now(),
      ...(Number.isSafeInteger(parsed) && parsed > 0
        ? { notBeforeRefresh: parsed }
        : {}),
    };
  }

  async signIn(
    id?: string,
    requestSignal?: AbortSignal,
  ): Promise<ChatGPTAccount> {
    if (this.#attempt) fail("busy");
    if (id && !uuid.safeParse(id).success) fail("invalidIdentity");
    const own = new AbortController();
    this.#attempt = own;
    this.#attemptAccount = id;
    const signal = AbortSignal.any([
      own.signal,
      this.#shutdown.signal,
      AbortSignal.timeout(300_000),
      ...(requestSignal ? [requestSignal] : []),
    ]);
    let response: ServerResponse | undefined;
    let server: ReturnType<typeof loopback> | undefined;
    try {
      await this.#tail;
      let state = await this.#state();
      let previous = id ? state.accounts.find((a) => a.id === id) : undefined;
      if (id && !previous) fail("reauth");
      if (id && (this.#renew.has(id) || this.#revoking.has(id))) {
        await abortable(
          Promise.allSettled([this.#renew.get(id), this.#revoking.get(id)]),
          signal,
        );
        state = await this.#state();
        previous = state.accounts.find((a) => a.id === id);
        if (!previous) fail("reauth");
      }
      if (!id && state.accounts.length >= 32) fail("unavailable");
      if (signal.aborted) fail("cancelled");
      const csrf = randomBytes(32).toString("base64url"),
        nonce = randomBytes(32).toString("base64url"),
        verifier = randomBytes(32).toString("base64url");
      let receive!: (p: URLSearchParams) => void;
      const callback = new Promise<URLSearchParams>((resolve) => {
        receive = resolve;
      });
      server = loopback(csrf, (params, res) => {
        response = res;
        receive(params);
      });
      const redirect = await abortable(server.start, signal);
      const url = new URL(authUrl);
      url.search = new URLSearchParams({
        client_id: previous?.clientId ?? dynamicClient,
        ext_agent_host_id: state.hostId,
        response_type: "code",
        redirect_uri: redirect,
        scope: scopes,
        resource,
        state: csrf,
        nonce,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        ...(!previous ? { agent_name_hint: chatGPTAgentIdentity } : {}),
        ...(previous?.credentials?.idToken
          ? { id_token_hint: previous.credentials.idToken }
          : {}),
        ...(previous?.email ? { login_hint: previous.email } : {}),
        ...(previous && !hasPlan(previous.scopes) ? { prompt: "consent" } : {}),
      }).toString();
      await abortable(
        Promise.resolve(this.#options.openBrowser(url.href)),
        signal,
      ).catch((e) => {
        throw e instanceof ChatGPTSignInError ? e : error("unavailable");
      });
      const params = await abortable(callback, signal);
      if (
        ["error", "code", "client_id", "iss"].some(
          (key) => params.getAll(key).length > 1,
        )
      )
        fail("incomplete");
      if (params.has("iss") && params.get("iss") !== issuer)
        fail("invalidIdentity");
      if (params.has("error"))
        fail(params.get("error") === "access_denied" ? "denied" : "incomplete");
      const claimedClient = params.get("client_id");
      if (
        previous &&
        claimedClient !== null &&
        claimedClient !== previous.clientId
      )
        fail("invalidIdentity");
      const select = issuedId.safeParse(previous?.clientId ?? claimedClient);
      const code = opaque(4096).safeParse(params.get("code"));
      if (!select.success || !code.success) return fail("incomplete");
      const clientId = select.data;
      const data = await this.#tokens(
        {
          grant_type: "authorization_code",
          client_id: clientId,
          code: code.data,
          code_verifier: verifier,
          redirect_uri: redirect,
          resource,
        },
        signal,
      );
      const signed = data.id_token ?? fail("invalidIdentity");
      const identity = await this.#identity(signed, clientId, signal, {
        nonce,
        validateNonce: true,
        access: data.access_token,
      });
      if (previous && identity.sub !== previous.subject)
        fail("invalidIdentity");
      const granted = scopeList.safeParse(
        (data.scope ?? "").split(/ +/).filter(Boolean),
      );
      if (!granted.success) return fail("incomplete");
      if (
        hasPlan(granted.data) &&
        granted.data.includes("offline_access") &&
        !data.refresh_token
      )
        return fail("incomplete");
      const email = safeLabel.safeParse(identity.email);
      const updated: Registration = {
        id: previous?.id ?? randomUUID(),
        clientId,
        subject: identity.sub,
        ...(identity.email_verified === true && email.success
          ? { email: email.data }
          : {}),
        scopes: granted.data,
        credentials: this.#credentialData(data, signed, hasPlan(granted.data)),
      };
      return await this.#mutate((latest) => {
        const match = latest.accounts.find(
          (a) => a.clientId === clientId || a.id === updated.id,
        );
        if (
          (previous && match !== previous) ||
          (!previous && (match || latest.accounts.length >= 32))
        )
          return fail("invalidIdentity");
        return {
          next: {
            ...latest,
            accounts: latest.accounts
              .filter((a) => a !== match)
              .concat(updated),
          },
          value: summary(updated),
        };
      }, signal).then((result) => {
        this.#blocked.delete(result.id);
        if (response) server?.done(response);
        return result;
      });
    } catch (e) {
      if (response) server?.deny(response);
      throw e instanceof ChatGPTSignInError ? e : error("unavailable");
    } finally {
      server?.close();
      this.#attempt = undefined;
      this.#attemptAccount = undefined;
    }
  }
  cancel() {
    this.#attempt?.abort();
  }
  close() {
    this.#shutdown.abort();
    this.#initial = undefined;
    this.#keys = undefined;
    this.#renew.clear();
    this.#earlyRefresh.clear();
    this.#revoking.clear();
    this.#blocked.clear();
  }

  async list() {
    await this.#tail;
    return (await this.#state()).accounts.map((p) => ({
      ...summary(p),
      ...(this.#blocked.has(p.id) ? { connected: false } : {}),
    }));
  }
  async accessToken(id: string, requestSignal?: AbortSignal): Promise<string> {
    if (requestSignal?.aborted) return fail("cancelled");
    if (this.#revoking.has(id) || this.#attemptAccount === id)
      return fail("busy");
    await this.#tail;
    const p = (await this.#state()).accounts.find((a) => a.id === id);
    if (requestSignal?.aborted || this.#shutdown.signal.aborted) return fail("cancelled");
    if (this.#revoking.has(id) || this.#attemptAccount === id) return fail("busy");
    if (!p?.credentials || this.#blocked.has(id)) return fail("reauth");
    if (!hasPlan(p.scopes)) return fail("notAuthorized");
    const previous = p.credentials,
      now = this.#now(),
      early = this.#earlyRefresh.get(id);
    const deferred = early?.credentials === previous && early.until > now;
    if (early && !deferred) this.#earlyRefresh.delete(id);
    if (
      previous.access &&
      previous.expires > now &&
      (previous.expires - now > 60_000 ||
        !previous.refresh ||
        (previous.notBeforeRefresh ?? 0) > now ||
        deferred)
    )
      return previous.access;
    if (!previous.refresh) return fail("reauth");
    if ((previous.notBeforeRefresh ?? 0) > now) return fail("network");
    if (this.#revoking.has(id) || this.#attemptAccount === id)
      return fail("busy");
    const work = this.#renew.get(id) ?? this.#refresh(p, previous);
    if (!this.#renew.has(id)) {
      this.#renew.set(id, work);
      void work.then(
        () => this.#renew.delete(id),
        () => this.#renew.delete(id),
      );
    }
    try {
      return await (requestSignal ? abortable(work, requestSignal) : work);
    } catch (e) {
      if (
        !(e instanceof ChatGPTSignInError) ||
        (e.code !== "network" && !(e instanceof UnreadableRefresh)) ||
        !previous.access
      ) throw e;
      // A failure during preemptive renewal does not invalidate the currently
      // valid access token. Only the exact still-connected registration may
      // use it, and only until its original expiry.
      const current = (await this.#state()).accounts.find((a) => a.id === id);
      const resumed = this.#now();
      if (
        current !== p ||
        previous.expires <= resumed ||
        requestSignal?.aborted ||
        this.#shutdown.signal.aborted ||
        this.#revoking.has(id) ||
        this.#attemptAccount === id ||
        this.#blocked.has(id)
      ) throw e;
      this.#earlyRefresh.set(id, {
        credentials: previous,
        until: Math.min(previous.expires, resumed + earlyRefreshRetryMs),
      });
      return previous.access;
    }
  }
  async #refresh(p: Registration, previous: Credentials) {
    const signal = this.#shutdown.signal;
    try {
      const data = await this.#tokens(
        {
          grant_type: "refresh_token",
          client_id: p.clientId,
          refresh_token: previous.refresh!,
          resource,
        },
        signal,
      );
      if (data.id_token) {
        const originalNonce = idClaims.parse(
          jsonSegment(previous.idToken.split(".")[1]),
        ).nonce;
        const claims = await this.#identity(data.id_token, p.clientId, signal, {
          validateNonce: false,
          access: data.access_token,
        });
        if (
          claims.sub !== p.subject ||
          (claims.nonce && claims.nonce !== originalNonce)
        )
          return fail("invalidIdentity");
      }
      const grant = scopeList.safeParse(
        data.scope === undefined
          ? p.scopes
          : data.scope.split(/ +/).filter(Boolean),
      );
      if (!grant.success) return fail("incomplete");
      const next = this.#credentialData(
        data,
        data.id_token ?? previous.idToken,
        hasPlan(grant.data),
      );
      if (!next.refresh && hasPlan(grant.data)) return fail("incomplete");
      await this.#mutate((snapshot) => {
        if (!snapshot.accounts.includes(p)) return fail("reauth");
        return {
          next: {
            ...snapshot,
            accounts: snapshot.accounts.map((a) =>
              a === p ? { ...p, credentials: next, scopes: grant.data } : a,
            ),
          },
          value: undefined,
        };
      }, signal);
      if (this.#revoking.has(p.id) || this.#attemptAccount === p.id)
        return fail("busy");
      return (hasPlan(grant.data) && next.access) || fail("notAuthorized");
    } catch (e) {
      if (e !== reauthError) {
        if (e instanceof ChatGPTSignInError && e.code === "incomplete")
          throw new UnreadableRefresh();
        throw e instanceof ChatGPTSignInError ? e : error("invalidIdentity");
      }
      await this.#mutate(
        (snapshot) => ({
          next: {
            ...snapshot,
            accounts: snapshot.accounts.map((a) =>
              a === p ? { ...a, credentials: undefined } : a,
            ),
          },
          value: undefined,
        }),
        signal,
      );
      return fail("reauth");
    }
  }
  signOut(id: string) {
    const pending = this.#revoking.get(id);
    if (pending) return pending;
    const work = this.#signOut(id);
    this.#revoking.set(id, work);
    void work.then(
      () => this.#revoking.delete(id),
      () => this.#revoking.delete(id),
    );
    return work;
  }
  async #signOut(id: string): Promise<{ remoteRevoked: boolean }> {
    if (this.#attemptAccount === id) fail("busy");
    await this.#renew.get(id)?.catch(() => {});
    const p = (await this.#state()).accounts.find((a) => a.id === id);
    if (!p?.credentials) return { remoteRevoked: true };
    this.#blocked.add(id);
    this.#earlyRefresh.delete(id);
    const refresh = p.credentials.refresh;
    let remoteRevoked = !refresh;
    if (refresh)
      try {
        const cfg = z
          .object({
            issuer: z.literal(issuer),
            revocation_endpoint: z
              .string()
              .regex(
                /^https:\/\/auth\.openai\.com\/api\/accounts\/oauth\/revoke$/,
              ),
          })
          .parse(
            await boundedJSON(
              await this.#request(discoveryUrl, {}, this.#shutdown.signal),
            ),
          );
        for (let i = 0; i < 2; i++) {
          const result = await this.#request(
            cfg.revocation_endpoint,
            this.#form({
              token: refresh,
              token_type_hint: "refresh_token",
              client_id: p.clientId,
            }),
            this.#shutdown.signal,
          ).catch((e) => {
            if (!(e instanceof ChatGPTSignInError) || e.code !== "network")
              throw e;
            return null;
          });
          await result?.body?.cancel().catch(() => {});
          if (result?.status === 200) {
            remoteRevoked = true;
            break;
          }
          if (result && result.status < 500) break;
          await new Promise((resolve) => setTimeout(resolve, 80));
        }
      } catch {
        /* Local authority must still be erased if remote revocation fails. */
      }
    await this.#mutate((snapshot) => ({
      next: {
        ...snapshot,
        accounts: snapshot.accounts.map((a) =>
          a === p ? { ...p, credentials: undefined } : a,
        ),
      },
      value: undefined,
    }));
    return { remoteRevoked };
  }
  async models(
    id: string,
    requestSignal?: AbortSignal,
  ): Promise<ChatGPTModel[]> {
    const cancelled = requestSignal
      ? AbortSignal.any([requestSignal, this.#shutdown.signal])
      : this.#shutdown.signal;
    const deadline = AbortSignal.timeout(15_000);
    const signal = AbortSignal.any([cancelled, deadline]);
    const read = async () => {
      const access = await this.accessToken(id, signal);
      signal.throwIfAborted();
      try {
        return await this.#readModels(access, signal);
      } catch (e) {
        if (
          signal.aborted ||
          !(e instanceof ChatGPTSignInError) ||
          e.code !== "modelCatalog"
        )
          throw e;
      }
      // The retry applies only to an unreadable catalog, never to sign-in,
      // token refresh, provider authorization failures, or inference.
      await delay(250, undefined, { signal });
      signal.throwIfAborted();
      if (this.#blocked.has(id)) return fail("reauth");
      if (this.#revoking.has(id) || this.#attemptAccount === id)
        return fail("busy");
      return await this.#readModels(access, signal);
    };
    try {
      return await abortable(read(), signal);
    } catch (e) {
      if (cancelled.aborted) return fail("cancelled");
      if (deadline.aborted) return fail("network");
      throw e;
    }
  }
  async #readModels(access: string, signal: AbortSignal) {
    const response = await this.#request(
      resource + "/models",
      {
        headers: {
          Authorization: "Bearer " + access,
          Accept: "application/json",
          "User-Agent": chatGPTAgentIdentity,
        },
      },
      signal,
    );
    if (response.status === 401) return fail("reauth");
    if (response.status === 403) return fail("notAuthorized");
    if (!response.ok) return fail("network");
    const model = z.object({
      slug: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,180}$/),
      display_name: safeLabel,
      visibility: z.literal("list"),
      // Optional metadata is not a reason to hide an otherwise usable model.
      context_window: z.unknown().optional(),
      effective_context_window_percent: z.unknown().optional(),
      supported_reasoning_levels: z.unknown().optional(),
    });
    // Match Fetch's BOM handling without dropping the streaming byte limit.
    const body = await boundedJSON(response, 1024 * 1024, (bytes) =>
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ).catch((e) => {
      if (signal.aborted) throw e;
      return fail("modelCatalog");
    });
    const content = z
      .object({ models: z.array(z.unknown()).max(1024) })
      .safeParse(body);
    if (!content.success) return fail("modelCatalog");
    const seen = new Set<string>();
    return content.data.models.flatMap((record) => {
      const r = model.safeParse(record);
      if (!r.success || seen.has(r.data.slug)) return [];
      seen.add(r.data.slug);
      const contextWindowTokens = usableContextWindow(r.data.context_window, r.data.effective_context_window_percent);
      const reasoningEfforts = modelReasoningEfforts(
        r.data.slug,
        r.data.supported_reasoning_levels,
      );
      return [
        {
          id: r.data.slug,
          name: r.data.display_name,
          ...(contextWindowTokens !== undefined && { contextWindowTokens }),
          ...(reasoningEfforts ? { reasoningEfforts } : {}),
        },
      ];
    });
  }
}
