<script lang="ts">
  import DocLink from './DocLink.svelte';

  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import Settings from '@lucide/svelte/icons/settings';
  import Unplug from '@lucide/svelte/icons/unplug';

  interface Props {
    message: string;
    retrying?: boolean;
    onretry?: () => void;
    onopensetup?: () => void;
  }

  let { message, retrying = false, onretry, onopensetup }: Props = $props();
</script>

<section class="connection-problem" role="alert">
  <div class="problem-icon">
    <Unplug size="32" />
  </div>
  <h2>Can't connect to Audiobookshelf</h2>
  <p>{message}</p>

  <div class="problem-actions">
    <button type="button" class="btn btn-cancel" disabled={retrying} onclick={onretry}>
      <RefreshCw size="16" />
      {retrying ? 'Trying…' : 'Try Again'}
    </button>
    <button type="button" class="btn btn-verify" onclick={onopensetup}>
      <Settings size="16" />
      Audiobookshelf Setup
    </button>
  </div>

  <div class="problem-docs">
    <DocLink
      path="/troubleshooting/common-issues/#cant-connect-to-audiobookshelf"
      text="Troubleshooting"
      featureName="Audiobookshelf connection problems"
    />
  </div>
</section>

<style>
  .connection-problem {
    box-sizing: border-box;
    width: 100%;
    max-width: 600px;
    padding: 2rem 1.5rem;
    text-align: center;
    background: var(--bg-card);
    border: 1px solid var(--border-color);
    border-radius: 16px;
  }

  .problem-icon {
    display: flex;
    justify-content: center;
    margin-bottom: 0.75rem;
    color: var(--warning);
  }

  h2 {
    margin: 0 0 0.5rem;
    color: var(--text-primary);
    font-size: 1.25rem;
    font-weight: 600;
  }

  p {
    margin: 0 auto;
    max-width: 440px;
    color: var(--text-secondary);
    font-size: 0.95rem;
    line-height: 1.45;
  }

  .problem-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.75rem;
    margin-top: 1.5rem;
  }

  .problem-actions .btn {
    padding: 0.6rem 1.1rem;
    font-size: 0.9rem;
  }

  .problem-docs {
    margin-top: 1.25rem;
    font-size: 0.85rem;
  }
</style>
