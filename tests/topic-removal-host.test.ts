import { afterEach, expect, it, vi } from "vitest";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { topicRemovalFixture } from "./helpers/topic-removal-fixture";
import { gitIntegrationBudget } from "./helpers/git-integration";
import { TopicRemovalDomain } from "../src/host/topic-removal";
const ref = {
  full: "refs/heads/alpha",
  name: "alpha",
  commit: "a".repeat(40),
  remote: false,
};
const owner: any = {
  projectId: "p",
  year: "2026",
  topic: "alpha",
  branch: "alpha",
  contextId: "ctx-" + "1".repeat(64),
  revision: "11111111-1111-4111-8111-111111111111",
  path: "/copy",
  projectPath: "/repo",
  storageKind: "clone",
  ownership: "managed",
  state: "ready",
};
function fixture(action: "delete" | "clear" = "delete") {
  const domain = new TopicRemovalDomain(),
    order: string[] = [];
  let refs = [ref],
    owners = [owner],
    revision = "a".repeat(64);
  const access: any = {
    inventory: vi.fn(async () => ({
      projectId: "p",
      year: "2026",
      projectPath: "/repo",
      revision,
      refs,
      owners,
    })),
    diskOnlyRemaining: vi.fn(async () => new Set()),
    inspect: vi.fn(async () => ({
      head: "a".repeat(40),
      fingerprint: "b".repeat(64),
    })),
    prepareNative: vi.fn(async () => ({
      token: "native",
      details: ["delete alpha"],
      expiresAt: Date.now() + 120000,
    })),
    executeNative: vi.fn(async () => {
      order.push("goga");
      refs = [];
      revision = "b".repeat(64);
      return { status: "success", message: "done" };
    }),
    prepareCleanup: vi.fn(async () => {
      order.push("cleanup-preview");
      return {
        token: "cleanup",
        contextId: "one",
        stage: "prepared",
        details: [],
      };
    }),
  };
  const request: any = {
    projectId: "p",
    year: "2026",
    expectedRevision: revision,
    action,
    ...(action === "delete"
      ? { topics: ["alpha", "alpha"] }
      : { baseRef: "main" }),
  };
  return {
    domain,
    access,
    request,
    order,
    setRefs: (v: any) => {
      refs = v;
    },
    setOwners: (v: any) => {
      owners = v;
    },
    setRevision: (v: string) => {
      revision = v;
    },
  };
}
it("prepares without cleanup and only offers cleanup after successful Goga", async () => {
  const f = fixture();
  const plan = await f.domain.prepare(f.access, f.request);
  expect(f.order).toEqual([]);
  const r = await f.domain.execute(f.access, f.domain.take("p", plan.token));
  expect(f.order).toEqual(["goga", "cleanup-preview"]);
  expect(r.topics.status).toBe("success");
  expect(r.cleanup).toHaveLength(1);
  expect(f.access.prepareNative.mock.calls[0][0].topics).toEqual(["alpha"]);
  expect(() => f.domain.take("p", plan.token)).toThrow();
});
it.each(["partial", "failed"])(
  "never offers copy cleanup after native %s",
  async (status) => {
    const f = fixture();
    f.access.executeNative.mockResolvedValue({ status, message: "failed" });
    const p = await f.domain.prepare(f.access, f.request),
      r = await f.domain.execute(f.access, f.domain.take("p", p.token));
    expect(r.cleanup).toEqual([]);
    expect(f.access.prepareCleanup).not.toHaveBeenCalled();
    expect(r.copies[0].status).toBe("kept");
  },
);
it("a thrown/lost native result cannot cause cleanup or automatic repeat", async () => {
  const f = fixture();
  f.access.executeNative.mockRejectedValue(Error("lost ack"));
  const p = await f.domain.prepare(f.access, f.request),
    r = await f.domain.execute(f.access, f.domain.take("p", p.token));
  expect(r.topics.status).toBe("partial");
  expect(f.access.prepareCleanup).not.toHaveBeenCalled();
  expect(f.access.executeNative).toHaveBeenCalledTimes(1);
});
it("clear success with no disappearing refs leaves all copies alone", async () => {
  const f = fixture("clear");
  f.access.executeNative.mockResolvedValue({
    status: "success",
    message: "empty",
  });
  const p = await f.domain.prepare(f.access, f.request),
    r = await f.domain.execute(f.access, f.domain.take("p", p.token));
  expect(r.cleanup).toEqual([]);
  expect(f.access.prepareCleanup).not.toHaveBeenCalled();
});
it("does not clean a replaced owner or a recreated own branch", async () => {
  const f = fixture("clear");
  f.access.executeNative.mockImplementation(async () => {
    f.setRefs([]);
    f.setOwners([{ ...owner, contextId: "replacement" }]);
    return { status: "success", message: "done" };
  });
  const p = await f.domain.prepare(f.access, f.request),
    r = await f.domain.execute(f.access, f.domain.take("p", p.token));
  expect(r.cleanup).toEqual([]);
});
it("preserves copied data if post-state read fails after successful command", async () => {
  const f = fixture();
  f.access.executeNative.mockImplementation(async () => {
    f.access.inventory.mockRejectedValue(Error("read"));
    return { status: "success", message: "done" };
  });
  const p = await f.domain.prepare(f.access, f.request),
    r = await f.domain.execute(f.access, f.domain.take("p", p.token));
  expect(r.topics.status).toBe("partial");
  expect(r.cleanup).toEqual([]);
  expect(r.copies[0].status).toBe("kept");
});
it("stale context refuses the command itself and consumes its confirmation", async () => {
  const f = fixture(),
    p = await f.domain.prepare(f.access, f.request);
  f.setRevision("c".repeat(64));
  await expect(
    f.domain.execute(f.access, f.domain.take("p", p.token)),
  ).rejects.toThrow(/измен|устар/i);
  expect(f.access.executeNative).not.toHaveBeenCalled();
  expect(() => f.domain.take("p", p.token)).toThrow();
});
it("failed copy inspection does not ban clear, but preserves that copy", async () => {
  const f = fixture("clear");
  f.access.inspect.mockRejectedValue(Error("dirty"));
  const p = await f.domain.prepare(f.access, f.request),
    r = await f.domain.execute(f.access, f.domain.take("p", p.token));
  expect(r.topics.status).toBe("success");
  expect(r.cleanup).toEqual([]);
  expect(r.copies[0].status).toBe("kept");
});
it("clear never cleans clone-only topics that were absent before it ran", async () => {
  const f = fixture("clear");
  f.setRefs([]);
  const p = await f.domain.prepare(f.access, f.request),
    r = await f.domain.execute(f.access, f.domain.take("p", p.token));
  expect(r.cleanup).toEqual([]);
});
it("blocks explicitly selected copies that fail preflight until the user excludes them", async () => {
  const f = fixture();
  f.access.inspect.mockRejectedValue(Error("В копии есть активная сессия."));
  const p = await f.domain.prepare(f.access, f.request);
  expect(p.blocked?.[0]).toEqual({
    topic: "alpha",
    reason: "В копии есть активная сессия.",
  });
  await expect(
    f.domain.execute(f.access, f.domain.take("p", p.token)),
  ).rejects.toThrow();
  expect(f.access.executeNative).not.toHaveBeenCalled();
});

