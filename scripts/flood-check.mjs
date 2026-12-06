// Message-flood check over real TCP (fix round 2, G1), against a running dev server (`npm run launch`).
// A raw WebSocket client that IGNORES the server's close frame keeps sending one emote every 20 ms.
// Expected: the server sends close 4003 after the burst and ends the connection within 2 s anyway
// (the channel object resets), and a rejoin is refused with 429 "blocked" without any channel request.
//
//   node scripts/flood-check.mjs [--base http://127.0.0.1:8790]
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: { base: { type: 'string', default: 'http://127.0.0.1:8790' } },
});
const base = values.base;
const url = new URL(`${base}/api/ws`);
let failed = 0;
const check = (ok, label) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`);
  if (!ok) failed++;
};

const ip = `198.18.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
const guest = await fetch(`${base}/api/guest`, {
  method: 'POST',
  headers: { Origin: base, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
  body: '{}',
});
const cookie = /__Host-pm=[^;]+/.exec(guest.headers.get('set-cookie') ?? '')?.[0];
if (!cookie) throw new Error(`guest -> ${guest.status}`);

/** GET /api/ws with upgrade headers; resolves with the raw socket (101) or the HTTP answer. */
const upgrade = () =>
  new Promise((resolve) => {
    const req = http.request({
      host: url.hostname,
      port: url.port,
      path: url.pathname,
      headers: {
        Origin: base,
        Cookie: cookie,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    });
    req.on('upgrade', (_res, socket) => resolve({ status: 101, socket }));
    req.on('response', (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.end();
  });

/** One masked client text frame (payload under 126 bytes). */
function frame(text) {
  const payload = Buffer.from(text);
  const mask = randomBytes(4);
  return Buffer.concat([
    Buffer.from([0x81, 0x80 | payload.length]),
    mask,
    Buffer.from(payload.map((b, i) => b ^ mask[i % 4])),
  ]);
}

const joined = await upgrade();
check(joined.status === 101, `join -> ${joined.status}`);
const socket = joined.socket;
const t0 = performance.now();
let closeCode = null;
let closeAt = null;
let endAt = null;
socket.on('data', (buf) => {
  const i = buf.indexOf(0x88); // server close frame: read its code, never answer it
  if (i >= 0 && closeAt === null && i + 3 < buf.length) {
    closeCode = buf.readUInt16BE(i + 2);
    closeAt = Math.round(performance.now() - t0);
  }
});
const ended = () => (endAt ??= Math.round(performance.now() - t0));
socket.on('end', ended);
socket.on('close', ended);
socket.on('error', ended);
let sent = 0;
let sentAfterClose = 0;
while (endAt === null && performance.now() - t0 < 5000) {
  socket.write(frame('{"t":"emote","id":"wave"}'));
  sent++;
  if (closeAt !== null) sentAfterClose++;
  await new Promise((r) => setTimeout(r, 20));
}
socket.destroy();
console.log(
  JSON.stringify({ sent, sentAfterClose, closeCode, closeAtMs: closeAt, endAtMs: endAt }),
);
check(closeCode === 4003, `server close code 4003 (got ${closeCode})`);
check(endAt !== null && endAt - (closeAt ?? 0) < 2000, 'connection ended within 2 s of the close');

const rejoin = await upgrade();
if (rejoin.socket) rejoin.socket.destroy();
const usage = JSON.parse(rejoin.headers?.['x-portmmo-usage'] ?? 'null');
console.log(JSON.stringify({ rejoin: rejoin.status, body: rejoin.body, usage }));
check(rejoin.status === 429 && /"blocked"/.test(rejoin.body ?? ''), 'rejoin refused: 429 blocked');
check(Number(rejoin.headers?.['retry-after']) > 290, 'Retry-After about 300 s');
check(
  usage?.doRequests === 0 && usage?.d1RowsWritten === 0,
  'refused rejoin: 0 channel requests, 0 rows written',
);
process.exit(failed ? 1 : 0);
