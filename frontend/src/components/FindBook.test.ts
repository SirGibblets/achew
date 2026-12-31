import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import FindBook from './FindBook.svelte';

vi.mock('../utils/api', () => ({
  api: {
    session: {
      validateItem: vi.fn(),
    },
    audiobookshelf: {
      getLibraries: vi.fn(),
      searchLibrary: vi.fn(),
      getRecentlyAdded: vi.fn(),
    },
  },
}));

// The Chapter Search tab connects on mount. A real socket would reach whatever is running on
// jsdom's default origin (localhost:3000), and jsdom throws if something there answers.
vi.mock(import('../utils/websocket'), async (importOriginal) => {
  const actual = await importOriginal();
  class FakeManager {
    url = '';
    connect() {}
    disconnect() {}
    isConnected() {
      return true;
    }
    send() {}
  }
  return { ...actual, WebSocketManager: FakeManager as unknown as typeof actual.WebSocketManager };
});

import { api } from '../utils/api';

const INPUT_MODE_KEY = 'achew-last-input-mode';
const SEARCH_QUERY_KEY = 'achew-last-search-query';

function mockLibraries() {
  vi.mocked(api.audiobookshelf.getLibraries).mockResolvedValue([{ id: 'lib1', name: 'Library 1' }] as never);
}

beforeEach(() => {
  localStorage.clear();
  mockLibraries();
  vi.mocked(api.session.validateItem).mockResolvedValue({ valid: false } as never);
  vi.mocked(api.audiobookshelf.searchLibrary).mockResolvedValue({ hits: [], total: 0 } as never);
  vi.mocked(api.audiobookshelf.getRecentlyAdded).mockResolvedValue([]);
});