it("wrong project consumes a ticket without invoking native mutation", async () => {
  const f = fixture(),
    p = await f.domain.prepare(f.access, f.request);
  expect(() => f.domain.take("other", p.token)).toThrow();
  expect(() => f.domain.take("p", p.token)).toThrow();
  expect(f.access.executeNative).not.toHaveBeenCalled();
});
it("a recreated own branch after success keeps its associated copy", async () => {
  const f = fixture("clear");
  f.access.executeNative.mockImplementation(async () => {
    f.setRefs([{ ...ref, commit: "c".repeat(40) }]);
    return { status: "success", message: "done" };
  });
  const p = await f.domain.prepare(f.access, f.request),
    r = await f.domain.execute(f.access, f.domain.take("p", p.token));
  expect(r.cleanup).toEqual([]);
  expect(f.access.prepareCleanup).not.toHaveBeenCalled();
});

it("never reports a confirmed deletion when the selected branch without a copy still exists", async () => {
  const f = fixture();
  f.setOwners([]);
  f.access.executeNative.mockResolvedValue({
    status: "success",
    message: "ok",
  });
  const p = await f.domain.prepare(f.access, f.request);
  const result = await f.domain.execute(f.access, f.domain.take("p", p.token));
  expect(result.topics.status).toBe("partial");
  expect(result.topics.message).toContain("alpha");
  expect(result.cleanup).toEqual([]);
});

