import path from "node:path";
import { interruptible } from "./session";
import { swiftIndexMissing } from "./swift-toolchain";
import { stat } from "node:fs/promises";
import {
  navLanguages,
  type NavActivation,
  type NavDocument,
  type NavLanguage,
  type NavPoint,
  type NavResult,
} from "../../shared/overview-navigation";
import type { NavigationController } from "./controller";

type Controller = Pick<
  NavigationController,
  "activate" | "release" | "dispose" | "definition"
>;
type Launch = Awaited<ReturnType<Parameters<Controller["activate"]>[1]>>;
interface Snapshot {
  root: string;
  settingsVersion: string;
  read(): Promise<string>;
  launch(language: NavLanguage): Promise<Launch>;
  resolveKotlinFile?: (
    source: string,
    signal: AbortSignal,
  ) => Promise<{ key: string; launch: () => Promise<Launch> }>;
  releaseKotlin?: () => Promise<void>;
}
type Probe = () => Promise<Snapshot>;
interface Engine {
  id: string;
  key: string;
  ready: Promise<void>;
}
interface Binding {
  root: string;
  key: string;
  language: NavLanguage;
  engine?: Engine;
  resolveKotlinFile?: Snapshot["resolveKotlinFile"];
}
interface Slot {
  owner: string;
  lease: string;
  flight?: Promise<NavActivation>;
  binding?: Binding;
  query?: AbortController;
  pending: Set<Promise<unknown>>;
  releaseKotlin?: Snapshot["releaseKotlin"];
}
export function parseNavigationLanguage(raw: string): NavLanguage | null {
  const lines = raw
    .trim()
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (lines[0] === "# language") lines.shift();
  return lines.length === 1 && navLanguages.some((k) => k === lines[0])
    ? (lines[0] as NavLanguage)
    : null;
}
export class NavigationSetupError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
const stale = () => ({ kind: "stale" as const, reason: "stale" });
/** Configuration belongs to the renderer visit. Kotlin engines additionally belong
 * to the Gradle visibility model of the queried source. No renderer-supplied roots. */
export class NavigationBindings {
  private slot?: Slot;
  private serial = 0;
  private refresh = 0;
  private retirements = new Set<Promise<void>>();
  private disposed = false;
  constructor(private readonly controller: Controller) {}

