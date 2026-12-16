import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { reply } from "./claude-custom-turn-fixture.mjs";
import { qualifyClaudeModelFixture } from "./claude-packaged-model-fixture.mjs";

await qualifyClaudeModelFixture(
  fileURLToPath(import.meta.url),
  async ({
    home,
    userData,
    privateRuntimeRoot,
    resourcesPath,
    appPath,
    executable,
    service,
    createDesktopAssistant,
    scope,
  }) => {
    const key = "test-" + randomUUID(),
      prompt = "Reply to the named test ping " + randomUUID(),
      response = "GLM_CUSTOM_OK";
    const base = "https://glm-fixture.example.org/api/anthropic",
      model = "glm-5.3[1m]";
    let foreground = 0,
      total = 0,
      beta,
      reqError,
      session = false;
    const server = createServer(async (req, res) => {
      try {
        assert.equal(req.method, "POST");
        assert.equal(req.headers.authorization, "Bearer " + key);
        assert.ok(!req.headers["x-api-key"]);
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const packet = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        assert.ok(!JSON.stringify(packet).includes(key));
        assert.equal(packet.model, "glm-5.3");
        const route = new URL(req.url, "http://localhost").pathname;
        let r;
        if (route.endsWith("/count_tokens"))
          r = Response.json({ input_tokens: 30 });
        else {
          assert.equal(route, "/api/anthropic/v1/messages");
          total++;
          if (JSON.stringify(packet.messages).includes(prompt)) {
            foreground++;
            beta = req.headers["anthropic-beta"] ?? null;
          }
          r = reply(packet, null, response);
        }
        res.writeHead(r.status, Object.fromEntries(r.headers));
        res.end(Buffer.from(await r.arrayBuffer()));
      } catch (e) {
        reqError = e;
        res.writeHead(400);
        res.end();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const upstream = (url, init) => {
      const target = new URL(url);
      assert.equal(target.origin, new URL(base).origin);
      return fetch(
        "http://127.0.0.1:" +
          server.address().port +
          target.pathname +
          target.search,
        init,
      );
    };
    const mount = () =>
      createDesktopAssistant({
        home,
        userData,
        privateRuntimeRoot,
        resourcesPath,
        appPath,
        executable,
        packaged: true,
        service,
        customUpstream: upstream,
        crypto: {
          seal: (v) => Buffer.from(v).toString("base64"),
          open: (v) => Buffer.from(v, "base64").toString("utf8"),
        },
        nativeClaude: {
          has: async () => false,
          assertConnected: async () => {
            throw Error("Unexpected account request");
          },
        },
        observeClaudeSession: (record) => {
          assert.equal(record.auth, "claude-custom");
          session = true;
        },
      });
    let app = await mount();
    try {
      const form = {
        name: "Synthetic",
        agent: "claude",
        auth: "claude-custom",
        claudeCustomAuth: "bearer",
        endpoint: base + "/v1",
        model: "glm-5.3",
      };
      const saved = await app.saveConnection({
        ...form,
        envPatch: { ANTHROPIC_API_KEY: key },
      });
      await app.saveConnection({ ...form, id: saved.id, model });
      app.dispose();
      app = await mount();
      await app.unlockSavedConnections();
      const [row] = await app.listConnections();
      assert.equal(row.model, model);
      assert.deepEqual(row.envKeys, ["ANTHROPIC_API_KEY"]);
      assert.ok(!JSON.stringify(row).includes(key));
      const chat = await app.open(scope, row.id);
      console.error("Temporary connection reopened. Sending fixture prompt.");
      const result = await app.send(
        chat.handle,
        chat.generation,
        { question: prompt, intent: "screen.help", attachments: [] },
        randomUUID(),
      );
      if (reqError) throw reqError;
      if (!result.messages.at(-1)?.text.includes(response))
        throw Error(
          "Test server reply did not reach chat. Foreground requests: " +
            foreground +
            "; native session: " +
            session +
            "; result: " +
            (result.messages.at(-1)?.text ?? "").slice(0, 300),
        );
      assert.ok(session);
      assert.equal(foreground, 1);
      const flags = new Set(
        String(beta)
          .split(",")
          .map((flag) => flag.trim()),
      );
      assert.ok(flags.has("context-1m-2025-08-07"));
      for (const flag of flags)
        assert.ok(
          [
            "context-1m-2025-08-07",
            "interleaved-thinking-2025-05-14",
            "effort-2025-11-24",
          ].includes(flag),
          flag,
        );
      console.log(
        JSON.stringify({
          reopened: row.model,
          sentModel: "glm-5.3",
          auth: "original Bearer verified",
          realACP: session,
          providerRequests: total,
          foreground,
          contextBeta: beta,
          reply: response,
        }),
      );
    } finally {
      app.dispose();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  },
);
