import {
  trackModelGenerationFailed,
  trackModelGenerationStarted,
  trackCreditsSpent,
  trackModelGenerationSucceeded,
} from './analytics';
import {
  createConversionJob,
  failInterruptedConversionJob,
  fetchConversionJob,
  keepaliveUpdateConversionJob,
  listOpenTrellisJobs,
  listReadyTrellisJobs,
  updateConversionJob,
} from './conversionJobs';
import {
  deleteGenerationAsset,
  fileFromAsset,
  listGenerationAssets,
  putGenerationAsset,
  type GenerationAssetRecord,
} from './generationQueueStore';
import { MODEL_FILES_BUCKET, signModelObjectPath } from './modelStorage';
import { supabase } from './supabase';
import { trellisAuthHeaders } from './trellisAuth';
import { trellisSiblingUrl } from './trellisApi';
import { ensureJpegForTrellis } from './webpToJpeg';
import { generateGlbFromPhoto } from './trellisGenerate';
import { canPlaceGenerationInRoom, placeQueuedGlbInRoom } from './generationQueuePlacement';

const DISMISSED_READY_KEY = 'toova-dismissed-ready-jobs';
const POLL_MS = 4000;
const MAX_POLL_MS = 25 * 60 * 1000;

function classifyFailure(message: string): 'wake_timeout' | 'generation_error' | 'unknown' {
  const m = message.toLowerCase();
  if (/wake|timed? ?out|timeout|gpu|capacity/.test(m)) return 'wake_timeout';
  if (/generat/.test(m)) return 'generation_error';
  return 'unknown';
}

function storageBuckets(): Storage[] {
  const buckets: Storage[] = [];
  if (typeof localStorage !== 'undefined') buckets.push(localStorage);
  if (typeof sessionStorage !== 'undefined') buckets.push(sessionStorage);
  return buckets;
}

function readIdList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

/** Dismissals survive reload and a new tab. sessionStorage is read so older dismissals still count. */
function readDismissedReady(): Set<string> {
  const ids = new Set<string>();
  for (const storage of storageBuckets()) {
    try {
      for (const id of readIdList(storage.getItem(DISMISSED_READY_KEY))) ids.add(id);
    } catch {
      /* ignore */
    }
  }
  return ids;
}

function writeDismissedReady(set: Set<string>): void {
  const payload = JSON.stringify([...set].slice(-50));
  let wroteLocal = false;
  try {
    localStorage.setItem(DISMISSED_READY_KEY, payload);
    wroteLocal = true;
  } catch {
    /* private mode / blocked storage */
  }
  try {
    if (wroteLocal) sessionStorage.removeItem(DISMISSED_READY_KEY);
    else sessionStorage.setItem(DISMISSED_READY_KEY, payload);
  } catch {
    /* ignore */
  }
}

export type GenerationQueueStatus = 'queued' | 'processing' | 'ready' | 'failed';

export type GenerationQueueItem = {
  jobId: string;
  userId: string;
  label: string;
  status: GenerationQueueStatus;
  error: string | null;
  sourceFile: File | null;
  glbFile: File | null;
  /** Supabase storage path to uploaded source.jpg (preview after reload). */
  sourcePath?: string | null;
  /** Room that enqueued this job (designer workspace id). */
  originRoomId?: string | null;
  /** Server-owned jobs survive tab close; progress comes from conversion_jobs. */
  serverOwned?: boolean;
  statusMessage?: string | null;
};

const CANCELLED_BEFORE_GENERATION = 'Cancelled before generation';

export type GenerationQueueSnapshot = {
  items: GenerationQueueItem[];
  draining: boolean;
};

type Waiter = {
  onStatus: (message: string) => void;
  resolve: (value: { glbFile: File; jobId: string }) => void;
  reject: (err: unknown) => void;
  signal: AbortSignal;
};

const listeners = new Set<() => void>();
const waiters = new Map<string, Waiter>();
const userCancelled = new Set<string>();
const serverOwnedJobs = new Set<string>();

let items: GenerationQueueItem[] = [];
let draining = false;
let cachedSnapshot: GenerationQueueSnapshot = { items, draining };
let cachedAccessToken: string | null = null;
let recoverPromise: Promise<void> | null = null;
let recoverUserId: string | null = null;
const inFlightJobIds = new Set<string>();
let pageHideBound = false;
let activeAbort: AbortController | null = null;
let activeJobId: string | null = null;

function emit() {
  cachedSnapshot = { items, draining };
  listeners.forEach((listener) => listener());
}

