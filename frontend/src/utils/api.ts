import type {
  ABSConfigResponse,
  ABSLibrary,
  ABSValidationResponse,
  AddOptionsResponse,
  AIOptions,
  ApplyTitleMapping,
  ASROptions,
  ASROptionsResponse,
  ASRPreferencesResponse,
  AudnexusProviderOption,
  BatchOperationResponse,
  Book,
  BookSearchResult,
  CancelResponse,
  ChapterExportResult,
  ChaptersResponse,
  CustomInstruction,
  CustomInstructionsResponse,
  DetectedCuesResponse,
  DramatizedFixtureResponse,
  EditorSettings,
  EditorSettingsUpdateResponse,
  ChapterReference,
  HostedASRConfig,
  HostedASRModelsResponse,
  HostedASRTestResponse,
  LibrarySearchResponse,
  LLMModelsResponse,
  LLMProviderResponse,
  LLMProvidersResponse,
  LLMProviderValidationResponse,
  NearbyCuesResponse,
  PipelineState,
  PreassignedTitle,
  RealignResponse,
  SelectedCuesResponse,
  ShiftOperation,
  ReferencesResponse,
  StatusResponse,
  TranscribeSnippetResponse,
  TitleReference,
  TitleSimilarityResponse,
  UpdateResponse,
  MCPSettingsResponse,
  UpdateStatusResponse,
  ValidateItemResponse,
} from '../types';
import type { ChapterData } from '../types/chapter';
import type { DetectionMode } from '../types/enums';

const API_BASE = window.location.origin;

/** Size of each reference-upload chunk.
 *
 * Reference uploads are the only large request bodies Achew sends, and ebooks
 * run to megabytes. nginx and Nginx Proxy Manager cap request bodies at 1MB by
 * default and reject anything larger with a 413, so chunks are kept to half
 * that, leaving room for multipart and header overhead.
 */
const UPLOAD_CHUNK_BYTES = 512 * 1024;

/** Generate an id for a chunked upload.
 *
 * `crypto.randomUUID` is unavailable outside secure contexts, and Achew is
 * routinely reached over plain http on a LAN address, so this only needs to be
 * unique among a single user's concurrent uploads. The backend restricts ids to
 * these characters.
 */
function newUploadId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: BodyInit | Record<string, unknown> | null;
}

export class APIError extends Error {
  readonly status: number;
  readonly details: unknown;

  constructor(message: string, status: number, details: unknown = null) {
    super(message);
    this.name = 'APIError';
    this.status = status;
    this.details = details;
  }
}

/** Turn a non-OK response into an APIError, reading the body only once.
 *
 * The body is consumed as text and parsed by hand: calling `response.json()`
 * first and falling back to `response.text()` throws "body stream already
 * read", which masks the real failure. Bodies that aren't Achew's JSON (an
 * HTML error page from a reverse proxy, or nothing at all) fall back to the
 * status line so the actual status code still reaches the user.
 */
async function toApiError(response: Response): Promise<APIError> {
  const statusLine = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;

  let raw = '';
  try {
    raw = (await response.text()).trim();
  } catch {
    // Body unavailable (already consumed, aborted mid-read); status line is all we have.
  }

  if (!raw) {
    return new APIError(statusLine, response.status);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Not JSON — a bare string body is worth showing, but an HTML error page is not.
    const isHtml = raw.startsWith('<');
    return new APIError(isHtml || raw.length > 500 ? statusLine : raw, response.status);
  }

  const data = parsed as { detail?: unknown; message?: unknown };
  const detail = typeof data?.detail === 'string' ? data.detail : undefined;
  const message = typeof data?.message === 'string' ? data.message : undefined;
  return new APIError(detail ?? message ?? statusLine, response.status, parsed);
}

