<script lang="ts">
  import { onMount } from 'svelte';
  import { api } from '../utils/api';
  import DocLink from './DocLink.svelte';

  import Check from '@lucide/svelte/icons/check';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Headphones from '@lucide/svelte/icons/headphones';
  import Info from '@lucide/svelte/icons/info';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';

  interface Props {
    onabsconfigured?: () => void;
  }

  let { onabsconfigured }: Props = $props();

  interface ValidationStatus {
    state: 'success' | 'error' | 'subtle';
    message: string;
  }

  interface ABSSetupResponse {
    success: boolean;
    message?: string;
    errors?: { abs?: string };
  }

  let absUrl = $state('');
  let absApiKey = $state('');
  let loading = $state(false);
  let validationStatus = $state<ValidationStatus>({ state: 'subtle', message: 'Not Configured' });
  let verifying = $state(false);
  // Drops the result of a check whose URL or key has been edited since
  let verifyRequest = 0;
  let configLoaded = $state(false);
  let isInitialSetup = $state(false);

  async function loadConfig() {
    try {
      loading = true;
      const data = await api.config.getABS();

      isInitialSetup = !(data.validated && data.url && data.api_key === '***');

      absUrl = data.url;
      if (data.api_key === '***') {
        absApiKey = '••••••••••••••••••••••••••••••••••••••••••••••••••••';
        // Being configured once doesn't mean the key still works, so check it now
        if (data.url) void handleVerify();
      } else {
        absApiKey = '';
        validationStatus = { state: 'subtle', message: 'Not Configured' };
      }
    } catch (error) {
      console.error('Failed to load ABS config:', error);
    } finally {
      loading = false;
      configLoaded = true;
    }
  }

  async function handleVerify() {
    const request = ++verifyRequest;
    verifying = true;
    validationStatus = { state: 'subtle', message: 'Verifying…' };

    let status: ValidationStatus;
    try {
      const result = await api.config.validateABS(absUrl.trim(), absApiKey.trim());
      status = result.valid
        ? { state: 'success', message: 'Connected' }
        : { state: 'error', message: result.message || 'Verification failed' };
    } catch (error) {
      console.error('Error verifying the ABS connection:', error);
      status = { state: 'error', message: error instanceof Error ? error.message : 'Network error' };
    }

    if (request !== verifyRequest) return;
    validationStatus = status;
    verifying = false;
  }

  function handleInput() {
    verifyRequest++;
    verifying = false;
    validationStatus = { state: 'subtle', message: 'Not Verified' };
  }

  async function handleVerifyAndSave() {
    // This does its own check, so a separate one still running no longer matters
    verifyRequest++;
    verifying = false;
    try {
      loading = true;

      const urlToSend = absUrl.trim();
      const apiKeyToSend = absApiKey.startsWith('••••') ? absApiKey : absApiKey.trim();

      const response = await fetch('/api/config/abs/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'verify_and_save',
          url: urlToSend,
          api_key: apiKeyToSend,
        }),
      });

      const data = (await response.json()) as ABSSetupResponse;

      if (data.success) {
        onabsconfigured?.();
      } else {
        if (data.errors?.abs) {
          validationStatus = { state: 'error', message: data.errors.abs };
        } else {
          validationStatus = { state: 'error', message: data.message ?? 'Verification failed' };
        }
      }
    } catch (error) {
      console.error('Error in verify and save:', error);
      validationStatus = { state: 'error', message: 'Network error' };
    } finally {
      loading = false;
    }
  }

  async function handleCancel() {
    try {
      loading = true;
      const response = await fetch('/api/config/abs/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel', url: '', api_key: '' }),
      });

      if (response.ok) {
        onabsconfigured?.();
      }
    } catch (error) {
      console.error('Error cancelling ABS setup:', error);
    } finally {
      loading = false;
    }
  }

  let showCancelButton = $derived(configLoaded && !isInitialSetup);
  let cancelDisabled = $derived(loading);

  onMount(() => {
    void loadConfig();
  });
</script>

