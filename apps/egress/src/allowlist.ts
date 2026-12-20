/**
 * Host names sessions may reach. One per line; `#` starts a comment.
 * `example.com` matches that name only. `*.example.com` matches any name
 * under it, but not `example.com` itself.
 */
export class Allowlist {
  private exact = new Set<string>();
  private suffixes: string[] = [];

  constructor(text: string) {
    for (const raw of text.split("\n")) {
      const line = raw.replace(/#.*/, "").trim().toLowerCase();
      if (!line) continue;
      if (line.startsWith("*.")) {
        const rest = line.slice(2);
        if (!isHostName(rest)) throw new Error(`Not a host name pattern: ${raw.trim()}`);
        this.suffixes.push(`.${rest}`);
      } else {
        if (!isHostName(line)) throw new Error(`Not a host name: ${raw.trim()}`);
        this.exact.add(line);
      }
    }
  }

  allows(name: string): boolean {
    const host = name.toLowerCase().replace(/\.$/, "");
    if (!isHostName(host)) return false;
    return this.exact.has(host) || this.suffixes.some((suffix) => host.endsWith(suffix));
  }

  get size(): number {
    return this.exact.size + this.suffixes.length;
  }
}

function isHostName(value: string): boolean {
  return value.length <= 253 && /^([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z]{2,63}$/.test(value);
}
