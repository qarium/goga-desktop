// Actual pointer and keyboard interaction with the production Schema component,
// in a disposable Electron window. The fixture supplies a known compiled graph;
// host / package / real-engine integration is verified separately.
import assert from "node:assert/strict";
import {
  fixturePipeline,
  verifyDiagramFit,
} from "./process-diagram-fit-native.mjs";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { _electron } from "playwright-core";
import executablePath from "electron";
const cwd = fileURLToPath(new URL("..", import.meta.url)),
  tmp = await mkdtemp(path.join(os.tmpdir(), "goga-process-schema-"));
const longFieldKey = "custom_configuration_".repeat(6) + "field";
const fixture = {
  pipeline: {
    name: "demo",
    path: ".goga/pipelines/demo.yml",
    readOnly: false,
    text: "name: Demo\ndescription: Demo process\n---\n- name: first\n  title: First\n  prompt: First\n\n- name: second\n  title: Second\n  script: echo ok\n\n- name: third\n  title: Third\n  prompt: Third",
  },
  workflow: {
    name: "demo",
    path: ".goga/workflows/demo.yml",
    readOnly: false,
    text: 'prompt: Global\nstages:\n  first:\n    prompt: "Run {{ channel }}" # Preserve template\n',
  },
  profile: {
    name: "default",
    path: ".goga/profiles/default.yml",
    readOnly: false,
    text: "channel: team\n",
  },
};
const fieldLayoutSource = fixture.pipeline.text.replace("  prompt: First", [
  "  prompt: First",
  "  gates:",
  "    - name: check",
  "      script: python3 scripts/gates/validate.py --run-dir " + "nested_directory/".repeat(9),
  `  ${longFieldKey}:`,
  `    ${longFieldKey}: extra value`,
].join("\n"));
let app;
try {
  await build({
    absWorkingDir: cwd,
    stdin: {
      loader: "tsx",
      resolveDir: cwd,
      contents: `
 import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {ProcessSchema} from './src/renderer/processes/ProcessSchema';import './src/renderer/style.css';import {readData} from './src/renderer/processes/ProcessSchemaSource';
 const initial=${JSON.stringify(fixture)};
 const examples=${JSON.stringify(Object.fromEntries(["small", "long", "mixed", "large"].map((k) => [k, fixturePipeline(k)])))};
 const source=examples[new URL(location.href).searchParams.get("fit")];
 if(source) initial.pipeline.text=source;
 if(new URL(location.href).searchParams.has("fieldLayout")) initial.pipeline.text=${JSON.stringify(fieldLayoutSource)};
 function App(){const [s,ss]=useState(initial);const p=readData(s.pipeline.text,1),stages=p.map((d,i)=>({id:d.name,title:d.title,type:d.script?'script':'agent',fields:{...d},dependsOn:d.depends_on??(i?[p[i-1].name]:[])})); const v={status:'ready',stages,completeness:'static-no-hooks',renderedWorkflow:s.workflow.text.replace('{{ channel }}','team'),appliedWorkflow:'demo',profileName:'default',profileSource:'project'};
 return <><div id="available-workspace" style={{height:'calc(100vh - 6px)',overflow:'auto',display:'flex',flexDirection:'column'}}><ProcessSchema preview={v} sources={s} onSource={k=>document.body.dataset.open=k} onEdit={es=>{document.body.dataset.editCount=String(Number(document.body.dataset.editCount||0)+1);const n={...s};for(const e of es){if(e.before!==n[e.kind].text)throw Error('stale fixture');n[e.kind]={...n[e.kind],text:e.after}}ss(n)}}/></div><output hidden id="source">{JSON.stringify(s)}</output></>}
 createRoot(document.getElementById('root')).render(<App/>)
 `,
    },
    bundle: true,
    format: "iife",
    jsx: "automatic",
    outfile: path.join(tmp, "ui.js"),
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  });
  await writeFile(
    path.join(tmp, "index.html"),
    "<meta charset=utf-8><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; style-src 'self' 'unsafe-inline'\"><link rel=stylesheet href=ui.css><div id=root></div><script src=ui.js></script>",
  );
  await writeFile(
    path.join(tmp, "main.cjs"),
    "const {app,BrowserWindow}=require('electron');const path=require('node:path');app.setPath('userData',path.join(__dirname,'profile'));app.whenReady().then(()=>{let w=new BrowserWindow({width:980,height:750,webPreferences:{sandbox:true,contextIsolation:true}});w.loadFile(path.join(__dirname,'index.html'));});",
  );
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await _electron.launch({
    executablePath,
    args: [
      path.join(tmp, "main.cjs"),
      "--user-data-dir=" + path.join(tmp, "profile"),
    ],
    env,
    timeout: 25000,
  });
  const page = await app.firstWindow(),
    button = (name) => page.getByRole("button", { name, exact: true }),
    modal = () => page.getByRole("dialog");
  page.setDefaultTimeout(7500);
  const data = async () =>
    JSON.parse(await page.locator("#source").textContent());
  // A long nested value must wrap without making DSL keys break in two.
  const originalUrl = page.url();
  const previousSize = page.viewportSize() ?? { width: 980, height: 750 };
  const fieldUrl = new URL(originalUrl);
  fieldUrl.searchParams.set("fieldLayout", "true");
  await page.goto(fieldUrl.href);
  await page.setViewportSize({ width: 620, height: 620 });
  const term = page.locator(".ps-value dt").filter({ hasText: /^script$/ });
  await term.waitFor();
  const metrics = (el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const cell = el.closest(".ps-field-cell");
    const value = el.nextElementSibling;
    return {
      lines: new Set([...range.getClientRects()].map((r) => r.top)).size,
      cellOverflow: cell.scrollWidth - cell.clientWidth,
      valueHeight: value.clientHeight,
      lineHeight: parseFloat(getComputedStyle(value).lineHeight),
    };
  };
  const short = await term.evaluate(metrics);
  assert.equal(short.lines, 1, "The nested key script must occupy a single line");
  assert.ok(short.valueHeight >= 2 * short.lineHeight && short.cellOverflow <= 1,
    "A long script wraps within its column");
  for (const selector of [".ps-cell-head > b", ".ps-value dt"]) {
    const found = page.locator(selector).filter({hasText: longFieldKey}).first();
    const result = await found.evaluate(metrics);
    assert.equal(result.lines, 1, "Even an oversized key must stay unbroken");
    assert.ok(result.cellOverflow <= 1, "An oversized key must not widen the inspector");
    assert.equal(await found.getAttribute("title"), longFieldKey, "A clipped key retains its full label");
  }
  console.log("PASS field layout: unbroken keys, wrapping script and no horizontal overflow");
  await page.setViewportSize(previousSize);
  await page.goto(originalUrl);
  await verifyDiagramFit(page);
  await button("Document").click();
  const doc = page.getByRole("region", { name: "Document", exact: true });
  const stage = page.getByRole("region", { name: "Stage", exact: true });
  for (const width of [620, 980]) {
    await page.setViewportSize({ ...previousSize, width });
    const left = await doc.getByRole("group", { name: "Pipeline", exact: true }).boundingBox();
    const right = await doc.getByRole("group", { name: "Workflow", exact: true }).boundingBox();
    assert.ok(left && right && left.x + left.width <= right.x && left.y === right.y);
    assert.ok(await doc.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
  await page.setViewportSize(previousSize);
  await doc.getByRole("button", { name: "Add pipeline field" }).click();
  await modal().getByRole("combobox", { name: "Field" }).selectOption("repeatable");
  await modal().getByRole("checkbox", { name: "repeatable" }).check();
  await modal().getByRole("button", { name: "Apply" }).click();
  assert.equal((await data()).pipeline.text, fixture.pipeline.text.replace("---", "repeatable: true\n---"));
  assert.equal((await data()).workflow.text, fixture.workflow.text);
  await button("Undo").click();
  await doc.getByRole("button", { name: "Add workflow field" }).click();
  await modal().getByRole("combobox", { name: "Field" }).selectOption("agent");
  await modal().getByRole("textbox", { name: "agent" }).fill("reviewer");
  await modal().getByRole("button", { name: "Apply" }).click();
  assert.equal((await data()).pipeline.text, fixture.pipeline.text);
  assert.equal((await data()).workflow.text, fixture.workflow.text + "agent: reviewer\n");
  await button("Undo").click();
  assert.deepEqual(await data(), fixture);
  console.log("PASS Document: two columns, independent pipeline and workflow additions, and Undo.");
  await page
    .locator(".ps-document summary")
    .filter({ hasText: "Source template" })
    .click();
  assert.ok(await page.locator(".ps-document pre").first().isVisible());
  await button("Expand Document").click();
  assert.equal(await page.locator(".ps-graph-world").count(), 0);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".ps-graph-world").count(), 1);
  await stage.getByRole("button", { name: "Edit prompt · Workflow", exact: true }).click();
  assert.equal(
    await modal().getByRole("textbox", { name: "prompt" }).inputValue(),
    "Run {{ channel }}",
  );
  await modal()
    .getByRole("textbox", { name: "prompt" })
    .fill("Read {{ channel }}");
  await modal().getByRole("button", { name: "Apply" }).click();
  assert.ok(
    (await data()).workflow.text.includes(
      '"Read {{ channel }}" # Preserve template',
    ),
  );
  await stage.getByRole("button", { name: "Add workflow field", exact: true }).click();
  await modal()
    .getByRole("combobox", { name: "Field", exact: true })
    .selectOption("env");
  await modal()
    .getByRole("textbox", { name: "Key", exact: true })
    .fill("FORMAT");
  await modal().getByRole("button", { name: "Add", exact: true }).click();
  await modal()
    .getByRole("textbox", { name: "FORMAT", exact: true })
    .fill("markdown");
  await modal().getByRole("button", { name: "Apply" }).click();
  assert.ok((await data()).workflow.text.includes("FORMAT: markdown"));
  await button("Expand Diagram").click();
  const card = (id) =>
    page.locator(".ps-stage-node").filter({
      has: page
        .locator(".ps-node-title b")
        .filter({ hasText: new RegExp("^" + id + "$") }),
    });
  const editsBeforeDrag = await page
    .locator("body")
    .getAttribute("data-edit-count");
  await page.evaluate(() => {
    document.addEventListener(
      "dragstart",
      () => {
        document.body.dataset.dragStarted = "yes";
      },
      { once: true },
    );
  });
  await card("first").dragTo(card("first"), {
    sourcePosition: { x: 70, y: 25 },
    targetPosition: { x: 15, y: 30 },
  });
  assert.equal(
    await page.locator("body").getAttribute("data-drag-started"),
    "yes",
  );
  assert.equal((await data()).pipeline.text, fixture.pipeline.text);
  assert.equal(
    await page.locator("body").getAttribute("data-edit-count"),
    editsBeforeDrag,
  );
  assert.equal(
    await page.getByRole("alert").count(),
    0,
    "Dropping in the same place is not an error",
  );
  await card("third").dragTo(card("first"), {
    targetPosition: { x: 15, y: 30 },
  });
  let original = (await data()).pipeline.text;
  const [header, body] = fixture.pipeline.text.split("---\n");
  const [first, second, third] = body.split("\n\n");
  assert.equal(
    original,
    header + "---\n" + [third, first, second].join("\n\n"),
  );
  await card("first").hover();
  await button("Remove first").click();
  await page.keyboard.press("Escape");
  assert.equal((await data()).pipeline.text, original);
  assert.equal(await page.locator(".ps-expanded").count(), 1);
  await card("first").hover();
  await button("Remove first").click();
  await modal().getByRole("button", { name: "Apply" }).click();
  assert.ok(!(await data()).pipeline.text.includes("name: first"));
  assert.ok(!(await data()).workflow.text.includes("  first:"));
  await button("Undo").click();
  assert.equal((await data()).pipeline.text, original);
  await button("Add a stage: third → first").click();
  await modal().getByRole("textbox", { name: "Stage ID" }).fill("inspect");
  await modal().getByRole("textbox", { name: "Display title" }).fill("Inspect");
  await modal().getByRole("button", { name: "Apply" }).click();
  assert.ok((await data()).pipeline.text.includes("name: inspect"));
  await page.keyboard.press("Escape");
  await button("Document").click();
  await page.setViewportSize({ width: 610, height: 530 });
  const dims = await page
    .locator(".ps-graph-scroll")
    .evaluate((el) => [el.clientWidth, el.scrollWidth]);
  assert.ok(dims[1] > dims[0]);
  await page.locator(".ps-graph-scroll").evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
  });
  assert.ok(
    (await page.locator(".ps-graph-scroll").evaluate((el) => el.scrollLeft)) >
      0,
  );
  console.log(
    "PASS Electron Schema: section expand/restore, source Jinja Edit, nested env form, native DnD reorder, remove/Cancel/Esc/Undo, add on edge, narrow scroll.",
  );
} finally {
  await app?.close();
  await rm(tmp, { recursive: true, force: true });
}
