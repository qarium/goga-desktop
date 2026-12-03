import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createInflateRaw } from "node:zlib";
import standalone from "../../../resources/assistant/distributions/private-claude-standalone.json";

type ClaudeFileName = "claude-agent-acp" | "claude";
type ClaudeFilePin = Readonly<{ name: ClaudeFileName; bytes: number; sha256: string }>;
export type PrivateClaudeArchivePin = Readonly<{
  archiveBytes: number;
  archiveSha256: string;
  files: readonly ClaudeFilePin[];
}>;
type Progress = (phase: "downloading" | "verifying", bytes?: number, total?: number) => void;
type DownloadDependencies = { pin?: PrivateClaudeArchivePin; fetcher?: typeof fetch };
type DownloadErrorCode = "network" | "integrity" | "disk";

export const privateClaudeStandaloneURL = standalone.url;
export class PrivateClaudeDownloadError extends Error {
  constructor(readonly code: DownloadErrorCode) {
    // Never include raw transport URLs, credentials, or local staging paths.
    super("Private Claude download: " + code);
    this.name = "PrivateClaudeDownloadError";
  }
}
const integrity = () => new PrivateClaudeDownloadError("integrity");
const network = () => new PrivateClaudeDownloadError("network");
const disk = () => new PrivateClaudeDownloadError("disk");
const sha256 = /^[a-f0-9]{64}$/;
function validSize(bytes: number, max: number, min = 1) {
  return Number.isSafeInteger(bytes) && bytes >= min && bytes <= max;
}
function validName(name: string): name is ClaudeFileName {
  return name === "claude-agent-acp" || name === "claude";
}
function checkedPin(value: typeof standalone | PrivateClaudeArchivePin): PrivateClaudeArchivePin {
  if (!validSize(value.archiveBytes, 225 * 1024 * 1024, 22) ||
      !sha256.test(value.archiveSha256) || value.files.length !== 2 ||
      new Set(value.files.map(f => f.name)).size !== 2)
    throw integrity();
  return {
    archiveBytes: value.archiveBytes, archiveSha256: value.archiveSha256,
    files: value.files.map(file => {
      if (!validName(file.name) || !validSize(file.bytes, 512 * 1024 * 1024) || !sha256.test(file.sha256))
        throw integrity();
      return { name:file.name, bytes:file.bytes, sha256:file.sha256 };
    }),
  };
}
const diskCodes = new Set(["ENOSPC", "EDQUOT", "EIO", "EACCES", "EPERM", "EMFILE", "EROFS", "EEXIST"]);
function downloadError(error: unknown, fallback: () => PrivateClaudeDownloadError) {
  if (error instanceof PrivateClaudeDownloadError) return error;
  return error instanceof Error && diskCodes.has(String((error as NodeJS.ErrnoException).code))
    ? disk() : fallback();
}

async function fetchAsset(fetcher: typeof fetch, signal: AbortSignal, touch: () => void) {
  let url = new URL(privateClaudeStandaloneURL);
  for (let redirect = 0; redirect <= 2; redirect++) {
    signal.throwIfAborted();
    touch();
    const response = await fetcher(url, {
      method:"GET", redirect:"manual", credentials:"omit", cache:"no-store", referrerPolicy:"no-referrer", signal,
      headers:{ accept:"application/octet-stream", "accept-encoding":"identity" },
    });
    if (response.status === 200 && response.body &&
        !response.headers.has("content-range") &&
        [null, "identity"].includes(response.headers.get("content-encoding"))) return response;
    await response.body?.cancel().catch(() => {});
    if (![301,302,303,307,308].includes(response.status)) throw network();
    const location = response.headers.get("location");
    if (!location || location.length > 8192) throw network();
    const next = new URL(location);
    if (next.protocol !== "https:" || next.port || next.username || next.password || next.hash ||
        !["release-assets.githubusercontent.com","objects.githubusercontent.com"].includes(next.hostname) ||
        !next.pathname.startsWith("/github-production-release-asset"))
      throw network();
    url = next;
  }
  throw network();
}

