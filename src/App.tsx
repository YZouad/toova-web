import { useCallback, useEffect, useRef, useState } from 'react';
import { RoomWorkspaceProvider } from './context/RoomWorkspaceContext';
import { ChecklistRoomProvider, useChecklistRoomScope } from './context/ChecklistRoomContext';
import {
  NotificationsProvider,
  useNotificationActivateHandler,
} from './context/NotificationsContext';
import { getActiveChecklistRoomId, setActiveChecklistRoomId } from './lib/dormChecklist';
import { savePreferredChecklistListId } from './lib/userChecklistLists';
import { openReadyJobForSave } from './lib/generationQueue';
import type { NotificationIntent } from './lib/notifications';
import { useAdminStats } from './hooks/useAdminStats';
import { useAuth } from './hooks/useAuth';
import { createRoomWithGeometry, saveRoomLayout, useRoomLoad } from './hooks/useRoomLayout';
import {
  navigate,
  publicRoomPath,
  sharePath,
  galleryPath,
  timelinePath,
  profilePath,
  pricingPath,
  resetPasswordPath,
  useRoute,
} from './hooks/useRoute';
import { useDocumentHead } from './hooks/useDocumentHead';
import { getSeoArticle } from './content';
import { SeoArticlePage } from './ui/SeoArticlePage';
import { shouldOpenResetPasswordRoute } from './lib/passwordRecovery';
import { supabase } from './lib/supabase';
import { useStore, DEFAULT_ENVIRONMENT, type Item, type RoomEnvironment } from './store';
import type { FloorPlan } from './lib/floorPlanGeometry';
import { emptyPlan } from './lib/floorPlanGeometry';
import { serializeFloorPlan } from './lib/roomGeometry';
import {
  getLiveStarterTemplate,
  isStarterEditWorkspaceId,
  loadStarterTemplateOverrides,
  overrideFromDesignerState,
  resolveStarterItemAssets,
  saveStarterTemplateOverride,
  starterEditWorkspaceId,
  templateIdFromStarterEditWorkspace,
} from './lib/starterTemplateOverrides';
import {
  materializeStarterItems,
  type RoomStarterTemplate,
} from './lib/roomStarterTemplates';
import { buildUChicagoCarouselLayout } from './lib/uchicagoLandingLayout';
import {
  buildGuestSnapshot,
  clearGuestDesignSnapshot,
  consumeGuestAuthIntent,
  isGuestWorkspaceId,
  loadGuestDesignSnapshot,
  saveGuestDesignSnapshot,
  setGuestAuthIntent,
  type GuestDesignSnapshot,
} from './lib/guestDesignSnapshot';
import { consumePostAuthRedirect } from './lib/postAuthRedirect';
import {
  checkoutReturnPathname,
  checkoutReturnMatchesLocation,
  clearCheckoutReturn,
  consumeCheckoutReturn,
  isPersistableRoomId,
  peekCheckoutReturn,
  pendingDesignerCheckoutReturn,
  setCheckoutReturnContext,
  stripCheckoutQuery,
} from './lib/checkoutReturn';
import { LandingPage } from './ui/LandingPage';
import { PitchMadnessPage } from './ui/PitchMadnessPage';
import { AuthPage, type AuthPageMode } from './ui/AuthPage';
import { ResetPasswordPage } from './ui/ResetPasswordPage';
import { Dashboard } from './ui/Dashboard';
import { Designer } from './ui/Designer';
import { FloorPlanSetup } from './ui/FloorPlanSetup';
import {
  RoomPresetPicker,
  type RoomPresetPickerSelection,
} from './ui/RoomPresetPicker';
import {
  applyAgenticShoppingList,
  applyAgenticShoppingManifest,
} from './lib/agenticRoomApplyChecklist';
import type { AgenticShoppingManifestEntry } from './lib/agenticShoppingManifest';
import type { ShoppingListEntry } from './lib/dormChecklist';
import { ChecklistPage } from './ui/ChecklistPage';
import { ShoppingListsPage } from './ui/ShoppingListsPage';
import { AdminConsole, type AdminTab } from './ui/AdminConsole';
import { ContactPage } from './ui/ContactPage';
import { TimelinePage } from './ui/TimelinePage';
import { SharedRoomPage } from './ui/SharedRoomPage';
import { ProfilePage } from './ui/ProfilePage';
import { PublicRoomPage } from './ui/PublicRoomPage';
import { GalleryPage } from './ui/GalleryPage';
import { CreationsPage } from './ui/CreationsPage';
import { GenerationQueueHost } from './ui/GenerationQueueHost';
import { NotificationToastHost } from './ui/NotificationToastHost';
import { AppRailChrome } from './ui/AppRailChrome';
import { LegalPage } from './ui/LegalPage';
import { CookieConsentBanner } from './ui/CookieConsentBanner';
import { SafetyReportForm } from './ui/SafetyReportForm';
import { getLegalDocument } from './legal';
import type { GalleryModel } from './hooks/useGalleryCatalog';
import { recordCatalogPlaceEngagement } from './lib/catalogEngagement';
import {
  identifyUser,
  resetIdentity,
  setAnalyticsIdentityReady,
  setCurrentRoom,
  setInternalUser,
  trackCheckoutCompleted,
  trackPageView,
  trackRoomOpened,
  type AuthMethod,
} from './lib/analytics';
import { useEntitlements } from './hooks/useEntitlements';
import { PricingPage } from './ui/billing/PricingPage';
import { buildGallerySearchParams } from './lib/galleryCatalog';
import type { FurnitureKind } from './furniture/registry';
import {
  consumeOpenRoomParam,
  consumePlaceCatalogParam,
  consumeTemplateParam,
  fetchGalleryModelByKind,
  fetchOpenableRoom,
  galleryModelImportedSize,
  galleryModelPlacesAsImport,
  isProceduralBuiltinKind,
} from './lib/placeGalleryModel';
import { profileInitials } from './lib/userDisplay';
import {
  AppShell,
  type AppShellNavId,
  Button,
  DisplayHeading,
  MonoMeta,
  Plate,
  Splash,
} from './ui/kit';

type Screen =
  | 'landing'
  | 'pitch-madness'
  | 'contact'
  | 'auth'
  | 'dashboard'
  | 'models'
  | 'floor-plan'
  | 'designer'
  | 'admin'
  | 'ar'
  | 'checklist'
  | 'lists'
  | 'gallery';

interface FloorPlanDraft {
  name: string;
  mode: 'create' | 'edit';
  initialPlan?: FloorPlan;
  /** When set, create continues by seeding this starter’s furniture into the edited plan. */
  starterTemplateId?: string;
  /** Highlight / prefer this starter in the picker (first-room onboarding). */
  preferredTemplateId?: string;
  /** Reference image from floor-plan import. */
  underlay?: import('./lib/floorPlanGeometry').FloorPlanUnderlay | null;
  /** Review metadata from the floor-plan ingester. */
  ingestReview?: import('./ui/FloorPlanEditor').FloorPlanIngestReview | null;
}

