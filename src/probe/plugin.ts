// The dev server's side of the channel probe (probe.html): it hands out the
// test signal and stores what the devices recorded in recordings/, where
// `node scripts/probe.mjs analyze` reads them. Dev server only: the build
// knows nothing of it.
import { createReadStream, createWriteStream, existsSync, mkdirSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Plugin } from 'vite';

/**
 * Made by `node scripts/probe.mjs signal`: the test signal, and the frame that
 * marks the end of what the receiver is given when its speed is measured.
 */
const SERVED = new Set(['probe-signal.wav', 'probe-end.wav']);

/** A name a device may store a file under: letters, digits and dashes, a recording or its notes; never one of the probe's own. */
export function probeFileName(name: string | null): string | null {
  if (name === null || name.startsWith('probe-') || !/^[\w-]+\.(?:wav|json)$/.test(name)) return null;
  return name;
}

function answer(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(body));
}

async function handle(dir: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://probe');
  const served = url.pathname.slice(1);
  if (request.method === 'GET' && SERVED.has(served)) {
    const path = join(dir, served);
    if (!existsSync(path)) return answer(response, 404, { error: 'no test signal: run `node scripts/probe.mjs signal`' });
    response.setHeader('Content-Type', 'audio/wav');
    await pipeline(createReadStream(path), response);
    return;
  }
  if (request.method === 'POST' && url.pathname === '/upload') {
    const name = probeFileName(url.searchParams.get('name'));
    if (!name) return answer(response, 400, { error: 'a name like 2026-12-20-090507-phone.wav' });
    mkdirSync(dir, { recursive: true });
    await pipeline(request, createWriteStream(join(dir, name)));
    return answer(response, 200, { saved: join('recordings', name) });
  }
  answer(response, 404, { error: 'unknown request' });
}

/** Serves `/__probe/probe-signal.wav` and `probe-end.wav`, takes `POST /__probe/upload?name=…` into `dir`. */
export function probePlugin({ dir }: { dir: string }): Plugin {
  return {
    name: 'channel-probe',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__probe', (request, response) => {
        handle(dir, request, response).catch((error: unknown) => answer(response, 500, { error: String(error) }));
      });
    },
  };
}
