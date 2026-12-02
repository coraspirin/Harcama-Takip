import '../test/env.ts';
import { bootstrap, createUserAndLogin } from '../test/fixtures.ts';
import type { TestServer } from '../test/harness.ts';
import test, { after, afterEach, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import { dispatchTelegramNotifications, runScheduledScan, type ScanResult } from './scheduler.ts';
import { encryptSecret } from './cryptoService.ts';
import { findTelegramSettings, saveTelegramSettings } from '../db/telegramSettings.ts';
import { createNotification } from '../db/notifications.ts';
import { getDb } from '../db/connection.ts';
import { logger } from '../lib/logger.ts';
import { getLastScan, setLastScan } from './scanStatus.ts';

const TOKEN = '123456789:' + 'A'.repeat(35);
const T0 = '2026-01-01 12:00:00';

let server: TestServer;
const realFetch = globalThis.fetch;
let tgBodies: Array<{ url: string; chat_id: string; text: string }> = [];
let tgHandler: (chatId: string) => Response = () => ok();

function ok(): Response {
  return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
}

function userId(name: string): number {
  return (getDb().prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number }).id;
}

/** Kullaniciyi kurar; enabled_at sabitlenir, bildirimler created_at ile eklenir. */
async function setup(
  name: string,
  opts: { enabled: boolean; notifs: Array<{ key: string; createdAt: string }> },
): Promise<number> {
  await createUserAndLogin(server, name);
  const id = userId(name);
  saveTelegramSettings(id, {
    botTokenEncrypted: encryptSecret(TOKEN),
    chatId: String(1000 + id),
    enabled: opts.enabled,
  });
  if (opts.enabled) {
    getDb().prepare('UPDATE telegram_settings SET enabled_at = ? WHERE user_id = ?').run(T0, id);
  }
  for (const n of opts.notifs) {
    createNotification(id, { type: 'reminder', title: `T-${n.key}`, body: 'govde', dedupeKey: n.key });
    getDb()
      .prepare('UPDATE notifications SET created_at = ? WHERE user_id = ? AND dedupe_key = ?')
      .run(n.createdAt, id, n.key);
  }
  return id;
}

/** Onceki testlerden kalan gonderilmemis bildirimler sayaclari bozmasin. */
function clearBacklog(): void {
  getDb()
    .prepare("UPDATE notifications SET sent_telegram_at = datetime('now') WHERE sent_telegram_at IS NULL")
    .run();
}

function sentAt(id: number, key: string): string | null {
  return (
    getDb()
      .prepare('SELECT sent_telegram_at AS s FROM notifications WHERE user_id = ? AND dedupe_key = ?')
      .get(id, key) as { s: string | null }
  ).s;
}

before(async () => {
  server = await bootstrap();
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(server.url)) return realFetch(input, init);
    if (!url.startsWith('https://api.telegram.org/')) {
      throw new Error(`Beklenmeyen dis istek: ${url}`);
    }
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { chat_id: string; text: string };
    tgBodies.push({ url, chat_id: body.chat_id, text: body.text });
    return tgHandler(body.chat_id);
  });
});

afterEach(() => {
  tgBodies = [];
  tgHandler = () => ok();
});

after(async () => {
  mock.restoreAll();
  await server.close();
});

