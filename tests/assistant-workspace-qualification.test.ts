import { expect, it } from "vitest";
import { lstat, mkdir, readFile, realpath, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { withAssistantConflict } from "./helpers/assistant-topic-conflict";
import { AssistantDomain } from "../src/host/assistant/domain";
import { createDeferredActionExecutor } from "../src/host/assistant/deferred-actions";
import { assistantExecutor } from "../src/host/assistant/tools";
import { ManagedACP } from "../src/host/assistant/transport";

const port = Number(process.env.GOGA_ASSISTANT_QUALIFICATION_PORT);
const enabled = process.platform === "darwin" && Number.isInteger(port) && port > 1024 && port <= 65535;
const crypt = {
  seal: (v: string) => Buffer.from(v).toString("base64"),
  open: (v: string) => Buffer.from(v, "base64").toString(),
};

// Opt-in behavioral qualification: only the screen changes. These are real
// ACP/model decisions, not requests to the user’s API or replayed tool calls.
it.skipIf(!enabled).each(["overview.file-tree", "terminal.question", "project.document.catalog.pipeline"])(
  "a local model creates the same workflow from %s through the real approval path", async intent => {
    await withAssistantConflict(async ({ svc, ref, owner, home, assertUntouched }) => {
      const wd = await svc.assistantWorkingDirectory(ref, owner);
      const path = ".goga/workflows/verification.yml";
      const directory = join(wd.path, ".goga", "workflows");
      await mkdir(directory, { recursive: true });
      const runtime = new ManagedACP(await realpath("node_modules/@qwen-code/qwen-code"),
        await realpath("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"));
      const calls: string[] = [];
      const domain = new AssistantDomain(home, crypt, s => svc.assistantOwner(s), {
        supportsUserQuestions: true, probe: runtime.probe.bind(runtime),
        ask: (...args) => {
          const offered = args[4];
          if (offered) args[4] = { ...offered, call: (name, ...params) => {
            calls.push(name);
            return offered.call(name, ...params);
          } };
          return runtime.ask(...args);
        },
      }, assistantExecutor(svc), undefined, undefined, undefined,
      (s, id) => svc.assistantWorkingDirectory(s, id), undefined, createDeferredActionExecutor(svc));
      try {
        const connection = await domain.saveConnection({ name: "Local fixture", agent: "qwen",
          endpoint: "http://127.0.0.1:" + port + "/v1",
          model: process.env.GOGA_ASSISTANT_QUALIFICATION_MODEL || "gpt-oss:20b" });
        const opened = await domain.open(ref, connection.id);
        const chat = await domain.send(opened.handle, opened.generation, {
          intent, locale: "ru", attachments: [],
          question: "Создай в этой рабочей копии файл рабочего процесса .goga/workflows/verification.yml. " +
            "Ниже полное содержимое файла (YAML). Создай именно файл, не черновик. Других правок не нужно, ничего не запускай.\n" +
            "```yaml\nprompt: Сверяй вывод с источником.\n```",
        }).catch(error => {
          throw Error(`Desktop did not finish the turn (${intent}); received tool calls: ${JSON.stringify(calls)}`, { cause: error });
        });
        const action = chat.interaction;
        expect(action, "calls=" + JSON.stringify(calls) + "; answer=" + chat.messages.at(-1)?.text)
          .toMatchObject({kind: "action", status: "waiting", permission: {label: "file.create", path}});
        expect(calls.filter(n => n === "propose_action")).toHaveLength(1);
        await expect(lstat(join(wd.path, path))).rejects.toMatchObject({code: "ENOENT"});
        for (let i = 0; i < 2; i++)
          await domain.resolveInteraction(chat.handle, chat.generation, action!.id, {kind: "action", allow: true});
        expect(calls.filter(n => n === "propose_action")).toHaveLength(1);
        expect(await readdir(directory)).toEqual(["verification.yml"]);
        await assertUntouched();
        expect(parse(await readFile(join(wd.path, path), "utf8"))).toEqual({prompt: "Сверяй вывод с источником."});
      } finally { domain.dispose(); }
    });
  }, 180_000,
);
