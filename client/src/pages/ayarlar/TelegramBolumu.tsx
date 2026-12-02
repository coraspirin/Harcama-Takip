import { useState } from 'react';
import { Send, Trash2 } from 'lucide-react';
import { useAsync } from '../../hooks/useAsync.ts';
import { api, ApiError } from '../../services/api.ts';
import { Button } from '../../components/ui/Button.tsx';
import { TextField } from '../../components/ui/Field.tsx';
import { Alert } from '../../components/ui/Alert.tsx';
import { Card } from '../../components/ui/Card.tsx';
import { formatDateTime } from '../../lib/format.ts';

type TelegramSettings = {
  botTokenPreview: string;
  chatId: string;
  enabled: boolean;
  lastError: string | null;
  lastSuccessAt: string | null;
};

const telegramService = {
  get: () => api.get<{ settings: TelegramSettings | null }>('/api/settings/telegram'),
  save: (input: { botToken?: string; chatId: string; enabled: boolean }) =>
    api.put<{ saved: boolean }>('/api/settings/telegram', input),
  test: (input: { botToken?: string; chatId?: string }) =>
    api.post<{ botUsername: string; testMessageSent: boolean }>(
      '/api/settings/telegram/test',
      input,
    ),
  remove: () => api.delete<{ deleted: boolean }>('/api/settings/telegram'),
};

const BOT_ID_ERROR =
  "Bu, botun kendi ID'si. Kendi Chat ID'nizi girin (@userinfobot ile ogrenebilirsiniz).";

// Yeni token yazildiysa botun ID'sini (':' oncesi) dondurur; aksi halde null
function botIdOf(token: string): string | null {
  const t = token.trim();
  if (!t || !t.includes(':')) return null;
  return t.split(':')[0]!.trim() || null;
}

function errorMessage(err: unknown, fallback: string): { message: string; chatId?: string } {
  if (err instanceof ApiError) {
    const chatId = err.fieldErrors.chatId;
    return { message: err.message, ...(chatId ? { chatId } : {}) };
  }
  return { message: fallback };
}

