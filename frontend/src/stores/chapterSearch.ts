import { writable } from 'svelte/store';
import { WebSocketManager } from '../utils/websocket';
import { applyFilters, loadView, NO_FILTERS, saveView } from '../utils/chapterSearchFilters';
import type { FilterKind, ResultFilters, ResultSeries } from '../utils/chapterSearchFilters';
import type { RuleSet } from '../types/rules';

const WS_BASE = window.location.origin.replace(/^http/, 'ws').replace(/^https/, 'wss');

interface SearchProgress {
  current: number;
  total: number;
}

interface SearchResultBook {
  id: string;
  name: string;
  author?: string;
  authors?: string[];
  series?: string;
  series_sequence?: string;
  series_list?: ResultSeries[];
  subtitle?: string;
  duration?: number;
  num_audio_files?: number;
  has_cover?: boolean;
  is_ignored: boolean;
  chapters?: unknown[];
  matched_rule_ids?: string[];
  [key: string]: unknown;
}

interface ChapterSearchLibrary {
  id: string;
  name: string;
  [key: string]: unknown;
}

interface ChapterSearchState {
  page: 'landing' | 'searching' | 'results' | 'stats';
  libraries: ChapterSearchLibrary[];
  rootRuleset: RuleSet | null;
  currentTask: string | null;
  progress: SearchProgress | null;
  count: number;
  /** The library the results are from (null before any results) */
  libraryId: string | null;
  libraryName: string | null;
  results: SearchResultBook[];
  stats: unknown;
  highlightedBookId: string | null;
  showIgnored: boolean;
  /**
   * This browser's author/series filters on the results. They and `showIgnored` are saved per
   * library (`saveView`), so they come back after a page reload or a new search of that library.
   */
  filters: ResultFilters;
}

interface PageMessage {
  page?: string;
  state?: Record<string, unknown>;
}

