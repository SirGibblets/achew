import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddOptionsResponse } from '../types/api';
import AddChapterDialog from './AddChapterDialog.svelte';

vi.mock('../stores/audio', async () => {
  const { writable } = await import('svelte/store');
  return {
    audio: { play: vi.fn(), stop: vi.fn(), readPlayhead: vi.fn(), clearPlayhead: vi.fn() },
    currentSegmentId: writable(null),
    isPlaying: writable(false),
    playhead: writable(null),
  };
});
vi.mock('../utils/api', () => ({
  api: { chapters: { getAddOptions: vi.fn(), transcribeSnippet: vi.fn() } },
  handleApiError: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

import { audio, playhead } from '../stores/audio';
import { api } from '../utils/api';

const TRANSCRIPTS: Record<number, string> = {
  100: 'Chapter seven. The storm',
  200: 'He waited there',
  300: 'Chapter 17',
  400: '',
};

let cacheKey = 0;

function openDialog(options: Partial<AddOptionsResponse> = {}) {
  vi.mocked(api.chapters.getAddOptions).mockResolvedValue({
    min_timestamp: 0,
    max_timestamp: 1000,
    detected_cues: [
      { timestamp: 100, gap: 2 },
      { timestamp: 200, gap: 5 },
      { timestamp: 300, gap: 4 },
      { timestamp: 400, gap: 3 },
    ],
    chapter_refs: {},
    deleted: [],
    allow_normal_scan: false,
    allow_vad_scan: false,
    asr_warm: false,
    // The transcript cache outlives the dialog; a new key empties it
    transcript_cache_key: `key-${cacheKey++}`,
    ...options,
  } as AddOptionsResponse);
  render(AddChapterDialog, { isOpen: true, chapterId: 'c1' });
}

function transcribeInstantly() {
  vi.mocked(api.chapters.transcribeSnippet).mockImplementation(async (timestamp: number) => ({
    timestamp,
    transcript: TRANSCRIPTS[timestamp] ?? '',
  }));
}

const listedCues = () =>
  screen
    .queryAllByRole('button', { name: /^Select/ })
    .map((row) => Number(row.getAttribute('aria-label')?.match(/at (\d+):/)?.[1]) * 60);

afterEach(() => {
  vi.clearAllMocks();
});

describe('AddChapterDialog', () => {
  it('transcribes the whole list in its sort order', async () => {
    const user = userEvent.setup();
    transcribeInstantly();
    openDialog();
    expect(await screen.findByText('4 of 4 not transcribed yet')).toBeInTheDocument();
    expect(api.chapters.transcribeSnippet).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Transcribe All' }));
    expect(await screen.findByText('All 4 transcribed')).toBeInTheDocument();
    // Widest gap first
    expect(vi.mocked(api.chapters.transcribeSnippet).mock.calls.map(([t]) => t)).toEqual([200, 300, 400, 100]);
    expect(screen.getByRole('button', { name: 'Transcribe All' })).toBeDisabled();
  });

  it('can stop a run', async () => {
    const user = userEvent.setup();
    let finish: (value: { timestamp: number; transcript: string }) => void = () => {};
    vi.mocked(api.chapters.transcribeSnippet).mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    openDialog();
    await user.click(await screen.findByRole('button', { name: 'Transcribe All' }));
    await user.click(await screen.findByRole('button', { name: 'Stop' }));
    finish({ timestamp: 200, transcript: 'He waited there' });

    expect(await screen.findByText('3 of 4 not transcribed yet')).toBeInTheDocument();
    expect(api.chapters.transcribeSnippet).toHaveBeenCalledTimes(1);
  });

  it('filters by transcript, matching numbers however they are written', async () => {
    const user = userEvent.setup();
    transcribeInstantly();
    openDialog();
    const filter = await screen.findByRole('textbox', { name: 'Filter' });

    await user.type(filter, 'chapter VII');
    expect(listedCues()).toEqual([]);
    expect(screen.getByText(/Use Transcribe All to check/)).toBeInTheDocument();

    // The run covers the rows the filter hides
    await user.click(screen.getByRole('button', { name: 'Transcribe All' }));
    expect(await screen.findByText('1 match')).toBeInTheDocument();
    expect(await screen.findByText('All 4 transcribed')).toBeInTheDocument();
    expect(screen.getByText('Chapter seven', { selector: 'mark' })).toBeInTheDocument();

    // Escape clears the filter before it closes the dialog
    await user.type(filter, '{Escape}');
    expect(filter).toHaveValue('');
    expect(listedCues()).toHaveLength(4);
  });

  it('filters reference chapters by title before anything is transcribed', async () => {
    const user = userEvent.setup();
    openDialog({
      chapter_refs: {
        Audible: [
          { timestamp: 120, title: 'Chapter 1' },
          { timestamp: 240, title: 'Chapter 2' },
        ],
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Audible' }));
    await user.type(screen.getByRole('textbox', { name: 'Filter' }), 'two');
    await waitFor(() => expect(listedCues()).toEqual([240]));
  });

  it('says why a run gave up', async () => {
    const user = userEvent.setup();
    vi.mocked(api.chapters.transcribeSnippet).mockRejectedValue(new Error('Server is down'));
    openDialog();
    await user.click(await screen.findByRole('button', { name: 'Transcribe All' }));
    expect(await screen.findByText(/Stopped after 3 errors in a row: Server is down/)).toBeInTheDocument();
    expect(api.chapters.transcribeSnippet).toHaveBeenCalledTimes(3);
  });

  describe('Timestamp tab playback position', () => {
    const setPlayhead = (position: number | null) => {
      const value = position === null ? null : { segmentId: 'preview-10', start: 10, position };
      (playhead as unknown as { set: (v: typeof value) => void }).set(value);
      vi.mocked(audio.readPlayhead).mockReturnValue(position);
    };

    async function openTimestampTab() {
      const user = userEvent.setup();
      vi.mocked(audio.clearPlayhead).mockImplementation(() => setPlayhead(null));
      openDialog({ min_timestamp: 10, detected_cues: [] });
      const input = await screen.findByPlaceholderText('mm:ss.ss');
      await user.click(input);
      return { user, input };
    }

    afterEach(() => setPlayhead(null));

    it('uses the position for the new chapter', async () => {
      const { user, input } = await openTimestampTab();
      setPlayhead(13.4);
      expect(await screen.findByText('+3.4s')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Use playback position' }));
      expect(input).toHaveValue('0:13.40');
      expect(input).toHaveFocus();
      expect(screen.getByRole('button', { name: 'Add chapter at 0:13.40' })).toBeEnabled();
      expect(screen.queryByText('+3.4s')).not.toBeInTheDocument();
    });

    it('takes the shortcut on the play button, which has the focus after a click', async () => {
      const { user, input } = await openTimestampTab();
      await user.click(screen.getByRole('button', { name: 'Preview audio' }));
      setPlayhead(13.4);
      await user.keyboard('s');
      expect(input).toHaveValue('0:13.40');
    });

    it('refuses a position beyond the next chapter', async () => {
      const { user, input } = await openTimestampTab();
      setPlayhead(1005);
      expect(await screen.findByRole('button', { name: 'Use playback position' })).toBeDisabled();
      await user.keyboard('s');
      expect(input).toHaveValue('0:10.00');
    });
  });
});
