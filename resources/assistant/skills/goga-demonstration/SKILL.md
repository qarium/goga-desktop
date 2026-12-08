---
name: goga-demonstration
description: Use when the user asks to inspect or interact with the current Goga Desktop demonstration browser.
---

# Connect to the current demonstration

Use the already available Shell or Bash and follow the current approval mode.
Desktop supplies `$GD_DEMO_CDP`, `$GD_PLAYWRIGHT_CORE` (bundled `playwright-core`) and
`$GD_PLAYWRIGHT_NODE`. If any is missing, use the reason and next step Desktop provides for this turn.
If none was provided, report only that the connection is unavailable; do not guess a port or launch another browser. Never print or
save `$GD_DEMO_CDP`.

```sh
ELECTRON_RUN_AS_NODE=1 "$GD_PLAYWRIGHT_NODE" <<'NODE'
(async () => {
  const browser = process.env.GD_PLAYWRIGHT_CONNECT
    ? await require(process.env.GD_PLAYWRIGHT_CONNECT).connectClaudeDemo()
    : await require(process.env.GD_PLAYWRIGHT_CORE).chromium
        .connectOverCDP(process.env.GD_DEMO_CDP, { noDefaults: true, timeout: 5000 });
  try {
    console.log('Open tabs:', browser.contexts()[0].pages().length);
  } finally {
    await browser.close(); // Disconnect this CDP client.
  }
})().catch(() => { console.error('Demonstration connection unavailable'); process.exitCode = 1; });
NODE
```

Use the existing browser context. Zero tabs is normal: open a new page only if
the task needs one. Do not stop the demonstration or close the user's tabs.
