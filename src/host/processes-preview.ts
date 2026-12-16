import { t } from "../shared/i18n";
import path from "node:path";
import { readFile, readdir, realpath, open } from "node:fs/promises";
import { spawn } from "node:child_process";
import { peekWorkflowProfile } from "./parsers";
import {
  readProcessSource,
  validateProcessSource,
  type ProcessWorkspaceRoots,
} from "./processes-sources";
import type {
  ProcessOrigin,
  ProcessPreviewRequest,
  ProcessPreviewResult,
} from "../shared/processes";
export { listProcessSources, readProcessSource } from "./processes-sources";

export interface ProcessPreviewContext extends ProcessWorkspaceRoots {
  /** Resolved by HostService using the launch settings (never from renderer). */
  gogaBin: string;
  envProfile?: string;
  signal?: AbortSignal;
  searchPath?: string;
}
const ENGINE = "2.1.6";
// Only verified preview-equivalent revisions, tied to a specific bundled engine.
// See scripts/processes/README.md for the source parity check.
const compilerEquivalents = [
  {
    engine: "2.1.6",
    version: "2.1.5.dev24",
    commit: "c2dd9814e91dd25b2e74317448f966a3429fe788",
  },
];
function supportsPreview(version: string | null): boolean {
  if (version === ENGINE) return true;
  const match = version?.match(/^([^+]+)\+g([0-9a-f]{9,40})$/);
  return (
    !!match &&
    compilerEquivalents.some(
      (entry) =>
        entry.engine === ENGINE &&
        entry.version === match[1] &&
        entry.commit.startsWith(match[2]),
    )
  );
}
function base(
  status: ProcessPreviewResult["status"],
  phase: string,
  message: string,
): ProcessPreviewResult {
  return {
    status,
    stages: [],
    renderedWorkflow: null,
    appliedWorkflow: null,
    profileName: null,
    profileSource: null,
    completeness: "static-no-hooks",
    diagnostic: { phase, message },
  };
}
function validate(req: ProcessPreviewRequest) {
  if (!req || typeof req !== "object")
    throw Error(t("processEngine.invalidRequest"));
  validateProcessSource({
    kind: "pipeline",
    origin: req.pipelineOrigin ?? "project",
    name: req.pipeline,
  });
  if (req.workflow !== null && req.workflow !== "")
    validateProcessSource({
      kind: "workflow",
      origin: "project",
      name: req.workflow,
    });
  if (req.profile !== null && req.profile !== "")
    validateProcessSource({
      kind: "profile",
      origin: req.profileOrigin ?? "project",
      name: req.profile,
    });
  if (
    req.profileOrigin !== undefined &&
    req.profileOrigin !== "project" &&
    req.profileOrigin !== "home"
  )
    throw Error(t("processEngine.invalidOrigin"));
  if (
    req.drafts &&
    (typeof req.drafts !== "object" ||
      Object.entries(req.drafts).some(
        ([k, v]) =>
          !["pipeline", "workflow", "profile"].includes(k) ||
          typeof v !== "string",
      ))
  )
    throw Error(t("processEngine.invalidDrafts"));
}
async function head(file: string, count: number) {
  const fd = await open(file, "r");
  try {
    if (!(await fd.stat()).isFile()) return "";
    const b = Buffer.alloc(count);
    const r = await fd.read(b, 0, b.length, 0);
    return b.subarray(0, r.bytesRead).toString("utf8");
  } finally {
    await fd.close();
  }
}
/** Inspect installation metadata only. Never run a configured launcher for preview.
 * A container/wrapper/executable with no identifiable version is not evidence
 * that the selected runtime matches the bundled compiler. */
