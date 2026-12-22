import assert from "node:assert/strict";
import { test } from "node:test";
import { gatewayInterface, gatewayLinkLocal, gatewayOf, linkLocalOf, macOf, neighbours, nodeGuard } from "../../../apps/runner/src/fence.ts";

// What a pod on a bridge network has in /proc/net/route and /proc/net/arp.
const ROUTES = `Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT
eth0\t00000000\t01002A0A\t0003\t0\t0\t0\t00000000\t0\t0\t0
eth0\t00002A0A\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0
`;
const ARP = `IP address       HW type     Flags       HW address            Mask     Device
10.42.0.1        0x1         0x2         8e:5c:0a:11:22:33     *        eth0
10.42.0.9        0x1         0x0         00:00:00:00:00:00     *        eth0
`;

test("the node probes find the pod's default gateway, its interface and its hardware address", () => {
  assert.equal(gatewayOf(ROUTES), "10.42.0.1");
  assert.equal(gatewayInterface(ROUTES), "eth0");
  assert.equal(gatewayOf("Iface\tDestination\tGateway\n"), undefined, "no default route, no address to try");
  assert.equal(gatewayOf("Iface\tDestination\tGateway\neth0\t00000000\t00000000\n"), undefined, "a default route without a gateway is not one");
  assert.equal(macOf(ARP, "10.42.0.1"), "8e:5c:0a:11:22:33");
  assert.equal(macOf(ARP, "10.42.0.9"), undefined, "an entry that was never answered has no address");
  assert.equal(macOf(ARP, "10.42.0.2"), undefined);
  assert.deepEqual(neighbours(ARP), [["10.42.0.1", "8e:5c:0a:11:22:33"]], "only neighbours that answered");
});

test("the node probes make the link-local IPv6 address a hardware address gives (EUI-64)", () => {
  assert.equal(linkLocalOf("8e:5c:0a:11:22:33"), "fe80::8c5c:aff:fe11:2233");
  assert.equal(linkLocalOf("00:00:5e:00:53:01"), "fe80::200:5eff:fe00:5301");
});

test("a session checks that the node guard is in place: an answer from the node over IPv6 means it is not", async () => {
  assert.equal(gatewayLinkLocal(ROUTES, ARP), "fe80::8c5c:aff:fe11:2233%eth0");
  const read = (path: string) => (path === "/proc/net/route" ? ROUTES : ARP);
  const tried: Array<[string, number]> = [];
  const blocked = await nodeGuard(read, async (host, port) => { tried.push([host, port]); throw new Error("no answer"); });
  assert.deepEqual(blocked, { state: "in place" });
  assert.deepEqual(tried, [["fe80::8c5c:aff:fe11:2233%eth0", 10250]], "the kubelet, on the node's link-local address");
  const open = await nodeGuard(read, async () => "connected");
  assert.equal(open.state, "missing");
  assert.match(open.state === "missing" ? open.detail : "", /node guard is not in place.*stopped before the agent ran/);
  // A pod that cannot tell its node's address says so; it does not claim the guard is there.
  assert.equal((await nodeGuard(() => "", async () => "connected")).state, "unknown");
  assert.equal((await nodeGuard(() => { throw new Error("no /proc"); }, async () => "connected")).state, "unknown");
});
