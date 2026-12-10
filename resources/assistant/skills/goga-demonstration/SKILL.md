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

Desktop chooses how to connect. Do not read shell profiles, set a proxy, or
ask the user to configure one. If the connector reports that the show is
unavailable, use the status for this workspace rather than trying another address.

For inspection, connect and read the existing tabs; zero tabs is normal.
For a new diagram, build the complete HTML or SVG from the verified process
data **before connecting or creating a tab**. Then use a new page in the
existing context, unless the user identified a particular page to update.
Do not overwrite the first tab just because it exists. Adapt the content and
the verification selector below to the user's actual diagram.

```sh
ELECTRON_RUN_AS_NODE=1 "$GD_PLAYWRIGHT_NODE" <<'NODE'
(async () => {
  let phase = 'prepare', browser;
  function report(where, err) {
    // Playwright errors may contain the private address or page contents.
    const kind = [TypeError, ReferenceError, RangeError, SyntaxError]
      .find(type => err instanceof type)?.name || 'Error';
    const line = /^ *at (?:[^()\r\n]* \()?\[stdin\]:(\d+):(\d+)\)?$/m.exec(err?.stack || '');
    const at = line ? ` at script line ${line[1]}:${line[2]}` : '';
    console.error(`Demonstration ${where} failed (${kind})${at}`);
    process.exitCode = 1;
  }

  try {
    const html = `<!doctype html><meta charset="utf-8"><title>Process map</title>
      <main><h1>Process map</h1><ol><li data-stage="review">Review</li></ol></main>`;
    phase = 'connect';
    browser = process.env.GD_PLAYWRIGHT_CONNECT
      ? await require(process.env.GD_PLAYWRIGHT_CONNECT).connectClaudeDemo()
      : await require(process.env.GD_PLAYWRIGHT_CORE).chromium
          .connectOverCDP(process.env.GD_DEMO_CDP, { noDefaults: true, timeout: 5000 });
    phase = 'open page';
    const page = await browser.contexts()[0].newPage();
    phase = 'render';
    await page.setContent(html);
    phase = 'verify';
    await page.locator('[data-stage="review"]').waitFor({ state: 'visible' });
    phase = 'show';
    await page.bringToFront();
    console.log('Diagram verified and shown');
  } catch (err) {
    report(phase, err);
  } finally {
    if (browser) {
      try { await browser.close(); } // Disconnect only this CDP client.
      catch (err) { report('disconnect', err); }
    }
  }
})();
NODE
```

A preparation or rendering error is not a connection failure. Inspect the
failing code, correct it and verify the requested content before reporting
success. If a tab was already created, reuse the one you can identify as
your own for this task rather than opening duplicates. A cleanup failure
does not undo a verified result. Do not print raw exceptions or stack traces,
guess a port, repeat a denied action, close the user's tabs or stop the show.
