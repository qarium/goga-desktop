import { X509Certificate } from "node:crypto";
import { expect, it } from "vitest";
import { createOpenCodeEgressTrust } from "../src/host/assistant/opencode-egress-trust";

it("uses a worker-local CA and exact leaf identities, and clears keys on shutdown", async () => {
  const trust=await createOpenCodeEgressTrust(new AbortController().signal);
  try {
    const [one, same, two]=await Promise.all([trust.leaf("mcp.exa.ai"),trust.leaf("mcp.exa.ai"),trust.leaf("www.istqb.org")]);
    expect(one).toBe(same);
    const root=new X509Certificate(trust.publicCa);
    const exa=new X509Certificate(one.cert);
    const site=new X509Certificate(two.cert);
    expect(root.ca).toBe(true);
    expect(exa.verify(root.publicKey)).toBe(true);
    expect(site.verify(root.publicKey)).toBe(true);
    expect(exa.checkHost("mcp.exa.ai")).toBe("mcp.exa.ai");
    expect(exa.checkHost("www.istqb.org")).toBeUndefined();
    expect(site.checkHost("www.istqb.org")).toBe("www.istqb.org");
    await expect(trust.leaf("x.example, DNS:other.example")).rejects.toThrow();
    await expect(trust.leaf("127.0.0.1")).rejects.toThrow();
    await trust.close();
    expect(one.key.every(byte=>byte===0)).toBe(true);
    expect(two.key.every(byte=>byte===0)).toBe(true);
    await expect(trust.leaf("mcp.exa.ai")).rejects.toThrow();
  } finally { await trust.close(); }
});