export async function processEngineVersion(
  ctx: ProcessPreviewContext,
): Promise<string | null> {
  const bin = ctx.gogaBin || "goga";
  let exe: string | undefined;
  if (path.isAbsolute(bin)) exe = await realpath(bin).catch(() => undefined);
  else if (bin === "goga") {
    const paths = [
      ...(ctx.searchPath ?? process.env.PATH ?? "").split(path.delimiter),
      path.join(ctx.home, ".local/bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ];
    for (const dir of paths) {
      if (!path.isAbsolute(dir)) continue;
      exe = await realpath(path.join(dir, bin)).catch(() => undefined);
      if (exe) break;
    }
  }
  if (!exe) return null;
  const entry = await head(exe, 2048).catch(() => "");
  const python = entry
    .split(/[\r\n]/, 1)[0]
    .match(/^#!(\/.+\/python(?:[.\d]+)?)$/)?.[1];
  if (!python || !/^from goga\.cli import app\s*$/m.test(entry)) return null;
  const prefix = path.dirname(path.dirname(python));
  const lib = path.join(prefix, "lib");
  for (const py of (await readdir(lib).catch(() => [])).filter((n) =>
    /^python3\.\d+$/.test(n),
  )) {
    const site = path.join(lib, py, "site-packages");
    const matches = (await readdir(site).catch(() => [])).filter((n) =>
      /^goga-[0-9][\w.\-+]*\.dist-info$/.test(n),
    );
    if (matches.length !== 1) continue;
    const meta = await head(
      path.join(site, matches[0], "METADATA"),
      4096,
    ).catch(() => "");
    if (/^Name:\s*goga\s*$/im.test(meta))
      return meta.match(/^Version:\s*([^\r\n]+)$/im)?.[1].trim() ?? null;
  }
  return null;
}
function runtimePath() {
  return process.resourcesPath && !process.defaultApp
    ? path.join(process.resourcesPath, "processes-runtime")
    : path.resolve(__dirname, "../dist-electron/processes-runtime");
}
function allowPath(v: string) {
  // Mac path literals are Scheme strings. Never accept control characters.
  if (!path.isAbsolute(v) || /[\x00-\x1f\x7f]/.test(v))
    throw Error(t("processEngine.invalidRuntime"));
  return JSON.stringify(v);
}
/** No project/other home/network read grants, no file writes, no fork, no
 * Docker or project hooks. Compiler input is passed on stdin; compiled data
 * is returned on the inherited pipe, not published to any project path. */
export async function executeProcessPreview(
  runtime: string,
  payload: unknown,
  signal?: AbortSignal,
): Promise<ProcessPreviewResult | { needsProfile: string }> {
  if (process.platform !== "darwin")
    throw Error(t("processEngine.requiresMac"));
  signal?.throwIfAborted();
  const dir = await realpath(runtime).catch(() => {
    throw Error(t("processEngine.notInstalled"));
  });
  const manifest = JSON.parse(
    await readFile(path.join(dir, "manifest.json"), "utf8"),
  );
  if (
    manifest.contract !== 1 ||
    manifest.engine !== ENGINE ||
    manifest.arch !== process.arch
  )
    throw Error(t("processEngine.incompatible"));
  const py = path.join(dir, "bin/python3.14");
  const policy = [
    "(version 1)",
    "(deny default)",
    '(import "dyld-support.sb")',
    "(allow sysctl-read)",
    "(allow signal (target self))",
    "(allow process-exec (literal " + allowPath(py) + "))",
    "(allow file-read* file-map-executable (subpath " +
      allowPath(dir) +
      ') (subpath "/System/Library") (subpath "/usr/lib") (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/null"))',
    "(allow file-read-metadata (path-ancestors " +
      allowPath(dir) +
      ') (literal "/") (literal "/System") (literal "/usr") (literal "/dev"))',
  ].join("\n");
  return await new Promise((resolve, reject) => {
    const ch = spawn(
      "/usr/bin/sandbox-exec",
      ["-p", policy, py, "-I", "-S", "-B", path.join(dir, "preview.py")],
      {
        cwd: "/",
        env: { LANG: "en_US.UTF-8", HOME: "/var/empty" },
        killSignal: "SIGKILL",
        stdio: ["pipe", "pipe", "pipe"],
        signal,
      },
    );
    const out: Buffer[] = [];
    let n = 0,
      err = "",
      limit = "";
    const stop = (msg: string) => {
      if (!limit) {
        limit = msg;
        ch.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => stop(t("processEngine.timeout")), 20000);
    timer.unref();
    ch.stdout.on("data", (b: Buffer) => {
      n += b.length;
      if (n > 32 * 1024 * 1024) {
        stop(t("processEngine.output"));
        return;
      }
      out.push(b);
    });
    ch.stderr.on("data", (b: Buffer) => {
      if (err.length < 1200)
        err += b.toString("utf8").slice(0, 1200 - err.length);
    });
    ch.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    ch.stdin.on("error", () => {
      /* close/error determines the outcome */
    });
    ch.on("close", (code, sig) => {
      clearTimeout(timer);
      if (code !== 0 || limit) {
        reject(
          Error(
            limit ||
              err.trim() ||
              t("processEngine.exited", { status: String(code ?? sig) }),
          ),
        );
        return;
      }
      try {
        const v = JSON.parse(Buffer.concat(out).toString("utf8"));
        if (
          !v ||
          typeof v !== "object" ||
          (!("needsProfile" in v) &&
            (!["ready", "error"].includes(v.status) ||
              !Array.isArray(v.stages)))
        )
          throw Error(t("processEngine.badResponse"));
        resolve(v);
      } catch (e) {
        reject(e);
      }
    });
    ch.stdin.end(JSON.stringify(payload));
  });
}
export async function runProcessPreview(
  ctx: ProcessPreviewContext,
  req: ProcessPreviewRequest,
): Promise<ProcessPreviewResult> {
  validate(req);
  try {
    ctx.signal?.throwIfAborted();
    const version = await processEngineVersion(ctx);
    if (!supportsPreview(version))
      return base(
        "unavailable",
        "runtime",
        version
          ? t("processEngine.version", { version, engine: ENGINE })
          : t("processEngine.noVersion", { engine: ENGINE }),
      );
    const read = async (
      kind: "pipeline" | "workflow" | "profile",
      name: string,
      origin: ProcessOrigin,
    ) => readProcessSource(ctx, { kind, name, origin });
    let pipeText = req.drafts?.pipeline;
    if (pipeText === undefined) {
      let p = await read(
        "pipeline",
        req.pipeline,
        req.pipelineOrigin ?? "project",
      );
      if (!p.exists && !req.pipelineOrigin)
        p = await read("pipeline", req.pipeline, "home");
      if (!p.exists)
        return base(
          "error",
          "source",
          t("processEngine.pipelineMissing", { name: req.pipeline }),
        );
      pipeText = p.text;
    }
    const workflowName = req.workflow === null ? req.pipeline : req.workflow;
    let workflowText: string | null = null;
    if (workflowName) {
      if (
        req.drafts?.workflow !== undefined &&
        (!req.draftWorkflowName || req.draftWorkflowName === workflowName)
      )
        workflowText = req.drafts.workflow;
      else {
        const w = await read("workflow", workflowName, "project");
        workflowText = w.exists ? w.text : null;
        if (!w.exists && req.workflow)
          return base(
            "error",
            "source",
            t("processEngine.workflowMissing", { name: workflowName }),
          );
      }
    }
    const localRuntime =
      process.resourcesPath && !process.defaultApp
        ? runtimePath()
        : path.resolve(process.cwd(), "dist-electron/processes-runtime");
    const exec = async (name: string | null) => {
      let profileText: string | null = null,
        profileOrigin: ProcessOrigin | null = null;
      if (name && workflowText !== null) {
        let o = req.profileOrigin ?? "project";
        let p = await read("profile", name, o);
        if (!p.exists && !req.profileOrigin) {
          o = "home";
          p = await read("profile", name, o);
        }
        if (p.exists) {
          profileOrigin = o;
          profileText = p.text;
        }
        if (
          req.drafts?.profile !== undefined &&
          (!req.draftProfileName || req.draftProfileName === name) &&
          (o === "project" || (req.draftProfileName === name && p.exists))
        ) {
          profileText = req.drafts.profile;
          profileOrigin = o;
        }
      }
      return await executeProcessPreview(
        localRuntime,
        {
          pipelineText: pipeText,
          workflowText,
          workflowName,
          profile: req.profile,
          envProfile: ctx.envProfile ?? "",
          profileDocName: name,
          profileOrigin,
          profileText,
        },
        ctx.signal,
      );
    };
    const hint =
      workflowText === null
        ? null
        : req.profile?.trim() ||
          ctx.envProfile?.trim() ||
          peekWorkflowProfile(workflowText) ||
          null;
    let result = await exec(hint);
    // The native resolver wins. A mismatch asks the host for exactly one source.
    if ("needsProfile" in result) result = await exec(result.needsProfile);
    if ("needsProfile" in result) throw Error(t("processEngine.resolve"));
    return result;
  } catch (e) {
    ctx.signal?.throwIfAborted();
    return base(
      "unavailable",
      "preview",
      e instanceof Error ? e.message : t("processEngine.unavailable"),
    );
  }
}
