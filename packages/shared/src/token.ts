import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * What a session pod may do at the broker. Signed by the API when it starts
 * the pod, checked by the broker on every request, so the broker needs no
 * list of sessions.
 */
export interface SessionClaims {
  goalId: string;
  repoId: string;
  /**
   * Which of the goal's sessions this is (1 for the first). The token is good
   * for that one session only: once it has reported, or the next one started,
   * the broker and the API refuse it.
   */
  session: number;
  /** Seconds since the epoch. */
  exp: number;
  /** A review session: it may fetch its repository but not push, and it reports a review, not a result. */
  review?: boolean;
  /** A plan session: it may fetch but not push, and it reports a plan, not a result. */
  plan?: boolean;
}

function sign(payload: string, key: string): string {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

export function signSessionToken(claims: SessionClaims, key: string): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${sign(payload, key)}`;
}

export function verifySessionToken(token: string, key: string, now = Date.now()): SessionClaims | undefined {
  const [payload, signature, ...rest] = token.split(".");
  if (!payload || !signature || rest.length > 0) return undefined;
  const expected = Buffer.from(sign(payload, key));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as SessionClaims;
    if (typeof claims.goalId !== "string" || typeof claims.repoId !== "string" || typeof claims.exp !== "number" || !Number.isInteger(claims.session)) return undefined;
    if (claims.exp * 1000 <= now) return undefined;
    return claims;
  } catch {
    return undefined;
  }
}

/** Compares two secrets without leaking, through timing, how much of them matched. */
export function sameSecret(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false;
  const a = createHmac("sha256", "compare").update(given).digest();
  const b = createHmac("sha256", "compare").update(expected).digest();
  return timingSafeEqual(a, b);
}