function createChapterSearchStore() {
  const { subscribe, update } = writable<ChapterSearchState>({
    page: 'landing',
    libraries: [],
    rootRuleset: null,
    currentTask: null,
    progress: null,
    count: 0,
    libraryId: null,
    libraryName: null,
    results: [],
    stats: null,
    highlightedBookId: null,
    showIgnored: false,
    filters: NO_FILTERS,
  });

  let ws: WebSocketManager | null = null;

  function _buildWsUrl() {
    return `${WS_BASE}/ws/chapter-search`;
  }

  function connect() {
    if (ws && ws.isConnected()) return;

    ws = new WebSocketManager();
    ws.url = _buildWsUrl();

    ws.handleMessage = (raw: unknown) => {
      try {
        const { page, state } = (raw ?? {}) as PageMessage;
        if (!page || !state) return;

        if (page === 'landing') {
          update((s) => ({
            ...s,
            page: 'landing',
            libraries: (state.libraries as ChapterSearchLibrary[] | undefined) ?? [],
            rootRuleset: (state.root_ruleset as RuleSet | null | undefined) ?? null,
            results: [],
            count: 0,
            libraryId: null,
            libraryName: null,
            highlightedBookId: null,
            filters: NO_FILTERS,
          }));
        } else if (page === 'searching') {
          update((s) => ({
            ...s,
            page: 'searching',
            currentTask: (state.current_task as string | null | undefined) ?? null,
            progress: (state.progress as SearchProgress | null | undefined) ?? null,
          }));
        } else if (page === 'stats') {
          update((s) => ({
            ...s,
            page: 'stats',
            stats: state.stats ?? null,
            libraryName: (state.library_name as string | null | undefined) ?? null,
          }));
        } else if (page === 'results') {
          const results = (state.results as SearchResultBook[] | undefined) ?? [];
          const libraryId = (state.library_id as string | null | undefined) ?? null;
          update((s) => {
            const alreadyOnResults = s.page === 'results' && s.libraryId === libraryId;
            // Arriving at results (a search, a refresh, a page reload) restores the library's saved view
            const view = alreadyOnResults ? { filters: s.filters, showIgnored: s.showIgnored } : loadView(libraryId);
            const shown = applyFilters(results, view.filters);
            const firstNonIgnored = shown.find((b) => !b.is_ignored) ?? null;
            const prevBookStillExists =
              alreadyOnResults && s.highlightedBookId != null && shown.some((b) => b.id === s.highlightedBookId);
            return {
              ...s,
              page: 'results',
              count: (state.count as number | undefined) ?? 0,
              libraryId,
              libraryName: (state.library_name as string | null | undefined) ?? null,
              results,
              rootRuleset: (state.root_ruleset as RuleSet | null | undefined) ?? s.rootRuleset,
              highlightedBookId: prevBookStillExists
                ? s.highlightedBookId
                : firstNonIgnored
                  ? firstNonIgnored.id
                  : null,
              showIgnored: view.showIgnored,
              filters: view.filters,
            };
          });
        }
      } catch (e) {
        console.error('Chapter search WS parse error:', e);
      }
    };

    ws.connect();
  }

  function disconnect() {
    if (ws) {
      ws.disconnect();
      ws = null;
    }
  }

  function _send(action: string, extra: Record<string, unknown> = {}) {
    if (ws && ws.isConnected()) {
      ws.send(JSON.stringify({ action, ...extra }));
    } else {
      console.warn('Chapter search WS not connected');
    }
  }

  function startSearch(libraryId: string, libraryName: string) {
    _send('start_search', { library_id: libraryId, library_name: libraryName });
  }

  function startStats(libraryId: string, libraryName: string) {
    _send('start_stats', { library_id: libraryId, library_name: libraryName });
  }

  function cancel() {
    _send('cancel');
  }

  function backToLanding() {
    _send('back_to_landing');
  }

  function refreshResults() {
    _send('refresh_results');
  }

  async function saveRuleset(ruleset: RuleSet) {
    try {
      const resp = await fetch('/api/chapter-search/ruleset', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ruleset }),
      });
      if (!resp.ok) {
        console.error('Failed to save ruleset:', resp.status);
      }
    } catch (e) {
      console.error('Error saving ruleset:', e);
    }
  }

  async function toggleIgnore(bookId: string) {
    try {
      await fetch(`/api/chapter-search/ignore/${bookId}`, { method: 'POST' });
    } catch (e) {
      console.error('Error toggling ignore:', e);
    }
  }

  async function clearCache(libraryId: string | null = null): Promise<boolean> {
    try {
      const resp = await fetch('/api/chapter-search/clear-cache', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ library_id: libraryId }),
      });
      return resp.ok;
    } catch (e) {
      console.error('Error clearing cache:', e);
      return false;
    }
  }

  function setHighlightedBook(bookId: string | null) {
    update((s) => ({ ...s, highlightedBookId: bookId }));
  }

  function setShowIgnored(show: boolean) {
    update((s) => {
      saveView(s.libraryId, { filters: s.filters, showIgnored: show });
      const newState = { ...s, showIgnored: show };
      if (!show && s.highlightedBookId) {
        const shown = applyFilters(s.results, s.filters);
        const highlighted = shown.find((b) => b.id === s.highlightedBookId);
        if (highlighted && highlighted.is_ignored) {
          const idx = shown.findIndex((b) => b.id === s.highlightedBookId);
          const after = shown.slice(idx + 1).find((b) => !b.is_ignored);
          const before = shown
            .slice(0, idx)
            .reverse()
            .find((b) => !b.is_ignored);
          newState.highlightedBookId = (after ?? before)?.id ?? null;
        }
      }
      return newState;
    });
  }

  /** Filter the results by one author or series (null clears it), keeping the highlighted book if it's still listed. */
  function setFilter(kind: FilterKind, value: string | null) {
    update((s) => {
      const filters = { ...s.filters, [kind]: value };
      saveView(s.libraryId, { filters, showIgnored: s.showIgnored });
      const shown = applyFilters(s.results, filters);
      const listed = s.showIgnored ? shown : shown.filter((b) => !b.is_ignored);
      const keep = s.highlightedBookId != null && listed.some((b) => b.id === s.highlightedBookId);
      return { ...s, filters, highlightedBookId: keep ? s.highlightedBookId : (listed[0]?.id ?? null) };
    });
  }

  function clearFilters() {
    update((s) => {
      saveView(s.libraryId, { filters: NO_FILTERS, showIgnored: s.showIgnored });
      return { ...s, filters: NO_FILTERS };
    });
  }

  return {
    subscribe,
    connect,
    disconnect,
    startSearch,
    startStats,
    cancel,
    backToLanding,
    refreshResults,
    saveRuleset,
    toggleIgnore,
    clearCache,
    setHighlightedBook,
    setShowIgnored,
    setFilter,
    clearFilters,
  };
}

export const chapterSearch = createChapterSearchStore();
