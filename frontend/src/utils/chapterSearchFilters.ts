// Author and series filters for the Chapter Search results page, so a long result can be
// worked through one author or one series at a time.

export interface ResultSeries {
  name: string;
  sequence?: string | null;
}

/** The parts of a Chapter Search result the filters look at. */
export interface FilterableBook {
  id: string;
  /** Every author's name (`author` is ABS's ", "-joined string, which can't be split safely) */
  authors?: string[];
  /** Every series the book is in, in ABS's order */
  series_list?: ResultSeries[];
  is_ignored: boolean;
}

export type FilterKind = 'author' | 'series';

export interface ResultFilters {
  author: string | null;
  series: string | null;
}

export interface FilterOption {
  name: string;
  /** Books this choice would show */
  count: number;
}

export const NO_FILTERS: ResultFilters = { author: null, series: null };

/** How the results page is narrowed: what the browser remembers for each library. */
export interface ResultsView {
  filters: ResultFilters;
  showIgnored: boolean;
}

export const DEFAULT_VIEW: ResultsView = { filters: NO_FILTERS, showIgnored: false };

// localStorage key holding each library's view as { [libraryId]: { author, series, showIgnored } }.
// Kept like a rule would be: it lasts across page reloads and new searches of the same library.
export const SAVED_VIEWS_KEY = 'achew-chapter-search-filters';

function readSavedViews(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SAVED_VIEWS_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The view saved for a library; anything missing or malformed reads as unfiltered. */
export function loadView(libraryId: string | null): ResultsView {
  if (libraryId == null) return DEFAULT_VIEW;
  const saved = readSavedViews()[libraryId];
  if (!saved || typeof saved !== 'object') return DEFAULT_VIEW;
  const { author, series, showIgnored } = saved as Record<string, unknown>;
  return {
    filters: {
      author: typeof author === 'string' ? author : null,
      series: typeof series === 'string' ? series : null,
    },
    showIgnored: showIgnored === true,
  };
}

/** Remember a library's view; an unfiltered one is forgotten rather than stored. */
export function saveView(libraryId: string | null, view: ResultsView): void {
  if (libraryId == null) return;
  const views = readSavedViews();
  if (hasFilters(view.filters) || view.showIgnored) {
    views[libraryId] = { author: view.filters.author, series: view.filters.series, showIgnored: view.showIgnored };
  } else {
    delete views[libraryId];
  }
  try {
    if (Object.keys(views).length > 0) {
      localStorage.setItem(SAVED_VIEWS_KEY, JSON.stringify(views));
    } else {
      localStorage.removeItem(SAVED_VIEWS_KEY);
    }
  } catch {
    // Storage full or unavailable: the view just isn't remembered
  }
}

export function bookAuthors(book: FilterableBook): string[] {
  return book.authors ?? [];
}

export function bookSeries(book: FilterableBook): ResultSeries[] {
  return book.series_list ?? [];
}

export function hasFilters(filters: ResultFilters): boolean {
  return filters.author != null || filters.series != null;
}

export function matchesFilters(book: FilterableBook, filters: ResultFilters): boolean {
  if (filters.author != null && !bookAuthors(book).includes(filters.author)) return false;
  if (filters.series != null && !bookSeries(book).some((s) => s.name === filters.series)) return false;
  return true;
}

/** The leading number of a series sequence ("7.5" → 7.5, "1-3" → 1); unnumbered books sort last. */
export function sequenceNumber(sequence: string | null | undefined): number {
  const match = /^\s*(\d+(?:\.\d+)?)/.exec(sequence ?? '');
  return match ? parseFloat(match[1]) : Infinity;
}

/**
 * The books that pass the filters. With a series filter they come in series order; books with
 * the same number (or none) keep the order they had.
 */
export function applyFilters<T extends FilterableBook>(books: T[], filters: ResultFilters): T[] {
  const kept = hasFilters(filters) ? books.filter((b) => matchesFilters(b, filters)) : books;
  const series = filters.series;
  if (series == null) return kept;
  return kept
    .map((book, index) => ({
      book,
      index,
      number: sequenceNumber(bookSeries(book).find((s) => s.name === series)?.sequence),
    }))
    .sort((a, b) => (a.number === b.number ? a.index - b.index : a.number - b.number))
    .map(({ book }) => book);
}

/**
 * The choices for one filter, each with how many listed books it would show. Counts respect the
 * other filter (so the two narrow together) and only include ignored books while those are shown.
 * Choices with the most books come first. The current choice stays listed even with no books
 * left, so the picker can still show it.
 */
export function filterOptions(
  books: FilterableBook[],
  kind: FilterKind,
  filters: ResultFilters,
  showIgnored: boolean,
): FilterOption[] {
  const other: ResultFilters = kind === 'author' ? { ...filters, author: null } : { ...filters, series: null };
  const counts = new Map<string, number>();
  for (const book of books) {
    if (book.is_ignored && !showIgnored) continue;
    if (!matchesFilters(book, other)) continue;
    const names = kind === 'author' ? bookAuthors(book) : bookSeries(book).map((s) => s.name);
    for (const name of new Set(names)) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const selected = filters[kind];
  if (selected != null && !counts.has(selected)) counts.set(selected, 0);
  return [...counts]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * The line under a book's title in the list. Normally its authors and first series with the
 * book's number ("Mara Quill • Starfarers #3"); while filtering by a series, which every
 * listed book is in, its number in that series comes first instead, so a narrow list doesn't
 * cut it off ("#3 • Mara Quill").
 */
export function bookSubtitle(book: FilterableBook & { author?: string }, series: string | null): string {
  if (series != null) {
    const sequence = bookSeries(book).find((s) => s.name === series)?.sequence;
    return [sequence ? `#${sequence}` : '', book.author ?? ''].filter(Boolean).join(' • ') || '—';
  }
  const first = bookSeries(book)[0];
  const label = first ? (first.sequence ? `${first.name} #${first.sequence}` : first.name) : '';
  return [book.author ?? '', label].filter(Boolean).join(' • ') || '—';
}
