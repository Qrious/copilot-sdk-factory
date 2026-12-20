import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { BlockList, connect, createServer, isIPv4, type Socket } from "node:net";
import { log, requireEnv } from "@cf/shared";
import { Allowlist } from "./allowlist.ts";
import { answer } from "./dns.ts";
import { readSni } from "./sni.ts";

const allowlist = new Allowlist(readFileSync(process.env.ALLOWLIST ?? "/etc/egress/allowlist.txt", "utf8"));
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
  const reply = answer(packet, (name) => allowlist.allows(name), gatewayIp);
  if (reply) dns.send(reply, from.port, from.address);
});
dns.bind(dnsPort, () => log("dns listening", { port: dnsPort }));

function refuse(client: Socket, fields: Record<string, unknown>): void {
  log("egress refused", { client: client.remoteAddress, ...fields });
  client.destroy();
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
    if (!allowlist.allows(sni.name)) return refuse(client, { host: sni.name, why: "not on the allowlist" });

    void lookup(sni.name, { family: 4 }).then(
      ({ address }) => {
        if (inward.check(address)) return refuse(client, { host: sni.name, why: `resolves to an inside address (${address})` });
        const upstream = connect({ host: address, port: 443 });
        upstream.on("connect", () => {
          log("egress allowed", { client: client.remoteAddress, host: sni.name });
          upstream.write(buffered);
          client.pipe(upstream);
          upstream.pipe(client);
          client.resume();
        });
        upstream.on("error", (error) => {
          log("egress upstream failed", { host: sni.name, error: error.message });
          client.destroy();
        });
        client.on("close", () => upstream.destroy());
      },
      (error: Error) => refuse(client, { host: sni.name, why: `lookup failed: ${error.message}` }),
    );
  };
  client.on("data", onData);
  client.on("close", () => clearTimeout(giveUp));
});
server.listen(tlsPort, () => log("tls gateway listening", { port: tlsPort, names: allowlist.size }));
