import type { Token } from "marked";
import {
  MARKDOWN_MAX_CHARACTERS,
  MARKDOWN_PARSE_TIMEOUT,
} from "../history-markdown-limits";

const maxJobs = 64;
const maxQueueWait = 4 * MARKDOWN_PARSE_TIMEOUT;
const unavailable = () => new Error("Assistant Markdown unavailable");

type ParseJob = {
  text: string;
  queuedAt: number;
  detach: () => void;
  resolve: (tokens: Token[]) => void;
  reject: (error: Error) => void;
};

/** A transcript mounts many messages at once. Reuse one worker across that
 * burst, fencing it on cancellation or failure, then release it when idle.
 * Neither source text nor tokens are cached across conversations. */
export function createAssistantMarkdownQueue(startWorker: () => Worker) {
  const waiting: ParseJob[] = [];
  let worker: Worker | undefined;
  let active: ParseJob | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let scheduled = false;

  function release() {
    if (!worker) return;
    const old = worker;
    worker = undefined;
    old.onmessage = old.onerror = old.onmessageerror = null;
    old.terminate();
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(processQueue);
  }

  function finish(job: ParseJob, tokens?: Token[]) {
    if (active === job) {
      active = undefined;
      clearTimeout(timeout);
      timeout = undefined;
    } else {
      const index = waiting.indexOf(job);
      if (index < 0) return;
      waiting.splice(index, 1);
    }
    job.detach();
    if (tokens) job.resolve(tokens);
    else job.reject(unavailable());
    schedule();
  }

  function openWorker() {
    const started = startWorker();
    worker = started;
    const broken = () => {
      if (worker !== started || !active) return;
      const job = active;
      release();
      finish(job);
    };
    started.onmessage = (event) => {
      if (worker !== started || !active) return;
      const payload = event.data;
      if (payload?.ok === true && Array.isArray(payload.tokens))
        finish(active, payload.tokens);
      else if (payload?.ok === false) finish(active);
      else broken();
    };
    started.onerror = (event) => {
      event.preventDefault();
      broken();
    };
    started.onmessageerror = broken;
    return started;
  }

  function processQueue() {
    scheduled = false;
    if (active) return;
    while (waiting.length && Date.now() - waiting[0].queuedAt > maxQueueWait) {
      finish(waiting[0]);
    }
    const job = waiting.shift();
    if (!job) {
      release();
      return;
    }
    active = job;
    try {
      const current = worker ?? openWorker();
      timeout = setTimeout(() => {
        if (active !== job) return;
        release();
        finish(job);
      }, MARKDOWN_PARSE_TIMEOUT);
      current.postMessage({ text: job.text });
    } catch {
      release();
      finish(job);
    }
  }

  return (text: string, signal: AbortSignal): Promise<Token[]> => {
    if (
      signal.aborted ||
      text.length > MARKDOWN_MAX_CHARACTERS ||
      waiting.length + Number(!!active) >= maxJobs
    ) {
      return Promise.reject(unavailable());
    }
    return new Promise((resolve, reject) => {
      const abort = () => {
        if (active === job) release();
        finish(job);
      };
      const job: ParseJob = {
        text,
        queuedAt: Date.now(),
        detach: () => signal.removeEventListener("abort", abort),
        resolve,
        reject,
      };
      waiting.push(job);
      signal.addEventListener("abort", abort, { once: true });
      schedule();
    });
  };
}

export const parseAssistantMarkdown = createAssistantMarkdownQueue(
  () =>
    new Worker(new URL("../history-markdown-worker.ts", import.meta.url), {
      type: "module",
    }),
);
