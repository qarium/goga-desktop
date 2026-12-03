import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
export interface ScriptedTool {
  name: string;
  args: (modelRequest: string) => unknown;
}
/** A deterministic inference backend only. The real ACP adapter must perform
 * every turn, report tool output, and call the actual private Desktop broker. */
export async function withAssistantModel<T>(
  steps: ScriptedTool[],
  run: (port: number, visited: string[]) => Promise<T>,
  observe?: (modelRequest: string) => void,
  pauseAnswer?: () => Promise<void>,
  replyText?: string,
) {
  const beginning = '{"answer":"synthetic desktop ',
    ending = 'reply"}',
    text = replyText ?? beginning + ending,
    visited: string[] = [];
  async function emitAnswer(append: (text: string) => void) {
    if (!pauseAnswer) return append(text);
    const prefix = replyText === undefined ? beginning : text.slice(0, Math.ceil(text.length / 2));
    append(prefix);
    await pauseAnswer();
    append(text.slice(prefix.length));
  }
  let step = 0,
    msg = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const b of req) chunks.push(Buffer.from(b));
    const body = Buffer.concat(chunks).toString("utf8");
    const r = JSON.parse(body || "{}"),
      url = (req.url || "").split("?")[0];
    const target = steps[step];
    const directTool = (r.tools || []).find((t: any) =>
      (t.name || t.function?.name || "").endsWith(target?.name ?? "NOT_A_TOOL"),
    );
    const space = (r.tools || []).find(
      (t: any) =>
        Array.isArray(t.tools) &&
        t.tools.some((child: any) => child.name === target?.name),
    );
    const name =
      directTool?.function?.name ||
      directTool?.name ||
      (space ? target?.name : null);
    const doTool = !!name && !!target;
    if (doTool) {
      step++;
    }
    const args = doTool ? JSON.stringify(target!.args(body)) : "{}",
      toolId = "tool_fixture_" + step,
      id = "msg_fixture_" + ++msg,
      outId = "resp_fixture_" + msg;

    visited.push((req.method || "GET") + " " + url);
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "fixture", object: "model" }],
        }),
      );
      return;
    }

    observe?.(body);
    if (
      !url.endsWith("/messages") &&
      !url.endsWith("/responses") &&
      !r.stream
    ) {
      const message = doTool
        ? {
            role: "assistant",
            tool_calls: [
              {
                id: toolId,
                type: "function",
                function: { name, arguments: args },
              },
            ],
          }
        : { role: "assistant", content: text };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id,
          object: "chat.completion",
          created: 1,
          model: r.model,
          choices: [
            {
              index: 0,
              message,
              finish_reason: doTool ? "tool_calls" : "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
        }),
      );
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
    const emit = (data: unknown, event?: string) =>
      res.write(
        (event ? "event: " + event + "\n" : "") +
          "data: " +
          JSON.stringify(data) +
          "\n\n",
      );
    if (url.endsWith("/messages")) {
      const event = (type: string, more: object) =>
        emit({ type, ...more }, type);
      event("message_start", {
        message: {
          id,
          type: "message",
          role: "assistant",
          model: r.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 15, output_tokens: 0 },
        },
      });
      if (doTool) {
        event("content_block_start", {
          index: 0,
          content_block: {
            type: "tool_use",
            id: toolId,
            name,
            input: {},
          },
        });
        event("content_block_delta", {
          index: 0,
          delta: { type: "input_json_delta", partial_json: args },
        });
      } else {
        event("content_block_start", {
          index: 0,
          content_block: { type: "text", text: "" },
        });
        await emitAnswer((part) => event("content_block_delta", {
          index: 0,
          delta: { type: "text_delta", text: part },
        }));
      }
      event("content_block_stop", { index: 0 });
      event("message_delta", {
        delta: {
          stop_reason: doTool ? "tool_use" : "end_turn",
          stop_sequence: null,
        },
        usage: { output_tokens: 5 },
      });
      event("message_stop", {});
    } else if (url.endsWith("/responses")) {
      const head = {
        id: outId,
        object: "response",
        created_at: 1,
        model: r.model,
        output: [],
        status: "in_progress",
      };
      const item = {
        id,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      };
      const event = (type: string, more: object) =>
        emit({ type, ...more }, type);
      event("response.created", { sequence_number: 0, response: head });
      if (doTool) {
        const tool = {
          id: "fc_" + step,
          type: "function_call",
          call_id: toolId,
          name,
          arguments: args,
          status: "completed",
          ...(space ? { namespace: space.name } : {}),
        };
        event("response.output_item.added", {
          sequence_number: 1,
          output_index: 0,
          item: { ...tool, status: "in_progress", arguments: "" },
        });
        event("response.function_call_arguments.delta", {
          sequence_number: 2,
          item_id: tool.id,
          output_index: 0,
          delta: args,
        });
        event("response.function_call_arguments.done", {
          sequence_number: 3,
          item_id: tool.id,
          output_index: 0,
          arguments: args,
        });
        event("response.output_item.done", {
          sequence_number: 4,
          output_index: 0,
          item: tool,
        });
        event("response.completed", {
          sequence_number: 5,
          response: {
            ...head,
            status: "completed",
            output: [tool],
            usage: {
              input_tokens: 15,
              output_tokens: 5,
              total_tokens: 20,
            },
          },
        });
        res.end();
        return;
      }
      event("response.output_item.added", {
        sequence_number: 1,
        output_index: 0,
        item: { ...item, status: "in_progress", content: [] },
      });
      event("response.content_part.added", {
        sequence_number: 2,
        output_index: 0,
        content_index: 0,
        item_id: id,
        part: { type: "output_text", text: "", annotations: [] },
      });
      let sequence = 3;
      await emitAnswer((part) => event("response.output_text.delta", {
        sequence_number: sequence++,
        output_index: 0,
        content_index: 0,
        item_id: id,
        delta: part,
      }));
      event("response.output_text.done", {
        sequence_number: sequence++,
        output_index: 0,
        content_index: 0,
        item_id: id,
        text,
      });
      event("response.content_part.done", {
        sequence_number: sequence++,
        output_index: 0,
        content_index: 0,
        item_id: id,
        part: item.content[0],
      });
      event("response.output_item.done", {
        sequence_number: sequence++,
        output_index: 0,
        item,
      });
      event("response.completed", {
        sequence_number: sequence++,
        response: {
          ...head,
          status: "completed",
          output: [item],
          usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
        },
      });
    } else {
      const chunk = (delta: object, finish_reason: null | string) =>
        emit({
          id,
          object: "chat.completion.chunk",
          created: 1,
          model: r.model,
          choices: [{ index: 0, delta, finish_reason }],
        });
      if (doTool) {
        chunk(
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: toolId,
                type: "function",
                function: { name, arguments: args },
              },
            ],
          },
          null,
        );
        chunk({}, "tool_calls");
      } else {
        if (pauseAnswer) {
          chunk({ role: "assistant" }, null);
          await emitAnswer((part) => chunk({ content: part }, null));
        } else chunk({ role: "assistant", content: text }, null);
        chunk({}, "stop");
      }
      res.write("data: [DONE]\n\n");
    }
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    return await run((server.address() as AddressInfo).port, visited);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}
