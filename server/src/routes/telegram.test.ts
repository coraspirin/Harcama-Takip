import '../test/env.ts';
import { bootstrap, createUserAndLogin } from '../test/fixtures.ts';
import type { TestServer } from '../test/harness.ts';
import test, { after, afterEach, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import { getDb } from '../db/connection.ts';
import { findTelegramSettings } from '../db/telegramSettings.ts';

const TOKEN = '123456789:' + 'A'.repeat(35);
const TOKEN2 = '987654321:' + 'B'.repeat(35);
const P = '/api/settings/telegram';

type Err = { error: { code: string; message: string } };
type Settings = {
  settings: {
    botTokenPreview: string;
    chatId: string;
    enabled: boolean;
    lastError: string | null;
    lastSuccessAt: string | null;
  } | null;
};

let server: TestServer;
const realFetch = globalThis.fetch;
type TgCall = { url: string; body: string | undefined };
let tgCalls: TgCall[] = [];
type TgHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;
let tgHandler: TgHandler = () => json(200, { ok: true, result: { username: 'x_bot' } });

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

function userId(name: string): number {
  return (getDb().prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number }).id;
}

before(async () => {
  server = await bootstrap();
  // Yalnizca api.telegram.org istekleri yakalanir; test istemcisi (127.0.0.1) gecer.
  // Telegram'a hicbir zaman gercek istek gitmez.
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(server.url)) return realFetch(input, init);
    if (!url.startsWith('https://api.telegram.org/')) {
      throw new Error(`Beklenmeyen dis istek: ${url}`);
    }
    tgCalls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
    return tgHandler(url, init);
  });
});

afterEach(() => {
  tgCalls = [];
  tgHandler = () => json(200, { ok: true, result: { username: 'x_bot' } });
});

after(async () => {
  mock.restoreAll();
  await server.close();
});

test('yetkisiz istek: tum uclar 401', async () => {
  const c = server.newClient();
  assert.equal((await c.get(P)).status, 401);
  assert.equal((await c.put(P, { botToken: TOKEN, chatId: '1', enabled: false })).status, 401);
  assert.equal((await c.post(`${P}/test`, { botToken: TOKEN })).status, 401);
  assert.equal((await c.delete(P)).status, 401);
  assert.equal(tgCalls.length, 0);
});

test('GET: kayit yokken settings null', async () => {
  const c = await createUserAndLogin(server, 'tg_get0');
  const r = await c.get<Settings>(P);
  assert.equal(r.status, 200);
  assert.equal(r.body.settings, null);
});

test('PUT + GET: token asla donmez, preview maskeli, DB de sifreli', async () => {
  const c = await createUserAndLogin(server, 'tg_put1');
  const put = await c.put(P, { botToken: TOKEN, chatId: '123456', enabled: true });
  assert.equal(put.status, 200);

  const get = await c.get<Settings>(P);
  assert.equal(get.status, 200);
  const raw = JSON.stringify(get.body);
  assert.ok(!raw.includes(TOKEN), 'duz token yanitta gecmemeli');
  assert.ok(!raw.includes('A'.repeat(35)), 'token govdesi yanitta gecmemeli');
  assert.equal(get.body.settings?.chatId, '123456');
  assert.equal(get.body.settings?.enabled, true);
  const preview = get.body.settings?.botTokenPreview ?? '';
  assert.ok(preview.length > 0);
  assert.notEqual(preview, TOKEN);

  const row = findTelegramSettings(userId('tg_put1'));
  assert.ok(row);
  assert.notEqual(row.bot_token_encrypted, TOKEN);
  assert.ok(!row.bot_token_encrypted.includes(TOKEN));
  assert.ok(!row.bot_token_encrypted.includes('A'.repeat(35)));
  assert.equal(tgCalls.length, 0, 'PUT Telegram a istek atmaz');
});

test('PUT: ilk kayitta token zorunlu', async () => {
  const c = await createUserAndLogin(server, 'tg_put2');
  const r = await c.put<Err>(P, { chatId: '123456', enabled: false });
  assert.equal(r.status, 400);
  assert.match(r.body.error.message, /token/i);
  assert.equal(findTelegramSettings(userId('tg_put2')), null);

  const empty = await c.put<Err>(P, { botToken: '   ', chatId: '123456', enabled: false });
  assert.equal(empty.status, 400);
});