test('dispatch: yalniz enabled_at sonrasi bildirimler gider ve isaretlenir; ikinci cagrida tekrar gitmez', async () => {
  const id = await setup('s_ok', {
    enabled: true,
    notifs: [
      { key: 'eski', createdAt: '2026-01-01 11:00:00' },
      { key: 'yeni1', createdAt: '2026-01-01 12:30:00' },
      { key: 'yeni2', createdAt: '2026-01-01 13:00:00' },
    ],
  });
  getDb().prepare('UPDATE telegram_settings SET last_error = ? WHERE user_id = ?').run('eski hata', id);

  const sent = await dispatchTelegramNotifications();
  assert.equal(sent, 2);
  assert.equal(tgBodies.length, 2);
  assert.ok(tgBodies.every((b) => b.chat_id === String(1000 + id)));
  assert.ok(tgBodies[0]!.text.includes('T-yeni1'));
  assert.ok(sentAt(id, 'yeni1'));
  assert.ok(sentAt(id, 'yeni2'));
  assert.equal(sentAt(id, 'eski'), null, 'enabled_at oncesi gonderilmemeli');

  const row = findTelegramSettings(id)!;
  assert.equal(row.last_error, null, 'basarida last_error temizlenir');
  assert.ok(row.last_success_at);

  tgBodies = [];
  assert.equal(await dispatchTelegramNotifications(), 0);
  assert.equal(tgBodies.length, 0);
});

test('dispatch: kapali kullaniciya gonderilmez', async () => {
  const id = await setup('s_off', {
    enabled: false,
    notifs: [{ key: 'k1', createdAt: '2026-06-01 12:00:00' }],
  });
  assert.equal(await dispatchTelegramNotifications(), 0);
  assert.ok(!tgBodies.some((b) => b.chat_id === String(1000 + id)));
  assert.equal(sentAt(id, 'k1'), null);
});

test('dispatch: hata olunca o kullanici icin durur, last_error yazilir (token yok); sonraki basarida temizlenir', async () => {
  const id = await setup('s_fail', {
    enabled: true,
    notifs: [
      { key: 'f1', createdAt: '2026-01-02 10:00:00' },
      { key: 'f2', createdAt: '2026-01-02 11:00:00' },
    ],
  });
  const other = await setup('s_other', {
    enabled: true,
    notifs: [{ key: 'o1', createdAt: '2026-01-02 10:00:00' }],
  });

  tgHandler = (chat) =>
    chat === String(1000 + id)
      ? new Response(JSON.stringify({ ok: false, description: `Forbidden ${TOKEN}` }), {
          status: 403,
        })
      : ok();

  const sent = await dispatchTelegramNotifications();
  assert.equal(sent, 1, 'yalnizca diger kullanici');
  assert.equal(
    tgBodies.filter((b) => b.chat_id === String(1000 + id)).length,
    1,
    'ilk hatada durur',
  );
  assert.equal(sentAt(id, 'f1'), null);
  assert.equal(sentAt(id, 'f2'), null);
  assert.ok(sentAt(other, 'o1'), 'baska kullanici etkilenmez');

  const row = findTelegramSettings(id)!;
  assert.ok(row.last_error && row.last_error.length > 0);
  assert.ok(!row.last_error.includes('A'.repeat(35)), 'last_error token icermemeli');
  assert.equal(row.last_success_at, null);
  assert.equal(findTelegramSettings(other)!.last_error, null);

  tgHandler = () => ok();
  tgBodies = [];
  const sent2 = await dispatchTelegramNotifications();
  assert.equal(sent2, 2);
  const row2 = findTelegramSettings(id)!;
  assert.equal(row2.last_error, null);
  assert.ok(row2.last_success_at);
  assert.ok(sentAt(id, 'f1') && sentAt(id, 'f2'));
});

test('dispatch: ag hatasi (token iceren Error) last_error a sizmaz', async () => {
  const id = await setup('s_net', {
    enabled: true,
    notifs: [{ key: 'n1', createdAt: '2026-01-03 10:00:00' }],
  });
  tgHandler = () => {
    throw new Error(`fetch failed https://api.telegram.org/bot${TOKEN}/sendMessage`);
  };
  assert.equal(await dispatchTelegramNotifications(), 0);
  const row = findTelegramSettings(id)!;
  assert.ok(row.last_error);
  assert.ok(!row.last_error.includes(TOKEN));
  assert.ok(!row.last_error.includes('A'.repeat(35)));
  assert.equal(sentAt(id, 'n1'), null);
});

