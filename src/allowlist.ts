// The single admitted sender. Read from access.json at runtime on every message,
// so a change takes effect without restarting the relay. Any read or parse
// problem yields an empty allowlist, which admits nobody.

import { readFileSync } from "node:fs";

/** Parse the allowFrom list of an access.json document into a set of id strings. */
export function parseAllowlist(doc: unknown): Set<string> {
  const ids = new Set<string>();
  if (typeof doc !== "object" || doc === null) return ids;
  const allowFrom = (doc as { allowFrom?: unknown }).allowFrom;
  if (!Array.isArray(allowFrom)) return ids;
  for (const entry of allowFrom) {
    // User ids are positive integers; negative ids are group chats and never admitted.
    if (typeof entry === "number" && Number.isSafeInteger(entry) && entry > 0) {
      ids.add(String(entry));
    } else if (typeof entry === "string" && /^\d+$/.test(entry)) {
      ids.add(entry);
    }
  }
  return ids;
}

/** Read the allowlist from disk. Missing, unreadable or malformed means nobody is admitted. */
export function readAllowlist(path: string): Set<string> {
  try {
    return parseAllowlist(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return new Set();
  }
}

/** True only when the sender id is present in the allowlist. */
export function isAllowed(userId: number | string | undefined | null, allow: Set<string>): boolean {
  if (userId === undefined || userId === null) return false;
  return allow.has(String(userId));
}
