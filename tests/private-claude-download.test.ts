import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { crc32, deflateRawSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import standalone from "../resources/assistant/distributions/private-claude-standalone.json";
import {
  downloadPrivateClaude,
  privateClaudeStandaloneURL,
  type PrivateClaudeArchivePin,
} from "../src/host/assistant/private-claude-download";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fixtures = [
  { name: "claude-agent-acp" as const, body: Buffer.from("synthetic ACP fixture"), method: 8 },
  { name: "claude" as const, body: Buffer.from("synthetic Claude fixture"), method: 0 },
];
function zip(changes: { index: number; name?: string; mode?: number; size?: number; localName?: string }[] = []) {
  const bodies: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [index, entry] of fixtures.entries()) {
    const change = changes.find(row => row.index === index);
    const name = Buffer.from(change?.name ?? entry.name);
    const localName = Buffer.from(change?.localName ?? name);
    const encoded = entry.method ? deflateRawSync(entry.body) : entry.body;
    const crc = crc32(entry.body);
    const size = change?.size ?? entry.body.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(encoded.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(localName.length, 26);
    bodies.push(local, localName, encoded);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(entry.method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(encoded.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((change?.mode ?? 0o100755) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    directory.push(central, name);
    offset += local.length + localName.length + encoded.length;
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(fixtures.length, 8);
  eocd.writeUInt16LE(fixtures.length, 10);
  eocd.writeUInt32LE(directory.reduce((sum, part) => sum + part.length, 0), 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...bodies, ...directory, eocd]);
}

function fixturePin(archive: Buffer): PrivateClaudeArchivePin {
  return {
    archiveBytes: archive.length,
    archiveSha256: sha256(archive),
    files: fixtures.map(({ name, body }) => ({ name, bytes: body.length, sha256: sha256(body) })),
  };
}

async function sandbox<T>(run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await realpath(await mkdtemp("/private/tmp/goga-claude-download-"));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
function response(archive: Buffer, options: ResponseInit = {}) {
  return new Response(new Uint8Array(archive), options);
}

it("accepts the pinned GitHub asset redirect and installs only the verified files", async () =>
  sandbox(async directory => {
    const archive = zip();
    const redirected = "https://release-assets.githubusercontent.com/github-production-release-asset/fixture?signature=fixture";
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status:302, headers:{ location:redirected } }))
      .mockResolvedValueOnce(response(archive, { headers:{ "content-length":String(archive.length) } }));
    const progress = vi.fn();
    const staged = await downloadPrivateClaude(directory, new AbortController().signal, progress,
      { pin:fixturePin(archive), fetcher });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([privateClaudeStandaloneURL, redirected]);
    for (const [, init] of fetcher.mock.calls) {
      expect(init).toMatchObject({ redirect:"manual", credentials:"omit", referrerPolicy:"no-referrer" });
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
    }
    expect(progress.mock.calls).toContainEqual(["downloading", archive.length, archive.length]);
    expect(progress.mock.calls.some(([phase]) => phase === "verifying")).toBe(true);
    expect(staged.files).toEqual(fixturePin(archive).files);
    expect((await readdir(staged.directory)).sort()).toEqual(["claude", "claude-agent-acp"]);
    for (const row of fixtures) {
      const file = path.join(staged.directory, row.name);
      expect(await readFile(file)).toEqual(row.body);
      expect((await lstat(file)).mode & 0o777).toBe(0o500);
    }
    expect(await readdir(path.dirname(staged.directory))).toEqual([path.basename(staged.directory)]);
  }),
);

const assetPath = "/github-production-release-asset/fixture";
it.each([
  "http://release-assets.githubusercontent.com" + assetPath,
  "https://release-assets.githubusercontent.com.evil.invalid" + assetPath,
  "https://evil.invalid" + assetPath,
  "https://fixture:password@release-assets.githubusercontent.com" + assetPath,
  "https://release-assets.githubusercontent.com:444" + assetPath,
  "https://github.com" + assetPath,
  "https://release-assets.githubusercontent.com/another/archive.zip",
  "https://release-assets.githubusercontent.com" + assetPath + "#fragment",
])("does not follow an unauthorized archive redirect: %s", async location =>
  sandbox(async directory => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status:302, headers:{ location } }));
    await expect(downloadPrivateClaude(directory, new AbortController().signal, vi.fn(),
      { pin:fixturePin(zip()), fetcher })).rejects.toMatchObject({ code:"network" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await readdir(directory)).toEqual([]);
  }),
);

it("rejects a changed archive, oversized response, and misleading short response", async () =>
  sandbox(async directory => {
    const archive = zip();
    const changed = Buffer.from(archive);
    changed[38] ^= 1;
    for (const body of [changed, Buffer.concat([archive,Buffer.from([0])]), archive.subarray(0,-1)]) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response(body));
      await expect(downloadPrivateClaude(directory, new AbortController().signal, vi.fn(),
        { pin:fixturePin(archive), fetcher })).rejects.toMatchObject({ code:"integrity" });
      expect(await readdir(directory)).toEqual([]);
    }
  }),
);

it.each([
  { index:0, name:"../claude-agent-acp" },
  { index:1, name:"claude-agent-acp" },
  { index:0, localName:"../outside" },
  { index:1, mode:0o120777 },
  { index:1, size:600_000_000 },
])("rejects a malformed ZIP entry even with a matching test archive hash: %j", async change =>
  sandbox(async directory => {
    const archive = zip([change]);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response(archive));
    await expect(downloadPrivateClaude(directory, new AbortController().signal, vi.fn(),
      { pin:fixturePin(archive), fetcher })).rejects.toMatchObject({ code:"integrity" });
    expect(await readdir(directory)).toEqual([]);
  }),
);

it("rejects correct archive bytes when an extracted asset identity is not the pin", async () =>
  sandbox(async directory => {
    const archive = zip();
    const pin = fixturePin(archive);
    const files = pin.files.map(row => ({ ...row, sha256:"0".repeat(64) }));
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response(archive));
    await expect(downloadPrivateClaude(directory, new AbortController().signal, vi.fn(),
      { pin:{...pin, files}, fetcher })).rejects.toMatchObject({ code:"integrity" });
    expect(await readdir(directory)).toEqual([]);
  }),
);

it("cancels and removes only the temporary download", async () =>
  sandbox(async directory => {
    const archive = zip();
    const abort = new AbortController();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(archive.subarray(0,15))); },
    })));
    await expect(downloadPrivateClaude(directory, abort.signal, (phase, bytes) => {
      if (phase === "downloading" && bytes) abort.abort(new Error("stop fixture"));
    }, { pin:fixturePin(archive), fetcher })).rejects.toThrow("stop fixture");
    expect(await readdir(directory)).toEqual([]);
  }),
);

const upstreamArchive = process.env.GOGA_CLAUDE_ARCHIVE_FIXTURE;
it.skipIf(!upstreamArchive)("stream-verifies and extracts the exact upstream release archive", async () =>
  sandbox(async directory => {
    const input = Readable.toWeb(createReadStream(upstreamArchive!)) as ReadableStream<Uint8Array>;
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(input));
    const staged = await downloadPrivateClaude(directory, new AbortController().signal, () => {}, { fetcher });
    expect(staged.files).toEqual(standalone.files.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 })));
    expect((await readdir(staged.directory)).sort()).toEqual(["claude", "claude-agent-acp"]);
  }),
  60_000,
);
