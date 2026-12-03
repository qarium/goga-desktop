import { execFile } from "node:child_process";
import { X509Certificate, randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const openssl = promisify(execFile);
const denied = () => Error("OpenCode worker certificate unavailable");
const allowedHostname = (host: string) => host.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(host);
const rootConfig = "[req]\ndistinguished_name=dn\n[dn]\n" +
  "[ca_ext]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n";

/** A per-worker trust root. Only its public cert enters the isolated guest;
 * this never changes host/system trust or signs wildcard identities. */
export async function createOpenCodeEgressTrust(parent: AbortSignal) {
  parent.throwIfAborted();
  const current = new AbortController();
  const signal = AbortSignal.any([parent, current.signal]);
  const output = await mkdtemp("/private/tmp/goga-oc-egress-");
  const certificate = path.join(output, "ca.pem");
  const privateKey = path.join(output, "ca.key");
  const config = path.join(output, "req.cnf");
  const known = new Map<string, Promise<{ key: Buffer; cert: Buffer }>>();
  let root: X509Certificate;
  let closing: Promise<void> | undefined;
  const run = async (args: string[]) => {
    signal.throwIfAborted();
    try {
      await openssl("/usr/bin/openssl", args, {
        cwd: output, env: { HOME: output, PATH: "/usr/bin:/bin", LC_ALL: "C" },
        signal, timeout: 10_000, maxBuffer: 16_384,
      });
    } catch { throw denied(); }
  };
  const close = () => {
    if (!closing) {
      current.abort();
      parent.removeEventListener("abort", onAbort);
      closing = (async () => {
        for (const leaf of await Promise.allSettled(known.values()))
          if (leaf.status === "fulfilled") leaf.value.key.fill(0);
        await rm(output, { recursive: true, force: true });
      })();
    }
    return closing;
  };
  const onAbort = () => { void close().catch(() => {}); };
  try {
    await writeFile(config, rootConfig, { flag: "wx", mode: 0o600 });
    await run(["req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=Disposable OpenCode worker", "-config", config, "-extensions", "ca_ext",
      "-keyout", privateKey, "-out", certificate]);
    const publicCa = await readFile(certificate);
    root = new X509Certificate(publicCa);
    if (!root.ca || !root.verify(root.publicKey)) throw denied();
    signal.throwIfAborted();
    parent.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) throw denied();
    return {
      publicCa,
      async leaf(host: string) {
        if (typeof host !== "string" || !allowedHostname(host) || signal.aborted || closing) throw denied();
        let leaf = known.get(host);
        if (!leaf) {
          if (known.size >= 9) throw denied();
          const make = async () => {
            const folder = path.join(output, "leaf-" + (known.size + 1));
            await mkdir(folder, { mode: 0o700 });
            const key = path.join(folder, "key.pem"), cert = path.join(folder,"leaf.pem"), csr = path.join(folder,"leaf.csr"), ext = path.join(folder,"ext.cnf");
            await writeFile(ext, "[leaf]\nbasicConstraints=critical,CA:FALSE\n" +
              "keyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n" +
              "subjectAltName=DNS:" + host + "\n", { flag: "wx", mode: 0o600 });
            await run(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=" + host,
              "-config", config, "-keyout", key, "-out", csr]);
            await run(["x509", "-req", "-in", csr, "-CA", certificate, "-CAkey", privateKey,
              "-set_serial", "0x" + randomBytes(16).toString("hex"), "-days", "1", "-extfile", ext, "-extensions", "leaf", "-out", cert]);
            const certBytes = await readFile(cert);
            const x509 = new X509Certificate(certBytes);
            if (x509.ca || x509.subjectAltName !== "DNS:" + host ||
                x509.checkHost(host) !== host || !x509.verify(root.publicKey)) throw denied();
            signal.throwIfAborted();
            const keyBytes = await readFile(key);
            if (signal.aborted) { keyBytes.fill(0); throw denied(); }
            return Object.freeze({ cert: certBytes, key: keyBytes });
          };
          leaf = make();
          known.set(host, leaf);
        }
        return leaf;
      },
      close,
    };
  } catch {
    await close().catch(() => {});
    throw denied();
  }
}
