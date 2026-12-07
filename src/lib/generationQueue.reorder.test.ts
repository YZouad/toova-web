import { beforeEach, describe, expect, it, vi } from 'vitest';

const ids = vi.hoisted(() => ({ n: 0, submitOrder: [] as string[] }));
const completion = vi.hoisted(() => ({
  completed: new Set<string>(),
}));

vi.mock('./analytics', () => ({
  trackModelGenerationFailed: vi.fn(),
  trackModelGenerationStarted: vi.fn(),
  trackCreditsSpent: vi.fn(),
  trackModelGenerationSucceeded: vi.fn(),
}));

vi.mock('./conversionJobs', () => ({
  createConversionJob: vi.fn(async () => `job-${++ids.n}`),
  failInterruptedConversionJob: vi.fn(),
  fetchConversionJob: vi.fn(async (jobId: string) => {
    if (completion.completed.has(jobId)) {
      return {
        id: jobId,
        status: 'completed',
        result_path: `${jobId}/result.glb`,
        error: null,
      };
    }
    return { id: jobId, status: 'processing', result_path: null, error: null };
  }),
  keepaliveUpdateConversionJob: vi.fn(),
  listOpenTrellisJobs: vi.fn(async () => []),
  listReadyTrellisJobs: vi.fn(async () => []),
  updateConversionJob: vi.fn(async () => {}),
}));

vi.mock('./generationQueueStore', () => ({
  deleteGenerationAsset: vi.fn(),
  fileFromAsset: vi.fn(),
  listGenerationAssets: vi.fn(async () => []),
  putGenerationAsset: vi.fn(async () => {}),
}));

vi.mock('./modelStorage', () => ({
  MODEL_FILES_BUCKET: 'model-files',
  signModelObjectPath: vi.fn(async () => 'https://example.test/result.glb'),
}));

vi.mock('./supabase', () => ({
  supabase: {
    auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) },
    storage: {
      from: () => ({
        upload: vi.fn(async () => {
          await new Promise((r) => setTimeout(r, 250));
          return { error: null };
        }),
      }),
    },
  },
  SUPABASE_PUBLISHABLE_KEY: 'test',
  SUPABASE_URL: 'https://example.supabase.co',
}));

vi.mock('./trellisAuth', () => ({ trellisAuthHeaders: vi.fn(async () => ({})) }));
vi.mock('./trellisApi', () => ({ trellisSiblingUrl: (path: string) => path }));
vi.mock('./webpToJpeg', () => ({
  ensureJpegForTrellis: vi.fn(async (file: File) => file),
}));
vi.mock('./trellisGenerate', () => ({ generateGlbFromPhoto: vi.fn() }));

global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url === 'jobs' && init?.method === 'POST') {
    const body = JSON.parse(String(init.body)) as { job_id: string };
    ids.submitOrder.push(body.job_id);
    completion.completed.add(body.job_id);
    return new Response('', { status: 202 });
  }
  if (url === 'https://example.test/result.glb') {
    return new Response(new Blob(['glb']), { status: 200 });
  }
  return new Response('not found', { status: 404 });
}) as typeof fetch;

