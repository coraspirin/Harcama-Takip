import { getDb } from './connection.ts';

export type TelegramSettingsRow = {
  user_id: number;
  bot_token_encrypted: string;
  chat_id: string;
  enabled: number;
  enabled_at: string | null;
  last_error: string | null;
  last_success_at: string | null;
  created_at: string;
  updated_at: string;
};

export function findTelegramSettings(userId: number): TelegramSettingsRow | null {
  const row = getDb().prepare('SELECT * FROM telegram_settings WHERE user_id = ?').get(userId) as
    TelegramSettingsRow | undefined;
  return row ?? null;
}

export type SaveTelegramSettingsInput = {
  botTokenEncrypted: string;
  chatId: string;
  enabled: boolean;
};

/**
 * enabled_at kurali: kapali/yok -> acik gecisinde simdi; zaten aciksa ve chat_id ayniysa korunur
 * (chat_id degisirse yeniden baslar: eski sohbetin birikimi yenisine gitmesin);
 * kapatilirsa NULL (yeniden acilinca eski birikim gonderilmez).
 */
export function saveTelegramSettings(userId: number, input: SaveTelegramSettingsInput): void {
  const enabled = input.enabled ? 1 : 0;
  getDb()
    .prepare(
      `INSERT INTO telegram_settings (user_id, bot_token_encrypted, chat_id, enabled, enabled_at)
       VALUES (?, ?, ?, ?, CASE WHEN ? = 1 THEN datetime('now') ELSE NULL END)
       ON CONFLICT(user_id) DO UPDATE SET
         bot_token_encrypted = excluded.bot_token_encrypted,
         chat_id = excluded.chat_id,
         enabled_at = CASE
           WHEN excluded.enabled = 0 THEN NULL
           WHEN telegram_settings.enabled = 1 AND telegram_settings.enabled_at IS NOT NULL
             AND telegram_settings.chat_id = excluded.chat_id
             THEN telegram_settings.enabled_at
           ELSE datetime('now')
         END,
         enabled = excluded.enabled,
         updated_at = datetime('now')`,
    )
    .run(userId, input.botTokenEncrypted, input.chatId, enabled, enabled);
}

export function deleteTelegramSettings(userId: number): boolean {
  const result = getDb().prepare('DELETE FROM telegram_settings WHERE user_id = ?').run(userId);
  return Number(result.changes) > 0;
}

export function recordTelegramResult(userId: number, error: string | null): void {
  getDb()
    .prepare(
      `UPDATE telegram_settings
       SET last_error = ?,
           last_success_at = CASE WHEN ? IS NULL THEN datetime('now') ELSE last_success_at END,
           updated_at = datetime('now')
       WHERE user_id = ?`,
    )
    .run(error, error, userId);
}

/** Bildirim gonderimi acik olan tum kullanicilar (zamanlanmis gorev icin). */
export function listEnabledTelegramSettings(): TelegramSettingsRow[] {
  return getDb()
    .prepare('SELECT * FROM telegram_settings WHERE enabled = 1')
    .all() as TelegramSettingsRow[];
}
