import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { ChatGPTSignIn } from "../src/host/assistant/siwc";

const AUTH = "https://auth.openai.com";
const API = "https://api.openai.com/v1";
const CLIENT = "oaiapp_fixture";
const scopes =
  "openid email profile offline_access resource.invoke chatgpt.tokens.use.direct";
const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const jwk = {
  ...publicKey.export({ format: "jwk" }),
  kid: "fixture",
  alg: "RS256",
  use: "sig",
};
const stamp = 1_790_000_000;
function jwt(payload: Record<string, unknown>, key = privateKey) {
  const h = Buffer.from(
    JSON.stringify({ kid: "fixture", alg: "RS256" }),
  ).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return (
    h +
    "." +
    p +
    "." +
    sign("RSA-SHA256", Buffer.from(h + "." + p), key).toString("base64url")
  );
}
const fetchLoopback = fetch;
function setup(initial: string | null = null) {
  const fx = {
    raw: initial,
    now: stamp * 1000,
    subject: "synthetic-user",
    issued: CLIENT,
    granted: scopes,
    refreshStatus: 200,
    refreshResponses: [] as (() => Response)[],
    revokeStatus: 200,
    browserUrl: "",
    wrongNonce: false,
    stopAfterBadCallback: false,
    denyConsent: false,
    wrongAudience: false,
    wrongAccessHash: false,
    tamperToken: false,
    calls: [] as { url: string; init?: RequestInit }[],
    callbackStatus: [] as number[],
    catalogResponses: [] as (() => Response)[],
    responseWork: Promise.resolve(),
  };
  const exchange = () => {
    const u = new URL(fx.browserUrl);
    const id = jwt({
      iss: AUTH,
      sub: fx.subject,
      aud: [fx.wrongAudience ? "oaiapp_someone_else" : fx.issued],
      ...(fx.wrongAccessHash ? { at_hash: "invalid-binding" } : {}),
      nonce: fx.wrongNonce ? "foreign-nonce" : u.searchParams.get("nonce"),
      exp: Math.floor(fx.now / 1000) + 120,
      iat: Math.floor(fx.now / 1000),
      email: "fixture@example.invalid",
      email_verified: true,
    });
    return Response.json({
      access_token: "synthetic-access",
      refresh_token: "synthetic-refresh",
      id_token: fx.tamperToken ? id.slice(0, -10) + "0123456789" : id,
      token_type: "Bearer",
      expires_in: 120,
      scope: fx.granted,
    });
  };
  const client = new ChatGPTSignIn({
    storage: {
      async load() {
        return fx.raw;
      },
      async save(raw) {
        fx.raw = raw;
      },
    },
    openBrowser: async (url) => {
      fx.browserUrl = url;
      fx.responseWork = (async () => {
        const auth = new URL(url);
        const callback = new URL(auth.searchParams.get("redirect_uri")!);
        callback.search = new URLSearchParams({
          state: "not-the-expected-state",
          code: "bad",
        }).toString();
        fx.callbackStatus.push((await fetchLoopback(callback)).status);
        if (fx.stopAfterBadCallback) return;
        callback.search = new URLSearchParams({
          state: auth.searchParams.get("state")!,
          ...(fx.denyConsent
            ? { error: "access_denied" }
            : { code: "synthetic-code", client_id: fx.issued }),
        }).toString();
        fx.callbackStatus.push((await fetchLoopback(callback)).status);
      })().catch(() => {});
    },
    fetch: async (url, init) => {
      fx.calls.push({ url: String(url), init });
      const body = new URLSearchParams(String(init?.body ?? ""));
      if (String(url) === AUTH + "/api/accounts/oauth/token") {
        if (body.get("grant_type") === "authorization_code") return exchange();
        const response = fx.refreshResponses.shift();
        if (response) return response();
        if (fx.refreshStatus !== 200)
          return Response.json(
            fx.refreshStatus === 400 ? { error: "invalid_grant" } : {},
            { status: fx.refreshStatus },
          );
        return Response.json({
          access_token: "renewed-access",
          refresh_token: "renewed-refresh",
          token_type: "Bearer",
          expires_in: 3600,
          scope: scopes,
        });
      }
      if (String(url) === AUTH + "/.well-known/jwks.json")
        return Response.json({ keys: [jwk] });
      if (String(url) === AUTH + "/.well-known/openid-configuration")
        return Response.json({
          issuer: AUTH,
          revocation_endpoint: AUTH + "/api/accounts/oauth/revoke",
        });
      if (String(url) === AUTH + "/api/accounts/oauth/revoke")
        return new Response(null, { status: fx.revokeStatus });
      if (String(url) === API + "/models")
        return (
          fx.catalogResponses.shift()?.() ??
          Response.json({
            models: [
              { slug: "model-one", display_name: "First", visibility: "list" },
              {
                slug: "hidden",
                display_name: "Not listed",
                visibility: "hidden",
              },
              { slug: "model-two", display_name: "Second", visibility: "list" },
            ],
          })
        );
      throw Error("unexpected fixture endpoint");
    },
    now: () => fx.now,
  });
  return { client, fx };
}