async function receiveArchive(destination: string, pin: PrivateClaudeArchivePin, fetcher: typeof fetch,
  caller: AbortSignal, report: Progress) {
  const idle = new AbortController();
  const signal = AbortSignal.any([caller, idle.signal, AbortSignal.timeout(20 * 60_000)]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), 30_000);
    timer.unref();
  };
  let received = 0, lastReported = 0;
  const hash = createHash("sha256");
  try {
    report("downloading", 0, pin.archiveBytes);
    const response = await fetchAsset(fetcher, signal, touch);
    const declared = response.headers.get("content-length");
    if (declared !== null && declared !== String(pin.archiveBytes)) {
      await response.body!.cancel().catch(() => {});
      throw integrity();
    }
    touch();
    const bound = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        touch();
        received += chunk.length;
        if (received > pin.archiveBytes) return done(integrity());
        hash.update(chunk);
        if (received - lastReported >= 512 * 1024 || received === pin.archiveBytes || lastReported === 0) {
          lastReported = received;
          report("downloading", received, pin.archiveBytes);
        }
        done(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body! as import("node:stream/web").ReadableStream<Uint8Array>),
      bound,
      createWriteStream(destination, { flags:"wx", mode:0o600 }),
      { signal },
    );
    signal.throwIfAborted();
    if (received !== pin.archiveBytes || hash.digest("hex") !== pin.archiveSha256) throw integrity();
  } catch (error) {
    caller.throwIfAborted();
    throw downloadError(error, network);
  } finally {
    clearTimeout(timer);
  }
}

async function readExactly(file: FileHandle, position: number, length: number) {
  const buffer = Buffer.alloc(length);
  for (let done = 0; done < length; ) {
    const { bytesRead } = await file.read(buffer, done, length - done, position + done);
    if (!bytesRead) throw integrity();
    done += bytesRead;
  }
  return buffer;
}
type ZipFile = ClaudeFilePin & {
  offset: number; compressed: number; method: 0 | 8; flags: number; crc: number;
};

/** This is a fail-closed reader for the pinned upstream Info-ZIP shape, not a
 * general archive extractor. No archive path, mode, link or directory is ever
 * passed to the filesystem. It only accepts the expected two flat members. */
async function readDirectory(file: FileHandle, pin: PrivateClaudeArchivePin) {
  // Upstream produces a single-volume, uncommented archive with no ZIP64.
  const eocdOffset = pin.archiveBytes - 22;
  const eocd = await readExactly(file, eocdOffset, 22);
  const length = eocd.readUInt32LE(12);
  const start = eocd.readUInt32LE(16);
  if (eocd.readUInt32LE(0) !== 0x06054b50 ||
      eocd.readUInt32LE(4) !== 0 || eocd.readUInt16LE(8) !== 2 || eocd.readUInt16LE(10) !== 2 ||
      eocd.readUInt16LE(20) !== 0 || !validSize(length, 16_384, 92) || start + length !== eocdOffset)
    throw integrity();
  const central = await readExactly(file, start, length);
  const rows: ZipFile[] = [];
  for (let at = 0; at < length; ) {
    if (rows.length >= 2 || at + 46 > length || central.readUInt32LE(at) !== 0x02014b50) throw integrity();
    const flags = central.readUInt16LE(at + 8);
    const method = central.readUInt16LE(at + 10);
    const nameLength = central.readUInt16LE(at + 28);
    const extraLength = central.readUInt16LE(at + 30);
    const commentLength = central.readUInt16LE(at + 32);
    const compressed = central.readUInt32LE(at + 20);
    const next = at + 46 + nameLength + extraLength + commentLength;
    if (next > length || commentLength !== 0 || (flags & ~0x0806) !== 0 ||
        (method !== 0 && method !== 8) || (method === 0 && flags & 0x0006) ||
        central.readUInt8(at + 5) !== 3 || central.readUInt16LE(at + 34) !== 0 ||
        ((central.readUInt32LE(at + 38) >>> 16) & 0o170000) !== 0o100000 ||
        !validSize(compressed, start))
      throw integrity();
    const name = central.subarray(at + 46, at + 46 + nameLength);
    const expected = pin.files.find(entry => name.equals(Buffer.from(entry.name)));
    if (!expected || rows.some(row => row.name === expected.name) ||
        central.readUInt32LE(at + 24) !== expected.bytes || (method === 0 && compressed !== expected.bytes))
      throw integrity();
    rows.push({
      ...expected, offset:central.readUInt32LE(at + 42), compressed, method, flags,
      crc:central.readUInt32LE(at + 16),
    });
    at = next;
  }
  if (rows.length !== 2) throw integrity();
  const members: Array<{ row: ZipFile; start: number; end: number }> = [];
  let offset = 0;
  for (const row of rows.sort((a,b) => a.offset - b.offset)) {
    if (row.offset !== offset || offset + 30 > start) throw integrity();
    const local = await readExactly(file, offset, 30);
    const name = Buffer.from(row.name);
    if (local.readUInt32LE(0) !== 0x04034b50 ||
        local.readUInt16LE(6) !== row.flags || local.readUInt16LE(8) !== row.method ||
        local.readUInt32LE(14) !== row.crc || local.readUInt32LE(18) !== row.compressed ||
        local.readUInt32LE(22) !== row.bytes || local.readUInt16LE(26) !== name.length)
      throw integrity();
    const data = offset + 30 + name.length + local.readUInt16LE(28);
    const end = data + row.compressed;
    if (end > start || !(await readExactly(file, offset + 30, name.length)).equals(name))
      throw integrity();
    members.push({ row, start:data, end:end - 1 });
    offset = end;
  }
  if (offset !== start) throw integrity();
  return members;
}

