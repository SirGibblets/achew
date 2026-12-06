import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { tick } from 'svelte';
import { get } from 'svelte/store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The Chapter Search store talks to the backend over its own WebSocketManager; capture its
// message handler so tests can push page states the way the server does.
const socket = vi.hoisted(() => ({ deliver: (() => {}) as (message: unknown) => void }));

vi.mock(import('../../utils/websocket'), async (importOriginal) => {
  const actual = await importOriginal();
  class FakeManager {
    url = '';
    handleMessage: (message: unknown) => void = () => {};
    connect() {
      socket.deliver = (message) => this.handleMessage(message);
    }
    disconnect() {}
    isConnected() {
      return true;
    }
    send() {}
  }
  return { ...actual, WebSocketManager: FakeManager as unknown as typeof actual.WebSocketManager };
});

import { chapterSearch } from '../../stores/chapterSearch';
import ResultsPage from './ResultsPage.svelte';

const COMMA_SERIES = 'Envoys, Starfarers, Crossovers';

function result(
  id: string,
  name: string,
  authors: string[],
  series: { name: string; sequence?: string }[] = [],
  is_ignored = false,
) {
  return {
    id,
    name,
    author: authors.join(', '),
    authors,
    series: series[0]?.name,
    series_sequence: series[0]?.sequence,
    series_list: series,
    is_ignored,
    chapters: [{ title: '1', start_time: 0 }],
    matched_rule_ids: [],
  };
}

const RESULTS = [
  result('duo', 'Twin Orbit', ['Theo Brandt', 'Odile Vance']),
  result(
    'envoy',
    "The Envoy's Return",
    ['Mara Quill'],
    [
      { name: 'Starfarers', sequence: '7.5' },
      { name: COMMA_SERIES, sequence: '1' },
    ],
  ),
  result('drift', 'Long Drift', ['Theo Brandt']),
  result('launch', 'The Launch', ['Mara Quill'], [{ name: 'Starfarers', sequence: '1' }]),
  result('crossing', 'The Crossing', ['Mara Quill'], [{ name: 'Starfarers', sequence: '2' }]),
];

function showResults(results = RESULTS, libraryId = 'lib-1') {
  socket.deliver({
    page: 'results',
    state: { count: results.length, library_id: libraryId, library_name: 'Test Library', results, root_ruleset: null },
  });
}

function showLanding() {
  socket.deliver({ page: 'landing', state: { libraries: [], root_ruleset: null } });
}

function listedTitles(): string[] {
  return [...document.querySelectorAll('.book-list .book-title')].map((el) => el.textContent ?? '');
}

