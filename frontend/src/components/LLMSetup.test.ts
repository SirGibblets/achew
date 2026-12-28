import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LLMSetup from './LLMSetup.svelte';

vi.mock('../utils/api', () => ({
  llm: {
    getProviders: vi.fn(),
    getProviderConfig: vi.fn(),
    validateProvider: vi.fn(),
    cancelProviderChanges: vi.fn(),
    setProviderEnabled: vi.fn(),
  },
}));

import { llm } from '../utils/api';

function provider(id: string, name: string, enabled: boolean) {
  return {
    id,
    name,
    description: '',
    setup_fields: [{ name: 'api_key', type: 'password', label: 'API Key', placeholder: `${name} key`, required: true }],
    is_available: true,
    is_enabled: enabled,
    is_configured: enabled,
    is_recommended: false,
    validation_status: enabled ? 'configured' : 'disabled',
    validation_message: enabled ? 'Configured' : null,
    config_changed: false,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(llm.getProviders).mockResolvedValue({
    providers: [provider('openai', 'OpenAI', true), provider('claude', 'Claude', false)],
  } as never);
  vi.mocked(llm.getProviderConfig).mockResolvedValue({ config: { api_key: 'saved' } } as never);
  vi.mocked(llm.validateProvider).mockResolvedValue({ valid: true, message: 'Valid' });
  vi.mocked(llm.cancelProviderChanges).mockResolvedValue({ provider_state: {} } as never);
});

describe('LLMSetup', () => {
  it('offers Verify for enabled providers with nothing changed', async () => {
    render(LLMSetup);

    expect(await screen.findByRole('button', { name: 'Verify OpenAI' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Verify Claude' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });

  it('never sends the mask as the key, however often a saved provider is verified', async () => {
    const user = userEvent.setup();
    render(LLMSetup);
    const verify = await screen.findByRole('button', { name: 'Verify OpenAI' });

    for (const times of [1, 2]) {
      await waitFor(() => expect(verify).toBeEnabled());
      await user.click(verify);
      await waitFor(() => expect(llm.validateProvider).toHaveBeenCalledTimes(times));
      expect(llm.validateProvider).toHaveBeenLastCalledWith('openai', {});
    }
  });

  it('shows when a saved key no longer works', async () => {
    vi.mocked(llm.validateProvider).mockResolvedValue({ valid: false, message: 'Invalid API key' });
    const user = userEvent.setup();
    render(LLMSetup);

    const verify = await screen.findByRole('button', { name: 'Verify OpenAI' });
    await waitFor(() => expect(verify).toBeEnabled());
    await user.click(verify);

    expect(await screen.findByText('Invalid API key')).toBeInTheDocument();
    expect(screen.getByText('1 provider needs configuration')).toBeInTheDocument();
  });

  it('goes back to the saved key after cancelling an edit', async () => {
    const user = userEvent.setup();
    render(LLMSetup);
    const input = await screen.findByPlaceholderText('OpenAI key');
    await waitFor(() => expect(input).toBeEnabled());

    await user.clear(input);
    await user.type(input, 'typo');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect((input as HTMLInputElement).value).toMatch(/^•+$/));
    await user.click(screen.getByRole('button', { name: 'Verify OpenAI' }));

    expect(llm.validateProvider).toHaveBeenCalledWith('openai', {});
  });
});