async function apiRequest<T = unknown>(endpoint: string, options: RequestOptions = {}): Promise<T> {
  const url = `${API_BASE}/api${endpoint}`;

  const { body, headers, ...rest } = options;
  const isFormBody = body instanceof FormData || body instanceof Blob;
  const finalHeaders: Record<string, string> = {
    ...(isFormBody ? {} : { 'Content-Type': 'application/json' }),
    ...(headers as Record<string, string> | undefined),
  };

  let finalBody: BodyInit | null | undefined;
  if (body && typeof body === 'object' && !isFormBody) {
    finalBody = JSON.stringify(body);
  } else {
    finalBody = body as BodyInit | null | undefined;
  }

  const config: RequestInit = {
    ...rest,
    headers: finalHeaders,
    body: finalBody,
  };

  try {
    const response = await fetch(url, config);

    if (!response.ok) {
      throw await toApiError(response);
    }

    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      return (await response.json()) as T;
    }

    return (await response.text()) as unknown as T;
  } catch (error) {
    if (error instanceof APIError) {
      throw error;
    }

    const message = error instanceof Error ? error.message : String(error);
    throw new APIError(`Network error: ${message}`, 0, { originalError: error });
  }
}

export const session = {
  create(itemId: string) {
    return apiRequest<{ session_id?: string; [k: string]: unknown }>('/pipeline', {
      method: 'POST',
      body: { item_id: itemId },
    });
  },

  get() {
    return apiRequest<PipelineState>('/pipeline/state');
  },

  delete() {
    return apiRequest<unknown>('/pipeline', { method: 'DELETE' });
  },

  submit() {
    return apiRequest<unknown>('/pipeline/submit', { method: 'POST' });
  },

  gotoReview() {
    return apiRequest<unknown>('/pipeline/goto-review', { method: 'POST' });
  },

  getStatus() {
    return apiRequest<StatusResponse>('/status');
  },

  startWorkflow(
    workflow: string,
    refId?: string,
    detectionMode?: DetectionMode,
    thorough?: boolean,
    transcribe?: boolean,
  ) {
    return apiRequest<unknown>('/pipeline/start-workflow', {
      method: 'POST',
      body: { workflow, ref_id: refId, detection_mode: detectionMode, thorough, transcribe },
    });
  },

  exportDramatizedFixture(groundTruth: 'standard' | 'dramatized') {
    return apiRequest<DramatizedFixtureResponse>('/pipeline/dramatized-fixture', {
      method: 'POST',
      body: { ground_truth: groundTruth },
    });
  },

  getDetectedCues() {
    return apiRequest<DetectedCuesResponse>('/pipeline/detected-cues');
  },

  selectInitialChapters(timestamps: number[], includeUnaligned: string[] = []) {
    return apiRequest<unknown>('/pipeline/select-initial-chapters', {
      method: 'POST',
      body: { timestamps, include_unaligned: includeUnaligned },
    });
  },

  validateItem(itemId: string) {
    return apiRequest<ValidateItemResponse>('/validate-item', {
      method: 'POST',
      body: { item_id: itemId },
    });
  },

  restart(restartAtStep: string) {
    return apiRequest<unknown>('/pipeline/restart', {
      method: 'POST',
      body: { restart_step: restartAtStep },
    });
  },

  getASROptions() {
    return apiRequest<ASROptionsResponse>('/pipeline/asr-options');
  },

  updateASROptions(options: ASROptions | Record<string, unknown>) {
    return apiRequest<unknown>('/pipeline/asr-options', {
      method: 'PUT',
      body: options as Record<string, unknown>,
    });
  },

  cancel() {
    return apiRequest<CancelResponse>('/pipeline/cancel', { method: 'POST' });
  },

  // Stop a realignment's transcription verification early, keeping what has been confirmed
  finishVerification() {
    return apiRequest<unknown>('/pipeline/finish-verification', { method: 'POST' });
  },

  configureASR(action: string, preassignedTitles: PreassignedTitle[] = []) {
    return apiRequest<unknown>('/pipeline/configure-asr', {
      method: 'POST',
      body: { action, preassigned_titles: preassignedTitles },
    });
  },

  getSelectedCues() {
    return apiRequest<SelectedCuesResponse>('/pipeline/selected-cues');
  },
};

