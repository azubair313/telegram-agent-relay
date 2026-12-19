// Split text into pieces that fit Telegram's sendMessage limit. Length is counted
// in UTF-16 code units, which is how Telegram counts it. Concatenating the
// pieces gives back the original text exactly.

export const TELEGRAM_LIMIT = 4096;

export function splitMessage(text: string, limit: number = TELEGRAM_LIMIT): string[] {
  if (limit < 2) throw new Error("limit must be at least 2");
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const half = Math.floor(limit / 2);
    let cut = -1;
    const newline = window.lastIndexOf("\n");
    if (newline >= half) {
      cut = newline + 1; // keep the newline at the end of this piece
    } else {
      const space = window.lastIndexOf(" ");
      if (space >= half) cut = space + 1;
    }
    if (cut <= 0) {
      cut = limit;
      // Never split a surrogate pair: the last unit of this piece must not be a high surrogate.
      const last = window.charCodeAt(limit - 1);
      if (last >= 0xd800 && last <= 0xdbff) cut = limit - 1;
    }
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0 || pieces.length === 0) pieces.push(rest);
  return pieces;
}