export function subscribeGenerationQueue(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getGenerationQueueSnapshot(): GenerationQueueSnapshot {
  return cachedSnapshot;
}

/** Vitest-only: clear in-memory queue state between isolated tests. */
export function resetGenerationQueueForTests(): void {
  items = [];
  draining = false;
  cachedSnapshot = { items, draining };
  waiters.clear();
  userCancelled.clear();
  serverOwnedJobs.clear();
  inFlightJobIds.clear();
  activeAbort = null;
  activeJobId = null;
  recoverPromise = null;
  recoverUserId = null;
}

async function cacheSessionToken(): Promise<void> {
  const { data } = await supabase.auth.getSession();
  cachedAccessToken = data.session?.access_token ?? null;
}

function upsertItem(next: GenerationQueueItem) {
  const idx = items.findIndex((item) => item.jobId === next.jobId);
  if (idx >= 0) items = items.map((item, i) => (i === idx ? next : item));
  else items = [...items, next];
  emit();
}

function patchItem(jobId: string, patch: Partial<GenerationQueueItem>) {
  items = items.map((item) => (item.jobId === jobId ? { ...item, ...patch } : item));
  emit();
}

function removeItem(jobId: string) {
  items = items.filter((item) => item.jobId !== jobId);
  emit();
}

function findItem(jobId: string): GenerationQueueItem | undefined {
  return items.find((item) => item.jobId === jobId);
}

function isStillQueued(jobId: string): boolean {
  const live = findItem(jobId);
  return Boolean(live?.status === 'queued' && live.sourceFile && !userCancelled.has(jobId));
}

async function persistAsset(item: GenerationQueueItem, kind: 'source' | 'result'): Promise<void> {
  const file = kind === 'result' ? item.glbFile : item.sourceFile;
  if (!file) return;
  const record: GenerationAssetRecord = {
    jobId: item.jobId,
    userId: item.userId,
    label: item.label,
    kind,
    blob: file,
    fileName: file.name,
    type: file.type,
  };
  await putGenerationAsset(record);
}

function bindPageHide() {
  if (pageHideBound || typeof window === 'undefined') return;
  pageHideBound = true;
  const onHide = () => {
    // Server-owned jobs keep running on the BFF — do not interrupt them.
    const processing = items.filter(
      (item) => item.status === 'processing' && !item.serverOwned && !serverOwnedJobs.has(item.jobId),
    );
    for (const item of processing) {
      keepaliveUpdateConversionJob(item.jobId, cachedAccessToken, { status: 'queued' });
      patchItem(item.jobId, { status: 'queued' });
    }
  };
  window.addEventListener('pagehide', onHide);
}

export async function dismissGenerationQueueItem(jobId: string): Promise<void> {
  waiters.delete(jobId);
  userCancelled.delete(jobId);
  serverOwnedJobs.delete(jobId);
  const dismissed = readDismissedReady();
  dismissed.add(jobId);
  writeDismissedReady(dismissed);
  removeItem(jobId);
  await Promise.all([
    deleteGenerationAsset(jobId).catch((err) => {
      console.warn('[generationQueue] delete asset failed', jobId, err);
    }),
    // Completed server jobs stay claimable for 48h. Drop that flag so reload
    // does not list them as "ready to save" again.
    updateConversionJob(jobId, { server_owned: false }),
  ]);
}

async function uploadJobSource(userId: string, jobId: string, file: File): Promise<string> {
  const jpeg = await ensureJpegForTrellis(file);
  const path = `${userId}/jobs/${jobId}/source.jpg`;
  const { error } = await supabase.storage.from(MODEL_FILES_BUCKET).upload(path, jpeg, {
    contentType: 'image/jpeg',
    upsert: true,
  });
  if (error) throw new Error(error.message || 'Could not upload source image.');
  return path;
}

async function downloadJobResult(resultPath: string): Promise<File> {
  const signed = await signModelObjectPath(resultPath);
  if (!signed) throw new Error('Could not sign result download.');
  const res = await fetch(signed);
  if (!res.ok) throw new Error(`Could not download result (${res.status})`);
  const blob = await res.blob();
  return new File([blob], 'generated.glb', { type: blob.type || 'model/gltf-binary' });
}

async function submitDurableJob(jobId: string): Promise<void> {
  const authHeaders = await trellisAuthHeaders();
  const res = await fetch(trellisSiblingUrl('jobs'), {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ job_id: jobId }),
  });
  if (!res.ok && res.status !== 202) {
    const text = await res.text();
    throw new Error(text || `Could not start durable job (${res.status})`);
  }
}

