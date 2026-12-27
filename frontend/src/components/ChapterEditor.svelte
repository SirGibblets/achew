<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { get } from 'svelte/store';
  import { fade, slide } from 'svelte/transition';
  import { tooltip } from '../actions/tooltip';
  import { audio, currentSegmentId, isPlaying, playhead } from '../stores/audio';
  import DocLink from './DocLink.svelte';
  import {
    canRedo,
    canUndo,
    chapters,
    progress,
    savedChapterEditorScroll,
    selectionStats,
    session,
    pendingAddChapterDialog,
    transcriptionStatuses,
  } from '../stores/session';
  import { api, handleApiError } from '../utils/api';
  import { resolveTidyOptions, tidyTitle, type TidyOptions } from '../utils/titleTools';
  import ActionBar, { type DockPosition } from './ActionBar.svelte';
  import AddChapterDialog from './AddChapterDialog.svelte';
  import AICleanupDialog from './AICleanupDialog.svelte';
  import ApplyTitlesDialog from './apply_titles/ApplyTitlesDialog.svelte';
  import EditTitlesDialog from './EditTitlesDialog.svelte';
  import PlaybackReadout from './PlaybackReadout.svelte';
  import ShiftTimestampsDialog from './ShiftTimestampsDialog.svelte';
  import ShiftTitlesDialog from './ShiftTitlesDialog.svelte';

  // Icons
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import BookMarked from '@lucide/svelte/icons/book-marked';
  import Check from '@lucide/svelte/icons/check';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Lock from '@lucide/svelte/icons/lock';
  import LockOpen from '@lucide/svelte/icons/lock-open';
  import Pause from '@lucide/svelte/icons/pause';
  import Play from '@lucide/svelte/icons/play';
  import Plus from '@lucide/svelte/icons/plus';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import X from '@lucide/svelte/icons/x';
  import Mic from '@lucide/svelte/icons/mic';

  import type { ApplyTitleMapping, DetectedCueEntry, EditorSettings, RealignResponse } from '../types/api';

  interface AICleanupErrorInfo {
    message: string;
    provider: string;
    errorType: string;
    timestamp: Date;
  }

  // Steps the editor is left for only temporarily; its scroll position is kept for the return.
  // Includes chapter_editing itself, for when the connection drops.
  const RETURNING_STEPS = new Set([
    'chapter_editing',
    'partial_scan_prep',
    'partial_audio_analysis',
    'partial_vad_analysis',
    'ai_cleanup',
    'reviewing',
  ]);

  let lastScrollY = 0;
  let loading = $state(false);
  let error = $state<string | null>(null);
  let aiCleanupError = $state<AICleanupErrorInfo | null>(null);
  let showAIConfirmation = $state(false);
  let showAddChapterDialog = $state(false);
  let showShiftTimestampsDialog = $state(false);
  let showShiftTitlesDialog = $state(false);
  let showApplyTitlesDialog = $state(false);
  let showEditTitlesDialog = $state(false);
  let editTitlesInitialMode = $state<'find-replace' | 'tidy'>('find-replace');
  let addChapterDialogChapterId = $state<string | null>(null);
  let addChapterDialogDefaultTab = $state<string | null>(null);

  let editorSettings = $state<EditorSettings>({
    tab_navigation: false,
    hide_transcriptions: false,
    show_formatted_time: true,
    show_fractional_seconds: true,
  });

  // Action bar docking (persisted per browser)
  const DOCK_STORAGE_KEY = 'achew_action_bar_dock';
  const EXPANDED_STORAGE_KEY = 'achew_action_bar_expanded';
  const DOCK_BREAKPOINT = 768;

  function loadDockPref(): DockPosition {
    try {
      const value = localStorage.getItem(DOCK_STORAGE_KEY);
      return value === 'left' || value === 'right' || value === 'bottom' ? value : 'bottom';
    } catch {
      return 'bottom';
    }
  }

  function loadExpandedPref(): boolean {
    try {
      return localStorage.getItem(EXPANDED_STORAGE_KEY) !== '0';
    } catch {
      return true;
    }
  }

  let dockPref = $state<DockPosition>(loadDockPref());
  let barExpanded = $state(loadExpandedPref());
  let innerWidth = $state(window.innerWidth);
  let canDock = $derived(innerWidth > DOCK_BREAKPOINT);
  let effectiveDock = $derived<DockPosition>(canDock ? dockPref : 'bottom');
  let barVisible = $derived($chapters.length > 0 || $canUndo);

  $effect(() => {
    try {
      localStorage.setItem(DOCK_STORAGE_KEY, dockPref);
    } catch {
      /* ignore */
    }
  });

  $effect(() => {
    try {
      localStorage.setItem(EXPANDED_STORAGE_KEY, barExpanded ? '1' : '0');
    } catch {
      /* ignore */
    }
  });

  // Shift the app content while the bar is docked to a side
  $effect(() => {
    const cls = document.body.classList;
    cls.toggle('action-bar-dock-left', barVisible && effectiveDock === 'left');
    cls.toggle('action-bar-dock-right', barVisible && effectiveDock === 'right');
    cls.toggle('action-bar-collapsed', barVisible && effectiveDock !== 'bottom' && !barExpanded);
    return () => {
      cls.remove('action-bar-dock-left', 'action-bar-dock-right', 'action-bar-collapsed');
    };
  });

  // Timestamp editing state
  let editingTimestampId = $state<string | null>(null);
  let timestampInputValue = $state('');
  let timestampValidationError = $state<string | null>(null);

  // Jump-to-cue state (populated while a timestamp is being edited)
  type JumpTarget = { timestamp: number; isOriginal: boolean };
  let nearbyCues = $state<DetectedCueEntry[] | null>(null);
  let editingOriginalTimestamp = $state<number | null>(null);
  let nearbyCuesError = $state<string | null>(null);
  let currentJumpPosition = $state<number | null>(null);

  // Shift-click range selection
  let lastClickedChapterId = $state<string | null>(null);

  let inputRefs = new SvelteMap<string, HTMLInputElement>();

  // Check if any chapters have transcriptions
  let hasTranscriptions = $derived($chapters.some((chapter) => chapter.transcript && chapter.transcript.trim() !== ''));

  let hasAlignmentData = $derived($chapters.some((chapter) => chapter.realignment != null));

  // Re-running realignment: pinned and added chapters stay put, the rest are realigned around them
  let realigning = $state(false);
  let realignResult = $state<RealignResponse | null>(null);
  let realignResultTimer: ReturnType<typeof setTimeout> | null = null;
  let isTranscribing = $derived(Object.keys($transcriptionStatuses).length > 0);
  let hasUnpinnedAlignment = $derived(
    $chapters.some((chapter) => chapter.realignment != null && !chapter.realignment.pinned && chapter.timestamp > 0.01),
  );
  // Not disabled while a run is in flight: disabling drops focus, which would hide the result tooltip
  let canRealign = $derived(!isTranscribing && hasUnpinnedAlignment);

  const PIN_TOOLTIP =
    'Click to pin this timestamp. Pinned chapters stay where they are when you re-run realignment, and the other chapters are realigned around them.';
  const UNPIN_TOOLTIP =
    'Pinned: this timestamp stays where it is when you re-run realignment, and the other chapters are realigned around it. Click to unpin.';

  let realignTooltip = $derived.by(() => {
    if (realignResult) {
      const { realigned, moved } = realignResult;
      const summary = moved === 0 ? 'no timestamps changed' : `${moved} timestamp${moved === 1 ? '' : 's'} changed`;
      return `Realigned ${realigned} chapter${realigned === 1 ? '' : 's'}: ${summary}.`;
    }
    if (!hasUnpinnedAlignment) return 'Every chapter is pinned. Unpin a chapter to realign it.';
    if (isTranscribing) return 'Re-run realignment is unavailable while chapters are being transcribed.';
    return 'Re-run realignment. Pinned chapters and chapters you added stay where they are, and the other chapters are realigned around them. The Offset column shows each chapter’s distance from its reference timestamp.';
  });

  let showTranscriptions = $derived(hasTranscriptions && !editorSettings.hide_transcriptions);

  // Load chapters and AI options when component mounts
  onMount(async () => {
    await loadEditorSettings();
    await loadChapters();
    await tick();

    // Restore scroll if it hasn't been consumed by the pendingAddChapterDialog effect
    restoreSavedScroll();

    window.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('keydown', handleKeydown);
  });

  // Transcription progress/cancel bar; show after 1000ms
  let showTranscriptionBar = $state(false);
  let transcriptionBarTimer: ReturnType<typeof setTimeout> | null = null;
  let cancellingTranscription = $state(false);

  $effect(() => {
    const hasStatuses = Object.keys($transcriptionStatuses).length > 0;
    if (hasStatuses && !showTranscriptionBar) {
      if (!transcriptionBarTimer) {
        transcriptionBarTimer = setTimeout(() => {
          showTranscriptionBar = true;
          transcriptionBarTimer = null;
        }, 1000);
      }
    } else if (!hasStatuses) {
      if (transcriptionBarTimer) {
        clearTimeout(transcriptionBarTimer);
        transcriptionBarTimer = null;
      }
      showTranscriptionBar = false;
    }
  });

  let transcriptionProgress = $derived(
    (() => {
      const entries = Object.values($transcriptionStatuses);
      const total = entries.length;
      if (total === 0) return { finished: 0, total: 0, percent: 0 };
      const finished = entries.filter((s) => s === 'finished').length;
      const transcribing = entries.filter((s) => s === 'transcribing').length;
      const percent = Math.round(((finished + transcribing * 0.5) / total) * 100);
      return { finished, total, percent };
    })(),
  );

  async function cancelTranscriptions() {
    cancellingTranscription = true;
    try {
      await api.chapters.cancelTranscriptions();
    } catch (err) {
      error = handleApiError(err);
    } finally {
      cancellingTranscription = false;
    }
  }

  onDestroy(() => {
    // $session still holds the previous step while the step change tears the editor down
    if (!RETURNING_STEPS.has(get(session).step)) {
      savedChapterEditorScroll.set(null);
    } else if (get(savedChapterEditorScroll) === null) {
      savedChapterEditorScroll.set(lastScrollY);
    }
    audio.stop();
    audio.clearPlayhead();
    window.removeEventListener('scroll', handleScroll);
    window.removeEventListener('keydown', handleKeydown);
    if (transcriptionBarTimer) {
      clearTimeout(transcriptionBarTimer);
    }
    if (realignResultTimer) {
      clearTimeout(realignResultTimer);
    }
  });

  // Monitor AI cleanup progress for errors
  $effect(() => {
    if ($progress && $progress.step === 'ai_cleanup') {
      if (
        $progress.percent === 0 &&
        $progress.message &&
        ($progress.message.includes('failed') ||
          $progress.message.includes('error') ||
          $progress.message.includes('authentication') ||
          $progress.message.includes('rate limit') ||
          $progress.message.includes('connection'))
      ) {
        // Set AI cleanup error with additional context
        const errorDetails = ($progress.details || {}) as { provider?: string; error_type?: string };
        aiCleanupError = {
          message: $progress.message,
          provider: errorDetails.provider || 'Unknown',
          errorType: errorDetails.error_type || 'unknown',
          timestamp: new Date(),
        };
      } else if ($progress.percent > 0) {
        // Clear error if processing progresses successfully
        aiCleanupError = null;
      }
    } else if ($progress && $progress.step === 'chapter_editing' && $progress.percent === 100) {
      // Clear error when successfully completing and returning to chapter editing
      aiCleanupError = null;
    }
  });

  async function loadEditorSettings() {
    try {
      editorSettings = await api.config.getEditorSettings();
    } catch (err) {
      console.warn('Failed to load editor settings:', err);
    }
  }

  async function saveEditorSettings(updates: Partial<EditorSettings>) {
    try {
      const response = await api.config.updateEditorSettings(updates);
      editorSettings = response.editor_settings;
    } catch (err) {
      error = handleApiError(err);
    }
  }

  function handleScroll() {
    // An open dialog freezes the page with a fixed body, which reports a scroll position of 0.
    // A scan can replace the editor before the position is back, so keep the one from before.
    if (document.body.style.position === 'fixed') return;
    lastScrollY = window.scrollY;
  }

  function restoreSavedScroll() {
    const saved = get(savedChapterEditorScroll);
    if (saved === null) return;
    // Clear it even when it's 0: a leftover value stops later positions from being saved
    savedChapterEditorScroll.set(null);
    lastScrollY = saved;
    if (saved > 0) window.scrollTo({ top: saved, behavior: 'instant' });
  }

  // Keyboard shortcuts
  function handleKeydown(event: KeyboardEvent) {
    // Check if user is typing in an input field
    const target = event.target as HTMLElement;
    if (target.tagName === 'INPUT') {
      if (event.key === 'Tab' && editorSettings.tab_navigation) {
        event.preventDefault();
        handleTabNavigation(target as HTMLInputElement, event.shiftKey);
      }
      return;
    }

    const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
    const ctrlKey = isMac ? event.metaKey : event.ctrlKey;

    if (ctrlKey && event.key === 'z' && !event.shiftKey) {
      event.preventDefault();
      undo();
    } else if (ctrlKey && (event.key === 'y' || (event.key === 'z' && event.shiftKey))) {
      event.preventDefault();
      redo();
    }
  }

  function handleTabNavigation(currentInput: HTMLInputElement, isReverse = false) {
    const selectedChapters = $chapters.filter((ch) => ch.selected);
    const currentChapterId = getCurrentChapterIdFromInput(currentInput);
    const currentChapterIndex = selectedChapters.findIndex((ch) => ch.id === currentChapterId);

    if (currentChapterIndex === -1) return;

    let targetChapter = null;

    if (isReverse) {
      if (currentChapterIndex > 0) {
        targetChapter = selectedChapters[currentChapterIndex - 1];
      }
    } else {
      if (currentChapterIndex < selectedChapters.length - 1) {
        targetChapter = selectedChapters[currentChapterIndex + 1];
      }
    }

    if (targetChapter) {
      const targetInput = inputRefs.get(targetChapter.id);
      if (targetInput) {
        targetInput.focus();
        targetInput.select();

        scrollToFocusedInput(targetInput);
      }
    }
  }

  function scrollToFocusedInput(input: HTMLElement) {
    requestAnimationFrame(() => {
      const inputRect = input.getBoundingClientRect();
      // When docked to a side, the bar spans the viewport height and never
      // covers content vertically, so only measure it in the bottom dock.
      const stickyBar = effectiveDock === 'bottom' ? document.querySelector('.sticky-action-bar') : null;
      const stickyBarRect = stickyBar ? stickyBar.getBoundingClientRect() : null;

      const bottomBarHeight = stickyBarRect ? stickyBarRect.height : 0;
      const padding = 32;
      const scrollTarget = inputRect.bottom + bottomBarHeight + padding;
      const viewportHeight = window.innerHeight;

      if (scrollTarget > viewportHeight) {
        const scrollOffset = scrollTarget - viewportHeight;
        window.scrollBy({
          top: scrollOffset,
          behavior: 'smooth',
        });
      }
    });
  }

  function getCurrentChapterIdFromInput(input: HTMLInputElement) {
    for (const [chapterId, ref] of inputRefs.entries()) {
      if (ref === input) {
        return chapterId;
      }
    }
    return null;
  }

  async function loadChapters() {
    if ($session.step !== 'chapter_editing') return;

    loading = true;
    error = null;

    try {
      await session.loadChapters();
    } catch (err) {
      error = handleApiError(err);
    } finally {
      loading = false;
    }
  }

  // History operations
  async function undo() {
    if (!$canUndo) return;

    try {
      await api.chapters.undo();
      // Clear audio cache when chapter structure changes via undo
      audio.clearSegmentCache();
    } catch (err) {
      error = handleApiError(err);
    }
  }

  async function redo() {
    if (!$canRedo) return;

    try {
      await api.chapters.redo();
      // Clear audio cache when chapter structure changes via redo
      audio.clearSegmentCache();
    } catch (err) {
      error = handleApiError(err);
    }
  }

  // Individual chapter operations
  async function updateChapterTitle(chapterId: string, newTitle: string) {
    try {
      await api.chapters.updateTitle(chapterId, newTitle);
    } catch (err) {
      error = handleApiError(err);
    }
  }

  async function setChapterPinned(chapterId: string, pinned: boolean) {
    try {
      await api.chapters.setPinned(chapterId, pinned);
    } catch (err) {
      error = handleApiError(err);
    }
  }

  async function rerunRealignment() {
    if (realigning || !canRealign) return;

    realigning = true;
    try {
      const result = await api.chapters.realign();
      // Timestamps moved, so cached chapter audio no longer lines up
      audio.clearSegmentCache();
      realignResult = result;
      if (realignResultTimer) clearTimeout(realignResultTimer);
      realignResultTimer = setTimeout(() => {
        realignResult = null;
        realignResultTimer = null;
      }, 4000);
    } catch (err) {
      error = handleApiError(err);
    } finally {
      realigning = false;
    }
  }

  async function setChapterSelection(chapterIds: string[] | null, selected: boolean) {
    try {
      await api.chapters.setSelection({ chapterIds, selected });
    } catch (err) {
      error = handleApiError(err);
    }
  }

  async function handleSelectionCheckboxClick(chapterId: string, event: MouseEvent) {
    event.preventDefault();

    const visible = $chapters.filter((ch) => ch.id !== undefined && ch.id !== null);
    const idx = visible.findIndex((ch) => ch.id === chapterId);
    if (idx === -1) return;

    const newValue = !visible[idx].selected;

    if (event.shiftKey && lastClickedChapterId !== null) {
      const lastIdx = visible.findIndex((ch) => ch.id === lastClickedChapterId);
      if (lastIdx !== -1 && lastIdx !== idx) {
        const lo = Math.min(lastIdx, idx);
        const hi = Math.max(lastIdx, idx);
        const ids = visible.slice(lo, hi + 1).map((ch) => ch.id);
        lastClickedChapterId = chapterId;
        await setChapterSelection(ids, newValue);
        return;
      }
    }

    lastClickedChapterId = chapterId;
    await setChapterSelection([chapterId], newValue);
  }

  async function deleteChapter(chapterId: string) {
    try {
      await api.chapters.delete(chapterId);
      // Clear audio cache when chapters are deleted to prevent wrong segments from playing
      audio.clearSegmentCache();
    } catch (err) {
      error = handleApiError(err);
    }
  }

  async function deleteBySelection(target: 'selected' | 'unselected') {
    const count = target === 'selected' ? $selectionStats.selected : $selectionStats.unselected;
    if (count === 0) return;
    try {
      await api.chapters.deleteBySelection(target);
      audio.clearSegmentCache();
    } catch (err) {
      error = handleApiError(err);
    }
  }

  // Transcription
  async function transcribeChapter(chapterId: string) {
    try {
      await api.chapters.transcribe(chapterId);
    } catch (err) {
      error = handleApiError(err);
    }
  }

  async function transcribeSelected() {
    try {
      await api.chapters.transcribeSelected();
    } catch (err) {
      error = handleApiError(err);
    }
  }

  async function quickTidy() {
    const options = resolveTidyOptions(editorSettings.tidy_options);
    const mappings: ApplyTitleMapping[] = [];
    for (const chapter of $chapters) {
      if (chapter.deleted || !chapter.selected) continue;
      const newTitle = tidyTitle(chapter.title, options).trim();
      if (newTitle !== chapter.title) {
        mappings.push({ chapter_id: chapter.id, new_title: newTitle });
      }
    }
    if (mappings.length === 0) return;
    try {
      await api.chapters.applyTitles(mappings);
    } catch (err) {
      error = handleApiError(err);
    }
  }

  function openEditTitlesDialog(mode: 'find-replace' | 'tidy') {
    editTitlesInitialMode = mode;
    showEditTitlesDialog = true;
  }

  async function saveTidyDefaults(options: TidyOptions) {
    const response = await api.config.updateEditorSettings({ tidy_options: options });
    editorSettings = response.editor_settings;
  }

  // Audio playback. The title dialogs play under the bare chapter ID, so the rows use their
  // own IDs to keep a dialog's playback from showing up behind it.
  const rowSegmentId = (chapterId: string) => `chapter-row-${chapterId}`;
  const editSegmentId = (chapterId: string) => `timestamp-edit-${chapterId}`;

  // Derived so that rows only re-render when another segment plays, not on every position update
  let playheadSegmentId = $derived($playhead?.segmentId ?? null);

  async function playChapter(chapterId: string) {
    if ($session.step !== 'chapter_editing') return;

    try {
      if ($currentSegmentId === rowSegmentId(chapterId) && $isPlaying) {
        // Stop the current playback instead of pausing
        audio.stop();
      } else {
        const chapter = $chapters.find((ch) => ch.id === chapterId);
        const chapterTimestamp = chapter ? chapter.timestamp : null;

        await audio.play(rowSegmentId(chapterId), chapterTimestamp);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      error = `Failed to play audio: ${message}`;
    }
  }

  // Format timestamp
  function formatTimestamp(seconds: number) {
    if (!editorSettings.show_formatted_time) {
      // Show raw seconds with 2 decimal places
      return seconds.toFixed(2);
    }

    // Show formatted time hh:mm:ss, optionally with hundredths on the seconds
    const showFractions = editorSettings.show_fractional_seconds !== false;
    const rounded = showFractions ? Math.round(seconds * 100) / 100 : Math.floor(seconds);
    const hours = Math.floor(rounded / 3600);
    const minutes = Math.floor((rounded % 3600) / 60);
    const secsValue = rounded % 60;
    const secs = showFractions ? secsValue.toFixed(2).padStart(5, '0') : secsValue.toString().padStart(2, '0');

    if (hours > 0) {
      return `${hours}:${minutes.toString().padStart(2, '0')}:${secs}`;
    } else {
      return `${minutes}:${secs}`;
    }
  }

  // Title editing with debounce
  let titleTimeouts = new SvelteMap<string, ReturnType<typeof setTimeout>>();

  function handleTitleEdit(chapterId: string, newTitle: string, originalTitle: string) {
    if (newTitle === originalTitle) return;

    // Clear existing timeout
    if (titleTimeouts.has(chapterId)) {
      clearTimeout(titleTimeouts.get(chapterId));
    }

    // Set new timeout
    const timeoutId = setTimeout(() => {
      updateChapterTitle(chapterId, newTitle);
      titleTimeouts.delete(chapterId);
    }, 600);

    titleTimeouts.set(chapterId, timeoutId);
  }

  function trackInput(node: HTMLInputElement, chapterId: string) {
    inputRefs.set(chapterId, node);

    return {
      destroy() {
        inputRefs.delete(chapterId);
      },
    };
  }

  // Action to focus input elements
  function focusInput(node: HTMLInputElement | HTMLTextAreaElement) {
    node.focus();
    node.select();
  }

  // AI cleanup
  async function processSelectedWithAI() {
    if ($selectionStats.selected === 0) return;
    handleScroll();
    showAIConfirmation = true;
  }

  async function handleAICleanupConfirm(aiOptions: import('../types/api').AIOptions) {
    try {
      await api.batch.processSelected(aiOptions);
    } catch (err) {
      error = handleApiError(err);
    }
  }

  function handleAICleanupCancel() {
    showAIConfirmation = false;
  }

  function handleAICleanupError(err: unknown) {
    error = handleApiError(err);
  }

  // Quick restore transcript as the title
  async function restoreTranscript(chapterId: string, transcript: string) {
    if ($session.step !== 'chapter_editing') return;

    try {
      await updateChapterTitle(chapterId, transcript);
    } catch (err) {
      error = handleApiError(err);
    }
  }

  function openAddChapterDialog(chapterId: string, defaultTab: string | null = null) {
    handleScroll(); // The latest scroll event may not have arrived yet, and the dialog locks the page
    addChapterDialogChapterId = chapterId;
    addChapterDialogDefaultTab = defaultTab;
    showAddChapterDialog = true;
  }

  function handleAddChapterConfirm() {
    showAddChapterDialog = false;
    addChapterDialogChapterId = null;
    addChapterDialogDefaultTab = null;
  }

  function handleAddChapterCancel() {
    showAddChapterDialog = false;
    addChapterDialogChapterId = null;
    addChapterDialogDefaultTab = null;
  }

  // Re-open add-chapter dialog after a partial scan completes
  $effect(() => {
    if ($pendingAddChapterDialog) {
      const { chapter_id, open_tab } = $pendingAddChapterDialog;
      pendingAddChapterDialog.set(null);

      // Restore scroll before the dialog opens (so its freeze captures the right position)
      restoreSavedScroll();

      openAddChapterDialog(chapter_id, open_tab);
    }
  });

  // Go to review page
  function goToReview() {
    savedChapterEditorScroll.set(window.scrollY);
    window.scrollTo({ top: 0, behavior: 'instant' });
    api.session
      .gotoReview()
      .then(() => session.loadActiveSession())
      .catch((err) => {
        restoreSavedScroll();
        error = handleApiError(err);
      });
  }

  // Timestamp editing functions
  function startTimestampEdit(chapterId: string, currentTimestamp: number) {
    if (editingTimestampId !== chapterId) endEditPlayback();
    editingTimestampId = chapterId;
    timestampInputValue = formatTimestamp(currentTimestamp);
    timestampValidationError = null;
    editingOriginalTimestamp = currentTimestamp;
    currentJumpPosition = currentTimestamp;
    nearbyCues = null;
    nearbyCuesError = null;
    api.chapters
      .getNearbyCues(chapterId)
      .then((response) => {
        if (editingTimestampId === chapterId) nearbyCues = response.cues;
      })
      .catch((err) => {
        if (editingTimestampId === chapterId) nearbyCuesError = handleApiError(err);
      });
  }

  function clearJumpState() {
    nearbyCues = null;
    editingOriginalTimestamp = null;
    nearbyCuesError = null;
    currentJumpPosition = null;
  }

  // A row that was already playing when its timestamp was opened counts as well, so its
  // position carries over into the edit box
  function isEditSegment(segmentId: string | null, chapterId: string): boolean {
    return segmentId === editSegmentId(chapterId) || segmentId === rowSegmentId(chapterId);
  }

  function endEditPlayback() {
    if (editingTimestampId === null) return;
    if (isEditSegment($currentSegmentId, editingTimestampId)) audio.stop();
    if (isEditSegment(playheadSegmentId, editingTimestampId)) audio.clearPlayhead();
  }

  function cancelTimestampEdit() {
    endEditPlayback();
    editingTimestampId = null;
    timestampInputValue = '';
    timestampValidationError = null;
    clearJumpState();
  }

  function buildJumpList(): JumpTarget[] {
    if (editingOriginalTimestamp === null || nearbyCues === null) return [];
    const COLLISION = 0.1;
    const original = editingOriginalTimestamp;
    const result: JumpTarget[] = [{ timestamp: original, isOriginal: true }];
    for (const cue of nearbyCues) {
      if (Math.abs(cue.timestamp - original) > COLLISION) {
        result.push({ timestamp: cue.timestamp, isOriginal: false });
      }
    }
    result.sort((a, b) => a.timestamp - b.timestamp);
    return result;
  }

  function findJumpTarget(direction: 'prev' | 'next', current: number): JumpTarget | undefined {
    const list = buildJumpList();
    if (direction === 'next') {
      return list.find((t) => t.timestamp > current);
    }
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].timestamp < current) return list[i];
    }
    return undefined;
  }

  function jumpToCue(direction: 'prev' | 'next', chapterId: string) {
    if (currentJumpPosition === null) return;
    const target = findJumpTarget(direction, currentJumpPosition);
    if (!target) return;
    timestampInputValue = formatTimestamp(target.timestamp);
    currentJumpPosition = target.timestamp;
    timestampValidationError = null;
    audio.play(editSegmentId(chapterId), target.timestamp);
  }

  function jumpTooltip(target: JumpTarget | undefined, current: number, dir: 'prev' | 'next'): string {
    if (!target) {
      return dir === 'next'
        ? 'No cues before next chapter. Use the Add Chapter button to scan for cues.'
        : 'No cues after previous chapter. Use the Add Chapter button to scan for cues.';
    }
    if (target.isOriginal) {
      return `Jump to original timestamp: ${formatTimestamp(target.timestamp)}`;
    }
    const delta = target.timestamp - current;
    const sign = delta >= 0 ? '+' : '-';
    return `Jump to ${dir} cue: ${formatTimestamp(target.timestamp)} (${sign}${formatTimestamp(Math.abs(delta))})`;
  }

  function parseTimestampInput(input: string) {
    // Remove any non-numeric characters except : and .
    const cleaned = input.replace(/[^0-9:.\s]/g, '').trim();

    // Split by colon and parse as numbers
    const parts = cleaned.split(':').map(Number);

    if (parts.length === 2) {
      // mm:ss format
      const [minutes, seconds] = parts;
      return minutes * 60 + seconds;
    }

    if (parts.length === 3) {
      // hh:mm:ss format
      const [hours, minutes, seconds] = parts;
      return hours * 3600 + minutes * 60 + seconds;
    }

    // Try to parse as seconds
    const seconds = parseFloat(cleaned);
    if (!isNaN(seconds) && seconds >= 0) {
      return seconds;
    }

    return null;
  }

  function validateTimestamp(chapterId: string, timestamp: number) {
    const currentChapterIndex = $chapters.findIndex((ch) => ch.id === chapterId);

    if (currentChapterIndex === -1) return null;

    const prevChapter = currentChapterIndex > 0 ? $chapters[currentChapterIndex - 1] : null;
    const nextChapter = currentChapterIndex < $chapters.length - 1 ? $chapters[currentChapterIndex + 1] : null;

    const minTimestamp = prevChapter ? prevChapter.timestamp + 1 : 1;
    const maxTimestamp = nextChapter ? nextChapter.timestamp - 1 : ($session.book?.duration ?? Infinity) - 1;

    if (timestamp < minTimestamp) {
      return `Timestamp must be at least ${formatTimestamp(minTimestamp)}`;
    }

    if (timestamp > maxTimestamp) {
      return `Timestamp must be at most ${formatTimestamp(maxTimestamp)}`;
    }

    return null;
  }

  // formatTimestamp() is lossy (floors to whole seconds when fractional seconds are off,
  // rounds to hundredths otherwise), so re-parsing the displayed string drops the finer
  // precision of a jumped, nudged or playback position. When the input still reflects
  // currentJumpPosition, use that exact value; only fall back to the parsed input when the
  // user has typed something different.
  function exactTimestamp(parsedTimestamp: number): number {
    return currentJumpPosition !== null && formatTimestamp(currentJumpPosition) === timestampInputValue
      ? currentJumpPosition
      : parsedTimestamp;
  }

  async function saveTimestampEdit(chapterId: string) {
    if (timestampValidationError) {
      return;
    }

    const parsedTimestamp = parseTimestampInput(timestampInputValue);
    if (parsedTimestamp === null) {
      timestampValidationError = 'Invalid timestamp format. Use hh:mm:ss, mm:ss, or seconds.';
      return;
    }

    try {
      await api.chapters.updateTimestamp(chapterId, exactTimestamp(parsedTimestamp));
      cancelTimestampEdit();
    } catch (err) {
      timestampValidationError = handleApiError(err);
    }
  }

  function nudgeTimestamp(delta: number, chapterId: string) {
    endEditPlayback();
    const current = parseTimestampInput(timestampInputValue) || 0;
    const nudged = Math.max(0, current + delta);
    timestampInputValue = formatTimestamp(nudged);
    currentJumpPosition = nudged;
    // Setting the value from code fires no input event, so validate here as well
    timestampValidationError = validateTimestamp(chapterId, nudged);
  }

  function setFromPlayback(chapterId: string) {
    if (!isEditSegment(playheadSegmentId, chapterId)) return;
    const position = audio.readPlayhead();
    if (position === null || validateTimestamp(chapterId, position) !== null) return;
    endEditPlayback();
    timestampInputValue = formatTimestamp(position);
    currentJumpPosition = position;
    timestampValidationError = null;
  }

  // Clicking a row's playback position opens its timestamp for editing with that position filled in
  function editFromPlayback(chapter: { id: string; timestamp: number }) {
    startTimestampEdit(chapter.id, chapter.timestamp);
    setFromPlayback(chapter.id);
  }

  function handleTimestampInputKeydown(event: KeyboardEvent, chapterId: string) {
    if (event.key === 'Enter') {
      event.preventDefault();
      saveTimestampEdit(chapterId);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelTimestampEdit();
    } else if (event.key === ' ') {
      event.preventDefault();
      if (!timestampValidationError) {
        playFromEditedTimestamp(chapterId);
      }
    } else if (event.key.toLowerCase() === 's' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      setFromPlayback(chapterId);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (event.shiftKey) {
        jumpToCue('next', chapterId);
      } else {
        nudgeTimestamp(1, chapterId);
      }
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (event.shiftKey) {
        jumpToCue('prev', chapterId);
      } else {
        nudgeTimestamp(-1, chapterId);
      }
    }
  }

  function handleTimestampInputChange() {
    endEditPlayback();

    const parsedTimestamp = parseTimestampInput(timestampInputValue);
    if (parsedTimestamp !== null && editingTimestampId !== null) {
      timestampValidationError = validateTimestamp(editingTimestampId, parsedTimestamp);
      currentJumpPosition = parsedTimestamp;
    } else if (parsedTimestamp === null) {
      timestampValidationError = 'Invalid timestamp format. Use hh:mm:ss, mm:ss, or seconds.';
      currentJumpPosition = null;
    }
  }

  function playFromEditedTimestamp(chapterId: string) {
    const parsedTimestamp = parseTimestampInput(timestampInputValue);
    if (parsedTimestamp !== null && !timestampValidationError) {
      try {
        if (isEditSegment($currentSegmentId, chapterId) && $isPlaying) {
          audio.stop();
        } else {
          audio.play(editSegmentId(chapterId), exactTimestamp(parsedTimestamp));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        error = `Failed to play audio: ${message}`;
      }
    }
  }
</script>

<svelte:window bind:innerWidth />

<div class="chapter-editor">
  {#if error}
    <div class="alert alert-danger">
      {error}
      <button class="btn btn-sm btn-outline float-right" onclick={() => (error = null)}> Dismiss </button>
    </div>
  {/if}

  {#if aiCleanupError}
    <div class="alert alert-danger">
      <div class="alert-header">
        <TriangleAlert size="20" />
        <strong>AI Cleanup Failed</strong>
        <button class="btn btn-sm btn-outline float-right" onclick={() => (aiCleanupError = null)}> Dismiss </button>
      </div>
      <div class="alert-content">
        <p>{aiCleanupError.message}</p>
        {#if aiCleanupError.provider && aiCleanupError.provider !== 'Unknown'}
          <small class="text-muted">Provider: {aiCleanupError.provider}</small>
        {/if}
      </div>
    </div>
  {/if}

  <!-- Page Header -->
  <div class="page-header">
    <h2>Edit Chapters <DocLink path="/editor/overview/" featureName="the Chapter Editor" size="16" /></h2>
    <p>Review and edit your audiobook chapters</p>
  </div>

  <!-- Chapter Table -->
  {#if loading}
    <div class="text-center p-4">
      <div class="spinner"></div>
      <p>Loading chapters…</p>
    </div>
  {:else if $chapters.length === 0}
    <div class="empty-state">
      <div class="empty-icon">
        <BookMarked size="48" />
      </div>
      <h3>No chapters found</h3>
      <p>Chapters will appear here once processing is complete.</p>
    </div>
  {:else}
    <div class="table-container">
      <table class="table">
        <thead>
          <tr>
            <th style="width: 1px">
              <input
                type="checkbox"
                checked={$selectionStats.selected === $selectionStats.total && $selectionStats.total > 0}
                indeterminate={$selectionStats.selected > 0 && $selectionStats.selected < $selectionStats.total}
                onchange={(e) =>
                  api.chapters.setSelection({
                    selected: (e.target as HTMLInputElement).checked,
                  })}
              />
            </th>
            <th style="width: 1px" class="time-header"> Time </th>
            {#if hasAlignmentData}
              <th style="width: 1px" class="offset-header">
                <div class="header-with-icon">
                  Offset
                  <button
                    type="button"
                    class="realign-btn"
                    class:spinning={realigning}
                    class:done={realignResult !== null}
                    onclick={rerunRealignment}
                    disabled={!canRealign}
                    aria-busy={realigning}
                    aria-label="Re-run realignment"
                    use:tooltip={{ text: realignTooltip, delay: 0, maxWidth: 320, dismissOnClick: false }}
                  >
                    {#if realignResult !== null}
                      <Check size="14" />
                    {:else}
                      <RefreshCw size="14" />
                    {/if}
                  </button>
                </div>
              </th>
            {/if}
            {#if showTranscriptions}
              <th style="width: 1px">Transcript</th>
              <th style="width: 1px"></th>
            {/if}
            <th>Title</th>
            <th style="width: 1px">Actions</th>
            <!-- Zero-width column header for the floating add-chapter buttons -->
            <th style="width: 0; min-width: 0; padding: 0;"></th>
          </tr>
        </thead>
        <tbody>
          {#each $chapters.filter((ch) => ch.id !== undefined && ch.id !== null) as chapter (chapter.id)}
            <tr
              class="chapter-row"
              class:dimmed={!chapter.selected}
              class:transcribing={$transcriptionStatuses[chapter.id]}
            >
              <td>
                <input
                  type="checkbox"
                  checked={chapter.selected}
                  onclick={(e) => handleSelectionCheckboxClick(chapter.id, e)}
                />
                {#if $transcriptionStatuses[chapter.id]}
                  <div class="transcribing-overlay">
                    {#if $transcriptionStatuses[chapter.id] === 'finished'}
                      Finished
                    {:else}
                      <div class="transcribing-spinner"></div>
                      {#if $transcriptionStatuses[chapter.id] === 'transcribing'}
                        Transcribing…
                      {:else}
                        Pending…
                      {/if}
                    {/if}
                  </div>
                {/if}
              </td>
              <td class="timestamp" class:editing={editingTimestampId === chapter.id}>
                {#if editingTimestampId === chapter.id}
                  <!-- Reserve the cell's normal width: the edit overlay is position:absolute,
                       so without this the auto-layout column collapses to the next-widest row. -->
                  <span class="timestamp-width-keeper" aria-hidden="true">{formatTimestamp(chapter.timestamp)}</span>
                  <div
                    class="timestamp-edit-overlay"
                    class:with-fractions={editorSettings.show_fractional_seconds !== false}
                    class:with-playback={isEditSegment(playheadSegmentId, chapter.id)}
                  >
                    <button
                      class="timestamp-play-btn"
                      class:disabled={timestampValidationError}
                      class:playing={isEditSegment($currentSegmentId, chapter.id) && $isPlaying}
                      onmousedown={(e) => e.preventDefault()}
                      onclick={() => playFromEditedTimestamp(chapter.id)}
                      aria-label={timestampValidationError
                        ? 'Cannot play: invalid timestamp'
                        : 'Play from edited timestamp'}
                      use:tooltip={timestampValidationError
                        ? 'Cannot play: invalid timestamp'
                        : 'Play from edited timestamp'}
                      disabled={!!timestampValidationError}
                    >
                      {#if isEditSegment($currentSegmentId, chapter.id) && $isPlaying}
                        <Pause size="14" />
                      {:else}
                        <Play size="14" />
                      {/if}
                    </button>
                    <div class="timestamp-input-wrap">
                      <input
                        class="timestamp-input"
                        class:error={timestampValidationError}
                        bind:value={timestampInputValue}
                        onkeydown={(e) => handleTimestampInputKeydown(e, chapter.id)}
                        oninput={handleTimestampInputChange}
                        placeholder="hh:mm:ss or seconds"
                        use:focusInput
                      />
                      {#if nearbyCuesError !== null}
                        <span
                          class="jump-fetch-error"
                          use:tooltip={`Could not load cues: ${nearbyCuesError}`}
                          transition:fade={{ duration: 250 }}
                        >
                          <TriangleAlert size="10" />
                        </span>
                      {:else}
                        {@const cuesLoaded = nearbyCues !== null}
                        {@const current = currentJumpPosition ?? parseTimestampInput(timestampInputValue) ?? 0}
                        {@const prevTarget = cuesLoaded ? findJumpTarget('prev', current) : undefined}
                        {@const nextTarget = cuesLoaded ? findJumpTarget('next', current) : undefined}
                        <button
                          type="button"
                          class="jump-btn jump-btn-prev"
                          class:loaded={cuesLoaded}
                          disabled={!cuesLoaded || !prevTarget}
                          aria-label="Jump to previous cue"
                          use:tooltip={{ text: jumpTooltip(prevTarget, current, 'prev'), dismissOnClick: false }}
                          onmousedown={(e) => e.preventDefault()}
                          onclick={() => jumpToCue('prev', chapter.id)}
                        >
                          <ChevronLeft size="12" />
                        </button>
                        <button
                          type="button"
                          class="jump-btn jump-btn-next"
                          class:loaded={cuesLoaded}
                          disabled={!cuesLoaded || !nextTarget}
                          aria-label="Jump to next cue"
                          use:tooltip={{ text: jumpTooltip(nextTarget, current, 'next'), dismissOnClick: false }}
                          onmousedown={(e) => e.preventDefault()}
                          onclick={() => jumpToCue('next', chapter.id)}
                        >
                          <ChevronRight size="12" />
                        </button>
                      {/if}
                    </div>
                    {#if timestampValidationError}
                      <button
                        class="timestamp-warning-btn"
                        aria-label={timestampValidationError}
                        use:tooltip={timestampValidationError}
                      >
                        <TriangleAlert size="14" />
                      </button>
                    {:else}
                      <button
                        class="timestamp-save-btn"
                        onclick={() => saveTimestampEdit(chapter.id)}
                        aria-label="Save timestamp"
                        use:tooltip={'Save timestamp'}
                      >
                        <Check size="14" />
                      </button>
                    {/if}
                    <button
                      class="timestamp-cancel-btn"
                      onclick={cancelTimestampEdit}
                      aria-label="Cancel editing"
                      use:tooltip={'Cancel editing'}
                    >
                      <X size="14" />
                    </button>
                    {#if $playhead && isEditSegment(playheadSegmentId, chapter.id)}
                      <div class="timestamp-playback">
                        <PlaybackReadout
                          playhead={$playhead}
                          {formatTimestamp}
                          invalidReason={validateTimestamp(chapter.id, $playhead.position)}
                          onset={() => setFromPlayback(chapter.id)}
                        />
                      </div>
                    {/if}
                  </div>
                {:else if chapter.timestamp > 0.01}
                  <button
                    class="timestamp-display"
                    onclick={() => startTimestampEdit(chapter.id, chapter.timestamp)}
                    use:tooltip={'Edit timestamp'}
                  >
                    {formatTimestamp(chapter.timestamp)}
                  </button>
                {:else}
                  <span class="timestamp-display readonly" use:tooltip={'The first chapter must start at 0'}>
                    {formatTimestamp(chapter.timestamp)}
                  </span>
                {/if}
                {#if $playhead && editingTimestampId !== chapter.id && playheadSegmentId === rowSegmentId(chapter.id)}
                  {#if chapter.timestamp > 0.01 && validateTimestamp(chapter.id, $playhead.position) === null}
                    <button
                      class="row-playback"
                      onclick={() => editFromPlayback(chapter)}
                      aria-label="Edit timestamp from playback position"
                      use:tooltip={'Edit timestamp from this position'}
                    >
                      {formatTimestamp($playhead.position)}
                    </button>
                  {:else}
                    <span class="row-playback" role="timer" aria-label="Playback position">
                      {formatTimestamp($playhead.position)}
                    </span>
                  {/if}
                {/if}
              </td>
              {#if hasAlignmentData}
                <td class="offset-cell">
                  {#if chapter.realignment != null}
                    {@const offset = chapter.timestamp - chapter.realignment.original_timestamp}
                    {@const pinned = chapter.realignment.pinned}
                    <!-- A pinned timestamp is user-confirmed, so its estimate/confidence warning no longer applies -->
                    {@const isGuess = !pinned && chapter.realignment.is_guess}
                    {@const lowConfidence = !pinned && chapter.realignment.confidence < 0.75}
                    <div class="offset-display" class:warning={isGuess || lowConfidence}>
                      {#if chapter.timestamp > 0.01}
                        <button
                          type="button"
                          class="pin-btn"
                          class:pinned
                          onclick={() => setChapterPinned(chapter.id, !pinned)}
                          aria-label={pinned ? 'Unpin timestamp' : 'Pin timestamp'}
                          aria-pressed={pinned}
                          use:tooltip={{ text: pinned ? UNPIN_TOOLTIP : PIN_TOOLTIP, delay: 0, maxWidth: 300 }}
                        >
                          {#if pinned}
                            <Lock size="13" />
                          {:else}
                            <LockOpen size="13" />
                          {/if}
                        </button>
                      {:else}
                        <!-- The first chapter is always at 0:00; keep the offsets lined up without a toggle -->
                        <span class="pin-placeholder" aria-hidden="true"></span>
                      {/if}
                      <span class="offset-value">
                        {offset > 0 ? '+' : ''}{offset.toFixed(1)}s
                      </span>
                      {#if isGuess || lowConfidence}
                        <div
                          class="warning-icon"
                          use:tooltip={{
                            text: isGuess
                              ? 'This timestamp is an estimate. Please verify.'
                              : 'Low confidence alignment. Please verify.',
                            delay: 0,
                          }}
                        >
                          <TriangleAlert size="14" />
                        </div>
                      {/if}
                    </div>
                  {/if}
                </td>
              {/if}
              {#if showTranscriptions}
                <td class="transcript-cell">
                  <span class="transcript-tooltip-wrapper" use:tooltip={{ text: chapter.transcript, delay: 500 }}>
                    <span class="transcript-text">{chapter.transcript}</span>
                  </span>
                </td>
                <td class="restore-cell">
                  <button
                    class="btn btn-sm btn-outline restore-btn"
                    onclick={() => restoreTranscript(chapter.id, chapter.transcript)}
                    disabled={chapter.title === chapter.transcript}
                    aria-label="Replace title with transcript"
                    use:tooltip={'Replace title with transcript'}
                  >
                    <ArrowRight size="14" />
                  </button>
                </td>
              {/if}
              <td class="title-cell">
                <input
                  type="text"
                  class="chapter-title-input"
                  value={chapter.title}
                  oninput={(e) => {
                    const target = e.target as HTMLInputElement;
                    handleTitleEdit(chapter.id, target.value, chapter.title);
                  }}
                  use:trackInput={chapter.id}
                />
              </td>
              <td>
                <div class="action-buttons">
                  <button
                    class="transcribe-button"
                    onclick={() => transcribeChapter(chapter.id)}
                    aria-label="Transcribe chapter title"
                    use:tooltip={'Transcribe chapter title'}
                    disabled={!!$transcriptionStatuses[chapter.id]}
                  >
                    <Mic size="16" />
                  </button>
                  <button
                    class="play-button"
                    class:playing={$currentSegmentId === rowSegmentId(chapter.id) && $isPlaying}
                    onclick={() => playChapter(chapter.id)}
                    aria-label={$currentSegmentId === rowSegmentId(chapter.id) && $isPlaying ? 'Stop' : 'Play'}
                    use:tooltip={$currentSegmentId === rowSegmentId(chapter.id) && $isPlaying ? 'Stop' : 'Play'}
                  >
                    {#if $currentSegmentId === rowSegmentId(chapter.id) && $isPlaying}
                      <Pause size="16" />
                    {:else}
                      <Play size="16" />
                    {/if}
                  </button>
                  {#if chapter.timestamp > 0.01}
                    <button
                      class="btn btn-sm btn-danger delete-btn"
                      onclick={() => deleteChapter(chapter.id)}
                      aria-label="Delete chapter"
                      use:tooltip={'Delete chapter'}
                    >
                      <Trash2 size="16" />
                    </button>
                  {/if}
                </div>
              </td>
              <td class="add-chapter-cell-container">
                <div class="add-chapter-cell">
                  <button
                    class="add-chapter-button"
                    onclick={() => openAddChapterDialog(chapter.id)}
                    aria-label="Add chapter after this one"
                    use:tooltip={'Add chapter after this one'}
                  >
                    <Plus size="16" />
                  </button>
                </div>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}

  {#if showTranscriptionBar}
    <div
      class="transcription-cancel-bar"
      class:side-docked={effectiveDock !== 'bottom'}
      transition:slide={{ duration: 150, axis: 'y' }}
    >
      <div class="transcription-cancel-content">
        <div class="transcription-cancel-info">
          <div class="transcribing-spinner"></div>
          <span>Transcribing {transcriptionProgress.total} chapter{transcriptionProgress.total === 1 ? '' : 's'}…</span>
          <div class="transcription-progress-bar">
            <div class="transcription-progress-fill" style="width: {transcriptionProgress.percent}%"></div>
          </div>
        </div>
        <button class="btn transcription-cancel-btn" onclick={cancelTranscriptions} disabled={cancellingTranscription}>
          <X size={14} />
          Cancel
        </button>
      </div>
    </div>
  {/if}

  <!-- Sticky Action Bar -->
  {#if barVisible}
    <ActionBar
      selectionStats={$selectionStats}
      canUndo={$canUndo}
      canRedo={$canRedo}
      hasChapters={$chapters.length > 0}
      hasChapterRefs={($session.chapterRefs || []).length > 0}
      {hasTranscriptions}
      transcribing={Object.keys($transcriptionStatuses).length > 0}
      aiLoading={loading}
      {editorSettings}
      dock={effectiveDock}
      expanded={barExpanded}
      {canDock}
      onDockChange={(dock) => (dockPref = dock)}
      onToggleExpanded={() => (barExpanded = !barExpanded)}
      onUndo={undo}
      onRedo={redo}
      onCleanUp={processSelectedWithAI}
      onReview={goToReview}
      onEditTitles={() => openEditTitlesDialog('find-replace')}
      onShiftTitles={() => (showShiftTitlesDialog = true)}
      onApplyTitles={() => (showApplyTitlesDialog = true)}
      onShiftTimestamps={() => (showShiftTimestampsDialog = true)}
      onQuickTidy={quickTidy}
      onQuickTidySettings={() => openEditTitlesDialog('tidy')}
      onTranscribe={transcribeSelected}
      onDelete={deleteBySelection}
      onSettingsChange={saveEditorSettings}
    />
  {/if}
</div>

<!-- AI Cleanup Dialog -->
<AICleanupDialog
  bind:isOpen={showAIConfirmation}
  sessionStep={$session.step}
  chapterRefs={$session.chapterRefs || []}
  onconfirm={handleAICleanupConfirm}
  oncancel={handleAICleanupCancel}
  onerror={handleAICleanupError}
/>

<!-- Add Chapter Dialog -->
<AddChapterDialog
  bind:isOpen={showAddChapterDialog}
  chapterId={addChapterDialogChapterId}
  defaultTab={addChapterDialogDefaultTab}
  {editorSettings}
  onsettingschange={saveEditorSettings}
  onconfirm={handleAddChapterConfirm}
  oncancel={handleAddChapterCancel}
/>

<!-- Shift Timestamps Dialog -->
<ShiftTimestampsDialog bind:isOpen={showShiftTimestampsDialog} {editorSettings} />

<ShiftTitlesDialog bind:isOpen={showShiftTitlesDialog} {editorSettings} />

<!-- Edit Titles Dialog -->
<EditTitlesDialog
  bind:isOpen={showEditTitlesDialog}
  {editorSettings}
  initialMode={editTitlesInitialMode}
  onsavetidy={saveTidyDefaults}
/>

<!-- Apply Titles Dialog -->
<ApplyTitlesDialog bind:isOpen={showApplyTitlesDialog} />

<style>
  .page-header {
    margin-bottom: 2rem;
    text-align: center;
  }

  .page-header h2 {
    margin-bottom: 0.75rem;
    font-size: 2rem;
    font-weight: 600;
  }

  .page-header p {
    margin: 0;
    color: var(--text-secondary);
  }

  .transcription-cancel-bar {
    position: sticky;
    bottom: 6rem;
    background: var(--edit-bar-bg);
    border: 1px solid var(--border-color);
    border-radius: 0.5rem;
    box-shadow:
      0 0.25rem 0.5rem rgba(0, 0, 0, 0.1),
      0 0.5rem 1rem rgba(0, 0, 0, 0.15);
    padding: 0.625rem 1rem;
    max-width: 500px;
    margin: 0 auto 0.5rem auto;
    z-index: 1000;
  }

  /* The 6rem offset only exists to clear the bottom-docked action bar */
  .transcription-cancel-bar.side-docked {
    bottom: 1rem;
  }

  .transcription-cancel-content {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
  }

  .transcription-cancel-info {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    color: var(--primary-color);
    font-size: 0.875rem;
    font-weight: 500;
    min-width: 0;
  }

  .transcription-progress-bar {
    flex: 1;
    min-width: 60px;
    max-width: 120px;
    height: 4px;
    background: var(--border-color);
    border-radius: 2px;
    overflow: hidden;
  }

  .transcription-progress-fill {
    height: 100%;
    background: var(--primary-color);
    border-radius: 2px;
    transition: width 0.4s ease;
    min-width: 8px;
  }

  .transcription-cancel-btn {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.25rem 0.625rem;
    font-size: 0.8rem;
    line-height: 1.5;
    background: transparent;
    border: 1px solid var(--danger, #dc3545);
    color: var(--danger, #dc3545);
    border-radius: 0.25rem;
    cursor: pointer;
    transition:
      background 0.15s ease,
      color 0.15s ease;
  }

  .transcription-cancel-btn:hover:not(:disabled) {
    background: var(--danger, #dc3545);
    color: white;
  }

  .transcription-cancel-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .table-container {
    background: var(--bg-card);
    border-radius: 0.5rem;
    overflow: visible;
    border: 1px solid var(--border-color);
  }

  .add-chapter-cell-container {
    padding: 0;
    height: 100%;
    vertical-align: bottom;
    position: relative;
    overflow: visible;
  }

  .add-chapter-cell {
    position: absolute;
    bottom: 0;
    left: 50%;
    transform: translateX(-50%);
    width: auto;
    padding: 0;
    z-index: 10;
  }

  .add-chapter-button {
    position: absolute;
    width: 1.75rem;
    height: 1.75rem;
    top: -0.825rem;
    left: -0.825rem;
    border-radius: 50%;
    border: 1px solid var(--border-color);
    background: var(--bg-card);
    color: var(--text-secondary);
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.75rem;
    transition: all 0.2s ease;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
  }

  .add-chapter-button:hover {
    background: var(--primary);
    color: white;
    border-color: var(--primary);
    transform: scale(1.1);
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.15);
  }

  .table thead th {
    text-align: left;
    /* The container's border already outlines the top edge; the cells' own
       border-top would cut straight across the rounded corners */
    border-top: none;
  }

  /* .table-container needs overflow: visible for the floating add-chapter
     buttons, so its rounded corners can't clip the header background —
     round the corner cells themselves instead (inset for the 1px border).
     The last column is the zero-width add-chapter spacer, so the Actions
     cell is the visual corner. */
  .table thead th:first-child {
    border-top-left-radius: calc(0.5rem - 1px);
  }

  .table thead th:nth-last-child(2) {
    border-top-right-radius: calc(0.5rem - 1px);
  }

  .chapter-row {
    transition: opacity 0.1s ease;
  }

  .chapter-row.dimmed {
    background-color: var(--bg-chapter-disabled);
  }

  .chapter-row:hover {
    background-color: var(--bg-chapter-hover);
  }

  .chapter-row.dimmed:hover {
    background-color: var(--bg-chapter-disabled);
  }

  .chapter-row.transcribing {
    position: relative;
    pointer-events: none;
  }

  .chapter-row.transcribing > td:not(:first-child) {
    opacity: 0.1;
  }

  .chapter-row.transcribing > td:first-child {
    position: static;
  }

  .chapter-row.transcribing > td:first-child > :not(.transcribing-overlay) {
    opacity: 0.1;
  }

  .transcribing-overlay {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    color: var(--primary-color);
    font-size: 0.875rem;
    font-weight: 500;
    opacity: 1;
    z-index: 1;
    pointer-events: none;
  }

  .transcribing-spinner {
    width: 16px;
    height: 16px;
    border: 2px solid transparent;
    border-top-color: var(--primary-color);
    border-radius: 50%;
    animation: transcribe-spin 0.8s linear infinite;
  }

  @keyframes transcribe-spin {
    to {
      transform: rotate(360deg);
    }
  }

  .timestamp {
    font-family: monospace;
    color: var(--text-secondary);
    font-size: 0.875rem;
    position: relative;
    min-height: 1.5rem;
  }

  .timestamp-display {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 1.5rem;
    background: none;
    border: none;
    color: var(--text-secondary);
    cursor: pointer;
    padding: 0;
    font-family: monospace;
    font-size: 0.875rem;
    width: 100%;
    text-align: left;
    transition: all 0.2s ease;
  }

  .timestamp-display:hover:not(.readonly) {
    color: var(--text-primary);
    background-color: var(--hover-bg);
    border-radius: 0.25rem;
    padding: 0.25rem;
    margin: -0.25rem;
  }

  .timestamp-display.readonly {
    cursor: default;
  }

  .timestamp-width-keeper {
    visibility: hidden;
    white-space: nowrap;
  }

  .timestamp-edit-overlay {
    position: absolute;
    top: 0.5rem;
    left: -4.91rem;
    bottom: 0.5rem;
    display: flex;
    align-items: center;
    gap: 0.5rem;
    background: var(--bg-primary);
    border: 1px solid var(--primary);
    border-radius: 0.25rem;
    padding: 0.25rem 0.5rem;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
    z-index: 1000;
    min-width: 262px;
  }

  .timestamp-edit-overlay.with-playback {
    border-bottom-left-radius: 0;
    border-bottom-right-radius: 0;
  }

  /* Hangs below the edit box, sharing its border */
  .timestamp-playback {
    position: absolute;
    top: 100%;
    left: -1px;
    right: -1px;
    padding: 0.375rem 0.5rem 0.375rem 1.8rem;
    background: var(--bg-primary);
    border: 1px solid var(--primary);
    border-top: none;
    border-radius: 0 0 0.25rem 0.25rem;
    box-shadow: 0 4px 8px rgba(0, 0, 0, 0.15);
  }

  /* Out of flow so that playing a chapter doesn't resize its row */
  .row-playback {
    position: absolute;
    top: calc(50% + 0.6rem);
    left: 0.75rem;
    padding: 0;
    border: none;
    background: none;
    color: var(--primary-contrast);
    font-family: monospace;
    font-size: 0.75rem;
    line-height: 1.2;
    white-space: nowrap;
  }

  button.row-playback {
    cursor: pointer;
  }

  button.row-playback:hover {
    text-decoration: underline;
  }

  .timestamp-edit-overlay.with-fractions {
    min-width: 286px;
  }

  .timestamp-play-btn {
    width: 1.5rem;
    height: 1.5rem;
    border-radius: 50%;
    border: none;
    background: transparent;
    color: var(--primary);
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.75rem;
    transition: all 0.2s ease;
    flex-shrink: 0;
    margin-left: 1.3rem;
    margin-right: 0.4rem;
  }

  .timestamp-play-btn:hover:not(:disabled) {
    background-color: var(--primary);
    color: white;
    transform: scale(1.1);
  }

  .timestamp-play-btn:disabled {
    color: var(--text-muted);
    cursor: not-allowed;
    opacity: 0.5;
  }

  .timestamp-play-btn.playing {
    background-color: var(--primary);
    color: white;
  }

  .timestamp-input-wrap {
    position: relative;
    flex: 1;
    display: flex;
    min-width: 0;
  }

  .timestamp-input {
    flex: 1;
    border: none;
    border-radius: 0.25rem;
    padding: 0.25rem 1.4rem;
    font-size: 0.875rem;
    font-family: monospace;
    color: var(--text-primary);
    background: var(--bg-secondary);
    transition: all 0.2s ease;
    min-width: 0;
    width: 100%;
  }

  .jump-btn {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    display: flex;
    align-items: center;
    justify-content: center;
    width: 1.1rem;
    height: 1.1rem;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--text-primary);
    cursor: pointer;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.25s ease;
  }

  .jump-btn.loaded {
    opacity: 1;
    pointer-events: auto;
  }

  .jump-btn :global(svg) {
    opacity: 0.45;
    transition: opacity 0.15s ease;
  }

  .jump-btn:hover:not(:disabled) :global(svg) {
    opacity: 0.9;
  }

  .jump-btn:disabled {
    cursor: default;
  }

  .jump-btn:disabled :global(svg) {
    opacity: 0.2;
  }

  .jump-btn-prev {
    left: 0.15rem;
  }

  .jump-btn-next {
    right: 0.15rem;
  }

  .jump-fetch-error {
    position: absolute;
    right: 0.3rem;
    top: 50%;
    transform: translateY(-50%);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--warning);
    opacity: 0.6;
    cursor: help;
  }

  .timestamp-input:focus {
    outline: none;
    background: var(--bg-primary);
  }

  .timestamp-input.error {
    background: rgba(255, 193, 7, 0.1);
  }

  .timestamp-save-btn,
  .timestamp-cancel-btn,
  .timestamp-warning-btn {
    width: 1.5rem;
    height: 1.5rem;
    border-radius: 0.25rem;
    border: none;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.75rem;
    transition: all 0.2s ease;
    flex-shrink: 0;
    background: transparent;
  }

  .timestamp-save-btn {
    color: var(--success);
  }

  .timestamp-save-btn:hover {
    background-color: var(--success);
    color: white;
    transform: scale(1.1);
  }

  .timestamp-cancel-btn {
    color: var(--danger);
  }

  .timestamp-cancel-btn:hover {
    background-color: var(--danger);
    color: white;
    transform: scale(1.1);
  }

  .timestamp-warning-btn {
    color: var(--warning);
    cursor: help;
    position: relative;
  }

  .transcript-cell {
    min-width: 120px;
    max-width: 280px;
    padding: 0.75rem;
    line-height: 1.4;
    vertical-align: middle;
  }

  .restore-cell {
    padding: 0;
    text-align: center;
  }

  .transcript-tooltip-wrapper {
    display: block;
    position: relative;
  }

  .transcript-text {
    display: block;
    color: var(--text-secondary);
    font-size: 0.875rem;
    font-style: italic;
    line-height: 1.4;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .title-cell {
    min-width: 300px;
    padding-left: 0.5rem;
    padding-right: 0.25rem;
    vertical-align: middle;
    display: table-cell;
  }

  .chapter-title-input {
    flex: 1;
    border: 1px solid transparent;
    background: rgba(255, 255, 255, 0.05);
    border-radius: 0.25rem;
    padding: 0.5rem;
    font-size: 0.875rem;
    color: var(--text-primary);
    transition: all 0.2s ease;
    line-height: 1.5rem;
    font-family: inherit;
    width: 100%;
    box-sizing: border-box;
  }

  .chapter-title-input:hover {
    background: rgba(255, 255, 255, 0.05);
    border-color: var(--border-color);
  }

  .chapter-title-input:focus {
    background: var(--bg-secondary);
    border: 1px solid var(--primary);
    border-radius: 0.25rem;
    outline: none;
  }

  .play-button {
    width: 2rem;
    height: 2rem;
    border-radius: 50%;
    border: none;
    background-color: transparent;
    color: var(--primary-contrast);
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.75rem;
    transition: all 0.2s ease;
  }

  .play-button:hover {
    color: white;
    background-color: var(--primary-hover);
    transform: scale(1.1);
  }

  .play-button.playing {
    color: white;
    background-color: var(--primary-color);
  }

  .transcribe-button {
    width: 2rem;
    height: 2rem;
    border-radius: 50%;
    border: none;
    background-color: transparent;
    color: var(--text-secondary);
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.75rem;
    transition: all 0.2s ease;
  }

  .transcribe-button:hover:not(:disabled) {
    color: var(--text-primary);
    background-color: #8883;
    transform: scale(1.1);
  }

  .transcribe-button:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .chapter-row td {
    vertical-align: middle !important;
  }

  .chapter-row td:last-child {
    height: 100%;
  }

  .action-buttons {
    display: flex;
    gap: 0.25rem;
    align-items: center;
    height: 100%;
    justify-content: flex-start;
    margin-left: -0.35rem;
  }

  .delete-btn {
    width: 2rem;
    height: 2rem;
    border-radius: 0.25rem;
    color: var(--danger);
    background-color: transparent;
    border: none;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    transition: all 0.2s ease;
  }

  .delete-btn:hover {
    transform: scale(1.1);
    color: white;
  }

  .restore-btn {
    color: var(--primary-contrast);
    border-color: transparent;
    display: flex;
    align-items: center;
  }

  .restore-btn:hover:not(:disabled) {
    border-color: transparent;
    color: white;
    background-color: var(--primary-color);
  }

  .restore-btn:disabled {
    opacity: 1;
    color: var(--border-color);
  }

  .empty-state {
    text-align: center;
    padding: 4rem 2rem;
    color: var(--text-secondary);
  }

  .empty-icon {
    font-size: 4rem;
    margin-bottom: 1rem;
  }

  .float-right {
    float: right;
  }

  /* Responsive design */
  @media (max-width: 768px) {
    .table-container {
      overflow-x: auto;
    }

    /* The scrolling container cuts off the edit box's left edge, and anything below the last row */
    .timestamp-playback {
      padding-left: 3.25rem;
    }

    .chapter-row:last-child .timestamp-playback {
      top: auto;
      bottom: 100%;
      border-top: 1px solid var(--primary);
      border-bottom: none;
      border-radius: 0.25rem 0.25rem 0 0;
    }

    .transcript-cell {
      min-width: 120px;
      max-width: 200px;
    }

    .title-cell {
      min-width: 200px;
    }

    .chapter-title-input {
      font-size: 0.75rem;
    }
  }

  .realign-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 2px;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: var(--text-secondary);
    cursor: pointer;
    transition:
      color 0.2s ease,
      background-color 0.2s ease;
  }

  .realign-btn:hover:not(:disabled) {
    color: var(--primary-color);
    background: var(--bg-tertiary);
  }

  .realign-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .realign-btn.done {
    color: var(--success);
  }

  .realign-btn.spinning :global(svg) {
    animation: transcribe-spin 0.8s linear infinite;
  }

  .pin-btn,
  .pin-placeholder {
    flex-shrink: 0;
    width: 1.25rem;
    height: 1.25rem;
  }

  .pin-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: none;
    border-radius: 0.25rem;
    background: transparent;
    color: var(--text-secondary);
    cursor: pointer;
    opacity: 0.35;
    transition:
      opacity 0.15s ease,
      color 0.15s ease,
      background-color 0.15s ease;
  }

  .chapter-row:hover .pin-btn,
  .pin-btn:focus-visible {
    opacity: 0.75;
  }

  .pin-btn:hover {
    opacity: 1;
    background: var(--hover-bg);
  }

  .pin-btn.pinned {
    color: var(--primary-color);
    opacity: 1;
  }

  .offset-cell {
    white-space: nowrap;
    font-family: monospace;
    font-size: 0.85rem;
    color: var(--text-secondary);
    padding: 0.5rem;
  }

  .offset-display {
    display: flex;
    align-items: center;
    gap: 0.25rem;
  }

  .offset-display.warning {
    color: var(--warning-color, #f59e0b);
  }

  .warning-icon {
    display: flex;
    align-items: center;
    cursor: help;
    position: relative;
  }

  .header-with-icon {
    display: flex;
    align-items: center;
    gap: 0.25rem;
  }
</style>