<div class="abs-setup-container">
  <div class="setup-header">
    <svg width="0" height="0" style="position: absolute;">
      <defs>
        <radialGradient id="headphone-gradient" cx="0%" cy="0%" fr="35%" r="136%">
          <stop offset="0%" style="stop-color: var(--accent-gradient-start);" />
          <stop offset="100%" style="stop-color: var(--accent-gradient-end);" />
        </radialGradient>
      </defs>
    </svg>

    <div class="header-icon">
      <div class="gradient-icon">
        <Headphones size="48" />
      </div>
    </div>
    <h1>
      Audiobookshelf Setup <DocLink
        path="/installation/first-run/#audiobookshelf-setup"
        featureName="Audiobookshelf Setup"
        size="16"
      />
    </h1>
    <p class="required-label">REQUIRED</p>
  </div>

  <div class="setup-form">
    <div class="provider-section">
      <div class="provider-header">
        <div class="provider-info">
          <div class="provider-title-row">
            <h2>Audiobookshelf Server</h2>
            <div class="provider-status {validationStatus.state}" role="status">
              <div class="status-icon">
                {#if validationStatus.state === 'success'}
                  <Check size="16" />
                {:else if validationStatus.state === 'error'}
                  <TriangleAlert size="16" />
                {:else}
                  <Info size="16" />
                {/if}
              </div>
              <span class="status-text">{validationStatus.message}</span>
            </div>
          </div>
          <p class="provider-desc">Enter your Audiobookshelf URL and API key.</p>
          <p class="api-key-help">
            <a
              class="api-key-help"
              href="https://www.audiobookshelf.org/guides/api-keys/#creating-api-keys"
              target="_blank"
              rel="noopener noreferrer"
            >
              How do I create an API key?
              <ExternalLink size="12" />
            </a>
          </p>
        </div>
      </div>

      <div class="provider-form">
        <div class="form-group">
          <p class="field-hint">Server URL</p>
          <input
            id="abs-url"
            type="url"
            autocomplete="off"
            data-1p-ignore
            data-lpignore="true"
            data-bwignore
            data-form-type="other"
            bind:value={absUrl}
            oninput={handleInput}
            placeholder="Include the http/https scheme, e.g. https://abs.your-server.com"
            disabled={loading}
          />
        </div>

        <div class="form-group">
          <p class="field-hint">API Key</p>
          <input
            id="abs-api-key"
            type="text"
            autocomplete="off"
            data-1p-ignore
            data-lpignore="true"
            data-bwignore
            data-form-type="other"
            bind:value={absApiKey}
            oninput={handleInput}
            placeholder="*******"
            disabled={loading}
          />
        </div>

        <div class="provider-actions">
          <button class="btn btn-cancel verify-btn" disabled={loading || verifying} onclick={handleVerify}>
            {#if verifying}
              <span class="btn-spinner"></span>
              Verifying…
            {:else}
              Verify
            {/if}
          </button>
        </div>
      </div>
    </div>

    <div class="form-actions">
      {#if showCancelButton}
        <button class="btn btn-cancel" disabled={cancelDisabled} onclick={handleCancel}> Cancel </button>
      {/if}
      <button class="btn btn-verify" disabled={loading} onclick={handleVerifyAndSave}>
        {#if loading}
          <span class="btn-spinner"></span>
          Saving…
        {:else}
          {isInitialSetup ? 'Continue' : 'Done'}
        {/if}
      </button>
    </div>
  </div>
</div>

<style>
  .abs-setup-container {
    width: 100%;
    max-width: 700px;
    margin: 0 auto;
  }

  .api-key-help {
    font-size: 0.75rem;
    display: flex;
    align-items: center;
    gap: 0.25rem;
    color: var(--primary-color);
    margin-top: 0.25rem;
  }

  .api-key-help a {
    margin: 0;
    text-decoration: none;
  }

  .api-key-help a:hover {
    text-decoration: underline;
  }

  .setup-header {
    text-align: center;
    margin-bottom: 3rem;
  }

  .header-icon {
    margin-bottom: 1rem;
    display: flex;
    justify-content: center;
  }

  .gradient-icon :global(svg) {
    stroke: url(#headphone-gradient);
  }

  .setup-header h1 {
    margin: 0 0 0.5rem 0;
    color: var(--text-primary);
    font-size: 1.75rem;
    font-weight: 600;
  }

  .setup-form {
    display: flex;
    flex-direction: column;
    gap: 2rem;
  }

  .provider-section {
    background: linear-gradient(
      135deg,
      color-mix(in srgb, var(--accent-1) 14%, transparent) 0%,
      color-mix(in srgb, var(--accent-2) 10%, transparent) 100%
    );
    border: 1px solid color-mix(in srgb, var(--accent-1) 20%, transparent);
    border-radius: 16px;
    padding: 1.5rem;
    transition: all 0.2s ease;
  }

  .provider-header {
    margin-bottom: 1.25rem;
  }

  .provider-title-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 0.25rem;
    gap: 1rem;
  }

  .provider-info h2 {
    margin: 0;
    color: var(--text-primary);
    font-size: 1.25rem;
    font-weight: 600;
  }

  .provider-desc {
    margin: 0;
    color: var(--text-secondary);
    font-size: 0.9rem;
  }

  .provider-status {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.85rem;
    font-weight: 500;
    transition: all 0.2s ease;
    white-space: nowrap;
  }

  .provider-status.success {
    color: var(--success);
  }

  .provider-status.error {
    color: var(--danger);
  }

  .provider-status.subtle {
    color: var(--text-secondary);
  }

  .status-icon {
    display: flex;
    align-items: center;
    flex-shrink: 0;
  }

  .status-text {
    white-space: nowrap;
  }

  .provider-form {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .form-group {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    margin-bottom: 0;
  }

  .provider-actions {
    display: flex;
    justify-content: flex-end;
    margin-top: 0.25rem;
  }

  .verify-btn {
    padding: 0.5rem 1rem;
    font-size: 0.9rem;
    border: 0.05rem solid color-mix(in srgb, var(--text-secondary) 45%, transparent);
  }

  .field-hint {
    font-size: 0.8rem;
    margin: 0 0 0 0.25rem;
  }

  .spinner {
    width: 16px;
    height: 16px;
    border: 2px solid transparent;
    border-radius: 50%;
    animation: spin 1s linear infinite;
    flex-shrink: 0;
  }

  .required-label {
    color: var(--primary-color);
    font-weight: 600;
    font-size: 0.75rem;
    margin-top: -0.25rem;
  }

  @keyframes spin {
    0% {
      transform: rotate(0deg);
    }
    100% {
      transform: rotate(360deg);
    }
  }

  .form-actions {
    margin-top: 1rem;
    display: flex;
    justify-content: center;
    gap: 1rem;
  }

  @media (max-width: 768px) {
    .abs-setup-container {
      margin: 1rem;
    }

    .setup-header h1 {
      font-size: 1.5rem;
    }

    .provider-title-row {
      flex-direction: column;
      align-items: flex-start;
      gap: 0.5rem;
    }

    .provider-status {
      align-self: flex-end;
      font-size: 0.8rem;
    }

    .form-actions {
      flex-direction: column;
      gap: 0.75rem;
    }
  }
</style>