describe('generation queue reorder', () => {
  beforeEach(() => {
    ids.n = 0;
    ids.submitOrder = [];
    completion.completed.clear();
    vi.clearAllMocks();
    vi.stubGlobal('window', { addEventListener: vi.fn() });
  });

  it('submits waiting jobs in order after swap', async () => {
    const {
      enqueuePhotoGenerate,
      getGenerationQueueSnapshot,
      moveQueuedGeneration,
      resetGenerationQueueForTests,
    } = await import('./generationQueue');
    resetGenerationQueueForTests();

    const mkFile = (name: string) => new File([new Blob(['img'])], name, { type: 'image/jpeg' });

    void enqueuePhotoGenerate({
      userId: 'user-1',
      file: mkFile('first.jpg'),
      label: 'first.jpg',
      signal: new AbortController().signal,
      onStatus: () => {},
    }).catch(() => {});

    await vi.waitFor(() => {
      expect(getGenerationQueueSnapshot().items.some((i) => i.jobId === 'job-1')).toBe(true);
    });

    void enqueuePhotoGenerate({
      userId: 'user-1',
      file: mkFile('second.jpg'),
      label: 'second.jpg',
      signal: new AbortController().signal,
      onStatus: () => {},
    }).catch(() => {});

    void enqueuePhotoGenerate({
      userId: 'user-1',
      file: mkFile('third.jpg'),
      label: 'third.jpg',
      signal: new AbortController().signal,
      onStatus: () => {},
    }).catch(() => {});

    await vi.waitFor(() => {
      expect(getGenerationQueueSnapshot().items.some((i) => i.jobId === 'job-3' && i.status === 'queued')).toBe(
        true,
      );
    });

    expect(moveQueuedGeneration('job-3', 'up')).toBe(true);
    expect(
      getGenerationQueueSnapshot()
        .items.filter((i) => i.status === 'queued')
        .map((i) => i.jobId),
    ).toEqual(['job-3', 'job-2']);

    await vi.waitFor(() => expect(ids.submitOrder.length).toBe(3), { timeout: 20000, interval: 100 });
    expect(ids.submitOrder).toEqual(['job-1', 'job-3', 'job-2']);
  });

  it('no-ops for missing jobs and processing status', async () => {
    const {
      enqueuePhotoGenerate,
      getGenerationQueueSnapshot,
      moveQueuedGeneration,
      resetGenerationQueueForTests,
    } = await import('./generationQueue');
    resetGenerationQueueForTests();

    expect(moveQueuedGeneration('missing', 'up')).toBe(false);

    const mkFile = (name: string) => new File([new Blob(['img'])], name, { type: 'image/jpeg' });
    void enqueuePhotoGenerate({
      userId: 'user-1',
      file: mkFile('first.jpg'),
      label: 'first.jpg',
      signal: new AbortController().signal,
      onStatus: () => {},
    }).catch(() => {});

    await vi.waitFor(() => {
      expect(getGenerationQueueSnapshot().items.some((i) => i.jobId === 'job-1' && i.status === 'processing')).toBe(
        true,
      );
    });

    expect(moveQueuedGeneration('job-1', 'up')).toBe(false);
    expect(moveQueuedGeneration('job-1', 'down')).toBe(false);
  });

  it('no-ops at ends of queued subset', async () => {
    const {
      enqueuePhotoGenerate,
      getGenerationQueueSnapshot,
      moveQueuedGeneration,
      resetGenerationQueueForTests,
    } = await import('./generationQueue');
    resetGenerationQueueForTests();

    const mkFile = (name: string) => new File([new Blob(['img'])], name, { type: 'image/jpeg' });

    void enqueuePhotoGenerate({
      userId: 'user-1',
      file: mkFile('first.jpg'),
      label: 'first.jpg',
      signal: new AbortController().signal,
      onStatus: () => {},
    }).catch(() => {});

    await vi.waitFor(() => {
      expect(getGenerationQueueSnapshot().items.some((i) => i.jobId === 'job-1')).toBe(true);
    });

    void enqueuePhotoGenerate({
      userId: 'user-1',
      file: mkFile('second.jpg'),
      label: 'second.jpg',
      signal: new AbortController().signal,
      onStatus: () => {},
    }).catch(() => {});

    await vi.waitFor(() => {
      expect(getGenerationQueueSnapshot().items.some((i) => i.jobId === 'job-2' && i.status === 'queued')).toBe(
        true,
      );
    });

    const processingId = getGenerationQueueSnapshot().items.find((i) => i.status === 'processing')?.jobId;
    expect(processingId).toBe('job-1');
    if (processingId) {
      expect(moveQueuedGeneration(processingId, 'down')).toBe(false);
    }

    expect(moveQueuedGeneration('job-2', 'down')).toBe(false);
    expect(moveQueuedGeneration('job-3', 'up')).toBe(false);

    const queued = getGenerationQueueSnapshot()
      .items.filter((i) => i.status === 'queued')
      .map((i) => i.jobId);
    expect(queued).toEqual(['job-2']);
    expect(moveQueuedGeneration('job-2', 'up')).toBe(false);
  });
});