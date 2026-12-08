import '../test/env.ts';
import { bootstrap, createUserAndLogin } from '../test/fixtures.ts';
import type { TestServer } from '../test/harness.ts';
import test, { after, afterEach, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  dispatchTelegramNotifications,
  occurrenceDedupeKey,
  runDailyScan,
  runEveningReminderScan,
  runScheduledDispatch,
  runScheduledEvening,
  runScheduledScan,
  serialize,
  shouldDispatchExternally,
} from './scheduler.ts';
import { encryptSecret } from './cryptoService.ts';
import { saveTelegramSettings } from '../db/telegramSettings.ts';
import { getDb } from '../db/connection.ts';
import { getLastScan, setLastScan } from './scanStatus.ts';
import { createNotification, listNotifications } from '../db/notifications.ts';

const TODAY = '2026-03-10';
const YESTERDAY = '2026-03-09';
const TOMORROW = '2026-03-11';
const TOKEN = '123456789:' + 'B'.repeat(35);
const T0 = '2026-01-01 12:00:00';

let server: TestServer;
const realFetch = globalThis.fetch;
let tgBodies: Array<{ chat_id: string; text: string }> = [];

function userId(name: string): number {
  return (getDb().prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number }).id;
}

/**
 * Sabit tarihli vade kurar: kalem API ile olusur, otomatik uretilen vadeler
 * silinir ve tek bir vade istenen tarih/durumla eklenir (gercek bugune bagimsiz).
 */
async function seedOccurrence(
  client: Awaited<ReturnType<typeof createUserAndLogin>>,
  uid: number,
  name: string,
  dueDate: string,
  status: 'pending' | 'confirmed' | 'skipped' = 'pending',
  active = true,
): Promise<number> {
  const res = await client.post('/api/scheduled', {
    kind: 'bill',
    name,
    period: 'monthly',
    amountKurus: 5_000,
    startDate: dueDate,
  });
  assert.equal(res.status, 201);
  const db = getDb();
  const item = db
    .prepare('SELECT id FROM scheduled_items WHERE user_id = ? AND name = ?')
    .get(uid, name) as { id: number };
  db.prepare('DELETE FROM scheduled_occurrences WHERE scheduled_item_id = ?').run(item.id);
  const ins = db
    .prepare(
      `INSERT INTO scheduled_occurrences (user_id, scheduled_item_id, due_date, amount_kurus, status)
       VALUES (?, ?, ?, 5000, ?)`,
    )
    .run(uid, item.id, dueDate, status);
  if (!active) db.prepare('UPDATE scheduled_items SET active = 0 WHERE id = ?').run(item.id);
  return Number(ins.lastInsertRowid);
}

function mine(uid: number, type: string) {
  return listNotifications(uid).filter((n) => n.type === type);
}

before(async () => {
  server = await bootstrap();
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(server.url)) return realFetch(input, init);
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
});

after(async () => {
  mock.restoreAll();
  await server.close();
});

test('runDailyScan: 3 gun sonraki kalem icin uretilen satir shouldDispatchExternally false', async () => {
  const client = await createUserAndLogin(server, 'e_rt3');
  const id = userId('e_rt3');
  const occId = await seedOccurrence(client, id, 'Rt3 Faturasi', '2026-03-13');
  runDailyScan(TODAY);
  const n = mine(id, 'occurrence.due').find((x) => x.related_id === occId);
  assert.ok(n);
  assert.equal(n.dedupe_key, occurrenceDedupeKey(occId, 'due', TODAY));
  assert.equal(shouldDispatchExternally(n, TODAY), false);
});

test('runEveningReminderScan: bugun vadeli pending kalem icin 1 bildirim uretir', async () => {
  const client = await createUserAndLogin(server, 'e_basic');
  const id = userId('e_basic');
  const occId = await seedOccurrence(client, id, 'Aksam Faturasi', TODAY);

  const created = runEveningReminderScan(TODAY);
  assert.ok(created >= 1);

  const list = mine(id, 'occurrence.evening');
  assert.equal(list.length, 1);
  const n = list[0]!;
  assert.equal(n.title, 'Fatura bugun odenmedi: Aksam Faturasi');
  assert.equal(n.dedupe_key, occurrenceDedupeKey(occId, 'evening', TODAY));
  assert.equal(n.due_date, TODAY);
  assert.equal(n.related_id, occId);
  assert.equal(shouldDispatchExternally(n, TODAY), true);
});

test('runEveningReminderScan: odenmis (confirmed/skipped) veya pasif kalem icin bildirim yok', async () => {
  const client = await createUserAndLogin(server, 'e_paid');
  const id = userId('e_paid');
  await seedOccurrence(client, id, 'Odenmis Fatura', TODAY, 'confirmed');
  await seedOccurrence(client, id, 'Atlanmis Fatura', TODAY, 'skipped');
  await seedOccurrence(client, id, 'Pasif Fatura', TODAY, 'pending', false);

  runEveningReminderScan(TODAY);
  assert.equal(mine(id, 'occurrence.evening').length, 0);
});

