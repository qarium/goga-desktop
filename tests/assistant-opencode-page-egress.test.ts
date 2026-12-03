import { once } from "node:events";
import { connect } from "node:net";
import { connect as connectTls } from "node:tls";
import { expect, it, vi } from "vitest";
import { createOpenCodeEgressTrust } from "../src/host/assistant/opencode-egress-trust";
import { createOpenCodePageEgress } from "../src/host/assistant/opencode-page-egress";
const host = "www.istqb.org";
const url = "https://www.istqb.org/certifications/";

it("binds one exact native GET through TLS and refuses aliases, credentials and reuse", async () => {
  const controller=new AbortController();
  const trust=await createOpenCodeEgressTrust(controller.signal);
  const upstream=vi.fn(async ()=>({body:Buffer.from("<p>bounded fixture</p>"), contentType:"text/html"}));
  const cert=await trust.leaf(host);
  const egress=createOpenCodePageEgress({url, ...cert, read:upstream, signal:controller.signal});
  async function request(target: string, headers="", method="GET") {
    const socket=connect(await egress.port(),"127.0.0.1");
    try {
      await once(socket,"connect");
      const hello=once(socket,"data");
      socket.write("CONNECT "+host+":443 HTTP/1.1\r\nHost: "+host+":443\r\n\r\n");
      if(String((await hello)[0]).includes("403")) return "403";
      const encrypted=connectTls({socket,servername:host,ca:trust.publicCa});
      await once(encrypted,"secureConnect");
      const data: Buffer[]=[];
      encrypted.on("data",chunk=>data.push(chunk));
      const end=once(encrypted,"end");
      encrypted.write(method+" "+target+" HTTP/1.1\r\nHost: "+host+"\r\nAccept: text/html\r\nConnection: close\r\n"+headers+"\r\n");
      await end;
      return Buffer.concat(data).toString();
    } finally { socket.destroy(); }
  }
  try {
    expect(await request("/certifications/")).toMatch(/403/);
    egress.activate();
    expect(await request("/certifications/?x=sensitive")).toMatch(/403/);
    {
      expect(await request("/certifications/","Cookie: private\r\n")).toMatch(/403/);
      expect(await request("/certifications/","Host: " + host + "\r\n")).toMatch(/403/);
    }
    const page=await request("/certifications/", "B3: synthetic-trace\r\nTraceparent: synthetic-parent\r\n");
    expect(page).toContain("200 OK");
    expect(page).toContain("<p>bounded fixture</p>");
    expect(upstream).toHaveBeenCalledExactlyOnceWith(url, expect.any(AbortSignal));
    expect(await request("/certifications/")).toMatch(/403/);
    expect(()=>egress.activate()).toThrow();
  } finally { await egress.close(); await trust.close(); }
});
