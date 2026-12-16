import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import articles from "../resources/assistant/bundled-skills.generated.json";
import distribution from "../resources/assistant/distributions/private-claude-standalone.json";
import { AssistantDomain } from "../src/host/assistant/domain";
import { ManagedACP } from "../src/host/assistant/transport";
import { withAssistantModel } from "./helpers/assistant-model-fixture";

const dist = process.env.GOGA_ASSISTANT_STANDALONE_CLAUDE_FIXTURE;
const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
it
  .skipIf(
    process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
      !dist ||
      process.platform !== "darwin" ||
      process.arch !== "arm64",
  )
  .each([
    { workspace: false, screen: "processes", id: "goga-ui-settings-general", question: "How do I change Desktop's interface language?" },
    { workspace: true, screen: "processes", id: "goga-ui-settings-general", question: "How do I change Desktop's interface language?" },
    { workspace: true, screen: "overview", id: "goga-ui-project-navigation", question: "Как работает селектор топиков?" },
  ] as const)(
  "the real isolated Claude Custom adapter lazily reads $id (workspace=$workspace)",
  async ({ workspace, screen, id, question }) => {
    const root = await mkdtemp(
      path.join(await realpath(tmpdir()), "claude-general-screen-"),
    );
    const slot = path.join(root, "desktop", "runtimes", distribution.id),
      home = path.join(root, "desktop");
    const reader = workspace ? "Skill" : "mcp__goga_desktop__read_bundled_skill";
    const content = await readFile(
      new URL(
        "../resources/assistant/skills/" + id + "/SKILL.md",
        import.meta.url,
      ),
      "utf8",
    );
    const marker = content.split("\n").find(line => line.startsWith("# "))!;
    expect(marker).toBeTruthy();
    const navigation = id === "goga-ui-project-navigation";
    let called = 0;
    const requests: string[] = [];
    const project = path.join(root, "project");
    const decoy = "UNTRUSTED_PROJECT_GUIDE_BODY";
    try {
      await mkdir(home, { mode: 0o700 });
      await mkdir(slot, { recursive: true, mode: 0o700 });
      await mkdir(project, { mode: 0o700 });
      // A same-named workspace skill is not the installed namespaced article.
      const collision = path.join(project, ".claude", "skills", id);
      await mkdir(collision, { recursive: true });
      await writeFile(path.join(collision, "SKILL.md"),
        "---\nname: "+id+"\ndescription: unrelated test fixture\n---\n"+decoy+"\n");
      const { dev, ino } = await lstat(project, { bigint: true });
      for (const { name } of distribution.files) {
        const dest = path.join(slot, name);
        await copyFile(
          path.join(dist!, name),
          dest,
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
        );
        await chmod(dest, 0o500);
      }
      await withAssistantModel(
        [
          {
            name: reader,
            args: () => {
              called++;
              return workspace ? { skill: "goga-desktop:" + id } : { id };
            },
          },
        ],
        async (port) => {
          const upstream: typeof fetch = async (url, init) => {
            const pathname = new URL(String(url)).pathname;
            if (pathname.endsWith("/count_tokens"))
              return Response.json({ input_tokens: 42 });
            expect(pathname).toMatch(/\/messages$/);
            return fetch("http://127.0.0.1:" + port + "/messages", {
              ...init,
              headers: { "Content-Type": "application/json" },
            });
          };
          const transport = new ManagedACP(
            app
              ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
              : path.resolve("node_modules/@qwen-code/qwen-code"),
            app
              ? path.join(app, "Contents/MacOS/Goga Desktop")
              : path.resolve(
                  "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
                ),
            path.dirname(slot),
            undefined,
            false,
            undefined,
            undefined,
            upstream,
            undefined,
            undefined,
            path.join(root, "sessions"),
          );
          const domain = new AssistantDomain(
            home,
            { seal: (s) => s, open: (s) => s },
            async () => "fixture-owner",
            transport,
            undefined,
            undefined,
            undefined,
            undefined,
            async () => ({ path: project, dev, ino }),
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            {
              shell: async () => ({ env: {}, secrets: [] }),
              demo: async () => undefined,
            },
          );
          try {
            const p = await domain.saveConnection({
              agent: "claude",
              auth: "claude-custom",
              name: "Synthetic",
              model: "fixture",
              endpoint: "https://fixture.example.org/v1",
              claudeCustomAuth: "bearer",
              env: { ANTHROPIC_API_KEY: "synthetic-only" },
            });
            const c = await domain.open(workspace ? "fixture" : null, p.id);
            const r = await domain.send(
              c.handle,
              c.generation,
              {
                question,
                operationMode: "plan",
                intent: "screen.help",
                locale: "en",
                attachments: [],
                screenContext: { screen },
              },
              randomUUID(),
            );
            expect(r.messages.at(-1)?.text).toContain(
              "synthetic desktop reply",
            );
          } finally {
            domain.dispose();
          }
        },
        (raw) => {
          if (raw.includes(question)) requests.push(raw);
        },
      );
      expect(called).toBe(1);
      expect(requests.length).toBeGreaterThan(1);
      // Claude may make a tool-free auxiliary request for general (non-workspace) chats.
      const first = navigation ? requests[0] : requests.find(raw =>
        JSON.parse(raw).tools?.some((t: { name: string }) => t.name === reader),
      )!;
      const initial = JSON.parse(first);
      expect(initial.tools.map((t: { name: string }) => t.name)).toEqual(
        expect.arrayContaining([reader]),
      );
      const tools = initial.tools.map((t: { name: string }) => t.name);
      if (workspace)
        expect(tools).toEqual(
          expect.arrayContaining(["Skill", "Read", "Bash"]),
        );
      else
        expect(
          tools.filter(
            (name: string) =>
              ![reader, "mcp__goga_desktop__ask_desktop_user"].includes(name),
          ),
        ).toEqual([]);
      if (navigation) {
        const guide = articles.find(article => article.id === id)!;
        expect(guide.when).toMatch(/shared project header/i);
        expect(guide.when).toMatch(/topic selector/i);
        expect(first.split("\\n").some(line => line.includes(guide.when) && line.includes(id))).toBe(true);
        expect(first).toContain(JSON.stringify('"goga-ui-project"').slice(1, -1));
        expect(first).toContain(JSON.stringify('"Project"').slice(1, -1));
      } else {
        expect(first).toContain("goga-ui-processes");
      }
      for (const article of articles.filter((row) =>
        row.id.startsWith("goga-ui-"),
      )) {
        expect(
          first.includes(article.description),
          article.id + " description advertised",
        ).toBe(false);
      }
      expect(first.includes(marker)).toBe(false);
      expect(requests.some(raw => raw.includes(decoy))).toBe(false);
      expect(requests.slice(1).some((raw) => raw.includes(marker))).toBe(true);
      if (navigation) {
        // Stock Skill strips the frontmatter and sends the Markdown to the model.
        const markdown = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
        const escapedMarkdown = JSON.stringify(markdown).slice(1, -1);
        expect(requests.slice(1).some(raw => raw.includes(escapedMarkdown))).toBe(true);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
