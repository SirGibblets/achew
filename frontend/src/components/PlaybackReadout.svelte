<script lang="ts">
  import { tooltip } from '../actions/tooltip';
  import type { Playhead } from '../stores/audio';

  interface Props {
    playhead: Playhead;
    formatTimestamp: (seconds: number) => string;
    // Why the current position can't be used, or null when it can
    invalidReason?: string | null;
    onset?: () => void;
  }

  let { playhead, formatTimestamp, invalidReason = null, onset }: Props = $props();

  let elapsed = $derived(Math.max(0, playhead.position - playhead.start).toFixed(1));
</script>

<div class="playback-readout">
  <span class="playback-position" role="timer" aria-label="Playback position">
    {formatTimestamp(playhead.position)}
  </span>
  <span class="playback-elapsed">+{elapsed}s</span>
  <!-- The wrapper carries the tooltip because a disabled button gets no hover events.
       Preventing mousedown keeps the focus, and so the keyboard shortcuts, in the input. -->
  <span class="playback-set-wrap" use:tooltip={invalidReason ?? 'Use this position (S)'}>
    <button
      type="button"
      class="playback-set"
      disabled={invalidReason !== null}
      aria-label="Use playback position"
      onmousedown={(e) => e.preventDefault()}
      onclick={() => onset?.()}
    >
      Set
    </button>
  </span>
</div>

<style>
  .playback-readout {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    font-size: 0.875rem;
    white-space: nowrap;
  }

  .playback-position,
  .playback-elapsed {
    font-family: monospace;
    font-variant-numeric: tabular-nums;
  }

  .playback-position {
    color: var(--primary-contrast);
  }

  .playback-elapsed {
    color: var(--text-secondary);
  }

  .playback-set-wrap {
    display: inline-flex;
    margin-left: auto;
  }

  .playback-set {
    padding: 0.125rem 0.625rem;
    border: 1px solid var(--primary);
    border-radius: 0.25rem;
    background: transparent;
    color: var(--primary-contrast);
    font-size: 0.75rem;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .playback-set:hover:not(:disabled) {
    background: var(--primary);
    color: white;
  }

  .playback-set:disabled {
    border-color: var(--border-color);
    color: var(--text-muted);
    cursor: not-allowed;
  }
</style>
