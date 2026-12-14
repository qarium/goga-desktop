export const assistantReplyLanguageRule =
  "Reply in the user's language unless they ask for another language.";

/** Add a connection preference to the system context without changing task, tools or session identity. */
export function withConnectionInstructions(base: string, additions?: string): string {
  if (!additions?.trim()) return base;
  const block = "Additional instructions for this connection:\n" + additions;
  return base ? base + "\n\n" + block : block;
}
