import path from "node:path";
import { access, mkdtemp, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { navigationEnvironment } from "./assets";
import { NavigationSetupError } from "./bindings";

type ModelResolver = (options: {
  root: string;
  relativeSource: string;
  assets: string;
  cache: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}) => Promise<{
  key: string;
  javaHome: string;
  sandboxProfile: string;
  environment: Record<string, string>;
  documentVisible: (p: string) => boolean;
}>;

interface Visit {
  cache?: Promise<string>;
  lifetime: AbortController;
  drained: Promise<void>;
}

/** A visit owns an off-tree Gradle model cache. Retiring its model never deletes
 * a project cache or a directory supplied by the renderer. */
export class KotlinVisits {
  private readonly visits = new Map<string, Visit>();
  // Bindings may return "stale" as soon as a query is aborted. The previous
  // Gradle process and its daemon still have to physically drain before the
  // next owner (or a second F12 of this owner) may prepare another model.
  private physicalTail = Promise.resolve();
  constructor(
    private readonly resources: string,
    private readonly resolveModel: ModelResolver,
  ) {}
  async resolve(
    lease: string,
    root: string,
    relativeSource: string,
    projectEnv: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    let visit = this.visits.get(lease);
    if (!visit) {
      visit = { lifetime: new AbortController(), drained: Promise.resolve() };
      this.visits.set(lease, visit);
    }
    const owner = visit;
    const active = signal
      ? AbortSignal.any([owner.lifetime.signal, signal])
      : owner.lifetime.signal;
    const next = this.physicalTail.then(() => {
      active.throwIfAborted();
      return this.prepare(owner, root, relativeSource, projectEnv, active);
    });
    owner.drained = this.physicalTail = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  private async prepare(
    visit: Visit,
    root: string,
    relativeSource: string,
    projectEnv: NodeJS.ProcessEnv,
    signal: AbortSignal,
  ) {
    const assets = path.join(this.resources, "kotlin");
    const server = path.join(assets, "server", "bin", "kotlin-language-server");
    try {
      await access(server, constants.X_OK);
    } catch {
      throw new NavigationSetupError("server-unavailable");
    }
    signal.throwIfAborted();
    const dir = (visit.cache ??= mkdtemp(
      path.join(tmpdir(), "goga-kotlin-visit-"),
    ).catch((e) => {
      delete visit.cache;
      throw e;
    }));
    const env = navigationEnvironment(projectEnv);
    signal.throwIfAborted();
    let model: Awaited<ReturnType<ModelResolver>>;
    try {
      const cache = await dir;
      signal.throwIfAborted();
      model = await this.resolveModel({
        root,
        relativeSource,
        assets,
        cache,
        env,
        signal,
      });
    } catch (e) {
      signal.throwIfAborted();
      if (e instanceof NavigationSetupError) throw e;
      const reason = (e as NodeJS.ErrnoException | null)?.code;
      if (
        reason === "kotlin-jdk-unavailable" ||
        reason === "kotlin-gradle-unavailable"
      )
        throw new NavigationSetupError(reason);
      throw new NavigationSetupError("kotlin-model-unavailable");
    }
    signal.throwIfAborted();
    return {
      key: model.key,
      launch: async () => ({
        root,
        language: "kotlin" as const,
        command: "/usr/bin/sandbox-exec",
        args: ["-p", model.sandboxProfile, server],
        env: { ...env, ...model.environment, JAVA_HOME: model.javaHome },
        documentVisible: model.documentVisible,
      }),
    };
  }
  async release(lease: string) {
    const visit = this.visits.get(lease);
    if (!visit) return;
    this.visits.delete(lease);
    visit.lifetime.abort();
    await visit.drained;
    const owned = await visit.cache?.catch(() => undefined);
    if (owned) await rm(owned, { recursive: true, force: true });
  }
}