export const chapters = {
  getAll() {
    return apiRequest<ChaptersResponse>('/chapters');
  },

  updateTitle(chapterId: string, title: string) {
    return apiRequest<unknown>(`/chapters/${chapterId}/title`, {
      method: 'PUT',
      body: { title },
    });
  },

  updateTimestamp(chapterId: string, timestamp: number) {
    return apiRequest<unknown>(`/chapters/${chapterId}/timestamp`, {
      method: 'PUT',
      body: { timestamp },
    });
  },

  setPinned(chapterId: string, pinned: boolean) {
    return apiRequest<unknown>(`/chapters/${chapterId}/pinned`, {
      method: 'PUT',
      body: { pinned },
    });
  },

  realign() {
    return apiRequest<RealignResponse>('/chapters/realign', { method: 'POST', body: {} });
  },

  setSelection({ chapterIds = null, selected }: { chapterIds?: string[] | null; selected: boolean }) {
    return apiRequest<BatchOperationResponse>('/chapters/selection', {
      method: 'PUT',
      body: { chapter_ids: chapterIds, selected },
    });
  },

  delete(chapterId: string) {
    return apiRequest<unknown>(`/chapters/${chapterId}`, { method: 'DELETE' });
  },

  undo() {
    return apiRequest<unknown>('/chapters/undo', { method: 'POST', body: {} });
  },

  redo() {
    return apiRequest<unknown>('/chapters/redo', { method: 'POST', body: {} });
  },

  async export(format: string): Promise<ChapterExportResult> {
    const response = await fetch(`${API_BASE}/api/chapters/export/${format}`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
    });

    if (!response.ok) {
      throw new APIError(`Failed to export ${format}`, response.status);
    }

    const contentDisposition = response.headers.get('content-disposition');
    let filename = `chapters.${format}`;
    if (contentDisposition) {
      const filenameMatch = /filename="(.+)"/.exec(contentDisposition);
      if (filenameMatch) {
        filename = filenameMatch[1] ?? filename;
      }
    }

    const contentType = response.headers.get('content-type');
    const data = await response.text();

    return { data, filename, mimeType: contentType ?? 'text/plain' };
  },

  exportAsSnapshot() {
    return apiRequest<ChapterReference>('/chapters/export/snapshot', { method: 'POST', body: {} });
  },

  // DEBUG-only: download the most recent realignment as a regression test fixture.
  // The backend returns 404 unless the server is running with DEBUG enabled.
  async exportRealignmentFixture(): Promise<ChapterExportResult> {
    const response = await fetch(`${API_BASE}/api/chapters/realignment-fixture`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
    });

    if (!response.ok) {
      throw new APIError('Failed to export realignment fixture', response.status);
    }

    const contentDisposition = response.headers.get('content-disposition');
    let filename = 'realignment_fixture.json';
    if (contentDisposition) {
      const filenameMatch = /filename="(.+)"/.exec(contentDisposition);
      if (filenameMatch) {
        filename = filenameMatch[1] ?? filename;
      }
    }

    const contentType = response.headers.get('content-type');
    const data = await response.text();

    return { data, filename, mimeType: contentType ?? 'application/json' };
  },

  getAddOptions(chapterId: string) {
    return apiRequest<AddOptionsResponse>(`/chapters/add-options/${chapterId}`);
  },

  transcribeSnippet(timestamp: number) {
    return apiRequest<TranscribeSnippetResponse>('/chapters/transcribe-snippet', {
      method: 'POST',
      body: { timestamp },
    });
  },

  getNearbyCues(chapterId: string) {
    return apiRequest<NearbyCuesResponse>(`/chapters/${chapterId}/nearby-cues`);
  },

  startPartialScan(chapterId: string, scanType: string) {
    return apiRequest<unknown>(`/chapters/${chapterId}/partial-scan`, {
      method: 'POST',
      body: { scan_type: scanType },
    });
  },

  add(chapterData: Partial<ChapterData> & Record<string, unknown>) {
    return apiRequest<unknown>('/chapters', { method: 'POST', body: chapterData });
  },

  deleteBySelection(target: string) {
    return apiRequest<BatchOperationResponse>('/chapters/delete-by-selection', {
      method: 'POST',
      body: { target },
    });
  },

  shiftTimestamps(shifts: ShiftOperation[]) {
    return apiRequest<BatchOperationResponse>('/chapters/shift-timestamps', {
      method: 'POST',
      body: { shifts },
    });
  },

  applyTitles(mappings: ApplyTitleMapping[]) {
    return apiRequest<BatchOperationResponse>('/chapters/apply-titles', {
      method: 'POST',
      body: { mappings },
    });
  },

  matchTitlesBySimilarity(refId: string) {
    return apiRequest<TitleSimilarityResponse>('/chapters/title-similarity', {
      method: 'POST',
      body: { ref_id: refId },
    });
  },

  transcribe(chapterId: string) {
    return apiRequest<unknown>(`/chapters/${chapterId}/transcribe`, { method: 'POST' });
  },

  transcribeSelected() {
    return apiRequest<unknown>('/chapters/transcribe-selected', { method: 'POST' });
  },

  cancelTranscriptions() {
    return apiRequest<unknown>('/chapters/cancel-transcriptions', { method: 'POST' });
  },
};

