import { readFileSync } from "node:fs";
import { HttpError } from "@cf/shared";

// What the broker shows Azure DevOps: a personal access token, or a
// short-lived Microsoft Entra ID token where an organization's conditional
// access policy refuses a PAT. Either way it lives only here, in the broker.
//
// The rest of the broker passes one string around, as it did with the PAT.
// A PAT is that string as it is. An Entra token is "Bearer <token>", and a
// token that is missing or has expired is "Unavailable: <what to do>", so
// that the request that needs it says so in words instead of failing with
// Azure DevOps's own 401. A PAT holds no space, so the three cannot be mixed up.

const BEARER = "Bearer ";
const UNAVAILABLE = "Unavailable: ";
const REFRESH = "Run bootstrap/ado-token.sh on the machine the factory runs on, and sign in with az login if it asks.";

/** The Authorization header for a request to Azure DevOps. */
export function adoAuthHeader(credential: string): string {
  if (credential.startsWith(UNAVAILABLE)) throw new HttpError(503, credential.slice(UNAVAILABLE.length));
  if (credential.startsWith(BEARER)) return credential;
  return `Basic ${Buffer.from(`:${credential}`).toString("base64")}`;
}

/** When a token says it expires, in milliseconds; undefined when it does not say. Read, not verified: Azure DevOps does that. */
export function tokenExpiry(token: string): number | undefined {
  try {
    const exp = (JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown }).exp;
    return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** The credential from an Entra token as the refresher left it. */
export function entraCredential(token: string | undefined, now = Date.now()): string {
  const value = (token ?? "").trim();
  if (!value) return `${UNAVAILABLE}The factory has no Azure DevOps sign-in yet (azureDevOps.auth is entra). ${REFRESH}`;
  if (/\s/.test(value)) return `${UNAVAILABLE}The Azure DevOps token the factory was given is not a token. ${REFRESH}`;
  const expires = tokenExpiry(value);
  if (expires !== undefined && expires <= now) {
    const minutes = Math.max(1, Math.round((now - expires) / 60_000));
    return `${UNAVAILABLE}The factory's Azure DevOps sign-in expired ${minutes} minute${minutes === 1 ? "" : "s"} ago. ${REFRESH}`;
  }
  return `${BEARER}${value}`;
}

/**
 * Reads the token file each time it is asked, since the refresher replaces
 * it about every hour; a read is kept for a few seconds.
 */
export function entraFromFile(path: string, read: (path: string) => string = (p) => readFileSync(p, "utf8"), keepMs = 5000): () => string {
  let kept: { at: number; token: string | undefined } | undefined;
  return () => {
    const now = Date.now();
    if (!kept || now - kept.at >= keepMs) {
      let token: string | undefined;
      try {
        token = read(path);
      } catch {
        token = undefined;
      }
      kept = { at: now, token };
    }
    return entraCredential(kept.token, now);
  };
}
