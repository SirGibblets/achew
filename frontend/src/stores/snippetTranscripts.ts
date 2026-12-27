import { writable } from 'svelte/store';
import { api, handleApiError } from '../utils/api';

// Two timestamps closer than this share one transcript, so a reference chapter sitting next to a
// detected cue (or the same cue listed in several tabs) is only transcribed once.
export const SNIPPET_DEDUPE_WINDOW = 0.5;

// A Transcribe All run skips isolated failures, but this many in a row means every item is likely to fail
export const BULK_MAX_CONSECUTIVE_FAILURES = 3;

export interface SnippetResult {
  timestamp: number;
  // "" when the snippet held no speech; undefined when transcription failed
  transcript?: string;
  error?: string;
}

export interface SnippetSnapshot {
  results: SnippetResult[];
  queue: number[];
  active: number | null;
  // A Transcribe All run is in progress
  bulkRunning: boolean;
  // Why the last Transcribe All run gave up; null unless it was stopped by repeated failures
  bulkError: string | null;
}

export type SnippetStatus =
  | { state: 'idle' }
  | { state: 'queued' }
  | { state: 'active' }
  | { state: 'done'; transcript: string }
  | { state: 'error'; error: string };

function near(a: number, b: number) {
  return Math.abs(a - b) <= SNIPPET_DEDUPE_WINDOW;
}

/** Groups items by time, so finding the ones near a timestamp doesn't scan them all. */
function indexByTime<T>(items: T[], timeOf: (item: T) => number) {
  const bucketOf = (timestamp: number) => Math.floor(timestamp / SNIPPET_DEDUPE_WINDOW);
  const buckets = new Map<number, { item: T; order: number }[]>();
  items.forEach((item, order) => {
    const key = bucketOf(timeOf(item));
    const bucket = buckets.get(key);
    if (bucket) bucket.push({ item, order });
    else buckets.set(key, [{ item, order }]);
  });

  /** The earliest listed item near the timestamp. */
  return (timestamp: number): T | undefined => {
    const key = bucketOf(timestamp);
    let found: { item: T; order: number } | undefined;
    for (let k = key - 1; k <= key + 1; k++) {
      for (const entry of buckets.get(k) ?? []) {
        if (near(timeOf(entry.item), timestamp) && (!found || entry.order < found.order)) found = entry;
      }
    }
    return found?.item;
  };
}

/** Status lookup for many timestamps against one snapshot (a long list has thousands of rows). */
export function snippetStatusLookup(snapshot: SnippetSnapshot): (timestamp: number) => SnippetStatus {
  const findResult = indexByTime(snapshot.results, (r) => r.timestamp);
  const findQueued = indexByTime(snapshot.queue, (t) => t);
  return (timestamp) => {
    if (snapshot.active !== null && near(snapshot.active, timestamp)) return { state: 'active' };
    if (findQueued(timestamp) !== undefined) return { state: 'queued' };
    const result = findResult(timestamp);
    if (result) {
      return result.transcript !== undefined
        ? { state: 'done', transcript: result.transcript }
        : { state: 'error', error: result.error ?? 'Transcription failed' };
    }
    return { state: 'idle' };
  };
}

export function snippetStatus(snapshot: SnippetSnapshot, timestamp: number): SnippetStatus {
  return snippetStatusLookup(snapshot)(timestamp);
}

/**
 * Session-scoped, one-at-a-time snippet transcription queue for the Add Chapter dialog.
 *
 * Lives at module level so an in-flight transcription survives the dialog closing and its result
 * is still cached when the dialog reopens. The queue holds manual requests (front, most recent
 * first), then the auto-queue, which the dialog replaces wholesale as its visible list changes, then
 * the bulk queue of a Transcribe All run, which covers a whole list regardless of what's in view.
 */