it("completes browser consent via the issued client id and matching PKCE callback; exposes only validated account and models", async () => {
  const { client, fx } = setup();
  try {
    const result = await client.signIn();
    await fx.responseWork;
    expect(result).toEqual({
      id: expect.any(String),
      email: "fixture@example.invalid",
      connected: true,
      planPermission: true,
    });
    expect(await client.list()).toEqual([result]);
    expect(fx.callbackStatus).toEqual([400, 200]);
    const u = new URL(fx.browserUrl);
    expect(u.origin + u.pathname).toBe(AUTH + "/api/accounts/authorize");
    expect(u.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(u.searchParams.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
    expect(u.searchParams.get("agent_name_hint")).toBe("goga-desktop");
    expect(u.searchParams.get("scope")).toBe(scopes);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("redirect_uri")).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/,
    );
    const tok = fx.calls.find((c) => c.url.endsWith("/token"))!;
    const data = new URLSearchParams(String(tok.init?.body));
    expect(data.get("client_id")).toBe(CLIENT);
    expect(data.get("redirect_uri")).toBe(u.searchParams.get("redirect_uri"));
    expect(data.get("resource")).toBe(API);
    expect(tok.init?.redirect).toBe("error");
    expect(
      createHash("sha256")
        .update(data.get("code_verifier")!)
        .digest("base64url"),
    ).toBe(u.searchParams.get("code_challenge"));
    expect(JSON.stringify(result)).not.toContain("synthetic");
    expect(await client.models(result.id)).toEqual([
      { id: "model-one", name: "First" },
      { id: "model-two", name: "Second" },
    ]);
    expect(
      new Headers(fx.calls.at(-1)?.init?.headers).get("authorization"),
    ).toBe("Bearer synthetic-access");
  } finally {
    client.close();
  }
});

it.each([
  "wrongNonce",
  "tamperToken",
  "wrongAudience",
  "wrongAccessHash",
] as const)("does not save an unverified login (%s)", async (key) => {
  const { client, fx } = setup();
  fx[key] = true;
  try {
    await expect(client.signIn()).rejects.toMatchObject({
      code: "invalidIdentity",
    });
    await fx.responseWork;
    expect(fx.callbackStatus).toEqual([400, 400]);
    expect(await client.list()).toEqual([]);
  } finally {
    client.close();
  }
});

it("retains identity after optional plan consent is omitted and refuses inference", async () => {
  const { client, fx } = setup();
  fx.granted = "openid profile email";
  try {
    const account = await client.signIn();
    expect(account).toMatchObject({ planPermission: false, connected: true });
    await expect(client.accessToken(account.id)).rejects.toMatchObject({
      code: "notAuthorized",
    });
    expect(fx.calls.every(({ url }) => !url.startsWith(API))).toBe(true);
    fx.granted = scopes;
    expect(await client.signIn(account.id)).toEqual({
      ...account,
      planPermission: true,
    });
    expect(new URL(fx.browserUrl).searchParams.get("prompt")).toBe("consent");
  } finally {
    client.close();
  }
});

