import '../test/env.ts';
import { bootstrap, createUserAndLogin } from '../test/fixtures.ts';
import type { TestServer } from '../test/harness.ts';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { dispatchHomeAssistantNotifications } from './scheduler.ts';
import { encryptSecret } from './cryptoService.ts';
import { findHaSettings, recordHaResult, saveHaSettings } from '../db/haSettings.ts';
import { createNotification } from '../db/notifications.ts';
import { getDb } from '../db/connection.ts';

let server: TestServer;
let okPort = 0;
let failPort = 0;
const servers: http.Server[] = [];

async function listen(status: number): Promise<number> {
  const s = http.createServer((_req, res) => {
    res.statusCode = status;
    res.end(status === 200 ? '{}' : 'bozuk');
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return (s.address() as AddressInfo).port;
}

function userId(name: string): number {
  const row = getDb().prepare('SELECT id FROM users WHERE username = ?').get(name) as {
    id: number;
  };
  return row.id;
}

function setup(id: number, port: number): void {
  saveHaSettings(id, {
    baseUrl: `http://127.0.0.1:${port}`,
    tokenEncrypted: encryptSecret('t'),
    notifyTarget: 'mobile_app_x',
    enabled: true,
  });
}

before(async () => {
  server = await bootstrap();
  okPort = await listen(200);
  failPort = await listen(500);
});

after(async () => {
  for (const s of servers) s.close();
  await server.close();
});

test('gonderim hatasi last_error olarak kalir; basarili kullanicida null yazilir; bildirimi olmayanin eski hatasi silinmez', async () => {
  await createUserAndLogin(server, 'bad');
  await createUserAndLogin(server, 'good');
  await createUserAndLogin(server, 'idle');
  const bad = userId('bad');
  const good = userId('good');
  const idle = userId('idle');

  for (const [id, key] of [
    [bad, 'k-bad'],
    [good, 'k-good'],
  ] as const) {
    createNotification(id, { type: 'reminder', title: 'Baslik', body: 'Govde', dedupeKey: key });
  }
  setup(bad, failPort);
  setup(good, okPort);
  setup(idle, okPort);
  recordHaResult(good, 'eski hata');
  recordHaResult(idle, 'eski idle hata');

  const sent = await dispatchHomeAssistantNotifications();
  assert.equal(sent, 1);

  const badRow = findHaSettings(bad);
  assert.ok(badRow?.last_error?.includes('500'), 'hata metni kalici olmali');
  assert.equal(findHaSettings(good)?.last_error, null);
  assert.equal(findHaSettings(idle)?.last_error, 'eski idle hata');
});

test('HA: 400 kalici hata -> mesaj atlanir, siradakiler gider, last_error dolu kalir', async () => {
  getDb().prepare('UPDATE notifications SET sent_ha_at = datetime(\'now\') WHERE sent_ha_at IS NULL').run();
  await createUserAndLogin(server, 'perm');
  const id = userId('perm');
  let calls = 0;
  const s = http.createServer((_req, res) => {
    calls++;
    res.statusCode = calls === 2 ? 400 : 200;
    res.end(calls === 2 ? 'bad' : '{}');
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  for (const k of ['a1', 'a2', 'a3']) {
    createNotification(id, { type: 'reminder', title: k, body: 'g', dedupeKey: `perm-${k}` });
  }
  setup(id, (s.address() as AddressInfo).port);

  assert.equal(await dispatchHomeAssistantNotifications(), 2);
  assert.equal(calls, 3);
  const unsent = getDb()
    .prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND sent_ha_at IS NULL')
    .get(id) as { n: number };
  assert.equal(unsent.n, 0);
  assert.ok(findHaSettings(id)?.last_error?.includes('atlandi'));
});

test('HA: kanal duzeyi hata (500) kuyrugu durdurur', async () => {
  getDb().prepare('UPDATE notifications SET sent_ha_at = datetime(\'now\') WHERE sent_ha_at IS NULL').run();
  await createUserAndLogin(server, 'chan');
  const id = userId('chan');
  for (const k of ['b1', 'b2']) {
    createNotification(id, { type: 'reminder', title: k, body: 'g', dedupeKey: `chan-${k}` });
  }
  setup(id, failPort);
  assert.equal(await dispatchHomeAssistantNotifications(), 0);
  const unsent = getDb()
    .prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND sent_ha_at IS NULL')
    .get(id) as { n: number };
  assert.equal(unsent.n, 2);
  assert.ok(findHaSettings(id)?.last_error?.includes('500'));
});

test('HA: bir kullanicida beklenmeyen hata digerini atlatmaz; decrypt mesaji kanala ozel', async () => {
  getDb().prepare('UPDATE notifications SET sent_ha_at = datetime(\'now\') WHERE sent_ha_at IS NULL').run();
  await createUserAndLogin(server, 'isobad');
  await createUserAndLogin(server, 'isogood');
  await createUserAndLogin(server, 'isodec');
  const bad = userId('isobad');
  const good = userId('isogood');
  const dec = userId('isodec');
  for (const [id, k] of [[bad, 'x-bad'], [good, 'x-good']] as const) {
    createNotification(id, { type: 'reminder', title: k, body: 'g', dedupeKey: k });
  }
  setup(bad, okPort);
  setup(good, okPort);
  setup(dec, okPort);
  getDb().prepare('UPDATE ha_settings SET token_encrypted = ? WHERE user_id = ?').run('bozuk', dec);
  getDb().exec(
    `CREATE TRIGGER t_ha_iso BEFORE UPDATE OF sent_ha_at ON notifications
     WHEN NEW.user_id = ${bad} BEGIN SELECT RAISE(ABORT, 'secret-token'); END`,
  );
  try {
    assert.equal(await dispatchHomeAssistantNotifications(), 1);
  } finally {
    getDb().exec('DROP TRIGGER IF EXISTS t_ha_iso');
  }
  const sentGood = getDb()
    .prepare('SELECT sent_ha_at AS s FROM notifications WHERE user_id = ?')
    .get(good) as { s: string | null };
  assert.ok(sentGood.s);
  assert.equal(findHaSettings(bad)?.last_error, 'Beklenmeyen gonderim hatasi');
  assert.equal(
    findHaSettings(dec)?.last_error,
    "Home Assistant token'i cozulemedi; ayarlardan yeniden girin",
  );
});
