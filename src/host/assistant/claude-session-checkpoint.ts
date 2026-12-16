import { createHash } from "node:crypto";
import path from "node:path";
import type { ForkSessionRequest, NewSessionRequest, StopReason } from "@agentclientprotocol/sdk";

export type ClaudeSessionBinding = Readonly<{
  accountId: string;
  connectionId: string;
  conversationId: string;
  generation: number;
  workspaceIdentity: string | null;
  model: string;
  claudeEffort?: string;
}>;
export type ClaudeSessionAddress = Readonly<{ ownerKey: string; cwd: string }>;
export type ClaudeSessionCheckpoint = Readonly<{ ownerKey: string; sessionId: string }>;

/** session/status also accepts a fork containing only yesterday's messages.
 * Match the new turn from replay without storing or displaying earlier text. */
export function claudeCheckpointReplay(sessionId: string, packet: string, answer: string, steered: readonly string[] = []) {
  let userOffset = -1, replyOffset = 0, matched = false, inconsistent = false;
  let steerIndex = 0, steerOffset = 0;
  return {
    update(id: string, role: "user" | "assistant", text: string) {
      if (id !== sessionId || !text || inconsistent) return;
      if (role === "user") {
        if (matched) {
          // The current turn may contain extra real user messages. Prove exactly
          // those accepted by steering, in order, not an arbitrary later turn.
          const expected = steered[steerIndex];
          if (expected === undefined || !expected.startsWith(text, steerOffset)) {
            inconsistent = true; return;
          }
          steerOffset += text.length;
          if (steerOffset === expected.length) { steerOffset = 0; steerIndex++; }
          return;
        }
        const offset = userOffset < 0 ? 0 : userOffset;
        userOffset = packet.startsWith(text, offset) ? offset + text.length
          : packet.startsWith(text) ? text.length : -1;
        if (userOffset === packet.length) matched = true;
        return;
      }
      if (!matched) { userOffset = -1; return; }
      if (steerOffset !== 0 || !answer.startsWith(text, replyOffset)) { inconsistent = true; return; }
      replyOffset += text.length;
    },
    verified: () => matched && !inconsistent && replyOffset === answer.length && answer.length > 0 &&
      steerIndex === steered.length && steerOffset === 0,
  };
}

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const key = /^[\da-f]{64}$/;
const unusable = () => Error("Native Claude checkpoint unavailable");
const id = (v: unknown): v is string => typeof v === "string" && v.length === 36 && uuid.test(v);
const cleanText = (v: unknown, max: number, allowEmpty = false): v is string =>
  typeof v === "string" && (allowEmpty || v.length > 0) &&
  Buffer.byteLength(v) <= max && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v);
const absolute = (v: string) => cleanText(v, 4096) &&
  path.isAbsolute(v) && path.normalize(v) === v && path.dirname(v) !== v && !v.endsWith(path.sep);

/** Resolve the logical chat, not an ephemeral renderer handle or a project cwd.
 * The root is host-owned storage for empty cwd directories, separate from
 * project files and the native account profile. The caller must create and
 * verify the directory (physical path, owner, permissions, no project settings)
 * before using it and recheck its identity in assertCurrent. */
export function claudeSessionAddress(privateCwdRoot: string, owner: ClaudeSessionBinding): ClaudeSessionAddress {
  if (!absolute(privateCwdRoot) || !id(owner.accountId) ||
      !cleanText(owner.connectionId, 512) || !cleanText(owner.conversationId, 512) ||
      !Number.isSafeInteger(owner.generation) || owner.generation < 0 ||
      (owner.workspaceIdentity !== null && !cleanText(owner.workspaceIdentity, 4096)) ||
      !cleanText(owner.model, 256, true))
    throw unusable();
  const ownerKey = createHash("sha256").update(JSON.stringify([
    "goga-native-claude-session-v1", privateCwdRoot, owner.accountId.toLowerCase(), owner.connectionId,
    owner.conversationId, owner.generation, owner.workspaceIdentity, owner.model,
    ...(owner.claudeEffort ? [owner.claudeEffort] : []),
  ])).digest("hex");
  const cwd = path.join(privateCwdRoot, ownerKey);
  if (!absolute(cwd)) throw unusable();
  return Object.freeze({ ownerKey, cwd });
}

export async function openClaudeSessionCandidate<Session extends { sessionId: string }>(input: {
  address: ClaudeSessionAddress;
  previous?: ClaudeSessionCheckpoint;
  channel: {
    newSession(request: NewSessionRequest): Promise<Session>;
    /** Omit when initialize does not advertise sessionCapabilities.fork. */
    forkSession?(request: ForkSessionRequest): Promise<Session>;
  };
  setup: Pick<NewSessionRequest, "mcpServers" | "_meta">;
  signal: AbortSignal;
  assertCurrent(): void | Promise<void>;
}) {
  const { address: { cwd, ownerKey }, previous, setup, channel, signal, assertCurrent } = input;
  const base = previous?.sessionId;
  if (!key.test(ownerKey) || !absolute(cwd) || path.basename(cwd) !== ownerKey ||
      (previous !== undefined && (previous.ownerKey !== ownerKey || !id(base) || !channel.forkSession)))
    throw unusable();

  async function checkCurrent() {
    signal.throwIfAborted();
    await assertCurrent();
    signal.throwIfAborted();
  }
  await checkCurrent();
  const request = { cwd, mcpServers: setup.mcpServers, _meta: setup._meta };
  let session: Session;
  try {
    // Never prompt a committed native ID: Claude may persist a partial turn
    // before reporting its stop reason. A failed fork is not a new session.
    session = base === undefined
      ? await channel.newSession(request)
      : await channel.forkSession!({ ...request, sessionId: base });
  } catch {
    signal.throwIfAborted();
    throw unusable();
  }
  await checkCurrent();
  const sessionId = session?.sessionId;
  if (!id(sessionId) || sessionId.toLowerCase() === base?.toLowerCase()) throw unusable();

  let settled = false;
  return {
    session, sessionId,
    /** A promotion proposal only. Save it atomically alongside the visible
     * turn, comparing the owner/generation and previous checkpoint in that
     * transaction. The verifier must prove the exact candidate was stored;
     * an ACP status of 'open' or a replay update is not storage evidence. */
    async commit({ stopReason, verifyStored }: {
      stopReason: StopReason;
      verifyStored(sessionId: string): boolean | Promise<boolean>;
    }): Promise<ClaudeSessionCheckpoint | undefined> {
      if (settled) return;
      settled = true;
      if (stopReason !== "end_turn") return;
      await checkCurrent();
      const verified = await verifyStored(sessionId);
      await checkCurrent();
      if (verified === true) return Object.freeze({ ownerKey, sessionId });
    },
  };
}
