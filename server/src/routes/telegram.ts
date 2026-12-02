import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../middleware/error.ts';
import { requireUser, currentUser } from '../middleware/auth.ts';
import { sensitiveLimiter } from '../middleware/rateLimit.ts';
import { badRequest, notFound } from '../lib/errors.ts';
import {
  deleteTelegramSettings,
  findTelegramSettings,
  recordTelegramResult,
  saveTelegramSettings,
} from '../db/telegramSettings.ts';
import { decryptSecret, encryptSecret, maskSecret } from '../services/cryptoService.ts';
import {
  assertBotTokenFormat,
  assertChatIsNotBot,
  getBotInfo,
  sendTelegramMessage,
} from '../services/telegramService.ts';

export const telegramRouter: Router = Router();

telegramRouter.use(requireUser);

const chatIdSchema = z
  .string()
  .trim()
  .regex(/^(-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/, 'Gecersiz Chat ID');

/** Token asla geri donmez; yalnizca maskeli ozet gosterilir. */
telegramRouter.get(
  '/',
  asyncHandler((req, res) => {
    const user = currentUser(req);
    const settings = findTelegramSettings(user.id);

    if (!settings) {
      res.json({ settings: null });
      return;
    }

    let botTokenPreview: string;
    try {
      botTokenPreview = maskSecret(decryptSecret(settings.bot_token_encrypted));
    } catch {
      botTokenPreview = '(cozulemedi - yeniden girin)';
    }

    res.json({
      settings: {
        botTokenPreview,
        chatId: settings.chat_id,
        enabled: settings.enabled === 1,
        lastError: settings.last_error,
        lastSuccessAt: settings.last_success_at,
      },
    });
  }),
);

const saveSchema = z.object({
  /** Bos birakilirsa mevcut token korunur. */
  botToken: z.string().trim().max(200).optional(),
  chatId: chatIdSchema,
  enabled: z.boolean().default(false),
});

telegramRouter.put(
  '/',
  sensitiveLimiter,
  asyncHandler((req, res) => {
    const user = currentUser(req);
    const input = saveSchema.parse(req.body);
    const existing = findTelegramSettings(user.id);

    let botTokenEncrypted: string;
    if (input.botToken && input.botToken.length > 0) {
      assertBotTokenFormat(input.botToken);
      assertChatIsNotBot(input.botToken, input.chatId);
      botTokenEncrypted = encryptSecret(input.botToken);
    } else if (existing) {
      let savedToken: string | null = null;
      try {
        savedToken = decryptSecret(existing.bot_token_encrypted);
      } catch {
        // Cozulemeyen token: bu kontrol atlanir, kayit mevcut sifreli token ile yapilir.
      }
      if (savedToken) assertChatIsNotBot(savedToken, input.chatId);
      botTokenEncrypted = existing.bot_token_encrypted;
    } else {
      throw badRequest("Ilk kayitta bot token'i zorunlu");
    }

    saveTelegramSettings(user.id, {
      botTokenEncrypted,
      chatId: input.chatId,
      enabled: input.enabled,
    });

    res.json({ saved: true });
  }),
);

const testSchema = z.object({
  botToken: z.string().trim().max(200).optional(),
  /** Verilirse test mesaji da gonderilir. */
  chatId: chatIdSchema.optional(),
});

telegramRouter.post(
  '/test',
  sensitiveLimiter,
  asyncHandler(async (req, res) => {
    const user = currentUser(req);
    const input = testSchema.parse(req.body);
    const existing = findTelegramSettings(user.id);

    let token: string;
    let usedSavedToken = false;
    if (input.botToken && input.botToken.length > 0) {
      token = input.botToken;
    } else if (existing) {
      token = decryptSecret(existing.bot_token_encrypted);
      usedSavedToken = true;
    } else {
      throw badRequest("Bot token'i gerekli");
    }
    assertBotTokenFormat(token);
    if (input.chatId) assertChatIsNotBot(token, input.chatId);

    const bot = await getBotInfo(token);

    let sent = false;
    if (input.chatId) {
      await sendTelegramMessage(
        token,
        input.chatId,
        'Harcama Takip',
        'Test bildirimi: baglanti calisiyor.',
      );
      sent = true;
      // Yeni/farkli bilgilerle yapilan test kayitli ayarin durumunu degistirmez.
      if (existing && usedSavedToken && input.chatId === existing.chat_id) {
        recordTelegramResult(user.id, null);
      }
    }

    res.json({ botUsername: bot.username, testMessageSent: sent });
  }),
);

telegramRouter.delete(
  '/',
  asyncHandler((req, res) => {
    const user = currentUser(req);
    if (!deleteTelegramSettings(user.id)) throw notFound('Telegram ayari bulunamadi');
    res.json({ deleted: true });
  }),
);
