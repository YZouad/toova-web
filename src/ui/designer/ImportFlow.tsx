import { useEffect, useRef, useState } from 'react';
import { useShoppingCatalogContext } from '../../context/ShoppingCatalogContext';
import { useAuth } from '../../hooks/useAuth';
import {
  CATALOG_CATEGORY_DEFS,
  MAX_CATALOG_CATEGORIES,
  toggleCatalogCategory,
  type CatalogCategorySlug,
} from '../../lib/catalogCategories';
import type { ChecklistCategoryWithProducts } from '../../lib/dormChecklist';
import { fetchAdminShoppingCatalog } from '../../lib/shoppingCatalog';
import {
  adminLeafCategories,
  createChecklistProductFromCatalog,
  parsePriceDollarsToCents,
} from '../../lib/shoppingCatalogAdmin';
import { parseImportedShopDetails } from '../../lib/localRoomChecklist';
import { detachGenerationWaiter } from '../../lib/generationQueue';
import { TrellisInsufficientCreditsError } from '../../lib/trellisAuth';
import { TRELLIS_GENERATE_URL, TRELLIS_STARTING_STATUS, trellisUsesRemoteUrl } from '../../lib/trellisApi';
import { fetchThrixelConnectionStatus } from '../../lib/thrixelApi';
import { useGlbPreviewUrl } from '../../hooks/useGlbPreviewUrl';
import { useThrixelCredits } from '../../hooks/useThrixelCredits';
import { GlbTurntablePreview } from '../GlbTurntablePreview';
import { ThrixelCreditsBanner } from '../ThrixelCreditsBanner';
import { ThrixelImportRevisePanel } from '../ThrixelImportRevisePanel';
import type { ThrixelCatalogStage } from '../../lib/thrixelCatalogAssets';
import { profilePath, navigate } from '../../hooks/useRoute';
import { ImageFileField } from '../ImageFileField';
import { PhotoSubjectPrep } from '../PhotoSubjectPrep';
import { PosterImageCrop } from '../PosterImageCrop';
import type { CatalogModel, ImportRoute } from './chromeTypes';
import type { MeasureAcceptField } from '../../store';
import {
  buildPosterGlb,
  prepareGlbFile,
  runPhotoGenerate,
  runThrixelGenerate,
  submitCatalogImport,
  type GeneratePhase,
} from './importLogic';
import {
  posterWidthInForHeight,
  readImageSizeFromBlob,
} from '../../lib/posterSize';

export interface ImportFlowProps {
  open: boolean;
  route: ImportRoute;
  onRoute: (r: ImportRoute) => void;
  onClose: () => void;
  /** Hide scrim while measuring in the room; form state stays mounted. */
  measuringHidden?: boolean;
  onStartMeasure?: (field: MeasureAcceptField, onAccept: (value: string) => void) => void;
  isAdmin?: boolean;
  /** Compact / phone layout — route-first cards when route is null. */
  compact?: boolean;
  onComplete?: (model: CatalogModel, meta?: { fromThrixel: boolean; thrixelLinkFailed?: boolean }) => void;
  onInsufficientCredits?: () => void;
  /** Designer workspace id when enqueueing photo→3D jobs. */
  originRoomId?: string | null;
}

export type ImportCompleteMeta = NonNullable<ImportFlowProps['onComplete']> extends (
  model: CatalogModel,
  meta?: infer M,
) => void
  ? M
  : never;

const ROUTES: {
  id: Exclude<ImportRoute, null>;
  title: string;
  sub: string;
  body: string;
}[] = [
  {
    id: 'upload',
    title: 'Upload a model',
    sub: '.glb / .gltf',
    body: 'Bring a finished 3D model. We optimize the mesh before it lands in your library.',
  },
  {
    id: 'photo',
    title: 'From a photo',
    sub: 'we generate the 3D',
    body: 'Generate a rough 3D piece from one clear photo. Best for simple furniture.',
  },
  {
    id: 'thrixel',
    title: 'With Thrixel',
    sub: 'your account',
    body: 'Generate higher-quality furniture from a text prompt and/or photo using your connected Thrixel account.',
  },
  {
    id: 'poster',
    title: 'Poster or print',
    sub: 'flat, from an image',
    body: 'Crop an image onto a thin board: art, calendars, or cork boards.',
  },
];

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function positiveInches(value: string): boolean {
  const n = Number(value);
  return Number.isFinite(n) && n > 0;
}

type CheckItem = { done: boolean; label: string; note: string; optional?: boolean };

type SizeMeasureField = 'width' | 'height' | 'depth';

const SIZE_MEASURE_FIELDS: {
  label: string;
  field: SizeMeasureField;
}[] = [
  { label: 'Width', field: 'width' },
  { label: 'Height', field: 'height' },
  { label: 'Depth', field: 'depth' },
];

