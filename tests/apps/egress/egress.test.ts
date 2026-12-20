import assert from "node:assert/strict";
import { test } from "node:test";
import { connect as tlsConnect } from "node:tls";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { Allowlist } from "../../../apps/egress/src/allowlist.ts";
import { answer, parseQuery } from "../../../apps/egress/src/dns.ts";
import { readSni } from "../../../apps/egress/src/sni.ts";

test("allowlist: exact names and wildcards", () => {
  const list = new Allowlist("api.github.com\n*.githubcopilot.com  # copilot\n\n# comment\n");
  assert.equal(list.allows("api.github.com"), true);
  assert.equal(list.allows("API.GitHub.com."), true);
  assert.equal(list.allows("evil-api.github.com"), false);
  assert.equal(list.allows("github.com"), false);
  assert.equal(list.allows("api.githubcopilot.com"), true);
  assert.equal(list.allows("a.b.githubcopilot.com"), true);
  assert.equal(list.allows("githubcopilot.com"), false);
  assert.equal(list.allows("githubcopilot.com.evil.example"), false);
  assert.equal(list.allows("notgithubcopilot.com"), false);
  assert.equal(list.allows("10.0.0.1"), false);
  assert.throws(() => new Allowlist("https://example.com"), /Not a host name/);
});

function query(name: string, type = 1, id = 0x1234): Buffer {
  const labels = name.split(".").map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)]));
  const head = Buffer.from([id >> 8, id & 0xff, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0]);
  return Buffer.concat([head, ...labels, Buffer.from([0, type >> 8, type & 0xff, 0, 1])]);
}

test("dns: allowed names resolve to the gateway, others do not exist", () => {
  const allowed = (name: string) => name === "api.github.com";
  assert.equal(parseQuery(query("Api.GitHub.com"))?.name, "api.github.com");

  const ok = answer(query("api.github.com"), allowed, "10.43.0.53")!;
  assert.equal(ok.readUInt16BE(0), 0x1234);
  assert.equal(ok.readUInt16BE(2) & 0x800f, 0x8000, "a response without an error");
  assert.equal(ok.readUInt16BE(6), 1);
  assert.deepEqual([...ok.subarray(ok.length - 4)], [10, 43, 0, 53]);

  const denied = answer(query("example.org"), allowed, "10.43.0.53")!;
  assert.equal(denied.readUInt16BE(2) & 0xf, 3);
  assert.equal(denied.readUInt16BE(6), 0);

  const ipv6 = answer(query("api.github.com", 28), allowed, "10.43.0.53")!;
  assert.equal(ipv6.readUInt16BE(2) & 0xf, 0);
  assert.equal(ipv6.readUInt16BE(6), 0);

  assert.equal(answer(Buffer.from([1, 2, 3]), allowed, "10.43.0.53"), undefined);
  assert.equal(answer(Buffer.alloc(12, 0xff), allowed, "10.43.0.53")!.readUInt16BE(2) & 0xf, 1);
});

/** Captures the first bytes a real TLS client sends. */
function clientHello(servername: string | undefined): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      socket.once("data", (data) => {
        resolve(data);
        socket.destroy();
        server.close();
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const client = tlsConnect({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, servername, rejectUnauthorized: false });
      client.on("error", () => {});
    });
    server.on("error", reject);
  });
}

test("sni: read from a real ClientHello, whole or in pieces", async () => {
  const hello = await clientHello("api.githubcopilot.com");
  assert.deepEqual(readSni(hello), { status: "ok", name: "api.githubcopilot.com" });
  assert.deepEqual(readSni(hello.subarray(0, 3)), { status: "need-more" });
  assert.deepEqual(readSni(hello.subarray(0, hello.length - 10)), { status: "need-more" });
});

test("sni: refuses what it cannot read", async () => {
  assert.equal(readSni(Buffer.from("GET / HTTP/1.1\r\nHost: example.com\r\n\r\n")).status, "refuse");
  const noName = await clientHello(undefined);
  assert.deepEqual(readSni(noName), { status: "refuse", why: "no server name" });
  const hello = await clientHello("example.com");
  const broken = Buffer.from(hello);
  broken.writeUInt16BE(0xffff, 5 + 4 + 2 + 32 + 1 + broken.readUInt8(5 + 4 + 2 + 32)); // absurd cipher-suite length
  assert.equal(readSni(broken).status, "refuse");
});
