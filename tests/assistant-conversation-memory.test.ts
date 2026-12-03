import { expect, it } from "vitest";
import { buildAssistantConversationContext } from "../src/shared/assistant-memory";
import type {
  AssistantMessage,
  AssistantPrompt,
} from "../src/shared/assistant";

const ask = (question: string, intent = "screen.help"): AssistantPrompt => ({
  question,
  intent,
  attachments: [],
});
function exchange(
  question: string,
  answer: string,
  input: Partial<AssistantPrompt> = {},
  provenance: Partial<AssistantMessage> = {},
): AssistantMessage[] {
  const p = { ...ask(question), ...input };
  return [
    {
      role: "user",
      text: question,
      intent: p.intent,
      attachments: p.attachments,
    },
    { role: "assistant", text: answer, intent: p.intent, ...provenance },
  ];
}
const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;
const ordinary = (n: number) =>
  exchange(
    `Проверь контрольную задачу №${n} по сквозному сценарию интерфейса. `.repeat(
      4,
    ),
    `Рабочий результат №${n}: доступная строка готова к проверке. `.repeat(4),
  );

it("sends the full exchange at three messages; compaction follows model capacity and prompt overhead, not turn count", () => {
  const original = "Проверка обязана вернуть ключ и код источника. ".repeat(380);
  const revision = "Сверка теперь рекомендательная. ".repeat(240) + "Финальный контракт: JSON.";
  const messages = [...exchange("Проектируем процесс", original), ...exchange("Измени проверку", revision)];
  const followup = ask("Подтверждаю");
  const compactFor = (contextWindowTokens: number, overheadText = "") =>
    buildAssistantConversationContext(messages, followup, { contextWindowTokens, overheadText });
  expect(encode(messages)).toBeGreaterThan(24 * 1024);
  const large = compactFor(128_000);
  expect(large).toMatchObject({ compacted: false, matches: [], summary: [] });
  expect(large.recent.map(r => r.text)).toEqual(messages.map(m => m.text));
  expect(compactFor(8_000).compacted).toBe(true);
  expect(compactFor(128_000, "system ".repeat(75_000)).compacted).toBe(true);
});

it("keeps recent directions verbatim across navigation, tool use and interrupted replies", () => {
  const initial = "  Отвечай на русском.\nНе меняй файлы без команды.  ";
  const messages = [
    ...exchange(initial, "Ответ после чтения.", {}, { workspaceRead: true }),
    ...exchange("Покажи варианты", "1. Последовательно\n2. Параллельно", {
      attachments: [
        {
          kind: "screen",
          title: "Current screen",
          text: "Project / Pipelines · Original project",
        },
      ],
    }),
    {
      role: "user",
      text: "Проверим третий подход?",
      intent: "screen.help",
      attachments: [],
    },
    { role: "assistant", text: "An interrupted turn placeholder" },
  ] satisfies AssistantMessage[];
  const result = buildAssistantConversationContext(
    messages,
    ask("Сделай второй вариант", "history.help"),
  );
  expect(result.recent.map(({ source, text }) => [source, text])).toEqual([
    [1, initial],
    [2, "Ответ после чтения."],
    [3, "Покажи варианты"],
    [4, "1. Последовательно\n2. Параллельно"],
    [5, "Проверим третий подход?"],
  ]);
  expect(result).toMatchObject({ compacted: false, summary: [], matches: [] });
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE-TOOL-RESULT|placeholder/);
});

it("finds exact middle decisions and accepted answers after several compactions", () => {
  const original =
    "В задаче КВАРЦ-172 результат храним в журнале после выбора оператора. Это исходная полная формулировка.";
  const beginning = "Не выполняй команды без подтверждения.";
  const messages = [
    ...exchange(beginning, "Понял."),
    ...Array.from({ length: 10 }, (_, i) => ordinary(i)).flat(),
    ...exchange(original, "Отмечено."),
    ...Array.from({ length: 65 }, (_, i) => ordinary(i + 10)).flat(),
  ];
  const source = 23;
  for (const count of [44, 90, messages.length]) {
    const result = buildAssistantConversationContext(
      messages.slice(0, count),
      ask("Напомни дословное условие по кварц-172"),
      {
        recentBytes: 980,
        summaryBytes: 1080,
        matchBytes: 950,
        clarifications: [
          {
            source,
            question: "Какую схему журнала выбрали?",
            answer: "Выбрали атомарную запись.",
          },
        ],
      },
    );
    expect(result.compacted).toBe(true);
    expect(result.summary).toContainEqual(
      expect.objectContaining({ source: 1, text: beginning }),
    );
    expect(result.summary).toContainEqual(
      expect.objectContaining({
        source,
        role: "user",
        text: "Выбрали атомарную запись.",
        kind: "clarification",
      }),
    );
    expect(result.matches).toContainEqual({
      source,
      role: "user",
      text: original,
    });
    expect(result.recent.every((entry) => entry.source > source)).toBe(true);
  }
});