test('dispatch: cozulemeyen (bozuk sifreli) token last_error yazar ve firlatmaz', async () => {
  const id = await setup('s_bad', {
    enabled: true,
    notifs: [{ key: 'b1', createdAt: '2026-01-04 10:00:00' }],
  });
  getDb()
    .prepare('UPDATE telegram_settings SET bot_token_encrypted = ? WHERE user_id = ?')
    .run('bozuk', id);
  await assert.doesNotReject(dispatchTelegramNotifications());
  assert.ok(findTelegramSettings(id)!.last_error);
});

test('dispatch: TELEGRAM_BAD_REQUEST kalici -> mesaj atlanir, siradakiler gider, last_error dolu kalir', async () => {
  clearBacklog();
  const id = await setup('s_perm', {
    enabled: true,
    notifs: [
      { key: 'p1', createdAt: '2026-01-05 10:00:00' },
      { key: 'p2', createdAt: '2026-01-05 11:00:00' },
      { key: 'p3', createdAt: '2026-01-05 12:00:00' },
    ],
  });
  // Yalnizca ikinci mesaj reddedilir (govde push edildikten sonra cagrilir)
  tgHandler = () =>
    tgBodies.length === 2
      ? new Response(JSON.stringify({ ok: false, description: 'Bad Request: message is too long' }), {
          status: 400,
        })
      : ok();

  const sent = await dispatchTelegramNotifications();
  assert.equal(sent, 2);
  assert.equal(tgBodies.length, 3, 'uc mesaj da denendi');
  assert.ok(sentAt(id, 'p1') && sentAt(id, 'p2') && sentAt(id, 'p3'), 'reddedilen de isaretlenir');

  const row = findTelegramSettings(id)!;
  assert.ok(row.last_error?.includes('atlandi'), 'atlanan mesaj kullaniciya gorunur');

  tgBodies = [];
  assert.equal(await dispatchTelegramNotifications(), 0, 'tekrar denenmez');
  assert.equal(tgBodies.length, 0);
});

test('dispatch: kanal duzeyi hata (401) kuyrugu durdurur, bildirim isaretlenmez', async () => {
  clearBacklog();
  const id = await setup('s_chan', {
    enabled: true,
    notifs: [
      { key: 'c1', createdAt: '2026-01-06 10:00:00' },
      { key: 'c2', createdAt: '2026-01-06 11:00:00' },
    ],
  });
  tgHandler = () => new Response(JSON.stringify({ ok: false, description: 'Unauthorized' }), { status: 401 });
  assert.equal(await dispatchTelegramNotifications(), 0);
  assert.equal(tgBodies.filter((b) => b.chat_id === String(1000 + id)).length, 1);
  assert.equal(sentAt(id, 'c1'), null);
  assert.equal(sentAt(id, 'c2'), null);
  assert.ok(findTelegramSettings(id)!.last_error);
});

test('dispatch: bir kullanicida beklenmeyen hata digerini atlatmaz; last_error sabit metin', async () => {
  clearBacklog();
  const bad = await setup('s_iso_bad', {
    enabled: true,
    notifs: [{ key: 'i1', createdAt: '2026-01-07 10:00:00' }],
  });
  const good = await setup('s_iso_good', {
    enabled: true,
    notifs: [{ key: 'i2', createdAt: '2026-01-07 10:00:00' }],
  });
  // Beklenmeyen hata: bad kullanicisinin isaretlenmesi DB duzeyinde patlar.
  getDb().exec(
    `CREATE TRIGGER IF NOT EXISTS t_iso_fail BEFORE UPDATE OF sent_telegram_at ON notifications
     WHEN NEW.user_id = ${bad} BEGIN SELECT RAISE(ABORT, 'bot${TOKEN}'); END`,
  );
  try {
    await assert.doesNotReject(dispatchTelegramNotifications());
  } finally {
    getDb().exec('DROP TRIGGER IF EXISTS t_iso_fail');
  }
  assert.ok(sentAt(good, 'i2'), 'diger kullanici etkilenmez');
  assert.equal(sentAt(bad, 'i1'), null);
  const row = findTelegramSettings(bad)!;
  assert.equal(row.last_error, 'Beklenmeyen gonderim hatasi');
  assert.ok(!row.last_error.includes(TOKEN));
});

