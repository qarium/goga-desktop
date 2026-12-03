import { expect, it } from "vitest";
import { assistantConnectionSecretValues, protectedAssistantEnvValues } from "../src/host/assistant/redaction";

it("does not treat conventional flags as secrets, but protects credentials regardless of name or length", () => {
  const values = protectedAssistantEnvValues({
    PROJECT_DEBUG: "1",
    VERBOSE: "0",
    LOG_LEVEL: "info",
    TZ: "UTC",
    LANGUAGE: "en",
    CUSTOM_VALUE: "private value",
    SERVICE_KEY: "x",
    AUTH_DEBUG: "1",
    ACCOUNT_TOKEN: "",
    SERVICE_DEBUG: "opaque credential in an unexpected field",
  });
  expect(values).toEqual([
    "private value",
    "x",
    "1",
    "opaque credential in an unexpected field",
  ]);
});

it("selects declared connection secrets by metadata, never by variable naming or value shape", () => {
  const env = {
    DEBUG: "1",
    REGION: "triage",
    TOKEN_LIKE_NAME: "printable-fixture",
    OPENAI_API_KEY: "provider-key-fixture",
    EMPTY: "",
  };
  const select = assistantConnectionSecretValues;
  expect(select(env, ["DEBUG", "REGION", "EMPTY"])).toEqual(["1", "triage", "provider-key-fixture"]);
  expect(select(env, [])).toEqual(["provider-key-fixture"]);
  expect(select(env)).toEqual(["1", "triage", "printable-fixture", "provider-key-fixture"]);
});
