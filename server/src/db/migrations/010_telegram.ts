import type { Migration } from '../migrate.ts';

export const migration010Telegram: Migration = {
  id: 10,
  name: 'telegram',
  sql: `
    -- Kullanici basina Telegram bildirim kanali ayarlari.
    --
    -- bot_token_encrypted: AES-256-GCM ile SIFRELENMIS saklanir. Bot token'i
    -- botun adina mesaj gondermeye ve botu yonetmeye izin verir; veritabani
    -- sizsa bile duz metin durmamalidir.
    --
    -- enabled_at: enabled 0'dan 1'e gectigi an. Yalnizca bu andan SONRA
    -- olusan bildirimler gonderilir; eski birikim toplu gonderilmesin.
    CREATE TABLE telegram_settings (
      user_id             INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      bot_token_encrypted TEXT    NOT NULL,
      chat_id             TEXT    NOT NULL,
      enabled             INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      enabled_at          TEXT,
      last_error          TEXT,
      last_success_at     TEXT,
      created_at          TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at          TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    ALTER TABLE notifications ADD COLUMN sent_telegram_at TEXT;
  `,
};
