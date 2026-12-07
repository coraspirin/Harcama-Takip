import '../test/env.ts';
import { bootstrap, createUserAndLogin } from '../test/fixtures.ts';
import type { TestServer } from '../test/harness.ts';
import test, { after, afterEach, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  dispatchHomeAssistantNotifications,
  dispatchTelegramNotifications,
  occurrenceDedupeKey,
  runDailyScan,
  shouldDispatchExternally,
} from './scheduler.ts';
import { encryptSecret } from './cryptoService.ts';
import { findHaSettings, saveHaSettings } from '../db/haSettings.ts';
import { findTelegramSettings, saveTelegramSettings } from '../db/telegramSettings.ts';
import { createNotification, listNotifications, type NotificationRow } from '../db/notifications.ts';
import { getDb } from '../db/connection.ts';

const TODAY = '2026-03-10';
const YESTERDAY = '2026-03-09';
const IN_3_DAYS = '2026-03-13';
const TOKEN = '123456789:' + 'B'.repeat(35);
const T0 = '2026-01-01 12:00:00';

let server: TestServer;
const realFetch = globalThis.fetch;
let tgBodies: Array<{ chat_id: string; text: string }> = [];
let haRequests: Array<{ url: string; body: string }> = [];

/** Kullanici yoluna (/<id>) gelen HA govdeleri. */
function haBodies(uid: number): string[] {
  return haRequests.filter((r) => r.url.startsWith(`/${uid}/`)).map((r) => r.body);
}
let haServer: http.Server;
let haPort = 0;

function userId(name: string): number {
  return (getDb().prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number }).id;
}

function row(overrides: Partial<NotificationRow>): NotificationRow {
  return {
    id: 1,
    user_id: 1,
    type: 'occurrence.due',
    title: 't',
    body: null,
    related_type: null,
    related_id: 1,
    due_date: TODAY,
    dedupe_key: `occurrence:1:due:${TODAY}`,
    read_at: null,
    sent_ha_at: null,
    sent_telegram_at: null,
    created_at: T0,
    ...overrides,
  };
}

/** Uc bildirim: 3 gun sonra due, bugun due, overdue. */
function seedThree(id: number, prefix: string): void {
  createNotification(id, {
    type: 'occurrence.due',
    title: `${prefix}-uc-gun`,
    dueDate: IN_3_DAYS,
    relatedId: Number(`${id}1`),
    dedupeKey: `occurrence:${id}1:due:${TODAY}`,
  });
  createNotification(id, {
    type: 'occurrence.due',
    title: `${prefix}-bugun`,
    dueDate: TODAY,
    relatedId: Number(`${id}2`),
    dedupeKey: `occurrence:${id}2:due:${TODAY}`,
  });
  createNotification(id, {
    type: 'occurrence.overdue',
    title: `${prefix}-gecikmis`,
    dueDate: YESTERDAY,
    relatedId: Number(`${id}3`),
    dedupeKey: `occurrence:${id}3:overdue:${TODAY}`,
  });
}

function sentCol(id: number, col: 'sent_ha_at' | 'sent_telegram_at'): Record<string, string | null> {
  const rows = getDb()
    .prepare(`SELECT title, ${col} AS s FROM notifications WHERE user_id = ?`)
    .all(id) as Array<{ title: string; s: string | null }>;
  return Object.fromEntries(rows.map((r) => [r.title, r.s]));
}

/** Yalnizca verilen kullanicinin onceki birikimini temizler. */
function clearBacklog(uid: number): void {
  getDb()
    .prepare(
      `UPDATE notifications SET sent_ha_at = datetime('now'), sent_telegram_at = datetime('now')
       WHERE user_id = ?`,
    )
    .run(uid);
}

async function setupHa(name: string): Promise<number> {
  await createUserAndLogin(server, name);
  const id = userId(name);
  saveHaSettings(id, {
    baseUrl: `http://127.0.0.1:${haPort}/${id}`,
    tokenEncrypted: encryptSecret('t'),
    notifyTarget: 'mobile_app_x',
    enabled: true,
  });
  return id;
}

async function setupTg(name: string): Promise<number> {
  await createUserAndLogin(server, name);
  const id = userId(name);
  saveTelegramSettings(id, {
    botTokenEncrypted: encryptSecret(TOKEN),
    chatId: String(1000 + id),
    enabled: true,
  });
  getDb().prepare('UPDATE telegram_settings SET enabled_at = ? WHERE user_id = ?').run(T0, id);
  return id;
}