it("a branch on a remote other than origin is not a selected deletion target", async () => {
  const f = fixture();
  const upstream = {
    ...ref,
    remote: true,
    name: "upstream/alpha",
    full: "refs/remotes/upstream/alpha",
  };
  f.setRefs([ref, upstream]);
  f.access.executeNative.mockImplementation(async () => {
    f.setRefs([upstream]);
    return { status: "success", message: "removed locally" };
  });
  const p = await f.domain.prepare(f.access, f.request);
  const result = await f.domain.execute(f.access, f.domain.take("p", p.token));
  expect(result.topics.status).toBe("success");
  expect(result.cleanup).toHaveLength(1);
});

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it.each(["configured base", "only other local branch"])(
  "confirms deletion of the current old taskless topic and switches to the %s",
  async (base) => {
    const f = await topicRemovalFixture(cleanups);
    if (base === "only other local branch") {
      await f.git(["branch", "-d", "alpha"]);
      await writeFile(path.join(f.repo, ".goga/config.yml"), "topics: {}\n");
      await f.git(["add", ".goga/config.yml"]);
      await f.git(["commit", "-m", "no configured base"]);
    }
    const topic = "no-task";
    const history = path.join(f.repo, ".goga/history/2026", topic);
    await f.git(["switch", "-c", topic]);
    await mkdir(history);
    const request = {
      projectId: f.project.id,
      year: "2026",
      action: "delete" as const,
      topics: [topic],
    };
    f.mockNativeMutation(async (args) => {
      expect(args).toEqual([
        "topics",
        "--year",
        "2026",
        "delete",
        ":" + topic,
        "--yes",
      ]);
      expect(await f.git(["branch", "--show-current"])).toBe("main");
      await f.git(["branch", "-D", topic]);
      await rm(history, { recursive: true });
    });

    const preview = await f.service.prepareTopicRemoval(request);
    expect(preview.details.join(" ")).toContain("main");
    expect(await f.git(["branch", "--show-current"])).toBe(topic);
    expect(f.calls).toEqual([]);

    const result = await f.service.executeTopicRemoval({
      projectId: f.project.id,
      token: preview.token,
    });
    expect(result.topics.status, result.topics.message).toBe("success");
    expect(await f.git(["branch", "--show-current"])).toBe("main");
    expect(await f.git(["for-each-ref", "refs/heads/" + topic])).toBe("");
    await expect(access(history)).rejects.toMatchObject({ code: "ENOENT" });
  },
  gitIntegrationBudget(15000),
);

it(
  "does not switch or delete when unsaved files appear after confirmation",
  async () => {
    const f = await topicRemovalFixture(cleanups);
    const topic = "no-task";
    await f.git(["switch", "-c", topic]);
    await mkdir(path.join(f.repo, ".goga/history/2026", topic));
    const preview = await f.service.prepareTopicRemoval({
      projectId: f.project.id,
      year: "2026",
      action: "delete",
      topics: [topic],
    });
    await writeFile(path.join(f.repo, "unsaved.txt"), "keep");
    const result = await f.service.executeTopicRemoval({
      projectId: f.project.id,
      token: preview.token,
    });
    expect(result.topics.status).not.toBe("success");
    expect(await f.git(["branch", "--show-current"])).toBe(topic);
    await expect(
      access(path.join(f.repo, "unsaved.txt")),
    ).resolves.toBeUndefined();
    expect(f.calls).toEqual([]);
  },
  gitIntegrationBudget(15000),
);
