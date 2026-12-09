import { readCodexAccountContext } from "./codex-account-context.mjs";

export function requireCodexAccount(readAccount = readCodexAccountContext) {
  const account = readAccount();
  if (account?.status !== "verified" || typeof account.fingerprint !== "string" || !account.fingerprint) {
    throw new Error(`Codex account is unavailable: ${account?.reason ?? "No current account evidence"}`);
  }
  return Object.freeze({ codex: account.fingerprint });
}

export function assertCodexAccountIdentity(expected, readAccount = readCodexAccountContext) {
  const current = requireCodexAccount(readAccount);
  if (expected?.codex !== current.codex) throw new Error("The Codex account changed or signed out while this operation was pending");
  return current;
}
