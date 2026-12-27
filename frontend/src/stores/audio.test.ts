import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { audio, playhead } from './audio';
import { session } from './session';
import { api } from '../utils/api';

vi.mock('../utils/api', () => ({
  api: {
    audio: {
      getStreamUrl: vi.fn(() => '/api/audio/stream?t=1'),
      getPreviewUrl: vi.fn((start: number) => `/api/audio/preview?start=${start}&t=1`),
    },
  },
}));

vi.mock('./session', async () => {
  const { writable } = await import('svelte/store');
  return { session: writable({ audioXheAac: false }) };
});

const setXheAac = (audioXheAac: boolean) =>
  (session as unknown as { set: (v: { audioXheAac: boolean }) => void }).set({ audioXheAac });

// jsdom has no media playback; record what the store asks of the element instead
let element: HTMLAudioElement;
beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    element = this as HTMLAudioElement;
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});

afterEach(() => {
  audio.stop();
  vi.restoreAllMocks();
});

describe('audio store with xHE-AAC books', () => {
  it('streams a transcode that starts at the chapter instead of seeking', async () => {
    setXheAac(true);
    await audio.play('chapter-3', 125.5);

    expect(api.audio.getPreviewUrl).toHaveBeenCalledWith(125.5);
    expect(element.getAttribute('src')).toBe('/api/audio/preview?start=125.5&t=1');
    // The transcode already begins at the chapter, so the player starts at 0
    expect(element.currentTime).toBe(0);
  });

  it('drops the transcode on stop so the server stops encoding', async () => {
    setXheAac(true);
    await audio.play('chapter-3', 10);
    const load = vi.mocked(HTMLMediaElement.prototype.load);
    load.mockClear();

    audio.stop();
    await Promise.resolve();

    expect(element.hasAttribute('src')).toBe(false);
    expect(load).toHaveBeenCalled();
  });

  it('keeps the original stream for other books', async () => {
    setXheAac(false);
    await audio.play('chapter-1', null);
    audio.stop();
    await Promise.resolve();

    expect(api.audio.getStreamUrl).toHaveBeenCalled();
    expect(element.getAttribute('src')).toBe('/api/audio/stream?t=1');
  });
});

describe('playhead', () => {
  let currentTime = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    currentTime = 0;
    vi.spyOn(HTMLMediaElement.prototype, 'currentTime', 'get').mockImplementation(() => currentTime);
    vi.spyOn(HTMLMediaElement.prototype, 'currentTime', 'set').mockImplementation((time) => {
      currentTime = time;
    });
  });

  afterEach(() => {
    audio.clearPlayhead();
    vi.useRealTimers();
  });

  it('follows playback in book time, also for a transcode that starts at 0', async () => {
    setXheAac(true);
    await audio.play('chapter-3', 125.5);
    expect(get(playhead)).toEqual({ segmentId: 'chapter-3', start: 125.5, position: 125.5 });

    currentTime = 3.25;
    vi.advanceTimersByTime(100);
    expect(get(playhead)?.position).toBe(128.75);
  });

  it('reads the element time as is when it seeks into the original file', async () => {
    setXheAac(false);
    const playing = audio.play('chapter-3', 125.5);
    // The store waits for the metadata before it seeks
    const source = get(audio).audioElement!;
    source.dispatchEvent(new Event('loadedmetadata'));
    await playing;
    expect(currentTime).toBe(125.5);

    currentTime = 127;
    expect(audio.readPlayhead()).toBe(127);
  });

  it('keeps the position where playback stopped until the next play', async () => {
    setXheAac(true);
    await audio.play('chapter-3', 100);
    currentTime = 2.5;
    audio.stop();
    currentTime = 0;
    vi.advanceTimersByTime(500);
    expect(audio.readPlayhead()).toBe(102.5);

    await audio.play('chapter-4', 200);
    expect(get(playhead)).toEqual({ segmentId: 'chapter-4', start: 200, position: 200 });
  });

  it('does not start when playback is stopped before it begins', async () => {
    setXheAac(true);
    const playing = audio.play('chapter-3', 100);
    audio.stop();
    await playing;
    expect(get(playhead)).toBeNull();
  });
});
