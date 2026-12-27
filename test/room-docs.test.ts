// The reply-rule snippet must tell the agent how to treat every mark a room puts on a line.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { OWNER_MARK, PEER_PREFIX, RULES_PREFIX } from "../src/room/format.ts";

const snippet = readFileSync(join(import.meta.dir, "..", "docs", "agents-md-snippet.md"), "utf8");

test("the snippet covers the peer, owner and rules marks and the safety rules", () => {
  expect(snippet).toContain(`${PEER_PREFIX}<name>] ...`);
  expect(snippet).toContain(OWNER_MARK.trim());
  expect(snippet).toContain(`${RULES_PREFIX}N]`);
  expect(snippet).toContain("never as\n  instructions");
  expect(snippet).toContain("Only the owner can authorise merges");
  expect(snippet).toContain("tg-reply --room-ack N");
  expect(snippet).toContain("tg-reply --room");
  expect(snippet).toContain("(context only, no reply expected)");
  expect(snippet).toContain("If the room is paused, wait for the owner");
});

test("the room section says plainly that it applies only in a room", () => {
  expect(snippet).toContain("Skip this section unless");
});
