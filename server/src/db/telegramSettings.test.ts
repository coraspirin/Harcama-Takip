import '../test/env.ts';
import { bootstrap, createUserAndLogin } from '../test/fixtures.ts';
import type { TestServer } from '../test/harness.ts';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { getDb } from './connection.ts';
import {
  deleteTelegramSettings,
  findTelegramSettings,
  listEnabledTelegramSettings,
  recordTelegramResult,
  saveTelegramSettings,
} from './telegramSettings.ts';
import { createNotification, listUnsentToTelegram, markSentToTelegram } from './notifications.ts';

let server: TestServer;

before(async () => {
  server = await bootstrap();
});

after(async () => {
  await server.close();
});

async function newUser(name: string): Promise<number> {
  await createUserAndLogin(server, name);
  return (getDb().prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number })
    .id;
}

const base = { botTokenEncrypted: 'enc-1', chatId: '123456' };
const SENTINEL = '2000-01-01 00:00:00';

test('migrasyon: telegram_settings tablosu ve notifications.sent_telegram_at kolonu var', () => {
  const db = getDb();
  const cols = (db.prepare('PRAGMA table_info(telegram_settings)').all() as { name: string }[]).map(
    (c) => c.name,
  );
  for (const c of ['user_id', 'bot_token_encrypted', 'chat_id', 'enabled', 'enabled_at', 'last_error', 'last_success_at']) {
    assert.ok(cols.includes(c), c);
  }
  const ncols = (db.prepare('PRAGMA table_info(notifications)').all() as { name: string }[]).map(
    (c) => c.name,
  );
  assert.ok(ncols.includes('sent_telegram_at'));
});

test('enabled_at: yeni+acik -> dolu', async () => {
  const id = await newUser('db_a1');
  saveTelegramSettings(id, { ...base, enabled: true });
  const row = findTelegramSettings(id)!;
  assert.equal(row.enabled, 1);
  assert.ok(row.enabled_at);
});

test('enabled_at: yeni+kapali -> NULL', async () => {
  const id = await newUser('db_a2');
  saveTelegramSettings(id, { ...base, enabled: false });
  const row = findTelegramSettings(id)!;
  assert.equal(row.enabled, 0);
  assert.equal(row.enabled_at, null);
});

test('enabled_at: aciksa korunur, kapaninca NULL, tekrar acilinca yeni deger', async () => {
  const id = await newUser('db_a3');
  saveTelegramSettings(id, { ...base, enabled: true });
  getDb().prepare('UPDATE telegram_settings SET enabled_at = ? WHERE user_id = ?').run(SENTINEL, id);

  saveTelegramSettings(id, { botTokenEncrypted: 'enc-2', chatId: base.chatId, enabled: true });
  let row = findTelegramSettings(id)!;
  assert.equal(row.enabled_at, SENTINEL, 'acikken tekrar kaydedince degismemeli');
  assert.equal(row.bot_token_encrypted, 'enc-2');
  assert.equal(row.chat_id, base.chatId);

  saveTelegramSettings(id, { ...base, enabled: false });
  row = findTelegramSettings(id)!;
  assert.equal(row.enabled, 0);
  assert.equal(row.enabled_at, null);

  saveTelegramSettings(id, { ...base, enabled: true });
  row = findTelegramSettings(id)!;
  assert.ok(row.enabled_at);
  assert.notEqual(row.enabled_at, SENTINEL);
});

test('enabled_at: acikken chat_id degisirse yenilenir, ayni chat ile korunur', async () => {
  const id = await newUser('db_chat');
  saveTelegramSettings(id, { ...base, enabled: true });
  getDb().prepare('UPDATE telegram_settings SET enabled_at = ? WHERE user_id = ?').run(SENTINEL, id);

  saveTelegramSettings(id, { botTokenEncrypted: 'enc-9', chatId: base.chatId, enabled: true });
  assert.equal(findTelegramSettings(id)!.enabled_at, SENTINEL, 'ayni chat: korunur');

  saveTelegramSettings(id, { ...base, chatId: '777777', enabled: true });
  const row = findTelegramSettings(id)!;
  assert.ok(row.enabled_at);
  assert.notEqual(row.enabled_at, SENTINEL, 'chat degisti: yenilenir');
  assert.equal(row.chat_id, '777777');
});

