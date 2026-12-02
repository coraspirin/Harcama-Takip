import { AppError, badRequest } from '../lib/errors.ts';

/**
 * Telegram Bot API istemcisi.
 *
 * ONEMLI: bot token'i URL path'ine girer. Token hicbir kosulda hata mesajina,
 * loga veya yanita girmez; fetch'in firlattigi ham hata iletilmez (URL
 * icerebilir), `cause` olarak da eklenmez.
 */

/** Sabit host: kullanici adres giremez (SSRF yok). */
export const TELEGRAM_API_BASE = 'https://api.telegram.org';

/** Telegram sendMessage metin siniri. */
const MAX_TEXT_LENGTH = 4096;
const REQUEST_TIMEOUT_MS = 10_000;
const BOT_TOKEN_REGEX = /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/;

/** Token URL path'ine girdigi icin bicim dogrulamasi zorunludur. */
export function assertBotTokenFormat(token: string): void {
  if (!BOT_TOKEN_REGEX.test(token)) throw badRequest('Gecersiz bot token formati');
}

/**
 * Chat ID botun kendi ID'siyse (token'in `:` oncesi kisim) 400 firlatir.
 * Grup/kanal ID'leri (basinda `-`) ve @kullanici bicimleri etkilenmez.
 */
export function assertChatIsNotBot(token: string, chatId: string): void {
  const botId = token.split(':')[0];
  if (botId && /^\d+$/.test(chatId) && chatId === botId) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Gecersiz Chat ID', [
      {
        path: 'chatId',
        message:
          "Bu, botun kendi ID'si. Kendi Chat ID'nizi girin (@userinfobot ile ogrenebilirsiniz).",
      },
    ]);
  }
}

type TelegramResponse = {
  ok?: boolean;
  description?: string;
  error_code?: number;
  result?: { username?: string };
};

function mapTelegramError(status: number, description: string): AppError {
  const desc = description.toLowerCase();

  if (status === 401 || status === 404) {
    // 404: Telegram gecersiz token'a 404 de dondurebilir.
    return new AppError(400, 'TELEGRAM_UNAUTHORIZED', 'Bot token gecersiz');
  }
  if (status === 403) {
    return new AppError(
      400,
      'TELEGRAM_FORBIDDEN',
      "Bot bu sohbete mesaj gonderemiyor. Botu Telegram'da /start ile baslattiginizdan ve Chat ID'nin size ait oldugundan emin olun.",
    );
  }
  if (status === 400) {
    if (desc.includes('chat not found')) {
      return new AppError(
        400,
        'TELEGRAM_CHAT_NOT_FOUND',
        'Chat ID bulunamadi; bota once /start yazin',
      );
    }
    return new AppError(400, 'TELEGRAM_BAD_REQUEST', 'Telegram istegi reddetti; Chat ID degerini kontrol edin');
  }
  if (status === 429) {
    return new AppError(502, 'TELEGRAM_ERROR', 'Telegram istek sinirina takildi; biraz sonra tekrar deneyin');
  }
  return new AppError(502, 'TELEGRAM_ERROR', `Telegram hata dondu (${status})`);
}

async function telegramCall(
  token: string,
  method: 'getMe' | 'sendMessage',
  init: RequestInit = {},
): Promise<TelegramResponse> {
  assertBotTokenFormat(token);
  const url = `${TELEGRAM_API_BASE}/bot${token}/${method}`;

  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: { 'content-type': 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    // Ham hata mesaji URL (token) icerebilir: yalnizca hata adi kullanilir.
    const reason = err instanceof Error ? err.name : 'bilinmeyen';
    throw new AppError(
      502,
      'TELEGRAM_UNREACHABLE',
      reason === 'TimeoutError'
        ? 'Telegram zaman asimina ugradi. Agi kontrol edin.'
        : 'Telegram sunucusuna ulasilamadi.',
    );
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new AppError(502, 'TELEGRAM_ERROR', 'Telegram beklenmeyen yonlendirme dondu');
  }

  let data: TelegramResponse = {};
  try {
    data = (await response.json()) as TelegramResponse;
  } catch {
    // Govde JSON degil: yalnizca durum koduna gore karar verilir.
  }

  if (!response.ok || data.ok === false) {
    const status = response.ok ? (data.error_code ?? 502) : response.status;
    throw mapTelegramError(status, typeof data.description === 'string' ? data.description : '');
  }

  return data;
}

/** Token'i dogrular ve botun kullanici adini doner. */
export async function getBotInfo(token: string): Promise<{ username: string }> {
  const data = await telegramCall(token, 'getMe', { method: 'GET' });
  const username = data.result?.username;
  if (typeof username !== 'string' || username.length === 0) {
    throw new AppError(502, 'TELEGRAM_ERROR', 'Telegram beklenmeyen bir yanit dondu');
  }
  return { username };
}

export async function sendTelegramMessage(
  token: string,
  chatId: string,
  title: string,
  body: string,
): Promise<void> {
  let text = `${title}\n${body}`;
  if (text.length > MAX_TEXT_LENGTH) text = `${text.slice(0, MAX_TEXT_LENGTH - 1)}…`;
  // parse_mode kullanilmaz: kacis sorunlari olmasin.
  await telegramCall(token, 'sendMessage', {
    method: 'POST',
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    }),
  });
}