function recentBook(id: string, title: string) {
  return {
    id,
    addedAt: Date.now() - 2 * 86_400_000,
    updatedAt: 0,
    duration: 3600,
    media: { metadata: { title, authors: [{ id: 'a', name: 'Some Author' }] }, coverPath: '' },
  } as never;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('FindBook', () => {
  it('defaults to the Book Search tab with an empty query when nothing was saved', async () => {
    render(FindBook);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Book Search' })).toHaveClass('active'));
    expect(screen.getByPlaceholderText(/Search by title/)).toHaveValue('');
  });

  it('restores a saved search query into the input on mount', async () => {
    localStorage.setItem(INPUT_MODE_KEY, 'search');
    localStorage.setItem(SEARCH_QUERY_KEY, 'dune');

    render(FindBook);

    await waitFor(() => expect(screen.getByPlaceholderText(/Search by title/)).toHaveValue('dune'));
  });

  it('restores the Chapter Search tab as active when it was last selected', async () => {
    localStorage.setItem(INPUT_MODE_KEY, 'chapterSearch');

    render(FindBook);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Chapter Search' })).toHaveClass('active'));
    expect(screen.getByRole('button', { name: 'Book Search' })).not.toHaveClass('active');
  });

  it('persists the query as the user types and clears it via the X button', async () => {
    const user = userEvent.setup();
    render(FindBook);

    const input = screen.getByPlaceholderText(/Search by title/);
    await waitFor(() => expect(input).toBeEnabled());
    await user.type(input, 'dune');

    await waitFor(() => expect(localStorage.getItem(SEARCH_QUERY_KEY)).toBe('dune'));
    const clearBtn = await screen.findByLabelText('Clear search');

    await user.click(clearBtn);

    expect(input).toHaveValue('');
    expect(screen.queryByLabelText('Clear search')).not.toBeInTheDocument();
    await waitFor(() => expect(localStorage.getItem(SEARCH_QUERY_KEY)).toBe(''));
  });

  it('persists the active tab when switching between Book Search and Chapter Search', async () => {
    const user = userEvent.setup();
    render(FindBook);

    await user.click(screen.getByRole('button', { name: 'Chapter Search' }));
    expect(localStorage.getItem(INPUT_MODE_KEY)).toBe('chapterSearch');

    await user.click(screen.getByRole('button', { name: 'Book Search' }));
    expect(localStorage.getItem(INPUT_MODE_KEY)).toBe('search');
  });

  it('shows recently added books for the selected library while the query is blank', async () => {
    vi.mocked(api.audiobookshelf.getRecentlyAdded).mockResolvedValue([
      recentBook('b1', 'Fresh Book'),
      recentBook('b2', 'Another Arrival'),
    ]);
    const user = userEvent.setup();
    render(FindBook);

    const section = await screen.findByRole('group', { name: 'Recently added' });
    expect(api.audiobookshelf.getRecentlyAdded).toHaveBeenCalledWith('lib1');
    expect(screen.getByRole('button', { name: 'Start Fresh Book' })).toBeInTheDocument();
    expect(section).toHaveTextContent('2d ago');

    await user.type(screen.getByPlaceholderText(/Search by title/), 'du');
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Recently added' })).not.toBeInTheDocument());

    await user.clear(screen.getByPlaceholderText(/Search by title/));
    expect(await screen.findByRole('group', { name: 'Recently added' })).toBeInTheDocument();
    // Served from the per-library cache the second time.
    expect(api.audiobookshelf.getRecentlyAdded).toHaveBeenCalledTimes(1);
  });

  it('refreshes the recently added books on request', async () => {
    vi.mocked(api.audiobookshelf.getRecentlyAdded).mockResolvedValue([recentBook('b1', 'Fresh Book')]);
    const user = userEvent.setup();
    render(FindBook);

    const refresh = await screen.findByRole('button', { name: 'Refresh recently added' });

    let respond: (books: never[]) => void = () => {};
    vi.mocked(api.audiobookshelf.getRecentlyAdded).mockReturnValue(new Promise((resolve) => (respond = resolve)));
    await user.click(refresh);
    // The old list stays up meanwhile, and a second click doesn't ask twice.
    await user.click(refresh);
    expect(refresh).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: 'Start Fresh Book' })).toBeInTheDocument();
    expect(api.audiobookshelf.getRecentlyAdded).toHaveBeenCalledTimes(2);

    respond([recentBook('b2', 'Newer Book'), recentBook('b1', 'Fresh Book')]);
    expect(await screen.findByRole('button', { name: 'Start Newer Book' })).toBeInTheDocument();
    expect(refresh).toHaveAttribute('aria-busy', 'false');

    // The refreshed list is the one kept for when the query is cleared.
    const input = screen.getByPlaceholderText(/Search by title/);
    await user.type(input, 'du');
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Recently added' })).not.toBeInTheDocument());
    await user.clear(input);
    expect(await screen.findByRole('button', { name: 'Start Newer Book' })).toBeInTheDocument();
  });

  it('brings the "ago" labels up to date on refresh', async () => {
    const addedAt = Date.now() - 5 * 60_000;
    const book = () => ({ ...(recentBook('b1', 'Fresh Book') as object), addedAt }) as never;
    vi.mocked(api.audiobookshelf.getRecentlyAdded).mockImplementation(async () => [book()]);
    const user = userEvent.setup();
    render(FindBook);
    expect(await screen.findByText('5m ago')).toBeInTheDocument();

    const now = vi.spyOn(Date, 'now').mockReturnValue(addedAt + 20 * 60_000);
    try {
      await user.click(screen.getByRole('button', { name: 'Refresh recently added' }));
      expect(await screen.findByText('20m ago')).toBeInTheDocument();
    } finally {
      now.mockRestore();
    }
  });

  it('keeps the recently added books and says so when a refresh fails', async () => {
    vi.mocked(api.audiobookshelf.getRecentlyAdded).mockResolvedValue([recentBook('b1', 'Fresh Book')]);
    const user = userEvent.setup();
    render(FindBook);

    const refresh = await screen.findByRole('button', { name: 'Refresh recently added' });
    vi.mocked(api.audiobookshelf.getRecentlyAdded).mockRejectedValueOnce(new Error('nope'));
    await user.click(refresh);

    expect(await screen.findByText(/Couldn't refresh/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start Fresh Book' })).toBeInTheDocument();

    await user.click(refresh);
    await waitFor(() => expect(screen.queryByText(/Couldn't refresh/)).not.toBeInTheDocument());
  });

  it('leaves the recently added section out when nothing was added recently', async () => {
    render(FindBook);

    await waitFor(() => expect(api.audiobookshelf.getRecentlyAdded).toHaveBeenCalled());
    expect(screen.queryByRole('group', { name: 'Recently added' })).not.toBeInTheDocument();
  });

  it('does not show recently added books under a saved query', async () => {
    localStorage.setItem(SEARCH_QUERY_KEY, 'dune');
    vi.mocked(api.audiobookshelf.getRecentlyAdded).mockResolvedValue([recentBook('b1', 'Fresh Book')]);
    render(FindBook);

    await waitFor(() => expect(api.audiobookshelf.getRecentlyAdded).toHaveBeenCalled());
    expect(screen.queryByRole('group', { name: 'Recently added' })).not.toBeInTheDocument();
  });

  describe('when Audiobookshelf cannot be used', () => {
    const REJECTED = "Audiobookshelf rejected Achew's API key.";

    it.each(['search', 'chapterSearch'])('explains it in place of the %s tab', async (mode) => {
      localStorage.setItem(INPUT_MODE_KEY, mode);
      vi.mocked(api.audiobookshelf.getLibraries).mockRejectedValue(new Error(REJECTED));
      const onopenabssetup = vi.fn();
      const user = userEvent.setup();
      render(FindBook, { onopenabssetup });

      expect(await screen.findByRole('alert')).toHaveTextContent(REJECTED);
      expect(screen.queryByRole('button', { name: 'Book Search' })).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Audiobookshelf Setup' }));
      expect(onopenabssetup).toHaveBeenCalled();
    });

    it('brings the search back once a retry succeeds', async () => {
      vi.mocked(api.audiobookshelf.getLibraries).mockRejectedValueOnce(new Error(REJECTED));
      const user = userEvent.setup();
      render(FindBook);

      await user.click(await screen.findByRole('button', { name: 'Try Again' }));

      await waitFor(() => expect(screen.getByPlaceholderText(/Search by title/)).toBeEnabled());
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('notices a connection that breaks while the page is open', async () => {
      const user = userEvent.setup();
      render(FindBook);
      const input = screen.getByPlaceholderText(/Search by title/);
      await waitFor(() => expect(input).toBeEnabled());

      vi.mocked(api.audiobookshelf.getLibraries).mockRejectedValue(new Error(REJECTED));
      vi.mocked(api.audiobookshelf.searchLibrary).mockRejectedValue(new Error(REJECTED));
      await user.type(input, 'dune');

      expect(await screen.findByRole('alert', undefined, { timeout: 2000 })).toHaveTextContent(REJECTED);
    });

    it('keeps the search when only the search failed', async () => {
      const user = userEvent.setup();
      render(FindBook);
      const input = screen.getByPlaceholderText(/Search by title/);
      await waitFor(() => expect(input).toBeEnabled());

      vi.mocked(api.audiobookshelf.searchLibrary).mockRejectedValue(new Error('Failed to search library'));
      await user.type(input, 'dune');

      expect(await screen.findByText(/Search failed/, undefined, { timeout: 2000 })).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });
});
