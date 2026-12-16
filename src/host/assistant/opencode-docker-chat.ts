import { randomBytes } from "node:crypto";
import { Readable, Writable } from "node:stream";
import type { NativeAssistantIssue } from "../../shared/assistant";
import { OpenCodeTurnError } from "./opencode-issue";
import { connectOpenCodeSession } from "./opencode-acp-session";
import { openCodeAcpStdio } from "./opencode-acp-stdio";
import { openCodeLocalDocker } from "./opencode-docker-engine";
import { openOpenCodeGuest } from "./opencode-guest";
import { stageOpenCodeGuest } from "./opencode-guest-stage";
import {
  createOpenCodeDockerShell,
  type OpenCodeDockerShellInput,
} from "./opencode-docker-shell";
import { openCodeGuestSnapshots } from "./opencode-snapshot";
import { createOpenCodePatchControls } from "./opencode-patch-controls";
import { openCodeChatGPTModelGateway } from "./model-gateway";
import { assistantDesktopInstructions } from "./system-prompt";
import { withConnectionInstructions } from "./connection-instructions";
import { startOpenCodeResponsesRelay } from "./opencode-responses-relay";
import { createExaEgress } from "./exa-egress";
import { createOpenCodePageEgress, type OpenCodePage } from "./opencode-page-egress";
import { OpenCodeWebFetchAdmission } from "./opencode-webfetch-admission";
import { startExaStdioRelay } from "./exa-stdio-relay";
import {
  ExaWireAdmission,
  prepareOpenCodeExaApproval,
} from "./exa-wire-admission";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import type { OpenCodeRuntimeInput, OpenCodeRuntimeWorker } from "./opencode-runtime";

type ExaTrust = Pick<
  Parameters<typeof createExaEgress>[0],
  "cert" | "key" | "fetch"
> & {
  publicCa: Buffer;
  close?(): void | Promise<void>;
};

export interface OpenCodeDockerChatInput extends OpenCodeRuntimeInput {
  socket: string;
  resources: string;
  inference?: typeof fetch;
  exa?: () => Promise<ExaTrust>;
  /** Host-qualified WebFetch. Its certificates must use the same worker CA. */
  web?: {
    pages?: readonly string[];
    leaf(host: string): Promise<{ cert: Buffer; key: Buffer }>;
    read(url: string, signal: AbortSignal): Promise<OpenCodePage>;
  };
  /** Main-only; omitted until the workspace/guest projection is qualified. */
  shell?: OpenCodeDockerShellInput;
}

export type OpenCodeDockerChat = OpenCodeRuntimeWorker;

function searchArgument(req: RequestPermissionRequest) {
  const { kind, rawInput } = req.toolCall;
  if (
    kind !== "other" ||
    !rawInput ||
    typeof rawInput !== "object" ||
    Array.isArray(rawInput) ||
    Object.keys(rawInput).length !== 1 ||
    !Object.hasOwn(rawInput, "query")
  )
    return;
  const query = (rawInput as { query?: unknown }).query;
  if (
    typeof query !== "string" ||
    !query ||
    query.trim() !== query ||
    query.length > 240 ||
    /[\p{Cc}\p{Cf}\p{Cs}]/u.test(query)
  )
    return;
  return query;
}

/** Starts and owns one stock worker. Shell is separately qualified and has
 * no guest executor. A selected file can be projected after its owner and
 * publication route are separately qualified. Project mounts stay off. */
