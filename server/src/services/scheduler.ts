import cron from 'node-cron';
import { env } from '../config/env.ts';
import { addDays, daysBetween, formatTR, todayIso, type IsoDate } from '../lib/date.ts';
import { formatTRY } from '../lib/money.ts';
import {
  createNotification,
  listUnsentToHa,
  listUnsentToTelegram,
  markSentToHa,
  markSentToTelegram,
  type NotificationRow,
} from '../db/notifications.ts';
import { listEnabledTelegramSettings, recordTelegramResult } from '../db/telegramSettings.ts';
import { sendTelegramMessage } from './telegramService.ts';
import { listAllUpcomingOccurrences } from '../db/scheduled.ts';
import { purgeExpiredTokens } from '../db/sessions.ts';
import { listEnabledHaSettings, recordHaResult } from '../db/haSettings.ts';
import { autoConfirmDueOccurrences, extendAllBillHorizons } from './scheduledService.ts';
import { decryptSecret } from './cryptoService.ts';
import { sendNotification } from './haNotificationService.ts';
import { runInsightScan, type InsightResult } from './alertService.ts';
import { AppError } from '../lib/errors.ts';
import { logger } from '../lib/logger.ts';
import { setLastScan } from './scanStatus.ts';

/** Vadesine bu kadar gun kala uyari uretilir. */
export const REMINDER_DAYS_AHEAD = 3;

export type ScanResult = {
  notificationsCreated: number;
  billOccurrencesCreated: number;
  autoConfirmed: number;
  insights: InsightResult;
};

/** Mesaja ozgu kalici hatalar: yalnizca o bildirim atlanir, kuyruk devam eder. */
const HA_PERMANENT_CODES = new Set(['HA_BAD_REQUEST']);
const TELEGRAM_PERMANENT_CODES = new Set(['TELEGRAM_BAD_REQUEST']);

const UNEXPECTED_SEND_ERROR = 'Beklenmeyen gonderim hatasi';

/**
 * Kullaniciya gosterilecek hata metni. Yalnizca AppError mesajlari (sabit,
 * token icermez) kullanilir; bilinmeyen hatalarda ham mesaj token/URL
 * icerebilecegi icin sabit metin doner.
 */
function safeErrorMessage(err: unknown): string {
  return err instanceof AppError ? err.message.slice(0, 300) : UNEXPECTED_SEND_ERROR;
}

/** Loga yalnizca hata adi girer; mesaj/URL/stack token icerebilir. */
function errName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}

function isPermanent(err: unknown, codes: Set<string>): boolean {
  return err instanceof AppError && codes.has(err.code);
}

/** Vade bildirimi dedupe_key'inin turleri: geri sayim, gecikme, aksam hatirlatmasi. */
export type OccurrenceNotificationKind = 'due' | 'overdue' | 'evening';

/**
 * Vade bildirimlerinin tek dedupe_key uretici. Gun eki, ayni kayit icin ayni
 * turden gunde tek bildirim uretilmesini (ve eski kuyruk ogelerinin
 * ayirt edilmesini) saglar.
 */
export function occurrenceDedupeKey(
  id: number,
  kind: OccurrenceNotificationKind,
  day: IsoDate,
): string {
  return `occurrence:${id}:${kind}:${day}`;
}

/**
 * Bildirimin dis kanala (HA / Telegram) gonderilip gonderilmeyecegi.
 *
 * 'occurrence.due' (geri sayim) bildirimlerinden yalnizca BUGUN vadeli ve
 * BUGUN uretilmis olanlar gider; "3 gun sonra" / "2 gun sonra" uyarilari
 * yalnizca uygulama icinde kalir. Kuyrukta birkac gun bekleyen eski bir geri
 * sayim uyarisi (ornegin HA gunlerce kapaliyken) vade gunu yanlislikla
 * gonderilmesin diye dedupe_key'in tam degeri de kontrol edilir.
 * 'occurrence.evening' (21:00 hatirlatmasi) yalnizca vadesi BUGUN ise gider;
 * ertesi gune kalmis bir aksam hatirlatmasi gonderilmeden isaretlenir.
 * Diger tum tipler (gecikme, limit, anomali, ay kapanisi...) degismeden gider.
 */
