import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { BlockList, connect, createServer, isIPv4, type Socket } from "node:net";
import { log, requireEnv } from "@cf/shared";
import { Allowlist } from "./allowlist.ts";
import { answer } from "./dns.ts";
import { readSni } from "./sni.ts";

const allowlist = new Allowlist(readFileSync(process.env.ALLOWLIST ?? "/etc/egress/allowlist.txt", "utf8"));
// Names whose connections go to the broker's feed proxy instead of the
// internet: the Azure Artifacts hosts. The broker adds the credential there.
const feedProxy = process.env.BROKER_FEED_ADDRESS ?? "";
const brokerRoutes = new Allowlist(feedProxy ? (process.env.BROKER_ROUTES ?? "pkgs.dev.azure.com,*.pkgs.visualstudio.com").split(",").join("\n") : "");
const [feedHost, feedPort] = feedProxy.split(":") as [string, string?];
const gatewayIp = requireEnv("GATEWAY_IP");
if (!isIPv4(gatewayIp)) throw new Error("GATEWAY_IP must be an IPv4 address");
const dnsPort = Number(process.env.DNS_PORT ?? 5353);
const tlsPort = Number(process.env.TLS_PORT ?? 8443);

// An allowlisted name must not lead back inside: not to the cluster, the
// machine, or the local network.
const inward = new BlockList();
for (const [net, bits] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["127.0.0.0", 8], ["169.254.0.0", 16], ["100.64.0.0", 10], ["0.0.0.0", 8]] as const) {
  inward.addSubnet(net, bits);
}

const dns = createSocket("udp4");
dns.on("message", (packet, from) => {
  const reply = answer(packet, (name) => allowlist.allows(name) || brokerRoutes.allows(name), gatewayIp);
  if (reply) dns.send(reply, from.port, from.address);
});
dns.bind(dnsPort, () => log("dns listening", { port: dnsPort }));

function refuse(client: Socket, fields: Record<string, unknown>): void {
  log("egress refused", { client: client.remoteAddress, ...fields });
  client.destroy();
}

/** Joins the session's connection to the one opened for it, starting with the hello already read. */
function splice(client: Socket, upstream: Socket, hello: Buffer, host: string, via: string): void {
  upstream.on("connect", () => {
    log("egress allowed", { client: client.remoteAddress, host, via });
    upstream.write(hello);
    client.pipe(upstream);
    upstream.pipe(client);
    client.resume();
  });
  upstream.on("error", (error) => {
    log("egress upstream failed", { host, via, error: error.message });
    client.destroy();
  });
  client.on("close", () => upstream.destroy());
}

const server = createServer((client) => {
  let buffered = Buffer.alloc(0);
  const giveUp = setTimeout(() => refuse(client, { why: "no TLS hello within 10 seconds" }), 10_000);
  client.on("error", () => client.destroy());

  const onData = (chunk: Buffer): void => {
    buffered = Buffer.concat([buffered, chunk]);
    const sni = readSni(buffered);
    if (sni.status === "need-more") {
      if (buffered.length > 20_000) refuse(client, { why: "hello too large" });
      return;
    }
    clearTimeout(giveUp);
    client.off("data", onData);
    client.pause();
    if (sni.status === "refuse") return refuse(client, { why: sni.why });
    if (brokerRoutes.allows(sni.name)) {
      const upstream = connect({ host: feedHost, port: Number(feedPort ?? 8443) });
      return splice(client, upstream, buffered, sni.name, "broker feed proxy");
    }
    if (!allowlist.allows(sni.name)) return refuse(client, { host: sni.name, why: "not on the allowlist" });

    void lookup(sni.name, { family: 4 }).then(
      ({ address }) => {
        if (inward.check(address)) return refuse(client, { host: sni.name, why: `resolves to an inside address (${address})` });
        splice(client, connect({ host: address, port: 443 }), buffered, sni.name, "internet");
      },
      (error: Error) => refuse(client, { host: sni.name, why: `lookup failed: ${error.message}` }),
    );
  };
  client.on("data", onData);
  client.on("close", () => clearTimeout(giveUp));
});
server.listen(tlsPort, () => log("tls gateway listening", { port: tlsPort, names: allowlist.size, toBroker: brokerRoutes.size }));
