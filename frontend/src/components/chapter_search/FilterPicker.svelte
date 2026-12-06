<script lang="ts">
  import { tick } from 'svelte';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import X from '@lucide/svelte/icons/x';
  import { tooltip } from '../../actions/tooltip';
  import type { FilterOption } from '../../utils/chapterSearchFilters';

  // A button that narrows the results to one value (an author or a series). It opens a
  // searchable list of the values with how many books each would show.

  interface Props {
    /** "Author" */
    label: string;
    /** "authors", for the search field and the empty-list text */
    noun: string;
    options: FilterOption[];
    value: string | null;
    onchange: (value: string | null) => void;
  }

  let { label, noun, options, value, onchange }: Props = $props();

  let open = $state(false);
  let query = $state('');
  let activeIndex = $state(0);
  let rootEl = $state<HTMLDivElement>();
  let triggerEl = $state<HTMLButtonElement>();
  let inputEl = $state<HTMLInputElement>();
  let listEl = $state<HTMLUListElement>();

  let listId = $derived(`filter-${noun}-options`);

  let shown = $derived.by(() => {
    const needle = query.trim().toLowerCase();
    return needle ? options.filter((o) => o.name.toLowerCase().includes(needle)) : options;
  });

  async function openList() {
    open = true;
    query = '';
    activeIndex = Math.max(
      0,
      options.findIndex((o) => o.name === value),
    );
    await tick();
    inputEl?.focus();
  }

  function close(refocus: boolean) {
    open = false;
    query = '';
    if (refocus) triggerEl?.focus();
  }

  function choose(name: string) {
    close(true);
    if (name !== value) onchange(name);
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (shown.length === 0) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      activeIndex = (activeIndex + step + shown.length) % shown.length;
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const option = shown[activeIndex];
      if (option) choose(option.name);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
    } else if (event.key === 'Tab') {
      close(false);
    }
  }

  // Close when the user clicks anywhere else
  $effect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootEl && !rootEl.contains(e.target as Node)) close(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  });

  $effect(() => {
    if (open && activeIndex >= 0) {
      listEl?.children[activeIndex]?.scrollIntoView({ block: 'nearest' });
    }
  });
</script>

<div class="filter-picker" bind:this={rootEl}>
  <div class="picker-group" class:active={value != null}>
    <button
      bind:this={triggerEl}
      type="button"
      class="trigger"
      aria-haspopup="listbox"
      aria-expanded={open}
      onclick={() => (open ? close(false) : openList())}
    >
      <span class="trigger-label">{label}:</span>
      <span class="trigger-value" title={value ?? undefined}>{value ?? 'All'}</span>
      <ChevronDown size="12" />
    </button>
    {#if value != null}
      <button
        type="button"
        class="clear"
        aria-label="Clear the {label.toLowerCase()} filter"
        use:tooltip={`Show every ${label.toLowerCase()}`}
        onclick={() => onchange(null)}
      >
        <X size="12" />
      </button>
    {/if}
  </div>

  {#if open}
    <div class="popover">
      <input
        bind:this={inputEl}
        bind:value={query}
        type="text"
        class="search"
        placeholder="Search {noun}…"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded="true"
        aria-controls={listId}
        aria-activedescendant={shown.length > 0 ? `${listId}-${activeIndex}` : undefined}
        autocomplete="off"
        spellcheck="false"
        oninput={() => (activeIndex = 0)}
        onkeydown={handleKeydown}
      />
      {#if shown.length === 0}
        <p class="no-options">{options.length === 0 ? `No ${noun}` : `No ${noun} match "${query.trim()}"`}</p>
      {:else}
        <ul bind:this={listEl} id={listId} class="options" role="listbox" aria-label={label}>
          {#each shown as option, i (option.name)}
            <!-- Keyboard selection goes through the search field (arrows + Enter, aria-activedescendant) -->
            <!-- svelte-ignore a11y_click_events_have_key_events -->
            <li
              id="{listId}-{i}"
              class="option"
              class:active={i === activeIndex}
              class:selected={option.name === value}
              role="option"
              aria-selected={option.name === value}
              onmousedown={(e) => e.preventDefault()}
              onclick={() => choose(option.name)}
              onmouseenter={() => (activeIndex = i)}
            >
              <span class="option-name" title={option.name}>{option.name}</span>
              <span class="option-count">{option.count}</span>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
</div>

<style>
  .filter-picker {
    position: relative;
    min-width: 0;
  }

  .picker-group {
    display: flex;
    align-items: stretch;
    min-width: 0;
    border: 1px solid var(--border-color);
    border-radius: 6px;
    background: var(--bg-secondary);
  }

  .picker-group.active {
    border-color: color-mix(in srgb, var(--accent-2) 55%, transparent);
    background: color-mix(in srgb, var(--accent-2) 10%, var(--bg-secondary));
  }

  .trigger,
  .clear {
    display: flex;
    align-items: center;
    background: none;
    border: none;
    color: var(--text-secondary);
    font-size: 0.8125rem;
    font-family: inherit;
    cursor: pointer;
  }

  .trigger {
    gap: 0.3rem;
    min-width: 0;
    padding: 0.3rem 0.6rem;
  }

  .trigger:hover,
  .clear:hover {
    color: var(--text-primary);
  }

  .trigger-label {
    flex-shrink: 0;
  }

  .trigger-value {
    max-width: 14rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-primary);
  }

  .active .trigger-value {
    font-weight: 600;
  }

  .clear {
    padding: 0 0.45rem;
    border-left: 1px solid color-mix(in srgb, var(--accent-2) 35%, transparent);
  }

  .popover {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    z-index: 1000;
    width: 300px;
    display: flex;
    flex-direction: column;
    background: var(--bg-primary);
    border: 1px solid var(--border-color);
    border-radius: 8px;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
    overflow: hidden;
  }

  .search {
    margin: 0.4rem;
    padding: 0.4rem 0.6rem;
    border: 1px solid var(--border-color);
    border-radius: 6px;
    background: var(--bg-primary);
    color: var(--text-primary);
    font-size: 0.85rem;
    font-family: inherit;
  }

  .search:focus {
    outline: none;
    border-color: var(--primary-color);
  }

  .options {
    margin: 0;
    padding: 0 0.25rem 0.25rem;
    list-style: none;
    max-height: 280px;
    overflow-y: auto;
  }

  .option {
    display: flex;
    align-items: baseline;
    gap: 0.75rem;
    padding: 0.4rem 0.5rem;
    border-radius: 4px;
    font-size: 0.85rem;
    color: var(--text-primary);
    cursor: pointer;
  }

  .option.active {
    background: var(--bg-tertiary);
  }

  .option.selected .option-name {
    font-weight: 600;
  }

  .option-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .option-count {
    flex-shrink: 0;
    font-size: 0.75rem;
    color: var(--text-secondary);
    font-variant-numeric: tabular-nums;
  }

  .no-options {
    margin: 0;
    padding: 0.5rem 0.75rem 0.75rem;
    font-size: 0.8125rem;
    color: var(--text-secondary);
  }
</style>
