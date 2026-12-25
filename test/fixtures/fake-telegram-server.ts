// A local stand-in for the Telegram Bot API, for the tests that run the setup or the binary for
// real. It answers getMe, sendMessage and getUpdates, and serves updates queued by the test.

import type { TgUpdate } from "../../src/telegram.ts";

export const TOKEN = "123456789:AAFakeTokenForTestsOnly_abcdefghijk";
export const OTHER_TOKEN = "987654321:AAOtherFakeTokenForTests_abcdefghij";
export const USER = 5150;

export interface FakeTelegram {
  url: string;
  sent: { chat_id: number | string; text: string }[];
  queue: TgUpdate[];
  stop: () => void;
}

/** Accepts any secret for TOKEN's bot, and OTHER_TOKEN exactly. */
export function fakeTelegram(): FakeTelegram {
  const fake: FakeTelegram = { url: "", sent: [], queue: [], stop: () => {} };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const [, botPart, method] = url.pathname.split("/");
      if (!botPart?.startsWith("bot123456789:") && botPart !== `bot${OTHER_TOKEN}`) return Response.json({ ok: false, error_code: 401, description: "Unauthorized" });
      const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      if (method === "getMe") return Response.json({ ok: true, result: { id: 1, username: "test_relay_bot" } });
      if (method === "sendMessage") {
        fake.sent.push({ chat_id: body.chat_id as number, text: String(body.text) });
        return Response.json({ ok: true, result: {} });
      }
      if (method === "getUpdates") {
        const offset = Number(body.offset ?? 0);
        for (let i = 0; i < 20 && fake.queue.length === 0; i++) await Bun.sleep(25);
        const out = fake.queue.filter((u) => u.update_id >= offset);
        fake.queue = [];
        return Response.json({ ok: true, result: out });
      }
      return Response.json({ ok: false, error_code: 404, description: "Not Found" });
    },
  });
  fake.url = `http://127.0.0.1:${server.port}`;
  fake.stop = () => server.stop(true);
  return fake;
}
