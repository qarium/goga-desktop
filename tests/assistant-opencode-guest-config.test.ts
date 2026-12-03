import { expect, test } from "vitest";
import {
  makeOpenCodeGuestConfig,
  makeOpenCodeGuestEnvironment,
} from "../src/host/assistant/opencode-guest-config";

const model = "gpt-fixture";
const nonce = "a".repeat(64);

test("stock guest config has no external account or host endpoint and denies all default tools", () => {
  const config = makeOpenCodeGuestConfig({ model, nonce, search: false });
  expect(config.model).toBe("goga/" + model);
  expect(config.enabled_providers).toEqual(["goga"]);
  expect(config.providers.goga.settings).toEqual({
    baseURL: "http://127.0.0.1:18945/v1",
    apiKey: nonce,
    encoding: "none",
  });
  expect(config.websearch).toBe(false);
  expect(config.permissions).toEqual([
    { action: "*", resource: "*", effect: "deny" },
  ]);
  expect(config.policies).toContainEqual({
    action: "mcp.use",
    resource: "*",
    effect: "deny",
  });
  expect(config.policies).toContainEqual({
    action: "provider.use",
    resource: "goga",
    effect: "allow",
  });
  expect(() =>
    makeOpenCodeGuestConfig({
      model: "https://example.invalid",
      nonce,
      search: true,
    }),
  ).toThrow();
  expect(() =>
    makeOpenCodeGuestConfig({ model, nonce: "not-a-capability", search: true }),
  ).toThrow();
});

test("search enables exactly native Exa with separate guest endpoints and isolated home", () => {
  const config = makeOpenCodeGuestConfig({ model, nonce, search: true });
  expect(config.websearch).toEqual({ provider: "exa" });
  expect(config.permissions).toEqual([
    { action: "*", resource: "*", effect: "deny" },
    { action: "websearch", resource: "*", effect: "ask" },
  ]);
  expect(config.policies.find((rule) => rule.action === "mcp.use")).toEqual({
    action: "mcp.use",
    resource: "*",
    effect: "deny",
  });
  expect(config.policies).toContainEqual({
    action: "websearch.use",
    resource: "exa",
    effect: "allow",
  });
  const env = makeOpenCodeGuestEnvironment(true);
  expect(env.HOME).toBe("/lab/home");
  expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:19730");
  expect(env.SSL_CERT_FILE).toBe("/lab/ca/exa.pem");
  expect(env).not.toHaveProperty("DOCKER_HOST");
  expect(env).not.toHaveProperty("OPENAI_API_KEY");
  expect(makeOpenCodeGuestEnvironment(false)).not.toHaveProperty("HTTPS_PROXY");
});

test("native shell is opt-in and points only to the broker executable", () => {
  const off = makeOpenCodeGuestConfig({ model, nonce, search: false });
  expect(off).not.toHaveProperty("shell");
  expect(makeOpenCodeGuestEnvironment(false)).not.toHaveProperty(
    "GOGA_OPENCODE_SHELL_CARRIER_NONCE",
  );
  const on = makeOpenCodeGuestConfig({
    model,
    nonce,
    search: true,
    shell: true,
  });
  expect(on).toHaveProperty("shell", "/lab/control/bash");
  expect(on.permissions).toContainEqual({
    action: "shell",
    resource: "*",
    effect: "ask",
  });
  expect(on.policies).toContainEqual({
    action: "tool.use",
    resource: "shell:*",
    effect: "allow",
  });
  const shellNonce = "8".repeat(64);
  const env = makeOpenCodeGuestEnvironment(true, shellNonce);
  expect(env).toMatchObject({
    SHELL: "/lab/control/bash",
    GOGA_OPENCODE_SHELL_CARRIER_NONCE: shellNonce,
  });
  expect(env).not.toHaveProperty("GOGA_OPENCODE_SHELL_SOCKET");
  expect(() => makeOpenCodeGuestEnvironment(true, "extraneous")).toThrow();
});

test("admits the stock read only for the projected file, not a raw working tree", () => {
  const file = ".goga/pipelines/sample.yml";
  const c = makeOpenCodeGuestConfig({ model: "gpt-fixture", nonce: "a".repeat(64), search: false, projectedPath: file });
  expect(c.permissions).toContainEqual({action: "read", resource: file, effect:"allow"});
  expect(c.permissions).toContainEqual({action: "read", resource: "/lab/project/" + file, effect:"allow"});
  expect(c.permissions).not.toContainEqual({action: "read", resource: "*", effect:"allow"});
  expect(c.policies).toContainEqual({action: "tool.use", resource: "read:" + file, effect:"allow"});
});
