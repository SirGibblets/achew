import { get } from 'svelte/store';
import { describe, expect, it, vi } from 'vitest';
import {
  BULK_MAX_CONSECUTIVE_FAILURES,
  createSnippetTranscriber,
  snippetStatus,
  snippetStatusLookup,
  SNIPPET_DEDUPE_WINDOW,
} from './snippetTranscripts';

vi.mock('../utils/api', () => ({
  api: { chapters: { transcribeSnippet: vi.fn() } },
  handleApiError: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

// A transcribe fn whose calls resolve only when the test says so, to observe queue order
function deferredTranscribe() {
  const calls: { timestamp: number; resolve: (t: string) => void; reject: (e: Error) => void }[] = [];
  const fn = vi.fn(
    (timestamp: number) =>
      new Promise<string>((resolve, reject) => {
        calls.push({ timestamp, resolve, reject });
      }),
  );
  return { fn, calls };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('createSnippetTranscriber', () => {
  it('transcribes the auto-queue one at a time, top to bottom', async () => {
    const { fn, calls } = deferredTranscribe();
    const t = createSnippetTranscriber(fn);
    t.setCacheKey('key');
    t.setAutoQueue([30, 10, 20]);

    expect(calls.map((c) => c.timestamp)).toEqual([30]);
    expect(snippetStatus(get(t), 30)).toEqual({ state: 'active' });
    expect(snippetStatus(get(t), 10)).toEqual({ state: 'queued' });

    calls[0].resolve('Chapter One');
    await flush();
    expect(calls.map((c) => c.timestamp)).toEqual([30, 10]);
    expect(snippetStatus(get(t), 30)).toEqual({ state: 'done', transcript: 'Chapter One' });
  });

  it('dedupes timestamps within the window, in the queue and the cache', async () => {
    const { fn, calls } = deferredTranscribe();
    const t = createSnippetTranscriber(fn);
    t.setCacheKey('key');
    t.setAutoQueue([100, 100 + SNIPPET_DEDUPE_WINDOW - 0.1, 200]);
    expect(get(t).queue).toEqual([200]);

    calls[0].resolve('');
    await flush();
    // A nearby timestamp in another tab reuses the cached (no-speech) result
    expect(snippetStatus(get(t), 100.3)).toEqual({ state: 'done', transcript: '' });
    t.setAutoQueue([100.3, 200]);
    expect(calls.map((c) => c.timestamp)).toEqual([100, 200]);
  });

  it('moves a manual request to the front, even with auto disabled', async () => {
    const { fn, calls } = deferredTranscribe();
    const t = createSnippetTranscriber(fn);
    t.setCacheKey('key');
    t.setAutoQueue([1, 2, 3]);
    t.enqueue(3);
    expect(get(t).queue).toEqual([3, 2]);

    // Disabling auto drops auto items but keeps manual ones
    t.setAutoQueue([]);
    expect(get(t).queue).toEqual([3]);

    calls[0].resolve('a');
    await flush();
    expect(calls.map((c) => c.timestamp)).toEqual([1, 3]);
  });

  it('lets an in-flight transcription finish and cache after the queue is cleared', async () => {
    const { fn, calls } = deferredTranscribe();
    const t = createSnippetTranscriber(fn);
    t.setCacheKey('key');
    t.setAutoQueue([5, 6]);
    t.clearQueue();

    calls[0].resolve('kept');
    await flush();
    expect(calls).toHaveLength(1);
    expect(snippetStatus(get(t), 5)).toEqual({ state: 'done', transcript: 'kept' });
    expect(snippetStatus(get(t), 6)).toEqual({ state: 'idle' });
  });

  it('stops auto-queueing after a failure and retries on manual request', async () => {
    const { fn, calls } = deferredTranscribe();
    const t = createSnippetTranscriber(fn);
    t.setCacheKey('key');
    t.setAutoQueue([1, 2]);

    calls[0].reject(new Error('No ASR service'));
    await flush();
    expect(calls).toHaveLength(1);
    expect(snippetStatus(get(t), 1)).toEqual({ state: 'error', error: 'No ASR service' });

    // Re-enabling auto skips the failed item; a manual click retries it
    t.setAutoQueue([1, 2]);
    expect(calls.map((c) => c.timestamp)).toEqual([1, 2]);
    calls[1].resolve('two');
    await flush();
    t.enqueue(1);
    expect(calls.map((c) => c.timestamp)).toEqual([1, 2, 1]);
  });

  it('clears the cache on cache-key change and drops stale in-flight results', async () => {
    const { fn, calls } = deferredTranscribe();
    const t = createSnippetTranscriber(fn);
    t.setCacheKey('key-a');
    t.setAutoQueue([7]);
    t.setCacheKey('key-b');

    calls[0].resolve('under key A');
    await flush();
    expect(snippetStatus(get(t), 7)).toEqual({ state: 'idle' });
  });

  describe('Transcribe All', () => {
    it('works through the whole list in order, then ends the run', async () => {
      const { fn, calls } = deferredTranscribe();
      const t = createSnippetTranscriber(fn);
      t.setCacheKey('key');
      t.startBulk([30, 10, 20]);
      expect(get(t).bulkRunning).toBe(true);

      for (let i = 0; i < 3; i++) {
        calls[i].resolve(`text ${i}`);
        await flush();
      }
      expect(calls.map((c) => c.timestamp)).toEqual([30, 10, 20]);
      expect(get(t).bulkRunning).toBe(false);
      expect(get(t).bulkError).toBeNull();
    });

    it('follows a new order and still lets a manual request go first', async () => {
      const { fn, calls } = deferredTranscribe();
      const t = createSnippetTranscriber(fn);
      t.setCacheKey('key');
      t.startBulk([1, 2, 3, 4]);
      t.reorderBulk([4, 3, 2, 1]);
      expect(get(t).queue).toEqual([4, 3, 2]);
      t.enqueue(2);
      expect(get(t).queue).toEqual([2, 4, 3]);

      calls[0].resolve('');
      await flush();
      expect(calls.map((c) => c.timestamp)).toEqual([1, 2]);
    });

    it('does not transcribe an item twice when the auto-queue covers it too', async () => {
      const { fn, calls } = deferredTranscribe();
      const t = createSnippetTranscriber(fn);
      t.setCacheKey('key');
      t.startBulk([1, 2, 3]);
      t.setAutoQueue([2.2]);
      for (let i = 0; i < 3; i++) {
        calls[i].resolve('');
        await flush();
      }
      expect(calls.map((c) => c.timestamp)).toEqual([1, 2.2, 3]);
      expect(get(t).bulkRunning).toBe(false);
    });

    it('can be stopped, keeping what finished, and resumed', async () => {
      const { fn, calls } = deferredTranscribe();
      const t = createSnippetTranscriber(fn);
      t.setCacheKey('key');
      t.startBulk([1, 2, 3]);
      t.stopBulk();
      expect(get(t).bulkRunning).toBe(false);
      calls[0].resolve('one');
      await flush();
      expect(calls).toHaveLength(1);

      t.startBulk([1, 2, 3]);
      expect(calls.map((c) => c.timestamp)).toEqual([1, 2]);
    });

    it('skips isolated failures, and retries them on the next run', async () => {
      const { fn, calls } = deferredTranscribe();
      const t = createSnippetTranscriber(fn);
      t.setCacheKey('key');
      t.startBulk([1, 2, 3, 4, 5]);
      // Never enough in a row to give up
      for (const [i, ok] of [false, false, true, false, false].entries()) {
        if (ok) calls[i].resolve('fine');
        else calls[i].reject(new Error('timeout'));
        await flush();
      }
      expect(calls).toHaveLength(5);
      expect(get(t).bulkRunning).toBe(false);
      expect(get(t).bulkError).toBeNull();

      t.startBulk([1, 2, 3, 4, 5]);
      expect(calls.at(-1)?.timestamp).toBe(1);
      expect(get(t).queue).toEqual([2, 4, 5]);
    });

    it('gives up after repeated failures and says why', async () => {
      const { fn, calls } = deferredTranscribe();
      const t = createSnippetTranscriber(fn);
      t.setCacheKey('key');
      t.startBulk([1, 2, 3, 4, 5]);
      for (let i = 0; i < BULK_MAX_CONSECUTIVE_FAILURES; i++) {
        calls[i].reject(new Error('Server is down'));
        await flush();
      }
      expect(calls).toHaveLength(BULK_MAX_CONSECUTIVE_FAILURES);
      expect(get(t).bulkRunning).toBe(false);
      expect(get(t).bulkError).toBe('Server is down');
      expect(get(t).queue).toEqual([]);
    });
  });
});

describe('snippetStatusLookup', () => {
  it('finds the first item within the window, like a plain scan', () => {
    const results = [100.8, 100, 0, 7.5, 200.25].map((timestamp) => ({ timestamp, transcript: `at ${timestamp}` }));
    const statusOf = snippetStatusLookup({
      results,
      queue: [50, 7.9],
      active: 300,
      bulkRunning: false,
      bulkError: null,
    });

    for (let i = 0; i <= 3100; i++) {
      const t = i / 10;
      const near = (other: number) => Math.abs(other - t) <= SNIPPET_DEDUPE_WINDOW;
      const result = results.find((r) => near(r.timestamp));
      const expected = near(300)
        ? { state: 'active' }
        : near(50) || near(7.9)
          ? { state: 'queued' }
          : result
            ? { state: 'done', transcript: result.transcript }
            : { state: 'idle' };
      expect(statusOf(t), `t=${t}`).toEqual(expected);
    }
  });
});
