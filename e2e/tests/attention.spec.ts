/**
 * "Needs you" reaches a phone that had the chat open when the agent asked and
 * left without answering (a locked phone stays connected for a while): the
 * notification is sent when it leaves, not lost. The push service is a local
 * https server that counts what it receives (push.spec.ts checks the payload).
 */
import { execFileSync } from 'node:child_process';
import { createECDH, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';
import { call, item, newChat } from '../lib/protocol.ts';
import { WsClient } from '../lib/ws.ts';

const certDir = mkdtempSync(join(tmpdir(), 'wandr-e2e-attention-'));
const keyPath = join(certDir, 'key.pem');
const certPath = join(certDir, 'cert.pem');
execFileSync('openssl', [
  'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
  '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
  '-keyout', keyPath, '-out', certPath,
], { stdio: 'pipe' }); // prettier-ignore

test.use({
  daemonOptions: {
    env: { NODE_EXTRA_CA_CERTS: certPath, WANDR_GEMINI_BIN: join(REPO, 'e2e/fakes/fake-acp.mjs') },
  },
});

test('a phone that leaves a chat that waits for it gets the notification then', async ({ daemon }) => {
  let pushes = 0;
  const server = createServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (req, res) => {
    req.resume();
    req.on('end', () => {
      pushes += 1;
      res.writeHead(201).end();
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const ua = createECDH('prime256v1');
  ua.generateKeys();

  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  await call(ws, {
    t: 'push.subscribe',
    subscription: {
      endpoint: `https://localhost:${port}/push/abc`,
      keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
    },
  });
  const id = await newChat(ws, 'gemini', daemon.project);
  ws.send({ t: 'sub', sessionId: id });
  await ws.waitFor((f) => f.t === 'chat.snapshot' && f['sessionId'] === id);
  await call(ws, { t: 'chat.send', sessionId: id, text: 'run tests' });
  await ws.waitFor((f) => f.t === 'chat.item' && item(f)['kind'] === 'permission');
  // The chat is open on the phone: nothing to notify.
  await new Promise((r) => setTimeout(r, 700));
  expect(pushes).toBe(0);

  // The phone goes away with the question unanswered.
  ws.close();
  await expect.poll(() => pushes).toBe(1);
  server.close();
});