export function shouldDispatchExternally(n: NotificationRow, today: IsoDate): boolean {
  if (n.type === 'occurrence.due') {
    return (
      n.related_id !== null &&
      n.due_date === today &&
      n.dedupe_key === occurrenceDedupeKey(n.related_id, 'due', today)
    );
  }
  if (n.type === 'occurrence.evening') return n.due_date === today;
  return true;
}

/**
 * Uretilmis ve henuz iletilmemis bildirimleri Home Assistant uzerinden
 * telefona gonderir.
 *
 * Tasarim: uygulama-ici bildirim HER ZAMAN once olusur, HA yalnizca ek bir
 * CIKIS KANALIdir. HA kapali/erisilemez olsa da kullanici uyariyi uygulamada
 * gorur - bildirim kaybolmaz.
 *
 * Hata siniflari: mesaja ozgu kalici hata (HA 400) o bildirimi atlar ve
 * kuyruk devam eder; kanal duzeyi hatada (yetki, ag, 5xx...) bu kullanici
 * icin durulur. Bir kullanicidaki beklenmeyen hata digerlerini etkilemez.
 *
 * Dis kanal filtresi: shouldDispatchExternally false donen bildirimler
 * (vadesi gelmemis geri sayim, eskimis aksam hatirlatmasi) GONDERILMEDEN
 * HA ve Telegram icin gonderildi isaretlenir; kuyrukta birikmez, sayaca
 * girmez, hata uretmez. Uygulama icinde gorunmeye devam eder.
 * Not: filtrelenen aksam hatirlatmasi ertesi gun dusurulur (gonderilmez);
 * odenmemis kayit zaten sabah 'overdue' uyarisini alir.
 */
export async function dispatchHomeAssistantNotifications(
  today: IsoDate = todayIso(),
): Promise<number> {
  let sent = 0;
  let filtered = 0;

  for (const settings of listEnabledHaSettings()) {
    try {
      if (!settings.notify_target) continue;

      let token: string;
      try {
        token = decryptSecret(settings.token_encrypted);
      } catch {
        recordHaResult(
          settings.user_id,
          "Home Assistant token'i cozulemedi; ayarlardan yeniden girin",
        );
        continue;
      }

      const pending = listUnsentToHa(settings.user_id);
      if (pending.length === 0) continue;

      let failed = false;
      let skippedMessage: string | null = null;
      for (const notification of pending) {
        if (!shouldDispatchExternally(notification, today)) {
          markSentToHa(notification.id);
          filtered++;
          continue;
        }
        try {
          await sendNotification(
            settings.base_url,
            token,
            settings.notify_target,
            notification.title,
            notification.body ?? '',
          );
          markSentToHa(notification.id);
          sent++;
        } catch (err) {
          if (isPermanent(err, HA_PERMANENT_CODES)) {
            // Kalici reddedilen mesaj kuyrugu tikamasin: gonderilmis say, hatayi goster.
            markSentToHa(notification.id);
            skippedMessage = 'Bir bildirim Home Assistant tarafindan reddedildi ve atlandi';
            continue;
          }
          // Hata kullaniciya ayarlar ekraninda gosterilir; token loglanmaz.
          recordHaResult(settings.user_id, safeErrorMessage(err));
          failed = true;
          break;
        }
      }

      if (!failed) recordHaResult(settings.user_id, skippedMessage);
    } catch (err) {
      logger.warn(
        { event: 'dispatch_ha', errName: errName(err) },
        'HA gonderimi beklenmeyen hata',
      );
      try {
        recordHaResult(settings.user_id, UNEXPECTED_SEND_ERROR);
      } catch {
        // Hata kaydi da yazilamiyorsa diger kullanicilara devam edilir.
      }
    }
  }

  logger.debug({ event: 'dispatch_ha', sent, filtered }, 'HA dis kanal filtresi');
  return sent;
}

/**
 * Iletilmemis bildirimleri Telegram botu ile gonderir. HA kanaliyla ayni
 * mantik; yalnizca kanal etkinlestirildikten SONRA olusan bildirimler gider
 * (gecmis birikim bir anda dokulmez). Token ne loga ne hata mesajina girer.
 * Dis kanal filtresi (shouldDispatchExternally) HA ile aynidir: geri sayimdan
 * yalnizca bugun vadeli olan, aksam hatirlatmasindan yalnizca bugunku gider;
 * filtrelenenler gonderilmeden isaretlenir.
 */
