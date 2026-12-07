import { useCallback, useRef, useState } from 'react';
import type { FloorPlan, FloorPlanUnderlay } from '../lib/floorPlanGeometry';
import type { FloorPlanIngestResult } from '../lib/floorPlanIngest';
import type {
  IngestWorkerRequest,
  IngestWorkerResponse,
} from '../lib/floorPlanIngest/ingest.worker';
import { isRoomScanImageFile } from '../lib/roomScanFrames';
import type { FloorPlanIngestReview } from './FloorPlanEditor';
import { Banner, Button, Spinner } from './kit';

export interface FloorPlanImportResult {
  plan: FloorPlan;
  underlay: FloorPlanUnderlay;
  ingestReview: FloorPlanIngestReview;
}

interface FloorPlanImportFlowProps {
  disabled?: boolean;
  onBack: () => void;
  onImported: (result: FloorPlanImportResult) => void | Promise<void>;
}

type Phase = 'pick' | 'decoding' | 'extracting' | 'summary' | 'failed';

/** Decode at native resolution; ingest pipeline upscales small images itself. */
async function decodeImageFullRes(file: File): Promise<{
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  objectUrl: string;
}> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const bitmap = await createImageBitmap(file);
    const width = bitmap.width;
    const height = bitmap.height;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close();
      throw new Error('Could not read floor plan image.');
    }
    ctx.drawImage(bitmap, 0, 0);
    const imageData = ctx.getImageData(0, 0, width, height);
    bitmap.close();
    return { rgba: imageData.data, width, height, objectUrl };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

function runIngestInWorker(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<FloorPlanIngestResult> {
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('../lib/floorPlanIngest/ingest.worker.ts', import.meta.url), {
        type: 'module',
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error('Could not start ingest worker'));
      return;
    }

    const id = `ingest-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const buffer = rgba.slice().buffer;

    const cleanup = () => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
      worker.terminate();
    };

    const onMessage = (event: MessageEvent<IngestWorkerResponse>) => {
      const msg = event.data;
      if (!msg || msg.id !== id) return;
      cleanup();
      if (msg.ok) resolve(msg.result);
      else reject(new Error(msg.error || 'Ingest failed'));
    };

    const onError = (event: ErrorEvent) => {
      cleanup();
      reject(new Error(event.message || 'Ingest worker crashed'));
    };

    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);

    const request: IngestWorkerRequest = {
      id,
      rgba: buffer,
      width,
      height,
    };
    worker.postMessage(request, [buffer]);
  });
}

async function runIngestMainThread(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<FloorPlanIngestResult> {
  const { ingestFloorPlanFromRgba } = await import('../lib/floorPlanIngest');
  return ingestFloorPlanFromRgba(rgba, width, height);
}

export function FloorPlanImportFlow({ disabled, onBack, onImported }: FloorPlanImportFlowProps) {
  const [phase, setPhase] = useState<Phase>('pick');
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const runImport = useCallback(
    async (file: File) => {
      if (disabled) return;
      setError(null);
      setSummary(null);
      setPhase('decoding');
      let objectUrl: string | null = null;
      try {
        if (!isRoomScanImageFile(file)) {
          setError('Choose a JPEG, PNG, or WebP floor plan image.');
          setPhase('pick');
          return;
        }

        const decoded = await decodeImageFullRes(file);
        objectUrl = decoded.objectUrl;
        setPhase('extracting');

        let geometry: FloorPlanIngestResult;
        try {
          geometry = await runIngestInWorker(decoded.rgba, decoded.width, decoded.height);
        } catch {
          geometry = await runIngestMainThread(decoded.rgba, decoded.width, decoded.height);
        }

        const noRoom =
          geometry.report.faceCount === 0 ||
          geometry.report.warnings.some((w) => /no enclosed room/i.test(w));

        if (noRoom) {
          URL.revokeObjectURL(decoded.objectUrl);
          objectUrl = null;
          setPhase('failed');
          setError(
            'No enclosed room was found in this floor plan. Try a clearer image, or draw the plan manually in the editor.',
          );
          return;
        }

        const underlay: FloorPlanUnderlay = {
          imageUrl: decoded.objectUrl,
          imageWidth: geometry.underlay.imageWidth,
          imageHeight: geometry.underlay.imageHeight,
          originX: geometry.underlay.originX,
          originZ: geometry.underlay.originZ,
          inchesPerPixel: geometry.underlay.inchesPerPixel,
        };

        const ingestReview: FloorPlanIngestReview = {
          uncertainWallIds: geometry.report.uncertainWallIds,
          uncertainOpeningIds: geometry.report.uncertainOpeningIds,
          scaleNeedsConfirmation:
            geometry.report.scale.provisional || !geometry.report.scale.confirmed,
        };

        setSummary(
          `Found ${geometry.report.roomCount} room${geometry.report.roomCount === 1 ? '' : 's'}, ${geometry.report.doorCount} door${geometry.report.doorCount === 1 ? '' : 's'}, ${geometry.report.windowCount} window${geometry.report.windowCount === 1 ? '' : 's'}. Confirm scale with Set scale, then label rooms.`,
        );
        setPhase('summary');
        await onImported({ plan: geometry.plan, underlay, ingestReview });
      } catch (e) {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        setError(e instanceof Error ? e.message : 'Could not import floor plan');
        setPhase('pick');
      }
    },
    [disabled, onImported],
  );

  const onFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) void runImport(file);
  };

  const busy = phase === 'decoding' || phase === 'extracting';
  const status =
    phase === 'decoding'
      ? 'Reading image…'
      : phase === 'extracting'
        ? 'Detecting walls, openings, and rooms…'
        : null;

  return (
    <div className="agentic-room-flow floorplan-import-flow">
      <div className="agentic-room-flow__head">
        <Button size="sm" variant="outline" disabled={disabled || busy} onClick={onBack}>
          Back
        </Button>
      </div>
      <p className="agentic-room-scan__intro">
        Upload a 2D floor plan image. We extract walls, doors, windows, and enclosed rooms in your
        browser — then open the editor so you can label rooms and confirm scale over the original
        drawing.
      </p>
      <ul className="agentic-room-scan__limits">
        <li>JPEG, PNG, or WebP work best. Furniture and text are ignored when possible.</li>
        <li>
          Pick one wall with Set scale and type its real length — the rest of the plan scales with
          it.
        </li>
        <li>Curved walls and open decks drawn in thin lines may need manual fixes.</li>
      </ul>
      <input
        ref={inputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
        className="agentic-room-scan__file-input"
        disabled={disabled || busy}
        onChange={onFileChange}
      />
      <div className="agentic-room-scan__actions">
        <Button disabled={disabled || busy} onClick={() => inputRef.current?.click()}>
          Upload floor plan
        </Button>
      </div>
      {status ? (
        <p className="agentic-room-flow__status">
          <Spinner inline /> {status}
        </p>
      ) : null}
      {summary && !error ? <Banner tone="info">{summary}</Banner> : null}
      {error ? <Banner tone="error">{error}</Banner> : null}
      {phase === 'failed' ? (
        <div className="agentic-room-scan__actions" style={{ marginTop: 12 }}>
          <Button disabled={disabled} onClick={() => inputRef.current?.click()}>
            Try another image
          </Button>
        </div>
      ) : null}
    </div>
  );
}
