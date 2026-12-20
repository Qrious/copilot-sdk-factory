const TYPE_A = 1;
const CLASS_IN = 1;
const NXDOMAIN = 3;
const FORMERR = 1;

export interface Question {
  id: number;
  name: string;
  type: number;
  class: number;
  /** The question section as sent, to echo in the answer. */
  raw: Buffer;
  recursionDesired: boolean;
}

export function parseQuery(packet: Buffer): Question | undefined {
  if (packet.length < 12) return undefined;
  const flags = packet.readUInt16BE(2);
  const isQuery = (flags & 0x8000) === 0;
  const opcode = (flags >> 11) & 0xf;
  if (!isQuery || opcode !== 0 || packet.readUInt16BE(4) !== 1) return undefined;
  const labels: string[] = [];
  let at = 12;
  for (;;) {
    if (at >= packet.length) return undefined;
    const length = packet[at]!;
    // No compression pointers in a question.
    if (length > 63) return undefined;
    at += 1;
    if (length === 0) break;
    if (at + length > packet.length) return undefined;
    labels.push(packet.toString("ascii", at, at + length));
    at += length;
  }
  if (at + 4 > packet.length) return undefined;
  return {
    id: packet.readUInt16BE(0),
    name: labels.join(".").toLowerCase(),
    type: packet.readUInt16BE(at),
    class: packet.readUInt16BE(at + 2),
    raw: packet.subarray(12, at + 4),
    recursionDesired: (flags & 0x0100) !== 0,
  };
}

function header(id: number, recursionDesired: boolean, rcode: number, questions: number, answers: number): Buffer {
  const out = Buffer.alloc(12);
  out.writeUInt16BE(id, 0);
  out.writeUInt16BE(0x8000 | 0x0400 | (recursionDesired ? 0x0100 : 0) | 0x0080 | rcode, 2);
  out.writeUInt16BE(questions, 4);
  out.writeUInt16BE(answers, 6);
  return out;
}

/**
 * Every allowed name resolves to the gateway itself, so the connection that
 * follows arrives here and is checked again by host name. Every other name
 * does not exist.
 */
export function answer(packet: Buffer, allowed: (name: string) => boolean, gatewayIp: string): Buffer | undefined {
  if (packet.length < 12) return undefined;
  const question = parseQuery(packet);
  if (!question) return header(packet.readUInt16BE(0), false, FORMERR, 0, 0);
  if (question.class !== CLASS_IN || !allowed(question.name)) {
    return Buffer.concat([header(question.id, question.recursionDesired, NXDOMAIN, 1, 0), question.raw]);
  }
  if (question.type !== TYPE_A) {
    // The name exists but has no record of this type (no IPv6, no mail).
    return Buffer.concat([header(question.id, question.recursionDesired, 0, 1, 0), question.raw]);
  }
  const record = Buffer.alloc(16);
  record.writeUInt16BE(0xc00c, 0); // the name, as a pointer to the question
  record.writeUInt16BE(TYPE_A, 2);
  record.writeUInt16BE(CLASS_IN, 4);
  record.writeUInt32BE(30, 6);
  record.writeUInt16BE(4, 10);
  gatewayIp.split(".").forEach((part, i) => record.writeUInt8(Number(part), 12 + i));
  return Buffer.concat([header(question.id, question.recursionDesired, 0, 1, 1), question.raw, record]);
}
