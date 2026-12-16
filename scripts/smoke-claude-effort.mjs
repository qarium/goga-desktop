// Both native Claude routes, synthetic identities, real packaged host + pinned ACP/CLI.
// The model responder is local; no existing settings or credentials are used.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { localAccountModel } from "./claude-account-model-fixture.mjs";
import { reply } from "./claude-custom-turn-fixture.mjs";
import { qualifyClaudeModelFixture } from "./claude-packaged-model-fixture.mjs";

await qualifyClaudeModelFixture(fileURLToPath(import.meta.url), async (ctx) => {
  const { root, entry, scope, project, createDesktopAssistant, ...appOptions } =
    ctx;
  const config = path.join(root, "account");
  await mkdir(config, { mode: 0o700 });
  const accountId = randomUUID(),
    base = "https://fixture.example.org/api/anthropic",
    token = randomUUID();
  for (const auth of ["claude-custom", "claude-account"]) {
    const account = auth === "claude-account",
      observed = [];
    let metadata = "known", lookups = 0, rejectEffort = false;
    const wireModel = "team/reasoner-v2";
    // Deliberately not built-in levels. Keep spelling and case through save,
    // reopening and the real foreground Messages API request.
    const typedEffort = "Deep-v2", rejectedToken = "server_mode.v3";
    let prompt,
      calls,
      sessions = 0,
      modelFixture;
    const answer = "EFFORT_TEST_OK";
    const respond = (packet) => {
      const hasQuestion = !!prompt && packet.messages?.some(message =>
        message.role === "user" && JSON.stringify(message.content).includes(prompt));
      console.error(auth+" model request: "+JSON.stringify({model:packet.model, toolCount:packet.tools?.length ?? 0, hasQuestion, stream:packet.stream, thinking:packet.thinking?.type, effort:packet.output_config?.effort}));
      if (hasQuestion && packet.tools?.length) {
        calls++;
        if (!account) assert.equal(packet.model, wireModel);
        observed.push({
          model: packet.model,
          thinking: packet.thinking?.type ?? null,
          effort: packet.output_config?.effort ?? null,
        });
        if (rejectEffort && packet.output_config?.effort === rejectedToken) {
          return Response.json({type:"error",error:{ type:"invalid_request_error",
            message:"output_config.effort: value " + rejectedToken + " is not supported by this model" }},{status:400});
        }
      }
      return reply(packet, null, answer);
    };
    if (account)
      modelFixture = await localAccountModel({
        root,
        home: ctx.home,
        config,
        entry,
        respond,
        expectedSessions: 3,
        allowModelLookup: true,
      });
    const mount = () =>
      createDesktopAssistant({
        ...appOptions,
        packaged: true,
        crypto: {
          seal: (value) => Buffer.from(value).toString("base64"),
          open: (value) => Buffer.from(value, "base64").toString("utf8"),
        },
        nativeClaude: {
          has: async (id) => id === accountId,
          assertConnected: async (id) => {
            assert.equal(id, accountId);
            return {
              home: ctx.home,
              configDirectory: config,
              username: userInfo().username,
            };
          },
        },
        customUpstream: async (url, opts) => {
          assert.ok(!account);
          const dest = new URL(url);
          assert.equal(dest.origin, new URL(base).origin);
          assert.equal(
            new Headers(opts.headers).get("authorization"),
            "Bearer " + token,
          );
          if (opts.method === "GET") {
            lookups++;
            assert.equal(dest.pathname, "/api/anthropic/v1/models/"+encodeURIComponent(wireModel));
            assert.ok(!opts.body);
            assert.equal(opts.redirect,"error");
            if (metadata === "without-levels") return Response.json({id:wireModel, type:"model"});
            if (metadata === "absent") return new Response(null,{status:404});
            if (metadata === "error-in-json") return Response.json({success:false,code:1001,msg:"must not reach UI"});
            if (metadata === "not-authorized") return new Response(null,{status:401});
            const effort = metadata === "no" ? {supported:false} : {supported:true, low:{supported:true},max:{supported:true},high:{supported:false}};
            return Response.json({id:wireModel, capabilities:{effort}});
          }
          if (dest.pathname.endsWith("/count_tokens"))
            return Response.json({ input_tokens: 30 });
          assert.ok(dest.pathname.endsWith("/v1/messages"));
          return respond(JSON.parse(String(opts.body)));
        },
        observeClaudeSession: (record) => {
          assert.equal(record.auth, auth);
          modelFixture?.assertRouted();
          sessions++;
        },
      });
    let app = await mount();
    try {
      let model = wireModel + "[1m]";
      if (account) {
        const choices = await app.listClaudeNativeModels(accountId);
        const available = choices
          .filter((row) => /sonnet|opus/i.test(row.id))
          .sort(
            (a, b) =>
              Number(!/sonnet/i.test(a.id)) - Number(!/sonnet/i.test(b.id)),
          );
        model = undefined;
        for (const row of available) {
          const targeted = await app.listClaudeNativeModels(accountId, row.id);
          if (
            targeted.some(
              (opt) => opt.id === row.id && opt.efforts?.includes("low"),
            )
          ) {
            model = row.id;
            break;
          }
        }
        assert.ok(
          model,
          "The real isolated Account catalog did not advertise low effort: " +
            choices.map((r) => r.id).join(", "),
        );
      }
      const form = {
        name: auth,
        agent: "claude",
        auth,
        model,
        ...(account
          ? { claudeNativeAccountId: accountId, endpoint: "" }
          : { endpoint: base + "/v1", claudeCustomAuth: "bearer" }),
      };
      let id;
      const prefs = account ? [undefined, "low", undefined] : [undefined, "low", typedEffort, undefined];
      for (const [step, effort] of prefs.entries()) {
        const row = await app.saveConnection({
          ...form,
          id,
          ...(effort && { claudeEffort: effort }),
          ...(!id && !account && { envPatch: { ANTHROPIC_API_KEY: token } }),
        });
        id = row.id;
        app.dispose();
        app = await mount();
        await app.unlockSavedConnections();
        const restored = (await app.listConnections()).find(
          (conn) => conn.id === id,
        );
        assert.equal(restored.claudeEffort, effort);
        if (!account && step === 0) {
          const query = {connectionId:id, endpoint:base,model,claudeCustomAuth:"bearer"};
          for (const [state,expected] of [
            ["known",{status:"known",levels:["low","max"]}],
            ["no",{status:"known",levels:[]}],
            ["without-levels",{status:"not-reported"}],
            ["absent",{status:"failed",reason:"http",httpStatus:404}],
            ["not-authorized",{status:"failed",reason:"http",httpStatus:401}],
            ["error-in-json",{status:"failed",reason:"server-error",providerCode:1001}],
          ]) {
            metadata = state;
            assert.deepEqual(await app.getClaudeCustomEffortCapabilities(query),expected);
          }
          assert.equal(lookups,6);
          assert.equal(observed.length,0,"Looking up capabilities must not generate a chat turn");
        }
        const chat = await app.open(scope, id);
        if (step)
          assert.ok(
            chat.messages.some((msg) => msg.text?.includes(answer)),
            "Existing Desktop transcript was lost",
          );
        prompt = "Reply to test ping " + randomUUID();
        calls = 0;
        console.error(
          auth + ": " + (effort ?? "native default") + " → sending",
        );
        const result = await app.send(
          chat.handle,
          chat.generation,
          { question: prompt, intent: "screen.help", attachments: [] },
          randomUUID(),
        );
        assert.ok(
          result.messages.at(-1)?.text.includes(answer),
          result.messages.at(-1)?.text?.slice(0, 220),
        );
        assert.equal(calls, 1, "One foreground request per message");
        assert.notEqual(observed.at(-1).thinking, "disabled");
        if (effort) assert.equal(observed.at(-1).effort, effort);
      }
      assert.equal(sessions, prefs.length);
      assert.notEqual(
        observed[0].effort,
        "low",
        "Test level must differ from native default",
      );
      assert.deepEqual(
        observed.at(-1),
        observed[0],
        "Previous explicit effort leaked into the default turn",
      );
      if (!account) {
        // A different server-defined token is explicitly rejected: one foreground
        // attempt, with the safe typed token still visible after reopening.
        rejectEffort = true;
        await app.saveConnection({...form,id,claudeEffort:rejectedToken});
        const chat = await app.open(scope,id);
        prompt = "Reply to a separate rejection-test ping "+randomUUID();
        calls = 0;
        const rejected = await app.send(chat.handle,chat.generation,{question:prompt,intent:"screen.help",attachments:[]},randomUUID());
        const last = rejected.messages.at(-1);
        assert.equal(last?.nativeIssue?.rejectedClaudeEffort,rejectedToken,JSON.stringify(last));
        assert.equal(last.nativeIssue.status,400);
        assert.equal(calls,1,"Rejected effort must not silently replay at another level");
        app.dispose(); app = await mount(); await app.unlockSavedConnections();
        const reopened = await app.open(scope,id);
        assert.equal(reopened.messages.at(-1)?.nativeIssue?.rejectedClaudeEffort,rejectedToken);
        assert.equal(calls,1);
      }
      console.log(
        JSON.stringify({ auth, selectedModel: model, requests: observed }),
      );
    } finally {
      app.dispose();
      await modelFixture?.close();
    }
  }
});