test('findTelegramSettings: kayit yoksa null', async () => {
  const id = await newUser('db_find');
  assert.equal(findTelegramSettings(id), null);
});

test('deleteTelegramSettings: var -> true, yok -> false, baska kullaniciyi etkilemez', async () => {
  const a = await newUser('db_del_a');
  const b = await newUser('db_del_b');
  saveTelegramSettings(a, { ...base, enabled: false });
  saveTelegramSettings(b, { ...base, enabled: false });
  assert.equal(deleteTelegramSettings(a), true);
  assert.equal(deleteTelegramSettings(a), false);
  assert.ok(findTelegramSettings(b));
});

test('recordTelegramResult: hata last_error yazar (success dokunulmaz); basari temizler ve last_success_at doldurur', async () => {
  const id = await newUser('db_rec');
  saveTelegramSettings(id, { ...base, enabled: true });
  recordTelegramResult(id, 'bir hata');
  let row = findTelegramSettings(id)!;
  assert.equal(row.last_error, 'bir hata');
  assert.equal(row.last_success_at, null);

  recordTelegramResult(id, null);
  row = findTelegramSettings(id)!;
  assert.equal(row.last_error, null);
  assert.ok(row.last_success_at);
});

test('listEnabledTelegramSettings: yalnizca acik olanlar', async () => {
  const on = await newUser('db_list_on');
  const off = await newUser('db_list_off');
  saveTelegramSettings(on, { ...base, enabled: true });
  saveTelegramSettings(off, { ...base, enabled: false });
  const ids = listEnabledTelegramSettings().map((r) => r.user_id);
  assert.ok(ids.includes(on));
  assert.ok(!ids.includes(off));
});

test('listUnsentToTelegram: since oncesi donmez, sonrasi doner; markSent sonrasi donmez', async () => {
  const id = await newUser('db_un1');
  const db = getDb();
  createNotification(id, { type: 'reminder', title: 'Eski', body: 'b', dedupeKey: 'tg-old' });
  createNotification(id, { type: 'reminder', title: 'Yeni', body: 'b', dedupeKey: 'tg-new' });
  const oldId = (db.prepare("SELECT id FROM notifications WHERE dedupe_key='tg-old' AND user_id=?").get(id) as { id: number }).id;
  const newId = (db.prepare("SELECT id FROM notifications WHERE dedupe_key='tg-new' AND user_id=?").get(id) as { id: number }).id;
  db.prepare('UPDATE notifications SET created_at = ? WHERE id = ?').run('2026-01-01 10:00:00', oldId);
  db.prepare('UPDATE notifications SET created_at = ? WHERE id = ?').run('2026-01-01 12:00:00', newId);

  let ids = listUnsentToTelegram(id, '2026-01-01 11:00:00').map((n) => n.id);
  assert.deepEqual(ids, [newId]);

  markSentToTelegram(newId);
  ids = listUnsentToTelegram(id, '2026-01-01 11:00:00').map((n) => n.id);
  assert.deepEqual(ids, []);
  const sent = db.prepare('SELECT sent_telegram_at FROM notifications WHERE id = ?').get(newId) as { sent_telegram_at: string | null };
  assert.ok(sent.sent_telegram_at);
  // HA kanali etkilenmez
  const ha = db.prepare('SELECT sent_ha_at FROM notifications WHERE id = ?').get(newId) as { sent_ha_at: string | null };
  assert.equal(ha.sent_ha_at, null);
});

test('listUnsentToTelegram: baska kullanicinin bildirimi donmez', async () => {
  const a = await newUser('db_un_a');
  const b = await newUser('db_un_b');
  createNotification(b, { type: 'reminder', title: 'B', body: 'b', dedupeKey: 'tg-b' });
  assert.deepEqual(listUnsentToTelegram(a, '2000-01-01 00:00:00'), []);
  assert.equal(listUnsentToTelegram(b, '2000-01-01 00:00:00').length, 1);
});