async function pollDurableJob(
  jobId: string,
  signal: AbortSignal,
  onStatus: (message: string) => void,
): Promise<File> {
  const deadline = Date.now() + MAX_POLL_MS;
  onStatus('Waiting for a free GPU…');
  while (Date.now() < deadline) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const row = await fetchConversionJob(jobId);
    if (!row) throw new Error('Job disappeared.');
    if (row.status === 'completed' && row.result_path) {
      onStatus('Your model is ready');
      return downloadJobResult(row.result_path);
    }
    if (row.status === 'failed') {
      throw new Error(row.error || 'Generation failed');
    }
    onStatus(
      row.status === 'processing' ? 'Waiting for a free GPU… generating…' : 'Waiting for a free GPU…',
    );
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, POLL_MS);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        },
        { once: true },
      );
    });
  }
  throw new Error('Generation timed out waiting for the GPU.');
}

export function detachGenerationWaiter(jobId: string): void {
  const waiter = waiters.get(jobId);
  if (!waiter) return;
  waiters.delete(jobId);
  waiter.reject(new DOMException('Detached', 'AbortError'));
}

/** Remove a job still waiting in the FIFO stack (before GPU submission). */
export async function cancelQueuedGeneration(jobId: string): Promise<void> {
  const live = findItem(jobId);
  if (!live) return;
  if (live.status !== 'queued') {
    throw new Error('Only queued jobs can be cancelled.');
  }
  userCancelled.add(jobId);
  serverOwnedJobs.delete(jobId);
  const waiter = waiters.get(jobId);
  waiters.delete(jobId);
  waiter?.reject(new DOMException('Cancelled', 'AbortError'));
  removeItem(jobId);
  await updateConversionJob(jobId, { status: 'failed', error: CANCELLED_BEFORE_GENERATION });
  userCancelled.delete(jobId);
}

export type GenerationSourceRef = Pick<GenerationQueueItem, 'sourceFile' | 'sourcePath' | 'label'>;

/** Original or uploaded source JPEG for re-running photo prep / Trellis. */
export async function resolveGenerationSourceImage(
  input: GenerationSourceRef,
): Promise<File | null> {
  if (input.sourceFile) return input.sourceFile;
  if (!input.sourcePath) return null;
  const signed = await signModelObjectPath(input.sourcePath);
  if (!signed) return null;
  const res = await fetch(signed);
  if (!res.ok) return null;
  const blob = await res.blob();
  const base = input.label?.split(/[/\\]/).pop() ?? 'toova-regen-source.jpg';
  const name = /\.(jpe?g|png|webp)$/i.test(base) ? base : 'toova-regen-source.jpg';
  return new File([blob], name, { type: blob.type || 'image/jpeg' });
}

/** Change FIFO order among jobs still waiting (status `queued` only). */
export function moveQueuedGeneration(jobId: string, direction: 'up' | 'down'): boolean {
  const idx = items.findIndex((item) => item.jobId === jobId);
  if (idx < 0) return false;
  if (items[idx].status !== 'queued') return false;

  const step = direction === 'up' ? -1 : 1;
  let other = idx + step;
  while (other >= 0 && other < items.length) {
    if (items[other].status === 'queued') {
      const next = [...items];
      [next[idx], next[other]] = [next[other], next[idx]];
      items = next;
      emit();
      return true;
    }
    other += step;
  }
  return false;
}

export async function placeGenerationQueueItem(item: GenerationQueueItem): Promise<string | null> {
  if (!canPlaceGenerationInRoom(item) || !item.glbFile) return null;
  const id = await placeQueuedGlbInRoom(item.glbFile, item.label);
  if (id) await dismissGenerationQueueItem(item.jobId);
  return id;
}