  private track<T>(
    pending: Set<Promise<unknown>>,
    promise: Promise<T>,
  ): Promise<T> {
    pending.add(promise);
    void promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise),
    );
    return promise;
  }
  private async dropEngine(binding?: Binding) {
    if (!binding?.engine) return;
    const { id } = binding.engine;
    delete binding.engine;
    await this.controller.release(id);
  }
  private retire(slot: Slot) {
    slot.query?.abort();
    const task = (async () => {
      await this.dropEngine(slot.binding);
      // Await the underlying model/launcher as well as cancellation of its caller.
      // It may still be creating private build-model files after a renderer leaves.
      while (slot.pending.size) await Promise.allSettled([...slot.pending]);
      await slot.releaseKotlin?.();
    })();
    this.retirements.add(task);
    void task.then(
      () => this.retirements.delete(task),
      () => this.retirements.delete(task),
    );
    return task;
  }
  invalidate(owner: string) {
    const slot = this.slot;
    if (!slot || slot.owner !== owner) return;
    this.refresh++;
    slot.query?.abort();
    const old = slot.binding;
    delete slot.binding;
    delete slot.flight;
    void this.track(slot.pending, this.dropEngine(old)).catch(() => {});
  }
  start(owner: string, lease: string, probe: Probe): Promise<NavActivation> {
    if (this.disposed) return Promise.resolve(stale());
    if (!this.slot || this.slot.lease !== lease) {
      const previous = this.slot;
      this.slot = { owner, lease, pending: new Set() };
      if (previous) void this.retire(previous).catch(() => {});
    }
    if (this.slot.owner !== owner) return Promise.resolve(stale());
    return this.prepare(this.slot, probe);
  }
  private prepare(slot: Slot, probe: Probe): Promise<NavActivation> {
    if (slot.flight) return slot.flight;
    const flight = this.configure(slot, probe).finally(() => {
      if (slot.flight === flight) delete slot.flight;
    });
    slot.flight = flight;
    return this.track(slot.pending, flight);
  }
  private attach(
    slot: Slot,
    binding: Binding,
    key: string,
    launch: () => Promise<Launch>,
  ) {
    if (binding.engine?.key === key) return binding.engine;
    const id = String(++this.serial);
    const ready = this.controller.activate(id, () =>
      this.track(slot.pending, launch()),
    );
    const engine = { id, key, ready };
    binding.engine = engine;
    return engine;
  }
  private async configure(slot: Slot, probe: Probe): Promise<NavActivation> {
    const revision = this.refresh,
      current = () => slot === this.slot && revision === this.refresh;
    let reason = "config-unavailable";
    try {
      const settings = await probe();
      if (settings.releaseKotlin) slot.releaseKotlin = settings.releaseKotlin;
      if (!current()) return stale();
      const config = await stat(
        path.join(settings.root, ".goga", "config.yml"),
        { bigint: true },
      ).catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      const key = JSON.stringify([
        settings.root,
        settings.settingsVersion,
        revision,
        config && String(config.ino),
        config && String(config.ctimeNs),
      ]);
      if (!current()) return stale();
      if (slot.binding?.key === key) {
        slot.binding.resolveKotlinFile = settings.resolveKotlinFile;
        return { kind: "ready", language: slot.binding.language };
      }
      const old = slot.binding;
      delete slot.binding;
      await this.dropEngine(old);
      if (!current()) return stale();
      const language = parseNavigationLanguage(await settings.read());
      if (!current()) return stale();
      if (!language)
        return { kind: "unavailable", reason: "unsupported-language" };
      const binding: Binding = {
        key,
        root: settings.root,
        language,
        resolveKotlinFile: settings.resolveKotlinFile,
      };
      slot.binding = binding;
      reason = "startup-failed";
      if (language !== "kotlin")
        await this.attach(slot, binding, key, () => settings.launch(language))
          .ready;
      else if (!binding.resolveKotlinFile)
        throw new NavigationSetupError("kotlin-model-unavailable");
      return current() ? { kind: "ready", language } : stale();
    } catch (e) {
      if (!current()) return stale();
      const old = slot.binding;
      delete slot.binding;
      await this.dropEngine(old).catch(() => {});
      return {
        kind: "unavailable",
        reason: e instanceof NavigationSetupError ? e.reason : reason,
      };
    }
  }
  async definition(
    owner: string,
    lease: string,
    probe: Probe,
    docs: NavDocument[],
    file: string,
    point: NavPoint,
  ): Promise<NavResult> {
    const slot = this.slot;
    if (!slot || slot.lease !== lease || slot.owner !== owner) return stale();
    slot.query?.abort();
    const query = (slot.query = new AbortController()),
      signal = query.signal;
    let binding: Binding | undefined;
    try {
      const prepared = await interruptible(this.prepare(slot, probe), signal);
      if (prepared.kind !== "ready") return prepared;
      binding = slot.binding;
      if (!binding || slot !== this.slot) return stale();
      let engine = binding.engine;
      if (binding.language === "kotlin") {
        const resolve = binding.resolveKotlinFile;
        if (!resolve)
          throw new NavigationSetupError("kotlin-model-unavailable");
        const model = await interruptible(
          this.track(slot.pending, resolve(file, signal)),
          signal,
        );
        signal.throwIfAborted();
        if (!model.key || binding !== slot.binding) return stale();
        engine = this.attach(slot, binding, model.key, model.launch);
        await interruptible(engine.ready, signal);
      }
      signal.throwIfAborted();
      if (!engine || binding !== slot.binding) return stale();
      let result = await interruptible(
        this.controller.definition(engine.id, docs, file, point),
        signal,
      );
      if (
        result.kind === "missing" &&
        binding.language === "swift" &&
        (await swiftIndexMissing(binding.root))
      )
        result = { kind: "unavailable", reason: "index-unavailable" };
      return !signal.aborted &&
        slot === this.slot &&
        slot.binding?.engine === engine
        ? result
        : stale();
    } catch (e) {
      if (signal.aborted || slot !== this.slot) return stale();
      if (binding?.language === "kotlin" && binding === slot.binding)
        await this.dropEngine(binding).catch(() => {});
      return {
        kind: "unavailable",
        reason:
          e instanceof NavigationSetupError ? e.reason : "server-unavailable",
      };
    } finally {
      if (slot.query === query) delete slot.query;
    }
  }
  async stop(lease?: string) {
    const slot = this.slot;
    if (!slot || (lease !== undefined && slot.lease !== lease)) return;
    this.slot = undefined;
    await this.retire(slot);
  }
  async dispose() {
    this.disposed = true;
    const stopping = this.stop();
    await Promise.all([
      stopping,
      ...this.retirements,
      this.controller.dispose(),
    ]);
  }
}
