// Synthetic visual-only bridge. No real filesystem/process operations. Not packaged.
const mode =
  process.argv.find((v) => v.startsWith("--goga-ux-mode="))?.split("=")[1] ||
  "initial";
import { contextBridge } from "electron";
const project = {
  id: "fixture",
  name: "goga",
  path: "/fixture/goga",
};
const owner = (topic: string, char: string, branch = topic, year = "2026") => ({
  projectId: project.id,
  year,
  topic,
  branch,
  contextId: "ctx-" + char.repeat(64),
  revision: "00000000-0000-4000-8000-000000000001",
  repositoryKey: "a".repeat(64),
  projectPath: project.path,
  gitCommonDir: "/fixture/clones/" + topic + "/.git",
  path: "/fixture/clones/" + topic,
  ownership: "managed",
  storageKind: "clone",
  state: "ready",
});
const a = owner("feature-test", "a", "feature/test"),
  b = owner("backoff-for-llm-backend", "b"),
  c = owner("fix-step-cache", "c"),
  d = owner("step-memory", "d");
if (mode === "missing") a.state = "missing";
if (mode === "legacy") a.storageKind = "linked";
const previous = owner(b.topic, "e", b.branch, "2025");
let refs =
  mode === "initial"
    ? []
    : [a, b, c, d, ...(mode === "years" ? [previous] : [])];
const calls: { method: string; contextId?: string; identity?: unknown }[] = [];
const history = {
  id: "history-a",
  kind: "pipeline",
  projectId: project.id,
  pipeline: "develop",
  pipelineName: "Разработка и ревью",
  pipelineDescription: "Выполнение задачи, ревью и доработка по замечаниям.",
  topic: a.topic,
  branch: a.branch,
  context: a,
  status: "exited",
  startedAt: "2026-10-20T10:00:00Z",
  workflow: null,
  profile: null,
  output: {
    text: "Синтетическая история. Настоящих процессов нет.",
    truncated: false,
  },
};
const live = (ref: any, kind: string) => ({
  id: kind + "-" + ref.topic,
  kind,
  projectId: project.id,
  pipeline: kind === "build" ? "Сборка" : "develop",
  pipelineName: "Разработка и ревью",
  topic: ref.topic,
  branch: ref.branch,
  context: ref,
  status: "running",
  startedAt: "2026-10-20T11:00:00Z",
  workflow: null,
  profile: null,
  ...(kind === "build"
    ? { build: { planPath: "docs/plans/build.md", clean: false } }
    : {}),
});
let runs: any[] =
  mode === "initial"
    ? []
    : [
        history,
        ...(mode === "same-build"
          ? [live(a, "build")]
          : mode === "pipeline"
            ? [live(a, "pipeline")]
            : [live(b, "build")]),
      ];
const runListeners = new Set<(value: any[]) => void>(),
  focusListeners = new Set<(id: string) => void>();
