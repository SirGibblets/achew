import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { get } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { audio } from '../stores/audio';
import { savedChapterEditorScroll, session } from '../stores/session';
import EditorStepSwitch from '../test/EditorStepSwitch.svelte';
import type { ChapterData, SelectionStats } from '../types/chapter';
import ChapterEditor from './ChapterEditor.svelte';

vi.mock('../utils/api', () => ({
  api: {
    session: {
      get: vi.fn(),
      getStatus: vi.fn(),
      gotoReview: vi.fn(),
    },
    chapters: {
      getAll: vi.fn(),
      undo: vi.fn(),
      redo: vi.fn(),
      delete: vi.fn(),
      deleteBySelection: vi.fn(),
      transcribe: vi.fn(),
      transcribeSelected: vi.fn(),
      cancelTranscriptions: vi.fn(),
      applyTitles: vi.fn(),
      setSelection: vi.fn(),
      updateTitle: vi.fn(),
      updateTimestamp: vi.fn(),
      getNearbyCues: vi.fn(),
      shiftTimestamps: vi.fn(),
      setPinned: vi.fn(),
      realign: vi.fn(),
    },
    config: {
      getEditorSettings: vi.fn(),
      updateEditorSettings: vi.fn(),
    },
    batch: {
      processSelected: vi.fn(),
      getAIOptions: vi.fn(),
      updateAIOptions: vi.fn(),
    },
    llm: {
      getProviders: vi.fn(),
      getModels: vi.fn(),
    },
    abs: {
      getProviders: vi.fn(),
    },
    references: {},
    audio: { getPreviewUrl: vi.fn(() => '/api/audio/preview') },
  },
  handleApiError: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

const wsListeners = new Map<string, Set<(data: unknown) => void>>();

vi.mock('../utils/websocket', () => ({
  WS_MESSAGE_TYPES: {
    STATUS: 'status',
    PROGRESS_UPDATE: 'progress_update',
    STEP_CHANGE: 'step_change',
    CHAPTER_UPDATE: 'chapter_update',
    HISTORY_UPDATE: 'history_update',
    BATCH_OPERATION: 'batch_operation',
    TRANSCRIBING_UPDATE: 'transcribing_update',
    REFERENCES_UPDATE: 'references_update',
    ERROR: 'error',
    SELECTION_STATS: 'selection_stats',
  },
  connectWebSocket: vi.fn(),
  disconnectWebSocket: vi.fn(),
  onWebSocketMessage: (type: string, callback: (data: unknown) => void) => {
    if (!wsListeners.has(type)) wsListeners.set(type, new Set());
    wsListeners.get(type)!.add(callback);
    return () => wsListeners.get(type)!.delete(callback);
  },
}));

import { api } from '../utils/api';

function emitWs(type: string, data: unknown) {
  wsListeners.get(type)?.forEach((callback) => callback(data));
}

function makeChapters(): ChapterData[] {
  return [
    { id: 'c1', timestamp: 0, transcript: 'First transcript', title: 'Chapter 1', deleted: false, selected: true },
    { id: 'c2', timestamp: 60, transcript: '', title: 'Chapter 2', deleted: false, selected: true },
    { id: 'c3', timestamp: 120, transcript: '', title: 'Chapter 3', deleted: false, selected: false },
  ];
}

const defaultStats: SelectionStats = { total: 3, selected: 2, unselected: 1 };

interface SetupOptions {
  chapters?: ChapterData[];
  selectionStats?: SelectionStats;
  canUndo?: boolean;
  canRedo?: boolean;
  chapterRefs?: Array<{ id: string; name: string }>;
  editorSettings?: Record<string, unknown>;
  unmountOnStepChange?: boolean;
  xheAac?: boolean;
}

async function setup(options: SetupOptions = {}) {
  const chapters = options.chapters ?? makeChapters();
  const selectionStats = options.selectionStats ?? defaultStats;

  vi.mocked(api.session.get).mockResolvedValue({
    step: 'chapter_editing',
    item_id: 'item-1',
    progress: { step: 'chapter_editing', percent: 100, message: '', details: {} },
    selection_stats: selectionStats,
    can_undo: options.canUndo ?? true,
    can_redo: options.canRedo ?? false,
    chapter_refs: options.chapterRefs ?? [],
    title_refs: [],
    book: null,
    restart_options: [],
    audio_unsupported_codec: false,
    audio_xhe_aac: options.xheAac ?? false,
    audio_info: null,
  } as never);
  vi.mocked(api.chapters.getAll).mockResolvedValue({
    chapters,
    selection_stats: selectionStats,
  } as never);
  vi.mocked(api.config.getEditorSettings).mockResolvedValue({
    tab_navigation: false,
    hide_transcriptions: false,
    show_formatted_time: true,
    show_fractional_seconds: true,
    ...options.editorSettings,
  } as never);
  vi.mocked(api.config.updateEditorSettings).mockImplementation(
    async (updates: Record<string, unknown>) =>
      ({
        editor_settings: {
          tab_navigation: false,
          hide_transcriptions: false,
          show_formatted_time: true,
          show_fractional_seconds: true,
          ...options.editorSettings,
          ...updates,
        },
      }) as never,
  );
  vi.mocked(api.batch.getAIOptions).mockResolvedValue({} as never);
  vi.mocked(api.abs.getProviders).mockResolvedValue([] as never);
  vi.mocked(api.llm.getProviders).mockResolvedValue({ providers: [] } as never);
  vi.mocked(api.session.gotoReview).mockResolvedValue({} as never);
  vi.mocked(api.session.getStatus).mockResolvedValue({ has_pipeline: false, step: 'reviewing' } as never);

  await session.loadSession();
  const utils = options.unmountOnStepChange ? render(EditorStepSwitch) : render(ChapterEditor);
  if (chapters.length > 0) {
    await screen.findByText(`${selectionStats.selected} of ${selectionStats.total} selected`);
  }
  // onMount registers window/document listeners only after loadEditorSettings()
  // and loadChapters() resolve; wait for the full mount before interacting.
  await waitFor(() => expect(api.chapters.getAll).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { user: userEvent.setup(), ...utils };
}

async function openMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Additional tools and settings' }));
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  session.resetToIdle();
});

describe('action bar', () => {
  it('shows the selection count badge', async () => {
    await setup();
    expect(screen.getByText('2 of 3 selected')).toBeInTheDocument();
  });

  it('is hidden when there are no chapters and nothing to undo', async () => {
    await setup({ chapters: [], selectionStats: { total: 0, selected: 0, unselected: 0 }, canUndo: false });
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review Selected' })).not.toBeInTheDocument();
  });

  it('is shown when there are no chapters but undo is available, with the menu suppressed', async () => {
    const { user } = await setup({
      chapters: [],
      selectionStats: { total: 0, selected: 0, unselected: 0 },
      canUndo: true,
    });
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    await openMenu(user);
    expect(screen.queryByRole('heading', { name: 'Tools' })).not.toBeInTheDocument();
  });

  it('enables Undo/Redo according to history state and calls the API', async () => {
    const { user } = await setup({ canUndo: true, canRedo: false });
    const undoButton = screen.getByRole('button', { name: 'Undo' });
    const redoButton = screen.getByRole('button', { name: 'Redo' });

    expect(undoButton).toBeEnabled();
    expect(redoButton).toBeDisabled();

    await user.click(undoButton);
    expect(api.chapters.undo).toHaveBeenCalledOnce();

    await user.click(redoButton);
    expect(api.chapters.redo).not.toHaveBeenCalled();
  });

  it('supports undo/redo keyboard shortcuts', async () => {
    await setup({ canUndo: true, canRedo: true });

    // ChapterEditor picks the modifier from navigator.platform, which jsdom
    // derives from the host OS.
    const isMac = navigator.platform.toUpperCase().includes('MAC');
    const modifier = isMac ? { metaKey: true } : { ctrlKey: true };

    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ...modifier, bubbles: true }));
    await waitFor(() => expect(api.chapters.undo).toHaveBeenCalledOnce());

    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ...modifier, bubbles: true }));
    await waitFor(() => expect(api.chapters.redo).toHaveBeenCalledOnce());

    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ...modifier, shiftKey: true, bubbles: true }));
    await waitFor(() => expect(api.chapters.redo).toHaveBeenCalledTimes(2));
  });

  it('opens the AI cleanup dialog from Clean Up Selected', async () => {
    const { user } = await setup();
    await user.click(screen.getByRole('button', { name: /Clean Up Selected/ }));
    expect(await screen.findByRole('heading', { name: /AI Chapter Cleanup/ })).toBeInTheDocument();
  });

  it('disables Clean Up Selected and Review Selected when nothing is selected', async () => {
    await setup({
      chapters: makeChapters().map((chapter) => ({ ...chapter, selected: false })),
      selectionStats: { total: 3, selected: 0, unselected: 3 },
    });
    expect(screen.getByRole('button', { name: /Clean Up Selected/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Review Selected' })).toBeDisabled();
  });

  it('goes to review via Review Selected', async () => {
    const { user } = await setup();
    await user.click(screen.getByRole('button', { name: 'Review Selected' }));
    await waitFor(() => expect(api.session.gotoReview).toHaveBeenCalledOnce());
  });
});

describe('action bar menu', () => {
  it('opens and closes via the toggle button', async () => {
    const { user } = await setup();
    await openMenu(user);
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Tools' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Actions' })).toBeInTheDocument();

    await openMenu(user);
    expect(screen.queryByRole('heading', { name: 'Tools' })).not.toBeInTheDocument();
  });

  it('closes on outside click but not on inside click', async () => {
    const { user } = await setup();
    await openMenu(user);

    await user.click(screen.getByRole('heading', { name: 'Tools' }));
    expect(screen.getByRole('heading', { name: 'Tools' })).toBeInTheDocument();

    await user.click(document.body);
    expect(screen.queryByRole('heading', { name: 'Tools' })).not.toBeInTheDocument();
  });

  it('only offers "Apply titles from..." when chapter references exist', async () => {
    const { user } = await setup();
    await openMenu(user);
    expect(screen.queryByRole('button', { name: 'Apply titles from...' })).not.toBeInTheDocument();
  });

  it('shows "Apply titles from..." when chapter references exist', async () => {
    const { user } = await setup({ chapterRefs: [{ id: 'r1', name: 'Ref' }] });
    await openMenu(user);
    expect(screen.getByRole('button', { name: 'Apply titles from...' })).toBeInTheDocument();
  });

  it.each([
    ['Edit Titles', 'Edit Titles'],
    ['Shift Titles', 'Shift Titles'],
    ['Shift Timestamps', 'Shift Timestamps'],
  ])('opens the %s dialog', async (buttonName, headingName) => {
    const { user } = await setup();
    await openMenu(user);
    await user.click(screen.getByRole('button', { name: buttonName }));
    expect(await screen.findByRole('heading', { name: new RegExp(headingName) })).toBeInTheDocument();
  });

  it('disables selection-dependent actions when nothing is selected', async () => {
    const { user } = await setup({
      chapters: makeChapters().map((chapter) => ({ ...chapter, selected: false })),
      selectionStats: { total: 3, selected: 0, unselected: 3 },
    });
    await openMenu(user);
    expect(screen.getByRole('button', { name: 'Quick Tidy' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Transcribe' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Delete Selected' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Delete Unselected' })).toBeEnabled();
  });

  it('deletes the current selection', async () => {
    const { user } = await setup();
    await openMenu(user);
    await user.click(screen.getByRole('button', { name: 'Delete Selected' }));
    expect(api.chapters.deleteBySelection).toHaveBeenCalledWith('selected');
  });

  it('transcribes the selection and is disabled while transcription runs', async () => {
    const { user } = await setup();
    await openMenu(user);

    const transcribeButton = screen.getByRole('button', { name: 'Transcribe' });
    expect(transcribeButton).toBeEnabled();

    emitWs('transcribing_update', { statuses: { c1: 'transcribing' } });
    await openMenu(user);
    await openMenu(user);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Transcribe' })).toBeDisabled());

    emitWs('transcribing_update', { statuses: {} });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Transcribe' })).toBeEnabled());

    await user.click(screen.getByRole('button', { name: 'Transcribe' }));
    expect(api.chapters.transcribeSelected).toHaveBeenCalledOnce();
  });

  it('applies Quick Tidy titles to selected chapters', async () => {
    const { user } = await setup({
      chapters: [
        { id: 'c1', timestamp: 0, transcript: '', title: '  chapter one  ', deleted: false, selected: true },
        { id: 'c2', timestamp: 60, transcript: '', title: 'Chapter 2', deleted: false, selected: false },
      ],
      selectionStats: { total: 2, selected: 1, unselected: 1 },
    });
    await openMenu(user);
    await user.click(screen.getByRole('button', { name: 'Quick Tidy' }));
    await waitFor(() => expect(api.chapters.applyTitles).toHaveBeenCalledOnce());
    const mappings = vi.mocked(api.chapters.applyTitles).mock.calls[0][0] as Array<{ chapter_id: string }>;
    expect(mappings).toHaveLength(1);
    expect(mappings[0].chapter_id).toBe('c1');
  });

  it('opens the Edit Titles dialog in tidy mode from the Quick Tidy gear', async () => {
    const { user } = await setup();
    await openMenu(user);
    await user.click(screen.getByRole('button', { name: 'Configure Quick Tidy' }));
    expect(await screen.findByRole('heading', { name: /Edit Titles/ })).toBeInTheDocument();
  });
});

describe('editor settings', () => {
  it('persists checkbox changes', async () => {
    const { user } = await setup();
    await openMenu(user);

    await user.click(screen.getByLabelText(/Tab to Next/));
    await waitFor(() => expect(api.config.updateEditorSettings).toHaveBeenCalledWith({ tab_navigation: true }));
  });

  it('only shows Hide Transcripts when transcripts exist', async () => {
    const { user } = await setup({
      chapters: makeChapters().map((chapter) => ({ ...chapter, transcript: '' })),
    });
    await openMenu(user);
    expect(screen.queryByLabelText(/Hide Transcripts/)).not.toBeInTheDocument();
  });

  it('shows Hide Transcripts when transcripts exist and persists it', async () => {
    const { user } = await setup();
    await openMenu(user);
    await user.click(screen.getByLabelText(/Hide Transcripts/));
    await waitFor(() => expect(api.config.updateEditorSettings).toHaveBeenCalledWith({ hide_transcriptions: true }));
  });

  it('only shows Fractional Seconds while Format Timestamps is enabled', async () => {
    const { user } = await setup();
    await openMenu(user);
    expect(screen.getByLabelText(/Fractional Seconds/)).toBeInTheDocument();

    await user.click(screen.getByLabelText(/Format Timestamps/));
    await waitFor(() => expect(api.config.updateEditorSettings).toHaveBeenCalledWith({ show_formatted_time: false }));
    await waitFor(() => expect(screen.queryByLabelText(/Fractional Seconds/)).not.toBeInTheDocument());
  });
});

describe('action bar docking', () => {
  function setWindowWidth(width: number) {
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
    window.dispatchEvent(new Event('resize'));
  }

  afterEach(() => {
    localStorage.removeItem('achew_action_bar_dock');
    localStorage.removeItem('achew_action_bar_expanded');
    setWindowWidth(1024);
  });

  it('restores a saved dock position from localStorage', async () => {
    localStorage.setItem('achew_action_bar_dock', 'left');
    await setup();

    expect(document.body.classList.contains('action-bar-dock-left')).toBe(true);
    // Side dock shows the menu sections inline, without a menu button
    expect(screen.getByRole('heading', { name: 'Tools' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Additional tools and settings' })).not.toBeInTheDocument();
  });

  it('persists dock changes made via the dock buttons', async () => {
    const { user } = await setup();
    expect(document.body.classList.contains('action-bar-dock-left')).toBe(false);

    await user.click(screen.getByRole('button', { name: 'Dock to left side' }));
    await waitFor(() => expect(document.body.classList.contains('action-bar-dock-left')).toBe(true));
    expect(localStorage.getItem('achew_action_bar_dock')).toBe('left');

    await user.click(screen.getByRole('button', { name: 'Dock to bottom' }));
    await waitFor(() => expect(document.body.classList.contains('action-bar-dock-left')).toBe(false));
    expect(localStorage.getItem('achew_action_bar_dock')).toBe('bottom');
  });

  it('persists the collapsed state', async () => {
    localStorage.setItem('achew_action_bar_dock', 'right');
    const { user } = await setup();

    await user.click(screen.getByRole('button', { name: 'Collapse' }));
    await waitFor(() => expect(document.body.classList.contains('action-bar-collapsed')).toBe(true));
    expect(localStorage.getItem('achew_action_bar_expanded')).toBe('0');
    expect(screen.getByText('2/3')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Expand' }));
    await waitFor(() => expect(document.body.classList.contains('action-bar-collapsed')).toBe(false));
    expect(localStorage.getItem('achew_action_bar_expanded')).toBe('1');
  });

  it('forces the bottom dock on small screens while keeping the stored preference', async () => {
    localStorage.setItem('achew_action_bar_dock', 'left');
    setWindowWidth(600);
    await setup();

    expect(document.body.classList.contains('action-bar-dock-left')).toBe(false);
    expect(screen.queryByRole('heading', { name: 'Tools' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Additional tools and settings' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dock to left side' })).not.toBeInTheDocument();
    expect(localStorage.getItem('achew_action_bar_dock')).toBe('left');
  });

  it('returns to the stored side dock when the window grows again', async () => {
    localStorage.setItem('achew_action_bar_dock', 'left');
    setWindowWidth(600);
    await setup();
    expect(document.body.classList.contains('action-bar-dock-left')).toBe(false);

    setWindowWidth(1200);
    await waitFor(() => expect(document.body.classList.contains('action-bar-dock-left')).toBe(true));
  });

  it('cleans up the body classes on unmount', async () => {
    localStorage.setItem('achew_action_bar_dock', 'left');
    const { unmount } = await setup();
    expect(document.body.classList.contains('action-bar-dock-left')).toBe(true);

    unmount();
    expect(document.body.classList.contains('action-bar-dock-left')).toBe(false);
    expect(document.body.classList.contains('action-bar-collapsed')).toBe(false);
  });
});

describe('realignment pins', () => {
  function realigned(pinned: Partial<Record<string, boolean>> = {}): ChapterData[] {
    return makeChapters().map((chapter) => ({
      ...chapter,
      realignment: {
        original_timestamp: chapter.timestamp,
        confidence: 0.85,
        is_guess: false,
        pinned: pinned[chapter.id] ?? false,
      },
    }));
  }

  it('offers a pin toggle for every realigned chapter but the first', async () => {
    await setup({ chapters: realigned() });
    expect(screen.getAllByRole('button', { name: 'Pin timestamp' })).toHaveLength(2);
  });

  it('pins and unpins a chapter', async () => {
    const { user } = await setup({ chapters: realigned({ c3: true }) });

    await user.click(screen.getByRole('button', { name: 'Pin timestamp' }));
    expect(api.chapters.setPinned).toHaveBeenCalledWith('c2', true);

    const unpin = screen.getByRole('button', { name: 'Unpin timestamp' });
    expect(unpin).toHaveAttribute('aria-pressed', 'true');
    await user.click(unpin);
    expect(api.chapters.setPinned).toHaveBeenCalledWith('c3', false);
  });

  it('re-runs realignment from the Offset header', async () => {
    vi.mocked(api.chapters.realign).mockResolvedValue({ message: '', realigned: 2, moved: 1 });
    const { user } = await setup({ chapters: realigned({ c2: true }) });

    await user.click(screen.getByRole('button', { name: 'Re-run realignment' }));
    expect(api.chapters.realign).toHaveBeenCalledOnce();
  });

  it('disables re-running when every chapter is pinned', async () => {
    await setup({ chapters: realigned({ c2: true, c3: true }) });
    expect(screen.getByRole('button', { name: 'Re-run realignment' })).toBeDisabled();
  });

  it('has no Offset column without realignment data', async () => {
    await setup();
    expect(screen.queryByRole('button', { name: 'Re-run realignment' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pin timestamp' })).not.toBeInTheDocument();
  });
});

describe('nudging a timestamp with the arrow keys', () => {
  // Chapter 2 sits between chapters at 0:00 and 2:00, so it may move within 0:01–1:59
  async function editChapter2(typed: string) {
    vi.mocked(api.chapters.getNearbyCues).mockResolvedValue({ cues: [] } as never);
    const { user } = await setup();
    await user.click(screen.getByRole('button', { name: '1:00.00' }));
    const input = screen.getByPlaceholderText('hh:mm:ss or seconds');
    await user.clear(input);
    await user.type(input, typed);
    return { user, input };
  }

  it('saves a nudge that stays between the neighbouring chapters', async () => {
    const { user, input } = await editChapter2('1:58');
    await user.keyboard('{ArrowUp}');
    expect(input).toHaveValue('1:59.00');
    await user.keyboard('{Enter}');
    expect(api.chapters.updateTimestamp).toHaveBeenCalledWith('c2', 119);
  });

  it.each([
    ['next', '1:59', '{ArrowUp}', 'Timestamp must be at most 1:59.00'],
    ['previous', '0:01', '{ArrowDown}', 'Timestamp must be at least 0:01.00'],
  ])('blocks saving a nudge into the %s chapter', async (_neighbour, typed, key, message) => {
    const { user } = await editChapter2(typed);
    await user.keyboard(key);
    expect(screen.getByRole('button', { name: message })).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(api.chapters.updateTimestamp).not.toHaveBeenCalled();
  });

  it('clears the error when nudged back into range', async () => {
    const { user } = await editChapter2('2:00');
    expect(screen.queryByRole('button', { name: 'Save timestamp' })).not.toBeInTheDocument();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('button', { name: 'Save timestamp' })).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(api.chapters.updateTimestamp).toHaveBeenCalledWith('c2', 119);
  });
});

describe('using the playback position', () => {
  let currentTime = 0;

  beforeEach(() => {
    currentTime = 0;
    vi.spyOn(HTMLMediaElement.prototype, 'currentTime', 'get').mockImplementation(() => currentTime);
    vi.spyOn(HTMLMediaElement.prototype, 'currentTime', 'set').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event('pause'));
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event('play'));
    });
    vi.mocked(api.chapters.getNearbyCues).mockResolvedValue({ cues: [] } as never);
  });

  afterEach(() => {
    audio.stop();
    audio.clearPlayhead();
    vi.restoreAllMocks();
  });

  async function setupPlayback(editorSettings: Record<string, unknown> = {}) {
    // Transcoded playback starts right away, without waiting for metadata jsdom never loads
    const { user } = await setup({ editorSettings, xheAac: true });
    return user;
  }

  const playRow = (index: number) => screen.getAllByRole('button', { name: 'Play' })[index];
  const input = () => screen.getByPlaceholderText('hh:mm:ss or seconds');

  it('sets the timestamp to where playback was stopped, and saves only on Enter', async () => {
    const user = await setupPlayback();
    await user.click(screen.getByRole('button', { name: '1:00.00' }));
    await user.keyboard(' ');
    expect(await screen.findByText('+0.0s')).toBeInTheDocument();
    currentTime = 3.4;
    await user.keyboard(' ');
    expect(await screen.findByText('+3.4s')).toBeInTheDocument();
    expect(input()).toHaveValue('1:00.00');

    await user.keyboard('s');
    expect(input()).toHaveValue('1:03.40');
    expect(screen.queryByText('+3.4s')).not.toBeInTheDocument();
    expect(api.chapters.updateTimestamp).not.toHaveBeenCalled();

    await user.keyboard('{Enter}');
    expect(api.chapters.updateTimestamp).toHaveBeenCalledWith('c2', 63.4);
  });

  it('replays and saves the exact position when fractions are hidden', async () => {
    const user = await setupPlayback({ show_fractional_seconds: false });
    await user.click(screen.getByRole('button', { name: '1:00' }));
    await user.click(screen.getByRole('button', { name: 'Play from edited timestamp' }));
    await screen.findByText('+0.0s');
    currentTime = 3.4;
    await user.click(screen.getByRole('button', { name: 'Use playback position' }));
    expect(input()).toHaveValue('1:03');
    expect(input()).toHaveFocus();

    await user.keyboard(' ');
    expect(api.audio.getPreviewUrl).toHaveBeenLastCalledWith(63.4);
    await user.keyboard('{Enter}');
    expect(api.chapters.updateTimestamp).toHaveBeenCalledWith('c2', 63.4);
  });

  it('refuses a position beyond the next chapter', async () => {
    const user = await setupPlayback();
    await user.click(screen.getByRole('button', { name: '1:00.00' }));
    await user.keyboard(' ');
    await screen.findByText('+0.0s');
    currentTime = 59.5;
    await waitFor(() => expect(screen.getByRole('button', { name: 'Use playback position' })).toBeDisabled());
    await user.keyboard('s');
    expect(input()).toHaveValue('1:00.00');
  });

  it('drops the position once the timestamp is changed by hand', async () => {
    const user = await setupPlayback();
    await user.click(screen.getByRole('button', { name: '1:00.00' }));
    await user.keyboard(' ');
    await screen.findByText('+0.0s');
    await user.keyboard('{ArrowUp}');
    expect(screen.queryByRole('button', { name: 'Use playback position' })).not.toBeInTheDocument();
  });

  it("opens the timestamp at a playing row's position", async () => {
    const user = await setupPlayback();
    await user.click(playRow(1));
    currentTime = 2.5;
    await user.click(await screen.findByRole('button', { name: 'Edit timestamp from playback position' }));
    expect(input()).toHaveValue('1:02.50');
    expect(api.chapters.updateTimestamp).not.toHaveBeenCalled();
  });

  it("keeps a playing row's position when its timestamp is opened", async () => {
    const user = await setupPlayback();
    await user.click(playRow(1));
    await screen.findByRole('button', { name: 'Edit timestamp from playback position' });
    currentTime = 2.5;
    await user.click(screen.getByRole('button', { name: '1:00.00' }));
    expect(input()).toHaveValue('1:00.00');
    await user.keyboard('s');
    expect(input()).toHaveValue('1:02.50');
  });

  it('only shows the position for the first chapter', async () => {
    const user = await setupPlayback();
    await user.click(playRow(0));
    expect(await screen.findByRole('timer', { name: 'Playback position' })).toHaveTextContent('0:00.00');
    expect(screen.queryByRole('button', { name: 'Edit timestamp from playback position' })).not.toBeInTheDocument();
  });
});

describe('scroll position across steps', () => {
  function scrollPageTo(y: number) {
    Object.defineProperty(window, 'scrollY', { value: y, configurable: true, writable: true });
    window.dispatchEvent(new Event('scroll'));
  }

  // jsdom has no layout; a browser reports 0 once an open dialog fixes the body in place
  async function openAddChapterDialog(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getAllByRole('button', { name: 'Add chapter after this one' })[1]);
    await waitFor(() => expect(document.body.style.position).toBe('fixed'));
    scrollPageTo(0);
  }

  async function leaveFor(step: string) {
    emitWs('step_change', { new_step: step });
    await waitFor(() => expect(screen.queryByRole('heading', { name: /Edit Chapters/ })).not.toBeInTheDocument());
  }

  beforeEach(() => {
    savedChapterEditorScroll.set(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    scrollPageTo(0);
  });

  it('keeps the position when a cue scan replaces the editor while the dialog is open', async () => {
    const { user } = await setup({ unmountOnStepChange: true });
    scrollPageTo(2300);
    await openAddChapterDialog(user);

    await leaveFor('partial_scan_prep');
    expect(get(savedChapterEditorScroll)).toBe(2300);
  });

  it('uses the position at the moment the dialog opens, even if its scroll event is still pending', async () => {
    const { user } = await setup({ unmountOnStepChange: true });
    scrollPageTo(1500);
    Object.defineProperty(window, 'scrollY', { value: 2300, configurable: true, writable: true });
    await openAddChapterDialog(user);

    await leaveFor('partial_scan_prep');
    expect(get(savedChapterEditorScroll)).toBe(2300);
  });

  it('keeps the position through a second scan started from the reopened dialog', async () => {
    savedChapterEditorScroll.set(2300);
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(((options: ScrollToOptions) => {
      if (options.top !== undefined) scrollPageTo(options.top);
    }) as typeof window.scrollTo);
    const { user } = await setup({ unmountOnStepChange: true });
    expect(scrollTo).toHaveBeenCalledWith({ top: 2300, behavior: 'instant' });
    await openAddChapterDialog(user);

    await leaveFor('partial_vad_analysis');
    expect(get(savedChapterEditorScroll)).toBe(2300);
  });

  it('still saves a position after an earlier one was saved at the top', async () => {
    savedChapterEditorScroll.set(0);
    await setup({ unmountOnStepChange: true });
    scrollPageTo(1500);

    await leaveFor('partial_scan_prep');
    expect(get(savedChapterEditorScroll)).toBe(1500);
  });

  it('does not carry the position over to another book', async () => {
    await setup({ unmountOnStepChange: true });
    scrollPageTo(1500);

    await leaveFor('idle');
    expect(get(savedChapterEditorScroll)).toBeNull();
  });
});
