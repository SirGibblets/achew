import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ABSSetup from './ABSSetup.svelte';

vi.mock('../utils/api', () => ({
  api: { config: { getABS: vi.fn(), validateABS: vi.fn() } },
}));

import { api } from '../utils/api';

const URL = 'https://abs.test';
const REJECTED = 'API key is invalid or has expired';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.config.getABS).mockResolvedValue({ url: URL, api_key: '***', validated: true });
  vi.mocked(api.config.validateABS).mockResolvedValue({ valid: true, message: 'ok' });
});

describe('ABSSetup', () => {
  it('checks a saved connection on arrival instead of calling it configured', async () => {
    vi.mocked(api.config.validateABS).mockResolvedValue({ valid: false, message: REJECTED });
    render(ABSSetup);

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(REJECTED));
    expect(api.config.validateABS).toHaveBeenCalledWith(URL, expect.stringMatching(/^•+$/));
    // Still an existing setup, so it can be left without fixing it
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  });

  it('verifies again on request', async () => {
    const user = userEvent.setup();
    render(ABSSetup);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Connected'));

    vi.mocked(api.config.validateABS).mockResolvedValue({ valid: false, message: REJECTED });
    await user.click(screen.getByRole('button', { name: 'Verify' }));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(REJECTED));
  });

  it('offers Verify during first-time setup, without checking on its own', async () => {
    vi.mocked(api.config.getABS).mockResolvedValue({ url: '', api_key: '', validated: false });
    render(ABSSetup);

    expect(await screen.findByRole('button', { name: 'Verify' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled());
    expect(screen.getByRole('status')).toHaveTextContent('Not Configured');
    expect(api.config.validateABS).not.toHaveBeenCalled();
  });

  it('drops the result of a check when the key is edited meanwhile', async () => {
    let finish!: (result: { valid: boolean; message: string }) => void;
    vi.mocked(api.config.validateABS).mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const user = userEvent.setup();
    render(ABSSetup);
    await waitFor(() => expect(api.config.validateABS).toHaveBeenCalled());

    await user.type(screen.getByPlaceholderText('*******'), 'x');
    finish({ valid: true, message: 'ok' });
    await Promise.resolve();

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Not Verified'));
    expect(screen.getByRole('button', { name: 'Verify' })).toBeEnabled();
  });
});