async function unpack(archive: string, directory: string, pin: PrivateClaudeArchivePin, signal: AbortSignal) {
  const handle = await open(archive, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint:true });
    if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(pin.archiveBytes))
      throw integrity();
    const localHash = createHash("sha256");
    for await (const data of handle.createReadStream({ start:0, end:pin.archiveBytes - 1, autoClose:false, signal }))
      localHash.update(data);
    if (localHash.digest("hex") !== pin.archiveSha256) throw integrity();
    for (const { row, start, end } of await readDirectory(handle, pin)) {
      signal.throwIfAborted();
      const input = handle.createReadStream({ start, end, autoClose:false });
      const output = createWriteStream(path.join(directory, row.name), { flags:"wx", mode:0o500 });
      let extracted = 0, crc = 0;
      const hash = createHash("sha256");
      const limit = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          extracted += chunk.length;
          if (extracted > row.bytes) return done(integrity());
          crc = crc32(chunk, crc);
          hash.update(chunk);
          done(null, chunk);
        },
      });
      if (row.method === 8) {
        const inflater = createInflateRaw();
        await pipeline(input, inflater, limit, output, { signal });
        if (inflater.bytesWritten !== row.compressed) throw integrity();
      } else {
        await pipeline(input, limit, output, { signal });
      }
      if (extracted !== row.bytes || crc !== row.crc || hash.digest("hex") !== row.sha256) throw integrity();
    }
    const after = await handle.stat({ bigint:true });
    if (after.size !== before.size || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs)
      throw integrity();
  } finally {
    await handle.close();
  }
}

/** Only a trusted Main caller supplies a private stage. The optional fixture
 * dependencies are not exposed via IPC. Nothing in an unverified archive is
 * interpreted, and download or verification never launches either binary. */
export async function downloadPrivateClaude(stagingRoot: string, signal: AbortSignal, report: Progress,
  dependencies: DownloadDependencies = {}): Promise<{ directory: string; files: readonly ClaudeFilePin[] }> {
  signal.throwIfAborted();
  const pin = checkedPin(dependencies.pin ?? standalone);
  let stage: string | undefined;
  let accepted = false;
  try {
    try {
      if (!path.isAbsolute(stagingRoot) || await realpath(stagingRoot) !== stagingRoot) throw disk();
      const root = await lstat(stagingRoot);
      if (!root.isDirectory() || root.uid !== process.getuid?.() || (root.mode & 0o077) !== 0) throw disk();
      stage = await mkdtemp(path.join(stagingRoot, ".claude-download-"));
    } catch (error) {
      throw downloadError(error, disk);
    }
    const archive = path.join(stage, "asset.zip");
    const directory = path.join(stage, "runtime");
    await receiveArchive(archive, pin, dependencies.fetcher ?? globalThis.fetch, signal, report);
    signal.throwIfAborted();
    report("verifying", pin.archiveBytes, pin.archiveBytes);
    try {
      await mkdir(directory, { mode:0o700 });
      await unpack(archive, directory, pin, signal);
      signal.throwIfAborted();
      await rm(archive);
    } catch (error) {
      signal.throwIfAborted();
      throw downloadError(error, integrity);
    }
    accepted = true;
    return { directory, files:pin.files };
  } finally {
    if (stage && !accepted) await rm(stage, { recursive:true, force:true });
  }
}