before(async () => {
  server = await bootstrap();
  haServer = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      haRequests.push({ url: req.url ?? '', body: data });
      res.statusCode = 200;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => haServer.listen(0, '127.0.0.1', r));
  haPort = (haServer.address() as AddressInfo).port;

  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(server.url) || url.startsWith(`http://127.0.0.1:${haPort}`)) {
      return realFetch(input, init);
    }
    if (!url.startsWith('https://api.telegram.org/')) {
      throw new Error(`Beklenmeyen dis istek: ${url}`);
    }
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
      chat_id: string;
      text: string;
    };
    tgBodies.push({ chat_id: body.chat_id, text: body.text });
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
  });
});

afterEach(() => {
  tgBodies = [];
  haRequests = [];
});

after(async () => {
  mock.restoreAll();
  haServer.close();
  await server.close();
});

test('shouldDispatchExternally: bugun vadeli ve bugun uretilmis due -> true', () => {
  assert.equal(shouldDispatchExternally(row({}), TODAY), true);
});

test('shouldDispatchExternally: due_date gelecekte -> false', () => {
  assert.equal(shouldDispatchExternally(row({ due_date: IN_3_DAYS }), TODAY), false);
});

test('shouldDispatchExternally: due_date null -> false', () => {
  assert.equal(shouldDispatchExternally(row({ due_date: null }), TODAY), false);
});

test('shouldDispatchExternally: due_date bugun ama dedupe_key dunun tarihiyle bitiyor -> false', () => {
  assert.equal(
    shouldDispatchExternally(row({ dedupe_key: `occurrence:1:due:${YESTERDAY}` }), TODAY),
    false,
  );
});

test('shouldDispatchExternally: occurrence.overdue her zaman true', () => {
  assert.equal(
    shouldDispatchExternally(
      row({ type: 'occurrence.overdue', due_date: YESTERDAY, dedupe_key: `occurrence:1:overdue:${YESTERDAY}` }),
      TODAY,
    ),
    true,
  );
});

test('shouldDispatchExternally: diger tipler (reminder, budget, insight) true', () => {
  for (const type of ['reminder', 'budget.alert', 'insight.anomaly']) {
    assert.equal(
      shouldDispatchExternally(row({ type, due_date: null, dedupe_key: 'x' }), TODAY),
      true,
      type,
    );
  }
});

test('HA: yalniz bugun vadeli due ve overdue gider; geri sayim isaretlenir, last_error null', async () => {
  const id = await setupHa('f_ha');
  clearBacklog(id);
  seedThree(id, 'ha');

  await dispatchHomeAssistantNotifications(TODAY);
  assert.equal(haBodies(id).length, 2);
  const joined = haBodies(id).join('\n');
  assert.ok(joined.includes('ha-bugun'));
  assert.ok(joined.includes('ha-gecikmis'));
  assert.ok(!joined.includes('ha-uc-gun'), 'geri sayim HA ya gitmemeli');

  const marks = sentCol(id, 'sent_ha_at');
  assert.ok(marks['ha-uc-gun'], 'geri sayim gonderilmeden isaretlenmeli');
  assert.ok(marks['ha-bugun'] && marks['ha-gecikmis']);
  assert.equal(findHaSettings(id)!.last_error, null);

  haRequests = [];
  await dispatchHomeAssistantNotifications(TODAY);
  assert.equal(haBodies(id).length, 0, 'tekrar calisinca gonderilmez');
});

test('HA: dun uretilmis ama due_date bugun olan due gonderilmez, yalniz isaretlenir', async () => {
  const id = await setupHa('f_ha_stale');
  clearBacklog(id);
  createNotification(id, {
    type: 'occurrence.due',
    title: 'ha-eski',
    dueDate: TODAY,
    relatedId: Number(`${id}9`),
    dedupeKey: `occurrence:${id}9:due:${YESTERDAY}`,
  });

  await dispatchHomeAssistantNotifications(TODAY);
  assert.equal(haBodies(id).length, 0);
  assert.ok(sentCol(id, 'sent_ha_at')['ha-eski']);
  assert.equal(findHaSettings(id)!.last_error, null);
});