it("does not create an empty credentials file when listing accounts", async () => {
  const { client, fx } = setup();
  try {
    expect(await client.list()).toEqual([]);
    expect(fx.raw).toBeNull();
    expect(fx.browserUrl).toBe("");
    expect(fx.calls).toEqual([]);
  } finally {
    client.close();
  }
});

it("uses the same host and registration after restart and refuses a mismatched account or client id", async () => {
  const first = setup();
  const account = await first.client.signIn();
  const hostId = new URL(first.fx.browserUrl).searchParams.get(
    "ext_agent_host_id",
  );
  first.client.close();
  const { client, fx } = setup(first.fx.raw);
  try {
    expect(await client.list()).toEqual([account]);
    fx.subject = "another-user";
    await expect(client.signIn(account.id)).rejects.toMatchObject({
      code: "invalidIdentity",
    });
    expect(new URL(fx.browserUrl).searchParams.get("ext_agent_host_id")).toBe(
      hostId,
    );
    expect(new URL(fx.browserUrl).searchParams.get("client_id")).toBe(CLIENT);
    expect(new URL(fx.browserUrl).searchParams.has("agent_name_hint")).toBe(
      false,
    );
    expect(await client.list()).toEqual([account]);
    fx.issued = "oaiapp_unexpected";
    await expect(client.signIn(account.id)).rejects.toMatchObject({
      code: "invalidIdentity",
    });
    expect(fx.calls.filter(({ url }) => url.endsWith("/token"))).toHaveLength(
      1,
    );
  } finally {
    client.close();
  }
});

const savedAccountId = "10000000-0000-4000-8000-000000000001";

function savedAccount(remainingMs: number) {
  return JSON.stringify({
    version: 1,
    hostId: "urn:uuid:10000000-0000-4000-8000-000000000099",
    accounts: [{
      id: savedAccountId,
      clientId: CLIENT,
      subject: "synthetic-user",
      scopes: scopes.split(" "),
      credentials: {
        idToken: jwt({
          iss: AUTH, sub: "synthetic-user", aud: [CLIENT], nonce: "synthetic-nonce",
          exp: stamp + 3600, iat: stamp - 100,
        }),
        access: "saved-access",
        refresh: "saved-refresh",
        expires: stamp * 1000 + remainingMs,
      },
    }],
  });
}
const renewals = (calls: { init?: RequestInit }[]) =>
  calls.filter(({ init }) => new URLSearchParams(String(init?.body)).get("grant_type") === "refresh_token");

it("keeps using the valid bearer after a transient early renewal failure without immediately rotating again", async () => {
  const original = savedAccount(30_000);
  const { client, fx } = setup(original);
  try {
    // A gateway/service error is not an authoritative statement that the grant
    // was revoked, even if its body contains an OAuth-shaped error.
    fx.refreshResponses.push(() => Response.json({ error: "invalid_grant" }, { status: 503 }));
    expect(await client.models(savedAccountId)).toHaveLength(2);
    expect(new Headers(fx.calls.at(-1)?.init?.headers).get("authorization")).toBe("Bearer saved-access");
    await expect(client.accessToken(savedAccountId)).resolves.toBe("saved-access");
    expect(renewals(fx.calls)).toHaveLength(1);
    expect(fx.raw).toBe(original);
    expect((await client.list())[0]?.connected).toBe(true);
    expect(fx.browserUrl).toBe("");

    fx.now += 30_001;
    fx.refreshStatus = 503;
    await expect(client.accessToken(savedAccountId)).rejects.toMatchObject({ code: "network" });
    expect(fx.raw).toBe(original);
    fx.refreshStatus = 200;
    await expect(client.accessToken(savedAccountId)).resolves.toBe("renewed-access");
    expect(fx.raw).toContain("renewed-refresh");
  } finally {
    client.close();
  }
});