export function createSnippetTranscriber(transcribe: (timestamp: number) => Promise<string>) {
  let results: SnippetResult[] = [];
  let manual: number[] = [];
  let auto: number[] = [];
  let bulk: number[] = [];
  let bulkRunning = false;
  let bulkError: string | null = null;
  let consecutiveFailures = 0;
  let active: number | null = null;
  let cacheKey: string | null = null;
  // Bumped on cache-key change so a result computed under the old key is dropped when it lands
  let generation = 0;

  const store = writable<SnippetSnapshot>({
    results: [],
    queue: [],
    active: null,
    bulkRunning: false,
    bulkError: null,
  });

  function publish() {
    store.set({ results: [...results], queue: [...manual, ...auto, ...bulk], active, bulkRunning, bulkError });
  }

  function endBulk(reason: string | null = null) {
    bulk = [];
    bulkRunning = false;
    bulkError = reason;
    consecutiveFailures = 0;
  }

  // Skips bulk items another queue (or a nearby timestamp) already took care of
  function nextBulk() {
    let next = bulk.shift();
    while (next !== undefined && isKnown(next)) next = bulk.shift();
    return next;
  }

  function isKnown(timestamp: number) {
    return (active !== null && near(active, timestamp)) || results.some((r) => near(r.timestamp, timestamp));
  }

  async function pump() {
    if (active !== null) return;
    const next = manual.shift() ?? auto.shift() ?? nextBulk();
    if (next === undefined) {
      // Keep the reason if repeated failures ended the run
      if (bulkRunning) endBulk();
      publish();
      return;
    }

    active = next;
    const startedGeneration = generation;
    publish();

    let result: SnippetResult;
    try {
      result = { timestamp: next, transcript: await transcribe(next) };
    } catch (err) {
      result = { timestamp: next, error: handleApiError(err) };
    }

    if (startedGeneration === generation) {
      results.push(result);
      // Stop auto-queueing after a failure: the cause (no ASR configured, wrong step, …) usually
      // affects every item. Manual requests still run, and re-enabling Auto resumes the rest.
      if (result.error !== undefined) auto = [];

      consecutiveFailures = result.error !== undefined ? consecutiveFailures + 1 : 0;
      if (bulkRunning && result.error !== undefined && consecutiveFailures >= BULK_MAX_CONSECUTIVE_FAILURES) {
        endBulk(result.error);
      }
    }
    active = null;
    void pump();
  }

  return {
    subscribe: store.subscribe,

    /**
     * Clear the cache when the backend's transcript cache key changes (new pipeline, or different
     * ASR model/language/options), since every cached transcript may now be wrong.
     */
    setCacheKey(key: string | null) {
      if (key === cacheKey) return;
      cacheKey = key;
      generation++;
      results = [];
      manual = [];
      auto = [];
      endBulk();
      publish();
    },

    /** Replace the auto-queue with the visible items (top to bottom), skipping anything already handled. */
    setAutoQueue(timestamps: number[]) {
      auto = [];
      for (const t of timestamps) {
        if (isKnown(t) || manual.some((m) => near(m, t)) || auto.some((a) => near(a, t))) continue;
        auto.push(t);
      }
      publish();
      void pump();
    },

    /** Transcribe a whole list, top to bottom. Items that failed earlier are tried again. */
    startBulk(timestamps: number[]) {
      endBulk();
      results = results.filter((r) => r.error === undefined || !timestamps.some((t) => near(r.timestamp, t)));
      bulk = timestamps.filter((t) => !isKnown(t));
      bulkRunning = true;
      publish();
      void pump();
    },

    /** Re-order the rest of a running Transcribe All to match the list's new order. */
    reorderBulk(timestamps: number[]) {
      if (!bulkRunning) return;
      bulk = timestamps.filter((t) => !isKnown(t));
      publish();
    },

    /** End a Transcribe All run; an in-flight transcription still finishes and is cached. */
    stopBulk() {
      endBulk();
      publish();
    },

    /** Transcribe an item next, ahead of everything else queued; retries a failed item. */
    enqueue(timestamp: number) {
      if (active !== null && near(active, timestamp)) return;
      const existing = results.find((r) => near(r.timestamp, timestamp));
      if (existing && existing.error === undefined) return;
      results = results.filter((r) => r !== existing);
      manual = [timestamp, ...manual.filter((m) => !near(m, timestamp))];
      auto = auto.filter((a) => !near(a, timestamp));
      bulk = bulk.filter((b) => !near(b, timestamp));
      publish();
      void pump();
    },

    /** Drop everything queued; an in-flight transcription still finishes and is cached. */
    clearQueue() {
      manual = [];
      auto = [];
      endBulk();
      publish();
    },
  };
}

export const snippetTranscripts = createSnippetTranscriber(
  async (timestamp) => (await api.chapters.transcribeSnippet(timestamp)).transcript,
);