test('dispatch: 4096 karakterden uzun metin kirpilir', async () => {
  clearBacklog();
  const id = await setup('s_long', {
    enabled: true,
    notifs: [{ key: 'l1', createdAt: '2026-01-08 10:00:00' }],
  });
  getDb()
    .prepare('UPDATE notifications SET body = ? WHERE user_id = ? AND dedupe_key = ?')
    .run('x'.repeat(5000), id, 'l1');
  assert.equal(await dispatchTelegramNotifications(), 1);
  const msg = tgBodies.find((b) => b.chat_id === String(1000 + id))!;
  assert.equal(msg.text.length, 4096);
  assert.ok(msg.text.endsWith('…'));
});

test('dispatch: decrypt hatasi Telegram a ozel mesaj yazar', async () => {
  clearBacklog();
  const id = await setup('s_dec', {
    enabled: true,
    notifs: [{ key: 'd1', createdAt: '2026-01-09 10:00:00' }],
  });
  getDb().prepare('UPDATE telegram_settings SET bot_token_encrypted = ? WHERE user_id = ?').run('bozuk', id);
  await dispatchTelegramNotifications();
  assert.equal(
    findTelegramSettings(id)!.last_error,
    "Telegram bot token'i cozulemedi; ayarlardan yeniden girin",
  );
});

// --- runScheduledScan ---

const scanResult: ScanResult = {
  notificationsCreated: 0,
  billOccurrencesCreated: 0,
  autoConfirmed: 0,
  insights: { budgetAlerts: 0, anomalyAlerts: 0, closingAlerts: 0 },
};

type Fields = Record<string, unknown>;

test('runScheduledScan: dispatchTelegram firlatsa da dispatchHa cagrilir, tarama ok kalir', async () => {
  const info = mock.method(logger, 'info');
  const warn = mock.method(logger, 'warn');
  let haCalled = 0;
  await runScheduledScan({
    scan: () => scanResult,
    purgeTokens: () => 0,
    dispatchHa: () => {
      haCalled++;
      return Promise.resolve(3);
    },
    dispatchTelegram: () => Promise.reject(new Error(`bot${TOKEN}`)),
  });
  assert.equal(haCalled, 1);
  assert.equal(getLastScan()?.ok, true);
  const [fields] = info.mock.calls[0]?.arguments as unknown as [Fields];
  assert.equal(fields.haSent, 3);
  assert.equal(fields.haError, false);
  assert.equal(fields.telegramError, true);
  assert.equal(fields.telegramSent, 0);
  assert.equal(warn.mock.callCount(), 1);
  assert.ok(!JSON.stringify(warn.mock.calls[0]!.arguments).includes(TOKEN), 'log token icermemeli');
  info.mock.restore();
  warn.mock.restore();
  setLastScan(null);
});

test('runScheduledScan: dispatchHa firlatsa da dispatchTelegram cagrilir, tarama ok kalir', async () => {
  const info = mock.method(logger, 'info');
  const warn = mock.method(logger, 'warn');
  let tgCalled = 0;
  await runScheduledScan({
    scan: () => scanResult,
    purgeTokens: () => 0,
    dispatchHa: () => Promise.reject(new Error('HA kapali')),
    dispatchTelegram: () => {
      tgCalled++;
      return Promise.resolve(4);
    },
  });
  assert.equal(tgCalled, 1);
  assert.equal(getLastScan()?.ok, true);
  const [fields] = info.mock.calls[0]?.arguments as unknown as [Fields];
  assert.equal(fields.haError, true);
  assert.equal(fields.telegramSent, 4);
  assert.equal(fields.telegramError, false);
  info.mock.restore();
  warn.mock.restore();
  setLastScan(null);
});
