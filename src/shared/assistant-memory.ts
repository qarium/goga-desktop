import { assistantScreenMetadata, assistantScreenPlace, publicAssistantScreens } from "./assistant-screen";
import { resources } from "./locale-packs.generated";
import type { AssistantMessage, AssistantPrompt } from "./assistant";
import language from "./assistant-memory-language.json";

export interface ConversationExcerpt {
  /** One-based position in the authoritative, local conversation. */
  source: number;
  role: AssistantMessage["role"];
  text: string;
  kind?: "clarification";
  question?: string;
  context?: string;
  excerpt?: true;
  proposal?: { text: string; name?: string };
}
export interface ConversationSummaryEntry extends Omit<
  ConversationExcerpt,
  "kind" | "proposal"
> {
  kind: "instruction" | "decision" | "message" | "answer" | "clarification";
}
export interface AssistantConversationContext {
  recent: ConversationExcerpt[];
  summary: ConversationSummaryEntry[];
  matches: ConversationExcerpt[];
  compacted: boolean;
}
export interface AssistantConversationClarification {
  source: number;
  question: string;
  context?: string;
  answer: string;
  /** Identifies questions already carried verbatim in a continuation. */
  interactionId?: string;
}
interface ContextOptions {
  /** Run in the host before text is indexed or selected. Undefined means omit it. */
  protect?: (text: string) => string | undefined;
  clarifications?: readonly AssistantConversationClarification[];
  /** Effective capacity reported by the selected model, not its output limit. */
  contextWindowTokens?: number;
  /** System instructions and offered tool schemas for this actual request. */
  overheadText?: string;
  /** Explicit byte budgets for callers that need a deliberately reduced packet. */
  recentBytes?: number;
  summaryBytes?: number;
  matchBytes?: number;
}

const utf8 = new TextEncoder();
function bytes(value: unknown) {
  return utf8.encode(JSON.stringify(value)).length;
}

// Adapters do not expose a common tokenizer. Estimate the actual serialized
// input conservatively for prose, code, and non-Latin scripts. This is a
// packing heuristic, not usage accounting or an assertion of a model limit.
function estimatedTextTokens(text: string) {
  let quarters = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    quarters += (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 32 ? 1.25
      : c < 128 ? 2.5 : c >= 0x400 && c < 0x530 ? 2.1 : 4;
  }
  return Math.ceil(quarters / 4);
}
const estimatedTokens = (value: unknown) => estimatedTextTokens(JSON.stringify(value));
const defaultWindowTokens = 32_768; // Unknown provider; never infer from the model name.
const limits = {
  recent: 14 * 1024,
  summary: 6 * 1024,
  matches: 4 * 1024 - 128,
};
function limit(value: number | undefined, max: number) {
  return value !== undefined && Number.isFinite(value)
    ? Math.max(0, Math.min(max, Math.floor(value)))
    : max;
}

const sections = [
  "launch",
  "configuration",
  "workflows",
  "pipelines",
  "image",
  "usages",
  "history",
  "tools",
  "profiles",
];
const publicScreenHints = new Set(
  Object.values(resources).flatMap(({ translation }) => {
    const t: Record<string, string> = translation;
    const routes = [
      t["assistant.screen"],
      ...Object.entries(t)
        .filter(([key]) => key.startsWith("assistant.route."))
        .map(([, value]) => value),
    ];
    // Retain recognition of old, public localized badges (including pre-tab screens).
    const places = [...routes.flatMap(route=>[route,...sections.map(section=>route+" / "+t["project."+section])]),
      ...publicAssistantScreens.map(ctx=>assistantScreenPlace(ctx,key=>t[key]))];
    return places.flatMap((place) =>
        ["general", "original", "topicCopy"].map((scope) =>
          JSON.stringify([
            t["assistant.screen"],
            place + " · " + t["assistant." + scope],
          ]),
        ),
    );
  }),
);

/** An automatic screen snapshot from Desktop, not an explicitly attached source. */
export function isAssistantPublicScreenHint(a: { kind?: string; title: string; text: string }) {
  return a.kind === "screen" && publicScreenHints.has(JSON.stringify([a.title, a.text]));
}

/** Only known screen names and catalog directory hints are public metadata.
 * Ordinary conversation text is projected separately from these attachments. */
export function isAssistantHistoryPublicPrompt(p: {
  intent?: string;
  attachments?: AssistantPrompt["attachments"];
}) {
  if (!p.intent || !Array.isArray(p.attachments)) return false;
  const catalog = /^project\.document\.catalog\.(pipeline|workflow)$/.exec(
    p.intent,
  )?.[1];
  return p.attachments.every(
    (a) =>
      isAssistantPublicScreenHint(a) ||
      (!!catalog &&
        a.kind === catalog &&
        a.title === `.goga/${catalog}s/` &&
        a.text === a.title),
  );
}