test('PUT: token bos iken mevcut korunur, yeni token ile degisir', async () => {
  const c = await createUserAndLogin(server, 'tg_put3');
  await c.put(P, { botToken: TOKEN, chatId: '111111', enabled: false });
  const before = findTelegramSettings(userId('tg_put3'))!.bot_token_encrypted;

  const keep = await c.put(P, { chatId: '222222', enabled: false });
  assert.equal(keep.status, 200);
  const kept = findTelegramSettings(userId('tg_put3'))!;
  assert.equal(kept.bot_token_encrypted, before);
  assert.equal(kept.chat_id, '222222');

  const empty = await c.put(P, { botToken: '', chatId: '222222', enabled: false });
  assert.equal(empty.status, 200);
  assert.equal(findTelegramSettings(userId('tg_put3'))!.bot_token_encrypted, before);

  const change = await c.put(P, { botToken: TOKEN2, chatId: '222222', enabled: false });
  assert.equal(change.status, 200);
  assert.notEqual(findTelegramSettings(userId('tg_put3'))!.bot_token_encrypted, before);
});

test('PUT: gecersiz token formati -> 400, kayit olusmaz', async () => {
  const c = await createUserAndLogin(server, 'tg_put4');
  for (const bad of ['abc', '123:short', 'x'.repeat(40), `123456789:${'A'.repeat(35)}/../x`]) {
    const r = await c.put<Err>(P, { botToken: bad, chatId: '123456', enabled: false });
    assert.equal(r.status, 400, bad);
  }
  const r = await c.put<Err>(P, { botToken: 'abc', chatId: '123456', enabled: false });
  assert.match(r.body.error.message, /token formati/i);
  assert.equal(findTelegramSettings(userId('tg_put4')), null);
});

test('PUT: gecersiz chatId 400; -100... ve @kanal_adi kabul', async () => {
  const c = await createUserAndLogin(server, 'tg_put5');
  for (const bad of ['abc', '12a', '', '@ab', '1 2', '--5', '@kanal adi']) {
    const r = await c.put<Err>(P, { botToken: TOKEN, chatId: bad, enabled: false });
    assert.equal(r.status, 400, `chatId=${JSON.stringify(bad)}`);
  }
  assert.equal(findTelegramSettings(userId('tg_put5')), null);

  const grp = await c.put(P, { botToken: TOKEN, chatId: '-1001234567890', enabled: false });
  assert.equal(grp.status, 200);
  assert.equal(findTelegramSettings(userId('tg_put5'))!.chat_id, '-1001234567890');

  const ch = await c.put(P, { chatId: '@kanal_adi', enabled: false });
  assert.equal(ch.status, 200);
  assert.equal(findTelegramSettings(userId('tg_put5'))!.chat_id, '@kanal_adi');
});

type DetailErr = { error: { code: string; details?: Array<{ path: string; message: string }> } };

test('PUT: yeni token + chatId = botun kendi ID si -> 400 VALIDATION_ERROR, kayit olusmaz', async () => {
  const c = await createUserAndLogin(server, 'tg_self1');
  const r = await c.put<DetailErr>(P, { botToken: TOKEN, chatId: '123456789', enabled: false });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'VALIDATION_ERROR');
  assert.equal(r.body.error.details?.[0]?.path, 'chatId');
  assert.equal(findTelegramSettings(userId('tg_self1')), null);
});

test('PUT: token bos, kayitli token in bot id si = chatId -> 400', async () => {
  const c = await createUserAndLogin(server, 'tg_self2');
  await c.put(P, { botToken: TOKEN, chatId: '111111', enabled: false });
  const r = await c.put<DetailErr>(P, { chatId: '123456789', enabled: false });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'VALIDATION_ERROR');
  assert.equal(r.body.error.details?.[0]?.path, 'chatId');
  assert.equal(findTelegramSettings(userId('tg_self2'))!.chat_id, '111111');
});

test('PUT/POST /test: negatif grup id (-botId) ve farkli id kabul edilir', async () => {
  const c = await createUserAndLogin(server, 'tg_self3');
  assert.equal((await c.put(P, { botToken: TOKEN, chatId: '-123456789', enabled: false })).status, 200);
  assert.equal((await c.put(P, { botToken: TOKEN, chatId: '555555', enabled: false })).status, 200);
  const t = await c.post(`${P}/test`, { botToken: TOKEN, chatId: '-123456789' });
  assert.equal(t.status, 200);
});

