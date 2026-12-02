import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import TelegramBolumu from './TelegramBolumu.tsx';
import { api, ApiError } from '../../services/api.ts';

vi.mock('../../services/api.ts', async () => {
  const actual = await vi.importActual<typeof import('../../services/api.ts')>(
    '../../services/api.ts',
  );
  return {
    ...actual,
    api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  };
});

const get = vi.mocked(api.get);
const post = vi.mocked(api.post);
const put = vi.mocked(api.put);
const del = vi.mocked(api.delete);

const TOKEN = '123456789:' + 'A'.repeat(35);

type Saved = {
  botTokenPreview: string;
  chatId: string;
  enabled: boolean;
  lastError: string | null;
  lastSuccessAt: string | null;
};

const SAVED: Saved = {
  botTokenPreview: '1234...AAAA',
  chatId: '555',
  enabled: true,
  lastError: null,
  lastSuccessAt: null,
};

function mockSettings(settings: Saved | null) {
  get.mockResolvedValue({ settings });
}

const tokenField = () => screen.getByLabelText('Bot token (API anahtari)');
const chatField = () => screen.getByLabelText('Chat ID');

describe('TelegramBolumu', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('kayitsizken bos placeholder ve BotFather ipucu gosterir; kaldir butonu yok', async () => {
    mockSettings(null);
    render(<TelegramBolumu />);
    await waitFor(() => expect(get).toHaveBeenCalledWith('/api/settings/telegram'));
    expect(await screen.findByText(/@BotFather/)).toBeInTheDocument();
    expect(tokenField()).toHaveAttribute('placeholder', '');
    expect(chatField()).toHaveValue('');
    expect(screen.queryByRole('button', { name: /Baglantiyi kaldir/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Bos birakirsaniz/)).not.toBeInTheDocument();
  });

  it('kayitliyken maskeli preview placeholder, mevcut token korunur ipucu ve form dolu gelir', async () => {
    mockSettings(SAVED);
    render(<TelegramBolumu />);
    expect(await screen.findByText(/Bos birakirsaniz mevcut token korunur/)).toBeInTheDocument();
    expect(tokenField().getAttribute('placeholder')).toContain('1234...AAAA');
    expect(chatField()).toHaveValue('555');
    expect(screen.getByRole('checkbox')).toBeChecked();
    expect(screen.getByRole('button', { name: /Baglantiyi kaldir/ })).toBeInTheDocument();
  });

  it('etkin + bos Chat ID: PUT atilmaz, hata gosterilir', async () => {
    mockSettings(null);
    const user = userEvent.setup();
    render(<TelegramBolumu />);
    await screen.findByText(/@BotFather/);
    await user.type(tokenField(), TOKEN);
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Kaydet' }));
    expect(await screen.findByText('Chat ID gerekli')).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
  });

  it('kapaliyken de bos Chat ID: PUT atilmaz, hata gosterilir', async () => {
    mockSettings(null);
    const user = userEvent.setup();
    render(<TelegramBolumu />);
    await screen.findByText(/@BotFather/);
    await user.type(tokenField(), TOKEN);
    await user.click(screen.getByRole('button', { name: 'Kaydet' }));
    expect(await screen.findByText('Chat ID gerekli')).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
  });

  it('bos token ile kayitta PUT govdesinde botToken yok; kayit sonrasi token alani temizlenir', async () => {
    mockSettings(SAVED);
    put.mockResolvedValue({ saved: true });
    const user = userEvent.setup();
    render(<TelegramBolumu />);
    await screen.findByText(/Bos birakirsaniz/);
    await user.click(screen.getByRole('button', { name: 'Kaydet' }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    const body = put.mock.calls[0]![1] as Record<string, unknown>;
    expect(put.mock.calls[0]![0]).toBe('/api/settings/telegram');
    expect(body).toEqual({ chatId: '555', enabled: true });
    expect('botToken' in body).toBe(false);
    expect(await screen.findByText('Ayarlar kaydedildi.')).toBeInTheDocument();
  });

  it('token girilince PUT ile gonderilir ve kayit sonrasi alan temizlenir', async () => {
    mockSettings(SAVED);
    put.mockResolvedValue({ saved: true });
    const user = userEvent.setup();
    render(<TelegramBolumu />);
    await screen.findByText(/Bos birakirsaniz/);
    await user.type(tokenField(), TOKEN);
    expect(tokenField()).toHaveValue(TOKEN);
    await user.click(screen.getByRole('button', { name: 'Kaydet' }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0]![1]).toEqual({ botToken: TOKEN, chatId: '555', enabled: true });
    await screen.findByText('Ayarlar kaydedildi.');
    expect(tokenField()).toHaveValue('');
  });

  it('kayit hatasi API mesajiyla gosterilir', async () => {
    mockSettings(null);
    put.mockRejectedValue(new ApiError(400, 'VALIDATION', 'Gecersiz bot token formati'));
    const user = userEvent.setup();
    render(<TelegramBolumu />);
    await screen.findByText(/@BotFather/);
    await user.type(tokenField(), 'abc');
    await user.type(chatField(), '123');
    await user.click(screen.getByRole('button', { name: 'Kaydet' }));
    expect(await screen.findByText('Gecersiz bot token formati')).toBeInTheDocument();
  });

  it('yeni token + chatId botun kendi ID si: hata gosterilir, PUT ve POST atilmaz', async () => {
    mockSettings(null);
    const user = userEvent.setup();
    render(<TelegramBolumu />);
    await screen.findByText(/@BotFather/);
    await user.type(tokenField(), TOKEN);
    await user.type(chatField(), '123456789');
    await user.click(screen.getByRole('button', { name: 'Kaydet' }));
    expect(await screen.findByText(/Bu, botun kendi ID'si/)).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /Test mesaji gonder/ }));
    expect(post).not.toHaveBeenCalled();
  });

  it('sunucu VALIDATION_ERROR/chatId doner: hata Chat ID alaninda gorunur', async () => {
    mockSettings(SAVED);
    put.mockRejectedValue(
      new ApiError(400, 'VALIDATION_ERROR', 'Gecersiz Chat ID', [
        { path: 'chatId', message: "Bu, botun kendi ID'si. Sunucu." },
      ]),
    );
    const user = userEvent.setup();
    render(<TelegramBolumu />);
    await screen.findByText(/Bos birakirsaniz/);
    await user.click(screen.getByRole('button', { name: 'Kaydet' }));
    expect(await screen.findByText("Bu, botun kendi ID'si. Sunucu.")).toBeInTheDocument();
    expect(chatField()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText('Gecersiz Chat ID')).not.toBeInTheDocument();
  });

  it('farkli chatId ile normal kayit calisir', async () => {
    mockSettings(null);
    put.mockResolvedValue({ saved: true });
    const user = userEvent.setup();
    render(<TelegramBolumu />);
    await screen.findByText(/@BotFather/);
    await user.type(tokenField(), TOKEN);
    await user.type(chatField(), '987654321');
    await user.click(screen.getByRole('button', { name: 'Kaydet' }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0]![1]).toEqual({ botToken: TOKEN, chatId: '987654321', enabled: false });
    expect(await screen.findByText('Ayarlar kaydedildi.')).toBeInTheDocument();
  });

  it('Chat ID degisince alan hatasi kaybolur', async () => {
    mockSettings(null);
    const user = userEvent.setup();
    render(<TelegramBolumu />);
    await screen.findByText(/@BotFather/);
    await user.type(tokenField(), TOKEN);
    await user.type(chatField(), '123456789');
    await user.click(screen.getByRole('button', { name: 'Kaydet' }));
    expect(await screen.findByText(/Bu, botun kendi ID'si/)).toBeInTheDocument();
    await user.type(chatField(), '0');
    expect(screen.queryByText(/Bu, botun kendi ID'si/)).not.toBeInTheDocument();
  });

  it('baglanti testi: testMessageSent=false -> bot kullanici adi gosterilir, chatId gonderilmez', async () => {
    mockSettings(null);
    post.mockResolvedValue({ botUsername: 'x_bot', testMessageSent: false });
    const user = userEvent.setup();
    render(<TelegramBolumu />);
    await screen.findByText(/@BotFather/);
    await user.type(tokenField(), TOKEN);
    await user.click(screen.getByRole('button', { name: /Baglantiyi test et/ }));
    expect(await screen.findByText('Baglanti basarili: @x_bot')).toBeInTheDocument();
    expect(post).toHaveBeenCalledWith('/api/settings/telegram/test', { botToken: TOKEN });
  });

  it('test mesaji: chatId varken buton gorunur, testMessageSent=true mesaji gosterilir', async () => {
    mockSettings(null);
    post.mockResolvedValue({ botUsername: 'x_bot', testMessageSent: true });
    const user = userEvent.setup();
    render(<TelegramBolumu />);
    await screen.findByText(/@BotFather/);
    expect(screen.queryByRole('button', { name: /Test mesaji gonder/ })).not.toBeInTheDocument();
    await user.type(tokenField(), TOKEN);
    await user.type(chatField(), ' 777 ');
    await user.click(screen.getByRole('button', { name: /Test mesaji gonder/ }));
    expect(await screen.findByText(/Test mesaji gonderildi/)).toBeInTheDocument();
    expect(post).toHaveBeenCalledWith('/api/settings/telegram/test', {
      botToken: TOKEN,
      chatId: '777',
    });
  });

  it('test hatasi: API mesaji gosterilir', async () => {
    mockSettings(SAVED);
    post.mockRejectedValue(new ApiError(400, 'TELEGRAM_UNAUTHORIZED', 'Bot token gecersiz'));
    const user = userEvent.setup();
    render(<TelegramBolumu />);
    await screen.findByText(/Bos birakirsaniz/);
    await user.click(screen.getByRole('button', { name: /Baglantiyi test et/ }));
    expect(await screen.findByText('Bot token gecersiz')).toBeInTheDocument();
    // bos token: govdede botToken yok
    expect(post.mock.calls[0]![1]).toEqual({});
  });

  it('lastError varsa uyari gosterilir ve basari metni gizlenir', async () => {
    mockSettings({
      ...SAVED,
      lastError: 'Bot bu sohbete mesaj gonderemiyor',
      lastSuccessAt: '2026-01-01T10:00:00Z',
    });
    render(<TelegramBolumu />);
    expect(await screen.findByText('Son gonderim basarisiz oldu')).toBeInTheDocument();
    expect(screen.getByText('Bot bu sohbete mesaj gonderemiyor')).toBeInTheDocument();
    expect(screen.queryByText(/Son basarili gonderim/)).not.toBeInTheDocument();
  });

  it('lastSuccessAt varsa son basarili gonderim metni gosterilir', async () => {
    mockSettings({ ...SAVED, lastSuccessAt: '2026-01-01T10:00:00Z' });
    render(<TelegramBolumu />);
    expect(await screen.findByText(/Son basarili gonderim:/)).toBeInTheDocument();
    expect(screen.queryByText('Son gonderim basarisiz oldu')).not.toBeInTheDocument();
  });

  it('kaldir: DELETE cagrilir, form sifirlanir', async () => {
    get.mockResolvedValueOnce({ settings: SAVED });
    get.mockResolvedValue({ settings: null });
    del.mockResolvedValue({ deleted: true });
    const user = userEvent.setup();
    render(<TelegramBolumu />);
    await screen.findByText(/Bos birakirsaniz/);
    await user.click(screen.getByRole('button', { name: /Baglantiyi kaldir/ }));
    expect(await screen.findByText('Telegram baglantisi kaldirildi.')).toBeInTheDocument();
    expect(del).toHaveBeenCalledWith('/api/settings/telegram');
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Baglantiyi kaldir/ })).not.toBeInTheDocument());
    // BILINEN HATA: TelegramBolumu.tsx handleRemove, setInitialized(false) yaptiginda
    // reload bitmeden eski `current` ile form yeniden doldurulur (Chat ID '555' kalir).
    expect(chatField()).toHaveValue('');
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });

  it('ayarlar yuklenemezse hata gosterilir', async () => {
    get.mockRejectedValue(new ApiError(500, 'X', 'Sunucu hatasi'));
    render(<TelegramBolumu />);
    expect(await screen.findByText('Sunucu hatasi')).toBeInTheDocument();
  });
});
