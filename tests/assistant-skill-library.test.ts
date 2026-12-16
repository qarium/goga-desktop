import { afterEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AssistantSkillLibrary } from "../src/host/assistant/skill-library";
const clean: string[] = [];
afterEach(async () => {
  await Promise.all(
    clean.splice(0).map((p) => rm(p, { force: true, recursive: true })),
  );
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "/usr/bin/git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    {
      cwd,
      stdio: "pipe",
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    },
  );
async function fixture() {
  const base = await realpath(
    await mkdtemp(path.join(tmpdir(), "goga-skill-fixture-")),
  );
  clean.push(base);
  const home = path.join(base, "home"),
    repo = path.join(base, "upstream"),
    wc = path.join(base, "checkout");
  await mkdir(home);
  await mkdir(repo);
  git(repo, "init", "-b", "main");
  await mkdir(path.join(repo, "skills", "review"), { recursive: true });
  await writeFile(path.join(repo, "skills", "review", "SKILL.md"), "first");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "initial");
  git(base, "clone", repo, wc);
  return { home, repo, wc, root: path.join(wc, "skills") };
}
it("freezes names only; a real git pull and an explicit reread work without reattaching, even after Desktop reopens", async () => {
  const { repo, wc, home, root } = await fixture();
  const lib = new AssistantSkillLibrary(home);
  const picked = await lib.pick(root);
  await lib.add(picked.id, "Team");
  const chat = await lib.forChat("owner/connection", 0);
  expect(chat).toHaveLength(1);
  await writeFile(path.join(repo, "skills/review/SKILL.md"), "after-pull");
  await mkdir(path.join(repo, "skills/extra"));
  await writeFile(path.join(repo, "skills/extra/SKILL.md"), "new");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "update skills");
  git(wc, "pull", "--ff-only");
  expect(await chat[0].read()).toBe("after-pull");
  await writeFile(path.join(root, "review/SKILL.md"), "uncommitted");
  expect(await chat[0].read()).toBe("uncommitted");
  const again = new AssistantSkillLibrary(home);
  expect((await again.list()).map((f) => f.path)).toEqual([root]);
  expect(
    (await again.forChat("owner/connection", 0)).map((x) => x.skillName),
  ).toEqual(["review"]);
  expect(
    (await again.forChat("owner/connection", 1)).map((x) => x.skillName).sort(),
  ).toEqual(["extra", "review"]);
  expect(
    (await again.forChat("other", 0, { [picked.id]: ["extra"] })).map(
      (x) => x.skillName,
    ),
  ).toEqual(["review"]);
  expect(await again.forChat("off", 0, { [picked.id]: false })).toEqual([]);
});
it("rejects arbitrary registration, source replacement by a link and detached access; leaves originals untouched", async () => {
  const { home, root } = await fixture(),
    lib = new AssistantSkillLibrary(home);
  await expect(lib.add(root, "Not a ticket")).rejects.toThrow();
  const picked = await lib.pick(root);
  await lib.add(picked.id, "Team");
  const [skill] = await lib.forChat("session", 0);
  const marker = path.join(root, "review/SKILL.md");
  await unlink(marker);
  await writeFile(path.join(home, "other"), "not a skill");
  await symlink(path.join(home, "other"), marker);
  await expect(skill.read()).rejects.toThrow();
  await unlink(marker);
  await writeFile(marker, "back");
  await lib.remove(picked.id);
  await expect(skill.read()).rejects.toThrow();
  expect(await readFile(marker, "utf8")).toBe("back");
  expect(await lib.list()).toEqual([]);
});
it("keeps registered single skills and same-name skills in different folders distinct", async () => {
  const { home, base, root } = await fixture().then((f) => ({
    ...f,
    base: path.dirname(f.home),
  }));
  const lib = new AssistantSkillLibrary(home);
  expect(await lib.forChat("original-empty", 0)).toEqual([]);
  const first = await lib.pick(path.join(root, "review"));
  await lib.add(first.id, "Один");
  const secondRoot = path.join(base, "other", "review");
  await mkdir(secondRoot, { recursive: true });
  await writeFile(path.join(secondRoot, "SKILL.md"), "second");
  const second = await lib.pick(path.dirname(secondRoot));
  await lib.add(second.id, "Два");
  expect(await lib.forChat("original-empty", 0)).toEqual([]);
  const enabled = await lib.forChat("later", 0);
  expect(enabled.map((i) => i.skillName)).toEqual(["review", "review"]);
  expect(new Set(enabled.map((i) => i.name)).size).toBe(2);
  expect(await Promise.all(enabled.map((i) => i.read()))).toEqual([
    "first",
    "second",
  ]);
  const duplicate = await lib.pick(path.dirname(secondRoot));
  await expect(lib.add(duplicate.id, "Три")).rejects.toThrow();
  expect((await lib.list()).map((f) => f.id)).toEqual([first.id, second.id]);
});

