/**
 * A failure a person can act on, said in their words: what happened and what
 * to do, with what was reported after it. Anything this does not know is
 * passed on as it came.
 */
export function explain(message: string): string {
  // The Copilot runtime, when GitHub does not know the token the broker handed out.
  if (/Failed to validate SDK token|Authentication failed/i.test(message) && /\b401\b|Bad credentials/i.test(message)) {
    return `GitHub refused the factory's token for Copilot: it has expired, was revoked or made again, or is not the token that was meant. Make a new one for the account whose Copilot licence the sessions use, run bootstrap/deploy.sh --credential copilot, and start the task again. (Copilot said: ${message.trim().slice(0, 240)})`;
  }
  return message;
}
