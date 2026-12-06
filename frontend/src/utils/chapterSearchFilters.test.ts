import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyFilters,
  bookSubtitle,
  DEFAULT_VIEW,
  filterOptions,
  loadView,
  NO_FILTERS,
  SAVED_VIEWS_KEY,
  saveView,
  sequenceNumber,
} from './chapterSearchFilters';
import type { FilterableBook, ResultSeries } from './chapterSearchFilters';

function book(id: string, authors: string[], series: ResultSeries[] = [], is_ignored = false): FilterableBook {
  return { id, authors, series_list: series, is_ignored };
}

// A series whose own name contains ", " (as in a real ABS library): only the lists keep it whole
const COMMA_SERIES = 'Envoys, Starfarers, Crossovers';

const books = [
  book(
    'envoy',
    ['Mara Quill'],
    [
      { name: 'Starfarers', sequence: '7.5' },
      { name: COMMA_SERIES, sequence: '1' },
    ],
  ),
  book('s1', ['Mara Quill'], [{ name: 'Starfarers', sequence: '1' }]),
  book('s10', ['Mara Quill'], [{ name: 'Starfarers', sequence: '10' }]),
  book('duo', ['Theo Brandt', 'Odile Vance']),
  book('solo', ['Theo Brandt'], [], true),
  book('extra', ['Mara Quill'], [{ name: 'Starfarers' }]),
];

const ids = (list: FilterableBook[]) => list.map((b) => b.id);

describe('applyFilters', () => {
  it('returns every book without filters', () => {
    expect(applyFilters(books, NO_FILTERS)).toBe(books);
  });

  it('finds a co-written book under each of its authors', () => {
    expect(ids(applyFilters(books, { author: 'Odile Vance', series: null }))).toEqual(['duo']);
    expect(ids(applyFilters(books, { author: 'Theo Brandt', series: null }))).toEqual(['duo', 'solo']);
  });

  it('matches a whole name, not part of one', () => {
    expect(applyFilters(books, { author: 'Brandt', series: null })).toEqual([]);
    expect(ids(applyFilters(books, { author: null, series: COMMA_SERIES }))).toEqual(['envoy']);
  });

  it('lists a series in reading order, numbered books first', () => {
    expect(ids(applyFilters(books, { author: null, series: 'Starfarers' }))).toEqual(['s1', 'envoy', 's10', 'extra']);
  });

  it('combines both filters', () => {
    expect(ids(applyFilters(books, { author: 'Theo Brandt', series: 'Starfarers' }))).toEqual([]);
    expect(ids(applyFilters(books, { author: 'Mara Quill', series: COMMA_SERIES }))).toEqual(['envoy']);
  });
});

describe('sequenceNumber', () => {
  it('reads the leading number of a sequence', () => {
    expect(sequenceNumber('7.5')).toBe(7.5);
    expect(sequenceNumber('1-3')).toBe(1);
    expect(sequenceNumber(' 12 ')).toBe(12);
    expect(sequenceNumber('Prequel')).toBe(Infinity);
    expect(sequenceNumber(null)).toBe(Infinity);
  });
});

describe('filterOptions', () => {
  it('counts listed books per author, most first, leaving out ignored ones', () => {
    expect(filterOptions(books, 'author', NO_FILTERS, false)).toEqual([
      { name: 'Mara Quill', count: 4 },
      { name: 'Odile Vance', count: 1 },
      { name: 'Theo Brandt', count: 1 },
    ]);
  });

  it('counts ignored books while they are shown', () => {
    expect(filterOptions(books, 'author', NO_FILTERS, true)).toContainEqual({ name: 'Theo Brandt', count: 2 });
  });

  it('counts within the other filter', () => {
    expect(filterOptions(books, 'series', { author: 'Theo Brandt', series: null }, false)).toEqual([]);
    expect(filterOptions(books, 'author', { author: null, series: COMMA_SERIES }, false)).toEqual([
      { name: 'Mara Quill', count: 1 },
    ]);
  });

  it('counts a book once per series even if ABS lists it twice', () => {
    const twice = book(
      'dup',
      ['X'],
      [
        { name: 'Saga', sequence: '1' },
        { name: 'Saga', sequence: '1' },
      ],
    );
    expect(filterOptions([twice], 'series', NO_FILTERS, false)).toEqual([{ name: 'Saga', count: 1 }]);
  });

  it('keeps the current choice listed when none of its books are left', () => {
    expect(filterOptions(books, 'author', { author: 'Gone Author', series: null }, false)).toContainEqual({
      name: 'Gone Author',
      count: 0,
    });
  });
});

describe('bookSubtitle', () => {
  const envoy = { ...books[0], author: 'Mara Quill' };

  it('shows the authors and the first series with its number', () => {
    expect(bookSubtitle(envoy, null)).toBe('Mara Quill • Starfarers #7.5');
    expect(bookSubtitle({ ...books[5], author: 'Mara Quill' }, null)).toBe('Mara Quill • Starfarers');
    expect(bookSubtitle({ ...books[3], author: 'Theo Brandt, Odile Vance' }, null)).toBe('Theo Brandt, Odile Vance');
    expect(bookSubtitle({ ...books[3], authors: [] }, null)).toBe('—');
  });

  it("puts the book's number in the filtered series first", () => {
    expect(bookSubtitle(envoy, COMMA_SERIES)).toBe('#1 • Mara Quill');
    expect(bookSubtitle(envoy, 'Starfarers')).toBe('#7.5 • Mara Quill');
    expect(bookSubtitle({ ...books[5], author: 'Mara Quill' }, 'Starfarers')).toBe('Mara Quill');
  });
});

describe('saved views', () => {
  beforeEach(() => localStorage.clear());

  it("round-trips a library's filters and Show ignored", () => {
    const view = { filters: { author: 'Theo Brandt', series: COMMA_SERIES }, showIgnored: true };
    saveView('lib-1', view);
    expect(loadView('lib-1')).toEqual(view);
    expect(loadView('lib-2')).toEqual(DEFAULT_VIEW);
  });

  it('forgets a library once its view is back to the default', () => {
    saveView('lib-1', { filters: { author: 'A', series: null }, showIgnored: false });
    saveView('lib-2', { filters: NO_FILTERS, showIgnored: true });
    saveView('lib-1', DEFAULT_VIEW);
    expect(Object.keys(JSON.parse(localStorage.getItem(SAVED_VIEWS_KEY) ?? '{}'))).toEqual(['lib-2']);
    saveView('lib-2', DEFAULT_VIEW);
    expect(localStorage.getItem(SAVED_VIEWS_KEY)).toBeNull();
  });

  it('reads anything malformed as unfiltered', () => {
    localStorage.setItem(SAVED_VIEWS_KEY, 'not json');
    expect(loadView('lib-1')).toEqual(DEFAULT_VIEW);
    localStorage.setItem(
      SAVED_VIEWS_KEY,
      JSON.stringify({ 'lib-1': { author: 3, series: ['x'], showIgnored: 'yes' } }),
    );
    expect(loadView('lib-1')).toEqual(DEFAULT_VIEW);
    localStorage.setItem(SAVED_VIEWS_KEY, JSON.stringify(['lib-1']));
    expect(loadView('lib-1')).toEqual(DEFAULT_VIEW);
  });

  it('does nothing without a library', () => {
    saveView(null, { filters: { author: 'A', series: null }, showIgnored: false });
    expect(localStorage.getItem(SAVED_VIEWS_KEY)).toBeNull();
    expect(loadView(null)).toEqual(DEFAULT_VIEW);
  });
});
