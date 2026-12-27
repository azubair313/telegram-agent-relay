import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ATTACHMENT_LIMIT_BYTES,
  attachmentFileName,
  cleanupOldFiles,
  largestPhoto,
  MAX_NAME_LENGTH,
  RETENTION_MS,
  sanitiseName,
  saveAttachment,
} from "../src/attachments.ts";
import { handleUpdate, MARK, type RelayDeps } from "../src/relay.ts";
import { StateStore } from "../src/state.ts";
import { FakeApi, FakeInbox, FakeSession, fileUpdate } from "./fakes.ts";

const OWNER = 111111;
const STRANGER = 222222;
const NOW = Date.parse("2026-12-19T10:00:00Z");
const DAY = "2026-12-19";

let dir: string;
let files: string;
let clock: number;
let logs: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tg-attach-test-"));
  files = join(dir, "files");
  clock = NOW;
  logs = [];
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function deps(over: Partial<RelayDeps> & { session?: FakeSession; api?: FakeApi; inbox?: FakeInbox } = {}) {
  const api = over.api ?? new FakeApi();
  const session = over.session ?? new FakeSession();
  const inbox = over.inbox ?? new FakeInbox();
  const d: RelayDeps = {
    api,
    session,
    inbox,
    state: new StateStore(join(dir, "state")),
    filesDir: files,
    allowlist: () => new Set([String(OWNER)]),
    voiceUnavailable: () => "no speech-to-text model is configured",
    transcribe: async () => "spoken words",
    voiceTimeoutMs: 120_000,
    log: (l) => logs.push(l),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    composerWaitMs: 5_000,
    composerPollMs: 1_000,
    typingMs: 600_000,
    ...over,
  };
  return { d, api, session, inbox };
}

const BYTES = Uint8Array.from([1, 2, 3, 4]);

describe("file names", () => {
  test("keeps the extension and puts the unique prefix first", () => {
    expect(attachmentFileName("7", { kind: "document", fileId: "x", fileName: "Report Q1.pdf" })).toBe(
      "7-Report_Q1.pdf",
    );
  });

  test("a photo with no name is named from its kind", () => {
    expect(attachmentFileName("9", { kind: "photo", fileId: "p", mime: "image/jpeg" })).toBe("9-photo.jpg");
  });

  test("path traversal keeps only the last component", () => {
    expect(sanitiseName("../../../etc/passwd", "file")).toBe("passwd");
    expect(sanitiseName("..\\..\\evil.sh", "file")).toBe("evil.sh");
    expect(sanitiseName("/abs/path/notes.md", "file")).toBe("notes.md");
  });

  test("no leading dots or dashes", () => {
    expect(sanitiseName(".bashrc", "file")).toBe("file.bashrc");
    expect(sanitiseName("-rf.txt", "file")).toBe("rf.txt");
    expect(sanitiseName("...", "file")).toBe("file");
    expect(sanitiseName("", "file")).toBe("file");
  });

  test("spaces and shell characters become underscores", () => {
    const name = sanitiseName("a b;rm -rf$(x).txt", "file");
    expect(name).toBe("a_b_rm_-rf_x_.txt");
    expect(/^[A-Za-z0-9._-]+$/.test(name)).toBe(true);
  });

  test("long names are capped and keep their extension", () => {
    const name = sanitiseName("a".repeat(500) + ".md", "file");
    expect(name.length).toBeLessThanOrEqual(MAX_NAME_LENGTH);
    expect(name.endsWith(".md")).toBe(true);
  });

  test("the largest photo size is chosen", () => {
    const sizes = [
      { file_id: "small", width: 90, height: 90, file_size: 900 },
      { file_id: "big", width: 1280, height: 960, file_size: 200_000 },
      { file_id: "mid", width: 320, height: 240, file_size: 20_000 },
    ];
    expect(largestPhoto(sizes)?.file_id).toBe("big");
    expect(largestPhoto(undefined)).toBeUndefined();
  });
});