export function ImportFlow({
  open,
  route,
  onRoute,
  onClose,
  measuringHidden = false,
  onStartMeasure,
  isAdmin = false,
  compact = false,
  onComplete,
  onInsufficientCredits,
  originRoomId = null,
}: ImportFlowProps) {
  const { user, profile } = useAuth();
  const userId = user?.id ?? null;
  const { addImportedModelToChecklist } = useShoppingCatalogContext();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [file, setFile] = useState<File | null>(null);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [decimating, setDecimating] = useState(false);
  const [decimationError, setDecimationError] = useState<string | null>(null);

  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);
  const [preparedFile, setPreparedFile] = useState<File | null>(null);
  const [generating, setGenerating] = useState(false);
  const [generatePhase, setGeneratePhase] = useState<GeneratePhase>('idle');
  const [generateStatus, setGenerateStatus] = useState<string | null>(null);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const generateAbortRef = useRef<AbortController | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const [lastGenerateRoute, setLastGenerateRoute] = useState<'photo' | 'thrixel' | null>(null);
  const [photoRegenSeed, setPhotoRegenSeed] = useState<File | null>(null);
  const [thrixelRegenSeed, setThrixelRegenSeed] = useState<File | null>(null);
  const [photoPrepKey, setPhotoPrepKey] = useState(0);
  const [thrixelPrepKey, setThrixelPrepKey] = useState(0);
  const [thrixelSubmissionId, setThrixelSubmissionId] = useState<string | null>(null);
  const [thrixelStage, setThrixelStage] = useState<ThrixelCatalogStage>('architect');
  const thrixelCredits = useThrixelCredits(
    open && (route === 'thrixel' || thrixelSubmissionId != null),
  );

  // Pre-wake Trellis when the photo import route opens.
  useEffect(() => {
    if (!open || route !== 'photo') return;
    const controller = new AbortController();
    void (async () => {
      try {
        const { ensureTrellisReady } = await import('../../lib/trellisApi');
        await ensureTrellisReady(controller.signal);
      } catch {
        /* best-effort */
      }
    })();
    return () => controller.abort();
  }, [open, route]);

  const [posterImageFile, setPosterImageFile] = useState<File | null>(null);
  const [posterPreviewUrl, setPosterPreviewUrl] = useState<string | null>(null);
  const [posterCroppedBlob, setPosterCroppedBlob] = useState<Blob | null>(null);
  const [creatingPoster, setCreatingPoster] = useState(false);
  const [posterError, setPosterError] = useState<string | null>(null);

  const [thrixelPrompt, setThrixelPrompt] = useState('');
  const [thrixelImageFile, setThrixelImageFile] = useState<File | null>(null);
  const [thrixelImagePreviewUrl, setThrixelImagePreviewUrl] = useState<string | null>(null);
  const [thrixelPreparedFile, setThrixelPreparedFile] = useState<File | null>(null);
  const [thrixelConnected, setThrixelConnected] = useState<boolean | null>(null);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [categories, setCategories] = useState<CatalogCategorySlug[]>([]);
  const [widthIn, setWidthIn] = useState('24');
  const [heightIn, setHeightIn] = useState('24');
  const [depthIn, setDepthIn] = useState('24');
  const [clearanceIn, setClearanceIn] = useState('');
  const [justMeasuredField, setJustMeasuredField] = useState<SizeMeasureField | null>(null);
  const [listInGallery, setListInGallery] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [addToChecklist, setAddToChecklist] = useState(false);
  const [checklistCategories, setChecklistCategories] = useState<
    ChecklistCategoryWithProducts[]
  >([]);
  const [checklistCategoryId, setChecklistCategoryId] = useState('');
  const [checklistAffiliateUrl, setChecklistAffiliateUrl] = useState('');
  const [checklistPriceDollars, setChecklistPriceDollars] = useState('');
  const [checklistCoverFile, setChecklistCoverFile] = useState<File | null>(null);
  const [shopUrl, setShopUrl] = useState('');
  const [shopPriceDollars, setShopPriceDollars] = useState('');

  const busy = submitting || generating || decimating || creatingPoster;

  const reset = () => {
    setFile(null);
    setUploadFile(null);
    setDecimating(false);
    setDecimationError(null);
    setImageFile(null);
    setPreparedFile(null);
    setGenerating(false);
    setGeneratePhase('idle');
    setGenerateStatus(null);
    setGenerateError(null);
    setElapsedSec(0);
    generateAbortRef.current?.abort();
    generateAbortRef.current = null;
    activeJobIdRef.current = null;
    setThrixelSubmissionId(null);
    setThrixelStage('architect');
    setPosterImageFile(null);
    setPosterCroppedBlob(null);
    setPosterError(null);
    setCreatingPoster(false);
    setThrixelPrompt('');
    setThrixelImageFile(null);
    setThrixelPreparedFile(null);
    setThrixelConnected(null);
    setTitle('');
    setDescription('');
    setCategories([]);
    setWidthIn('24');
    setHeightIn('24');
    setDepthIn('24');
    setClearanceIn('');
    setListInGallery(false);
    setFormError(null);
    setAddToChecklist(false);
    setChecklistCategoryId('');
    setChecklistAffiliateUrl('');
    setChecklistPriceDollars('');
    setChecklistCoverFile(null);
    setShopUrl('');
    setShopPriceDollars('');
    setLastGenerateRoute(null);
    setPhotoRegenSeed(null);
    setThrixelRegenSeed(null);
    setPhotoPrepKey(0);
    setThrixelPrepKey(0);
  };

  useEffect(() => {
    if (!open) reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open || !isAdmin) return;
    let cancelled = false;
    void fetchAdminShoppingCatalog()
      .then((cats) => {
        if (!cancelled) setChecklistCategories(cats);
      })
      .catch(() => {
        if (!cancelled) setChecklistCategories([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, isAdmin]);

  useEffect(() => {
    if (!imageFile) {
      setImagePreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(imageFile);
    setImagePreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [imageFile]);

  useEffect(() => {
    if (!posterImageFile) {
      setPosterPreviewUrl(null);
      setPosterCroppedBlob(null);
      return;
    }
    const url = URL.createObjectURL(posterImageFile);
    setPosterPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [posterImageFile]);

  // Keep width/height inches aligned with the cropped image aspect ratio.
  useEffect(() => {
    if (!posterCroppedBlob) return;
    let cancelled = false;
    void readImageSizeFromBlob(posterCroppedBlob)
      .then(({ width, height }) => {
        if (cancelled) return;
        const h = Number(heightIn);
        if (!(h > 0)) return;
        const w = posterWidthInForHeight(width, height, h);
        if (w != null) setWidthIn(String(w));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [posterCroppedBlob, heightIn]);

  useEffect(() => {
    if (!open || !userId) {
      setThrixelConnected(null);
      return;
    }
    let cancelled = false;
    void fetchThrixelConnectionStatus()
      .then((status) => {
        if (!cancelled) setThrixelConnected(status.connected);
      })
      .catch(() => {
        if (!cancelled) setThrixelConnected(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, userId]);

  useEffect(() => {
    if (!thrixelImageFile) {
      setThrixelImagePreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(thrixelImageFile);
    setThrixelImagePreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [thrixelImageFile]);

  useEffect(() => {
    if (!generating) return;
    const id = window.setInterval(() => setElapsedSec((s) => s + 1), 1000);
    return () => window.clearInterval(id);
  }, [generating]);

  useEffect(() => {
    if (!file) {
      setUploadFile(null);
      setDecimating(false);
      setDecimationError(null);
      return;
    }
    let cancelled = false;
    setUploadFile(null);
    setDecimationError(null);
    setDecimating(true);
    void prepareGlbFile(file)
      .then((result) => {
        if (cancelled) return;
        setUploadFile(result.uploadFile);
        setDecimationError(result.warning);
        setWidthIn(result.widthIn);
        setHeightIn(result.heightIn);
        setDepthIn(result.depthIn);
        setDecimating(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setDecimationError(err instanceof Error ? err.message : 'Mesh optimization failed.');
        setDecimating(false);
      });
    return () => {
      cancelled = true;
    };
  }, [file]);

  const fileReady = Boolean(file && uploadFile && !decimating);
  const glbPreviewUrl = useGlbPreviewUrl(open && fileReady ? uploadFile : null);

  if (!open) return null;
  // Unmount overlay while measuring so the canvas and measure nodes stay visible/interactive.
  if (measuringHidden) return null;

  const handleClose = () => {
    if (busy) return;
    reset();
    onClose();
  };

  const releasePhotoGenerationToQueue = (jobId: string) => {
    generateAbortRef.current = null;
    detachGenerationWaiter(jobId);
    setGenerating(false);
    setGeneratePhase('idle');
    setGenerateStatus(null);
    setElapsedSec(0);
    setPreparedFile(null);
    setImageFile(null);
    setGenerateError(null);
  };

  const pickRoute = (id: Exclude<ImportRoute, null>) => {
    onRoute(id);
    setFormError(null);
    setGenerateError(null);
    setPosterError(null);
    if (id === 'poster' && widthIn === '24' && heightIn === '24' && depthIn === '24') {
      setWidthIn('18');
      setHeightIn('24');
      setDepthIn('0.25');
    }
  };

  const handleGenerate = async () => {
    if (!userId || !preparedFile || generating) return;
    setGenerateError(null);
    if (imageFile) setPhotoRegenSeed(imageFile);
    generateAbortRef.current?.abort();
    const abort = new AbortController();
    generateAbortRef.current = abort;
    setElapsedSec(0);
    setGenerateStatus(TRELLIS_STARTING_STATUS);
    setGeneratePhase('generating');
    setGenerating(true);
    try {
      const { glbFile, jobId } = await runPhotoGenerate(
        preparedFile,
        userId,
        abort.signal,
        (message) => {
          setGenerateStatus(message);
          if (message.toLowerCase().includes('download')) setGeneratePhase('downloading');
        },
        (createdJobId) => {
          releasePhotoGenerationToQueue(createdJobId);
        },
        originRoomId,
      );
      activeJobIdRef.current = jobId;
      setLastGenerateRoute('photo');
      setFile(glbFile);
      onRoute('upload');
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (err instanceof TrellisInsufficientCreditsError) {
        onInsufficientCredits?.();
        setGenerateError(err.message);
        return;
      }
      const message = err instanceof Error ? err.message : 'Generation failed';
      setGenerateError(message);
    } finally {
      setGenerating(false);
      setGeneratePhase('idle');
      setGenerateStatus(null);
      if (generateAbortRef.current === abort) generateAbortRef.current = null;
    }
  };

  const handleThrixelGenerate = async () => {
    if (!userId || generating) return;
    const task = thrixelPrompt.trim();
    if (!task && !thrixelPreparedFile && !thrixelImageFile) {
      setGenerateError('Add a description or a reference photo.');
      return;
    }
    if (thrixelConnected === false) {
      setGenerateError('Connect your Thrixel account in profile settings first.');
      return;
    }
    setGenerateError(null);
    if (thrixelImageFile) setThrixelRegenSeed(thrixelImageFile);
    generateAbortRef.current?.abort();
    const abort = new AbortController();
    generateAbortRef.current = abort;
    setElapsedSec(0);
    setGenerateStatus('Submitting to Thrixel…');
    setGeneratePhase('generating');
    setGenerating(true);
    try {
      const { glbFile, jobId, submissionId } = await runThrixelGenerate(
        {
          task: task || undefined,
          imageFile: thrixelPreparedFile ?? thrixelImageFile,
        },
        userId,
        abort.signal,
        (message) => {
          setGenerateStatus(message);
          if (message.toLowerCase().includes('download')) setGeneratePhase('downloading');
        },
      );
      activeJobIdRef.current = jobId;
      setThrixelSubmissionId(submissionId ?? null);
      setThrixelStage('architect');
      void thrixelCredits.refresh();
      setLastGenerateRoute('thrixel');
      setFile(glbFile);
      onRoute('upload');
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setGenerateError(err instanceof Error ? err.message : 'Generation failed');
    } finally {
      setGenerating(false);
      setGeneratePhase('idle');
      setGenerateStatus(null);
      if (generateAbortRef.current === abort) generateAbortRef.current = null;
    }
  };

  const handleCreatePoster = async () => {
    setPosterError(null);
    const w = Number(widthIn);
    const h = Number(heightIn);
    const d = Number(depthIn);
    if (![w, h, d].every((x) => Number.isFinite(x) && x > 0)) {
      setPosterError('Width, height, and depth must be positive numbers (inches).');
      return;
    }
    if (!posterCroppedBlob) {
      setPosterError('Choose an image and align the crop.');
      return;
    }
    setCreatingPoster(true);
    try {
      const glb = await buildPosterGlb(posterCroppedBlob, w, h, d);
      setFile(glb);
      onRoute('upload');
      setPosterError(null);
    } catch (err) {
      setPosterError(err instanceof Error ? err.message : 'Could not build poster.');
    } finally {
      setCreatingPoster(false);
    }
  };

  const handleSubmit = async () => {
    if (!userId) {
      setFormError('Sign in to save a model.');
      return;
    }
    setFormError(null);
    if (!file) {
      setFormError('Choose a .glb file, generate from a photo, or create a poster.');
      return;
    }
    if (decimating) {
      setFormError('Wait for mesh optimization to finish.');
      return;
    }
    if (!uploadFile) {
      setFormError(decimationError ?? 'Mesh optimization failed.');
      return;
    }
    if (addToChecklist && isAdmin && !checklistCategoryId) {
      setFormError('Pick a checklist subcategory.');
      return;
    }
    const shop = parseImportedShopDetails(shopUrl, shopPriceDollars);
    if (!shop.ok) {
      setFormError(shop.error);
      return;
    }
    setSubmitting(true);
    try {
      const fromThrixel = Boolean(thrixelSubmissionId);
      const { model, thrixelLinkFailed } = await submitCatalogImport({
        userId,
        file,
        uploadFile,
        form: {
          title,
          description,
          categories,
          widthIn,
          heightIn,
          depthIn,
          clearanceIn,
          listInGallery: listInGallery || (isAdmin && addToChecklist),
        },
        posterCroppedBlob,
        priorJobId: activeJobIdRef.current,
        thrixelSubmissionId,
      });
      if (addToChecklist && isAdmin && checklistCategoryId) {
        const cover =
          checklistCoverFile ?? preparedFile ?? imageFile ?? posterImageFile ?? null;
        await createChecklistProductFromCatalog({
          categoryId: checklistCategoryId,
          name: title.trim(),
          catalogKind: model.kind,
          affiliateUrl: checklistAffiliateUrl,
          priceCents: parsePriceDollarsToCents(checklistPriceDollars),
          coverFile: cover,
          description: description.trim() || undefined,
        });
      }
      if (shop.ok && !shop.empty) {
        await addImportedModelToChecklist({
          name: title.trim(),
          description: description.trim() || undefined,
          affiliateUrl: shop.details.affiliateUrl,
          priceCents: shop.details.priceCents,
          catalogKind: model.kind,
        });
      }
      activeJobIdRef.current = null;
      setThrixelSubmissionId(null);
      setThrixelStage('architect');
      onComplete?.(model, { fromThrixel, thrixelLinkFailed });
      reset();
      onClose();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setSubmitting(false);
    }
  };

  const onPickFile = (f: File | null) => {
    setFile(f);
    if (f && !title.trim()) {
      setTitle(f.name.replace(/\.(glb|gltf)$/i, ''));
    }
  };

  const posterAspect = (() => {
    const pw = Number(widthIn);
    const ph = Number(heightIn);
    if (Number.isFinite(pw) && Number.isFinite(ph) && pw > 0 && ph > 0) return pw / ph;
    return 18 / 24;
  })();

  // Desktop: null route → upload. Compact: null → route picker cards.
  const showRoutePicker = compact && route == null;
  const activeRoute = route ?? 'upload';
  const checklistLeafOptions = adminLeafCategories(checklistCategories);

  const isGeneratedGlb = (file?.name?.toLowerCase() ?? '') === 'generated.glb';
  const canRegenerateGenerateAgain =
    activeRoute === 'upload' &&
    isGeneratedGlb &&
    fileReady &&
    lastGenerateRoute === 'photo' &&
    Boolean(photoRegenSeed || imageFile);
  const canRegenerateThrixelAgain =
    activeRoute === 'upload' &&
    isGeneratedGlb &&
    fileReady &&
    lastGenerateRoute === 'thrixel';
  const showGenerateAgain = canRegenerateGenerateAgain || canRegenerateThrixelAgain;

  const handleGenerateAgain = () => {
    if (busy) return;
    generateAbortRef.current?.abort();
    generateAbortRef.current = null;
    activeJobIdRef.current = null;
    setFile(null);
    setUploadFile(null);
    setDecimating(false);
    setDecimationError(null);
    setGenerateError(null);
    setFormError(null);

    if (lastGenerateRoute === 'thrixel') {
      setThrixelSubmissionId(null);
      setThrixelStage('architect');
      setThrixelPreparedFile(null);
      if (thrixelRegenSeed) {
        setThrixelImageFile(thrixelRegenSeed);
        setThrixelPrepKey((k) => k + 1);
      }
      onRoute('thrixel');
      return;
    }

    const src = imageFile ?? photoRegenSeed;
    if (!src) return;
    setPreparedFile(null);
    setPhotoRegenSeed(src);
    setImageFile(src);
    setPhotoPrepKey((k) => k + 1);
    onRoute('photo');
  };

  const assetReady =
    activeRoute === 'upload'
      ? fileReady
      : activeRoute === 'photo'
        ? Boolean(preparedFile)
        : activeRoute === 'thrixel'
          ? Boolean(thrixelPrompt.trim() || thrixelPreparedFile || thrixelImageFile)
          : Boolean(posterCroppedBlob);
  const nameOk = title.trim().length > 0;
  const catsOk = categories.length >= 1 && categories.length <= MAX_CATALOG_CATEGORIES;
  const dimsOk =
    positiveInches(widthIn) && positiveInches(heightIn) && positiveInches(depthIn);

  const checks: CheckItem[] =
    activeRoute === 'photo'
      ? [
          {
            done: Boolean(imageFile),
            label: 'One photo, one object',
            note: 'jpg, png or webp. Paste works too. Shot straight on works best.',
          },
          {
            done: Boolean(preparedFile),
            label: 'Crop and confirm the piece',
            note: 'We lift it off its background; you check the red outline.',
          },
          {
            done: Boolean(preparedFile),
            label: 'Review the exact image',
            note: 'Download it first if you want to inspect what we send.',
          },
          {
            done: fileReady,
            label: 'Generation finishes',
            note: 'One to two minutes. You can leave and come back.',
          },
        ]
      : activeRoute === 'thrixel'
        ? [
            {
              done: thrixelConnected === true,
              label: 'Thrixel account connected',
              note: 'Add your API key in profile settings. Generation uses your Thrixel cubes.',
            },
            {
              done: Boolean(thrixelPrompt.trim()),
              label: 'A description',
              note: 'Optional if you add a photo, but helps for furniture details.',
              optional: true,
            },
            {
              done: Boolean(thrixelImageFile),
              label: 'A reference photo',
              note: 'Optional. Crop the piece or send the full photo.',
              optional: true,
            },
            {
              done: Boolean(thrixelPrompt.trim() || thrixelPreparedFile || thrixelImageFile),
              label: 'Prompt or photo ready',
              note: 'At least one is required before sending to Thrixel.',
            },
            {
              done: fileReady,
              label: 'Generation finishes',
              note: 'Usually a few minutes. You can close this and keep designing.',
            },
          ]
      : activeRoute === 'poster'
        ? [
            {
              done: dimsOk,
              label: 'Print size first',
              note: 'It locks the crop shape. 0.25″ thick, hangs flat.',
            },
            {
              done: Boolean(posterImageFile),
              label: 'An image',
              note: 'jpg, png or webp.',
            },
            {
              done: Boolean(posterCroppedBlob),
              label: 'A crop inside the frame',
              note: 'Pan and zoom. Anything outside the frame is cut.',
            },
            {
              done: false,
              label: 'Name and categories',
              note: 'Filled in on the Upload tab before it saves.',
            },
          ]
        : [
            {
              done: fileReady,
              label: 'A .glb or .gltf file',
              note: 'Up to 75 MB. Other formats need converting first.',
            },
            {
              done: nameOk,
              label: 'A name',
              note: 'No brand names or profanity. We check both name and description.',
            },
            {
              done: catsOk,
              label: '1–3 categories',
              note: 'Decides where it shows up when people filter the library.',
            },
            {
              done: dimsOk,
              label: 'Width, height and depth in inches',
              note: 'Positive numbers. We read them from the file; you confirm.',
            },
            {
              done: true,
              label: 'Clearance is optional',
              note: 'Non-negative inches, or empty for the room default.',
              optional: true,
            },
          ];

  const weHandle =
    activeRoute === 'photo'
      ? [
          'Background removal runs on your device — the photo stays here until you send it.',
          'The image you download is the exact file we submit.',
          'We track the job. You can close this and keep designing.',
          'Generated meshes skip polygon reduction; materials and normals are fixed instead.',
          'The result lands in Your models, private until you share it.',
        ]
      : activeRoute === 'thrixel'
        ? [
            'Requests go to Thrixel through Toova using your stored API key.',
            'Generation consumes your Thrixel cubes and rate limits, not Toova’s.',
            'We poll until the model is ready, then download the GLB for your library.',
            'The result lands in Your models, private until you share it.',
          ]
      : activeRoute === 'poster'
        ? [
            'The crop becomes a texture on a flat GLB with 0.25″ depth.',
            'It is tagged "poster" and filed under Decor & Art.',
            'Wall-mount is on by default, so it snaps flat to the nearest wall.',
          ]
        : [
            'Meshes over 50K triangles are reduced automatically (.glb only; .gltf goes up as-is).',
            'Materials are normalized so imports respond to room light; broken normals are repaired.',
            'A thumbnail is rendered for the library card.',
            'Size is measured from the file bounds and converted to inches.',
          ];

  const reqTitle =
    activeRoute === 'photo'
      ? 'What a photo needs'
      : activeRoute === 'thrixel'
        ? 'What Thrixel needs'
      : activeRoute === 'poster'
        ? 'How a poster is made'
        : 'Before it can be added';

  const canSave =
    activeRoute === 'upload' &&
    fileReady &&
    nameOk &&
    catsOk &&
    dimsOk &&
    !busy &&
    Boolean(userId);

  const gateNote =
    activeRoute === 'upload'
      ? canSave
        ? 'Ready to add.'
        : !assetReady
          ? 'Drop a model file to continue.'
          : !nameOk
            ? 'Give it a name.'
            : !catsOk
              ? 'Pick 1–3 categories.'
              : !dimsOk
                ? 'Confirm width, height and depth.'
                : !userId
                  ? 'Sign in to save.'
                  : busy
                    ? 'Working…'
                    : 'Finish the required fields.'
      : activeRoute === 'photo'
        ? generating
          ? `Generating · ${elapsedSec}s`
          : !imageFile
            ? 'Choose a photo to start.'
            : !preparedFile
              ? 'Crop the piece and confirm the image before it is sent.'
              : 'Nothing has been sent yet — review the image, then send it.'
        : activeRoute === 'thrixel'
          ? generating
            ? `Generating · ${elapsedSec}s`
            : thrixelConnected === false
              ? 'Connect Thrixel in your profile before generating.'
              : !thrixelPrompt.trim() && !thrixelImageFile
                ? 'Add a description or a reference photo.'
                : thrixelImageFile && !thrixelPreparedFile
                  ? 'Optional: crop the photo, or send it as-is.'
                  : 'Ready to send to Thrixel.'
        : creatingPoster
          ? 'Building poster…'
          : 'Build the poster GLB, then finish details on Upload.';

  const renderTabs = () => (
    <div className="dg-tabs dg-tabs--underline" role="tablist" aria-label="Import route">
      {ROUTES.map((r) => (
        <button
          key={r.id}
          type="button"
          role="tab"
          aria-selected={activeRoute === r.id}
          className={`dg-tabs__btn${activeRoute === r.id ? ' is-active' : ''}`}
          disabled={busy}
          onClick={() => pickRoute(r.id)}
        >
          <span className="dg-import-tab__title">{r.title}</span>
          <span className="dg-import-tab__sub">{r.sub}</span>
        </button>
      ))}
    </div>
  );

  const renderGlbPreviewBlock = (compact = false) =>
    glbPreviewUrl ? (
      <div className="dg-import-glb-preview">
        <GlbTurntablePreview url={glbPreviewUrl} compact={compact} />
        <p className="dg-import-glb-preview__hint">Drag to rotate · scroll to zoom</p>
      </div>
    ) : null;

  const renderUploadForm = () => (
    <div className="dg-import-form">
      {fileReady ? renderGlbPreviewBlock(true) : null}

      {thrixelSubmissionId ? (
        <>
          <div className="dg-note" style={{ marginBottom: 4 }}>
            <span className="dg-chip" style={{ pointerEvents: 'none' }}>
              Generated with Thrixel
            </span>
          </div>
          <ThrixelCreditsBanner
            balanceLabel={thrixelCredits.balanceLabel}
            plan={thrixelCredits.account?.plan ?? null}
            costLine={
              thrixelCredits.costLine('generate') +
              ' Generation was metered on your Thrixel account.'
            }
            loading={thrixelCredits.loading}
            error={thrixelCredits.error}
          />
          <ThrixelImportRevisePanel
            submissionId={thrixelSubmissionId}
            stage={thrixelStage}
            previewFile={uploadFile}
            disabled={busy}
            onRevised={(result) => {
              setFile(result.glbFile);
              setUploadFile(result.uploadFile);
              setThrixelSubmissionId(result.submissionId);
              setThrixelStage(result.stage);
              setWidthIn(result.widthIn);
              setHeightIn(result.heightIn);
              setDepthIn(result.depthIn);
              setDecimationError(null);
            }}
          />
        </>
      ) : null}

      <input
        ref={fileInputRef}
        type="file"
        accept=".glb,.gltf,model/gltf-binary,model/gltf+json"
        disabled={busy}
        className="dg-import-file-input"
        onChange={(e) => {
          onPickFile(e.target.files?.[0] ?? null);
          e.target.value = '';
        }}
      />

      {file ? (
        <div className="dg-import-file">
          <div className="dg-import-file__thumb" aria-hidden />
          <div className="dg-import-file__copy">
            <span className="dg-import-file__name">{file.name}</span>
            <span className="dg-import-file__meta">
              {[formatBytes(file.size), decimating ? 'optimizing…' : uploadFile ? 'optimized' : null]
                .filter(Boolean)
                .join(' · ')}
            </span>
            <span className="dg-import-file__hint">
              {decimationError
                ? decimationError
                : uploadFile
                  ? 'Optimized and lit for the room.'
                  : decimating
                    ? 'Reducing polygons and fixing materials…'
                    : 'Waiting for mesh preparation…'}
            </span>
          </div>
          <button
            type="button"
            className="dg-chip"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
          >
            Replace
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="dg-import-drop"
          disabled={busy}
          onClick={() => fileInputRef.current?.click()}
        >
          <span className="dg-import-drop__title">Drop a .glb or .gltf</span>
          <span className="dg-import-drop__hint">or click to browse · up to 75 MB</span>
        </button>
      )}

      <label className="dg-import-field">
        <span className="dg-import-field__label">
          Name it <span className="dg-import-field__req">·</span>{' '}
          <span className="dg-row__meta">required</span>
        </span>
        <input
          className="dg-import-input"
          type="text"
          value={title}
          disabled={busy}
          placeholder="Thrifted oak desk"
          onChange={(e) => setTitle(e.target.value)}
        />
        <span className="dg-import-field__hint">
          Shown to anyone who browses it. No brand names or profanity. We check.
        </span>
      </label>

      <label className="dg-import-field">
        <span className="dg-import-field__label">
          Describe it <span className="dg-row__meta">optional</span>
        </span>
        <textarea
          className="dg-import-input dg-import-input--area"
          value={description}
          disabled={busy}
          rows={2}
          placeholder="Scanned from the desk in my room. 48″ wide, one drawer."
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>

      <div className="dg-import-field">
        <div className="dg-row dg-row--between" style={{ padding: 0, minHeight: 0 }}>
          <span className="dg-import-field__label">
            Where it belongs <span className="dg-row__meta">1–3 required</span>
          </span>
          <span className="dg-row__meta" style={{ color: 'var(--accent-text)' }}>
            {categories.length}/{MAX_CATALOG_CATEGORIES}
          </span>
        </div>
        <div className="dg-chip-row" style={{ flexWrap: 'wrap' }}>
          {CATALOG_CATEGORY_DEFS.map((c) => {
            const on = categories.includes(c.slug);
            const locked = !on && categories.length >= MAX_CATALOG_CATEGORIES;
            return (
              <button
                key={c.slug}
                type="button"
                className={`dg-chip${on ? ' is-active' : ''}`}
                disabled={busy || locked}
                onClick={() => setCategories((cur) => toggleCatalogCategory(cur, c.slug))}
              >
                {c.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="dg-import-field">
        <div className="dg-row dg-row--between" style={{ padding: 0, minHeight: 0 }}>
          <span className="dg-import-field__label">Real size, in inches</span>
          <span className="dg-row__meta">read from the file; check it</span>
        </div>
        {onStartMeasure ? (
          <div className="dg-import-measure-pick">
            <span className="dg-import-measure-pick__label">Measure size in room</span>
            <div className="dg-chip-row">
              {SIZE_MEASURE_FIELDS.map(({ label, field }) => (
                <button
                  key={field}
                  type="button"
                  className="dg-chip"
                  disabled={busy}
                  onClick={() => {
                    const set =
                      field === 'width'
                        ? setWidthIn
                        : field === 'height'
                          ? setHeightIn
                          : setDepthIn;
                    onStartMeasure(field, (value) => {
                      set(value);
                      setJustMeasuredField(field);
                      window.setTimeout(() => setJustMeasuredField(null), 1500);
                    });
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <div className="dg-import-dims">
          {(
            [
              ['Width', widthIn, setWidthIn, false, 'width'],
              ['Height', heightIn, setHeightIn, false, 'height'],
              ['Depth', depthIn, setDepthIn, false, 'depth'],
              ['Clearance', clearanceIn, setClearanceIn, true, null],
            ] as const
          ).map(([label, value, set, optional, fieldKey]) => (
            <label
              key={label}
              className={`dg-import-dim${fieldKey && justMeasuredField === fieldKey ? ' is-just-measured' : ''}`}
            >
              <span className="dg-import-dim__label">{label}</span>
              <input
                className={`dg-import-input${optional ? ' dg-import-input--optional' : ''}`}
                type="number"
                min={optional ? 0 : 0.01}
                step="any"
                value={value}
                placeholder={optional ? '' : undefined}
                disabled={busy}
                onChange={(e) => set(e.target.value)}
              />
            </label>
          ))}
        </div>
        <span className="dg-import-field__hint">
          {onStartMeasure
            ? 'Pick a dimension, measure between two points in the room, then Accept. Clearance is walking room in front — leave empty for the room default.'
            : 'Clearance is the walking room this piece needs in front of it. Leave it empty and we use the room default.'}
        </span>
        {onStartMeasure ? (
          <button
            type="button"
            className="dg-import-measure-clearance"
            disabled={busy}
            onClick={() => onStartMeasure('clearance', setClearanceIn)}
          >
            Measure clearance in room
          </button>
        ) : null}
      </div>

      <button
        type="button"
        className="dg-toggle-card"
        aria-pressed={listInGallery}
        disabled={busy}
        onClick={() => setListInGallery((v) => !v)}
      >
        <span className="dg-toggle-card__copy">
          <span className="dg-toggle-card__title">Share it in the community gallery</span>
          <span className="dg-toggle-card__hint">
            Others can browse, like and place it. Keep it off and only you see it.
          </span>
        </span>
        <span className={`dg-toggle${listInGallery ? ' is-on' : ''}`} aria-hidden />
      </button>

      <div className="dg-import-shop">
        <label className="dg-import-field">
          <span className="dg-import-field__label">
            Amazon link <span className="dg-row__meta">optional</span>
          </span>
          <input
            className="dg-import-input"
            type="url"
            value={shopUrl}
            disabled={busy}
            placeholder="https://www.amazon.com/… or https://amzn.to/…"
            onChange={(e) => setShopUrl(e.target.value)}
          />
        </label>
        <label className="dg-import-field">
          <span className="dg-import-field__label">
            Price (USD) <span className="dg-row__meta">optional</span>
          </span>
          <input
            className="dg-import-input"
            type="text"
            inputMode="decimal"
            value={shopPriceDollars}
            disabled={busy}
            placeholder="29.99"
            onChange={(e) => setShopPriceDollars(e.target.value)}
          />
          <span className="dg-import-field__hint">
            A link or price adds this piece to this room&apos;s shopping checklist.
          </span>
        </label>
      </div>

      {isAdmin ? (
        <div className="dg-import-admin">
          <button
            type="button"
            className="dg-toggle-card"
            aria-pressed={addToChecklist}
            disabled={busy}
            onClick={() => setAddToChecklist((v) => !v)}
          >
            <span className="dg-toggle-card__copy">
              <span className="dg-toggle-card__title">Also add to checklist</span>
              <span className="dg-toggle-card__hint">
                Admin only. Publish into the shopping checklist when this saves.
              </span>
            </span>
            <span className={`dg-toggle${addToChecklist ? ' is-on' : ''}`} aria-hidden />
          </button>
          {addToChecklist ? (
            <div className="dg-import-admin__fields">
              <label className="dg-import-field">
                <span className="dg-import-field__label">Checklist subcategory</span>
                <select
                  className="dg-import-input"
                  value={checklistCategoryId}
                  disabled={busy}
                  onChange={(e) => setChecklistCategoryId(e.target.value)}
                >
                  <option value="">Select subcategory…</option>
                  {checklistLeafOptions.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="dg-import-field">
                <span className="dg-import-field__label">Affiliate URL</span>
                <input
                  className="dg-import-input"
                  type="url"
                  value={checklistAffiliateUrl}
                  disabled={busy}
                  placeholder="https://amzn.to/… (optional)"
                  onChange={(e) => setChecklistAffiliateUrl(e.target.value)}
                />
              </label>
              <label className="dg-import-field">
                <span className="dg-import-field__label">Price (USD)</span>
                <input
                  className="dg-import-input"
                  type="text"
                  value={checklistPriceDollars}
                  disabled={busy}
                  placeholder="29.99"
                  onChange={(e) => setChecklistPriceDollars(e.target.value)}
                />
              </label>
              <label className="dg-import-field">
                <span className="dg-import-field__label">Cover image</span>
                <input
                  type="file"
                  accept="image/*"
                  disabled={busy}
                  onChange={(e) => setChecklistCoverFile(e.target.files?.[0] ?? null)}
                />
                <span className="dg-import-field__hint">
                  {checklistCoverFile
                    ? checklistCoverFile.name
                    : imageFile
                      ? `Using generate photo: ${imageFile.name}`
                      : posterImageFile
                        ? `Using poster image: ${posterImageFile.name}`
                        : 'Optional. Uses source photo when available'}
                </span>
              </label>
              <p className="dg-note" style={{ margin: 0 }}>
                Checklist products are public. Saving with this on forces gallery visibility.
              </p>
            </div>
          ) : null}
        </div>
      ) : null}

      {formError ? <p className="dg-import-error">{formError}</p> : null}
    </div>
  );

  const renderPhotoForm = () => (
    <div className="dg-import-form">
      {imageFile ? (
        <PhotoSubjectPrep
          key={photoPrepKey}
          imageFile={imageFile}
          disabled={busy}
          onPreparedChange={setPreparedFile}
        />
      ) : (
        <>
          <ImageFileField
            label="Source image"
            file={imageFile}
            disabled={busy}
            onFile={setImageFile}
          />
          {trellisUsesRemoteUrl && !generating ? (
            <p className="dg-import-field__hint">Uses Trellis at {TRELLIS_GENERATE_URL}</p>
          ) : null}
          <div className="dg-note">
            Next you crop to the piece and we lift it off its background. You see the exact image
            and can download it before anything is sent for generation.
          </div>
        </>
      )}

      {imageFile && !generating ? (
        <button
          type="button"
          className="dg-chip"
          disabled={busy}
          onClick={() => {
            setImageFile(null);
            setPreparedFile(null);
          }}
        >
          Use a different photo
        </button>
      ) : null}

      {generateError ? <p className="dg-import-error">{generateError}</p> : null}
    </div>
  );

  const renderThrixelForm = () => (
    <div className="dg-import-form">
      {thrixelConnected === false ? (
        <div className="dg-note">
          Connect your Thrixel API key in{' '}
          <button
            type="button"
            className="dg-chip"
            disabled={busy}
            onClick={() => {
              if (profile?.handle) navigate(profilePath(profile.handle));
            }}
          >
            profile settings
          </button>{' '}
          first. Create a key at{' '}
          <a href="https://thrixel.com/create/#settings/api-keys" target="_blank" rel="noreferrer">
            thrixel.com
          </a>
          .
        </div>
      ) : null}

      {thrixelConnected !== false ? (
        <ThrixelCreditsBanner
          balanceLabel={thrixelCredits.balanceLabel}
          plan={thrixelCredits.account?.plan ?? null}
          costLine={
            thrixelCredits.account
              ? thrixelCredits.costLine('generate')
              : thrixelCredits.pricingOnlyCostLine('generate')
          }
          loading={thrixelCredits.loading}
          error={thrixelCredits.error ?? thrixelCredits.pricingError}
        />
      ) : null}

      <label className="dg-import-field">
        <span className="dg-import-field__label">
          Describe the piece <span className="dg-row__meta">optional with photo</span>
        </span>
        <textarea
          className="dg-import-input dg-import-input--area"
          value={thrixelPrompt}
          disabled={busy}
          rows={3}
          placeholder="A weathered wooden desk with two drawers and brass pulls"
          onChange={(e) => setThrixelPrompt(e.target.value)}
        />
      </label>

      {thrixelImageFile ? (
        <PhotoSubjectPrep
          key={thrixelPrepKey}
          imageFile={thrixelImageFile}
          disabled={busy}
          onPreparedChange={setThrixelPreparedFile}
        />
      ) : (
        <>
          <ImageFileField
            label="Reference photo"
            file={thrixelImageFile}
            disabled={busy}
            onFile={setThrixelImageFile}
          />
          <div className="dg-note">
            Optional. Add a photo for Thrixel Architect, or use text only. You can crop the piece
            after choosing a photo.
          </div>
        </>
      )}

      {thrixelImageFile && !generating ? (
        <button
          type="button"
          className="dg-chip"
          disabled={busy}
          onClick={() => {
            setThrixelImageFile(null);
            setThrixelPreparedFile(null);
          }}
        >
          Remove photo
        </button>
      ) : null}

      {generateError ? <p className="dg-import-error">{generateError}</p> : null}
    </div>
  );

  const renderPosterForm = () => (
    <div className="dg-import-form">
      <ImageFileField
        label="Poster image"
        file={posterImageFile}
        disabled={busy}
        onFile={setPosterImageFile}
      />
      {posterPreviewUrl ? (
        <PosterImageCrop
          imageUrl={posterPreviewUrl}
          aspect={posterAspect}
          disabled={busy}
          onCropped={setPosterCroppedBlob}
        />
      ) : null}
      <div className="dg-import-dims dg-import-dims--3">
        {(
          [
            ['Width', widthIn, setWidthIn],
            ['Height', heightIn, setHeightIn],
            ['Depth', depthIn, setDepthIn],
          ] as const
        ).map(([label, value, set]) => (
          <label key={label} className="dg-import-dim">
            <span className="dg-import-dim__label">{label}</span>
            <input
              className="dg-import-input"
              type="number"
              min={0.01}
              step="any"
              value={value}
              disabled={busy}
              onChange={(e) => set(e.target.value)}
            />
          </label>
        ))}
      </div>
      {posterError ? <p className="dg-import-error">{posterError}</p> : null}
    </div>
  );

  const sidePreview =
    activeRoute === 'photo' && imagePreviewUrl
      ? { src: imagePreviewUrl, label: 'Source photo' }
      : activeRoute === 'thrixel' && thrixelImagePreviewUrl
        ? { src: thrixelImagePreviewUrl, label: 'Thrixel reference' }
      : activeRoute === 'upload' && file
        ? null
        : activeRoute === 'poster' && posterPreviewUrl
          ? { src: posterPreviewUrl, label: 'Poster image' }
          : null;

  const renderSide = () => (
    <aside className="dg-import-check">
      <div className="dg-import-check__body">
        {generating ? (
          <div className="dg-import-progress">
            <div className="dg-import-progress__row">
              <span className="dg-import-progress__spin" aria-hidden />
              <span className="dg-import-progress__label">
                {generateStatus
                  ? `${generateStatus} · ${elapsedSec}s`
                  : generatePhase === 'downloading'
                    ? `Downloading model · ${elapsedSec}s`
                    : `Generating 3D · ${elapsedSec}s`}
              </span>
            </div>
            <p className="dg-import-progress__hint">
              Usually one to two minutes. Close this and keep designing. We&apos;ll drop it into
              Your models when it lands.
            </p>
            <button
              type="button"
              className="dg-chip"
              onClick={() => generateAbortRef.current?.abort()}
            >
              Cancel generation
            </button>
          </div>
        ) : sidePreview ? (
          <div className="dg-import-side-preview">
            <div className="dg-import-check__eyebrow">{sidePreview.label}</div>
            <img src={sidePreview.src} alt="" className="dg-import-preview" />
          </div>
        ) : file && activeRoute === 'upload' ? (
          <div className="dg-import-side-preview">
            <div className="dg-import-check__eyebrow">Model preview</div>
            {fileReady && glbPreviewUrl ? (
              renderGlbPreviewBlock(false)
            ) : (
              <div className="dg-import-file dg-import-file--side">
                <div className="dg-import-file__thumb" aria-hidden />
                <div className="dg-import-file__copy">
                  <span className="dg-import-file__name">{file.name}</span>
                  <span className="dg-import-file__meta">
                    {decimating ? 'optimizing…' : 'preparing preview…'}
                  </span>
                </div>
              </div>
            )}
            <ul className="dg-import-check__list" style={{ marginTop: 14 }}>
              {checks.map((c) => (
                <li key={c.label} className={`dg-import-check__item${c.done ? ' is-done' : ''}`}>
                  <span className="dg-import-check__mark" aria-hidden>
                    {c.done ? '✓' : ''}
                  </span>
                  <span className="dg-import-check__copy">
                    <span className="dg-import-check__label">{c.label}</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <>
            <div className="dg-import-check__eyebrow">{reqTitle}</div>
            <ul className="dg-import-check__list">
              {checks.map((c) => (
                <li key={c.label} className={`dg-import-check__item${c.done ? ' is-done' : ''}`}>
                  <span className="dg-import-check__mark" aria-hidden>
                    {c.done ? '✓' : ''}
                  </span>
                  <span className="dg-import-check__copy">
                    <span className="dg-import-check__label">{c.label}</span>
                    <span className="dg-import-check__note">{c.note}</span>
                  </span>
                </li>
              ))}
            </ul>
            <hr className="dg-rule" />
            <div className="dg-import-check__eyebrow">We handle</div>
            <ul className="dg-import-check__autos">
              {weHandle.map((t) => (
                <li key={t}>{t}</li>
              ))}
            </ul>
          </>
        )}
      </div>
    </aside>
  );

  const primaryLabel =
    activeRoute === 'photo'
      ? generating
        ? 'Generating…'
        : 'Send to 3D generation'
      : activeRoute === 'thrixel'
        ? generating
          ? 'Generating…'
          : 'Send to Thrixel'
      : activeRoute === 'poster'
        ? creatingPoster
          ? 'Building…'
          : 'Build poster GLB'
        : submitting
          ? 'Saving…'
          : 'Add to library';

  const primaryDisabled =
    activeRoute === 'photo'
      ? !preparedFile || !userId || generating
      : activeRoute === 'thrixel'
        ? !userId ||
          generating ||
          thrixelConnected !== true ||
          (!thrixelPrompt.trim() && !thrixelPreparedFile && !thrixelImageFile)
      : activeRoute === 'poster'
        ? busy || !posterCroppedBlob
        : !canSave;

  const onPrimary = () => {
    if (activeRoute === 'photo') void handleGenerate();
    else if (activeRoute === 'thrixel') void handleThrixelGenerate();
    else if (activeRoute === 'poster') void handleCreatePoster();
    else void handleSubmit();
  };

  const panelMod =
    activeRoute === 'upload' || file || imageFile || posterImageFile || thrixelImageFile || thrixelPrompt
      ? 'is-expanded'
      : 'is-compact';

  return (
    <div
      className="dg-import"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) handleClose();
      }}
    >
      <div
        className={`dg-import-panel ${panelMod}`}
        role="dialog"
        aria-modal="true"
        aria-label="Import a model"
      >
        <div className="dg-import-header">
          <div className="dg-import-header__copy">
            <div className="dg-import-header__eyebrow">Your models</div>
            <h1 className="dg-import-header__title">
              {showRoutePicker
                ? 'Bring a piece in'
                : activeRoute === 'photo'
                  ? 'From a photo'
                  : activeRoute === 'thrixel'
                    ? 'With Thrixel'
                  : activeRoute === 'poster'
                    ? 'Poster or print'
                    : 'Bring a piece in'}
            </h1>
          </div>
          <button
            type="button"
            className="dg-import-header__close"
            onClick={handleClose}
            disabled={busy}
            aria-label="Close"
          >
            ×
          </button>
        </div>

        <div className="dg-import-body">
          {showRoutePicker ? (
            <div className="dg-import-routes">
              {ROUTES.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className="dg-import-route"
                  onClick={() => pickRoute(r.id)}
                >
                  <span className="dg-import-route__title">{r.title}</span>
                  <span className="dg-import-route__body">{r.body}</span>
                </button>
              ))}
            </div>
          ) : (
            <div className="dg-import-layout">
              <div className="dg-import-layout__main">
                {renderTabs()}
                <div className="dg-import-layout__form">
                  {activeRoute === 'photo'
                    ? renderPhotoForm()
                    : activeRoute === 'thrixel'
                      ? renderThrixelForm()
                    : activeRoute === 'poster'
                      ? renderPosterForm()
                      : renderUploadForm()}
                </div>
              </div>
              {renderSide()}
            </div>
          )}
        </div>

        {!showRoutePicker ? (
          <div className="dg-import-foot">
            {activeRoute === 'thrixel' && thrixelConnected !== false ? (
              <p className="dg-import-check__gate" style={{ fontWeight: 500 }}>
                {thrixelCredits.loading
                  ? 'Loading cost estimate…'
                  : thrixelCredits.account
                    ? thrixelCredits.costLine('generate')
                    : thrixelCredits.pricingOnlyCostLine('generate')}
              </p>
            ) : (
              <p className="dg-import-check__gate">{gateNote}</p>
            )}
            <div className="dg-footer-actions">
              <button type="button" className="dg-footer-btn" disabled={busy} onClick={handleClose}>
                Cancel
              </button>
              {showGenerateAgain ? (
                <button
                  type="button"
                  className="dg-footer-btn"
                  disabled={busy}
                  onClick={handleGenerateAgain}
                >
                  Generate again
                </button>
              ) : null}
              <button
                type="button"
                className="dg-footer-btn is-primary"
                disabled={primaryDisabled}
                onClick={onPrimary}
                data-grow
              >
                {primaryLabel}
              </button>
            </div>
          </div>
        ) : (
          <div className="dg-import-foot">
            <div className="dg-footer-actions">
              <button type="button" className="dg-footer-btn" onClick={handleClose}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