export function assistantConversationOriginals(
  messages: readonly AssistantMessage[],
  current: AssistantPrompt,
  options: ContextOptions,
) {
  const protect = options.protect ?? ((text: string) => text);
  const answers = new Map<number, AssistantConversationClarification[]>();
  for (const item of options.clarifications ?? []) {
    if (
      !Number.isSafeInteger(item.source) ||
      item.source < 1 ||
      item.source > messages.length
    )
      continue;
    const values = answers.get(item.source) ?? [];
    values.push(item);
    answers.set(item.source, values);
  }
  const rows: ConversationExcerpt[] = [];
  const safeOriginal = (text: string) => {
    const result = protect(text);
    return result?.trim() ? result : undefined;
  };
  let precedingUser: AssistantMessage | undefined;
  for (const [i, message] of messages.entries()) {
    const source = i + 1;
    if (message.role === "user") {
      precedingUser = message;
      const text = safeOriginal(message.text);
      if (text !== undefined) rows.push({ source, role: "user", text });
      for (const input of message.followUps ?? []) {
        const followUp = safeOriginal(input.text);
        if (followUp !== undefined) rows.push({source, role:"user", text:followUp});
      }
      for (const entry of answers.get(source) ?? []) {
        const answer = safeOriginal(entry.answer);
        if (!answer) continue;
        const question = entry.question && safeOriginal(entry.question);
        const context = entry.context && safeOriginal(entry.context);
        rows.push({
          source,
          role: "user",
          kind: "clarification",
          text: answer,
          ...(question ? { question } : {}),
          ...(context ? { context } : {}),
        });
      }
      continue;
    }
    const previous = precedingUser;
    precedingUser = undefined;
    // Modern unfinished turns have no answer intent. Legacy completed
    // exchanges may lack it on both sides. Never manufacture a model answer.
    if (!previous || message.intent !== previous.intent) continue;
    const text = safeOriginal(message.text);
    if (text === undefined) continue;
    const row: ConversationExcerpt = { source, role: "assistant", text };
    const proposal = message.proposal;
    if (
      proposal &&
      isAssistantHistoryPublicPrompt(previous) &&
      !previous.followUps?.some(input => input.attachments?.length || input.sentContext?.length) &&
      !message.workspaceRead && !message.receipts?.length && !message.toolActivity?.length &&
      !message.operations?.length && !message.profilePatch && !message.draftRef &&
      !message.attachments?.length && !message.sources?.length &&
      /^project\.document\.catalog\.(pipeline|workflow)$/.test(
        current.intent,
      ) &&
      current.intent === previous.intent &&
      JSON.stringify(current.attachments) ===
        JSON.stringify(previous.attachments) &&
      safeOriginal(proposal.text) === proposal.text &&
      (proposal.name === undefined ||
        safeOriginal(proposal.name) === proposal.name) &&
      bytes(proposal) <= 4096
    )
      row.proposal = {
        text: proposal.text,
        ...(proposal.name === undefined ? {} : { name: proposal.name }),
      };
    rows.push(row);
  }
  return rows;
}

function excerptContext(text: string, max: number, offset = 0) {
  const start = offset > 0 && /[\uDC00-\uDFFF]/.test(text[offset] ?? "")
    ? offset - 1 : offset;
  return text.slice(start, start + max).replace(/[\uD800-\uDBFF]$/, "");
}
// Fit the serialized row instead of counting UTF-16 units, which is inaccurate
// for non-ASCII text and escaped JSON. Never create a dangling surrogate.
function fitText<R extends { text: string; context?: string; excerpt?: true }>(
  row: R,
  budget: number,
  unitCap = row.text.length,
  start = 0,
  measure: (value: unknown) => number = bytes,
): R | undefined {
  if (!start && row.text.length <= unitCap && measure(row) <= budget) return row;
  const text = row.text;
  const offset =
    start > 0 && /[\uDC00-\uDFFF]/.test(text[start] ?? "") ? start - 1 : start;
  const base: R = { ...row, text: "", excerpt: true };
  if (base.context && measure(base) >= budget) delete base.context;
  let min = 0,
    max = Math.min(unitCap, text.length - offset);
  if (max <= 0 || measure(base) >= budget) return;
  while (min < max) {
    const count = Math.ceil((min + max) / 2);
    const slice = text.slice(offset, offset + count);
    // Count the valid prefix; a partial surrogate cannot make a larger prefix fit.
    const clean = slice.replace(/[\uD800-\uDBFF]$/, "");
    if (measure({ ...base, text: clean }) <= budget) min = count;
    else max = count - 1;
  }
  const fitted = text
    .slice(offset, offset + min)
    .replace(/[\uD800-\uDBFF]$/, "");
  return fitted.trim() ? { ...base, text: fitted } : undefined;
}