test('runEveningReminderScan: gecikmis ve gelecekteki kalem icin bildirim yok', async () => {
  const client = await createUserAndLogin(server, 'e_range');
  const id = userId('e_range');
  await seedOccurrence(client, id, 'Gecikmis Fatura', YESTERDAY);
  await seedOccurrence(client, id, 'Yarin Fatura', TOMORROW);

  runEveningReminderScan(TODAY);
  assert.equal(mine(id, 'occurrence.evening').length, 0);
});

test('runEveningReminderScan: ayni gun ikinci cagri 0 doner (idempotent)', async () => {
  const client = await createUserAndLogin(server, 'e_idem');
  const id = userId('e_idem');
  await seedOccurrence(client, id, 'Idem Faturasi', TODAY);

  assert.ok(runEveningReminderScan(TODAY) >= 1);
  assert.equal(runEveningReminderScan(TODAY), 0);
  assert.equal(mine(id, 'occurrence.evening').length, 1);
});

test('runEveningReminderScan: sabahki occurrence.due ile cakismaz, iki ayri satir olur', async () => {
  const client = await createUserAndLogin(server, 'e_both');
  const id = userId('e_both');
  const occId = await seedOccurrence(client, id, 'Cift Faturasi', TODAY);

  runDailyScan(TODAY);
  runEveningReminderScan(TODAY);

  const due = mine(id, 'occurrence.due').filter((n) => n.related_id === occId);
  const evening = mine(id, 'occurrence.evening').filter((n) => n.related_id === occId);
  assert.equal(due.length, 1);
  assert.equal(evening.length, 1);
  assert.notEqual(due[0]!.id, evening[0]!.id);
  assert.notEqual(due[0]!.dedupe_key, evening[0]!.dedupe_key);
});

test('shouldDispatchExternally occurrence.evening: bugun true, dun false', () => {
  const base = {
    id: 1,
    user_id: 1,
    type: 'occurrence.evening',
    title: 't',
    body: null,
    related_type: 'occurrence',
    related_id: 1,
    due_date: TODAY as string | null,
    dedupe_key: occurrenceDedupeKey(1, 'evening', TODAY),
    read_at: null,
    sent_ha_at: null,
    sent_telegram_at: null,
    created_at: T0,
  };
  assert.equal(shouldDispatchExternally(base, TODAY), true);
  assert.equal(shouldDispatchExternally({ ...base, due_date: YESTERDAY }, TODAY), false);
});

test('uctan uca: aksam bildirimi Telegram a gider, ikinci dispatch tekrar gondermez', async () => {
  const client = await createUserAndLogin(server, 'e_e2e');
  const id = userId('e_e2e');
  getDb()
    .prepare(
      `UPDATE notifications SET sent_ha_at = datetime('now'), sent_telegram_at = datetime('now')
       WHERE user_id = ?`,
    )
    .run(id);
  saveTelegramSettings(id, {
    botTokenEncrypted: encryptSecret(TOKEN),
    chatId: String(1000 + id),
    enabled: true,
  });
  getDb().prepare('UPDATE telegram_settings SET enabled_at = ? WHERE user_id = ?').run(T0, id);
  await seedOccurrence(client, id, 'E2E Faturasi', TODAY);

  runEveningReminderScan(TODAY);
  await dispatchTelegramNotifications(TODAY);

  const msgs = tgBodies.filter((b) => b.chat_id === String(1000 + id));
  assert.equal(msgs.length, 1);
  assert.ok(msgs[0]!.text.includes('bugun odenmedi: E2E Faturasi'));

  tgBodies = [];
  await dispatchTelegramNotifications(TODAY);
  assert.equal(tgBodies.filter((b) => b.chat_id === String(1000 + id)).length, 0);
});

test('runScheduledDispatch: HA firlatsa da Telegram cagrilir, reject etmez, setLastScan degismez', async () => {
  const sentinel = { at: '2026-01-01T00:00:00.000Z', ok: true, durationMs: 1 };
  setLastScan(sentinel);
  const calls: string[] = [];
  await assert.doesNotReject(
    runScheduledDispatch({
      dispatchHa: () => {
        calls.push('ha');
        return Promise.reject(new Error('ha down'));
      },
      dispatchTelegram: () => {
        calls.push('tg');
        return Promise.resolve(0);
      },
    }),
  );
  assert.deepEqual(calls, ['ha', 'tg']);
  assert.deepEqual(getLastScan(), sentinel);
  setLastScan(null);
});