function countText(): string {
  return (document.querySelector('.result-count')?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

beforeEach(() => {
  // Point the fake socket at this store (a test may have made another), and forget saved filters
  chapterSearch.disconnect();
  chapterSearch.connect();
  localStorage.clear();
  showLanding();
  showResults();
});

describe('Chapter Search results filters', () => {
  it('narrows the list to the author picked from the Author filter', async () => {
    const user = userEvent.setup();
    render(ResultsPage);

    await user.click(screen.getByRole('button', { name: /Author:/ }));
    const options = screen.getAllByRole('option').map((o) => o.textContent?.replace(/\s+/g, ' ').trim());
    expect(options).toEqual(['Mara Quill 3', 'Theo Brandt 2', 'Odile Vance 1']);

    await user.type(screen.getByPlaceholderText('Search authors…'), 'brandt');
    await user.keyboard('{Enter}');

    expect(listedTitles()).toEqual(['Twin Orbit', 'Long Drift']);
    expect(countText()).toBe('2 of 5 books matched in Test Library');

    await user.click(screen.getByRole('button', { name: 'Clear the author filter' }));
    expect(listedTitles()).toHaveLength(5);
  });

  it('filters by a series clicked in the book details, in reading order', async () => {
    const user = userEvent.setup();
    render(ResultsPage);

    chapterSearch.setHighlightedBook('envoy');
    await tick();
    await user.click(screen.getByText(COMMA_SERIES));
    expect(listedTitles()).toEqual(["The Envoy's Return"]);

    await user.click(screen.getByText('Starfarers', { selector: '.detail-pills *' }));
    // Picking another series replaces the series filter
    expect(listedTitles()).toEqual(['The Launch', 'The Crossing', "The Envoy's Return"]);
    expect(document.querySelector('.book-item.highlighted .book-sub')?.textContent?.trim()).toBe('#7.5 • Mara Quill');
  });

  it('filters by an author clicked in the book details', async () => {
    const user = userEvent.setup();
    render(ResultsPage);

    chapterSearch.setHighlightedBook('duo');
    await tick();
    await user.click(screen.getByRole('button', { name: 'Odile Vance' }));
    expect(listedTitles()).toEqual(['Twin Orbit']);
  });

  it('keeps the filter as fixed books leave the results, then offers to show the rest', async () => {
    const user = userEvent.setup();
    render(ResultsPage);
    chapterSearch.setFilter('author', 'Theo Brandt');
    await tick();

    showResults(RESULTS.filter((b) => b.id !== 'duo'));
    await tick();
    expect(listedTitles()).toEqual(['Long Drift']);
    expect(document.querySelector('.book-item.highlighted .book-title')?.textContent).toBe('Long Drift');

    showResults(RESULTS.filter((b) => b.id !== 'duo' && b.id !== 'drift'));
    await waitFor(() => expect(screen.getByText('No books left by Theo Brandt.')).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'Show all results' }));
    expect(listedTitles()).toHaveLength(3);
  });

  it('hides the Series filter when no matched book is in a series', async () => {
    showResults([RESULTS[0], RESULTS[2]]);
    render(ResultsPage);
    await tick();

    expect(screen.getByRole('button', { name: /Author:/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Series:/ })).not.toBeInTheDocument();
  });
});

describe('Chapter Search results filters, remembered', () => {
  it('come back when the same library is searched again', async () => {
    render(ResultsPage);
    chapterSearch.setFilter('author', 'Theo Brandt');
    chapterSearch.setShowIgnored(true);

    showLanding();
    showResults();
    await tick();

    expect(listedTitles()).toEqual(['Twin Orbit', 'Long Drift']);
    expect(get(chapterSearch).showIgnored).toBe(true);
    expect(screen.getByRole('button', { name: /Author:/ })).toHaveTextContent('Theo Brandt');
  });

  it('come back after a page reload', async () => {
    chapterSearch.setFilter('series', 'Starfarers');

    // A reload starts a fresh store, which the server sends the same results
    vi.resetModules();
    const reloaded = (await import('../../stores/chapterSearch')).chapterSearch;
    expect(reloaded).not.toBe(chapterSearch);
    reloaded.connect();
    showResults();

    expect(get(reloaded).filters).toEqual({ author: null, series: 'Starfarers' });
    expect(get(reloaded).highlightedBookId).toBe('launch');
  });

  it('are kept apart for each library', async () => {
    chapterSearch.setFilter('author', 'Theo Brandt');

    showLanding();
    showResults(RESULTS, 'lib-2');
    expect(get(chapterSearch).filters).toEqual({ author: null, series: null });
    chapterSearch.setFilter('series', COMMA_SERIES);

    showLanding();
    showResults(RESULTS, 'lib-1');
    expect(get(chapterSearch).filters).toEqual({ author: 'Theo Brandt', series: null });

    showLanding();
    showResults(RESULTS, 'lib-2');
    expect(get(chapterSearch).filters).toEqual({ author: null, series: COMMA_SERIES });
  });

  it('are forgotten once cleared', async () => {
    chapterSearch.setFilter('author', 'Theo Brandt');
    chapterSearch.clearFilters();

    showLanding();
    showResults();
    expect(get(chapterSearch).filters).toEqual({ author: null, series: null });
  });
});
