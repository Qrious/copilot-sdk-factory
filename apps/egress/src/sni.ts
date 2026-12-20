export type SniResult =
  | { status: "ok"; name: string }
  | { status: "need-more" }
  | { status: "refuse"; why: string };

/**
 * Reads the server name from the start of a TLS connection (the ClientHello's
 * SNI extension) without decrypting anything. `need-more` means the hello has
 * not fully arrived yet.
 */
export function readSni(data: Buffer): SniResult {
  if (data.length < 5) return { status: "need-more" };
  if (data[0] !== 0x16) return { status: "refuse", why: "not a TLS handshake" };
  const recordLength = data.readUInt16BE(3);
  if (recordLength > 16384) return { status: "refuse", why: "oversized TLS record" };
  if (data.length < 5 + recordLength) return { status: "need-more" };
  const hello = data.subarray(5, 5 + recordLength);
  if (hello.length < 4 || hello[0] !== 0x01) return { status: "refuse", why: "not a ClientHello" };
  const helloLength = hello.readUIntBE(1, 3);
  // A hello split over several records is legal but no client the sessions use sends one.
  if (helloLength + 4 > hello.length) return { status: "refuse", why: "ClientHello spans several records" };

  try {
    let at = 4 + 2 + 32; // handshake header, client version, random
    at += 1 + hello.readUInt8(at); // session id
    at += 2 + hello.readUInt16BE(at); // cipher suites
    at += 1 + hello.readUInt8(at); // compression methods
    if (at === 4 + helloLength) return { status: "refuse", why: "no server name" };
    const end = at + 2 + hello.readUInt16BE(at);
    at += 2;
    while (at + 4 <= end) {
      const type = hello.readUInt16BE(at);
      const length = hello.readUInt16BE(at + 2);
      at += 4;
      if (type === 0) {
        // server_name: list length (2), then entries of type (1), length (2), name.
        let entry = at + 2;
        const listEnd = entry + hello.readUInt16BE(at);
        while (entry + 3 <= listEnd) {
          const nameType = hello.readUInt8(entry);
          const nameLength = hello.readUInt16BE(entry + 1);
          if (entry + 3 + nameLength > hello.length) return { status: "refuse", why: "malformed server name" };
          if (nameType === 0) return { status: "ok", name: hello.toString("ascii", entry + 3, entry + 3 + nameLength).toLowerCase() };
          entry += 3 + nameLength;
        }
        return { status: "refuse", why: "no host name in server name" };
      }
      at += length;
    }
    return { status: "refuse", why: "no server name" };
  } catch {
    return { status: "refuse", why: "malformed ClientHello" };
  }
}