it("distinguishes an unreadable renewal from a browser sign-in failure and can retry with the same profile", async () => {
  const original = savedAccount(-1);
  const { client, fx } = setup(original);
  try {
    fx.refreshResponses.push(() => new Response("synthetic unreadable provider detail", { status: 200 }));
    await expect(client.models(savedAccountId)).rejects.toMatchObject({
      code: "refreshResponse",
      message: expect.not.stringContaining("synthetic unreadable provider detail"),
    });
    expect(fx.raw).toBe(original);
    expect(fx.browserUrl).toBe("");
    await expect(client.accessToken(savedAccountId)).resolves.toBe("renewed-access");
    expect(renewals(fx.calls)).toHaveLength(2);
  } finally {
    client.close();
  }
});

it("does not use an old bearer after confirmed revocation, even while it would still be unexpired", async () => {
  const { client, fx } = setup(savedAccount(30_000));
  try {
    fx.refreshStatus = 400;
    await expect(client.accessToken(savedAccountId)).rejects.toMatchObject({ code: "reauth" });
    expect((await client.list())[0]?.connected).toBe(false);
    expect(fx.raw).not.toContain("saved-refresh");
    expect(fx.raw).not.toContain("saved-access");
    expect(renewals(fx.calls)).toHaveLength(1);
  } finally {
    client.close();
  }
});

it.each([
  [401, { error: { code: "invalid_client" } }, "invalidClient"],
  [403, { error: "grant_denied" }, "refreshResponse"],
] as const)("does not use a saved bearer after an explicit HTTP %s authorization failure", async (status, payload, code) => {
  const original = savedAccount(30_000);
  const { client, fx } = setup(original);
  try {
    fx.refreshResponses.push(() => Response.json(payload, { status }));
    await expect(client.models(savedAccountId)).rejects.toMatchObject({ code });
    expect(fx.raw).toBe(original);
    expect(fx.calls.every(({ url }) => !url.startsWith(API))).toBe(true);
    expect(fx.browserUrl).toBe("");
  } finally {
    client.close();
  }
});

it("fails closed for a mismatched refreshed identity even while the old bearer is still unexpired", async () => {
  const original = savedAccount(30_000);
  const { client, fx } = setup(original);
  try {
    fx.refreshResponses.push(() => Response.json({
      id_token: jwt({
        iss: AUTH, sub: "some-other-subject", aud: [CLIENT], nonce: "synthetic-nonce",
        exp: stamp + 3600, iat: stamp,
      }),
      access_token: "synthetic-other-access",
      refresh_token: "synthetic-other-refresh",
      token_type: "Bearer",
      expires_in: 3600,
      scope: scopes,
    }));
    await expect(client.accessToken(savedAccountId)).rejects.toMatchObject({ code: "invalidIdentity" });
    expect(fx.raw).toBe(original);
    expect(fx.calls.every(({ url }) => !url.startsWith(API))).toBe(true);
  } finally {
    client.close();
  }
});

it("serializes rotating token refresh, persists replacement, and preserves identity on revocation", async () => {
  const { client, fx } = setup();
  try {
    const account = await client.signIn();
    fx.now += 130_000;
    const fresh = await Promise.all([
      client.accessToken(account.id),
      client.accessToken(account.id),
    ]);
    expect(fresh).toEqual(["renewed-access", "renewed-access"]);
    const refreshes = () =>
      fx.calls.filter(({ init }) =>
        String(init?.body).includes("grant_type=refresh_token"),
      );
    expect(refreshes()).toHaveLength(1);
    expect(fx.raw).toContain("renewed-refresh");
    fx.now += 3_700_000;
    fx.refreshStatus = 503;
    await expect(client.accessToken(account.id)).rejects.toMatchObject({
      code: "network",
    });
    expect(fx.raw).toContain("renewed-refresh");
    fx.refreshStatus = 400;
    await expect(client.accessToken(account.id)).rejects.toMatchObject({
      code: "reauth",
    });
    expect(fx.raw).not.toContain("renewed-refresh");
    expect(await client.list()).toEqual([{ ...account, connected: false }]);
  } finally {
    client.close();
  }
});

