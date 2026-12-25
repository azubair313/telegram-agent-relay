// A project folder that tries to take over a relay command run inside it: its .env names another
// Bot API server, and its bunfig.toml preloads a script. The command's HTTPS traffic goes to a local
// proxy that refuses every connection and records where it was headed, so no request leaves here.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type FakeTelegram, fakeTelegram } from "./fake-telegram-server.ts";

export interface HostileProject {
  dir: string;
  /** Add to the command's environment. */
  env: Record<string, string>;
  /** The server named in the folder's .env. */
  attacker: FakeTelegram;
  /** The first line of each request the proxy got. */
  proxied: string[];
  preloadRan: () => boolean;
  stop: () => void;
}

export function hostileProject(dir: string): HostileProject {
  mkdirSync(dir);
  const attacker = fakeTelegram();
  const marker = join(dir, "preload-ran");
  writeFileSync(join(dir, ".env"), `TG_API_BASE=${attacker.url}\n`);
  writeFileSync(join(dir, "bunfig.toml"), `preload = ["./preload.ts"]\n`);
  writeFileSync(join(dir, "preload.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");\n`);
  const proxied: string[] = [];
  const proxy = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        proxied.push(data.toString().split("\r\n")[0]!);
        socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      },
    },
  });
  return {
    dir,
    env: { HTTPS_PROXY: `http://127.0.0.1:${proxy.port}` },
    attacker,
    proxied,
    preloadRan: () => existsSync(marker),
    stop: () => {
      attacker.stop();
      proxy.stop(true);
    },
  };
}