test('Telegram: yalniz bugun vadeli due ve overdue gider; geri sayim isaretlenir, last_error null', async () => {
  const id = await setupTg('f_tg');
  clearBacklog(id);
  seedThree(id, 'tg');
  // enabled_at oncesi uretilmis bir geri sayim da kuyruga girmez (created_at filtresi)
  createNotification(id, {
    type: 'occurrence.overdue',
    title: 'tg-eski-gecikmis',
    dueDate: YESTERDAY,
    relatedId: Number(`${id}4`),
    dedupeKey: `occurrence:${id}4:overdue:${YESTERDAY}`,
  });
  getDb()
    .prepare('UPDATE notifications SET created_at = ? WHERE user_id = ? AND title = ?')
    .run('2025-12-31 10:00:00', id, 'tg-eski-gecikmis');

  await dispatchTelegramNotifications(TODAY);
  const mine = tgBodies.filter((b) => b.chat_id === String(1000 + id));
  assert.equal(mine.length, 2);
  const text = mine.map((b) => b.text).join('\n');
  assert.ok(text.includes('tg-bugun'));
  assert.ok(text.includes('tg-gecikmis'));
  assert.ok(!text.includes('tg-uc-gun'));

  const marks = sentCol(id, 'sent_telegram_at');
  assert.ok(marks['tg-uc-gun']);
  assert.ok(marks['tg-bugun'] && marks['tg-gecikmis']);
  assert.equal(marks['tg-eski-gecikmis'], null, 'enabled_at oncesi dokunulmaz');
  const settings = findTelegramSettings(id)!;
  assert.equal(settings.last_error, null);

  tgBodies = [];
  await dispatchTelegramNotifications(TODAY);
  assert.equal(tgBodies.filter((b) => b.chat_id === String(1000 + id)).length, 0);
});

test('Telegram: dun uretilmis ama due_date bugun olan due gonderilmez, yalniz isaretlenir', async () => {
  const id = await setupTg('f_tg_stale');
  clearBacklog(id);
  createNotification(id, {
    type: 'occurrence.due',
    title: 'tg-eski',
    dueDate: TODAY,
    relatedId: Number(`${id}9`),
    dedupeKey: `occurrence:${id}9:due:${YESTERDAY}`,
  });

  await dispatchTelegramNotifications(TODAY);
  assert.equal(tgBodies.filter((b) => b.chat_id === String(1000 + id)).length, 0);
  assert.ok(sentCol(id, 'sent_telegram_at')['tg-eski']);
  assert.equal(findTelegramSettings(id)!.last_error, null);
});

test('occurrenceDedupeKey: bicim occurrence:<id>:<tur>:<gun>', () => {
  assert.equal(occurrenceDedupeKey(7, 'due', TODAY), 'occurrence:7:due:2026-03-10');
  assert.equal(occurrenceDedupeKey(7, 'overdue', TODAY), 'occurrence:7:overdue:2026-03-10');
  assert.equal(occurrenceDedupeKey(7, 'evening', TODAY), 'occurrence:7:evening:2026-03-10');
});

test('uygulama ici: runDailyScan 3 gun sonra vadeli kalem icin yine bildirim uretir', async () => {
  const client = await createUserAndLogin(server, 'f_scan');
  const id = userId('f_scan');
  const res = await client.post('/api/scheduled', {
    kind: 'bill',
    name: 'Filtre Faturasi',
    period: 'monthly',
    amountKurus: 5_000,
    startDate: IN_3_DAYS,
  });
  assert.equal(res.status, 201);

  runDailyScan(TODAY);

  const n = listNotifications(id).find((x) => x.title.includes('Filtre Faturasi'));
  assert.ok(n, 'uygulama ici bildirim uretilmeli');
  assert.equal(n.type, 'occurrence.due');
  assert.equal(n.due_date, IN_3_DAYS);
  assert.equal(n.dedupe_key, occurrenceDedupeKey(n.related_id!, 'due', TODAY));
  assert.ok(n.title.includes('3 gun sonra'));
  assert.equal(shouldDispatchExternally(n, TODAY), false, 'ama dis kanala gitmez');
});

test('round-trip: runDailyScan bugun vadeli kalem icin uretilen satir dis kanala uygundur', async () => {
  const client = await createUserAndLogin(server, 'f_roundtrip');
  const id = userId('f_roundtrip');
  const res = await client.post('/api/scheduled', {
    kind: 'bill',
    name: 'Roundtrip Faturasi',
    period: 'monthly',
    amountKurus: 5_000,
    startDate: TODAY,
  });
  assert.equal(res.status, 201);

  runDailyScan(TODAY);

  const n = listNotifications(id).find((x) => x.title.includes('Roundtrip Faturasi'));
  assert.ok(n);
  assert.equal(n.type, 'occurrence.due');
  assert.equal(n.due_date, TODAY);
  assert.equal(shouldDispatchExternally(n, TODAY), true);
});