/** Decorative only — does not encode a real URL. */
function DecorativeQrGraphic() {
  const mod = 4;
  const n = 35;
  const W = n * mod;
  const finderPattern = [
    [1, 1, 1, 1, 1, 1, 1],
    [1, 0, 0, 0, 0, 0, 1],
    [1, 0, 1, 1, 1, 0, 1],
    [1, 0, 1, 1, 1, 0, 1],
    [1, 0, 1, 1, 1, 0, 1],
    [1, 0, 0, 0, 0, 0, 1],
    [1, 1, 1, 1, 1, 1, 1],
  ] as const;
  const filled = new Set<string>();
  const mark = (c: number, r: number) => filled.add(`${c},${r}`);
  const stampFinder = (ox: number, oy: number) => {
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 7; c++) {
        if (finderPattern[r][c]) mark(ox + c, oy + r);
      }
    }
  };
  stampFinder(0, 0);
  stampFinder(n - 7, 0);
  stampFinder(0, n - 7);
  for (let r = 8; r < 27; r++) {
    for (let c = 8; c < 27; c++) {
      if (((r * 31) ^ (c * 17) ^ (r * c)) % 3 === 0) mark(c, r);
    }
  }
  const rects = Array.from(filled, (key) => {
    const [c, r] = key.split(',').map(Number) as [number, number];
    return <rect key={key} x={c * mod} y={r * mod} width={mod} height={mod} fill="#2B2620" />;
  });
  return (
    <svg width={W} height={W} viewBox={`0 0 ${W} ${W}`} aria-hidden>
      <rect width={W} height={W} fill="#ffffff" />
      {rects}
    </svg>
  );
}

function AuthSplash() {
  return <Splash label="Checking session…" />;
}

function ARPage() {
  return (
    <main className="ar-main" style={{ position: 'relative', zIndex: 2, flex: 1 }}>
      <div
        style={{
          width: '100%',
          maxWidth: 460,
        }}
      >
        <DisplayHeading level={4} as="div" style={{ marginBottom: 12 }}>
          AR experience
        </DisplayHeading>
        <MonoMeta size="sm" tone="dense" style={{ display: 'block', marginBottom: 28, maxWidth: 'var(--measure-body)' }}>
          Scan the QR code to download the Toova app on iPhone and start using AR.
        </MonoMeta>
        <Plate
          height={280}
          placeholder={<DecorativeQrGraphic />}
          topCaption="iPhone only"
        />
      </div>
    </main>
  );
}

export default function App() {
  return (
    <ChecklistRoomProvider>
      <NotificationsProvider>
        <GenerationQueueHost />
        <NotificationToastHost />
        <AppContent />
        <CookieConsentBanner />
      </NotificationsProvider>
    </ChecklistRoomProvider>
  );
}