export const batch = {
  processSelected(aiOptions: Partial<AIOptions> = {}) {
    return apiRequest<BatchOperationResponse>('/chapters/ai-cleanup', {
      method: 'POST',
      body: { ai_options: aiOptions },
    });
  },

  getAIOptions() {
    return apiRequest<AIOptions>('/chapters/ai-options');
  },

  updateAIOptions(aiOptions: Partial<AIOptions>) {
    return apiRequest<AIOptions>('/chapters/ai-options', {
      method: 'PUT',
      body: aiOptions,
    });
  },

  getCustomInstructions() {
    return apiRequest<CustomInstructionsResponse>('/chapters/custom-instructions');
  },

  saveCustomInstructions(instructions: CustomInstruction[]) {
    return apiRequest<CustomInstructionsResponse>('/chapters/custom-instructions', {
      method: 'PUT',
      body: { instructions },
    });
  },
};

export const audio = {
  getStreamUrl(): string {
    const timestamp = Date.now();
    return `${API_BASE}/api/audio/stream?t=${timestamp}`;
  },

  /** Book audio from `start` seconds, transcoded server-side for codecs browsers can't play. */
  getPreviewUrl(start: number): string {
    const timestamp = Date.now();
    return `${API_BASE}/api/audio/preview?start=${start}&t=${timestamp}`;
  },
};

export const health = {
  check() {
    return apiRequest<unknown>('/health', {
      method: 'GET',
      headers: {},
    });
  },
};

export const update = {
  getStatus() {
    return apiRequest<UpdateStatusResponse>('/update');
  },

  run() {
    return apiRequest<UpdateResponse>('/update', { method: 'POST' });
  },
};

export const mcp = {
  getSettings() {
    return apiRequest<MCPSettingsResponse>('/mcp/settings');
  },

  updateSettings(settings: { enabled?: boolean; allow_submit?: boolean }) {
    return apiRequest<MCPSettingsResponse>('/mcp/settings', {
      method: 'PUT',
      body: settings,
    });
  },

  regenerateToken() {
    return apiRequest<MCPSettingsResponse>('/mcp/settings/token', { method: 'POST' });
  },
};