it("removes local authority even when revocation is unavailable", async () => {
  const { client, fx } = setup();
  try {
    const account = await client.signIn();
    fx.revokeStatus = 503;
    expect(await client.signOut(account.id)).toEqual({ remoteRevoked: false });
    expect(fx.raw).not.toContain("synthetic-refresh");
    expect(await client.list()).toEqual([{ ...account, connected: false }]);
    await expect(client.accessToken(account.id)).rejects.toMatchObject({
      code: "reauth",
    });
  } finally {
    client.close();
  }
});

it("declining browser access does not exchange an authorization code", async () => {
  const { client, fx } = setup();
  try {
    fx.denyConsent = true;
    await expect(client.signIn()).rejects.toMatchObject({ code: "denied" });
    await fx.responseWork;
    expect(fx.callbackStatus).toEqual([400, 400]);
    expect(fx.calls).toEqual([]);
    expect(await client.list()).toEqual([]);
  } finally {
    client.close();
  }
});

it("closes the pending listener on cancel without exchanging a code", async () => {
  const { client, fx } = setup();
  fx.stopAfterBadCallback = true;
  const abort = new AbortController();
  try {
    const flow = client.signIn(undefined, abort.signal);
    await expect.poll(() => fx.callbackStatus).toEqual([400]);
    await expect(client.signIn()).rejects.toMatchObject({ code: "busy" });
    abort.abort();
    await expect(flow).rejects.toMatchObject({ code: "cancelled" });
    expect(fx.calls).toEqual([]);
    expect(await client.list()).toEqual([]);
  } finally {
    client.close();
  }
});

const catalogCalls = (calls: { url: string }[]) =>
  calls.filter(({ url }) => url === API + "/models");

it("retries an unreadable ChatGPT catalog once and reads a UTF-8 BOM on success", async () => {
  const { client, fx } = setup();
  try {
    const account = await client.signIn();
    fx.catalogResponses.push(
      () => new Response("{"),
      () =>
        new Response(
          '\uFEFF{"models":[{"slug":"fixture","display_name":"Fixture","visibility":"list"}]}',
        ),
    );
    await expect(client.models(account.id)).resolves.toEqual([
      { id: "fixture", name: "Fixture" },
    ]);
    expect(catalogCalls(fx.calls)).toHaveLength(2);
    expect(
      fx.calls.filter(({ url }) => url === AUTH + "/api/accounts/oauth/token"),
    ).toHaveLength(1);
  } finally {
    client.close();
  }
});

it("does not keep retrying a ChatGPT catalog with an unexpected format", async () => {
  const { client, fx } = setup();
  try {
    const account = await client.signIn();
    fx.catalogResponses.push(
      () => Response.json({ data: [{ id: "not-an-account-catalog" }] }),
      () => Response.json({ models: "not an array" }),
    );
    await expect(client.models(account.id)).rejects.toMatchObject({
      code: "modelCatalog",
    });
    expect(catalogCalls(fx.calls)).toHaveLength(2);
  } finally {
    client.close();
  }
});

it.each([
  [401, "reauth"],
  [403, "notAuthorized"],
  [503, "network"],
] as const)(
  "does not retry a failed ChatGPT catalog request (HTTP %s)",
  async (status, code) => {
    const { client, fx } = setup();
    try {
      const account = await client.signIn();
      fx.catalogResponses.push(() => new Response(null, { status }));
      await expect(client.models(account.id)).rejects.toMatchObject({ code });
      expect(catalogCalls(fx.calls)).toHaveLength(1);
    } finally {
      client.close();
    }
  },
);

