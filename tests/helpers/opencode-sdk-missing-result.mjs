// Bun preload for the isolated integration worker. The installed SDK, its
// database, tools, permissions, inference, checkpoints and worker stay intact.
// Withhold one subscribed notification; optionally fail only the corresponding
// observer-side read. Never fabricate a tool result or edit native history.
import { mock } from "bun:test";
import { appendFileSync } from "node:fs";
import path from "node:path";

const dir = path.dirname(process.argv[1]);
const resolve = name => Bun.resolveSync(name, dir);
const sdkPath = resolve("@opencode/sdk/effect");
const { OpenCode } = await import(sdkPath);
const create = OpenCode.create;
const { Effect, Stream } = await import(resolve("effect"));
const { GOGA_FIXTURE_TRACE: trace, GOGA_FIXTURE_HISTORY: history } = process.env;
if (!trace || !["available", "unavailable"].includes(history)) throw Error("Missing fixture configuration");
const record = row => appendFileSync(trace, JSON.stringify(row) + "\n");

mock.module(sdkPath, () => ({ OpenCode: { ...OpenCode, create: (...args) => Effect.map(create(...args), sdk => {
  let shell;
  return {
    ...sdk,
    events: { ...sdk.events, subscribe: (...args) => sdk.events.subscribe(...args).pipe(Stream.filter(event => {
      const d = event.data;
      if (event.type === "session.tool.input.started" && d.name === "shell")
        shell = { sessionID: d.sessionID, messageID: d.assistantMessageID, id: d.id };
      if (shell && ["session.tool.success", "session.tool.failed"].includes(event.type) &&
          shell.sessionID === d.sessionID && shell.messageID === d.assistantMessageID && shell.id === d.id) {
        record({ event: "dropped", ...shell });
        return false;
      }
      return true;
    })) },
    sessions: { ...sdk.sessions, message: { ...sdk.sessions.message, get: input => {
      const matches = shell && input.sessionID === shell.sessionID && input.messageID === shell.messageID;
      if (matches) {
        record({ event: "lookup", sessionID: input.sessionID, messageID: input.messageID });
        if (history === "unavailable") return Effect.fail(new Error("Native message temporarily unavailable"));
      }
      return sdk.sessions.message.get(input);
    } } },
  };
}) } }));