export async function dispatchTelegramNotifications(
  today: IsoDate = todayIso(),
): Promise<number> {
  let sent = 0;
  let filtered = 0;

  for (const settings of listEnabledTelegramSettings()) {
    try {
      if (!settings.enabled_at) continue;

      let token: string;
      try {
        token = decryptSecret(settings.bot_token_encrypted);
      } catch {
        recordTelegramResult(
          settings.user_id,
          "Telegram bot token'i cozulemedi; ayarlardan yeniden girin",
        );
        continue;
      }

      const pending = listUnsentToTelegram(settings.user_id, settings.enabled_at);
      if (pending.length === 0) continue;

      let failed = false;
      let skippedMessage: string | null = null;
      for (const notification of pending) {
        if (!shouldDispatchExternally(notification, today)) {
          markSentToTelegram(notification.id);
          filtered++;
          continue;
        }
        try {
          await sendTelegramMessage(
            token,
            settings.chat_id,
            notification.title,
            notification.body ?? '',
          );
          markSentToTelegram(notification.id);
          sent++;
        } catch (err) {
          if (isPermanent(err, TELEGRAM_PERMANENT_CODES)) {
            markSentToTelegram(notification.id);
            skippedMessage = 'Bir bildirim Telegram tarafindan reddedildi ve atlandi';
            continue;
          }
          recordTelegramResult(settings.user_id, safeErrorMessage(err));
          failed = true;
          break;
        }
      }

      if (!failed) recordTelegramResult(settings.user_id, skippedMessage);
    } catch (err) {
      logger.warn(
        { event: 'dispatch_telegram', errName: errName(err) },
        'Telegram gonderimi beklenmeyen hata',
      );
      try {
        recordTelegramResult(settings.user_id, UNEXPECTED_SEND_ERROR);
      } catch {
        // Hata kaydi da yazilamiyorsa diger kullanicilara devam edilir.
      }
    }
  }

  logger.debug({ event: 'dispatch_telegram', sent, filtered }, 'Telegram dis kanal filtresi');
  return sent;
}

type UpcomingItem = ReturnType<typeof listAllUpcomingOccurrences>[number];

/** Bildirim basliginda kullanilan tur etiketi (runDailyScan ve aksam taramasi ortak). */
function occurrenceLabel(o: UpcomingItem): string {
  if (o.kind === 'installment') return 'Taksit';
  if (o.kind === 'bill') return 'Fatura';
  return o.direction === 'income' ? 'Alacak' : 'Odeme';
}

/** Tutar ve vade metni (runDailyScan ve aksam taramasi ortak). */
function occurrenceBody(o: UpcomingItem): string {
  const amountPart =
    o.amount_kurus === null ? 'Tutar henuz girilmedi.' : `Tutar: ${formatTRY(o.amount_kurus)}.`;
  return `${amountPart} Vade: ${formatTR(o.due_date)}`;
}

/**
 * Gunluk tarama. IDEMPOTENT: ayni gun icinde tekrar calistirilirsa yeni
 * bildirim uretmez (notifications.dedupe_key benzersizdir) ve mevcut vadeleri
 * cogaltmaz (scheduled_occurrences benzersiz indeksi).
 *
 * Bu, yalnizca bir zarafet degil gereklilik: container yeniden basladiginda
 * veya gorev elle tetiklendiginde kullanici ayni uyariyi ikinci kez gormemeli.
 */