let sync = "new";
const scoped = (method: string, scope: any) => {
  if (typeof scope === "string" && scope === project.id) {
    calls.push({ method });
    return a;
  }
  if (
    !scope ||
    typeof scope !== "object" ||
    !refs.some((r) => r.contextId === scope.contextId)
  )
    throw Error("Fixture scope violation: " + method);
  calls.push({ method, contextId: scope.contextId });
  return refs.find((r) => r.contextId === scope.contextId)!;
};
const row = (r: any) => ({
  topic: r.topic,
  branch: r.branch,
  current: r === a,
  remote: false,
  hosts: [r.branch],
  statuses: ["published"],
  todo: "Задача " + r.topic,
  divergence: null,
});
const board = (scope: any) => ({
  projectId: project.id,
  year: "2026",
  revision: "fixture-board",
  currentBranch: typeof scope === "object" ? scope.branch : a.branch,
  currentTopic:
    typeof scope === "object"
      ? { topic: scope.topic, branch: scope.branch, remote: false }
      : { topic: a.topic, branch: a.branch, remote: false },
  baseRef: "main",
  branches: ["main", a.branch, b.branch, c.branch, d.branch],
  dirty: false,
  active: false,
  entries: [a, b, c, d].map(row),
  records: [
    ...[a, b, c, d].map(row),
    ...["0.0.x", a.branch, c.branch, d.branch].map((branch) => ({
      ...row(b),
      branch,
      current: false,
    })),
    { ...row(c), branch: d.branch, current: false },
  ],
  remoteEntries: [],
  remoteRecords: [],
});
contextBridge.exposeInMainWorld("uxFixture", {
  mode,
  calls: () => calls,
  focusHistory: () => focusListeners.forEach((fn) => fn("history-a")),
  finishActive: () => {
    runs = runs.map((r) =>
      r.status === "running" ? { ...r, status: "stopped" } : r,
    );
    runListeners.forEach((fn) => fn(runs));
  },
  runs: () => runs.length,
  launches: () =>
    calls.filter((c) => c.method === "launch" || c.method === "launchBuild")
      .length,
});
const api: any = {
  listProjects: async () => [project],
  chooseProject: async () => null,
  runs: async () => runs,
  onRuns: (fn: any) => {
    runListeners.add(fn);
    return () => runListeners.delete(fn);
  },
  onFocusRun: (fn: any) => {
    focusListeners.add(fn);
    return () => focusListeners.delete(fn);
  },
  onViewError: () => () => {},
  selectRun: async () => {},
  listTopicContexts: async () => refs,
  ensureTopicContext: async (identity: any) => {
    calls.push({ method: "ensureTopicContext", identity });
    let r = refs.find(
      (r) =>
        r.topic === identity.topic &&
        r.branch === identity.branch &&
        r.year === identity.year,
    );
    if (!r) {
      r = a;
      refs.push(r);
    }
    return r;
  },
  createTopicContext: async () => {
    calls.push({ method: "createTopicContext" });
    throw Error(
      "Forbidden: create only unit-tested, never in screenshot harness",
    );
  },
  resolveTopicContext: async (ref: any) => scoped("resolveTopicContext", ref),
  selectTopicContext: async () => {},
  readTopicBoard: async (scope: any) => board(scope),
  readTopicDetails: async (scope: any) => {
    const ref = scoped("readTopicDetails", scope);
    return {
      text: "Задача " + ref.topic,
      version: "task-v",
      editable: true,
      exists: true,
      path: ".goga/history/2026/" + ref.topic + "/todo.md",
    };
  },
  readProjectSettings: async () => ({
    value: { executable: "goga", profile: "", env: [] },
    version: "settings",
    profiles: [],
  }),
  listSettings: async () => ({ profiles: [] }),
  discover: async (scope: any) => {
    const ref = scoped("discover", scope);
    return {
      pipelines: [
        {
          id: "develop",
          name: "Разработка и ревью",
          description: "Определение из выбранного клона",
        },
      ],
      topics: [],
      currentBranch: ref.branch,
      baseRef: "main",
      branches: ["main", ref.branch],
      workflows: ["quality"],
      profiles: [],
    };
  },
  readTopicTask: async (request: any) => {
    const ref = scoped("readTopicTask", request.context);
    return {
      text: "Задача " + ref.topic,
      version: "task-v",
      exists: true,
      path: "todo.md",
    };
  },
  checkoutBranch: async (scope: any) => scoped("checkoutBranch", scope).branch,
  preview: async (request: any) => {
    scoped("preview", request.context);
    return {
      token: "preview",
      stages: [
        { id: "develop", title: "Разработка" },
        { id: "review", title: "Ревью" },
      ],
      profile: null,
      workflow: null,
    };
  },
  buildContext: async (scope: any) => {
    const ref = scoped("buildContext", scope);
    return {
      revision: "build-v",
      branch: ref.branch,
      capabilities: [
        "workflow",
        "profile",
        "clean",
        "update",
        "skip-review",
        "no-skip-review",
      ],
      defaults: { skipReview: false, profile: "" },
      branches: ["main", ref.branch],
      workflows: ["quality"],
      profiles: [],
      historyPlan: { path: "docs/plans/build.md" },
    };
  },
  readBuildPlan: async (scope: any, path: string) => {
    scoped("readBuildPlan", scope);
    return {
      path,
      text: "# Fixture plan\n\nВыполнить реализацию и проверки.",
      version: "plan-v",
    };
  },
  listBuildFiles: async (scope: any, directory: string) => {
    scoped("listBuildFiles", scope);
    return {
      directory,
      entries: [{ name: "plan.md", path: "plan.md", directory: false }],
    };
  },
  topicSyncStatus: async (ref: any) => ({
    ...scoped("topicSyncStatus", ref),
    status: sync,
    waitingRunIds: [],
    reasons: [],
    updatedAt: "now",
  }),
  syncTopicContext: async (ref: any) => {
    sync = "synced";
    return {
      ...scoped("syncTopicContext", ref),
      status: sync,
      waitingRunIds: [],
      reasons: ["manual"],
      updatedAt: "now",
    };
  },
  retryContextSync: async (ref: any) => ({
    ...scoped("retryContextSync", ref),
    status: "synced",
    waitingRunIds: [],
    reasons: [],
    updatedAt: "now",
  }),
  prepareContextApply: async (ref: any) => ({
    ...scoped("prepareContextApply", ref),
    token: "apply-a",
    sourceOid: "a".repeat(40),
    targetBranch: "main",
    targetOid: "b".repeat(40),
    canApply: true,
    files: ["docs/feature.md"],
  }),
  listProjectTools: async (ref: any) => {
    scoped("listProjectTools", ref);
    return [];
  },
  listProjectProfiles: async (ref: any) => {
    scoped("listProjectProfiles", ref);
    return [];
  },
  listProjectWorkflows: async (ref: any) => {
    scoped("listProjectWorkflows", ref);
    return [];
  },
  listProjectPipelines: async (ref: any) => {
    scoped("listProjectPipelines", ref);
    return [];
  },
  listWorkflowSuggestions: async (ref: any) => {
    scoped("listWorkflowSuggestions", ref);
    return [];
  },
  readProjectDocument: async (ref: any) => {
    scoped("readProjectDocument", ref);
    return {
      text: "# Clone configuration\n",
      version: "doc-v",
      exists: true,
      relativePath: ".goga/config.yml",
    };
  },
  launch: async () => {
    calls.push({ method: "launch" });
    throw Error(
      "Forbidden: no real or synthetic launches in screenshot harness",
    );
  },
  launchBuild: async () => {
    calls.push({ method: "launchBuild" });
    throw Error("Forbidden: no launches");
  },
  closeRun: async () => {
    throw Error("Forbidden: no run removal");
  },
  stopRun: async () => {
    throw Error("Forbidden: no stop");
  },
  applyContext: async () => {
    throw Error("Forbidden: preview only");
  },
  deleteContext: async () => {
    throw Error("Forbidden: no deletion");
  },
};
import fixture from "./fixtures/overview.json";
let fileVersion = 0;
const data: Record<string, any> = structuredClone(fixture.files);
const extraFolders = new Set<string>();
const counts: Record<string, number> = {};
const called = (m: string) => (counts[m] = (counts[m] ?? 0) + 1);
const document = (p: string) => {
  if (!data[p]) throw Error("Тестовый файл отсутствует");
  return {
    relativePath: p,
    text: data[p].content,
    version: String(data[p].version ?? "baseline"),
    exists: true,
  };
};
const directory = (p: string) => {
  const dirs = new Map<string, any>();
  for (const target of [...Object.keys(data), ...extraFolders]) {
    if (p && !target.startsWith(p + "/")) continue;
    const remainder = p ? target.slice(p.length + 1) : target;
    if (!remainder) continue;
    const first = remainder.split("/")[0],
      id = p ? p + "/" + first : first;
    dirs.set(id, {
      path: id,
      name: first,
      kind:
        remainder.includes("/") || extraFolders.has(id) ? "directory" : "file",
    });
  }
  return {
    path: p,
    entries: [...dirs.values()].sort(
      (a, b) =>
        Number(b.kind === "directory") - Number(a.kind === "directory") ||
        a.name.localeCompare(b.name),
    ),
    truncated: false,
  };
};
Object.assign(api, {
  listOverviewDirectory: async (_s: any, p: string) => {
    called("tree");
    return directory(p);
  },
  searchOverviewFiles: async (_s: any, p: string, q: string) => {
    called("search");
    return {
      path: p,
      entries: Object.keys(data)
        .filter(
          (f) =>
            (!p || f.startsWith(p + "/")) &&
            f.toLowerCase().includes(q.toLowerCase()),
        )
        .map((f) => ({ path: f, name: f.split("/").at(-1), kind: "file" })),
      truncated: false,
    };
  },
  readOverviewFile: async (_s: any, p: string) => {
    called("file");
    return document(p);
  },
  saveOverviewFile: async (
    _s: any,
    p: string,
    text: string,
    version: string,
  ) => {
    called("save");
    if (document(p).version !== version) throw Error("Файл изменён извне");
    data[p] = { ...data[p], content: text, version: ++fileVersion };
    return document(p);
  },
  createOverviewEntry: async (_s: any, p: string, kind: string, text = "") => {
    called("create");
    if (data[p] || extraFolders.has(p)) throw Error("Уже существует");
    if (kind === "directory") {
      extraFolders.add(p);
      return null;
    }
    data[p] = { path: p, content: text, version: ++fileVersion };
    return document(p);
  },
  readOverviewSchema: async () => {
    called("schema");
    return fixture.schema;
  },
  readOverviewContract: async (_s: any, p: string) => {
    called("contract");
    return (fixture.contracts as any)[p] ?? {};
  },
  reportOverviewCloseState: async () => {},
  readGitSummary: async (scope: any) => ({
    scope,
    branch: "main",
    changedFiles: 0,
    conflicts: 0,
  }),
  readGitWorkspace: async (scope: any) => ({
    scope,
    root: project.path,
    revision: "a".repeat(64),
    head: "b".repeat(40),
    branch: "main",
    upstream: null,
    ahead: 0,
    behind: 0,
    operation: "none",
    files: [],
  }),
  readGitHistoryRefs: async () => ({
    branch: "main",
    refs: [],
    head: "b".repeat(40),
  }),
  readGitBranches: async () => ({
    branch: "main",
    local: [],
    remote: [],
    remotes: [],
    operation: "none",
    dirty: false,
  }),
  terminal: {},
});
contextBridge.exposeInMainWorld("overviewFixture", {
  counts: () => ({ ...counts }),
  mutate: (p: string, text: string) => {
    data[p] = { ...data[p], content: text, version: ++fileVersion };
  },
  source: (p: string) => document(p),
});
contextBridge.exposeInMainWorld("goga", api);