export async function enqueuePhotoGenerate(input: {
  userId: string;
  file: File;
  label: string;
  signal: AbortSignal;
  onStatus: (message: string) => void;
  onJobCreated?: (jobId: string) => void;
  originRoomId?: string | null;
}): Promise<{ glbFile: File; jobId: string | null }> {
  bindPageHide();
  await cacheSessionToken();

  const jobId = await createConversionJob({
    userId: input.userId,
    source: 'trellis',
    status: 'queued',
    label: input.label,
  });
  if (!jobId) {
    const glbFile = await generateGlbFromPhoto(input.file, input.signal, input.onStatus);
    return { glbFile, jobId: null };
  }

  inFlightJobIds.add(jobId);
  try {
    trackModelGenerationStarted({ job_id: jobId, source_type: 'photo' });

    const item: GenerationQueueItem = {
      jobId,
      userId: input.userId,
      label: input.label,
      status: 'queued',
      error: null,
      sourceFile: input.file,
      glbFile: null,
      originRoomId: input.originRoomId ?? null,
      serverOwned: true,
      statusMessage: 'Uploading photo…',
    };
    upsertItem(item);
    serverOwnedJobs.add(jobId);

    return await new Promise<{ glbFile: File; jobId: string }>((resolve, reject) => {
      waiters.set(jobId, {
        onStatus: input.onStatus,
        resolve,
        reject,
        signal: input.signal,
      });

      input.onJobCreated?.(jobId);

      input.signal.addEventListener(
        'abort',
        () => {
          if (isStillQueued(jobId)) {
            void cancelQueuedGeneration(jobId);
            return;
          }
          userCancelled.add(jobId);
          if (activeJobId === jobId) activeAbort?.abort();
        },
        { once: true },
      );

      void drainQueue();
    });
  } finally {
    inFlightJobIds.delete(jobId);
  }
}

async function runDurableItem(next: GenerationQueueItem): Promise<void> {
  if (!isStillQueued(next.jobId)) return;
  const live = findItem(next.jobId);
  if (!live?.sourceFile || live.status !== 'queued') return;
  const working = live;

  const startedAt = Date.now();
  activeJobId = working.jobId;
  activeAbort = new AbortController();
  const signal = activeAbort.signal;
  const getWaiter = () => waiters.get(working.jobId);

  try {
    if (!working.sourceFile) throw new Error('Missing source image for queued generation.');
    patchItem(next.jobId, {
      status: 'processing',
      error: null,
      serverOwned: true,
      statusMessage: 'Uploading photo…',
    });
    getWaiter()?.onStatus('Uploading photo…');

    const sourcePath = await uploadJobSource(working.userId, working.jobId, working.sourceFile);
    await updateConversionJob(working.jobId, {
      status: 'processing',
      source_path: sourcePath,
      server_owned: true,
      error: null,
    });
    getWaiter()?.onStatus('Waiting for a free GPU…');
    patchItem(working.jobId, { sourcePath, statusMessage: 'Waiting for a free GPU…' });

    await submitDurableJob(next.jobId);
    const glbFile = await pollDurableJob(next.jobId, signal, (message) => {
      getWaiter()?.onStatus(message);
      patchItem(next.jobId, { statusMessage: message });
    });

    trackModelGenerationSucceeded({ job_id: next.jobId, duration_ms: Date.now() - startedAt });
    trackCreditsSpent({ cost: 5, source: 'trellis' });
    const ready: GenerationQueueItem = {
      ...working,
      status: 'ready',
      error: null,
      glbFile,
      sourceFile: null,
      sourcePath,
      serverOwned: true,
      statusMessage: 'Your model is ready',
    };
    upsertItem(ready);
    await persistAsset(ready, 'result');
    const completedWaiter = getWaiter();
    waiters.delete(working.jobId);
    completedWaiter?.resolve({ glbFile, jobId: working.jobId });
    if (completedWaiter) await dismissGenerationQueueItem(working.jobId);
  } catch (err) {
    const isAbort = err instanceof DOMException && err.name === 'AbortError';
    const waiterNow = getWaiter();
    const cancelled = userCancelled.has(next.jobId) || Boolean(waiterNow?.signal.aborted);
    // User closed the tab / aborted local waiter — server keeps going.
    if (isAbort && !cancelled) {
      const bgSourcePath = findItem(next.jobId)?.sourcePath;
      patchItem(next.jobId, {
        status: 'processing',
        statusMessage: 'Generating in the background…',
        sourceFile: null,
        ...(bgSourcePath ? { sourcePath: bgSourcePath } : {}),
      });
      waiters.delete(next.jobId);
      return;
    }
    if (isAbort && cancelled) {
      // Leave server job alone; just reject local waiter.
      waiters.delete(next.jobId);
      waiterNow?.reject(err);
      return;
    }
    const message = err instanceof Error ? err.message : 'Generation failed';
    // Prefer durable path; if submit failed early, fall back to client generate once.
    const fallbackSource = findItem(next.jobId)?.sourceFile ?? next.sourceFile;
    if (/Could not start durable job|Could not upload source/i.test(message) && fallbackSource) {
      try {
        getWaiter()?.onStatus('Retrying on this device…');
        const glbFile = await generateGlbFromPhoto(fallbackSource, signal, (m) => getWaiter()?.onStatus(m));
        await updateConversionJob(next.jobId, { status: 'completed', label: next.label, server_owned: false });
        trackModelGenerationSucceeded({ job_id: next.jobId, duration_ms: Date.now() - startedAt });
        trackCreditsSpent({ cost: 5, source: 'trellis' });
        const ready: GenerationQueueItem = {
          ...next,
          status: 'ready',
          error: null,
          glbFile,
          sourceFile: null,
          serverOwned: false,
        };
        upsertItem(ready);
        await persistAsset(ready, 'result');
        const fallbackWaiter = getWaiter();
        waiters.delete(next.jobId);
        fallbackWaiter?.resolve({ glbFile, jobId: next.jobId });
        if (fallbackWaiter) await dismissGenerationQueueItem(next.jobId);
        return;
      } catch (fallbackErr) {
        const fbMsg = fallbackErr instanceof Error ? fallbackErr.message : message;
        await updateConversionJob(next.jobId, { status: 'failed', error: fbMsg });
        trackModelGenerationFailed({ job_id: next.jobId, failure_reason: classifyFailure(fbMsg) });
        patchItem(next.jobId, { status: 'failed', error: fbMsg });
        const fallbackFailWaiter = getWaiter();
        waiters.delete(next.jobId);
        fallbackFailWaiter?.reject(fallbackErr);
        await deleteGenerationAsset(next.jobId);
        return;
      }
    }
    await updateConversionJob(next.jobId, { status: 'failed', error: message });
    trackModelGenerationFailed({
      job_id: next.jobId,
      failure_reason: classifyFailure(message),
    });
    patchItem(next.jobId, { status: 'failed', error: message });
    const failWaiter = getWaiter();
    waiters.delete(next.jobId);
    failWaiter?.reject(err);
    await deleteGenerationAsset(next.jobId);
  } finally {
    activeAbort = null;
    activeJobId = null;
    userCancelled.delete(next.jobId);
  }
}