export function runDailyScan(today: IsoDate = todayIso()): ScanResult {
  const horizon = addDays(today, REMINDER_DAYS_AHEAD);

  const billOccurrencesCreated = extendAllBillHorizons(today);

  // Otomatik odenen abonelikler hatirlatmadan once kapatilir; vadesi gelmis
  // ama zaten odenmis bir kayit icin "bugun" uyarisi uretilmez.
  const autoConfirmed = autoConfirmDueOccurrences(today);

  let notificationsCreated = 0;

  for (const occurrence of listAllUpcomingOccurrences(horizon)) {
    const daysLeft = daysBetween(today, occurrence.due_date);
    const overdue = daysLeft < 0;

    const label = occurrenceLabel(occurrence);

    const title = overdue
      ? `${label} gecikti: ${occurrence.item_name}`
      : daysLeft === 0
        ? `${label} bugun: ${occurrence.item_name}`
        : `${label} ${daysLeft} gun sonra: ${occurrence.item_name}`;

    const created = createNotification(occurrence.user_id, {
      type: overdue ? 'occurrence.overdue' : 'occurrence.due',
      title,
      body: occurrenceBody(occurrence),
      relatedType: 'occurrence',
      relatedId: occurrence.id,
      dueDate: occurrence.due_date,
      // Gun basina tek uyari: gecikmis kayitlar her gun bir kez hatirlatir,
      // ayni gun icinde tekrar tekrar degil.
      dedupeKey: occurrenceDedupeKey(occurrence.id, overdue ? 'overdue' : 'due', today),
    });

    if (created) notificationsCreated++;
  }

  // Limit, anormal harcama ve ay kapanisi uyarilari
  const insights = runInsightScan(today);

  return { notificationsCreated, billOccurrencesCreated, autoConfirmed, insights };
}

/**
 * Aksam (21:00) hatirlatma taramasi: BUGUN vadeli olup hala odenmemis
 * (status='pending') kayitlar icin 'occurrence.evening' bildirimi uretir.
 * Gecikmisler alinmaz; onlar sabah 'overdue' uyarisini alir. IDEMPOTENT:
 * dedupe_key gun ekli oldugundan tekrar calistirmak yeni bildirim uretmez.
 * Olusturulan bildirim sayisini dondurur.
 */
export function runEveningReminderScan(today: IsoDate = todayIso()): number {
  let created = 0;

  for (const occurrence of listAllUpcomingOccurrences(today)) {
    if (occurrence.due_date !== today) continue;

    const row = createNotification(occurrence.user_id, {
      type: 'occurrence.evening',
      title: `${occurrenceLabel(occurrence)} bugun odenmedi: ${occurrence.item_name}`,
      body: occurrenceBody(occurrence),
      relatedType: 'occurrence',
      relatedId: occurrence.id,
      dueDate: occurrence.due_date,
      dedupeKey: occurrenceDedupeKey(occurrence.id, 'evening', today),
    });

    if (row) created++;
  }

  return created;
}

export type ScheduledScanDeps = {
  /** Opsiyonel sabit "bugun" (testler icin); yoksa todayIso(). */
  today?: IsoDate;
  scan: (today: IsoDate) => ScanResult;
  purgeTokens: () => number;
  dispatchHa: (today: IsoDate) => Promise<number>;
  dispatchTelegram: (today: IsoDate) => Promise<number>;
};

export type ScheduledDispatchDeps = {
  dispatchHa: (today: IsoDate) => Promise<number>;
  dispatchTelegram: (today: IsoDate) => Promise<number>;
};

export type ScheduledEveningDeps = ScheduledDispatchDeps & {
  eveningScan: (today: IsoDate) => number;
};

const defaultDeps: ScheduledScanDeps = {
  scan: runDailyScan,
  purgeTokens: purgeExpiredTokens,
  dispatchHa: dispatchHomeAssistantNotifications,
  dispatchTelegram: dispatchTelegramNotifications,
};

/**
 * Surec ici single-flight: tarama, gun ici gonderim ve aksam isleri sirayla
 * calisir. Bir run uzun surse bile iki dispatch ayni kuyrugu eszamanli
 * isleyip cift gonderim yapamaz. Zincir hic reject etmez; bir run'in hatasi
 * sonrakileri kilitlemez (hata cagirana yine iletilir).
 */
let chain: Promise<unknown> = Promise.resolve();

export function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn);
  chain = run.catch(() => undefined);
  return run;
}

/**
 * Cron callback'inin govdesi (test edilebilsin diye ayri). Asla firlatmaz:
 * zamanlanmis gorevdeki hata sunucuyu dusurmemeli. Diger zamanlanmis islerle
 * serialize() uzerinden sirayla calisir.
 *
 * Tarama basarili sayilir; HA gonderimi basarisiz olsa bile (HA yalnizca ek
 * cikis kanali) durum ok:true kalir ve ozet satirina haError:true yazilir.
 * Log satirlarina yalnizca sayaclar girer; kullanici verisi girmez.
 */