export async function startOpenCodeDockerChat(
  input: OpenCodeDockerChatInput,
  parent: AbortSignal,
): Promise<OpenCodeDockerChat> {
  parent.throwIfAborted();
  await input.owner();
  parent.throwIfAborted();
  const lifecycle = new AbortController();
  const signal = lifecycle.signal;
  const cancel = () => lifecycle.abort();
  const clean: Array<() => void | Promise<void>> = [];
  parent.addEventListener("abort", cancel, { once: true });
  let closing: Promise<void> | undefined;
  function close() {
    if (!closing) {
      lifecycle.abort();
      parent.removeEventListener("abort", cancel);
      closing = (async () => {
        let failed = false;
        for (const release of clean.reverse()) {
          try {
            await release();
          } catch {
            failed = true;
          }
        }
        if (failed) throw Error("OpenCode native worker cleanup incomplete");
      })();
    }
    return closing;
  }
  try {
    signal.throwIfAborted();
    const engine = await openCodeLocalDocker(input.socket);
    clean.push(() => engine.dispose());
    const guest = await openOpenCodeGuest(
      engine,
      signal,
      randomBytes(16).toString("hex"),
    );
    clean.push(() => guest.close());
    const worker = await stageOpenCodeGuest(
      { engine, guest, resources: input.resources },
      signal,
    );
    const selected = input.projectedFile;
    const projected = selected ? await worker.project(selected.relative, selected.baseText, signal) : undefined;
    const patch = projected && selected && createOpenCodePatchControls({
      relative: selected.relative,
      read: projected.read,
      check: input.owner.bind(input),
      approve: selected.prepare.bind(selected),
    }, signal);
    if (input.shellForProjection && (!projected || !selected || input.shell))
      throw Error("OpenCode requires one exact shell projection");
    const shellInput = projected && selected && input.shellForProjection
      ? input.shellForProjection(Object.freeze({ relative: selected.relative, read: projected.read }))
      : input.shell;
    const shell = shellInput || input.pipelineInfo
      ? await createOpenCodeDockerShell(
          shellInput,
          guest,
          worker,
          input.owner.bind(input),
          signal,
          input.pipelineInfo,
        )
      : undefined;
    if (shell) clean.push(() => shell.close());
    let activeTurn: object | undefined;
    let terminalFailure: OpenCodeTurnError | undefined;
    let rejectActiveTurn: ((error: OpenCodeTurnError) => void) | undefined;
    function failWorker(issue: NativeAssistantIssue) {
      if (signal.aborted || terminalFailure) return;
      terminalFailure = new OpenCodeTurnError(issue);
      // Settle the active prompt with the first specific cause before abort
      // can make ACP/relay close report an untyped secondary failure.
      rejectActiveTurn?.(terminalFailure);
      lifecycle.abort();
    }
    const guestConnectionInstructions = withConnectionInstructions(assistantDesktopInstructions, input.systemPrompt);
    const relay = await openCodeChatGPTModelGateway(
      input.model,
      input.token,
      signal,
      input.inference,
      async requestSignal => {
        await input.owner();
        await patch?.beforeFollowUp(requestSignal);
        await input.owner();
      },
      issue => { if (activeTurn) failWorker(issue); },
      {guestConnectionInstructions},
    );
    clean.push(() => relay.close());
    const trust = await input.exa?.();
    const web = input.web;
    const pages = web && new OpenCodeWebFetchAdmission(web.pages);
    if (trust?.close) clean.push(() => trust.close?.());
    if (web && !trust) throw Error("OpenCode WebFetch requires a qualified Exa channel");
    let exaPort: number | undefined;
    const admission = new ExaWireAdmission();
    const sessionScope = {};
    let carrier: ReturnType<typeof startExaStdioRelay> | undefined;
    let observed: { grant: symbol; turn: object } | undefined;
    async function openWebCarrier(port: number, approvalSignal: AbortSignal) {
      if (approvalSignal.aborted || signal.aborted) return false;
      carrier?.close();
      const process = await worker.startExa();
      const next = startExaStdioRelay(port, {
        stdin: process.stdin, stdout: process.stdout, stderr: process.stderr,
        stop: () => { process.kill("SIGTERM"); },
      });
      carrier = next;
      const stop = () => next.close();
      approvalSignal.addEventListener("abort", stop, { once: true });
      void next.done.finally(() => approvalSignal.removeEventListener("abort", stop)).catch(() => {});
      if (approvalSignal.aborted || signal.aborted) { stop(); return false; }
      await next.ready;
      return !approvalSignal.aborted && !signal.aborted;
    }
    const permit = prepareOpenCodeExaApproval(admission, sessionScope,
      (_, approvalSignal) => exaPort === undefined ? Promise.resolve(false) : openWebCarrier(exaPort, approvalSignal),
    );
    clean.push(() => {
      permit.revoke();
      carrier?.close();
    });
    if (trust) {
      const proxy = createExaEgress({
        key: trust.key,
        cert: trust.cert,
        fetch: trust.fetch,
        admission,
        session: sessionScope,
        getGrant: permit.getGrant,
        observeReply(grant, reply) {
          if (pages && observed?.grant === grant && activeTurn === observed.turn)
            pages.recordExaReply(sessionScope, observed.turn, reply);
        },
      });
      clean.push(() => proxy.close());
      exaPort = await proxy.listen();
    }

    await worker.configure(
      {
        model: input.model,
        nonce: relay.token,
        ...(trust && { exaCa: trust.publicCa }),
        ...(pages && { webFetch: true }),
        ...(shell && { shellNonce: shell.nonce }),
      },
      signal,
    );
    const snapshots = openCodeGuestSnapshots(engine, guest, {
      loopbackToken: relay.token,
    });
    if (input.nativeState)
      await snapshots.restore(
        input.nativeState.sessionId,
        input.nativeState.bytes,
        signal,
      );
    const responses = await worker.startResponses();
    responses.stderr.resume();
    const wire = startOpenCodeResponsesRelay(relay, {
      stdin: responses.stdin,
      stdout: responses.stdout,
      stop: () => {
        responses.kill("SIGTERM");
      },
    });
    clean.push(() => wire.close());
    void wire.done.catch(() => failWorker({ kind: "relay" }));
    await wire.ready;
    signal.throwIfAborted();
    const process = await worker.startAcp();
    process.stderr.resume();
    clean.push(() => {
      process.stdin.end();
      process.kill("SIGTERM");
    });
    const session = await connectOpenCodeSession(
      openCodeAcpStdio(
        Writable.toWeb(process.stdin),
        Readable.toWeb(process.stdout) as unknown as ReadableStream<Uint8Array>,
      ),
      {
        cwd: "/lab/project",
        ...(input.nativeState && {
          resumeSessionId: input.nativeState.sessionId,
        }),
        checkOwner: async () => {
          signal.throwIfAborted();
          await input.owner();
          await guest.assertReady();
        },
      },
    );
    signal.throwIfAborted();
    return {
      session: {
        sessionId: session.sessionId,
        cancel() { return session.cancel(); },
        async prompt(content, callbacks) {
          if (terminalFailure) throw terminalFailure;
          signal.throwIfAborted();
          if (activeTurn) throw Error("OpenCode turn already active");
          const turn = {};
          activeTurn = turn;
          const failed = new Promise<never>((_, reject) => {
            rejectActiveTurn = reject;
          });
          try {
            const reply = session.prompt(content, {
              approve: callbacks?.approve
                ? async (request, active) => (await callbacks.approve!(request, active)) ?? false
                : undefined,
              update(notice) {
                const emit = () => callbacks?.update?.(notice);
                if (patch?.update(notice, session.sessionId)) {
                  void patch.beforeFollowUp(signal).then(emit, () => {
                    if (notice.update.sessionUpdate === "tool_call_update")
                      callbacks?.update?.({ ...notice, update: { ...notice.update, status: "failed" } });
                  });
                } else emit();
              },
            });
            return await Promise.race([
              reply.then(async result => {
                signal.throwIfAborted();
                await patch?.beforeFollowUp(signal);
                return result;
              }),
              failed,
            ]);
          } catch (error) {
            const cause = terminalFailure ?? error;
            const issue = cause instanceof OpenCodeTurnError ? cause.issue : { kind: "worker" as const };
            // Provider errors already carry their own first-cause metadata.
            // For an infrastructure error, retain only what the gateway could
            // verify on this isolated worker, never the response or prompt.
            if (["worker", "relay", "acpTransport", "acpProtocol", "acpRequest"].includes(issue.kind))
              throw new OpenCodeTurnError({ ...issue, ...relay.openCodeTrace() });
            throw cause;
          } finally {
            rejectActiveTurn = undefined;
            pages?.revoke(sessionScope, turn);
            activeTurn = undefined;
            if (observed?.turn === turn) observed = undefined;
          }
        },
      },
      takePipelineInfoReceipt(toolCallId) {
        return shell?.takePipelineInfoReceipt(toolCallId);
      },
      async captureNativeState(turnSignal) {
        const captureSignal = AbortSignal.any([signal, turnSignal]);
        captureSignal.throwIfAborted();
        await input.owner();
        const bytes = await snapshots.capture(session.sessionId, captureSignal);
        await input.owner();
        captureSignal.throwIfAborted();
        return bytes;
      },
      async qualifyPermission(request: RequestPermissionRequest) {
        if (signal.aborted || request.sessionId !== session.sessionId) return;
        if (request.toolCall.kind === "edit") return patch?.qualify(request, session.sessionId);
        await patch?.beforeFollowUp(signal);
        if (request.toolCall.kind === "execute") return shell?.qualify(request);
        if (!trust) return;
        if (request.toolCall.kind === "fetch") {
          const turn = activeTurn;
          if (!turn || !pages || !web) return;
          const url = pages.candidate(sessionScope, turn, session.sessionId, request);
          if (!url) return;
          return {
            label: "webfetch",
            detail: url,
            async prepare(approvalSignal) {
              const pageSignal = AbortSignal.any([approvalSignal, signal]);
              const route = new URL(url);
              const tls = await web.leaf(route.hostname);
              if (activeTurn !== turn || pageSignal.aborted) return false;
              let token: symbol | undefined;
              const page = createOpenCodePageEgress({
                url, ...tls, signal: pageSignal, read: web.read.bind(web),
                consume() {
                  const host = route.hostname;
                  return activeTurn === turn && !!pages.consume(sessionScope, turn, token, {
                    method: "GET", connectAuthority: host + ":443", tlsServerName: host,
                    hostHeader: host, requestTarget: route.pathname + route.search, bodyLength: 0,
                  });
                },
              });
              try {
                if (await openWebCarrier(await page.port(), pageSignal)) {
                  const onClose = () => { void page.close().catch(() => {}); };
                  void carrier?.done.finally(onClose).catch(() => {});
                  return {
                    activate() {
                      if (activeTurn !== turn || pageSignal.aborted) throw Error("OpenCode page grant expired");
                      token = pages.issue(sessionScope, turn, url);
                      if (!token) throw Error("OpenCode page grant unavailable");
                      page.activate();
                    },
                  };
                }
              } catch { /* approved page remains unavailable */ }
              await page.close();
              return false;
            },
          };
        }
        const query = searchArgument(request);
        if (!query) return;
        return {
          label: "websearch",
          detail: query,
          async prepare(approvalSignal) {
            const turn = activeTurn;
            const permission = await permit.approve(request, approvalSignal);
            if (!permission) return false;
            return { activate() {
              if (pages && (!turn || activeTurn !== turn)) throw Error("OpenCode search turn changed");
              permission.activate();
              const grant = permit.getGrant();
              if (grant && turn) observed = { grant, turn };
            } };
          },
        };
      },
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