// These are transcript search/ranking markers, not UI strings. Always
// recognize both vocabularies, regardless of the current interface language.
function markerPattern(phrases: readonly string[]) {
  const alternatives = phrases
    .map((phrase) => phrase.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&"))
    .join("|");
  return new RegExp(
    "(?:^|[^\\p{L}])(?:" + alternatives + ")(?=$|[^\\p{L}])",
    "iu",
  );
}
const decision = markerPattern(language.decisionMarkers);
const instruction = markerPattern(language.instructionMarkers);
function rankSummary(
  row: ConversationExcerpt,
  anchor: ConversationExcerpt | undefined,
) {
  const kind: ConversationSummaryEntry["kind"] =
    row.kind === "clarification"
      ? "clarification"
      : row.role === "assistant"
        ? "answer"
        : decision.test(row.text)
          ? "decision"
          : instruction.test(row.text)
            ? "instruction"
            : "message";
  const rank =
    row === anchor
      ? 6
      : {
          clarification: 5,
          decision: 4,
          instruction: 3,
          message: 2,
          answer: 1,
        }[kind];
  return { kind, rank };
}
function fitSummary(entry: ConversationSummaryEntry, budget: number) {
  if (bytes(entry) <= budget) return entry;
  if (entry.kind !== "instruction" && entry.kind !== "decision")
    return fitText(entry, budget);
  // Keep the significant original sentences, not a blindly truncated prefix.
  // Pick later ones first if this one user message exceeds its complete budget.
  const selected: string[] = [];
  for (const part of entry.text.split(/(?:\r?\n)+|(?<=[.!?])\s+/u).reverse()) {
    const literal = part.trim();
    if (
      selected.includes(literal) ||
      !(instruction.test(literal) || decision.test(literal))
    )
      continue;
    if (
      bytes({
        ...entry,
        text: [literal, ...selected].join("\n"),
        excerpt: true,
      }) > budget
    )
      continue;
    selected.unshift(literal);
    if (selected.length === 4) break;
  }
  return selected.length
    ? { ...entry, text: selected.join("\n"), excerpt: true as const }
    : fitText(entry, budget);
}
function compact(
  old: readonly ConversationExcerpt[],
  anchor: ConversationExcerpt | undefined,
  budget: number,
) {
  const ranked = old
    .map((row, index) => ({ row, index, ...rankSummary(row, anchor) }))
    .sort((a, b) => b.rank - a.rank || b.index - a.index);
  const selected: { row: ConversationSummaryEntry; index: number }[] = [];
  const unique = new Set<string>();
  let left = budget;
  for (const { row, index, kind, rank } of ranked) {
    if (left < 100) break;
    const { source, role, text, question, context } = row;
    if (kind === "answer" && text.trim().length < 16) continue;
    const entry = fitSummary(
      {
        source,
        role,
        text,
        kind,
        ...(question
          ? { question: question.slice(0, 220).replace(/[\uD800-\uDBFF]$/, "") }
          : {}),
        ...(context && { context: excerptContext(context, 220),
          ...(context.length > 220 && { excerpt: true }) }),
      },
      Math.min(left - 1, rank >= 5 ? 1600 : rank >= 3 ? 920 : 340),
    );
    if (!entry) continue;
    const key = JSON.stringify([
      entry.role,
      entry.kind,
      entry.question,
      entry.context,
      entry.text.trim(),
    ]);
    if (unique.has(key)) continue;
    unique.add(key);
    left -= bytes(entry) + 1;
    selected.push({ row: entry, index });
  }
  return selected.sort((a, b) => a.index - b.index).map(({ row }) => row);
}

const ignored = new Set(language.queryStopWords);
const fold = (text: string) => text.toLowerCase().replaceAll("\u0451", "\u0435");
// The existing heuristic stems only the folded Russian alphabet.
const russianLetters = "\\u0430-\\u044f";
const russianStem = new RegExp("^[" + russianLetters + "]{6,}$", "u");
const words = /[\p{L}\p{N}][\p{L}\p{N}]*(?:[-_/\.][\p{L}\p{N}]+)*/gu;
function queryTerms(query: string) {
  const terms = new Set<string>();
  for (const word of fold(query).matchAll(words)) {
    if (word[0].length >= 2 && word[0].length <= 80 && !ignored.has(word[0]))
      terms.add(word[0]);
    if (terms.size >= 24) break;
  }
  return terms;
}
function findOriginals(
  rows: readonly ConversationExcerpt[],
  query: string,
  budget: number,
) {
  const terms = queryTerms(query);
  if (!terms.size || budget < 100) return [];
  const stems = new Map<string, string>();
  for (const term of terms)
    if (russianStem.test(term)) stems.set(term.slice(0, 5), term);
  // Scan only occurrences that can score. Tokenizing every word allocates
  // heavily on a long persisted transcript, particularly for Cyrillic text.
  // queryTerms allows only letters, digits and [-_/.] (only '.' is special
  // outside a character class in the statically assembled expression).
  const alternatives = [...terms]
    .sort((a, b) => b.length - a.length)
    .map((term) => term.replaceAll(".", "\\."))
    .join("|");
  const stemAlternatives = [...stems.keys()].join("|");
  const matcher = new RegExp(
    "(?<![\\p{L}\\p{N}])(?:" +
      alternatives +
      (stemAlternatives ? "|(?:" + stemAlternatives + ")[" + russianLetters + "]+" : "") +
      ")(?![\\p{L}\\p{N}])",
    "gu",
  );
  const best: {
    row: ConversationExcerpt;
    index: number;
    offset: number;
    contextOffset?: number;
    score: number;
  }[] = [];
  for (const [index, row] of rows.entries()) {
    const hits = new Set<string>();
    let score = 0,
      weight = 0,
      offset = 0;
    let contextOffset: number | undefined;
    const scan = (text: string, field: "answer" | "question" | "context") => {
      for (const token of fold(text).matchAll(matcher)) {
        const word = token[0];
        const term = terms.has(word)
          ? word
          : russianStem.test(word)
            ? stems.get(word.slice(0, 5))
            : undefined;
        if (!term || hits.has(term)) continue;
        const points = term === word ? (/[\d_/.-]/.test(word) ? 10 : 4) : 1;
        if (field !== "question" && points > weight) {
          weight = points;
          if (field === "context") contextOffset = token.index;
          else offset = token.index;
        }
        score += points;
        hits.add(term);
      }
    };
    scan(row.text, "answer");
    if (row.question) scan(row.question, "question");
    if (row.context) scan(row.context, "context");
    if (score < 4) continue;
    best.push({
      row,
      index,
      offset,
      contextOffset,
      score: score + (row.role === "user" ? 1 : 0),
    });
  }
  best.sort((a, b) => b.score - a.score || b.index - a.index);
  const selected: { row: ConversationExcerpt; index: number }[] = [];
  const unique = new Set<string>();
  const usedIndices = new Set<number>();
  const adjacent = new Map(
    rows.flatMap((row, index) =>
      row.kind ? [] : [[row.source, { row, index }] as const],
    ),
  );
  let left = budget;
  const add = (row: ConversationExcerpt, index: number, offset: number, contextOffset = 0) => {
    if (left < 100 || selected.length === 6 || usedIndices.has(index))
      return false;
    const { source, role, text, kind, question, context } = row;
    const contextPart = context && excerptContext(context, 400, Math.max(0, contextOffset - 120));
    const plain: ConversationExcerpt = {
      source,
      role,
      text,
      ...(kind && { kind }),
      ...(question && { question }),
      ...(contextPart && { context: contextPart, ...(contextPart !== context && { excerpt: true }) }),
    };
    const entryBudget = Math.min(1450, left - 1);
    const excerpt =
      bytes(plain) <= entryBudget
        ? plain
        : fitText(plain, entryBudget, 1100, Math.max(0, offset - 120));
    if (!excerpt) return false;
    const key = fold(
      JSON.stringify([
        role,
        kind,
        question,
        excerpt.context,
        excerpt.text.trim().replace(/\s+/g, " "),
      ]),
    );
    if (unique.has(key)) return false;
    unique.add(key);
    usedIndices.add(index);
    left -= bytes(excerpt) + 1;
    selected.push({ row: excerpt, index });
    return true;
  };
  for (const { row, index, offset, contextOffset, score } of best) {
    if (left < 100 || selected.length === 6) break;
    if (!add(row, index, offset, contextOffset)) continue;
    // The description may match an original question but not repeat words used
    // in its answer (particularly a numbered list). Carry that adjacent eligible
    // original only for an unambiguous strong match. Only visible, protected
    // text enters this index, not raw tool results or attachments.
    if (row.kind || score < 9) continue;
    const other = adjacent.get(row.source + (row.role === "user" ? 1 : -1));
    if (other && other.row.role !== row.role) add(other.row, other.index, 0);
  }
  return selected.sort((a, b) => a.index - b.index).map(({ row }) => row);
}

/** Only a validated public navigation label leaves Desktop (never form values). */
export function assistantModelScreenFields(prompt: Pick<AssistantPrompt, "screenContext" | "locale">) {
  if (!prompt.screenContext) return {};
  const labels = resources[prompt.locale ?? "en"].translation;
  return {screenContext: {...assistantScreenMetadata(prompt.screenContext), screen: assistantScreenPlace(prompt.screenContext, key => labels[key])}};
}

/** The only prompt fields serialized for the model or charged against its context.
 * Hosts may enrich the same object with opaque runtime handles, credentials and
 * local filesystem identities. Never enumerate or stringify that object. */
export function assistantModelPromptFields(prompt: Pick<AssistantPrompt, "locale" | "intent" | "attachments" | "question" | "screenContext">) {
  return {
    language: prompt.locale ?? "en",
    ...assistantModelScreenFields(prompt),
    intent: prompt.intent,
    attachments: prompt.attachments.map(({ kind, title, text }) => ({ kind, title, text })),
    question: prompt.question,
  };
}

/** Authoritative history never changes: this is a disposable outbound view of a
 * single already-authorized chat. Extractive, grounded compaction avoids a
 * second inference and every retained fact can be traced to its local source. */
export function packAssistantConversationContext(
  rows: readonly ConversationExcerpt[],
  prompt: AssistantPrompt,
  options: ContextOptions = {},
): AssistantConversationContext {
  const fixed = options.recentBytes !== undefined || options.summaryBytes !== undefined || options.matchBytes !== undefined;
  const measure = fixed ? bytes : estimatedTokens;
  const window = options.contextWindowTokens;
  const capacity = window !== undefined && Number.isSafeInteger(window) && window > 0 ? window : defaultWindowTokens;
  // Leave 20% for reasoning, output and tool traffic, plus a small adapter
  // envelope. The transport supplies the actual instructions/schema where known.
  const overhead = options.overheadText === undefined ? 4800 : estimatedTextTokens(options.overheadText);
  const available = Math.max(0, Math.floor(capacity * 0.8) - overhead - estimatedTokens(assistantModelPromptFields(prompt)) - 1024);
  if (!fixed && rows.reduce((n, row) => n + measure(row) + 1, 0) <= available)
    return { recent: [...rows], summary: [], matches: [], compacted: false };

  // Only at the high-water mark, make room before the next turn. The last
  // exchanges still take most of the available space; the old 14 KiB cap
  // does not apply to a model with a large window.
  const target = Math.floor(available * 0.85);
  const summaryBudget = fixed ? limit(options.summaryBytes, limits.summary) : Math.min(limits.summary, Math.floor(target * 0.15));
  const matchBudget = fixed ? limit(options.matchBytes, limits.matches) : Math.min(limits.matches, Math.floor(target * 0.10));
  const anchor = rows.find((row) => row.role === "user" && !row.kind);
  const recent: ConversationExcerpt[] = [];
  let left = fixed ? limit(options.recentBytes, limits.recent) : target - summaryBudget - matchBudget;
  let i = rows.length - 1;
  for (; i >= 0; i--) {
    const row = rows[i];
    if (row.proposal && measure(row) > left - 1) {
      const { proposal, ...plain } = row;
      if (measure(plain) <= left - 1) {
        recent.push(plain);
        left -= measure(plain) + 1;
        continue;
      }
    }
    if (measure(row) > left - 1) {
      if (!recent.length) {
        const { proposal, ...plain } = row;
        const excerpt = fitText(plain, left - 1, plain.text.length, 0, measure);
        if (excerpt) recent.push(excerpt);
      }
      break;
    }
    recent.push(row);
    left -= measure(row) + 1;
  }
  const old = rows.slice(0, i + 1);
  const matches = findOriginals(
    old,
    prompt.question,
    matchBudget,
  );
  const summary = compact(
    old,
    anchor,
    summaryBudget,
  ).filter(
    (entry) =>
      entry.source === anchor?.source ||
      entry.kind === "clarification" ||
      !matches.some(
        (hit) =>
          !hit.excerpt &&
          hit.source === entry.source &&
          hit.text === entry.text,
      ),
  );
  return {
    recent: recent.reverse(),
    summary,
    matches,
    compacted: old.length > 0,
  };
}

export function buildAssistantConversationContext(messages: readonly AssistantMessage[], prompt: AssistantPrompt, options: ContextOptions = {}) {
  return packAssistantConversationContext(assistantConversationOriginals(messages, prompt, options), prompt, options);
}