export function runScheduledScan(deps: Partial<ScheduledScanDeps> = {}): Promise<void> {
  return serialize(() => scheduledScanBody(deps));
}

async function scheduledScanBody(deps: Partial<ScheduledScanDeps>): Promise<void> {
  const { scan, purgeTokens, dispatchHa, dispatchTelegram, today: fixedToday } = {
    ...defaultDeps,
    ...deps,
  };
  const startedAt = Date.now();
  const at = new Date(startedAt).toISOString();
  // Tek "bugun" kaynagi: tarama ve iki dispatch ayni gunu kullanir
  // (gece yarisini asan calismalarda tutarsizlik olmasin).
  const today = fixedToday ?? todayIso();

  try {
    const result = scan(today);
    const tokensPurged = purgeTokens();

    // HA gonderimi ayri try icinde: basarisiz olsa da yukaridaki
    // uygulama-ici bildirimler yerinde kalir.
    let haSent = 0;
    let haError = false;
    try {
      haSent = await dispatchHa(today);
    } catch (err) {
      haError = true;
      logger.warn(
        { event: 'daily_scan_ha', errName: errName(err) },
        'Home Assistant gonderimi basarisiz',
      );
    }

    // Telegram HA'dan bagimsiz: bir kanalin hatasi digerini engellemez.
    let telegramSent = 0;
    let telegramError = false;
    try {
      telegramSent = await dispatchTelegram(today);
    } catch (err) {
      telegramError = true;
      logger.warn(
        { event: 'daily_scan_telegram', errName: errName(err) },
        'Telegram gonderimi basarisiz',
      );
    }

    const durationMs = Date.now() - startedAt;
    setLastScan({ at, ok: true, durationMs });
    logger.info(
      {
        event: 'daily_scan',
        durationMs,
        notificationsCreated: result.notificationsCreated,
        billOccurrencesCreated: result.billOccurrencesCreated,
        autoConfirmed: result.autoConfirmed,
        budgetAlerts: result.insights.budgetAlerts,
        anomalyAlerts: result.insights.anomalyAlerts,
        closingAlerts: result.insights.closingAlerts,
        haSent,
        haError,
        telegramSent,
        telegramError,
        tokensPurged,
      },
      'gunluk tarama tamamlandi',
    );
  } catch (err) {
    setLastScan({ at, ok: false, durationMs: Date.now() - startedAt });
    logger.error(
      { event: 'daily_scan', errName: errName(err) },
      'gunluk tarama basarisiz',
    );
  }
}

/**
 * Bir dis kanal gonderimini guvenle calistirir: hata yalnizca sayaca/loga
 * yansir, asla firlatmaz. Yalnizca hata adi loglanir (mesaj/URL token icerebilir).
 */
async function safeDispatch(
  fn: (today: IsoDate) => Promise<number>,
  today: IsoDate,
  event: string,
): Promise<{ sent: number; error: boolean }> {
  try {
    return { sent: await fn(today), error: false };
  } catch (err) {
    logger.warn(
      { event, errName: errName(err) },
      'dis kanal gonderimi basarisiz',
    );
    return { sent: 0, error: true };
  }
}

/**
 * Gun ici (09:00-20:00 saatlik) gonderim yeniden denemesi. Yalnizca HA ve
 * Telegram kuyrugunu bosaltir; tarama yapmaz ve setLastScan'i guncellemez.
 * sent_*_at isaretleri sayesinde IDEMPOTENT: ayni bildirim iki kez gitmez.
 * Asla reject etmez; log satirina yalnizca sayaclar girer.
 */
export function runScheduledDispatch(deps: Partial<ScheduledDispatchDeps> = {}): Promise<void> {
  return serialize(() => scheduledDispatchBody(deps));
}