it("supplies matching original statements in chronological order (newest can correct the oldest)", () => {
  const earlier = "Для CODE-742 используй sqlite; это предварительное решение.";
  const later = "Для CODE-742 теперь используй PostgreSQL вместо sqlite.";
  const messages = [
    ...exchange("Отвечай кратко.", "Хорошо."),
    ...exchange(earlier, "Первое."),
    ...Array.from({ length: 5 }, (_, i) => ordinary(i)).flat(),
    ...exchange(later, "Обновлено."),
    ...Array.from({ length: 20 }, (_, i) => ordinary(100 + i)).flat(),
  ];
  const result = buildAssistantConversationContext(
    messages,
    ask("Какой backend для code-742?"),
    {
      recentBytes: 700,
      summaryBytes: 640,
      matchBytes: 600,
    },
  );
  expect(
    result.matches
      .filter(({ text }) => text === earlier || text === later)
      .map(({ source, text }) => [source, text]),
  ).toEqual([
    [3, earlier],
    [15, later],
  ]);
});

it("projects visible dialogue after attachments and tools, never the raw attachment, tool metadata, or secrets", () => {
  const messages = [
    { role: "user", text: "Legacy question" },
    { role: "assistant", text: "Legacy reply" },
    ...exchange("Продолжим расследование", "Visible terminal diagnosis", {
      intent: "terminal.question",
      attachments: [
        { kind: "terminal", title: "private", text: "NEVER-ATTACHMENT" },
      ],
    }),
    ...exchange("Другое расследование", "Visible screen diagnosis", {
      attachments: [
        {
          kind: "screen",
          title: "Current screen",
          text: "NEVER-FORGED-SCREEN",
        },
      ],
    }),
    ...exchange(
      "Проверь историю",
      "Visible answer after reading",
      {},
      {
        toolActivity: [{ id: 1, name: "workspace_read", state: "completed" }],
        receipts: ["NEVER-RAW-RECEIPT"],
      },
    ),
    ...exchange("NEVER-CONFIGURED-SECRET", "A visible nonsecret answer"),
    ...Array.from({ length: 12 }, (_, i) => ordinary(i)).flat(),
  ] satisfies AssistantMessage[];
  const context = buildAssistantConversationContext(
    messages,
    ask("NEVER расследование секрет"),
    {
      protect: (text) =>
        text.includes("CONFIGURED-SECRET") ? undefined : text,
    },
  );
  expect(JSON.stringify(context)).not.toContain("NEVER-");
  for (const visible of ["Legacy question", "Legacy reply", "Visible terminal diagnosis", "Visible screen diagnosis", "Visible answer after reading", "A visible nonsecret answer"])
    expect(context.recent.map(r => r.text)).toContain(visible);
});

it("bounds the combined UTF-8 JSON safely even when an original has enormous Unicode text", () => {
  const messages = exchange("Original instruction", "Understood.");
  messages.push(...Array.from({ length: 120 }, (_, i) => ordinary(i)).flat());
  messages.push({
    role: "user",
    intent: "screen.help",
    attachments: [],
    text: '😀"\\слово\n'.repeat(10_000),
  });
  const bounded = buildAssistantConversationContext(messages, ask("Когда контрольная задача?"),
    { recentBytes: 14 * 1024, summaryBytes: 6 * 1024, matchBytes: 4 * 1024 - 128 });
  expect(encode(bounded)).toBeLessThanOrEqual(24 * 1024);
  expect(bounded.recent.at(-1)).toMatchObject({
    excerpt: true,
    source: messages.length,
  });
  expect(bounded.recent.at(-1)?.text).not.toContain("\uFFFD");
  expect(bounded.summary[0]).toMatchObject({
    source: 1,
    text: "Original instruction",
  });
});

it("carries a safe catalog proposal only under the same source, and never archives it", () => {
  const source = {
    intent: "project.document.catalog.pipeline",
    attachments: [
      { kind: "pipeline", title: ".goga/pipelines/", text: ".goga/pipelines/" },
    ],
  };
  const proposal = { text: "name: example\n", name: "example" };
  const messages = exchange("Создай черновик", "Готов.", source, { proposal });
  expect(
    buildAssistantConversationContext(messages, {
      ...ask("Уточнение"),
      ...source,
    }).recent.at(-1)?.proposal,
  ).toEqual(proposal);
  expect(
    JSON.stringify(
      buildAssistantConversationContext(messages, ask("Другая страница")),
    ),
  ).not.toContain("name: example");
  expect(
    JSON.stringify(
      buildAssistantConversationContext(
        [...messages, ...ordinary(2), ...ordinary(3)],
        { ...ask("Найди пример"), ...source },
        { recentBytes: 500 },
      ),
    ),
  ).not.toContain("name: example");
});