it("addresses only enabled skill names in command position and resolves duplicate names explicitly", async () => {
  const { resolveSkillSlash: resolve, listSkillSlashCommands: list } =
    await import("../src/shared/assistant-skill-command");
  const builtins = ["goga-demonstration", "review"];
  const ext = [
    { name: "user-first", skillName: "review", folderName: "Team" },
    { name: "user-second", skillName: "review", folderName: "Team!" },
    { name: "user-third", skillName: "План ревью", folderName: "Мои" },
  ];
  expect(
    resolve("/goga-demonstration Сделай схему\nв цвете", builtins, ext),
  ).toEqual({
    kind: "match",
    id: "goga-demonstration",
    source: "builtin",
    args: "Сделай схему\nв цвете",
  });
  expect(resolve("/план-ревью", builtins, ext)).toEqual({
    kind: "match",
    id: "user-third",
    source: "external",
    args: "",
  });
  expect(resolve("/review", builtins, ext)).toEqual({
    kind: "ambiguous",
    commands: [
      "/goga-desktop:review",
      "/skill-id:user-first",
      "/skill-id:user-second",
    ],
  });
  expect(
    resolve("/review\r\n    keep indent", [], ext.slice(0, 1)),
  ).toMatchObject({ kind: "match", args: "    keep indent" });
  for (const row of list(builtins, ext))
    expect(resolve(row.command, builtins, ext)?.kind).toBe("match");
  expect(resolve("/team:review task", [], ext.slice(0, 1))).toMatchObject({
    kind: "match",
    id: "user-first",
    args: "task",
  });
  for (const text of [
    "    /review code",
    "\t/review code",
    "```sh\n/review\n```",
    "/Users/a/file",
    "/review/another",
    "https://example.invalid",
    "напиши /review",
    "‘/review’",
    "`/review`",
    "/план-ревью",
  ]) {
    expect(resolve(text, builtins, [])).toBeUndefined();
  }
});

it("suggests only enabled external skills, without changing how explicit builtin commands resolve", async () => {
  const { desktopSkillSlashIds: bundled, listSkillSlashCommands: list, resolveSkillSlash: resolve } =
    await import("../src/shared/assistant-skill-command");
  const screen = "goga-ui-project";
  const legacy = "goga-pipeline-yaml";
  const installed = [...bundled, "plain-built-in"];
  const external = [
    { name: "user-one", skillName: screen, folderName: "goga-desktop" },
    { name: "user-two", skillName: legacy, folderName: "Team" },
    { name: "user-three", skillName: "goga-personal", folderName: "Team" },
  ];
  expect(list(installed, [])).toEqual([]);
  const suggestions = list(installed, external);
  expect(suggestions.map(r => r.command)).toEqual(["/goga-personal", "/skill-id:user-one", "/team:" + legacy]);
  for (const { command } of suggestions)
    expect(resolve(command, installed, external)).toMatchObject({ kind: "match", source: "external" });
  for (const command of ["/" + screen, "/goga-desktop:" + screen, "/skill-id:" + screen])
    expect(resolve(command, installed, external)).toMatchObject({ kind: "match", source: "builtin", id: screen });
  for (const id of installed)
    expect(resolve("/goga-desktop:" + id, installed, external)).toMatchObject({ kind: "match", source: "builtin", id });
});
