import { z } from "zod";
// This only lets the adapter ASK the Desktop broker. The broker separately validates the
// handle, generation and workspace; writes also require a current file version and explicit approval.
export function scopedMcpPermissions(names: readonly string[]) {
  const allowed = new Set(names.map((n) => "mcp__goga_desktop__" + n)),
    calls = new Map<string, string | null>(),
    granted = new Set<string>();
  const deny = () => ({ outcome: { outcome: "cancelled" as const } });
  return {
    observe(sid: string, raw: unknown) {
      const parsed = z
        .object({
          sessionUpdate: z.string(),
          toolCallId: z.string().min(1).max(256),
          status: z.string().optional(),
          kind: z.string().optional(),
          _meta: z
            .object({ is_mcp_tool_call: z.boolean().optional() })
            .optional(),
          rawInput: z.unknown(),
        })
        .safeParse(raw);
      if (!parsed.success || !sid) return;
      const u = parsed.data;
      if (u.sessionUpdate === "tool_call" && calls.size < 256) {
        const v = z
          .object({ server: z.literal("goga_desktop"), tool: z.string() })
          .safeParse(u.rawInput);
        const ok =
          !calls.has(u.toolCallId) &&
          u._meta?.is_mcp_tool_call === true &&
          u.kind === "execute" &&
          u.status === "in_progress" &&
          v.success &&
          names.includes(v.data.tool);
        calls.set(u.toolCallId, ok ? sid : null);
      } else if (
        u.sessionUpdate === "tool_call_update" &&
        calls.has(u.toolCallId) &&
        ["completed", "failed", "cancelled"].includes(u.status ?? "")
      )
        calls.set(u.toolCallId, null);
    },
    decide(sid: string, raw: unknown) {
      const parsed = z
        .object({
          sessionId: z.string(),
          options: z
            .array(z.object({ kind: z.string(), optionId: z.string() }))
            .max(32),
          _meta: z
            .object({ is_mcp_tool_approval: z.boolean().optional() })
            .optional(),
          toolCall: z.object({
            toolCallId: z.string(),
            kind: z.string().optional(),
            status: z.string().optional(),
            _meta: z
              .object({
                toolName: z.string().optional(),
                claudeCode: z
                  .object({
                    mcpServer: z.object({ name: z.string() }),
                    toolName: z.string(),
                  })
                  .optional(),
              })
              .optional(),
          }),
        })
        .safeParse(raw);
      if (!parsed.success || !sid || parsed.data.sessionId !== sid)
        return deny();
      const { toolCall: call, options, _meta } = parsed.data,
        discovered = calls.get(call.toolCallId);
      if (calls.has(call.toolCallId)) calls.set(call.toolCallId, null);
      const meta = call._meta;
      const exact = meta?.claudeCode
        ? meta.claudeCode.mcpServer.name === "goga_desktop" &&
          allowed.has(meta.claudeCode.toolName)
        : allowed.has(meta?.toolName ?? "");
      const codex =
        discovered === sid &&
        call.kind === "execute" &&
        call.status === "pending" &&
        _meta?.is_mcp_tool_approval === true;
      const once = options.find(
        (o) =>
          o.kind === "allow_once" && (!codex || o.optionId === "allow_once"),
      );
      if (
        granted.size >= 128 ||
        granted.has(call.toolCallId) ||
        (!exact && !codex) ||
        !once
      )
        return deny();
      granted.add(call.toolCallId);
      return {
        outcome: { outcome: "selected" as const, optionId: once.optionId },
      };
    },
  };
}
