/** A Main-issued browser connection for exactly one live Desktop show.
 * Never sourced from the renderer, a project variable, or model input. */
export type AssistantDemoAccess = Readonly<{
  endpoint: string;
  port: number;
  playwright: string;
  node: string;
}>;

export type AssistantDemoUnavailable = "not-open" | "starting" | "port-not-assigned" | "in-use" | "unavailable" | "client-missing";
export type AssistantDemoResolution = AssistantDemoAccess | Readonly<{ unavailable: AssistantDemoUnavailable }>;

export function assistantDemoEnvironment(access: AssistantDemoAccess): Record<string, string> {
  return {
    GD_DEMO_CDP: access.endpoint,
    GD_PLAYWRIGHT_CORE: access.playwright,
    GD_PLAYWRIGHT_NODE: access.node,
  };
}

/** Both Claude routes use stock Bash with a preconfigured, lease-scoped proxy.
 * Keep the capability in its environment, never in model instructions. */
export function claudeDemoInstructions(access: AssistantDemoAccess | undefined, plan: boolean, reason?: AssistantDemoUnavailable): string {
  if (plan || !access) {
    // The decision is made for this turn, not inferred from missing Shell
    // variables or stale conversation history. Keep non-demo tasks unaffected.
    const messages: Record<AssistantDemoUnavailable, string> = {
      "not-open": "No live demonstration is open for this exact workspace. Ask the user to choose Launch → Start demonstration here.",
      "starting": "This demonstration is starting or transferring control. Wait until its agent connection is ready.",
      "port-not-assigned": "The demonstration for this workspace does not own the agent port. Ask the user to select Switch port to this demonstration if they want to move control.",
      "in-use": "Another client already controls this demonstration. Wait for it to disconnect, or ask the user to choose Transfer control here if they wish.",
      "client-missing": "This Desktop installation is missing its bundled Playwright client. Report this installation problem rather than suggesting a port change.",
      "unavailable": "Desktop could not prepare the private connection for this workspace's demonstration.",
    };
    const explanation = plan ? "Plan does not grant control of the live browser. To show a page, the user must choose a mode that permits browser actions." : messages[reason ?? "unavailable"];
    return "Only if the user asks to use the demonstration: " + explanation +
      " Availability is checked on the next message in this chat. Never guess a port or switch control automatically. Do not write a fallback file unless the user asks.";
  }
  return [
    "If the user asks to use this demonstration, use ordinary native Bash. Omit allowed_domains: the selected demonstration is already covered by the configured allowlist. Do not request wider network access or an unsandboxed command.",
    "Run a Node script via ELECTRON_RUN_AS_NODE=1 \"$GD_PLAYWRIGHT_NODE\". In the script use const {connectClaudeDemo}=require(process.env.GD_PLAYWRIGHT_CONNECT); const browser=await connectClaudeDemo();",
    "Use the existing browser context and create a page if needed. Disconnect after use; do not shut down the demonstration. Never print its address, guess a port, switch leases or bypass a denial.",
  ].join("\n");
}

/** The capability URI stays in the shell environment, not the message or prompt. */
export function assistantDemoInstructions(access: AssistantDemoAccess | undefined): string {
  if (!access) return "";
  return [
    "## Desktop demonstration",
    "If the user asks to use the current demonstration, use the harness's advertised native Shell and the bundled Playwright library.",
    "Run a normal Node script via ELECTRON_RUN_AS_NODE=1 \"$GD_PLAYWRIGHT_NODE\". In the script use require(process.env.GD_PLAYWRIGHT_CORE) and chromium.connectOverCDP(process.env.GD_DEMO_CDP).",
    "Use only this address for the demonstration. Do not print it, guess another port, reconnect after it is revoked or switch the demonstration automatically.",
    "The browser may have no pages: request a new page on the existing browser context if needed, and do not close the Desktop demonstration. Follow the current permission and operation mode.",
  ].join("\n");
}