export function handleApiError(error: unknown): string {
  console.error('API Error:', error);

  if (error instanceof APIError) {
    // Achew itself never returns 413 — it comes from a reverse proxy in front of
    // it, whose body-size limit is usually far smaller than an EPUB or MOBI.
    if (error.status === 413) {
      return 'The file was rejected as too large before it reached Achew. If Achew is behind a reverse proxy, raise its maximum request body size.';
    }
    if (error.message) {
      return error.message;
    }
    switch (error.status) {
      case 401:
        return 'Authentication required. Please check your API credentials.';
      case 403:
        return 'Access forbidden. Please check your permissions.';
      case 404:
        return 'Resource not found. It may have been deleted or moved.';
      case 409:
        return 'Conflict. The resource may be in use or have been modified.';
      case 422:
        return 'Invalid input data. Please check your request.';
      case 429:
        return 'Too many requests. Please wait before trying again.';
      case 500:
        return 'Server error. Please try again later.';
      case 503:
        return 'Service unavailable. The server may be under maintenance.';
      default:
        return 'An unexpected error occurred.';
    }
  }

  return 'Network error. Please check your connection and try again.';
}

export const config = {
  getABS() {
    return apiRequest<ABSConfigResponse>('/config/abs');
  },

  // Checks the connection without saving; a masked key stands for the saved one
  validateABS(url: string, apiKey: string) {
    return apiRequest<ABSValidationResponse>('/config/abs/validate', {
      method: 'POST',
      body: { url, api_key: apiKey },
    });
  },

  getASRPreferences() {
    return apiRequest<ASRPreferencesResponse>('/asr/preferences');
  },

  setASRPreferences(serviceId: string, variantId = '', language = '') {
    return apiRequest<unknown>('/asr/preferences', {
      method: 'POST',
      body: { service_id: serviceId, variant_id: variantId, language },
    });
  },

  getHostedASR() {
    return apiRequest<HostedASRConfig>('/asr/hosted');
  },

  /** Fields left out keep their saved value */
  updateHostedASR(update: Partial<HostedASRConfig>) {
    return apiRequest<HostedASRConfig>('/asr/hosted', { method: 'PUT', body: update });
  },

  getHostedASRModels() {
    return apiRequest<HostedASRModelsResponse>('/asr/hosted/models');
  },

  testHostedASR() {
    return apiRequest<HostedASRTestResponse>('/asr/hosted/test', { method: 'POST' });
  },

  getEditorSettings() {
    return apiRequest<EditorSettings>('/config/editor-settings');
  },

  updateEditorSettings(settings: Partial<EditorSettings>) {
    return apiRequest<EditorSettingsUpdateResponse>('/config/editor-settings', {
      method: 'PATCH',
      body: settings,
    });
  },
};

export const llm = {
  getProviders() {
    return apiRequest<LLMProvidersResponse>('/llm/providers');
  },

  getModels(providerId: string) {
    return apiRequest<LLMModelsResponse>(`/llm/providers/${providerId}/models`);
  },

  validateProvider(providerId: string, config: Record<string, unknown>) {
    return apiRequest<LLMProviderValidationResponse>(`/llm/providers/${providerId}/validate`, {
      method: 'POST',
      body: { provider_id: providerId, config },
    });
  },

  updateProviderConfig(providerId: string, config: Record<string, unknown>) {
    return apiRequest<LLMProviderResponse>(`/llm/providers/${providerId}/config`, {
      method: 'POST',
      body: { provider_id: providerId, config },
    });
  },

  setProviderEnabled(providerId: string, enabled: boolean) {
    return apiRequest<LLMProviderResponse>(`/llm/providers/${providerId}/enable`, {
      method: 'POST',
      body: { enabled },
    });
  },

  cancelProviderChanges(providerId: string) {
    return apiRequest<LLMProviderResponse>(`/llm/providers/${providerId}/cancel`, { method: 'POST' });
  },

  getProviderConfig(providerId: string) {
    return apiRequest<Record<string, unknown>>(`/llm/providers/${providerId}/config`, { method: 'GET' });
  },
};