test('runScheduledDispatch: Telegram firlatsa da reject etmez; ikisi de firlatsa da', async () => {
  await assert.doesNotReject(
    runScheduledDispatch({
      dispatchHa: () => Promise.resolve(1),
      dispatchTelegram: () => {
        return Promise.reject(new Error('tg down'));
      },
    }),
  );
  await assert.doesNotReject(
    runScheduledDispatch({
      dispatchHa: () => {
        return Promise.reject(new Error('a'));
      },
      dispatchTelegram: () => {
        return Promise.reject(new Error('b'));
      },
    }),
  );
});

test('runScheduledEvening: eveningScan firlatsa da iki dispatch cagrilir', async () => {
  const calls: string[] = [];
  await assert.doesNotReject(
    runScheduledEvening({
      eveningScan: () => {
        calls.push('scan');
        throw new Error('scan fail');
      },
      dispatchHa: () => {
        calls.push('ha');
        return Promise.resolve(0);
      },
      dispatchTelegram: () => {
        calls.push('tg');
        return Promise.resolve(0);
      },
    }),
  );
  assert.deepEqual(calls, ['scan', 'ha', 'tg']);
});

test('runScheduledEvening: sira scan -> HA -> Telegram, ayni today, HA hatasi Telegram i engellemez', async () => {
  const calls: string[] = [];
  const days: string[] = [];
  await assert.doesNotReject(
    runScheduledEvening({
      eveningScan: (d) => {
        calls.push('scan');
        days.push(d);
        return 0;
      },
      dispatchHa: (d) => {
        calls.push('ha');
        days.push(d);
        return Promise.reject(new Error('ha down'));
      },
      dispatchTelegram: (d) => {
        calls.push('tg');
        days.push(d);
        return Promise.resolve(0);
      },
    }),
  );
  assert.deepEqual(calls, ['scan', 'ha', 'tg']);
  assert.equal(new Set(days).size, 1);
});

test('runScheduledScan: scan, dispatchHa ve dispatchTelegram ayni today ile cagrilir', async () => {
  const days: string[] = [];
  await runScheduledScan({
    today: TODAY,
    scan: (d) => {
      days.push(d);
      return {
        notificationsCreated: 0,
        billOccurrencesCreated: 0,
        autoConfirmed: 0,
        insights: { budgetAlerts: 0, anomalyAlerts: 0, closingAlerts: 0 },
      };
    },
    purgeTokens: () => 0,
    dispatchHa: (d) => {
      days.push(d);
      return Promise.resolve(0);
    },
    dispatchTelegram: (d) => {
      days.push(d);
      return Promise.resolve(0);
    },
  });
  assert.equal(days.length, 3);
  assert.equal(new Set(days).size, 1);
  assert.match(days[0]!, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(days[0], TODAY);
  assert.equal(getLastScan()?.ok, true);
});

test('dun vadeli occurrence.evening dispatch te HTTP ye gitmeden isaretlenir', async () => {
  const client = await createUserAndLogin(server, 'e_stale');
  const id = userId('e_stale');
  getDb().prepare('DELETE FROM notifications WHERE user_id = ?').run(id);
  saveTelegramSettings(id, {
    botTokenEncrypted: encryptSecret(TOKEN),
    chatId: String(1000 + id),
    enabled: true,
  });
  getDb().prepare('UPDATE telegram_settings SET enabled_at = ? WHERE user_id = ?').run(T0, id);
  void client;
  createNotification(id, {
    type: 'occurrence.evening',
    title: 'eski-aksam',
    dueDate: YESTERDAY,
    relatedId: Number(`${id}7`),
    dedupeKey: occurrenceDedupeKey(Number(`${id}7`), 'evening', YESTERDAY),
  });

  await dispatchTelegramNotifications(TODAY);

  assert.equal(tgBodies.filter((b) => b.chat_id === String(1000 + id)).length, 0);
  const marked = getDb()
    .prepare('SELECT sent_telegram_at AS s FROM notifications WHERE user_id = ?')
    .get(id) as { s: string | null };
  assert.ok(marked.s, 'gonderilmeden gonderildi isaretlenmeli');
});

test('serialize: ikinci cagri birincisi bitmeden baslamaz; hata zinciri kilitlemez', async () => {
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));

  const first = serialize(async () => {
    events.push('1:start');
    await gate;
    events.push('1:end');
    throw new Error('ilk hata');
  });
  const second = serialize(() => {
    events.push('2:start');
    return Promise.resolve('ok');
  });

  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, ['1:start'], 'ikinci henuz baslamamali');

  release();
  await assert.rejects(first, /ilk hata/);
  assert.equal(await second, 'ok');
  assert.deepEqual(events, ['1:start', '1:end', '2:start']);
});