describe("saving", () => {
  test("writes into the day folder with private modes and an absolute path", () => {
    const path = saveAttachment(files, BYTES, "5", { kind: "document", fileId: "x", fileName: "a.md" }, NOW);
    expect(path).toBe(resolve(join(files, DAY, "5-a.md")));
    expect(statSync(join(files, DAY)).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path)).toEqual(Buffer.from(BYTES));
  });

  test("never overwrites an existing file", () => {
    const a = { kind: "document" as const, fileId: "x", fileName: "a.md" };
    saveAttachment(files, BYTES, "5", a, NOW);
    expect(() => saveAttachment(files, BYTES, "5", a, NOW)).toThrow();
  });
});

describe("clean-up age", () => {
  test("deletes files older than 7 days, keeps newer ones, and touches nothing else", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const oldDay = join(files, "2026-11-01");
    const newDay = join(files, DAY);
    mkdirSync(oldDay, { recursive: true });
    mkdirSync(newDay, { recursive: true });
    const old = join(oldDay, "1-old.pdf");
    const fresh = join(newDay, "2-fresh.pdf");
    writeFileSync(old, "old");
    writeFileSync(fresh, "fresh");
    expect(RETENTION_MS).toBe(7 * DAY_MS);
    // 8 days old is past the 7-day retention: deleted. 6 days old is inside it: kept.
    const oldTime = (NOW - 8 * DAY_MS) / 1000;
    const freshTime = (NOW - 6 * DAY_MS) / 1000;
    utimesSync(old, oldTime, oldTime);
    utimesSync(fresh, freshTime, freshTime);

    const outside = join(dir, "outside.txt");
    writeFileSync(outside, "keep");
    utimesSync(outside, oldTime, oldTime);
    const notADay = join(files, "not-a-day");
    mkdirSync(notADay);
    writeFileSync(join(notADay, "x.txt"), "keep");
    utimesSync(join(notADay, "x.txt"), oldTime, oldTime);

    const removed = cleanupOldFiles(files, NOW);

    expect(removed).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(oldDay)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(outside)).toBe(true);
    expect(existsSync(join(notADay, "x.txt"))).toBe(true);
  });

  test("a missing folder is not an error", () => {
    expect(cleanupOldFiles(join(dir, "absent"), NOW)).toBe(0);
  });
});

