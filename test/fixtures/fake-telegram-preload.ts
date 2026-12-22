// Loaded with --preload by install.test.ts: sends Bot API requests to the fake server, and refuses any other host.

const fake = process.env.FAKE_TELEGRAM_URL!;
const realFetch = globalThis.fetch;

globalThis.fetch = ((input: string, init?: RequestInit) => {
  const url = new URL(input);
  if (url.origin !== "https://api.telegram.org") throw new Error(`unexpected request to ${url.origin}`);
  return realFetch(`${fake}${url.pathname}`, init);
}) as typeof fetch;
