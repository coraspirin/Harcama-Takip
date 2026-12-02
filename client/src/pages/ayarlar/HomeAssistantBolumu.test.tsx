import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import HomeAssistantBolumu from './HomeAssistantBolumu.tsx';
import { api } from '../../services/api.ts';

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
const del = vi.mocked(api.delete);

const SAVED = {
  baseUrl: 'http://ha.local:8123',
  tokenPreview: 'abcd...wxyz',
  notifyTarget: 'mobile_app_telefon',
  enabled: true,
  lastError: null,
  lastSuccessAt: null,
};

describe('HomeAssistantBolumu', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('kayitliyken form dolu gelir', async () => {
    get.mockResolvedValue({ settings: SAVED });
    render(<HomeAssistantBolumu />);
    await screen.findByText(/mevcut token korunur/);
    expect(screen.getByLabelText('Home Assistant adresi')).toHaveValue(SAVED.baseUrl);
    expect(screen.getByRole('checkbox')).toBeChecked();
  });

  it('kaldir: DELETE cagrilir, form bosalir', async () => {
    get.mockResolvedValueOnce({ settings: SAVED });
    get.mockResolvedValue({ settings: null });
    del.mockResolvedValue({ deleted: true });
    const user = userEvent.setup();
    render(<HomeAssistantBolumu />);
    await screen.findByText(/mevcut token korunur/);
    await user.click(screen.getByRole('button', { name: /Baglantiyi kaldir/ }));
    expect(await screen.findByText('Home Assistant baglantisi kaldirildi.')).toBeInTheDocument();
    expect(del).toHaveBeenCalledWith('/api/settings/home-assistant');
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Baglantiyi kaldir/ })).not.toBeInTheDocument(),
    );
    expect(screen.getByLabelText('Home Assistant adresi')).toHaveValue('');
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByLabelText('Bildirim hedefi')).toHaveValue('');
  });
});