describe("attachments in handleUpdate", () => {
  test("photo: the largest size is saved and one attachment line is injected", async () => {
    const { d, api, session } = deps();
    api.files.set("big", BYTES);
    await handleUpdate(
      fileUpdate(5, OWNER, {
        photo: [
          { file_id: "small", width: 90, height: 90 },
          { file_id: "big", width: 1280, height: 960, file_size: 4 },
        ],
      }),
      d,
    );
    expect(api.downloads).toEqual(["big"]);
    const path = join(files, DAY, "5-5-photo.jpg");
    expect(session.injected).toEqual([`${MARK}attachment: ${resolve(path)} (image/jpeg, 4 bytes) caption: none`]);
    expect(readFileSync(path)).toEqual(Buffer.from(BYTES));
  });

  test("document: the caption is passed with the path and newlines are collapsed", async () => {
    const { d, api, session } = deps();
    api.files.set("doc1", BYTES);
    await handleUpdate(
      fileUpdate(6, OWNER, {
        document: { file_id: "doc1", file_name: "Report Q1.pdf", mime_type: "application/pdf", file_size: 4 },
        caption: "see attached\nplease read",
      }),
      d,
    );
    expect(session.injected).toEqual([
      `${MARK}attachment: ${resolve(join(files, DAY, "6-6-Report_Q1.pdf"))} (application/pdf, 4 bytes) caption: see attached - please read`,
    ]);
  });

  test("video and audio are saved as plain files", async () => {
    const { d, api, session } = deps();
    api.files.set("v", BYTES);
    api.files.set("a", BYTES);
    await handleUpdate(fileUpdate(7, OWNER, { video: { file_id: "v", mime_type: "video/mp4" } }), d);
    await handleUpdate(fileUpdate(8, OWNER, { audio: { file_id: "a", file_name: "talk.mp3", mime_type: "audio/mpeg" } }), d);
    expect(session.injected[0]).toContain("(video/mp4, 4 bytes)");
    expect(session.injected[1]).toContain(`${join(files, DAY, "8-8-talk.mp3")}`);
    expect(session.injected[1]).toContain("(audio/mpeg, 4 bytes)");
  });

  test("album: each item gives its own line", async () => {
    const { d, api, session } = deps();
    for (const id of ["p1", "p2", "p3"]) api.files.set(id, BYTES);
    for (const [i, id] of ["p1", "p2", "p3"].entries()) {
      await handleUpdate(
        fileUpdate(20 + i, OWNER, {
          media_group_id: "album-1",
          message_id: 20 + i,
          photo: [{ file_id: id, width: 800, height: 600, file_size: 4 }],
          ...(i === 0 ? { caption: "three shots" } : {}),
        }),
        d,
      );
    }
    expect(session.injected).toHaveLength(3);
    expect(session.injected[0]).toContain("caption: three shots");
    expect(session.injected[1]).toContain("caption: none");
    const paths = session.injected.map((l) => l.match(/attachment: (\S+) /)![1]);
    expect(new Set(paths).size).toBe(3);
    for (const p of paths) expect(existsSync(p)).toBe(true);
  });

  test("a file declared over 20 MB is refused: not downloaded, not injected, sender told", async () => {
    const { d, api, session } = deps();
    await handleUpdate(
      fileUpdate(30, OWNER, { document: { file_id: "big", file_name: "huge.zip", file_size: ATTACHMENT_LIMIT_BYTES + 1 } }),
      d,
    );
    expect(api.downloads).toEqual([]);
    expect(session.injected).toEqual([]);
    expect(api.sent.map((s) => s.text)).toEqual([
      "Attachment is over the 20 MB limit: nothing was sent to firstmate.",
    ]);
    expect(existsSync(files)).toBe(false);
  });

  test("a file over 20 MB with no declared size is refused after download and not saved", async () => {
    const { d, api, session } = deps();
    api.files.set("huge", new Uint8Array(ATTACHMENT_LIMIT_BYTES + 1));
    await handleUpdate(fileUpdate(31, OWNER, { document: { file_id: "huge", file_name: "huge.zip" } }), d);
    expect(session.injected).toEqual([]);
    expect(api.sent[0].text).toContain("20 MB");
    expect(existsSync(files) ? readdirSync(files) : []).toEqual([]);
  });

  test("download failure: sender told, nothing injected", async () => {
    const { d, api, session } = deps();
    (api as FakeApi).failIds.add("missing");
    await handleUpdate(fileUpdate(32, OWNER, { document: { file_id: "missing", file_name: "a.txt" } }), d);
    expect(session.injected).toEqual([]);
    expect(api.sent.map((s) => s.text)).toEqual([
      "Attachment could not be downloaded: nothing was sent to firstmate.",
    ]);
  });

  test("a non-allowlisted sender's file is never downloaded or saved", async () => {
    const { d, api, session, inbox } = deps();
    api.files.set("p", BYTES);
    await handleUpdate(fileUpdate(40, STRANGER, { photo: [{ file_id: "p", width: 10, height: 10 }] }), d);
    expect(api.downloads).toEqual([]);
    expect(existsSync(files)).toBe(false);
    expect(session.injected).toEqual([]);
    expect(inbox.notes).toEqual([]);
    expect(api.sent).toEqual([]);
  });

  test("session down: the file is still saved and its line is queued in the inbox", async () => {
    const { d, api, inbox } = deps({ session: new FakeSession(false) });
    api.files.set("p", BYTES);
    await handleUpdate(fileUpdate(41, OWNER, { photo: [{ file_id: "p", width: 10, height: 10 }] }), d);
    const path = join(files, DAY, "41-41-photo.jpg");
    expect(existsSync(path)).toBe(true);
    expect(inbox.notes).toEqual([
      {
        body: `${MARK}attachment: ${resolve(path)} (image/jpeg, 4 bytes) caption: none`,
        requestId: "tg-41",
      },
    ]);
  });

  test("a file saved by Telegram's own name cannot escape the day folder", async () => {
    const { d, api, session } = deps();
    api.files.set("e", BYTES);
    await handleUpdate(
      fileUpdate(42, OWNER, { document: { file_id: "e", file_name: "../../../../tmp/owned.sh" } }),
      d,
    );
    const line = session.injected[0];
    const path = line.match(/attachment: (\S+) /)![1];
    expect(path).toBe(resolve(join(files, DAY, "42-42-owned.sh")));
  });
});