it("cancels a pending ChatGPT catalog retry", async () => {
  const { client, fx } = setup();
  const abort = new AbortController();
  let cancelled: ReturnType<typeof setTimeout> | undefined;
  try {
    const account = await client.signIn();
    fx.catalogResponses.push(() => {
      cancelled = setTimeout(() => abort.abort(), 30);
      return new Response("{not a catalog");
    });
    await expect(client.models(account.id, abort.signal)).rejects.toMatchObject(
      {
        code: "cancelled",
      },
    );
    expect(catalogCalls(fx.calls)).toHaveLength(1);
  } finally {
    clearTimeout(cancelled);
    client.close();
  }
});

it("applies one deadline to both attempts to read the ChatGPT model catalog", async () => {
  const { client, fx } = setup();
  const deadline = new AbortController();
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  let timeouts = 0;
  try {
    const account = await client.signIn();
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      // Fire the first request-wide deadline during the second GET. Creating
      // independent per-attempt deadlines instead would let this GET succeed.
      if (ms === 15_000 && ++timeouts === 1) return deadline.signal;
      return nativeTimeout(ms);
    });
    try {
      fx.catalogResponses.push(
        () => new Response("{"),
        () => {
          deadline.abort(new DOMException("Timed out", "TimeoutError"));
          return Response.json({ models: [] });
        },
      );
      await expect(client.models(account.id)).rejects.toMatchObject({
        code: "network",
      });
      expect(catalogCalls(fx.calls)).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  } finally {
    client.close();
  }
});

it("lists only verified reasoning levels for the exact ChatGPT catalog model", async () => {
  const { client, fx } = setup();
  try {
    const account = await client.signIn();
    const model = (slug: string, reasoning?: unknown) => ({
      slug,
      display_name: slug,
      visibility: "list",
      ...(reasoning === undefined
        ? {}
        : { supported_reasoning_levels: reasoning }),
    });
    fx.catalogResponses.push(() =>
      Response.json({
        models: [
          model("gpt-6.2-sol"),
          model("gpt-6.2-astra", [
            { effort: "high" },
            { effort: "high" },
            { effort: "ultra" },
          ]),
          model("new-model", [{ effort: "max" }, { effort: "unknown" }]),
          model("gpt-6.2-sol-local-alias"),
          model("gpt-6.1-sol", []),
        ],
      }),
    );
    expect(await client.models(account.id)).toEqual([
      {
        id: "gpt-6.2-sol",
        name: "gpt-6.2-sol",
        reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "gpt-6.2-astra",
        name: "gpt-6.2-astra",
        reasoningEfforts: ["high"],
      },
      { id: "new-model", name: "new-model", reasoningEfforts: ["max"] },
      { id: "gpt-6.2-sol-local-alias", name: "gpt-6.2-sol-local-alias" },
      { id: "gpt-6.1-sol", name: "gpt-6.1-sol" },
    ]);
  } finally {
    client.close();
  }
});

it("reads the selected model's effective window, not its experimental maximum, without discarding models that lack usable metadata", async () => {
  const { client, fx } = setup();
  try {
    const account = await client.signIn();
    const row = (slug: string, fields: Record<string, unknown>) => ({ slug, display_name: slug, visibility: "list", ...fields });
    fx.catalogResponses.push(() => Response.json({ models: [
      row("regular", { context_window: 272000, max_context_window: 872000, effective_context_window_percent: 95 }),
      row("no-factor", { context_window: 128001 }),
      row("max-only", { max_context_window: 872000 }),
      row("bad-window", { context_window: "272000" }),
      row("unsafe-window", { context_window: Number.MAX_SAFE_INTEGER + 1 }),
      row("bad-factor", { context_window: 128000, effective_context_window_percent: 101 }),
    ] }));
    expect((await client.models(account.id)).map(m => [m.id, m.contextWindowTokens])).toEqual([
      ["regular", 258400], ["no-factor", 128001], ["max-only", undefined],
      ["bad-window", undefined], ["unsafe-window", undefined], ["bad-factor", undefined],
    ]);
  } finally { client.close(); }
});
