// Filtering for the Add Chapter dialog's transcripts. Speech recognition writes chapter numbers
// however it likes ("Chapter 7", "Chapter Seven", "The Seventh"), so numbers are compared by value
// on both sides. Everything else matches from the start of a word, ignoring case, accents and
// punctuation, and a query of several words matches as a phrase.

import type { HighlightSegment } from './highlight';
import { findNumberSpans, fromRoman } from './titleTools';

interface Word {
  // Lowercase, without accents or apostrophes
  text: string;
  // Position in the original string
  start: number;
  end: number;
}

interface NumberRun {
  value: number;
  // Index of the word after the number
  next: number;
}

interface ParsedText {
  words: Word[];
  // Numbers, by the index of their first word
  numbers: Map<number, NumberRun>;
}

interface QueryTerm {
  // Matches a word starting with this
  text?: string;
  // Matches a number of this value, however it's written
  number?: number;
}

export type TranscriptSearch = QueryTerm[];

export interface MatchRange {
  start: number;
  end: number;
}

const ORDINALS = new Map(
  Object.entries({
    first: 'one',
    second: 'two',
    third: 'three',
    fourth: 'four',
    fifth: 'five',
    sixth: 'six',
    seventh: 'seven',
    eighth: 'eight',
    ninth: 'nine',
    tenth: 'ten',
    eleventh: 'eleven',
    twelfth: 'twelve',
    thirteenth: 'thirteen',
    fourteenth: 'fourteen',
    fifteenth: 'fifteen',
    sixteenth: 'sixteen',
    seventeenth: 'seventeen',
    eighteenth: 'eighteen',
    nineteenth: 'nineteen',
    twentieth: 'twenty',
    thirtieth: 'thirty',
    fortieth: 'forty',
    fiftieth: 'fifty',
    sixtieth: 'sixty',
    seventieth: 'seventy',
    eightieth: 'eighty',
    ninetieth: 'ninety',
    hundredth: 'hundred',
    thousandth: 'thousand',
  }),
);

// "7th" is one word; other digits are split from letters, so "第7章" holds a 7
const WORD_RE = /\d+(?:st|nd|rd|th)(?![\p{L}\p{N}])|\p{N}+|\p{L}[\p{L}\p{M}]*(?:['’]\p{L}[\p{L}\p{M}]*)*/giu;
const DIGIT_ORDINAL_RE = /^(\d+)(?:st|nd|rd|th)$/;

// Words that may sit between a word and its number: "Chapter the Seventh", "Chapter Number 7"
const NUMBER_FILLERS = new Set(['the', 'number']);

// Scripts written without spaces, where a "word" can be a whole sentence
const UNSPACED_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

// How much text to keep before the first match when shortening the start of a transcript
const LEAD_CHARS = 20;

function parse(source: string): ParsedText {
  const words: Word[] = [...source.matchAll(WORD_RE)].map((m) => ({
    text: m[0]
      .normalize('NFKD')
      .replace(/[\p{M}'’]/gu, '')
      .toLowerCase(),
    start: m.index,
    end: m.index + m[0].length,
  }));

  // Rewrite ordinals as cardinals, keeping the original case (it decides whether "VIII" is a
  // numeral) and the gaps between words, and let the title tools' parser find the numbers
  let plain = '';
  const wordAt = new Map<number, number>();
  words.forEach((word, i) => {
    plain += i === 0 ? '' : source.slice(words[i - 1].end, word.start) || ' ';
    wordAt.set(plain.length, i);
    const digits = word.text.match(DIGIT_ORDINAL_RE);
    plain += digits?.[1] ?? ORDINALS.get(word.text) ?? source.slice(word.start, word.end);
  });

  const starts = [...wordAt.keys()];
  const numbers = new Map<number, NumberRun>();
  for (const span of findNumberSpans(plain, false)) {
    const first = wordAt.get(span.start);
    if (first === undefined) continue;
    const next = starts.findIndex((start) => start >= span.end);
    numbers.set(first, { value: span.value, next: next === -1 ? words.length : next });
  }
  return { words, numbers };
}

/** Prepare a query for matching, or null when there's nothing to search for. */
export function parseSearch(query: string): TranscriptSearch | null {
  const { words, numbers } = parse(query);
  const terms: TranscriptSearch = [];
  for (let i = 0; i < words.length; ) {
    const text = words[i].text;
    const run = numbers.get(i);
    const roman = fromRoman(text);
    if (roman !== null) {
      // "I", "mix" or the "c" of "chapter" could be a numeral or the start of a word: accept both
      terms.push({ text, number: roman });
      i += 1;
    } else if (run) {
      terms.push({ number: run.value });
      i = run.next;
    } else {
      terms.push({ text });
      i += 1;
    }
  }
  return terms.length > 0 ? terms : null;
}

function matchTerm(parsed: ParsedText, index: number, term: QueryTerm): (MatchRange & { next: number }) | null {
  const run = parsed.numbers.get(index);
  if (run && run.value === term.number) {
    return { start: parsed.words[index].start, end: parsed.words[run.next - 1].end, next: run.next };
  }

  const word = parsed.words[index];
  if (!word || term.text === undefined) return null;
  const offset = word.text.indexOf(term.text);
  if (offset === -1 || (offset > 0 && !UNSPACED_SCRIPT_RE.test(term.text))) return null;
  // Mark only the typed part, unless dropping accents or apostrophes shifted the positions
  const sameLength = word.text.length === word.end - word.start;
  if (!sameLength) return { start: word.start, end: word.end, next: index + 1 };
  const start = word.start + offset;
  return { start, end: start + term.text.length, next: index + 1 };
}

/** Where the query matches in the text, in order and without overlaps. */
export function findMatches(text: string, search: TranscriptSearch): MatchRange[] {
  const parsed = parse(text);
  const ranges: MatchRange[] = [];
  for (let i = 0; i < parsed.words.length; ) {
    let next = i;
    let start = -1;
    let end = -1;
    for (const [t, term] of search.entries()) {
      let hit = matchTerm(parsed, next, term);
      if (!hit && t > 0 && term.number !== undefined && NUMBER_FILLERS.has(parsed.words[next]?.text)) {
        hit = matchTerm(parsed, next + 1, { number: term.number });
      }
      if (!hit) {
        end = -1;
        break;
      }
      if (t === 0) start = hit.start;
      ({ next, end } = hit);
    }
    if (end === -1) {
      i += 1;
    } else {
      ranges.push({ start, end });
      i = next;
    }
  }
  return ranges;
}

/**
 * Split text into plain and matched segments. Rows show a single line cut off at the end, so when
 * the first match is far in, the text before it is shortened to keep the match in sight.
 */
export function highlightMatches(text: string, search: TranscriptSearch | null): HighlightSegment[] {
  const ranges = search ? findMatches(text, search) : [];
  if (ranges.length === 0) return [{ text, hit: false }];

  const segments: HighlightSegment[] = [];
  let cursor = 0;
  if (ranges[0].start > LEAD_CHARS * 2) {
    const space = text.indexOf(' ', ranges[0].start - LEAD_CHARS);
    cursor = space !== -1 && space < ranges[0].start ? space + 1 : ranges[0].start - LEAD_CHARS;
    segments.push({ text: '…', hit: false });
  }
  for (const { start, end } of ranges) {
    if (start > cursor) segments.push({ text: text.slice(cursor, start), hit: false });
    segments.push({ text: text.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), hit: false });
  return segments;
}