async function drainQueue(): Promise<void> {
  if (draining) return;
  draining = true;
  emit();
  try {
    while (true) {
      const candidate = items.find((item) => item.status === 'queued' && item.sourceFile);
      if (!candidate) break;
      await cacheSessionToken();
      if (!isStillQueued(candidate.jobId)) continue;
      const still = findItem(candidate.jobId);
      if (!still) continue;
      await runDurableItem(still);
    }
  } finally {
    draining = false;
    emit();
  }
}

export function processGenerationQueue(): void {
  void drainQueue();
}

export async function recoverGenerationQueue(userId: string): Promise<void> {
  if (recoverUserId === userId && recoverPromise) return recoverPromise;
  recoverUserId = userId;
  recoverPromise = recoverGenerationQueueOnce(userId);
  return recoverPromise;
}

type PendingReview = { jobId: string; file: File };
const reviewListeners = new Set<() => void>();
let pendingReview: PendingReview | null = null;

function emitPendingReview(): void {
  reviewListeners.forEach((listener) => listener());
}

export function subscribePendingGenerationReview(listener: () => void): () => void {
  reviewListeners.add(listener);
  return () => reviewListeners.delete(listener);
}

export function getPendingGenerationReview(): PendingReview | null {
  return pendingReview;
}

export function clearPendingGenerationReview(): void {
  if (!pendingReview) return;
  pendingReview = null;
  emitPendingReview();
}

/** Recover a completed conversion job and request the save/review modal. */
export async function openReadyJobForSave(
  jobId: string,
  userId: string,
): Promise<boolean> {
  const existing = items.find((item) => item.jobId === jobId && item.status === 'ready' && item.glbFile);
  if (existing?.glbFile) {
    pendingReview = { jobId, file: existing.glbFile };
    emitPendingReview();
    return true;
  }

  const job = await fetchConversionJob(jobId);
  if (!job || job.status !== 'completed' || !job.result_path) {
    return false;
  }

  const dismissed = readDismissedReady();
  dismissed.delete(jobId);
  writeDismissedReady(dismissed);
  await updateConversionJob(jobId, { server_owned: true });

  const glbFile = await downloadJobResult(job.result_path);
  upsertItem({
    jobId,
    userId,
    label: job.label || 'Image → 3D',
    status: 'ready',
    error: null,
    sourceFile: null,
    sourcePath: job.source_path,
    glbFile,
    serverOwned: true,
    statusMessage: 'Your model is ready',
  });
  pendingReview = { jobId, file: glbFile };
  emitPendingReview();
  return true;
}