function AppContent() {
  const { loading, user, logout, refreshProfile, profile, avatarUrl, passwordRecovery } = useAuth();
  const { setRoomId } = useChecklistRoomScope();
  const route = useRoute();
  const [screen, setScreen] = useState<Screen>('landing');
  const [restoringCheckout, setRestoringCheckout] = useState(pendingDesignerCheckoutReturn);
  const checkoutRestoreStarted = useRef(false);
  const [checklistReturn, setChecklistReturn] = useState<Screen>('landing');
  const [checklistPreferredListId, setChecklistPreferredListId] = useState<string | null>(null);
  const [pitchScrollToDemos, setPitchScrollToDemos] = useState(false);
  const [timelineScrollToDemos, setTimelineScrollToDemos] = useState(false);
  const [authMode, setAuthMode] = useState<AuthPageMode>('signin');
  const [workspace, setWorkspace] = useState<{ id: string; name: string; isOwner: boolean } | null>(null);
  const [floorPlanDraft, setFloorPlanDraft] = useState<FloorPlanDraft | null>(null);
  const [floorPlanBusy, setFloorPlanBusy] = useState(false);
  const [pendingShareToken, setPendingShareToken] = useState<string | null>(null);
  const [pendingPublicRoom, setPendingPublicRoom] = useState<{ handle: string; roomId: string } | null>(null);
  const [pendingGalleryModel, setPendingGalleryModel] = useState<GalleryModel | null>(null);
  const [authReason, setAuthReason] = useState<string | null>(null);
  const [authFromGuestStart, setAuthFromGuestStart] = useState(false);
  const [landingNotice, setLandingNotice] = useState<string | null>(null);
  const [landingUChicagoOpenBusy, setLandingUChicagoOpenBusy] = useState(false);
  const resetRouteOpened = useRef(false);
  const placeCatalogHandled = useRef(false);
  const openRoomHandled = useRef(false);
  const pendingOpenRoomId = useRef<string | null>(null);
  const [guestTemplateId, setGuestTemplateId] = useState<string | undefined>(undefined);
  const [adminInitialTab, setAdminInitialTab] = useState<AdminTab>('overview');
  const [adminStarterId, setAdminStarterId] = useState<string | undefined>(undefined);
  const guestRestoreAttempted = useRef(false);
  const addItem = useStore((s) => s.addItem);
  const resetLayout = useStore((s) => s.resetLayout);
  const hydrateLayout = useStore((s) => s.hydrateLayout);
  const hydrateRoomSettings = useStore((s) => s.hydrateRoomSettings);
  const { load, loading: layoutLoading } = useRoomLoad();

  /** After auth: open the template picker when the user has no rooms yet. */
  const routeSignedInUser = useCallback(async (userId: string) => {
    navigate('/', true);
    try {
      const { count, error } = await supabase
        .from('rooms')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId);
      if (error) throw error;
      if ((count ?? 0) === 0) {
        setFloorPlanDraft({
          name: 'My bedroom',
          mode: 'create',
          preferredTemplateId: 'bedroom-balanced',
        });
      }
    } catch (err) {
      console.warn('[toova] could not count rooms for post-auth route', err);
    }
    setScreen('dashboard');
  }, []);

  useEffect(() => {
    void loadStarterTemplateOverrides();
  }, []);

  useEffect(() => {
    setRoomId(workspace?.id ?? getActiveChecklistRoomId());
    setCurrentRoom(workspace?.id ?? null);
  }, [workspace?.id, setRoomId]);

  useEffect(() => {
    setCheckoutReturnContext({
      screen,
      roomId: screen === 'designer' ? workspace?.id : undefined,
      roomName: screen === 'designer' ? workspace?.name : undefined,
      isOwner: workspace?.isOwner,
    });
  }, [screen, workspace]);

  useEffect(() => {
    document.body.dataset.generationQueueAnchor = screen === 'designer' ? 'left' : 'right';
    return () => {
      document.body.dataset.generationQueueAnchor = 'right';
    };
  }, [screen]);

  // Back-forward cache keeps the designer alive. Drop the return marker so a
  // later refresh of the homepage does not reopen the room.
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) clearCheckoutReturn();
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  useDocumentHead(route);

  const routeIsPublic =
    route.name === 'shared' ||
    route.name === 'profile' ||
    route.name === 'publicRoom' ||
    route.name === 'gallery' ||
    route.name === 'timeline' ||
    route.name === 'terms' ||
    route.name === 'privacy' ||
    route.name === 'safety' ||
    route.name === 'resetPassword' ||
    route.name === 'pricing' ||
    route.name === 'seoPage';

  const { billing: userBilling } = useEntitlements();

  const {
    isAdmin,
    loading: adminStatsLoading,
    error: adminStatsError,
    stats: adminInventoryStats,
    bundles: adminBundlePairs,
    rooms: adminRoomRollups,
    users: adminUserRollups,
    jobs: adminConversionJobs,
    refetch: refetchAdminInventory,
  } = useAdminStats(user?.id);

  useEffect(() => {
    if (user && adminStatsLoading) {
      setAnalyticsIdentityReady(false);
      return;
    }
    if (!user) {
      setInternalUser(false);
      resetIdentity();
      return;
    }
    const provider = String(user.app_metadata?.provider ?? 'email');
    const authMethod: AuthMethod =
      provider === 'google' ? 'google' : provider === 'facebook' ? 'facebook' : 'email';
    const tier = userBilling?.tier ?? (isAdmin ? 'pro' : 'free');
    identifyUser(user.id, {
      auth_method: authMethod,
      role: isAdmin ? 'admin' : 'user',
      is_guest: false,
      subscription_tier: tier,
      created_at: user.created_at,
    });
  }, [user, isAdmin, adminStatsLoading, userBilling?.tier]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('checkout') === 'success') {
      trackCheckoutCompleted({ kind: 'stripe' });
    }
  }, []);

  useEffect(() => {
    const path = typeof window === 'undefined'
      ? '/'
      : `${window.location.pathname}${window.location.search}`;
    trackPageView({
      path,
      title: typeof document === 'undefined' ? 'Toova' : document.title,
    });
  }, [route, screen]);

  const persistGuestSnapshot = useCallback(async (snapshot: GuestDesignSnapshot) => {
    if (!user) return;
    setFloorPlanBusy(true);
    try {
      const room = await createRoomWithGeometry(
        user.id,
        snapshot.name,
        snapshot.roomGeometry,
        snapshot.environment,
        { templateId: snapshot.templateId, isGuestOrigin: true },
      );
      const byId = Object.fromEntries(snapshot.items.map((it) => [it.id, it]));
      if (snapshot.items.length > 0) {
        await saveRoomLayout(
          room.id,
          byId,
          snapshot.order,
          snapshot.environment,
          snapshot.roomGeometry,
        );
      }
      clearGuestDesignSnapshot();
      resetLayout();
      hydrateLayout(snapshot.items, snapshot.order);
      hydrateRoomSettings(snapshot.environment, snapshot.roomGeometry);
      setWorkspace({ id: room.id, name: room.name, isOwner: true });
      setGuestTemplateId(snapshot.templateId);
      setAuthReason(null);
      setScreen('designer');
      navigate('/', true);
    } catch (err) {
      console.warn('[toova] failed to restore guest design', err);
      setScreen('dashboard');
    } finally {
      setFloorPlanBusy(false);
    }
  }, [user, resetLayout, hydrateLayout, hydrateRoomSettings]);

  useEffect(() => {
    if (!user) {
      guestRestoreAttempted.current = false;
      // Keep guest designer / dashboard / floor-plan work in progress.
      const guestScreens: Screen[] = [
        'landing',
        'auth',
        'pitch-madness',
        'checklist',
        'contact',
        'dashboard',
        'designer',
        'floor-plan',
      ];
      if (!routeIsPublic && !guestScreens.includes(screen)) {
        setScreen('landing');
      }
      return;
    }

    if (route.name === 'resetPassword' || passwordRecovery) {
      return;
    }

    // Signed in: restore guest design once when Save design triggered auth.
    if (!guestRestoreAttempted.current) {
      guestRestoreAttempted.current = true;
      const intent = consumeGuestAuthIntent();
      const snapshot = loadGuestDesignSnapshot();
      if (snapshot && intent === 'save-design') {
        void persistGuestSnapshot(snapshot);
        return;
      }
    }

    if (screen === 'auth') {
      if (pendingShareToken) {
        const token = pendingShareToken;
        setPendingShareToken(null);
        navigate(sharePath(token), true);
        setScreen('landing');
      } else if (pendingPublicRoom) {
        const pending = pendingPublicRoom;
        setPendingPublicRoom(null);
        navigate(publicRoomPath(pending.handle, pending.roomId), true);
        setScreen('landing');
      } else if (pendingGalleryModel) {
        navigate('/');
        setScreen('dashboard');
      } else {
        void routeSignedInUser(user.id);
      }
      return;
    }

    // OAuth / email-confirm return lands on marketing page with a marker.
    if (screen === 'landing' && consumePostAuthRedirect()) {
      void routeSignedInUser(user.id);
    }
  }, [
    user,
    persistGuestSnapshot,
    screen,
    routeIsPublic,
    pendingShareToken,
    pendingPublicRoom,
    pendingGalleryModel,
    passwordRecovery,
    route.name,
    routeSignedInUser,
  ]);

  useEffect(() => {
    const next = shouldOpenResetPasswordRoute(
      passwordRecovery,
      route.name === 'resetPassword',
      resetRouteOpened.current,
    );
    resetRouteOpened.current = next.alreadyOpened;
    if (next.open) navigate(resetPasswordPath(), true);
  }, [passwordRecovery, route.name]);

  useEffect(() => {
    if (screen !== 'landing' && landingNotice) setLandingNotice(null);
  }, [screen, landingNotice]);

  useEffect(() => {
    if (screen === 'admin' && !adminStatsLoading && !isAdmin) {
      setScreen('dashboard');
    }
  }, [adminStatsLoading, isAdmin, screen]);

  const exitWorkspace = useCallback(() => {
    const wasStarterEdit = isStarterEditWorkspaceId(workspace?.id);
    resetLayout();
    setWorkspace(null);
    if (wasStarterEdit) {
      setAdminInitialTab('starters');
      setScreen('admin');
      return;
    }
    setScreen('dashboard');
  }, [resetLayout, workspace?.id]);

  const placePendingGalleryModel = useCallback(
    (model: GalleryModel) => {
      if (isProceduralBuiltinKind(model.kind)) {
        addItem(model.kind as FurnitureKind);
      } else if (galleryModelPlacesAsImport(model)) {
        const dims = galleryModelImportedSize(model);
        addItem('imported', {
          url: model.signedUrl ?? undefined,
          storagePath: model.storagePath || undefined,
          label: model.label,
          size: dims,
          catalogSizeIn: dims,
          catalogKind: model.kind,
        });
        recordCatalogPlaceEngagement(model, user?.id);
      }
      setPendingGalleryModel(null);
    },
    [addItem, user?.id],
  );

  /** Extension / deep-link: ?placeCatalog=<kind> queues the model for the room picker. */
  useEffect(() => {
    if (placeCatalogHandled.current || loading) return;
    const kind = consumePlaceCatalogParam();
    if (!kind) {
      placeCatalogHandled.current = true;
      return;
    }
    placeCatalogHandled.current = true;
    void (async () => {
      const model = await fetchGalleryModelByKind(kind);
      if (!model) {
        setLandingNotice('Could not find that catalog model.');
        return;
      }
      setPendingGalleryModel(model);
      if (!user) {
        setAuthReason('Sign in to place this model in a room.');
        setAuthMode('signin');
        setScreen('auth');
        return;
      }
      navigate('/');
      setScreen('dashboard');
    })();
  }, [loading, user]);

  const handlePickExisting = useCallback(
    async (room: { id: string; name: string; isOwner?: boolean }) => {
      resetLayout();
      const data = await load(room.id);
      hydrateLayout(data.items, data.order, room.id);
      hydrateRoomSettings(data.environment, data.roomGeometry);
      setActiveChecklistRoomId(room.id);
      setRoomId(room.id);
      const isOwner = room.isOwner !== false;
      setWorkspace({ id: room.id, name: room.name, isOwner });
      trackRoomOpened({ room_id: room.id, is_owner: isOwner });
      setScreen('designer');
      const path = window.location.pathname;
      if (path.startsWith('/r/') || path.startsWith('/u/') || path.startsWith('/gallery')) {
        navigate('/', true);
      }
      if (pendingGalleryModel) {
        placePendingGalleryModel(pendingGalleryModel);
      }
    },
    [
      hydrateLayout,
      hydrateRoomSettings,
      load,
      resetLayout,
      pendingGalleryModel,
      placePendingGalleryModel,
      setRoomId,
    ],
  );

  /** Extension deep-link: ?openRoom=<id> opens that room in the designer. */
  useEffect(() => {
    if (loading) return;
    if (!openRoomHandled.current) {
      pendingOpenRoomId.current = consumeOpenRoomParam();
      openRoomHandled.current = true;
    }
    const roomId = pendingOpenRoomId.current;
    if (!roomId) return;
    if (!user) {
      setAuthReason('Sign in to open this room.');
      setAuthMode('signin');
      setScreen('auth');
      return;
    }
    pendingOpenRoomId.current = null;
    void (async () => {
      const room = await fetchOpenableRoom(roomId);
      if (!room) {
        setLandingNotice('Could not open that room.');
        navigate('/');
        setScreen('dashboard');
        return;
      }
      try {
        await handlePickExisting(room);
      } catch {
        setLandingNotice('Could not open that room.');
        setScreen('dashboard');
      }
    })();
  }, [loading, user, handlePickExisting]);

  useEffect(() => {
    const ret = peekCheckoutReturn();
    if (!ret || !checkoutReturnMatchesLocation(ret, window.location.pathname)) return;
    const backToRoom =
      checkoutReturnPathname(ret.path) === '/'
      && ret.screen === 'designer'
      && isPersistableRoomId(ret.roomId);
    if (backToRoom && isPersistableRoomId(ret.roomId)) {
      if (!user || checkoutRestoreStarted.current) return;
      checkoutRestoreStarted.current = true;
      const roomId = ret.roomId;
      const roomName = ret.roomName?.trim() || 'Room';
      const isOwner = ret.isOwner !== false;
      consumeCheckoutReturn();
      stripCheckoutQuery();
      setRestoringCheckout(true);
      void handlePickExisting({ id: roomId, name: roomName, isOwner })
        .catch(() => setScreen('dashboard'))
        .finally(() => setRestoringCheckout(false));
      return;
    }
    if (checkoutRestoreStarted.current) return;
    checkoutRestoreStarted.current = true;
    consumeCheckoutReturn();
    stripCheckoutQuery();
    if (
      checkoutReturnPathname(ret.path) === '/'
      && ret.screen
      && ret.screen !== 'designer'
      && ret.screen !== 'landing'
      && ret.screen !== 'auth'
      && ret.screen !== 'floor-plan'
    ) {
      setScreen(ret.screen as Screen);
    }
  }, [user, handlePickExisting]);

  useEffect(() => {
    if (!restoringCheckout || loading || user) return;
    checkoutRestoreStarted.current = true;
    consumeCheckoutReturn();
    stripCheckoutQuery();
    setRestoringCheckout(false);
  }, [restoringCheckout, loading, user]);

  const handleStartFloorPlan = useCallback((name: string) => {
    setFloorPlanDraft({ name, mode: 'create' });
    setScreen('dashboard');
  }, []);

  const handleCreateWithPlan = useCallback(
    async (
      name: string,
      plan: FloorPlan,
      options?: {
        environment?: RoomEnvironment;
        seedItems?: Item[];
        seedOrder?: string[];
        starterId?: string;
        /** Open in the browser only. Persist on an explicit save. */
        localOnly?: boolean;
        agenticShoppingList?: ShoppingListEntry[];
        agenticShoppingManifest?: AgenticShoppingManifestEntry[];
        agenticBudgetCents?: number | null;
      },
    ): Promise<string> => {
      const environment = {
        ...(options?.environment ?? DEFAULT_ENVIRONMENT),
        appearance: {
          ...(options?.environment?.appearance ?? DEFAULT_ENVIRONMENT.appearance),
        },
      };
      const seedItems = options?.seedItems ?? [];
      const seedOrder = options?.seedOrder ?? [];

      // Guest path: design locally until save requires auth.
      // Template links use this path even when signed in, so opening the URL
      // does not insert a room.
      if (!user?.id || options?.localOnly) {
        const guestId = `guest-${Date.now()}`;
        if (options?.agenticShoppingList?.length) {
          await applyAgenticShoppingList(
            guestId,
            options.agenticShoppingList,
            null,
            options.agenticBudgetCents,
          );
        }
        if (options?.agenticShoppingManifest?.length) {
          await applyAgenticShoppingManifest(
            guestId,
            options.agenticShoppingManifest,
            null,
          );
        }
        resetLayout();
        hydrateLayout(seedItems, seedOrder, guestId);
        hydrateRoomSettings(environment, plan);
        setGuestTemplateId(options?.starterId);
        setWorkspace({ id: guestId, name, isOwner: true });
        setFloorPlanDraft(null);
        setScreen('designer');
        return guestId;
      }

      setFloorPlanBusy(true);
      try {
        const room = await createRoomWithGeometry(user.id, name, plan, environment, {
          templateId: options?.starterId,
          isGuestOrigin: false,
        });
        if (options?.agenticShoppingList?.length) {
          await applyAgenticShoppingList(
            room.id,
            options.agenticShoppingList,
            user.id,
            options.agenticBudgetCents,
          );
        }
        if (options?.agenticShoppingManifest?.length) {
          await applyAgenticShoppingManifest(
            room.id,
            options.agenticShoppingManifest,
            user.id,
          );
        }
        resetLayout();
        hydrateLayout(seedItems, seedOrder, room.id);
        hydrateRoomSettings(environment, plan);
        if (seedItems.length > 0) {
          const byId = Object.fromEntries(seedItems.map((it) => [it.id, it]));
          await saveRoomLayout(room.id, byId, seedOrder, environment, plan);
        }
        setWorkspace({ id: room.id, name: room.name, isOwner: true });
        setFloorPlanDraft(null);
        setScreen('designer');
        return room.id;
      } finally {
        setFloorPlanBusy(false);
      }
    },
    [hydrateLayout, hydrateRoomSettings, resetLayout, user?.id],
  );

  const handleCreateFromStarter = useCallback(
    async (
      name: string,
      template: RoomStarterTemplate,
      planOverride?: FloorPlan,
      options?: { localOnly?: boolean },
    ) => {
      const plan = planOverride ?? template.buildPlan();
      const environment = template.buildEnvironment();
      const { items, order } = materializeStarterItems(template, plan);
      await resolveStarterItemAssets(items);
      await handleCreateWithPlan(name, plan, {
        environment,
        seedItems: items,
        seedOrder: order,
        starterId: template.id,
        localOnly: options?.localOnly,
      });
    },
    [handleCreateWithPlan],
  );

  /** SEO / dorm deep-link: ?template=<starterId> opens that starter (guest-friendly). */
  const templateHandled = useRef(false);
  useEffect(() => {
    if (templateHandled.current || loading) return;
    const templateId = consumeTemplateParam();
    if (!templateId) {
      templateHandled.current = true;
      return;
    }
    templateHandled.current = true;
    const template = getLiveStarterTemplate(templateId);
    if (!template) {
      setLandingNotice('Could not find that room template.');
      navigate('/', true);
      setScreen('landing');
      return;
    }
    void handleCreateFromStarter(template.label, template, undefined, { localOnly: true }).catch(() => {
      setLandingNotice('Could not open that room template.');
      setScreen('landing');
    });
  }, [loading, handleCreateFromStarter]);

  const handleCustomizeOwnPlan = useCallback((name: string) => {
    setFloorPlanDraft({ name, mode: 'create', initialPlan: emptyPlan() });
    setScreen('floor-plan');
  }, []);

  const handleCustomizePresetPlan = useCallback(
    (name: string, plan: FloorPlan, template?: RoomStarterTemplate) => {
      setFloorPlanDraft({
        name,
        mode: 'create',
        initialPlan: structuredClone(plan),
        starterTemplateId: template?.id,
      });
      setScreen('floor-plan');
    },
    [],
  );

  const handlePresetPickerSelect = useCallback(
    async (selection: RoomPresetPickerSelection, name: string) => {
      if (selection.kind === 'starter') {
        await handleCreateFromStarter(name, selection.template);
        return;
      }
      if (selection.kind === 'blank') {
        await handleCreateWithPlan(name, selection.plan);
        return;
      }
      if (selection.kind === 'agentic') {
        await handleCreateWithPlan(name, selection.plan, {
          environment: selection.environment,
          seedItems: selection.seedItems,
          seedOrder: selection.seedOrder,
          agenticShoppingList: selection.shoppingList,
          agenticShoppingManifest: selection.agenticShoppingManifest,
          agenticBudgetCents: selection.budgetCents,
        });
        return;
      }
      if (selection.kind === 'customize') {
        handleCustomizePresetPlan(name, selection.plan, selection.template);
        return;
      }
      if (selection.kind === 'import') {
        setFloorPlanDraft({
          name,
          mode: 'create',
          initialPlan: structuredClone(selection.plan),
          underlay: selection.underlay,
          ingestReview: selection.ingestReview,
        });
        setScreen('floor-plan');
        return;
      }
      handleCustomizeOwnPlan(name);
    },
    [
      handleCreateFromStarter,
      handleCreateWithPlan,
      handleCustomizeOwnPlan,
      handleCustomizePresetPlan,
      user?.id,
    ],
  );

  const handleEditFloorPlan = useCallback(() => {
    const geom = useStore.getState().roomGeometry;
    if (!workspace) return;
    setFloorPlanDraft({
      name: workspace.name,
      mode: 'edit',
      initialPlan: structuredClone(geom),
    });
    setScreen('floor-plan');
  }, [workspace]);

  const handleSaveEditedPlan = useCallback(
    async (plan: FloorPlan) => {
      if (!workspace?.id) return;
      setFloorPlanBusy(true);
      try {
        hydrateRoomSettings(useStore.getState().environment, plan);
        if (!isStarterEditWorkspaceId(workspace.id)) {
          await supabase
            .from('rooms')
            .update({ room_geometry: serializeFloorPlan(plan), updated_at: new Date().toISOString() })
            .eq('id', workspace.id);
        }
        setFloorPlanDraft(null);
        setScreen('designer');
      } finally {
        setFloorPlanBusy(false);
      }
    },
    [hydrateRoomSettings, workspace?.id],
  );

  const handleOpenStarterForEdit = useCallback(
    async (templateId: string) => {
      const template = getLiveStarterTemplate(templateId);
      if (!template) throw new Error('Starter not found');
      const plan = template.buildPlan();
      const environment = template.buildEnvironment();
      const { items, order } = materializeStarterItems(template, plan);
      await resolveStarterItemAssets(items);
      resetLayout();
      const starterWsId = starterEditWorkspaceId(templateId);
      hydrateLayout(items, order, starterWsId);
      hydrateRoomSettings(environment, plan);
      setWorkspace({
        id: starterWsId,
        name: template.label,
        isOwner: true,
      });
      setAdminInitialTab('starters');
      setAdminStarterId(templateId);
      setScreen('designer');
    },
    [hydrateLayout, hydrateRoomSettings, resetLayout],
  );

  const persistStarterEdit = useCallback(
    async (name: string) => {
      if (!user?.id || !workspace) return;
      const templateId = templateIdFromStarterEditWorkspace(workspace.id);
      if (!templateId) return;
      const template = getLiveStarterTemplate(templateId);
      if (!template) throw new Error('Starter not found');
      const { items, order, environment, roomGeometry } = useStore.getState();
      const payload = overrideFromDesignerState({
        template,
        label: name,
        items,
        order,
        environment,
        plan: roomGeometry,
      });
      await saveStarterTemplateOverride(templateId, payload, user.id);
      const trimmed = name.trim() || template.label;
      setWorkspace((prev) => (prev ? { ...prev, name: trimmed } : prev));
    },
    [user?.id, workspace],
  );

  const railActive: AppShellNavId | null =
    screen === 'dashboard' ? 'rooms'
    : screen === 'lists' ? 'lists'
    : screen === 'models' ? 'models'
    : screen === 'admin' ? 'admin'
    : screen === 'ar' ? 'ar'
    : screen === 'gallery' || route.name === 'gallery' ? 'gallery'
    : screen === 'landing' || screen === 'pitch-madness' || screen === 'contact' || route.name === 'timeline' ? 'home'
    : null;

  const showMarketingRail =
    !!user &&
    (screen === 'landing' || screen === 'pitch-madness' || screen === 'contact' || route.name === 'timeline');

  function handleAppNav(nav: AppShellNavId) {
    if (nav === 'home') {
      navigate('/');
      setScreen('landing');
      return;
    }
    if (!user && (nav === 'rooms' || nav === 'lists' || nav === 'models' || nav === 'ar' || nav === 'admin')) {
      setAuthMode('signin');
      setScreen('auth');
      return;
    }
    if (nav === 'lists') {
      navigate('/');
      setScreen('lists');
      return;
    }
    if (nav === 'rooms') {
      navigate('/');
      setScreen('dashboard');
      return;
    }
    if (nav === 'models') {
      navigate('/');
      setScreen('models');
      return;
    }
    if (nav === 'gallery') {
      navigate(galleryPath());
      setScreen('gallery');
      return;
    }
    if (nav === 'admin' && isAdmin) {
      // Leave /gallery (and other public paths) so route checks don't trap us.
      navigate('/');
      setScreen('admin');
      return;
    }
    if (nav === 'ar') {
      navigate('/');
      setScreen('ar');
    }
  }

  function handleLogout() {
    void logout();
    setScreen('landing');
  }

  const railChrome = showMarketingRail ? (
    <AppRailChrome
      active={railActive}
      showAdmin={isAdmin}
      profileInitials={profileInitials(profile, user?.email)}
      onNavigate={handleAppNav}
      onLogout={handleLogout}
      onProfile={
        profile?.handle ? () => navigate(profilePath(profile.handle)) : undefined
      }
    />
  ) : null;

  const openChecklistFrom = useCallback((from: Screen) => {
    setChecklistReturn(from);
    setScreen('checklist');
  }, []);

  const handleNotificationActivate = useCallback(
    async (_notification: { id: string }, intent: NotificationIntent) => {
      if (intent.type === 'noop') return;

      if (intent.type === 'dashboard') {
        navigate('/');
        setScreen('dashboard');
        return;
      }

      if (intent.type === 'models') {
        navigate('/');
        setScreen('models');
        return;
      }

      if (intent.type === 'pricing') {
        navigate(pricingPath());
        return;
      }

      if (intent.type === 'checklist') {
        if (intent.roomId) {
          setActiveChecklistRoomId(intent.roomId);
          setRoomId(intent.roomId);
        }
        navigate('/');
        openChecklistFrom('dashboard');
        return;
      }

      if (intent.type === 'designer') {
        if (!user) {
          navigate('/');
          setScreen('dashboard');
          return;
        }
        const { data: room, error } = await supabase
          .from('rooms')
          .select('id, name')
          .eq('id', intent.roomId)
          .maybeSingle();
        if (error) throw new Error(error.message);
        if (!room) {
          navigate('/');
          setScreen('dashboard');
          return;
        }
        await handlePickExisting({
          id: String(room.id),
          name: String(room.name ?? 'Room'),
          isOwner: true,
        });
        return;
      }

      if (intent.type === 'modelJob') {
        if (!user) {
          navigate('/');
          setScreen('models');
          return;
        }
        const opened = await openReadyJobForSave(intent.jobId, user.id);
        if (!opened) {
          navigate('/');
          setScreen('models');
        }
      }
    },
    [user, handlePickExisting, openChecklistFrom, setRoomId],
  );

  useNotificationActivateHandler(handleNotificationActivate);

  const requestGuestAuth = useCallback(
    (mode: 'signin' | 'signup', reason: string) => {
      if (!workspace) return;
      const state = useStore.getState();
      const snapshot = buildGuestSnapshot({
        name: workspace.name,
        templateId: guestTemplateId as GuestDesignSnapshot['templateId'],
        items: state.items,
        order: state.order,
        environment: state.environment,
        roomGeometry: state.roomGeometry,
      });
      saveGuestDesignSnapshot(snapshot);
      setGuestAuthIntent('save-design');
      setAuthReason(reason);
      setAuthMode(mode);
      setScreen('auth');
    },
    [workspace, guestTemplateId],
  );

  const requestSaveAuth = useCallback(() => {
    if (user && workspace && isGuestWorkspaceId(workspace.id)) {
      const state = useStore.getState();
      void persistGuestSnapshot(buildGuestSnapshot({
        name: workspace.name,
        templateId: guestTemplateId as GuestDesignSnapshot['templateId'],
        items: state.items,
        order: state.order,
        environment: state.environment,
        roomGeometry: state.roomGeometry,
      }));
      return;
    }
    requestGuestAuth('signup', 'Sign in to save this room to your account. Your design is kept on this device until then.');
  }, [user, workspace, guestTemplateId, persistGuestSnapshot, requestGuestAuth]);

  const requestImportAuth = useCallback(
    (mode: 'signin' | 'signup' = 'signup') => {
      requestGuestAuth(
        mode,
        'Create a free account to upload photos and bring your own pieces into the room.',
      );
    },
    [requestGuestAuth],
  );

  const landingCallbacks = {
    loggedIn: !!user,
    onGoDashboard: () => {
      if (user) {
        void routeSignedInUser(user.id);
        return;
      }
      setScreen('dashboard');
    },
    onGetStarted: () => {
      if (user) {
        void routeSignedInUser(user.id);
        return;
      }
      // Frictionless: design first, authenticate when saving.
      setScreen('dashboard');
    },
    onLogin: () => {
      if (user) {
        void routeSignedInUser(user.id);
        return;
      }
      setAuthReason(null);
      setAuthMode('signin');
      setScreen('auth');
    },
    onAdmin: isAdmin ? () => setScreen('admin') : undefined,
  };

  const siteFooterNav = {
    onContact: () => setScreen('contact'),
    onPitchMadness: () => {
      setPitchScrollToDemos(false);
      setScreen('pitch-madness');
    },
  };

  const leaveAuth = () => {
    setAuthReason(null);
    if (pendingShareToken) {
      navigate(sharePath(pendingShareToken), true);
      setScreen('landing');
      return;
    }
    if (pendingPublicRoom) {
      navigate(publicRoomPath(pendingPublicRoom.handle, pendingPublicRoom.roomId), true);
      setScreen('landing');
      return;
    }
    if (workspace && isGuestWorkspaceId(workspace.id)) {
      setScreen('designer');
      return;
    }
    if (authFromGuestStart) {
      setAuthFromGuestStart(false);
      setScreen('dashboard');
      return;
    }
    if (route.name === 'gallery') {
      setScreen('gallery');
      return;
    }
    if (
      route.name === 'seoPage' ||
      route.name === 'pricing' ||
      route.name === 'timeline' ||
      route.name === 'terms' ||
      route.name === 'privacy' ||
      route.name === 'safety'
    ) {
      setScreen('landing');
      return;
    }
    setScreen('landing');
    if (routeIsPublic) navigate('/', true);
  };

  if (restoringCheckout) {
    return <Splash label="Returning to your room…" />;
  }

  if (route.name === 'resetPassword') {
    return (
      <ResetPasswordPage
        onComplete={() => {
          navigate('/', true);
          setScreen('dashboard');
        }}
        onRequestNewLink={() => {
          navigate('/', true);
          setAuthMode('forgot');
          setScreen('auth');
        }}
        onContact={siteFooterNav.onContact}
        onPitchMadness={siteFooterNav.onPitchMadness}
      />
    );
  }

  // Auth overlay for share-link / public-room CTAs (URL may still be /r/… or /u/…)
  if (screen === 'auth' && !user) {
    if (loading) return <AuthSplash />;
    return (
      <AuthPage
        initialMode={authMode}
        authReason={authReason}
        onContact={siteFooterNav.onContact}
        onPitchMadness={siteFooterNav.onPitchMadness}
        onBack={leaveAuth}
        onPasswordResetSent={(message) => {
          setLandingNotice(message);
          leaveAuth();
        }}
      />
    );
  }

  if (route.name === 'seoPage') {
    const article = getSeoArticle(route.path);
    if (article) {
      return (
        <SeoArticlePage
          article={article}
          loggedIn={Boolean(user)}
          onGoHome={() => {
            navigate('/');
            setScreen(user ? 'dashboard' : 'landing');
          }}
          onGetStarted={landingCallbacks.onGetStarted}
          onLogin={landingCallbacks.onLogin}
          onGoDashboard={user ? () => setScreen('dashboard') : undefined}
          onContact={siteFooterNav.onContact}
          onPitchMadness={siteFooterNav.onPitchMadness}
          onAdmin={landingCallbacks.onAdmin}
        />
      );
    }
  }

  if (route.name === 'pricing') {
    return (
      <PricingPage
        loggedIn={Boolean(user)}
        onGoHome={() => {
          navigate('/');
          setScreen(user ? 'dashboard' : 'landing');
        }}
        onGetStarted={landingCallbacks.onGetStarted}
        onLogin={landingCallbacks.onLogin}
        onGoDashboard={user ? () => setScreen('dashboard') : undefined}
        onContact={siteFooterNav.onContact}
        onPitchMadness={siteFooterNav.onPitchMadness}
        onAdmin={landingCallbacks.onAdmin}
      />
    );
  }

  if (route.name === 'terms' || route.name === 'privacy' || route.name === 'safety') {
    const doc = getLegalDocument(
      route.name === 'terms' ? 'terms' : route.name === 'privacy' ? 'privacy' : 'child-safety',
    );
    return (
      <LegalPage
        document={doc}
        loggedIn={Boolean(user)}
        onGoHome={() => {
          navigate('/');
          setScreen(user ? 'dashboard' : 'landing');
        }}
        onGetStarted={() => {
          setAuthMode('signup');
          setScreen('auth');
        }}
        onLogin={() => {
          setAuthMode('signin');
          setScreen('auth');
        }}
        onGoDashboard={user ? () => setScreen('dashboard') : undefined}
        onContact={siteFooterNav.onContact}
        onPitchMadness={siteFooterNav.onPitchMadness}
        onAdmin={landingCallbacks.onAdmin}
      >
        {route.name === 'safety' ? <SafetyReportForm /> : null}
      </LegalPage>
    );
  }

  if (route.name === 'shared') {
    return (
      <SharedRoomPage
        token={route.token}
        userId={user?.id ?? null}
        authLoading={loading}
        onRequestAuth={(mode) => {
          setPendingShareToken(route.token);
          setAuthMode(mode);
          setScreen('auth');
        }}
        onOpenRoom={handlePickExisting}
        onGoHome={() => {
          navigate('/');
          setScreen(user ? 'dashboard' : 'landing');
        }}
      />
    );
  }

  if (route.name === 'publicRoom') {
    return (
      <PublicRoomPage
        handle={route.handle}
        roomId={route.roomId}
        userId={user?.id ?? null}
        authLoading={loading}
        onRequestAuth={(mode) => {
          setPendingPublicRoom({ handle: route.handle, roomId: route.roomId });
          setAuthMode(mode);
          setScreen('auth');
        }}
        onOpenRoom={handlePickExisting}
        onGoHome={() => {
          navigate('/');
          setScreen(user ? 'dashboard' : 'landing');
        }}
      />
    );
  }

  if (route.name === 'profile') {
    return (
      <>
        <div className={user ? 'kit-app-rail-pad' : undefined}>
          <ProfilePage
            handle={route.handle}
            viewerUserId={user?.id ?? null}
            authLoading={loading}
            onRefreshAuthProfile={refreshProfile}
            onContact={siteFooterNav.onContact}
            onPitchMadness={siteFooterNav.onPitchMadness}
            onAdmin={landingCallbacks.onAdmin}
            onGoHome={() => {
              navigate('/');
              setScreen(user ? 'dashboard' : 'landing');
            }}
          />
        </div>
        {user ? (
          <AppRailChrome
            active={null}
            showAdmin={isAdmin}
            profileInitials={profileInitials(profile, user.email)}
            onNavigate={handleAppNav}
            onLogout={handleLogout}
            onProfile={
              profile?.handle ? () => navigate(profilePath(profile.handle)) : undefined
            }
          />
        ) : null}
      </>
    );
  }

  // App destinations before /gallery URL matching — rail nav must not be trapped.
  if (screen === 'admin' && user && isAdmin) {
    return (
      <>
        <div className="kit-app-rail-pad">
          <AdminConsole
            stats={adminInventoryStats}
            bundles={adminBundlePairs}
            rooms={adminRoomRollups}
            users={adminUserRollups}
            jobs={adminConversionJobs}
            loading={adminStatsLoading}
            error={adminStatsError}
            currentUserId={user.id}
            initialTab={adminInitialTab}
            initialStarterId={adminStarterId}
            onRefresh={refetchAdminInventory}
            onOpenRoom={handlePickExisting}
            onEnterStarter={handleOpenStarterForEdit}
          />
        </div>
        <AppRailChrome
          active="admin"
          showAdmin
          profileInitials={profileInitials(profile, user.email)}
          onNavigate={handleAppNav}
          onLogout={handleLogout}
          onProfile={
            profile?.handle ? () => navigate(profilePath(profile.handle)) : undefined
          }
        />
      </>
    );
  }

  if (screen === 'ar' && user) {
    return (
      <AppShell
        active="ar"
        title="AR"
        meta="iPhone only"
        showAdmin={isAdmin}
        profileInitials={profileInitials(profile, user.email)}
        onNavigate={handleAppNav}
        onLogout={handleLogout}
        onContact={siteFooterNav.onContact}
        onPitchMadness={siteFooterNav.onPitchMadness}
        feedbackEmail={user.email ?? ''}
        feedbackUserId={user.id}
        onProfile={
          profile?.handle ? () => navigate(profilePath(profile.handle)) : undefined
        }
      >
        <ARPage />
      </AppShell>
    );
  }

  if (route.name === 'gallery' || screen === 'gallery') {
    return (
      <GalleryPage
        loggedIn={!!user}
        showAdmin={isAdmin}
        onGoHome={() => {
          navigate('/');
          setScreen(user ? 'dashboard' : 'landing');
        }}
        onRequestAuth={(mode) => {
          setAuthMode(mode);
          setScreen('auth');
        }}
        onUseInRoom={(model) => {
          setPendingGalleryModel(model);
          if (!user) return;
          navigate('/');
          setScreen('dashboard');
        }}
        onReturnToChecklist={() => {
          navigate('/');
          setScreen('dashboard');
          setFloorPlanDraft((prev) => prev ?? { name: user ? 'Room 1' : 'My dorm', mode: 'create' });
        }}
        onNavigate={handleAppNav}
        onLogout={user ? handleLogout : undefined}
        {...siteFooterNav}
      />
    );
  }

  if (route.name === 'timeline') {
    return (
      <>
        <div className={showMarketingRail ? 'kit-app-rail-pad' : undefined}>
          <TimelinePage
            {...landingCallbacks}
            onContact={siteFooterNav.onContact}
            onPitchMadness={siteFooterNav.onPitchMadness}
            scrollToDemosOnMount={timelineScrollToDemos}
            onDemosScrolled={() => setTimelineScrollToDemos(false)}
          />
        </div>
        {railChrome}
      </>
    );
  }

  if (screen === 'checklist') {
    const backTarget =
      checklistReturn === 'designer' && workspace && user
        ? 'designer'
        : checklistReturn === 'dashboard' && user
          ? 'dashboard'
          : checklistReturn === 'lists' && user
            ? 'lists'
            : checklistReturn === 'pitch-madness'
              ? 'pitch-madness'
              : 'landing';

    return (
      <ChecklistPage
        onBack={() => setScreen(backTarget)}
        preferredListId={checklistPreferredListId}
        isAdmin={isAdmin}
        onContact={siteFooterNav.onContact}
        onPitchMadness={siteFooterNav.onPitchMadness}
        onAdmin={landingCallbacks.onAdmin}
        canPlace={
          backTarget === 'designer'
          && !!workspace
          && (!!user || isGuestWorkspaceId(workspace.id))
        }
        onDesign={() => {
          if (user) {
            if (workspace) setScreen('designer');
            else setScreen('dashboard');
            return;
          }
          // Guest: continue into design without forcing auth first.
          setScreen('dashboard');
        }}
        onRequestSignIn={() => {
          setAuthMode('signin');
          setScreen('auth');
        }}
        onOpenLists={
          user
            ? () => {
                navigate('/');
                setScreen('lists');
              }
            : undefined
        }
      />
    );
  }

  if (screen === 'lists' && user) {
    return (
      <ShoppingListsPage
        user={user}
        profile={profile}
        showAdmin={isAdmin}
        onNavigate={handleAppNav}
        onLogout={handleLogout}
        onOpenRoom={(roomId) => void handlePickExisting({ id: roomId, name: 'Room' })}
        onOpenChecklist={(opts) => {
          if (opts?.roomId) {
            setActiveChecklistRoomId(opts.roomId);
            setRoomId(opts.roomId);
          }
          if (opts?.listId) {
            setChecklistPreferredListId(opts.listId);
            savePreferredChecklistListId(user.id, opts.listId);
          }
          openChecklistFrom('lists');
        }}
      />
    );
  }

  if (screen === 'contact') {
    return (
      <>
        <div className={showMarketingRail ? 'kit-app-rail-pad' : undefined}>
          <ContactPage
            {...landingCallbacks}
            onGoHome={() => setScreen('landing')}
            onPitchMadness={() => {
              setPitchScrollToDemos(false);
              setScreen('pitch-madness');
            }}
          />
        </div>
        {railChrome}
      </>
    );
  }

  if (screen === 'landing') {
    return (
      <>
        <div className={showMarketingRail ? 'kit-app-rail-pad' : undefined}>
          <LandingPage
            {...landingCallbacks}
            notice={landingNotice}
            onDismissNotice={() => setLandingNotice(null)}
            onOpenChecklist={() => openChecklistFrom('landing')}
            onContact={() => setScreen('contact')}
            onBrowseGallery={() => {
              navigate(
                galleryPath(
                  buildGallerySearchParams({
                    mode: 'rooms',
                    roomSort: 'hot',
                    query: '',
                  }),
                ),
              );
              setScreen('gallery');
            }}
            onPitchMadness={() => {
              setPitchScrollToDemos(false);
              setScreen('pitch-madness');
            }}
            onWatchDemo={() => {
              setTimelineScrollToDemos(true);
              navigate(timelinePath());
            }}
            onOpenUChicagoPlan={(template) => {
              if (landingUChicagoOpenBusy || floorPlanBusy) return;
              setLandingUChicagoOpenBusy(true);
              void (async () => {
                try {
                  const { plan, environment, items, order } =
                    await buildUChicagoCarouselLayout(template);
                  await handleCreateWithPlan(template.label, plan, {
                    environment,
                    seedItems: items,
                    seedOrder: order,
                    starterId: template.id,
                    localOnly: !user?.id,
                  });
                } catch {
                  setLandingNotice('Could not open that room template.');
                } finally {
                  setLandingUChicagoOpenBusy(false);
                }
              })();
            }}
            openingUChicagoPlan={landingUChicagoOpenBusy || floorPlanBusy}
            onBrowseUChicagoPlans={(template) => {
              setFloorPlanDraft({
                name: user ? 'Room 1' : 'My dorm',
                mode: 'create',
                preferredTemplateId: template.id,
              });
              setScreen('dashboard');
            }}
          />
        </div>
        {railChrome}
      </>
    );
  }

  if (screen === 'pitch-madness') {
    return (
      <>
        <div className={showMarketingRail ? 'kit-app-rail-pad' : undefined}>
          <PitchMadnessPage
            {...landingCallbacks}
            onGoHome={() => setScreen('landing')}
            onContact={() => setScreen('contact')}
            scrollToDemosOnMount={pitchScrollToDemos}
            onDemosScrolled={() => setPitchScrollToDemos(false)}
          />
        </div>
        {railChrome}
      </>
    );
  }

  if (loading && !user) return <AuthSplash />;

  if (screen === 'designer' && workspace && (user || isGuestWorkspaceId(workspace.id))) {
    return (
      <RoomWorkspaceProvider value={{ workspace, exitWorkspace }}>
        <Designer
          onBack={exitWorkspace}
          onEditFloorPlan={handleEditFloorPlan}
          onOpenChecklist={() => openChecklistFrom('designer')}
          isAdmin={isAdmin}
          onRequestSaveAuth={
            isGuestWorkspaceId(workspace.id) ? requestSaveAuth : undefined
          }
          onRequestImportAuth={
            isGuestWorkspaceId(workspace.id) ? requestImportAuth : undefined
          }
          onPersistStarter={
            isStarterEditWorkspaceId(workspace.id) ? persistStarterEdit : undefined
          }
        />
      </RoomWorkspaceProvider>
    );
  }

  if (screen === 'floor-plan' && floorPlanDraft && (user || floorPlanDraft.mode === 'create')) {
    const items = Object.values(useStore.getState().items);
    return (
      <FloorPlanSetup
        roomName={floorPlanDraft.name}
        mode={floorPlanDraft.mode}
        initialPlan={floorPlanDraft.initialPlan}
        furnitureItems={floorPlanDraft.mode === 'edit' ? items : undefined}
        underlay={floorPlanDraft.underlay}
        ingestReview={floorPlanDraft.ingestReview}
        continuing={floorPlanBusy}
        onCancel={() => {
          if (floorPlanDraft.mode === 'create') {
            // Return to dashboard with draft so the preset modal reopens.
            setFloorPlanDraft({ name: floorPlanDraft.name, mode: 'create' });
            setScreen('dashboard');
            return;
          }
          setFloorPlanDraft(null);
          setScreen('designer');
        }}
        onContinue={async (plan) => {
          if (floorPlanDraft.mode === 'create') {
            const starterId = floorPlanDraft.starterTemplateId;
            if (starterId) {
              const template = getLiveStarterTemplate(starterId);
              if (template) {
                await handleCreateFromStarter(floorPlanDraft.name, template, plan);
                return;
              }
            }
            await handleCreateWithPlan(floorPlanDraft.name, plan);
          } else {
            await handleSaveEditedPlan(plan);
          }
        }}
      />
    );
  }

  if (screen === 'models' && user) {
    return (
      <CreationsPage
        user={user}
        profile={profile}
        showAdmin={isAdmin}
        onNavigate={handleAppNav}
        onLogout={handleLogout}
        {...siteFooterNav}
        onUseInRoom={(model) => {
          setPendingGalleryModel(model);
          navigate('/');
          setScreen('dashboard');
        }}
      />
    );
  }

  if (user) {
    const showPresetPicker =
      screen === 'dashboard' && floorPlanDraft?.mode === 'create' && !floorPlanDraft.initialPlan;
    return (
      <>
        <Dashboard
          user={user}
          profile={profile}
          avatarUrl={avatarUrl}
          loadingLayout={layoutLoading}
          showAdmin={isAdmin}
          onPickExisting={handlePickExisting}
          onStartFloorPlan={handleStartFloorPlan}
          onNavigate={handleAppNav}
          onLogout={handleLogout}
          {...siteFooterNav}
        />
        <RoomPresetPicker
          open={!!showPresetPicker}
          creating={floorPlanBusy}
          defaultName={floorPlanDraft?.name || 'Room 1'}
          preferredTemplateId={floorPlanDraft?.preferredTemplateId}
          onClose={() => setFloorPlanDraft(null)}
          onSelect={handlePresetPickerSelect}
          onResumeAgenticChecklist={() => {
            setFloorPlanDraft((prev) => prev ?? { name: 'Room 1', mode: 'create' });
          }}
        />
      </>
    );
  }

  // Guest dashboard: pick a starter on the page — no empty prompt + modal.
  if (screen === 'dashboard' || floorPlanDraft) {
    const goAuth = (mode: 'signin' | 'signup') => {
      setAuthReason(null);
      setAuthFromGuestStart(true);
      setAuthMode(mode);
      setScreen('auth');
    };
    return (
      <div className="toova-page app-page tv-scroll room-preset-split-page">
        <div className="toova-paper" aria-hidden />
        <div className="room-preset-split">
          <main className="room-preset-split__design">
            <header className="room-preset-page__head">
              <button
                type="button"
                className="kit-btn kit-btn--mono kit-btn--sm"
                onClick={() => setScreen('landing')}
              >
                ← Back to home
              </button>
              <MonoMeta size="sm" tone="dense" upper style={{ display: 'block', marginTop: 28, marginBottom: 12 }}>
                Design without an account
              </MonoMeta>
              <DisplayHeading level={4} style={{ marginBottom: 12 }}>
                Start with a room that fits your space.
              </DisplayHeading>
              <p className="room-preset-page__lede">
                Pick a furnished starter, a rectangle, or draw your own. You can sign in later when you want to save.
              </p>
            </header>
            <RoomPresetPicker
              variant="page"
              guestSimple={!floorPlanDraft?.preferredTemplateId}
              creating={floorPlanBusy}
              defaultName={floorPlanDraft?.name || 'My dorm'}
              preferredTemplateId={floorPlanDraft?.preferredTemplateId}
              cancelLabel="Back to home"
              onClose={() => setScreen('landing')}
              onSelect={handlePresetPickerSelect}
              onResumeAgenticChecklist={() => {
                setFloorPlanDraft((prev) => prev ?? { name: 'My dorm', mode: 'create' });
              }}
            />
          </main>
          <aside className="room-preset-split__auth">
            <div className="room-preset-split__auth-inner">
              <MonoMeta size="sm" tone="dense" upper style={{ display: 'block', marginBottom: 16 }}>
                Already have an account?
              </MonoMeta>
              <DisplayHeading level={4} style={{ marginBottom: 14 }}>
                Sign in to save your rooms.
              </DisplayHeading>
              <p className="room-preset-split__auth-lede">
                Start as a guest, then create an account when you want this design on every device.
              </p>
              <div className="room-preset-split__auth-actions">
                <Button size="md" full onClick={() => goAuth('signin')}>
                  Sign in
                </Button>
                <Button size="md" full variant="outline" onClick={() => goAuth('signup')}>
                  Create an account
                </Button>
              </div>
            </div>
          </aside>
        </div>
      </div>
    );
  }

  return <AuthSplash />;
}
