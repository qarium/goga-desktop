import { claudeAcpToolNameKey } from "./private-stream";

const type = "web_search_20250305";
const name = "web_search";
// The pinned stock Claude helper declares 8. The grant bounds outbound HTTP
// to one request, not the provider's own search budget.
const maxUses = 8;
const prefix = "Perform a web search for the query: ";
const helperInstructions = "You run a web search for another Claude model, which is waiting on the result and can search again. Search once, then reply with a brief summary of the results.";
const filters = ["allowed_domains", "blocked_domains"] as const;
const object = (value:unknown): value is Record<string,unknown> => !!value &&
  typeof value === "object" && !Array.isArray(value);
const only = (value:unknown, keys:readonly string[]): value is Record<string,unknown> =>
  object(value) && Object.keys(value).every(key => keys.includes(key));
const text = (value:unknown): value is string => typeof value === "string" && !!value.trim();
// The card must show the exact query and filters, with no hidden controls.
const visible = (value:string) => !/[\p{Cc}\p{Cf}]/u.test(value);
const filter = (value:unknown): value is string[] =>
  Array.isArray(value) && value.every(item => text(item) && visible(item));
const equalFilter = (expected:readonly string[] | undefined, wire:unknown) => expected === undefined
  ? wire === undefined
  : Array.isArray(wire) && expected.length === wire.length && expected.every((item,index) => wire[index] === item);

export interface ClaudeNativeWebSearchReview {
  readonly toolCallId: string;
  readonly query: string;
  readonly allowedDomains?: readonly string[];
  readonly blockedDomains?: readonly string[];
}

/** Read only an actual stock permission event, after the private ACP ingress
 * has verified its method and stamped the stripped tool name. UI reviews the
 * exact query and any filters; a display title cannot identify a tool. */
export function claudeNativeWebSearchReview(expectedSessionId:string, permission:unknown): ClaudeNativeWebSearchReview | undefined {
  if (!text(expectedSessionId) || !object(permission) || permission.sessionId !== expectedSessionId)
    return;
  const call = permission.toolCall;
  if (!object(call) || !object(call._meta) || call._meta[claudeAcpToolNameKey] !== "WebSearch" ||
      call.kind !== "fetch" || call.status !== "pending" || !text(call.toolCallId) ||
      !only(call.rawInput, ["query", ...filters]) || !text(call.rawInput.query) || !visible(call.rawInput.query))
    return;
  const { query, allowed_domains: allowed, blocked_domains: blocked } = call.rawInput;
  if ((allowed !== undefined && !filter(allowed)) || (blocked !== undefined && !filter(blocked)))
    return;
  return {toolCallId:call.toolCallId, query,
    ...(allowed !== undefined && {allowedDomains:[...allowed]}),
    ...(blocked !== undefined && {blockedDomains:[...blocked]})};
}

export interface ClaudeNativeWebSearchLease {
  approve(expectedSessionId:string, permission:unknown, decision:unknown): boolean;
  consume(body:unknown): Record<string,unknown> | undefined;
  cancel(toolCallId:string): void;
  revoke(): void;
}

/** Main owns one lease for one model turn. The native session callback must
 * verify the originating turn and the human decision before authorizing.
 * Nothing in here is offered to the model as an additional tool. */
export function createClaudeNativeWebSearchLease(model:string, signal:AbortSignal): ClaudeNativeWebSearchLease {
  const granted = new Map<string, ClaudeNativeWebSearchReview>();
  const seen = new Set<string>();
  let owner: string | undefined;
  let revoked = false;
  const revoke = () => {
    revoked = true;
    granted.clear();
    seen.clear();
    signal.removeEventListener("abort", revoke);
  };
  if (signal.aborted) revoke();
  else signal.addEventListener("abort", revoke, {once:true});
  return {
    approve(expectedSessionId, permission, decision) {
      if (revoked || (owner !== undefined && owner !== expectedSessionId) ||
          !object(permission) || !Array.isArray(permission.options) ||
          !object(decision) || !object(decision.outcome) || decision.outcome.outcome !== "selected" ||
          !text(decision.outcome.optionId))
        return false;
      const id = decision.outcome.optionId;
      const matching = permission.options.filter(option => object(option) && option.optionId === id);
      if (matching.length !== 1 || matching[0].kind !== "allow_once") return false;
      const review = claudeNativeWebSearchReview(expectedSessionId, permission);
      if (!review || seen.has(review.toolCallId)) return false;
      owner = expectedSessionId;
      seen.add(review.toolCallId);
      granted.set(review.toolCallId, review);
      return true;
    },
    consume(body) {
      if (revoked || !object(body) || body.model !== model || body.stream !== true ||
          !Array.isArray(body.messages) || body.messages.length !== 1 ||
          !Array.isArray(body.tools) || body.tools.length !== 1 ||
          !only(body.tool_choice, ["type"]) || body.tool_choice.type !== "auto" ||
          typeof body.max_tokens !== "number" || !Number.isSafeInteger(body.max_tokens) || body.max_tokens <= 0)
        return;
      const [message] = body.messages;
      if (!only(message, ["role","content"]) || message.role !== "user" ||
          !Array.isArray(message.content) || message.content.length !== 1)
        return;
      const [block] = message.content;
      if (!only(block, ["type","text"]) || block.type !== "text" || typeof block.text !== "string") return;
      const [tool] = body.tools;
      if (!only(tool, ["type", "name", "max_uses", ...filters]) || tool.type !== type ||
          tool.name !== name || tool.max_uses !== maxUses)
        return;
      for (const [key, review] of granted) {
        const query = prefix + review.query;
        if (block.text !== query || !equalFilter(review.allowedDomains, tool.allowed_domains) ||
            !equalFilter(review.blockedDomains, tool.blocked_domains))
          continue;
        // Consume before any await. Reconstruct a search-only message and
        // discard native system/metadata fields containing private IDs or data.
        granted.delete(key);
        return {
          model, stream:true, max_tokens:body.max_tokens, tool_choice:{type:"auto"}, system:helperInstructions,
          messages:[{role:"user",content:[{type:"text",text:query}]}],
          tools:[{type,name,max_uses:maxUses,
            ...(review.allowedDomains !== undefined && {allowed_domains:review.allowedDomains}),
            ...(review.blockedDomains !== undefined && {blocked_domains:review.blockedDomains})}],
        };
      }
    },
    cancel(toolCallId) { granted.delete(toolCallId); },
    revoke,
  };
}