export const audiobookshelf = {
  getLibraries() {
    return apiRequest<ABSLibrary[]>('/audiobookshelf/libraries');
  },

  // The limit is a fetch cap, not a page size: results are revealed a page at a
  // time client-side, so paging never re-runs the search.
  searchLibrary(libraryId: string, query: string, limit = 250) {
    return apiRequest<LibrarySearchResponse>(
      `/audiobookshelf/libraries/${libraryId}/search?q=${encodeURIComponent(query)}&limit=${limit}`,
    );
  },

  getRecentlyAdded(libraryId: string) {
    return apiRequest<Book[]>(`/audiobookshelf/libraries/${libraryId}/recent`);
  },

  getLibraryItems(libraryId: string, refresh = false) {
    const params = new URLSearchParams();
    if (refresh) {
      params.append('refresh', 'true');
    }

    const queryString = params.toString();
    const url = `/audiobookshelf/libraries/${libraryId}/items${queryString ? `?${queryString}` : ''}`;

    return apiRequest<Book[]>(url);
  },

  clearAllCache() {
    return apiRequest<unknown>('/audiobookshelf/cache/clear', { method: 'POST' });
  },
};

export const references = {
  getAll() {
    return apiRequest<ReferencesResponse>('/pipeline/references');
  },

  /** Upload a reference file, in chunks small enough to clear a stock proxy.
   *
   * `onProgress` is called with the fraction uploaded so far, and only when the
   * file spans more than one chunk — a single-chunk upload completes in one
   * request, so there is nothing to report partway through.
   */
  async upload(file: File, onProgress?: (fraction: number) => void) {
    const uploadId = newUploadId();
    const total = Math.max(1, Math.ceil(file.size / UPLOAD_CHUNK_BYTES));

    let result: ChapterReference | TitleReference | undefined;
    for (let index = 0; index < total; index++) {
      const start = index * UPLOAD_CHUNK_BYTES;
      const formData = new FormData();
      // A sliced File is a Blob, so the name has to be supplied separately.
      formData.append('file', file.slice(start, start + UPLOAD_CHUNK_BYTES), file.name);
      formData.append('upload_id', uploadId);
      formData.append('index', String(index));
      formData.append('total', String(total));

      result = await apiRequest<ChapterReference | TitleReference>('/pipeline/references/upload', {
        method: 'POST',
        body: formData,
      });

      if (total > 1) {
        onProgress?.((index + 1) / total);
      }
    }

    return result as ChapterReference | TitleReference;
  },

  addAudnexus(asin: string, provider: string) {
    return apiRequest<ChapterReference>('/pipeline/references/audnexus', {
      method: 'POST',
      body: { asin, provider },
    });
  },

  delete(refId: string) {
    return apiRequest<unknown>(`/pipeline/references/${encodeURIComponent(refId)}`, {
      method: 'DELETE',
    });
  },

  updateTitles(refId: string, titles: string[]) {
    return apiRequest<TitleReference>(`/pipeline/references/${encodeURIComponent(refId)}/titles`, {
      method: 'PUT',
      body: { titles },
    });
  },
};

export const abs = {
  getProviders() {
    return apiRequest<AudnexusProviderOption[]>('/audiobookshelf/providers');
  },

  searchBooks({
    provider,
    title = '',
    author = '',
    id = '',
  }: {
    provider: string;
    title?: string;
    author?: string;
    id?: string;
  }) {
    const params = new URLSearchParams({ provider });
    if (title) params.append('title', title);
    if (author) params.append('author', author);
    if (id) params.append('id', id);
    return apiRequest<BookSearchResult[]>(`/audiobookshelf/search/books?${params.toString()}`);
  },
};

export const api = {
  session,
  chapters,
  batch,
  audio,
  health,
  config,
  llm,
  audiobookshelf,
  references,
  abs,
  update,
  mcp,
};

export default api;