test('POST /test: chatId = botun kendi ID si -> 400 ve Telegram a istek gitmez', async () => {
  const c = await createUserAndLogin(server, 'tg_self4');
  const r = await c.post<DetailErr>(`${P}/test`, { botToken: TOKEN, chatId: '123456789' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'VALIDATION_ERROR');
  assert.equal(r.body.error.details?.[0]?.path, 'chatId');
  assert.equal(tgCalls.length, 0);
});

test('POST /test: 403 mesaji yonlendirici metin icerir, token icermez', async () => {
  const c = await createUserAndLogin(server, 'tg_403');
  tgHandler = () =>
    json(403, { ok: false, error_code: 403, description: `Forbidden ${TOKEN}` });
  const r = await c.post<Err>(`${P}/test`, { botToken: TOKEN, chatId: '123456' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'TELEGRAM_FORBIDDEN');
  assert.equal(
    r.body.error.message,
    "Bot bu sohbete mesaj gonderemiyor. Botu Telegram'da /start ile baslattiginizdan ve Chat ID'nin size ait oldugundan emin olun.",
  );
  assert.ok(!JSON.stringify(r.body).includes('A'.repeat(35)));
});

test('PUT: enabled_at yalnizca kapali->acik gecisinde ayarlanir', async () => {
  const c = await createUserAndLogin(server, 'tg_put6');
  const id = userId('tg_put6');
  await c.put(P, { botToken: TOKEN, chatId: '123456', enabled: true });
  assert.ok(findTelegramSettings(id)!.enabled_at);
  await c.put(P, { chatId: '123456', enabled: false });
  assert.equal(findTelegramSettings(id)!.enabled_at, null);
});

test('POST /test: kayit ve token yok -> 400', async () => {
  const c = await createUserAndLogin(server, 'tg_test0');
  const r = await c.post<Err>(`${P}/test`, {});
  assert.equal(r.status, 400);
  assert.match(r.body.error.message, /token/i);
  assert.equal(tgCalls.length, 0);
});

test('POST /test: gecersiz token formati -> 400, istek gitmez', async () => {
  const c = await createUserAndLogin(server, 'tg_test1');
  const r = await c.post<Err>(`${P}/test`, { botToken: 'abc' });
  assert.equal(r.status, 400);
  assert.match(r.body.error.message, /token formati/i);
  assert.equal(tgCalls.length, 0);
});

test('POST /test: gecersiz chatId -> 400', async () => {
  const c = await createUserAndLogin(server, 'tg_test2');
  const r = await c.post<Err>(`${P}/test`, { botToken: TOKEN, chatId: 'abc' });
  assert.equal(r.status, 400);
  assert.equal(tgCalls.length, 0);
});

test('POST /test: chatId yokken yalnizca getMe, testMessageSent=false', async () => {
  const c = await createUserAndLogin(server, 'tg_test3');
  const r = await c.post<{ botUsername: string; testMessageSent: boolean }>(`${P}/test`, {
    botToken: TOKEN,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.botUsername, 'x_bot');
  assert.equal(r.body.testMessageSent, false);
  assert.equal(tgCalls.length, 1);
  assert.ok(tgCalls[0]!.url.endsWith('/getMe'));
  assert.ok(!tgCalls.some((x) => x.url.endsWith('/sendMessage')));
});

test('POST /test: chatId varken sendMessage cagrilir; govde chat_id ve text icerir; host api.telegram.org', async () => {
  const c = await createUserAndLogin(server, 'tg_test4');
  const r = await c.post<{ botUsername: string; testMessageSent: boolean }>(`${P}/test`, {
    botToken: TOKEN,
    chatId: '-1001234567890',
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.testMessageSent, true);
  assert.equal(tgCalls.length, 2);
  for (const call of tgCalls) {
    assert.equal(new URL(call.url).host, 'api.telegram.org');
    assert.equal(new URL(call.url).protocol, 'https:');
  }
  const send = tgCalls.find((x) => x.url.endsWith('/sendMessage'));
  assert.ok(send);
  assert.equal(send.url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
  const body = JSON.parse(send.body ?? '{}') as { chat_id: string; text: string };
  assert.equal(body.chat_id, '-1001234567890');
  assert.ok(typeof body.text === 'string' && body.text.length > 0);
});

test('POST /test: token bos ise kayitli token kullanilir', async () => {
  const c = await createUserAndLogin(server, 'tg_test5');
  await c.put(P, { botToken: TOKEN, chatId: '123456', enabled: false });
  const r = await c.post<{ testMessageSent: boolean }>(`${P}/test`, { chatId: '123456' });
  assert.equal(r.status, 200);
  assert.equal(r.body.testMessageSent, true);
  assert.ok(tgCalls[0]!.url.includes(`/bot${TOKEN}/`));
});

test('POST /test: basarili test kayitli kullanicinin last_error ini temizler', async () => {
  const c = await createUserAndLogin(server, 'tg_test6');
  const id = userId('tg_test6');
  await c.put(P, { botToken: TOKEN, chatId: '123456', enabled: false });
  getDb().prepare('UPDATE telegram_settings SET last_error = ? WHERE user_id = ?').run('eski', id);
  await c.post(`${P}/test`, { chatId: '123456' });
  const row = findTelegramSettings(id)!;
  assert.equal(row.last_error, null);
  assert.ok(row.last_success_at);
});

test('POST /test: yeni token ile test kayitli durumu degistirmez; kayitli token + farkli chat da degistirmez', async () => {
  const c = await createUserAndLogin(server, 'tg_test7');
  const id = userId('tg_test7');
  await c.put(P, { botToken: TOKEN, chatId: '123456', enabled: false });
  getDb().prepare('UPDATE telegram_settings SET last_error = ? WHERE user_id = ?').run('eski', id);

  const r1 = await c.post(`${P}/test`, { botToken: TOKEN2, chatId: '123456' });
  assert.equal(r1.status, 200);
  let row = findTelegramSettings(id)!;
  assert.equal(row.last_error, 'eski');
  assert.equal(row.last_success_at, null);

  const r2 = await c.post(`${P}/test`, { chatId: '999999' });
  assert.equal(r2.status, 200);
  row = findTelegramSettings(id)!;
  assert.equal(row.last_error, 'eski');
  assert.equal(row.last_success_at, null);

  // Kayitli token + kayitli chat: kayit guncellenir.
  await c.post(`${P}/test`, { chatId: '123456' });
  row = findTelegramSettings(id)!;
  assert.equal(row.last_error, null);
  assert.ok(row.last_success_at);
});

test('POST /test: Telegram hata kodlari eslemesi', async () => {
  const c = await createUserAndLogin(server, 'tg_map');
  const cases: Array<{ status: number; desc: string; http: number; code: string }> = [
    { status: 401, desc: 'Unauthorized', http: 400, code: 'TELEGRAM_UNAUTHORIZED' },
    { status: 404, desc: 'Not Found', http: 400, code: 'TELEGRAM_UNAUTHORIZED' },
    { status: 403, desc: 'Forbidden: bot was blocked', http: 400, code: 'TELEGRAM_FORBIDDEN' },
    { status: 400, desc: 'Bad Request: chat not found', http: 400, code: 'TELEGRAM_CHAT_NOT_FOUND' },
    { status: 400, desc: 'Bad Request: whatever', http: 400, code: 'TELEGRAM_BAD_REQUEST' },
    { status: 429, desc: 'Too Many Requests', http: 502, code: 'TELEGRAM_ERROR' },
    { status: 500, desc: 'Internal', http: 502, code: 'TELEGRAM_ERROR' },
  ];
  for (const k of cases) {
    tgHandler = () => json(k.status, { ok: false, error_code: k.status, description: k.desc });
    const r = await c.post<Err>(`${P}/test`, { botToken: TOKEN });
    assert.equal(r.status, k.http, `${k.status} ${k.desc}`);
    assert.equal(r.body.error.code, k.code, `${k.status} ${k.desc}`);
    assert.ok(!JSON.stringify(r.body).includes(TOKEN));
  }
});

test('POST /test: 200 ama ok:false -> hata; govdesiz 500 -> TELEGRAM_ERROR; yonlendirme -> 502', async () => {
  const c = await createUserAndLogin(server, 'tg_map2');
  tgHandler = () => json(200, { ok: false, error_code: 401, description: 'Unauthorized' });
  const a = await c.post<Err>(`${P}/test`, { botToken: TOKEN });
  assert.equal(a.body.error.code, 'TELEGRAM_UNAUTHORIZED');

  tgHandler = () => new Response('<html>', { status: 502 });
  const b = await c.post<Err>(`${P}/test`, { botToken: TOKEN });
  assert.equal(b.status, 502);
  assert.equal(b.body.error.code, 'TELEGRAM_ERROR');

  tgHandler = () =>
    new Response(null, { status: 302, headers: { location: 'https://evil.example/' } });
  const d = await c.post<Err>(`${P}/test`, { botToken: TOKEN });
  assert.equal(d.status, 502);
  assert.equal(d.body.error.code, 'TELEGRAM_ERROR');

  tgHandler = () => json(200, { ok: true, result: {} });
  const e = await c.post<Err>(`${P}/test`, { botToken: TOKEN });
  assert.equal(e.status, 502);
  assert.equal(e.body.error.code, 'TELEGRAM_ERROR');
});

test('POST /test: fetch ayarlari manual redirect ve signal icerir', async () => {
  const c = await createUserAndLogin(server, 'tg_opts');
  let seen: RequestInit | undefined;
  tgHandler = (_u, init) => {
    seen = init;
    return json(200, { ok: true, result: { username: 'x_bot' } });
  };
  await c.post(`${P}/test`, { botToken: TOKEN });
  assert.equal(seen?.redirect, 'manual');
  assert.ok(seen?.signal instanceof AbortSignal);
});

test('POST /test: ag hatasi ve zaman asimi -> 502 TELEGRAM_UNREACHABLE', async () => {
  const c = await createUserAndLogin(server, 'tg_net');
  tgHandler = () => {
    throw new TypeError('fetch failed');
  };
  const a = await c.post<Err>(`${P}/test`, { botToken: TOKEN });
  assert.equal(a.status, 502);
  assert.equal(a.body.error.code, 'TELEGRAM_UNREACHABLE');

  tgHandler = () => {
    throw new DOMException('x', 'TimeoutError');
  };
  const b = await c.post<Err>(`${P}/test`, { botToken: TOKEN });
  assert.equal(b.status, 502);
  assert.equal(b.body.error.code, 'TELEGRAM_UNREACHABLE');
  assert.match(b.body.error.message, /zaman asimi/i);
});

test('GUVENLIK: fetch mesajinda token iceren Error firlatsa da yanit token icermez', async () => {
  const c = await createUserAndLogin(server, 'tg_leak');
  await c.put(P, { botToken: TOKEN, chatId: '123456', enabled: false });
  tgHandler = (url) => {
    throw new Error(`request to ${url} failed, reason: ${TOKEN}`);
  };

  for (const body of [{ botToken: TOKEN }, { chatId: '123456' }, { botToken: TOKEN, chatId: '1234' }]) {
    const r = await c.post<Err>(`${P}/test`, body);
    assert.equal(r.status, 502);
    assert.equal(r.body.error.code, 'TELEGRAM_UNREACHABLE');
    const raw = JSON.stringify(r.body);
    assert.ok(!raw.includes(TOKEN), 'yanitta token var');
    assert.ok(!raw.includes('A'.repeat(35)), 'yanitta token govdesi var');
  }

  const row = findTelegramSettings(userId('tg_leak'))!;
  assert.ok(!(row.last_error ?? '').includes('A'.repeat(35)));
});

test('GUVENLIK: Telegram hata aciklamasi token iceren bir metin dondurse de yanita sizmaz', async () => {
  const c = await createUserAndLogin(server, 'tg_leak2');
  tgHandler = () => json(400, { ok: false, description: `Bad Request: ${TOKEN}` });
  const r = await c.post<Err>(`${P}/test`, { botToken: TOKEN });
  assert.equal(r.status, 400);
  assert.ok(!JSON.stringify(r.body).includes(TOKEN));
});

test('DELETE: var -> deleted:true, sonra 404', async () => {
  const c = await createUserAndLogin(server, 'tg_del');
  await c.put(P, { botToken: TOKEN, chatId: '123456', enabled: false });
  const ok = await c.delete<{ deleted: boolean }>(P);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.deleted, true);
  assert.equal(findTelegramSettings(userId('tg_del')), null);

  const again = await c.delete<Err>(P);
  assert.equal(again.status, 404);
  assert.equal((await c.get<Settings>(P)).body.settings, null);
});

test('kullanici izolasyonu: A, B nin ayarini goremez ve silemez', async () => {
  const a = await createUserAndLogin(server, 'tg_iso_a');
  const b = await createUserAndLogin(server, 'tg_iso_b');
  await b.put(P, { botToken: TOKEN2, chatId: '999999', enabled: true });

  const ga = await a.get<Settings>(P);
  assert.equal(ga.body.settings, null);

  const da = await a.delete<Err>(P);
  assert.equal(da.status, 404);
  assert.ok(findTelegramSettings(userId('tg_iso_b')), 'B nin kaydi durmali');

  // A kendi kaydini yazinca B nin kaydi etkilenmez
  await a.put(P, { botToken: TOKEN, chatId: '111111', enabled: false });
  const gb = await b.get<Settings>(P);
  assert.equal(gb.body.settings?.chatId, '999999');
  assert.equal(gb.body.settings?.enabled, true);

  // A test ederken B nin token'i kullanilmaz
  await a.post(`${P}/test`, {});
  assert.ok(tgCalls[0]!.url.includes(`/bot${TOKEN}/`));
  assert.ok(!tgCalls[0]!.url.includes(TOKEN2));
});