async function recoverGenerationQueueOnce(userId: string): Promise<void> {
  bindPageHide();
  await cacheSessionToken();
  const dismissed = readDismissedReady();

  try {
    const [openJobs, readyJobs, assets] = await Promise.all([
      listOpenTrellisJobs(userId),
      listReadyTrellisJobs(userId),
      listGenerationAssets(userId),
    ]);
    const assetsByJob = new Map(assets.map((asset) => [asset.jobId, asset]));
    const resumed: string[] = [];

    for (const job of readyJobs) {
      if (dismissed.has(job.id) || items.some((item) => item.jobId === job.id)) continue;
      if (!job.result_path) continue;
      try {
        const glbFile = await downloadJobResult(job.result_path);
        upsertItem({
          jobId: job.id,
          userId,
          label: job.label || 'Image → 3D',
          status: 'ready',
          error: null,
          sourceFile: null,
          sourcePath: job.source_path ?? null,
          glbFile,
          serverOwned: true,
          statusMessage: 'Your model is ready',
        });
      } catch (err) {
        console.warn('[generationQueue] claim ready job failed', job.id, err);
      }
    }

    for (const job of openJobs) {
      if (inFlightJobIds.has(job.id) || items.some((item) => item.jobId === job.id)) continue;

      if (job.server_owned) {
        serverOwnedJobs.add(job.id);
        upsertItem({
          jobId: job.id,
          userId,
          label: job.label || 'Image → 3D',
          status: 'processing',
          error: null,
          sourceFile: null,
          sourcePath: job.source_path ?? null,
          glbFile: null,
          serverOwned: true,
          statusMessage: 'Waiting for a free GPU…',
        });
        void watchServerJob(job.id, userId, job.label || 'Image → 3D');
        continue;
      }

      const asset = assetsByJob.get(job.id);
      if (asset?.kind === 'result') {
        if (dismissed.has(job.id)) {
          void deleteGenerationAsset(job.id);
          continue;
        }
        upsertItem({
          jobId: job.id,
          userId,
          label: job.label || asset.label || 'Image → 3D',
          status: 'ready',
          error: null,
          sourceFile: null,
          glbFile: fileFromAsset(asset),
        });
        if (job.status === 'queued' || job.status === 'processing') {
          await updateConversionJob(job.id, { status: 'completed', error: null });
        }
        continue;
      }
      if (asset?.kind === 'source') {
        upsertItem({
          jobId: job.id,
          userId,
          label: job.label || asset.label || 'Image → 3D',
          status: 'queued',
          error: null,
          sourceFile: fileFromAsset(asset),
          glbFile: null,
          serverOwned: true,
        });
        resumed.push(job.id);
        continue;
      }
      await failInterruptedConversionJob(job.id);
    }

    for (const asset of assets) {
      if (dismissed.has(asset.jobId)) {
        void deleteGenerationAsset(asset.jobId);
        continue;
      }
      if (items.some((item) => item.jobId === asset.jobId)) continue;
      if (asset.kind === 'result') {
        upsertItem({
          jobId: asset.jobId,
          userId,
          label: asset.label || 'Image → 3D',
          status: 'ready',
          error: null,
          sourceFile: null,
          glbFile: fileFromAsset(asset),
        });
      }
    }

    if (resumed.length > 0) void drainQueue();
  } catch (err) {
    recoverUserId = null;
    recoverPromise = null;
    throw err;
  }
}

async function watchServerJob(jobId: string, userId: string, label: string): Promise<void> {
  const controller = new AbortController();
  try {
    const glbFile = await pollDurableJob(jobId, controller.signal, (message) => {
      patchItem(jobId, { statusMessage: message, status: 'processing' });
    });
    if (readDismissedReady().has(jobId)) return;
    const ready: GenerationQueueItem = {
      jobId,
      userId,
      label,
      status: 'ready',
      error: null,
      sourceFile: null,
      glbFile,
      serverOwned: true,
      statusMessage: 'Your model is ready',
    };
    upsertItem(ready);
    await persistAsset(ready, 'result');
    if (readDismissedReady().has(jobId)) {
      removeItem(jobId);
      await deleteGenerationAsset(jobId);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Generation failed';
    if (message === 'Aborted') return;
    patchItem(jobId, { status: 'failed', error: message });
  }
}