export default function TelegramBolumu() {
  const settings = useAsync(() => telegramService.get(), []);

  const [botToken, setBotToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [initialized, setInitialized] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chatIdError, setChatIdError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | null>(null);

  // Kayitli ayarlar geldiginde formu bir kez doldur
  const current = settings.data?.settings ?? null;
  if (current && !initialized) {
    setChatId(current.chatId);
    setEnabled(current.enabled);
    setInitialized(true);
  }

  function resetMessages() {
    setError(null);
    setChatIdError(undefined);
    setNotice(null);
  }

  function isOwnBotId(id: string): boolean {
    const botId = botIdOf(botToken);
    return botId !== null && id === botId;
  }

  function applyError(err: unknown, fallback: string) {
    const { message, chatId: fieldMsg } = errorMessage(err, fallback);
    if (fieldMsg) {
      setChatIdError(fieldMsg);
    } else {
      setError(message);
    }
  }

  async function handleTest(withMessage: boolean) {
    resetMessages();
    const trimmedChatId = chatId.trim();
    if (withMessage && !trimmedChatId) {
      setChatIdError('Test mesaji icin Chat ID girin');
      return;
    }
    if (withMessage && isOwnBotId(trimmedChatId)) {
      setChatIdError(BOT_ID_ERROR);
      return;
    }
    setBusy(true);
    try {
      const res = await telegramService.test({
        ...(botToken ? { botToken } : {}),
        ...(withMessage && trimmedChatId ? { chatId: trimmedChatId } : {}),
      });
      setNotice(
        res.testMessageSent
          ? "Test mesaji gonderildi. Telegram'i kontrol edin."
          : `Baglanti basarili: @${res.botUsername}`,
      );
    } catch (err) {
      applyError(err, 'Baglanti kurulamadi');
    } finally {
      setBusy(false);
    }
  }

  async function handleSave() {
    resetMessages();
    const trimmedChatId = chatId.trim();
    if (!trimmedChatId) {
      setChatIdError('Chat ID gerekli');
      return;
    }
    if (isOwnBotId(trimmedChatId)) {
      setChatIdError(BOT_ID_ERROR);
      return;
    }
    setBusy(true);
    try {
      await telegramService.save({
        ...(botToken ? { botToken } : {}),
        chatId: trimmedChatId,
        enabled,
      });
      setBotToken('');
      setNotice('Ayarlar kaydedildi.');
      await settings.reload();
    } catch (err) {
      applyError(err, 'Kaydedilemedi');
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove() {
    resetMessages();
    setBusy(true);
    try {
      await telegramService.remove();
      setBotToken('');
      setChatId('');
      setEnabled(false);
      // Eski kayit render'da kalirsa form yeniden dolar; once veriyi bosalt
      settings.setData({ settings: null });
      setInitialized(false);
      setNotice('Telegram baglantisi kaldirildi.');
      await settings.reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Kaldirilamadi');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="Telegram"
      description="Yaklasan odeme uyarilarini Telegram botu ile alin"
    >
      <div className="space-y-4">
        <TextField
          label="Bot token (API anahtari)"
          type="password"
          value={botToken}
          onChange={(e) => setBotToken(e.target.value)}
          placeholder={
            current ? `Kayitli: ${current.botTokenPreview} — degistirmek icin yazin` : ''
          }
          autoComplete="off"
          hint={
            current
              ? 'Bos birakirsaniz mevcut token korunur.'
              : "Telegram'da @BotFather ile /newbot komutuyla bot olusturun ve verilen token'i yapistirin."
          }
        />

        <TextField
          label="Chat ID"
          value={chatId}
          onChange={(e) => {
            setChatId(e.target.value);
            setChatIdError(undefined);
          }}
          placeholder="123456789"
          autoComplete="off"
          error={chatIdError}
          hint="Once botunuza Telegram'da /start yazin. Kendi Chat ID'nizi @userinfobot'tan ogrenin (botun ID'si degil). Grup icin eksi (-) ile baslayan ID kullanilir."
        />

        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" loading={busy} onClick={() => void handleTest(false)}>
            Baglantiyi test et
          </Button>
          {chatId.trim() && (
            <Button variant="secondary" loading={busy} onClick={() => void handleTest(true)}>
              <Send className="h-4 w-4" aria-hidden />
              Test mesaji gonder
            </Button>
          )}
        </div>

        <label className="flex items-start gap-2.5 text-sm">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-slate-300 text-brand-600 focus:ring-brand-600"
          />
          <span>
            <span className="font-medium text-slate-700">Bildirimleri Telegram'a gonder</span>
            <span className="block text-slate-500">
              Yaklasan planlanan odeme, taksit ve fatura uyarilari gunluk taramada (08:00)
              Telegram'a iletilir. Yalnizca acildiktan sonra olusan uyarilar gonderilir.
            </span>
          </span>
        </label>

        {current?.lastError && (
          <Alert tone="warning" title="Son gonderim basarisiz oldu">
            {current.lastError}
          </Alert>
        )}
        {current?.lastSuccessAt && !current.lastError && (
          <p className="text-sm text-slate-500">
            Son basarili gonderim: {formatDateTime(current.lastSuccessAt)}
          </p>
        )}

        {settings.error && !current && <Alert tone="error">{settings.error}</Alert>}
        {error && <Alert tone="error">{error}</Alert>}
        {notice && <Alert tone="success">{notice}</Alert>}

        <div className="flex flex-wrap gap-2 border-t border-slate-100 pt-4">
          <Button loading={busy} onClick={() => void handleSave()}>
            <Send className="h-4 w-4" aria-hidden />
            Kaydet
          </Button>
          {current && (
            <Button variant="ghost" loading={busy} onClick={() => void handleRemove()}>
              <Trash2 className="h-4 w-4 text-red-500" aria-hidden />
              Baglantiyi kaldir
            </Button>
          )}
        </div>

        <p className="text-xs text-slate-400">
          Bot token'iniz sunucuda AES-256-GCM ile sifrelenerek saklanir, hicbir kayda duz metin
          yazilmaz ve bu ekranda yalnizca maskeli hali gosterilir.
        </p>
      </div>
    </Card>
  );
}
