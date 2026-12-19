// Attachments sent from Telegram: the rules for naming, saving and cleaning up
// the files the relay downloads. Files live in a private folder under the state
// directory, one sub-folder per UTC day. Nothing here talks to Telegram.

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import type { TgMessage, TgPhotoSize } from "./telegram.ts";

/** Telegram's bot download limit. Larger files are refused and not saved. */
export const ATTACHMENT_LIMIT_BYTES = 20 * 1024 * 1024;

/** Saved files older than this are deleted by clean-up. */
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Longest file name kept from the sender, extension included, before the message id prefix. */
export const MAX_NAME_LENGTH = 100;

const DAY_DIR = /^\d{4}-\d{2}-\d{2}$/;

const MIME_EXTENSIONS: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "application/pdf": ".pdf",
  "text/markdown": ".md",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "application/json": ".json",
};

export type AttachmentKind = "photo" | "document" | "video" | "audio";

/** One downloadable file from a Telegram message. */
export interface Attachment {
  kind: AttachmentKind;
  fileId: string;
  fileSize?: number;
  fileName?: string;
  mime?: string;
}

/** The largest photo size, by pixel count. Telegram sends several sizes of one photo. */
export function largestPhoto(sizes: TgPhotoSize[] | undefined): TgPhotoSize | undefined {
  let best: TgPhotoSize | undefined;
  for (const s of sizes ?? []) {
    if (!best || s.width * s.height > best.width * best.height) best = s;
  }
  return best;
}

/** Every file in a message, one entry per file, in a fixed order. */
export function attachmentsOf(msg: TgMessage): Attachment[] {
  const out: Attachment[] = [];
  const photo = largestPhoto(msg.photo);
  if (photo) out.push({ kind: "photo", fileId: photo.file_id, fileSize: photo.file_size, mime: "image/jpeg" });
  for (const [kind, ref] of [
    ["document", msg.document],
    ["video", msg.video],
    ["audio", msg.audio],
  ] as const) {
    if (ref) {
      out.push({
        kind,
        fileId: ref.file_id,
        fileSize: ref.file_size,
        fileName: ref.file_name,
        mime: ref.mime_type,
      });
    }
  }
  return out;
}

/** A MIME type safe to put on the injected line, or the kind when it is not one. */
export function safeMime(mime: string | undefined, kind: AttachmentKind): string {
  return mime && /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(mime) ? mime : kind;
}

/**
 * A file name that is safe on disk: the last path component only, no leading
 * dots or dashes, only letters, digits, dot, dash and underscore, capped in length.
 * The extension is kept when it is short and alphanumeric.
 */
export function sanitiseName(raw: string | undefined, fallback: string): string {
  const base = (raw ?? "").split(/[\\/]/).pop() ?? "";
  const extMatch = /\.([A-Za-z0-9]{1,10})$/.exec(base);
  const ext = extMatch ? `.${extMatch[1]}` : "";
  const stemRaw = extMatch ? base.slice(0, -ext.length) : base;
  let stem = stemRaw.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[.-]+/, "");
  const budget = MAX_NAME_LENGTH - ext.length;
  if (stem.length > budget) stem = stem.slice(0, budget);
  if (!stem) return `${fallback}${ext}`;
  return `${stem}${ext}`;
}

/** The on-disk name for one attachment: the message id prefix keeps names unique. */
export function attachmentFileName(messageId: number, a: Attachment): string {
  const ext = a.fileName ? "" : (MIME_EXTENSIONS[a.mime ?? ""] ?? "");
  const raw = a.fileName ?? (a.kind === "photo" ? `photo${ext || ".jpg"}` : `${a.kind}${ext}`);
  return `${messageId}-${sanitiseName(raw, a.kind)}`;
}

/** The UTC day folder name, YYYY-MM-DD, for a time in epoch milliseconds. */
export function dayFolder(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

/** Throws unless child resolves to a path strictly inside parent. */
export function assertInside(parent: string, child: string): void {
  const p = resolve(parent) + sep;
  if (!resolve(child).startsWith(p)) {
    throw new Error("refusing to write outside the attachment folder");
  }
}

/**
 * Write one downloaded file into today's folder and return its absolute path.
 * Never overwrites: an existing file of the same name makes this throw.
 */
export function saveAttachment(
  root: string,
  bytes: Uint8Array,
  messageId: number,
  a: Attachment,
  nowMs: number,
): string {
  const dir = join(root, dayFolder(nowMs));
  ensurePrivateDir(root);
  ensurePrivateDir(dir);
  const file = join(dir, attachmentFileName(messageId, a));
  assertInside(dir, file);
  writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
  chmodSync(file, 0o600);
  return file;
}

/**
 * Delete saved files whose modification time is older than maxAgeMs, then any
 * day folder left empty. Only regular files inside YYYY-MM-DD folders under
 * root are touched; symlinks and anything else are left alone. Returns the count removed.
 */
export function cleanupOldFiles(root: string, nowMs: number, maxAgeMs: number = RETENTION_MS): number {
  let removed = 0;
  let days: string[];
  try {
    days = readdirSync(root);
  } catch {
    return 0;
  }
  for (const day of days) {
    if (!DAY_DIR.test(day)) continue;
    const dayPath = join(root, day);
    if (!lstatSync(dayPath).isDirectory()) continue;
    for (const name of readdirSync(dayPath)) {
      const file = join(dayPath, name);
      assertInside(root, file);
      const st = lstatSync(file);
      if (!st.isFile()) continue;
      if (nowMs - st.mtimeMs > maxAgeMs) {
        rmSync(file, { force: true });
        removed++;
      }
    }
    if (readdirSync(dayPath).length === 0) rmdirSync(dayPath);
  }
  return removed;
}