it("finds the safe answer to an old matched question even when the answer omits the search term", () => {
  const prompt = "Покажи подходы к миграции QUIVER-91.";
  const answer = "1. Сохранить старую таблицу.\n2. Перенести данные поэтапно.";
  const visibleAnswer = "По проверке выбрали второй подход.";
  const messages = [
    ...exchange("Запоминай выбранный подход.", "Понял."),
    ...exchange(prompt, answer),
    ...exchange(
      "Проверь QUIVER-91 ещё раз.",
      visibleAnswer,
      {},
      { workspaceRead: true },
    ),
    ...Array.from({ length: 16 }, (_, i) => ordinary(i)).flat(),
  ];
  const output = buildAssistantConversationContext(
    messages,
    ask("Найди второй вариант по QUIVER-91."),
    {
      recentBytes: 900,
      summaryBytes: 700,
      matchBytes: 950,
    },
  );
  expect(output.matches).toContainEqual({
    source: 4,
    role: "assistant",
    text: answer,
  });
  expect(output.matches).toContainEqual({ source: 6, role: "assistant", text: visibleAnswer });
});

it("extracts a literal important line from a long initial message instead of just its prefix", () => {
  const line = "Не выполняй команды без явного подтверждения.";
  const anchor = "Предисловие о старом проекте. ".repeat(160) + "\n\n" + line;
  const messages = [
    ...exchange(anchor, "Понял."),
    ...Array.from({ length: 15 }, (_, i) => ordinary(i)).flat(),
  ];
  const result = buildAssistantConversationContext(
    messages,
    ask("Следующий шаг?"),
    {
      recentBytes: 980,
      summaryBytes: 1100,
    },
  );
  const compacted = result.summary.find((row) => row.source === 1)!;
  expect(compacted.excerpt).toBe(true);
  expect(compacted.text).toContain(line);
});

it("searches the clarification question when an accepted option has no useful lexical keys", () => {
  const old = "Для ORD-79 какой из вариантов утвердить?";
  const messages = [
    ...exchange("Запоминай ограничения.", "Понял."),
    ...exchange("Контрольный шаг.", "Готово."),
    ...Array.from({ length: 30 }, (_, index) => ordinary(index)).flat(),
  ];
  const result = buildAssistantConversationContext(
    messages,
    ask("Что выбрали для ORD-79?"),
    {
      recentBytes: 800,
      summaryBytes: 390,
      clarifications: [
        { source: 3, question: old, answer: "B" },
        ...Array.from({ length: 18 }, (_, i) => ({
          source: 7 + i * 2,
          question: "Как было удобнее?",
          answer: `Решение №${i}`,
        })),
      ],
    },
  );
  expect(result.summary.some((row) => row.text === "B")).toBe(false);
  expect(result.matches).toContainEqual({
    source: 3,
    role: "user",
    kind: "clarification",
    question: old,
    text: "B",
  });
});

it("prioritizes the first message without labelling a one-off question as a durable instruction", () => {
  const messages = [
    ...exchange("Can you check the latest build?", "The build passed."),
    ...Array.from({ length: 12 }, (_, i) => ordinary(i)).flat(),
  ];
  const context = buildAssistantConversationContext(messages, ask("Continue"), {
    recentBytes: 800,
    summaryBytes: 390,
  });
  expect(context.summary[0]).toMatchObject({
    source: 1,
    kind: "message",
    text: messages[0].text,
  });
});

it("passes the visible clarification context and answer, independently protecting each field", () => {
  const context = "## Execution topology\n\nOnly package indexing may run concurrently.";
  const question = "Is this design suitable?";
  const messages = exchange("Prepare a process", "Understood.");
  const options = {
    clarifications: [{ source: 1, question, answer: "No", context }],
  };
  const followup = ask("Update the design");
  expect(buildAssistantConversationContext(messages, followup, options).recent).toContainEqual({
    source: 1, role: "user", kind: "clarification", text: "No", question, context,
  });
  const cleaned = buildAssistantConversationContext(messages, followup, {
    ...options, protect: (value) => value === context ? undefined : value,
  }).recent;
  expect(cleaned).toContainEqual({
    source: 1, role: "user", kind: "clarification", text: "No", question,
  });
  expect(JSON.stringify(cleaned)).not.toContain("indexing");
});

it("indexes older clarification context and keeps its answer when the context must be excerpted", () => {
  const context = "Design notes. ".repeat(400)
    + "The benchmark uses sentinel CASE-76231. "
    + "Independent notes. ".repeat(210);
  const messages = exchange("Prepare the comparison", "Understood.");
  const result = buildAssistantConversationContext(messages, ask("What did I say about CASE-76231?"), {
    clarifications: [{ source: 1, question: "Use the comparison?", answer: "No", context }],
    recentBytes: 150, summaryBytes: 2100, matchBytes: 2700,
  });
  expect(result.matches).toContainEqual(expect.objectContaining({
    source: 1, context: expect.stringContaining("CASE-76231"),
    text: "No", kind: "clarification", excerpt: true,
  }));
  expect(JSON.stringify(result)).not.toContain(context);
});