async function scheduledDispatchBody(deps: Partial<ScheduledDispatchDeps>): Promise<void> {
  try {
    const { dispatchHa, dispatchTelegram } = { ...defaultDeps, ...deps };
    const startedAt = Date.now();
    const today = todayIso();

    const ha = await safeDispatch(dispatchHa, today, 'dispatch_retry_ha');
    const telegram = await safeDispatch(dispatchTelegram, today, 'dispatch_retry_telegram');

    logger.info(
      {
        event: 'dispatch_retry',
        durationMs: Date.now() - startedAt,
        haSent: ha.sent,
        haError: ha.error,
        telegramSent: telegram.sent,
        telegramError: telegram.error,
      },
      'gun ici gonderim denemesi tamamlandi',
    );
  } catch (err) {
    logger.error(
      { event: 'dispatch_retry', errName: errName(err) },
      'gun ici gonderim denemesi basarisiz',
    );
  }
}

/**
 * 21:00 aksam hatirlatmasi: once bugun hala odenmemis kayitlar icin bildirim
 * uretilir, sonra HA ve Telegram kuyrugu gonderilir. Her adim bagimsiz try
 * blogundadir; asla reject etmez. Log satirina yalnizca sayaclar girer.
 */
export function runScheduledEvening(deps: Partial<ScheduledEveningDeps> = {}): Promise<void> {
  return serialize(() => scheduledEveningBody(deps));
}

async function scheduledEveningBody(deps: Partial<ScheduledEveningDeps>): Promise<void> {
  try {
    const { eveningScan, dispatchHa, dispatchTelegram } = {
      eveningScan: runEveningReminderScan,
      ...defaultDeps,
      ...deps,
    };
    const startedAt = Date.now();
    const today = todayIso();

    let remindersCreated = 0;
    let scanError = false;
    try {
      remindersCreated = eveningScan(today);
    } catch (err) {
      scanError = true;
      logger.error(
        { event: 'evening_scan', errName: errName(err) },
        'aksam taramasi basarisiz',
      );
    }

    const ha = await safeDispatch(dispatchHa, today, 'evening_ha');
    const telegram = await safeDispatch(dispatchTelegram, today, 'evening_telegram');

    logger.info(
      {
        event: 'evening_scan',
        durationMs: Date.now() - startedAt,
        remindersCreated,
        scanError,
        haSent: ha.sent,
        haError: ha.error,
        telegramSent: telegram.sent,
        telegramError: telegram.error,
      },
      'aksam hatirlatmasi tamamlandi',
    );
  } catch (err) {
    logger.error(
      { event: 'evening_scan', errName: errName(err) },
      'aksam hatirlatmasi basarisiz',
    );
  }
}

let tasks: cron.ScheduledTask[] = [];

/**
 * Zamanlayicilar (yapilandirilmis saat diliminde):
 *  - 08:00       gunluk tarama + gonderim
 *  - 09:00-20:00 her saat basi gonderim yeniden denemesi (21:00 haric; o saatte
 *                aksam hatirlatmasi calisir)
 *  - 21:00       aksam hatirlatmasi (bugun odenmemisler) + gonderim
 * Testlerde zamanlayici baslatilmaz; isler dogrudan fonksiyonlarla olculur.
 */
export function startScheduler(): void {
  if (env.isTest || tasks.length > 0) return;

  const fatal = (event: string, message: string) => (err: unknown) => {
    logger.error({ event, errName: errName(err) }, message);
  };

  tasks = [
    cron.schedule(
      '0 8 * * *',
      () => {
        runScheduledScan().catch(fatal('daily_scan_fatal', 'gunluk tarama beklenmeyen hata'));
      },
      { timezone: env.TZ },
    ),
    cron.schedule(
      '0 9-20 * * *',
      () => {
        runScheduledDispatch().catch(
          fatal('dispatch_retry_fatal', 'gun ici gonderim beklenmeyen hata'),
        );
      },
      { timezone: env.TZ },
    ),
    cron.schedule(
      '0 21 * * *',
      () => {
        runScheduledEvening().catch(
          fatal('evening_scan_fatal', 'aksam hatirlatmasi beklenmeyen hata'),
        );
      },
      { timezone: env.TZ },
    ),
  ];

  logger.info(
    { event: 'scheduler_started', tz: env.TZ },
    'zamanlayici planlandi: 08:00 tarama, 09-20 saatlik yeniden deneme, 21:00 aksam hatirlatmasi',
  );
}

export function stopScheduler(): void {
  for (const t of tasks) t.stop();
  tasks = [];
}
