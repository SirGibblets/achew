import { describe, expect, it } from 'vitest';
import { findMatches, highlightMatches, parseSearch } from './transcriptSearch';

function matched(text: string, query: string): string[] {
  const search = parseSearch(query);
  return search ? findMatches(text, search).map((r) => text.slice(r.start, r.end)) : [];
}

const matches = (text: string, query: string) => matched(text, query).length > 0;

describe('transcript search', () => {
  it('matches a number however either side writes it', () => {
    const texts = [
      'Chapter 7.',
      'Chapter seven',
      'CHAPTER VII',
      'Chapter vii.',
      '7th',
      'The Seventh Day',
      'Chapter the Seventh',
      'Chapter 07',
    ];
    for (const query of ['7', 'VII', 'vii', 'seven', 'Seventh', '7th', '07']) {
      for (const text of texts) expect(matches(text, query), `"${query}" in "${text}"`).toBe(true);
    }
  });

  it('matches whole numbers only', () => {
    for (const text of ['Chapter 17', 'Chapter 70', 'seventeen', 'Chapter Twenty-Seven', 'Chapter 27', 'VIII']) {
      expect(matches(text, '7'), text).toBe(false);
      expect(matches(text, 'seven'), text).toBe(false);
    }
    expect(matches('Chapter One Hundred and Five', '105')).toBe(true);
    expect(matches('The twenty-first chapter', '21')).toBe(true);
    expect(matches('Chapter 21', 'twenty one')).toBe(true);
  });

  it('matches several words as a phrase, allowing "the" and "number" before a number', () => {
    expect(matches('Chapter Seven. The Storm', 'chapter 7')).toBe(true);
    expect(matches('Chapter Seven. The Storm', 'seven the st')).toBe(true);
    expect(matches('Chapter the Seventh', 'chapter 7')).toBe(true);
    expect(matches('Chapter number seven', 'chapter 7')).toBe(true);
    expect(matches('Henry the Eighth', 'henry viii')).toBe(true);
    expect(matches('Chapter 3. Seven days later', 'chapter 7')).toBe(false);
    expect(matches('No one knew', 'chapter 1')).toBe(false);
  });

  it('matches words from their start, ignoring case, accents and punctuation', () => {
    expect(matches('Chapter One', 'chap')).toBe(true);
    expect(matches('Chapter One', 'apter')).toBe(false);
    expect(matches('Épilogue', 'epilogue')).toBe(true);
    expect(matches("I don't know", 'dont')).toBe(true);
    expect(matches('Prologue: the end', 'prologue the')).toBe(true);
  });

  it('tries a query that could be a numeral as a word too', () => {
    expect(matches('Chapter One', 'I')).toBe(true);
    expect(matches('And then I left', 'I')).toBe(true);
    expect(matches('Mix the flour', 'mix')).toBe(true);
    expect(matches('Chapter Two', 'c')).toBe(true);
    // A lone "I" in the narration isn't a number
    expect(matches('And then I left', '1')).toBe(false);
  });

  it('works without spaces between words', () => {
    expect(matched('これは第7章です', '7')).toEqual(['7']);
    expect(matched('昔々第七章', '第七章')).toEqual(['第七章']);
  });

  it('ignores a query with nothing to search for', () => {
    expect(parseSearch('')).toBeNull();
    expect(parseSearch('  ... ')).toBeNull();
  });

  it('finds every match', () => {
    expect(matched('Part Two, Chapter 2', '2')).toEqual(['Two', '2']);
    expect(matched('', '2')).toEqual([]);
  });
});

describe('highlightMatches', () => {
  it('marks the typed part of a word and the whole of a number', () => {
    expect(highlightMatches('Chapter Twenty-One.', parseSearch('chap'))).toEqual([
      { text: 'Chap', hit: true },
      { text: 'ter Twenty-One.', hit: false },
    ]);
    expect(highlightMatches('Chapter Twenty-One.', parseSearch('21'))).toEqual([
      { text: 'Chapter ', hit: false },
      { text: 'Twenty-One', hit: true },
      { text: '.', hit: false },
    ]);
  });

  it('shortens a long lead-in so the match stays visible', () => {
    const text = 'and that was the last anyone ever saw of him in the village. Chapter Seven';
    const segments = highlightMatches(text, parseSearch('chapter 7'));
    expect(segments[0].text).toBe('…');
    expect(segments[1].text.length).toBeLessThanOrEqual(20);
    expect(segments.at(-1)).toEqual({ text: 'Chapter Seven', hit: true });
  });

  it('returns the text untouched without a search or a match', () => {
    expect(highlightMatches('Chapter One', null)).toEqual([{ text: 'Chapter One', hit: false }]);
    expect(highlightMatches('Chapter One', parseSearch('zebra'))).toEqual([{ text: 'Chapter One', hit: false }]);
  });
});
