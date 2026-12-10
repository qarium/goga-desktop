// Independent of the foreground gate: a successful blocking command is not proof
// that the native job survives the turn or that the user can stop it.
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  openCodeRoutes,
  claudeRoutes,
  signedCandidateIdentity,
} from "./native-tool-contract-routes.mjs";
import { runSmokeCommand } from "./smoke-command.mjs";

const routes = [...openCodeRoutes, ...claudeRoutes],
  here = path.dirname(fileURLToPath(import.meta.url));
const usage =
  "Usage: node scripts/smoke-native-background.mjs /absolute/path/Goga.app [--all|connection] [pinned Claude runtime fixture]\nChecks native Reject, two approvals, live chat, independent Stop, and application shutdown.\n";
export function checkBackgroundEvidence(reports, expected = routes, hash) {
  assert.equal(
    reports.length,
    expected.length,
    "Missing or duplicate background evidence",
  );
  for (const id of expected) {
    const candidates = reports.filter((r) => (r.auth ?? r.provider) === id);
    assert.equal(
      candidates.length,
      1,
      "Missing or duplicate background connection " + id,
    );
    const r = candidates[0],
      bg = r.background;
    assert.deepEqual(r.failures ?? [], [], id + " failed");
    assert.ok(
      /^[0-9a-f]{64}$/.test(r.signedCandidate) && r.signedCandidate === hash,
      "Different or unsigned package for " + id,
    );
    assert.deepEqual(
      bg?.commandStarts,
      [0, 1, 1],
      id + " repeated or skipped a command",
    );
    assert.equal(bg.rejected, 1);
    assert.equal(bg.approved, 2);
    assert.equal(bg.naturalExit?.state, "failed");
    assert.equal(bg.naturalExit.starts, 1);
    assert.equal(bg.naturalExit.code, 37, id + " native process exit code");
    assert.equal(bg.naturalExit.savedCode, 37, id + " saved Tools exit code");
    assert.equal(
      bg.naturalExit.maskedOutput,
      true,
      id + " missing or unmasked Tools output",
    );
    for (const key of ["stopConfirmed", "quitConfirmed", "chatAvailable"])
      assert.equal(bg[key], true, id + " " + key);
  }
  return true;
}
async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(usage);
    return;
  }
  const [app, id = "--all", fixture] = args;
  assert.ok(
    args.length <= 3 &&
      app &&
      path.isAbsolute(app) &&
      app.endsWith(".app") &&
      (id === "--all" || routes.includes(id)),
    usage,
  );
  const expected = id === "--all" ? routes : [id],
    hash = signedCandidateIdentity(app),
    reports = [],
    failed = [];
  // Qualify all Claude connections with one download and verification of the pinned
  // public component; the actual assistant is disposed and reopened after each route.
  const groups =
    id === "--all" ? [...openCodeRoutes.map((r) => [r]), claudeRoutes] : [[id]];
  for (const group of groups) {
    const provider = group[0],
      claude = claudeRoutes.includes(provider);
    try {
      const file = claude
        ? "smoke-claude-contract.mjs"
        : "smoke-opencode-chatgpt.mjs";
      const child = await runSmokeCommand(
        process.execPath,
        [
          path.join(here, file),
          app,
          ...(claude
            ? [
                ...(fixture ? [fixture] : []),
                "--background=" + (group.length > 1 ? "all" : provider),
              ]
            : [provider, "--background"]),
        ],
        { timeout: claude ? 800_000 : 150_000, maxBuffer: 1_000_000 },
      );
      const parsed = JSON.parse(child.stdout),
        rows = claude ? parsed : [parsed];
      checkBackgroundEvidence(rows, group, hash);
      reports.push(...rows);
      console.error(group.join(", ") + ": verified");
    } catch (e) {
      failed.push(...group);
      console.error(group.join(", ") + ": " + e.message);
    }
  }
  assert.deepEqual(
    failed,
    [],
    "Failed background routes: " + failed.join(", "),
  );
  checkBackgroundEvidence(reports, expected, hash);
  console.log(
    JSON.stringify(
      {
        signedCandidate: hash,
        connections: reports.map((r) => ({
          provider: r.auth ?? r.provider,
          ...r.background,
        })),
      },
      null,
      2,
    ),
  );
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
