import { readFileSync } from "node:fs";
import { connect } from "node:net";

/**
 * What a pod can find out about its own node, and one check a session makes
 * before it starts: that the node guard (deploy/node-guard.yaml) is in place.
 *
 * The cluster's network policies are enforced for IPv4 only, so without the
 * guard a pod reaches its node, and every other pod, over link-local IPv6.
 * The guard's rules are gone after a reboot until its pod is back, and a
 * session could start in between. So the runner tries the one thing that
 * always listens on the node, the kubelet, over IPv6: an answer means the
 * guard is not there, and the session ends before the agent runs. This is a
 * check by the runner, not the boundary: the boundary is the guard.
 */

/** The pod's default gateway from a kernel routing table (/proc/net/route): on a bridge network, an address of the node. */
export function gatewayOf(routes: string): string | undefined {
  for (const line of routes.split("\n").slice(1)) {
    const [, destination, gateway] = line.trim().split(/\s+/);
    if (destination !== "00000000" || !gateway || !/^[0-9A-Fa-f]{8}$/.test(gateway) || gateway === "00000000") continue;
    // Little-endian hex: 01002A0A is 10.42.0.1.
    return [6, 4, 2, 0].map((at) => Number.parseInt(gateway.slice(at, at + 2), 16)).join(".");
  }
  return undefined;
}

/** The interface the default route leaves by. */
export function gatewayInterface(routes: string): string | undefined {
  return routes.split("\n").slice(1).map((line) => line.trim().split(/\s+/)).find(([, destination]) => destination === "00000000")?.[0];
}

/** The hardware address the kernel's ARP table (/proc/net/arp) has for an IPv4 address. */
export function macOf(arp: string, address: string): string | undefined {
  const row = arp.split("\n").slice(1).map((line) => line.trim().split(/\s+/)).find(([ip]) => ip === address);
  return row?.[3] && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(row[3]) && row[3] !== "00:00:00:00:00:00" ? row[3].toLowerCase() : undefined;
}

/** Every answered entry of the kernel's ARP table, as [IPv4 address, hardware address]. */
export function neighbours(arp: string): Array<[string, string]> {
  return arp.split("\n").slice(1).map((line) => line.trim().split(/\s+/)).flatMap(([ip]) => {
    const mac = ip ? macOf(arp, ip) : undefined;
    return ip && mac ? [[ip, mac] as [string, string]] : [];
  });
}

/** The link-local IPv6 address an interface makes from its hardware address (EUI-64), which is what a Linux bridge does unless told otherwise. */
export function linkLocalOf(mac: string): string {
  const b = mac.split(":").map((part) => Number.parseInt(part, 16));
  const hex = (high: number, low: number) => ((high << 8) | low).toString(16);
  return `fe80::${hex(b[0]! ^ 2, b[1]!)}:${hex(b[2]!, 0xff)}:${hex(0xfe, b[3]!)}:${hex(b[4]!, b[5]!)}`;
}

/** The node's end of the pod network by its link-local IPv6 address, with the interface to reach it through. Undefined when this pod cannot tell. */
export function gatewayLinkLocal(routes: string, arp: string): string | undefined {
  const gateway = gatewayOf(routes);
  const mac = gateway && macOf(arp, gateway);
  const via = gatewayInterface(routes);
  return mac && via ? `${linkLocalOf(mac)}%${via}` : undefined;
}

/** One TCP connection attempt: resolves when it connects, rejects when it does not. */
export function tcp(host: string, port: number, timeout = 5_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, timeout });
    socket.on("connect", () => {
      socket.destroy();
      resolve(`connected to ${host}:${port}`);
    });
    socket.on("timeout", () => {
      socket.destroy();
      reject(new Error(`no answer from ${host}:${port} in ${timeout / 1000} s`));
    });
    socket.on("error", reject);
  });
}

export type GuardState = { state: "in place" } | { state: "missing"; detail: string } | { state: "unknown"; detail: string };

/**
 * Whether the node guard is in place, seen from this pod. `try_` makes the
 * connection attempt (replaceable in tests); the files are the kernel's.
 */
export async function nodeGuard(read: (path: string) => string = (path) => readFileSync(path, "utf8"), try_: (host: string, port: number) => Promise<unknown> = (host, port) => tcp(host, port, 3_000)): Promise<GuardState> {
  let address: string | undefined;
  try {
    address = gatewayLinkLocal(read("/proc/net/route"), read("/proc/net/arp"));
  } catch {
    address = undefined;
  }
  if (!address) return { state: "unknown", detail: "this pod could not work out its node's IPv6 address, so it could not check that the node guard is in place" };
  try {
    await try_(address, 10250);
  } catch {
    return { state: "in place" };
  }
  return { state: "missing", detail: "This pod reached its node over IPv6, so the node guard is not in place and the session is not fenced in. It was stopped before the agent ran. On the factory's machine, check `kubectl -n cf-node get pods` and the guard's log, then run bootstrap/deploy.sh." };
}
