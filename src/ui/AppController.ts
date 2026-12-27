import {
  ALL_FUEL_META,
  PRIMARY_FUELS,
  PROVINCES,
  formatDistance,
  formatPrice,
  getProvinceById,
} from '../data/provinces';
import { CanvasMap } from '../map/CanvasMap';
import { initPWA, type PWAState } from '../pwa';
import {
  QUICK_FAVORITE_TAGS,
  getFavorite,
  getFavorites,
  removeFavorite,
  saveFavorite,
  syncFavoritesWithStations,
} from '../services/favorites';
import {
  filterStationsByFuel,
  findStationByIdGlobally,
  loadProvinceStations,
  loadStaticBackupProvince,
} from '../services/fuelData';
import {
  loadFuelPredictions,
  type FuelPredictionPayload,
  type StationPrediction,
} from '../services/prediction';
import {
  estimateDriveMinutes,
  findNearestProvince,
  haversineKm,
  isGeolocationGranted,
  requestCurrentPosition,
  type GeoCoords,
} from '../services/geo';
import type {
  DataMode,
  FavoriteEntry,
  PrimaryFuelKey,
  Province,
  SheetSnap,
  SortMode,
  Station,
  TabId,
} from '../types';
import { brandLogoImg, iconSvg } from './icons';

const STORAGE_PROVINCE_KEY = 'combustible_province_id_v1';
const STORAGE_THEME_KEY = 'xiviot-theme';
const LEGACY_THEME_KEY = 'combustible_theme_v1';
const STORAGE_FUEL_KEY = 'combustible_fuel_v1';
const KOFI_DONATION_URL = 'https://ko-fi.com/U1D02BMLEE';
const SUITE_HOME_URL = 'https://xiviot.com/';
const CANONICAL_APP_URL = 'https://xiviot.com/combustible/';
const DONATION_INITIAL_DELAY_MS = 120_000;
const DONATION_REPEAT_DELAY_MS = 600_000;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export class AppController {
  private root: HTMLElement;
  private map: CanvasMap | null = null;

  private isDark = false;
  private activeProvince: Province | null = null;
  private showProvinceGate = false;
  private provinceSearchQuery = '';

  private activeFuel: PrimaryFuelKey = 'g95';
  private allStations: Station[] = [];
  private fuelStations: Station[] = [];
  private dataMode: DataMode = 'loading';
  private ageMinutes: number | null = null;

  private activeTab: TabId = 'explore';
  private sortMode: SortMode = 'cheapest-near';
  private searchQuery = '';
  private sheetSnap: SheetSnap = 'mid';
  private selectedStation: Station | null = null;

  private userLocation: GeoCoords | null = null;
  private gpsLoading = false;

  private favorites: FavoriteEntry[] = [];
  private customTagDraft = '';
  private linkCopiedId: string | null = null;

  private pwaState: PWAState = { canInstall: false, isInstalled: false, isIOS: false };
  private pwaPromptFn: (() => Promise<boolean>) | null = null;
  private showIOSGuide = false;

  private p30 = 0;
  private p75 = 0;
  private predictionData: FuelPredictionPayload | null = null;

  private mapCanvasEl: HTMLCanvasElement | null = null;
  private mobileTopBarEl: HTMLElement | null = null;
  private topControlsEl: HTMLElement | null = null;
  private sheetEl: HTMLElement | null = null;
  private sheetBodyEl: HTMLElement | null = null;
  private sheetHeaderTitleEl: HTMLElement | null = null;
  private sheetHeaderMetaEl: HTMLElement | null = null;
  private railThemeBtnEl: HTMLButtonElement | null = null;
  private desktopPanelSubtitleEl: HTMLElement | null = null;
  private provinceModalEl: HTMLElement | null = null;
  private iosModalEl: HTMLElement | null = null;
  private bootOverlayEl: HTMLElement | null = null;
  private donationToastEl: HTMLElement | null = null;
  private isBootstrapping = false;

  private showDonationToast = false;
  private donationTimerId: number | null = null;
  private nextDonationPromptAt = 0;

  private sheetDragStartY = 0;
  private sheetDragCurrentDelta = 0;
  private isDraggingSheet = false;
  private skipNextHandleClick = false;

  constructor(root: HTMLElement) {
    this.root = root;
    this.initTheme();
    this.initFuel();
    this.favorites = getFavorites();
  }

  public async mount(): Promise<void> {
    const params = new URLSearchParams(window.location.search);
    const deepStationId = params.get('estacion')?.trim() || '';
    const deepProvinceParam = params.get('provincia')?.trim() || '';
    const searchParam = params.get('q')?.trim() || '';

    const matchedParamProvince =
      getProvinceById(deepProvinceParam) ||
      (searchParam
        ? PROVINCES.find(
            (p) =>
              p.name.toLowerCase().includes(searchParam.toLowerCase()) ||
              p.ccaa.toLowerCase().includes(searchParam.toLowerCase())
          )
        : undefined);

    const savedProvinceId = localStorage.getItem(STORAGE_PROVINCE_KEY);
    const savedProvince = matchedParamProvince || getProvinceById(savedProvinceId);

    if (savedProvince || deepStationId) {
      this.activeProvince = savedProvince || null;
      this.isBootstrapping = true;
    }

    this.renderShell();
    this.bindShellEvents();
    this.updatePageMetadata();
    this.initDonationScheduler();

    const pwa = initPWA((state) => {
      this.pwaState = state;
      this.renderTopControls();
    });
    this.pwaPromptFn = pwa.promptInstall;

    if (this.mapCanvasEl) {
      this.map = new CanvasMap({
        canvas: this.mapCanvasEl,
        onSelectStation: (station) => this.selectStation(station, true),
        onMapInteract: () => this.handleMapInteract(),
        paused: true,
      });
      this.map.setTheme(this.isDark);
    }

    this.initGrantedGpsInBackground(Boolean(deepStationId));
    this.loadPredictionsInBackground();

    if (deepStationId) {
      await this.handleDeepLinkStation(deepStationId, savedProvince);
      this.isBootstrapping = false;
      this.renderBootOverlay();
      return;
    }

    if (savedProvince) {
      this.activeProvince = savedProvince;
      this.showProvinceGate = false;
      this.renderProvinceGate();
      this.updatePageMetadata();
      this.map?.setPaused(false);
      this.map?.setView(savedProvince.lat, savedProvince.lng, savedProvince.zoom, false);
      await this.loadActiveProvince();
      this.isBootstrapping = false;
      this.renderBootOverlay();
    } else {
      this.isBootstrapping = false;
      this.renderBootOverlay();
      this.showProvinceGate = true;
      if (searchParam) {
        this.provinceSearchQuery = searchParam;
      }
      this.renderProvinceGate();
    }

    window.addEventListener('online', () => {
      if (this.activeProvince) {
        this.loadActiveProvince();
      }
    });
    window.addEventListener('offline', () => {
      if (this.activeProvince) {
        this.loadActiveProvince();
      }
    });
  }

  private async initGrantedGpsInBackground(isDeepLink: boolean): Promise<void> {
    const gpsGranted = await isGeolocationGranted();
    if (!gpsGranted) return;
    try {
      const coords = await requestCurrentPosition(5000);
      this.userLocation = coords;
      this.map?.setUserLocation(coords);
      if (!isDeepLink && !this.selectedStation && this.activeProvince) {
        this.map?.setView(coords.lat, coords.lng, 12.4, true);
      }
      if (!this.isBootstrapping && !this.selectedStation) {
        this.renderSheetContent();
      }
    } catch {
      // Continuar sin GPS
    }
  }

  private async loadPredictionsInBackground(): Promise<void> {
    const payload = await loadFuelPredictions();
    if (!payload) return;
    this.predictionData = payload;
    if (!this.isBootstrapping && this.selectedStation) {
      this.renderStationDetail(this.selectedStation);
    }
  }

  private async handleDeepLinkStation(
    stationId: string,
    fallbackProvince?: Province
  ): Promise<void> {
    if (fallbackProvince) {
      this.activeProvince = fallbackProvince;
      this.showProvinceGate = false;
      this.renderProvinceGate();
      await this.loadActiveProvince();
      const foundInProv = this.allStations.find((s) => s.id === stationId);
      if (foundInProv) {
        this.focusAndSelectStation(foundInProv);
        return;
      }
    }

    const foundGlobal = await findStationByIdGlobally(stationId);
    if (foundGlobal) {
      const targetProv = getProvinceById(foundGlobal.provinceId) || fallbackProvince || PROVINCES[29];
      this.selectProvince(targetProv, false);
      await this.loadActiveProvince();
      const liveMatch = this.allStations.find((s) => s.id === stationId) || foundGlobal;
      this.focusAndSelectStation(liveMatch);
      return;
    }

    if (!fallbackProvince) {
      this.showProvinceGate = true;
      this.renderProvinceGate();
    }
  }

  private focusAndSelectStation(station: Station): void {
    if (!station.prices[this.activeFuel]) {
      const available = PRIMARY_FUELS.find((f) => typeof station.prices[f.key] === 'number');
      if (available) {
        this.activeFuel = available.key;
        this.recomputeFuelStations();
        this.renderTopControls();
      }
    }
    this.selectStation(station, true);
    this.map?.setPaused(false);
    this.map?.setView(station.lat, station.lng, 14.2, true);
  }

  private initTheme(): void {
    let saved = localStorage.getItem(STORAGE_THEME_KEY);
    if (!saved) {
      const legacy = localStorage.getItem(LEGACY_THEME_KEY);
      if (legacy === 'dark' || legacy === 'light') {
        saved = legacy;
        localStorage.setItem(STORAGE_THEME_KEY, legacy);
      }
    }
    if (saved === 'dark') {
      this.isDark = true;
    } else if (saved === 'light') {
      this.isDark = false;
    } else {
      this.isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
    this.applyThemeToDom();
  }

  private applyThemeToDom(): void {
    document.documentElement.classList.toggle('dark', this.isDark);
    const meta = document.getElementById('theme-color-meta');
    if (meta) {
      meta.setAttribute('content', this.isDark ? '#0e1514' : '#f4fbf9');
    }
  }

  private toggleTheme(): void {
    this.isDark = !this.isDark;
    localStorage.setItem(STORAGE_THEME_KEY, this.isDark ? 'dark' : 'light');
    this.applyThemeToDom();
    this.map?.setTheme(this.isDark);
    this.updateThemeButtons();
    this.renderTopControls();
  }

  private updateThemeButtons(): void {
    if (this.railThemeBtnEl) {
      this.railThemeBtnEl.innerHTML = iconSvg(this.isDark ? 'sun' : 'moon', 'h-5 w-5', 20);
      this.railThemeBtnEl.setAttribute(
        'aria-label',
        this.isDark ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro'
      );
      this.railThemeBtnEl.setAttribute(
        'title',
        this.isDark ? 'Modo claro' : 'Modo oscuro'
      );
    }
    this.renderMobileTopBar();
  }

  private initFuel(): void {
    const saved = localStorage.getItem(STORAGE_FUEL_KEY) as PrimaryFuelKey | null;
    if (saved && PRIMARY_FUELS.some((f) => f.key === saved)) {
      this.activeFuel = saved;
    }
  }

  private setFuel(fuel: PrimaryFuelKey): void {
    if (this.activeFuel === fuel) return;
    this.activeFuel = fuel;
    localStorage.setItem(STORAGE_FUEL_KEY, fuel);
    this.recomputeFuelStations();
    this.renderTopControls();
    this.renderDesktopPanelHeader();
    this.renderSheetContent();
    this.updatePageMetadata();
  }

  private selectProvince(province: Province, shouldLoad = true): void {
    this.activeProvince = province;
    localStorage.setItem(STORAGE_PROVINCE_KEY, province.id);
    this.showProvinceGate = false;
    this.selectedStation = null;
    this.searchQuery = '';
    this.renderProvinceGate();
    this.renderDesktopPanelHeader();
    this.renderTopControls();
    this.renderTabBars();
    this.updatePageMetadata();

    this.map?.setPaused(false);
    if (
      this.userLocation &&
      findNearestProvince(this.userLocation.lat, this.userLocation.lng).id === province.id
    ) {
      this.map?.setView(this.userLocation.lat, this.userLocation.lng, 12.2, true);
    } else {
      this.map?.setView(province.lat, province.lng, province.zoom, true);
    }

    if (shouldLoad) {
      this.loadActiveProvince();
    }
  }

  private async loadActiveProvince(): Promise<void> {
    if (!this.activeProvince) return;
    this.dataMode = 'loading';
    this.renderDesktopPanelHeader();
    this.renderTopControls();
    this.renderSheetContent();

    const result = await loadProvinceStations(this.activeProvince.id);
    this.dataMode = result.mode;
    this.ageMinutes = result.ageMinutes;
    this.allStations = result.stations;

    if (result.mode === 'online' || result.mode === 'offline-cache') {
      this.favorites = syncFavoritesWithStations(
        this.allStations,
        result.mode === 'online' ? 'online' : 'offline'
      );
    }

    this.recomputeFuelStations();
    this.renderDesktopPanelHeader();
    this.renderTopControls();
    this.renderSheetContent();
  }

  private async loadStaticBackup(): Promise<void> {
    if (!this.activeProvince) return;
    this.dataMode = 'loading';
    this.renderDesktopPanelHeader();
    this.renderTopControls();
    this.renderSheetContent();

    try {
      const result = await loadStaticBackupProvince(this.activeProvince.id);
      this.dataMode = result.mode;
      this.ageMinutes = null;
      this.allStations = result.stations;
      this.favorites = syncFavoritesWithStations(this.allStations, 'offline');
      this.recomputeFuelStations();
    } catch {
      this.dataMode = 'offline-empty';
    }

    this.renderDesktopPanelHeader();
    this.renderTopControls();
    this.renderSheetContent();
  }

  private recomputeFuelStations(): void {
    this.fuelStations = filterStationsByFuel(this.allStations, this.activeFuel);

    const prices = this.fuelStations
      .map((s) => s.prices[this.activeFuel])
      .sort((a, b) => a - b);
    if (prices.length > 0) {
      this.p30 = prices[Math.floor((prices.length - 1) * 0.28)];
      this.p75 = prices[Math.floor((prices.length - 1) * 0.78)];
    } else {
      this.p30 = this.p75 = 0;
    }

    const favIds = new Set(this.favorites.map((f) => f.id));
    this.map?.setData(
      this.fuelStations,
      this.activeFuel,
      this.selectedStation?.id || null,
      favIds
    );
  }

  private async triggerLocateUser(detectProvinceToo = false): Promise<void> {
    if (this.gpsLoading) return;
    this.gpsLoading = true;
    this.renderTopControls();
    if (this.showProvinceGate) {
      this.updateProvinceGpsButton();
    }

    try {
      const coords = await requestCurrentPosition(9000);
      this.userLocation = coords;
      this.map?.setUserLocation(coords);

      if (detectProvinceToo || !this.activeProvince) {
        const nearest = findNearestProvince(coords.lat, coords.lng);
        this.selectProvince(nearest, true);
        this.map?.setView(coords.lat, coords.lng, 12.8, true);
      } else {
        this.map?.setView(coords.lat, coords.lng, 13.2, true);
        this.renderSheetContent();
      }
    } catch {
      // Silencioso si el usuario deniega GPS
    } finally {
      this.gpsLoading = false;
      this.renderTopControls();
      if (this.showProvinceGate) {
        this.updateProvinceGpsButton();
      }
    }
  }

  private handleMapInteract(): void {
    if (window.innerWidth < 1024 && this.sheetSnap !== 'min') {
      this.setSheetSnap('min');
    }
  }

  private selectStation(station: Station, expandSheet = false): void {
    this.selectedStation = station;
    this.customTagDraft = getFavorite(station.id)?.tag || '';
    this.linkCopiedId = null;
    this.map?.setSelectedStation(station.id);

    if (expandSheet && window.innerWidth < 1024 && this.sheetSnap === 'min') {
      this.setSheetSnap('mid');
    }
    this.renderTabBars();
    this.renderSheetContent();
    this.updatePageMetadata();
  }

  private updatePageMetadata(): void {
    const fuelLabel =
      PRIMARY_FUELS.find((f) => f.key === this.activeFuel)?.label || 'Gasolina 95';

    let title = 'Combustible by XivIoT – Gasolineras baratas España';
    let description =
      'Encuentra las gasolineras más baratas de España hoy con Combustible by XivIoT: precios de Gasolina 95, Diésel A, 98 y GLP, previsión 7 días y Offline.';

    if (this.selectedStation) {
      const place = this.selectedStation.locality || this.selectedStation.municipality;
      const price = this.selectedStation.prices[this.activeFuel];
      const priceText = typeof price === 'number' ? ` (${formatPrice(price)})` : '';
      title = `${this.selectedStation.brand} en ${place}${priceText} – Combustible by XivIoT`;
      description = `Consulta el precio de ${fuelLabel} y todos los carburantes en ${this.selectedStation.brand}, ${this.selectedStation.address} (${place}) con Combustible by XivIoT.`;
    } else if (this.activeProvince) {
      title = `Combustible by XivIoT – Gasolineras baratas en ${this.activeProvince.name}`;
      description = `Compara precios oficiales de ${fuelLabel}, Diésel A, Gasolina 98 y GLP en ${this.activeProvince.name} con previsión a 7 días en Combustible by XivIoT.`;
    }

    document.title = title;

    const setMeta = (selector: string, content: string) => {
      const el = document.querySelector(selector);
      if (el) el.setAttribute('content', content);
    };

    setMeta('meta[name="title"]', title);
    setMeta('meta[name="description"]', description);
    setMeta('meta[property="og:title"]', title);
    setMeta('meta[property="og:description"]', description);
    setMeta('meta[property="og:url"]', CANONICAL_APP_URL);
    setMeta('meta[name="twitter:title"]', title);
    setMeta('meta[name="twitter:description"]', description);
    setMeta('meta[name="twitter:url"]', CANONICAL_APP_URL);

    const canonicalEl = document.querySelector('link[rel="canonical"]');
    if (canonicalEl) {
      canonicalEl.setAttribute('href', CANONICAL_APP_URL);
    }
  }

  private setSheetSnap(snap: SheetSnap): void {
    this.sheetSnap = snap;
    this.applySheetTransform();
  }

  private applySheetTransform(): void {
    if (!this.sheetEl) return;
    if (window.innerWidth >= 1024) {
      this.sheetEl.style.transform = '';
      return;
    }
    const map: Record<SheetSnap, string> = {
      min: 'translateY(calc(100% - 76px))',
      mid: 'translateY(42%)',
      full: 'translateY(0%)',
    };
    this.sheetEl.style.transform = map[this.sheetSnap];
  }

  private renderShell(): void {
    this.root.innerHTML = `
      <div class="relative flex h-[100dvh] w-full overflow-hidden bg-[var(--md-surface)] text-[var(--md-on-surface)]">
        <!-- Navigation Rail lateral M3 (solo Escritorio >= 1024px) -->
        <aside
          aria-label="Navegación principal"
          class="hidden lg:sticky lg:top-0 lg:flex lg:h-[100dvh] lg:w-[88px] lg:shrink-0 lg:flex-col lg:items-center lg:justify-between border-r border-[var(--md-outline-variant)]/45 bg-[var(--md-surface-container-low)] py-4"
        >
          <div class="flex flex-col items-center gap-3">
            <a
              href="./"
              aria-label="Combustible by XivIoT"
              title="Combustible by XivIoT"
              class="md-focus flex h-12 w-12 items-center justify-center overflow-hidden rounded-2xl md-transition hover:opacity-90"
            >
              ${brandLogoImg('h-12 w-12 object-cover', 48)}
            </a>
          </div>

          <nav id="tab-bar-desktop" aria-label="Secciones" class="flex w-full flex-col items-center gap-2"></nav>

          <div class="flex flex-col items-center gap-2">
            <button
              type="button"
              id="rail-theme-toggle"
              aria-label="${this.isDark ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro'}"
              title="${this.isDark ? 'Modo claro' : 'Modo oscuro'}"
              class="md-focus md-transition flex h-11 w-11 items-center justify-center rounded-full text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-on-surface)] active:scale-95"
            >
              ${iconSvg(this.isDark ? 'sun' : 'moon', 'h-5 w-5', 20)}
            </button>

            <a
              href="${KOFI_DONATION_URL}"
              target="_blank"
              rel="noopener noreferrer"
              data-action="kofi-footer-donate"
              aria-label="Donación en Ko-fi (se abre en una nueva pestaña)"
              title="Donación en Ko-fi"
              class="md-focus md-transition flex h-11 w-11 items-center justify-center rounded-full text-[var(--md-on-surface-variant)] hover:bg-[var(--md-primary-container)] hover:text-[var(--md-on-primary-container)] active:scale-95"
            >
              ${iconSvg('kofi', 'h-5 w-5', 20)}
            </a>

            <a
              href="${SUITE_HOME_URL}"
              aria-label="Volver a la Suite"
              title="Volver a la Suite"
              class="md-focus md-transition flex flex-col items-center justify-center gap-0.5 rounded-2xl px-2 py-1.5 text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-on-surface)]"
            >
              ${iconSvg('arrow-left', 'h-4 w-4', 16)}
              <span class="text-[11px] font-medium leading-none">Suite</span>
            </a>
          </div>
        </aside>

        <!-- Panel paralelo en Escritorio / Bottom Sheet deslizable en Móvil y Tablet -->
        <aside
          id="sheet-container"
          class="sheet-transition fixed inset-x-0 bottom-[calc(68px+env(safe-area-inset-bottom,0px))] z-30 mx-auto flex h-[calc(100dvh-236px)] w-full max-w-2xl flex-col rounded-t-[28px] border-t border-[var(--md-outline-variant)]/45 bg-[var(--md-surface-container-low)] md:px-1 lg:static lg:inset-auto lg:mx-0 lg:h-full lg:w-[400px] lg:max-w-none lg:shrink-0 lg:rounded-none lg:border-t-0 lg:border-r lg:bg-[var(--md-surface)] lg:px-0"
          style="transform: translateY(42%);"
        >
          <!-- Tirador táctil móvil/tablet -->
          <div id="sheet-drag-handle" class="flex cursor-grab select-none flex-col items-center pt-2.5 pb-2 active:cursor-grabbing lg:hidden">
            <div class="h-1 w-10 rounded-full bg-[var(--md-outline-variant)]"></div>
            <div class="mt-2.5 flex w-full items-center justify-between gap-2 px-5">
              <span id="sheet-header-title" class="truncate text-sm font-semibold text-[var(--md-on-surface)]">Explorar estaciones</span>
              <span id="sheet-header-meta" class="shrink-0 text-xs font-medium text-[var(--md-on-surface-variant)] tabular-nums"></span>
            </div>
          </div>

          <!-- Cabecera de panel en Escritorio -->
          <div class="hidden lg:flex items-center justify-between gap-3 border-b border-[var(--md-outline-variant)]/40 px-5 py-4">
            <div class="min-w-0">
              <h1 class="truncate text-base font-bold tracking-tight text-[var(--md-on-surface)]">
                Combustible by XivIoT
              </h1>
              <p id="desktop-panel-subtitle" class="mt-0.5 truncate text-xs text-[var(--md-on-surface-variant)]">
                Precios oficiales · Previsión 7 días
              </p>
            </div>
          </div>

          <!-- Contenido scrollable sin barra del sistema -->
          <div id="sheet-body" class="native-scroll flex-1 overflow-y-auto px-4 pb-6 pt-1 sm:px-6 lg:px-5 lg:pt-4"></div>

          <!-- Pie de página permanente en Escritorio -->
          <footer class="hidden lg:flex items-center justify-between gap-2 border-t border-[var(--md-outline-variant)]/40 bg-[var(--md-surface-container-low)] px-5 py-2">
            <span class="truncate text-[11px] font-medium text-[var(--md-on-surface-variant)]">
              Datos oficiales · MITECO
            </span>
            <a
              href="${KOFI_DONATION_URL}"
              target="_blank"
              rel="noopener noreferrer"
              data-action="kofi-footer-donate"
              aria-label="Donación en Ko-fi (se abre en una nueva pestaña)"
              class="md-focus md-transition inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-full border border-[var(--md-outline-variant)] bg-[var(--md-surface-container-lowest)] px-3.5 text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.98] whitespace-nowrap"
            >
              ${iconSvg('kofi', 'h-3.5 w-3.5', 14)}
              <span>Donación</span>
            </a>
          </footer>
        </aside>

        <!-- Área principal del mapa Canvas 2D -->
        <main class="relative h-full w-full flex-1 overflow-hidden">
          <canvas id="fuel-map-canvas" class="map-canvas block h-full w-full"></canvas>

          <!-- Top App Bar compacta (solo Móvil/Tablet < 1024px) -->
          <header
            id="mobile-top-bar"
            class="glass-bar pt-safe fixed inset-x-0 top-0 z-30 border-b border-[var(--md-outline-variant)]/35 lg:hidden"
          ></header>

          <!-- Controles flotantes de búsqueda rápida (provincia + carburante) sobre el mapa -->
          <div
            id="top-controls"
            class="pointer-events-none absolute inset-x-0 top-[calc(56px+env(safe-area-inset-top,0px))] z-20 lg:top-0"
          ></div>

          <!-- Controles accesibles de zoom (+/-) -->
          <div class="pointer-events-auto absolute right-3 top-[calc(182px+env(safe-area-inset-top,0px))] z-20 flex flex-col gap-2 lg:bottom-6 lg:right-5 lg:top-auto">
            <button
              type="button"
              id="map-zoom-in"
              aria-label="Acercar mapa"
              class="md-focus md-transition flex h-11 w-11 items-center justify-center rounded-full border border-[var(--md-outline-variant)]/55 bg-[var(--md-surface-container-low)]/92 text-[var(--md-on-surface)] backdrop-blur-md hover:bg-[var(--md-surface-container-high)] active:scale-95"
            >${iconSvg('plus', 'h-5 w-5', 20)}</button>
            <button
              type="button"
              id="map-zoom-out"
              aria-label="Alejar mapa"
              class="md-focus md-transition flex h-11 w-11 items-center justify-center rounded-full border border-[var(--md-outline-variant)]/55 bg-[var(--md-surface-container-low)]/92 text-[var(--md-on-surface)] backdrop-blur-md hover:bg-[var(--md-surface-container-high)] active:scale-95"
            >${iconSvg('minus', 'h-5 w-5', 20)}</button>
          </div>
        </main>

        <!-- Bottom Navigation Bar M3 fija en móvil/tablet -->
        <nav
          id="tab-bar-mobile"
          aria-label="Navegación principal"
          class="glass-bar pb-safe fixed inset-x-0 bottom-0 z-40 grid h-[calc(68px+env(safe-area-inset-bottom,0px))] grid-cols-3 items-center border-t border-[var(--md-outline-variant)]/45 lg:hidden"
        ></nav>

        <!-- Notificación flotante de donación Ko-fi -->
        <div id="kofi-donation-toast" class="hidden"></div>

        <!-- Selector de provincia (Bottom sheet en móvil / diálogo centrado en escritorio) -->
        <div id="province-gate" class="hidden"></div>

        <!-- Guía de instalación iOS Safari -->
        <div id="ios-install-modal" class="hidden"></div>

        <!-- Pantalla de carga inicial al recuperar provincia guardada -->
        <div id="boot-loading-overlay" class="hidden"></div>
      </div>
    `;

    this.mapCanvasEl = this.root.querySelector('#fuel-map-canvas');
    this.mobileTopBarEl = this.root.querySelector('#mobile-top-bar');
    this.topControlsEl = this.root.querySelector('#top-controls');
    this.sheetEl = this.root.querySelector('#sheet-container');
    this.sheetBodyEl = this.root.querySelector('#sheet-body');
    this.sheetHeaderTitleEl = this.root.querySelector('#sheet-header-title');
    this.sheetHeaderMetaEl = this.root.querySelector('#sheet-header-meta');
    this.railThemeBtnEl = this.root.querySelector('#rail-theme-toggle');
    this.desktopPanelSubtitleEl = this.root.querySelector('#desktop-panel-subtitle');
    this.provinceModalEl = this.root.querySelector('#province-gate');
    this.iosModalEl = this.root.querySelector('#ios-install-modal');
    this.bootOverlayEl = this.root.querySelector('#boot-loading-overlay');
    this.donationToastEl = this.root.querySelector('#kofi-donation-toast');

    this.applySheetTransform();
    this.renderBootOverlay();
    this.renderMobileTopBar();
    this.renderDesktopPanelHeader();
    this.renderTopControls();
    this.renderTabBars();
    this.renderSheetContent();
    this.renderDonationToast();
  }

  private renderDesktopPanelHeader(): void {
    if (!this.desktopPanelSubtitleEl) return;
    const fuelLabel =
      PRIMARY_FUELS.find((f) => f.key === this.activeFuel)?.label || 'Gasolina 95';
    if (!this.activeProvince) {
      this.desktopPanelSubtitleEl.textContent = 'Precios oficiales · Previsión 7 días';
      return;
    }
    const status = this.getShortStatusToken();
    this.desktopPanelSubtitleEl.textContent = `${this.activeProvince.name} · ${fuelLabel}${status ? ` · ${status}` : ''}`;
  }

  private renderMobileTopBar(): void {
    if (!this.mobileTopBarEl) return;
    this.mobileTopBarEl.innerHTML = `
      <div class="flex h-14 items-center justify-between gap-2 px-3 sm:px-5">
        <a
          href="./"
          aria-label="Combustible by XivIoT"
          class="md-focus flex min-w-0 items-center gap-2.5"
        >
          ${brandLogoImg('h-8 w-8 shrink-0 rounded-xl object-cover', 32)}
          <span class="truncate text-sm font-bold tracking-tight text-[var(--md-on-surface)]">
            Combustible
          </span>
        </a>

        <div class="flex shrink-0 items-center gap-1">
          <a
            href="${SUITE_HOME_URL}"
            aria-label="Volver a la Suite"
            class="md-focus md-transition inline-flex h-11 shrink-0 items-center gap-1 rounded-full px-3 text-xs font-semibold text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-on-surface)] whitespace-nowrap"
          >
            ${iconSvg('arrow-left', 'h-4 w-4', 16)}
            <span>Suite</span>
          </a>
          <button
            type="button"
            data-action="mobile-toggle-theme"
            aria-label="${this.isDark ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro'}"
            class="md-focus md-transition flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-on-surface)] active:scale-95"
          >
            ${iconSvg(this.isDark ? 'sun' : 'moon', 'h-5 w-5', 20)}
          </button>
        </div>
      </div>
    `;

    this.mobileTopBarEl
      .querySelector('[data-action="mobile-toggle-theme"]')
      ?.addEventListener('click', () => this.toggleTheme());
  }

  private renderBootOverlay(): void {
    if (!this.bootOverlayEl) return;
    if (!this.isBootstrapping) {
      this.bootOverlayEl.className = 'hidden';
      this.bootOverlayEl.innerHTML = '';
      return;
    }

    const subtitle = this.activeProvince
      ? `Cargando ${escapeHtml(this.activeProvince.name)}…`
      : 'Cargando estación…';

    this.bootOverlayEl.className =
      'fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-[var(--md-surface)]/95 backdrop-blur-md';
    this.bootOverlayEl.innerHTML = `
      <div class="flex h-20 w-20 items-center justify-center overflow-hidden rounded-[24px] border border-[var(--md-outline-variant)]/40">
        ${brandLogoImg('h-20 w-20 object-cover', 80)}
      </div>
      <div class="text-base font-bold tracking-tight text-[var(--md-on-surface)]">
        Combustible by XivIoT
      </div>
      <div class="flex items-center gap-2.5 text-sm font-medium text-[var(--md-on-surface-variant)]">
        <span class="h-4 w-4 animate-spin rounded-full border-2 border-[var(--md-primary)] border-t-transparent"></span>
        <span>${subtitle}</span>
      </div>
    `;
  }

  private bindShellEvents(): void {
    this.railThemeBtnEl?.addEventListener('click', () => this.toggleTheme());

    this.root.querySelector('#map-zoom-in')?.addEventListener('click', () => {
      this.map?.zoomIn();
    });
    this.root.querySelector('#map-zoom-out')?.addEventListener('click', () => {
      this.map?.zoomOut();
    });

    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (this.showIOSGuide) {
        this.showIOSGuide = false;
        this.renderIOSGuide();
      } else if (this.showProvinceGate && this.activeProvince) {
        this.showProvinceGate = false;
        this.renderProvinceGate();
      } else if (this.showDonationToast) {
        this.dismissDonationToast();
      }
    });

    const handle = this.root.querySelector('#sheet-drag-handle') as HTMLElement | null;
    if (handle && this.sheetEl) {
      let movedDuringTouch = false;

      handle.addEventListener(
        'touchstart',
        (e) => {
          if (window.innerWidth >= 1024) return;
          this.isDraggingSheet = true;
          movedDuringTouch = false;
          this.sheetDragStartY = e.touches[0].clientY;
          this.sheetDragCurrentDelta = 0;
          this.sheetEl?.classList.remove('sheet-transition');
        },
        { passive: true }
      );

      handle.addEventListener(
        'touchmove',
        (e) => {
          if (!this.isDraggingSheet || !this.sheetEl) return;
          const dy = e.touches[0].clientY - this.sheetDragStartY;
          if (Math.abs(dy) > 6) movedDuringTouch = true;
          this.sheetDragCurrentDelta = dy;

          const sheetH = this.sheetEl.getBoundingClientRect().height || window.innerHeight * 0.72;
          const basePx =
            this.sheetSnap === 'min'
              ? sheetH - 76
              : this.sheetSnap === 'mid'
                ? sheetH * 0.42
                : 0;
          const clampedPx = Math.max(0, Math.min(sheetH - 76, basePx + dy));
          this.sheetEl.style.transform = `translateY(${clampedPx}px)`;
        },
        { passive: true }
      );

      handle.addEventListener('touchend', () => {
        if (!this.isDraggingSheet || !this.sheetEl) return;
        this.isDraggingSheet = false;
        this.sheetEl.classList.add('sheet-transition');

        if (!movedDuringTouch) {
          this.skipNextHandleClick = true;
          setTimeout(() => {
            this.skipNextHandleClick = false;
          }, 350);
          const order: SheetSnap[] = ['min', 'mid', 'full'];
          const next = order[(order.indexOf(this.sheetSnap) + 1) % order.length];
          this.setSheetSnap(next);
          return;
        }

        const sheetH = this.sheetEl.getBoundingClientRect().height || window.innerHeight * 0.72;
        const basePx =
          this.sheetSnap === 'min'
            ? sheetH - 76
            : this.sheetSnap === 'mid'
              ? sheetH * 0.42
              : 0;
        const finalPx = basePx + this.sheetDragCurrentDelta;
        const ratio = finalPx / sheetH;

        if (ratio > 0.64) {
          this.setSheetSnap('min');
        } else if (ratio > 0.21) {
          this.setSheetSnap('mid');
        } else {
          this.setSheetSnap('full');
        }
      });

      handle.addEventListener('click', () => {
        if (window.innerWidth >= 1024 || this.skipNextHandleClick) return;
        const order: SheetSnap[] = ['min', 'mid', 'full'];
        const next = order[(order.indexOf(this.sheetSnap) + 1) % order.length];
        this.setSheetSnap(next);
      });
    }

    window.addEventListener('resize', () => {
      this.applySheetTransform();
    });
  }

  private getShortStatusToken(): string {
    if (!this.activeProvince) return '';
    if (this.dataMode === 'loading') return 'Cargando…';
    if (this.dataMode === 'online') return `${this.fuelStations.length} estaciones`;
    if (this.dataMode === 'offline-cache') return `Offline (${this.ageMinutes ?? 1} min)`;
    if (this.dataMode === 'offline-backup') return 'Respaldo Offline';
    return 'Sin conexión';
  }

  private renderTopControls(): void {
    if (!this.topControlsEl) return;

    const provLabel = this.activeProvince ? this.activeProvince.name : 'Elegir provincia';
    const showInstallBtn =
      !this.pwaState.isInstalled && (this.pwaState.canInstall || this.pwaState.isIOS);
    const statusInfo = this.getStatusBannerInfo();

    this.topControlsEl.innerHTML = `
      <div class="mx-auto flex w-full max-w-4xl flex-col gap-2 px-3 pt-2.5 sm:px-5 lg:pt-4">
        <!-- Fila 1: Selector de provincia y acciones rápidas -->
        <div class="flex items-center justify-between gap-2">
          <button
            type="button"
            data-action="open-province"
            class="md-focus md-transition pointer-events-auto flex h-11 max-w-[210px] items-center gap-1.5 rounded-full border border-[var(--md-outline-variant)]/60 bg-[var(--md-surface-container-low)]/94 px-4 text-xs font-semibold text-[var(--md-on-surface)] backdrop-blur-md hover:bg-[var(--md-surface-container-high)] active:scale-[0.98] sm:max-w-[260px] sm:text-sm"
          >
            ${iconSvg('map-pin', 'h-4 w-4 shrink-0 text-[var(--md-primary)]', 16)}
            <span class="truncate">${escapeHtml(provLabel)}</span>
            ${iconSvg('chevron-down', 'h-4 w-4 shrink-0 text-[var(--md-on-surface-variant)]', 16)}
          </button>

          <div class="pointer-events-auto flex items-center gap-2">
            <button
              type="button"
              data-action="locate"
              aria-label="Centrar en mi ubicación GPS"
              title="Mi ubicación GPS"
              class="md-focus md-transition flex h-11 w-11 shrink-0 items-center justify-center rounded-full border backdrop-blur-md active:scale-95 ${
                this.userLocation
                  ? 'border-[var(--md-primary)] bg-[var(--md-primary)] text-[var(--md-on-primary)] hover:opacity-92'
                  : 'border-[var(--md-outline-variant)]/60 bg-[var(--md-surface-container-low)]/94 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)]'
              }"
            >
              ${iconSvg('locate', `h-5 w-5 ${this.gpsLoading ? 'animate-spin' : ''}`, 20)}
            </button>

            ${
              showInstallBtn
                ? `<button
                    type="button"
                    data-action="install-pwa"
                    class="md-focus md-transition flex h-11 shrink-0 items-center gap-1.5 rounded-full bg-[var(--md-primary)] px-4 text-xs font-semibold text-[var(--md-on-primary)] hover:opacity-92 active:scale-95 whitespace-nowrap"
                  >
                    ${iconSvg('download', 'h-4 w-4', 16)}
                    <span class="hidden sm:inline">Instalar</span>
                  </button>`
                : ''
            }
          </div>
        </div>

        <!-- Selector segmentado M3 de carburante en 1 toque -->
        <div
          role="tablist"
          aria-label="Tipo de combustible"
          class="pointer-events-auto grid grid-cols-4 gap-1 rounded-full border border-[var(--md-outline-variant)]/55 bg-[var(--md-surface-container-low)]/94 p-1 backdrop-blur-md"
        >
          ${PRIMARY_FUELS.map((f) => {
            const active = f.key === this.activeFuel;
            return `
              <button
                type="button"
                role="tab"
                aria-selected="${active ? 'true' : 'false'}"
                data-fuel="${f.key}"
                class="md-focus md-transition min-h-[40px] rounded-full px-2 text-center text-xs font-semibold whitespace-nowrap sm:text-sm ${
                  active
                    ? 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]'
                    : 'text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-on-surface)]'
                }"
              >
                ${f.label}
              </button>
            `;
          }).join('')}
        </div>

        <!-- Estado Online / Offline accesible (icono + texto) -->
        ${
          statusInfo
            ? `<div class="pointer-events-auto inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 self-start rounded-full border px-3 py-1.5 text-xs font-medium backdrop-blur-md ${statusInfo.cls}">
                ${iconSvg(statusInfo.icon, 'h-3.5 w-3.5 shrink-0', 14)}
                <span class="truncate">${statusInfo.text}</span>
                ${
                  this.dataMode === 'offline-empty' || this.dataMode === 'offline-cache'
                    ? `<button type="button" data-action="retry-online" class="md-focus px-1 font-semibold underline underline-offset-2 whitespace-nowrap">Reintentar</button>`
                    : ''
                }
                ${
                  this.dataMode === 'offline-empty'
                    ? `<button type="button" data-action="load-backup" class="md-focus px-1 font-semibold underline underline-offset-2 whitespace-nowrap">Ver respaldo</button>`
                    : ''
                }
              </div>`
            : ''
        }
      </div>
    `;

    this.topControlsEl
      .querySelector('[data-action="open-province"]')
      ?.addEventListener('click', () => {
        this.showProvinceGate = true;
        this.provinceSearchQuery = '';
        this.renderProvinceGate();
      });

    this.topControlsEl
      .querySelector('[data-action="locate"]')
      ?.addEventListener('click', () => this.triggerLocateUser(false));

    this.topControlsEl
      .querySelector('[data-action="install-pwa"]')
      ?.addEventListener('click', () => this.handleInstallClick());

    this.topControlsEl
      .querySelector('[data-action="retry-online"]')
      ?.addEventListener('click', () => this.loadActiveProvince());

    this.topControlsEl
      .querySelector('[data-action="load-backup"]')
      ?.addEventListener('click', () => this.loadStaticBackup());

    this.topControlsEl.querySelectorAll('[data-fuel]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-fuel') as PrimaryFuelKey | null;
        if (key) this.setFuel(key);
      });
    });
  }

  private getStatusBannerInfo(): {
    text: string;
    icon: 'check' | 'warning' | 'refresh';
    cls: string;
  } | null {
    if (!this.activeProvince) return null;
    if (this.dataMode === 'loading') {
      return {
        text: 'Actualizando precios…',
        icon: 'refresh',
        cls: 'border-[var(--md-outline-variant)]/55 bg-[var(--md-surface-container-low)]/92 text-[var(--md-on-surface-variant)]',
      };
    }
    if (this.dataMode === 'online') {
      return {
        text: `Online · ${this.fuelStations.length} estaciones`,
        icon: 'check',
        cls: 'border-[var(--md-success)]/30 bg-[var(--md-success-container)]/92 text-[var(--md-on-success-container)]',
      };
    }
    if (this.dataMode === 'offline-cache') {
      const mins = this.ageMinutes ?? 1;
      return {
        text: `Offline · Hace ${mins} min`,
        icon: 'warning',
        cls: 'border-[var(--md-warning)]/35 bg-[var(--md-warning-container)]/94 text-[var(--md-on-warning-container)]',
      };
    }
    if (this.dataMode === 'offline-backup') {
      return {
        text: `Offline · Respaldo (${this.fuelStations.length})`,
        icon: 'warning',
        cls: 'border-[var(--md-warning)]/35 bg-[var(--md-warning-container)]/94 text-[var(--md-on-warning-container)]',
      };
    }
    return {
      text: 'Offline · Sin conexión',
      icon: 'warning',
      cls: 'border-[var(--md-error)]/35 bg-[var(--md-error-container)]/94 text-[var(--md-on-error-container)]',
    };
  }

  private async handleInstallClick(): Promise<void> {
    if (this.pwaState.canInstall && this.pwaPromptFn) {
      await this.pwaPromptFn();
      return;
    }
    if (this.pwaState.isIOS) {
      this.showIOSGuide = true;
      this.renderIOSGuide();
    }
  }

  private renderIOSGuide(): void {
    if (!this.iosModalEl) return;
    if (!this.showIOSGuide) {
      this.iosModalEl.className = 'hidden';
      this.iosModalEl.innerHTML = '';
      return;
    }
    this.iosModalEl.className =
      'fixed inset-0 z-50 flex items-end justify-center bg-[var(--md-scrim)] backdrop-blur-sm sm:items-center sm:p-4';
    this.iosModalEl.innerHTML = `
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="ios-guide-title"
        class="md-sheet-in w-full max-w-md rounded-t-[28px] border border-[var(--md-outline-variant)]/45 bg-[var(--md-surface-container-low)] p-6 pb-[calc(24px+env(safe-area-inset-bottom,0px))] sm:rounded-[28px] sm:pb-6"
      >
        <div class="mx-auto mb-4 h-1 w-10 rounded-full bg-[var(--md-outline-variant)] sm:hidden"></div>
        <div class="flex items-start justify-between gap-3">
          <h2 id="ios-guide-title" class="text-lg font-bold tracking-tight text-[var(--md-on-surface)]">
            Instalar Combustible by XivIoT
          </h2>
          <button
            type="button"
            id="close-ios-guide-x"
            aria-label="Cerrar guía"
            class="md-focus md-transition -mr-2 -mt-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)]"
          >
            ${iconSvg('x', 'h-5 w-5', 20)}
          </button>
        </div>
        <p class="mt-2 text-sm leading-relaxed text-[var(--md-on-surface-variant)]">
          1. Pulsa el botón <strong class="text-[var(--md-on-surface)]">Compartir</strong> en Safari.<br/>
          2. Desliza y selecciona <strong class="text-[var(--md-on-surface)]">Añadir a pantalla de inicio</strong>.
        </p>
        <button
          type="button"
          id="close-ios-guide"
          class="md-focus md-transition mt-5 min-h-[46px] w-full rounded-full bg-[var(--md-primary)] px-5 text-sm font-semibold text-[var(--md-on-primary)] hover:opacity-92 active:scale-[0.98]"
        >
          Entendido
        </button>
      </div>
    `;
    const close = () => {
      this.showIOSGuide = false;
      this.renderIOSGuide();
    };
    this.iosModalEl.addEventListener('click', (e) => {
      if (e.target === this.iosModalEl) close();
    });
    this.iosModalEl.querySelector('#close-ios-guide')?.addEventListener('click', close);
    this.iosModalEl.querySelector('#close-ios-guide-x')?.addEventListener('click', close);
  }

  private initDonationScheduler(): void {
    this.scheduleDonationPrompt(DONATION_INITIAL_DELAY_MS);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      if (this.showDonationToast || this.nextDonationPromptAt <= 0) return;

      const remaining = this.nextDonationPromptAt - Date.now();
      if (remaining <= 0) {
        this.openDonationToast();
      } else {
        this.scheduleDonationTimerOnly(remaining);
      }
    });
  }

  private scheduleDonationPrompt(delayMs: number): void {
    this.nextDonationPromptAt = Date.now() + delayMs;
    this.scheduleDonationTimerOnly(delayMs);
  }

  private scheduleDonationTimerOnly(delayMs: number): void {
    if (this.donationTimerId !== null) {
      window.clearTimeout(this.donationTimerId);
      this.donationTimerId = null;
    }
    this.donationTimerId = window.setTimeout(() => {
      this.donationTimerId = null;
      if (document.visibilityState === 'visible') {
        this.openDonationToast();
      }
    }, Math.max(0, delayMs));
  }

  private openDonationToast(): void {
    if (this.donationTimerId !== null) {
      window.clearTimeout(this.donationTimerId);
      this.donationTimerId = null;
    }
    this.nextDonationPromptAt = 0;
    this.showDonationToast = true;
    this.renderDonationToast();
  }

  private dismissDonationToast(): void {
    this.showDonationToast = false;
    this.renderDonationToast();
    this.scheduleDonationPrompt(DONATION_REPEAT_DELAY_MS);
  }

  private renderDonationToast(): void {
    if (!this.donationToastEl) return;
    if (!this.showDonationToast) {
      this.donationToastEl.className = 'hidden';
      this.donationToastEl.innerHTML = '';
      return;
    }

    this.donationToastEl.className =
      'pointer-events-none fixed inset-x-3 bottom-[calc(78px+env(safe-area-inset-bottom,0px))] z-[45] mx-auto max-w-sm lg:inset-x-auto lg:bottom-6 lg:right-20 lg:mx-0 lg:w-[360px]';
    this.donationToastEl.innerHTML = `
      <div
        role="region"
        aria-label="Apoya Combustible by XivIoT"
        class="md-sheet-in pointer-events-auto rounded-[24px] border border-[var(--md-outline-variant)]/55 bg-[var(--md-surface-container-low)]/96 p-4 backdrop-blur-xl"
      >
        <div class="flex items-start gap-3">
          <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]">
            ${iconSvg('kofi', 'h-5 w-5', 20)}
          </div>
          <div class="min-w-0 flex-1">
            <p class="text-sm font-bold tracking-tight text-[var(--md-on-surface)]">
              Apoya Combustible by XivIoT
            </p>
            <p class="mt-1 text-xs leading-relaxed text-[var(--md-on-surface-variant)]">
              ¿Te ayuda a ahorrar en cada repostaje? Invítanos a un café para mantenerlo gratis y sin anuncios.
            </p>
          </div>
          <button
            type="button"
            id="kofi-toast-close"
            aria-label="Cerrar aviso de donación"
            class="md-focus md-transition -mr-2 -mt-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-on-surface)] active:scale-95"
          >
            ${iconSvg('x', 'h-4 w-4', 16)}
          </button>
        </div>

        <div class="mt-3.5 flex items-center gap-2">
          <a
            id="kofi-toast-donate"
            href="${KOFI_DONATION_URL}"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Donación en Ko-fi (se abre en una nueva pestaña)"
            class="md-focus md-transition flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-full bg-[var(--md-primary)] px-4 text-xs font-semibold text-[var(--md-on-primary)] hover:opacity-92 active:scale-[0.98]"
          >
            ${iconSvg('kofi', 'h-4 w-4', 16)}
            <span>Donación</span>
          </a>
          <button
            type="button"
            id="kofi-toast-later"
            class="md-focus md-transition flex min-h-[44px] items-center justify-center rounded-full border border-[var(--md-outline-variant)] bg-[var(--md-surface-container)] px-4 text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)]"
          >
            Ahora no
          </button>
        </div>
      </div>
    `;

    this.donationToastEl
      .querySelector('#kofi-toast-close')
      ?.addEventListener('click', () => this.dismissDonationToast());

    this.donationToastEl
      .querySelector('#kofi-toast-later')
      ?.addEventListener('click', () => this.dismissDonationToast());

    this.donationToastEl
      .querySelector('#kofi-toast-donate')
      ?.addEventListener('click', () => this.dismissDonationToast());
  }

  private renderSheetFooter(): string {
    return `
      <footer class="mt-5 flex flex-col items-center justify-between gap-2.5 border-t border-[var(--md-outline-variant)]/40 pt-4 pb-2 text-center lg:hidden">
        <span class="text-[11px] font-medium text-[var(--md-on-surface-variant)]">
          Combustible by XivIoT · Datos oficiales MITECO
        </span>
        <a
          href="${KOFI_DONATION_URL}"
          target="_blank"
          rel="noopener noreferrer"
          data-action="kofi-footer-donate"
          aria-label="Donación en Ko-fi (se abre en una nueva pestaña)"
          class="md-focus md-transition inline-flex min-h-[44px] items-center justify-center gap-2 rounded-full border border-[var(--md-outline-variant)] bg-[var(--md-surface-container)] px-5 text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.98]"
        >
          ${iconSvg('kofi', 'h-4 w-4', 16)}
          <span>Donación</span>
        </a>
      </footer>
    `;
  }

  private renderTabBars(): void {
    const tabs: Array<{ id: TabId; label: string; icon: 'compass' | 'award' | 'star' }> = [
      { id: 'explore', label: 'Explorar', icon: 'compass' },
      { id: 'cheap', label: 'Baratas', icon: 'award' },
      { id: 'favorites', label: 'Favoritas', icon: 'star' },
    ];

    const renderTabMarkup = (isRail: boolean) =>
      tabs
        .map((t) => {
          const active = this.activeTab === t.id && !this.selectedStation;
          return `
            <button
              type="button"
              data-tab="${t.id}"
              aria-current="${active ? 'page' : 'false'}"
              class="md-focus md-transition group flex ${
                isRail ? 'w-full py-1.5' : 'min-h-[56px] px-2'
              } flex-col items-center justify-center gap-1"
            >
              <span class="md-transition flex h-8 ${
                isRail ? 'w-14' : 'w-16'
              } items-center justify-center rounded-full ${
                active
                  ? 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]'
                  : 'text-[var(--md-on-surface-variant)] group-hover:bg-[var(--md-surface-container-high)] group-hover:text-[var(--md-on-surface)]'
              }">
                ${iconSvg(t.id === 'favorites' && active ? 'star-filled' : t.icon, 'h-5 w-5', 20)}
              </span>
              <span class="text-[11px] leading-none whitespace-nowrap ${
                active
                  ? 'font-semibold text-[var(--md-on-surface)]'
                  : 'font-medium text-[var(--md-on-surface-variant)]'
              }">${t.label}</span>
            </button>
          `;
        })
        .join('');

    const configs: Array<{ selector: string; isRail: boolean }> = [
      { selector: '#tab-bar-mobile', isRail: false },
      { selector: '#tab-bar-desktop', isRail: true },
    ];

    configs.forEach(({ selector, isRail }) => {
      const nav = this.root.querySelector(selector);
      if (!nav) return;
      nav.innerHTML = renderTabMarkup(isRail);
      nav.querySelectorAll('[data-tab]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.getAttribute('data-tab') as TabId | null;
          if (!id) return;
          this.activeTab = id;
          this.selectedStation = null;
          this.map?.setSelectedStation(null);
          if (window.innerWidth < 1024 && this.sheetSnap === 'min') {
            this.setSheetSnap('mid');
          }
          this.renderTabBars();
          this.renderSheetContent();
        });
      });
    });
  }

  private renderProvinceGate(): void {
    if (!this.provinceModalEl) return;
    if (!this.showProvinceGate) {
      this.provinceModalEl.className = 'hidden';
      this.provinceModalEl.innerHTML = '';
      return;
    }

    const canDismiss = Boolean(this.activeProvince);

    this.provinceModalEl.className =
      'fixed inset-0 z-50 flex items-end justify-center bg-[var(--md-scrim)] backdrop-blur-sm sm:items-center sm:p-6';
    this.provinceModalEl.innerHTML = `
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="province-gate-title"
        class="md-sheet-in flex h-[88dvh] w-full max-w-3xl flex-col rounded-t-[28px] border border-[var(--md-outline-variant)]/45 bg-[var(--md-surface)] px-4 pt-3 pb-[calc(16px+env(safe-area-inset-bottom,0px))] sm:h-[80dvh] sm:rounded-[28px] sm:p-6"
      >
        <div class="mx-auto mb-3 h-1 w-10 rounded-full bg-[var(--md-outline-variant)] sm:hidden"></div>

        <header class="flex items-center justify-between gap-3">
          <div class="inline-flex min-w-0 items-center gap-3">
            ${brandLogoImg('h-11 w-11 shrink-0 rounded-2xl object-cover', 44)}
            <div class="min-w-0">
              <h2 id="province-gate-title" class="truncate text-base font-bold tracking-tight text-[var(--md-on-surface)] sm:text-lg">
                Elige tu provincia
              </h2>
              <p class="truncate text-xs text-[var(--md-on-surface-variant)]">
                Combustible by XivIoT · 52 provincias
              </p>
            </div>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <a
              href="${SUITE_HOME_URL}"
              aria-label="Volver a la Suite"
              class="md-focus md-transition inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-full border border-[var(--md-outline-variant)] bg-[var(--md-surface-container-low)] px-3.5 text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] whitespace-nowrap"
            >
              ${iconSvg('arrow-left', 'h-4 w-4', 16)}
              <span class="hidden sm:inline">Volver a la Suite</span>
              <span class="sm:hidden">Suite</span>
            </a>
            ${
              canDismiss
                ? `<button
                    type="button"
                    id="close-province-gate"
                    aria-label="Cerrar selector"
                    class="md-focus md-transition flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-[var(--md-outline-variant)] bg-[var(--md-surface-container-low)] text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)]"
                  >
                    ${iconSvg('x', 'h-5 w-5', 20)}
                  </button>`
                : ''
            }
          </div>
        </header>

        <div class="mt-4 flex flex-col gap-2.5 sm:flex-row">
          <div class="relative flex-1">
            <span class="pointer-events-none absolute inset-y-0 left-4 flex items-center text-[var(--md-on-surface-variant)]">
              ${iconSvg('search', 'h-4 w-4', 16)}
            </span>
            <input
              id="province-search-input"
              type="search"
              value="${escapeHtml(this.provinceSearchQuery)}"
              placeholder="Buscar provincia (Madrid, Valencia, Sevilla…)"
              class="md-focus min-h-[48px] w-full rounded-full border border-[var(--md-outline-variant)]/70 bg-[var(--md-surface-container-low)] pl-11 pr-4 text-sm text-[var(--md-on-surface)] placeholder:text-[var(--md-on-surface-variant)]/80 focus:border-[var(--md-primary)] focus:bg-[var(--md-surface-container-lowest)]"
            />
          </div>

          <button
            type="button"
            id="detect-province-gps"
            class="md-focus md-transition flex min-h-[48px] shrink-0 items-center justify-center gap-2 rounded-full bg-[var(--md-primary)] px-5 text-sm font-semibold text-[var(--md-on-primary)] hover:opacity-92 active:scale-[0.98] whitespace-nowrap"
          >
            ${iconSvg('locate', `h-4 w-4 ${this.gpsLoading ? 'animate-spin' : ''}`, 16)}
            <span>${this.gpsLoading ? 'Localizando…' : 'Detectar por GPS'}</span>
          </button>
        </div>

        <div id="province-list-container" class="native-scroll mt-4 flex-1 overflow-y-auto pb-2"></div>
      </div>
    `;

    this.renderProvinceListOnly();

    if (canDismiss) {
      this.provinceModalEl.addEventListener('click', (e) => {
        if (e.target === this.provinceModalEl) {
          this.showProvinceGate = false;
          this.renderProvinceGate();
        }
      });
    }

    this.provinceModalEl
      .querySelector('#close-province-gate')
      ?.addEventListener('click', () => {
        this.showProvinceGate = false;
        this.renderProvinceGate();
      });

    const input = this.provinceModalEl.querySelector('#province-search-input') as HTMLInputElement | null;
    input?.addEventListener('input', (e) => {
      this.provinceSearchQuery = (e.target as HTMLInputElement).value;
      this.renderProvinceListOnly();
    });

    this.provinceModalEl
      .querySelector('#detect-province-gps')
      ?.addEventListener('click', () => this.triggerLocateUser(true));
  }

  private updateProvinceGpsButton(): void {
    const btn = this.provinceModalEl?.querySelector('#detect-province-gps');
    if (!btn) return;
    btn.innerHTML = `
      ${iconSvg('locate', `h-4 w-4 ${this.gpsLoading ? 'animate-spin' : ''}`, 16)}
      <span>${this.gpsLoading ? 'Localizando…' : 'Detectar por GPS'}</span>
    `;
  }

  private renderProvinceListOnly(): void {
    const container = this.provinceModalEl?.querySelector('#province-list-container');
    if (!container) return;

    const q = this.provinceSearchQuery.trim().toLowerCase();
    const filtered = PROVINCES.filter(
      (p) => p.name.toLowerCase().includes(q) || p.ccaa.toLowerCase().includes(q)
    );

    container.innerHTML = `
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
        ${filtered
          .map((p) => {
            const isSelected = this.activeProvince?.id === p.id;
            return `
              <button
                type="button"
                data-province-id="${p.id}"
                class="md-focus md-transition flex min-h-[56px] items-center justify-between rounded-2xl border px-4 py-2.5 text-left active:scale-[0.99] ${
                  isSelected
                    ? 'border-[var(--md-primary)] bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]'
                    : 'border-[var(--md-outline-variant)]/45 bg-[var(--md-surface-container-low)] text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)]'
                }"
              >
                <div class="min-w-0">
                  <div class="truncate text-sm font-semibold">${escapeHtml(p.name)}</div>
                  <div class="truncate text-xs ${
                    isSelected
                      ? 'text-[var(--md-on-primary-container)]/80'
                      : 'text-[var(--md-on-surface-variant)]'
                  }">${escapeHtml(p.ccaa)}</div>
                </div>
                ${iconSvg(
                  'chevron-right',
                  `h-4 w-4 shrink-0 ${
                    isSelected
                      ? 'text-[var(--md-on-primary-container)]'
                      : 'text-[var(--md-on-surface-variant)]'
                  }`,
                  16
                )}
              </button>
            `;
          })
          .join('')}
      </div>
      ${
        filtered.length === 0
          ? `<p class="py-10 text-center text-sm text-[var(--md-on-surface-variant)]">No se encontraron provincias con "${escapeHtml(this.provinceSearchQuery)}".</p>`
          : ''
      }
    `;

    container.querySelectorAll('[data-province-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-province-id');
        const prov = getProvinceById(id);
        if (prov) this.selectProvince(prov, true);
      });
    });
  }

  private getPriceTextColorClass(price: number): string {
    if (!price || this.p30 === 0) return 'text-[var(--md-on-surface)]';
    if (price <= this.p30) return 'text-[var(--md-primary)]';
    if (price <= this.p75) return 'text-[var(--md-on-surface)]';
    return 'text-[var(--md-on-surface-variant)]';
  }

  private updateMobileSheetHeader(title: string, meta: string): void {
    if (this.sheetHeaderTitleEl) this.sheetHeaderTitleEl.textContent = title;
    if (this.sheetHeaderMetaEl) this.sheetHeaderMetaEl.textContent = meta;
  }

  private renderSheetContent(): void {
    if (!this.sheetBodyEl) return;

    if (!this.activeProvince) {
      this.updateMobileSheetHeader('Selecciona una provincia', '');
      this.sheetBodyEl.innerHTML = `
        <div class="rounded-[24px] bg-[var(--md-surface-container)] p-6 text-center">
          <p class="text-sm text-[var(--md-on-surface-variant)]">
            Elige una provincia para empezar a consultar precios oficiales.
          </p>
          <button
            type="button"
            id="empty-select-province"
            class="md-focus md-transition mt-4 min-h-[44px] rounded-full bg-[var(--md-primary)] px-6 text-sm font-semibold text-[var(--md-on-primary)] hover:opacity-92"
          >
            Elegir provincia
          </button>
        </div>
      `;
      this.sheetBodyEl
        .querySelector('#empty-select-province')
        ?.addEventListener('click', () => {
          this.showProvinceGate = true;
          this.renderProvinceGate();
        });
      return;
    }

    if (this.selectedStation) {
      this.renderStationDetail(this.selectedStation);
      return;
    }

    if (this.activeTab === 'explore') {
      this.renderExploreTab();
    } else if (this.activeTab === 'cheap') {
      this.renderCheapTab();
    } else {
      this.renderFavoritesTab();
    }
  }

  private renderOfflineBannerIfNeeded(): string {
    if (this.dataMode !== 'offline-empty') return '';
    return `
      <div class="mt-3 rounded-2xl border border-[var(--md-warning)]/35 bg-[var(--md-warning-container)] p-4 text-[var(--md-on-warning-container)]">
        <div class="flex items-center gap-2 text-sm font-semibold">
          ${iconSvg('warning', 'h-4 w-4 shrink-0', 16)}
          <span>Offline · Sin conexión</span>
        </div>
        <p class="mt-1 text-xs leading-relaxed opacity-90">
          No hay conexión Online ni precios consultados en los últimos 10 minutos para esta provincia.
        </p>
        <div class="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            data-action="sheet-retry"
            class="md-focus md-transition min-h-[44px] rounded-full bg-[var(--md-primary)] px-4 text-xs font-semibold text-[var(--md-on-primary)] hover:opacity-92"
          >
            Reintentar Online
          </button>
          <button
            type="button"
            data-action="sheet-backup"
            class="md-focus md-transition min-h-[44px] rounded-full border border-[var(--md-outline-variant)] bg-[var(--md-surface-container-lowest)] px-4 text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)]"
          >
            Ver respaldo Offline
          </button>
        </div>
      </div>
    `;
  }

  private renderExploreTab(): void {
    if (!this.sheetBodyEl) return;
    const fuelLabel =
      PRIMARY_FUELS.find((f) => f.key === this.activeFuel)?.label || 'Gasolina 95';

    this.updateMobileSheetHeader(
      this.userLocation ? 'Cercanas · Explorar' : 'Explorar provincia',
      `${fuelLabel} · ${this.fuelStations.length}`
    );

    this.sheetBodyEl.innerHTML = `
      <div class="space-y-3">
        <div class="relative">
          <span class="pointer-events-none absolute inset-y-0 left-4 flex items-center text-[var(--md-on-surface-variant)]">
            ${iconSvg('search', 'h-4 w-4', 16)}
          </span>
          <input
            id="station-search-input"
            type="search"
            value="${escapeHtml(this.searchQuery)}"
            placeholder="Buscar municipio, calle o marca…"
            class="md-focus min-h-[46px] w-full rounded-full border border-[var(--md-outline-variant)]/55 bg-[var(--md-surface-container)] pl-11 pr-4 text-sm text-[var(--md-on-surface)] placeholder:text-[var(--md-on-surface-variant)]/80 focus:border-[var(--md-primary)] focus:bg-[var(--md-surface-container-lowest)]"
          />
        </div>

        ${
          this.userLocation
            ? `<div class="grid grid-cols-2 gap-1 rounded-full bg-[var(--md-surface-container)] p-1">
                <button
                  type="button"
                  data-sort="cheapest-near"
                  class="md-focus md-transition min-h-[40px] rounded-full px-3 text-xs font-semibold whitespace-nowrap ${
                    this.sortMode === 'cheapest-near'
                      ? 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]'
                      : 'text-[var(--md-on-surface-variant)] hover:text-[var(--md-on-surface)]'
                  }"
                >
                  Más baratas cerca
                </button>
                <button
                  type="button"
                  data-sort="nearest"
                  class="md-focus md-transition min-h-[40px] rounded-full px-3 text-xs font-semibold whitespace-nowrap ${
                    this.sortMode === 'nearest'
                      ? 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]'
                      : 'text-[var(--md-on-surface-variant)] hover:text-[var(--md-on-surface)]'
                  }"
                >
                  Más cercanas
                </button>
              </div>`
            : `<button
                type="button"
                data-action="ask-gps"
                class="md-focus md-transition flex min-h-[44px] w-full items-center justify-center gap-2 rounded-full border border-[var(--md-outline-variant)]/60 bg-[var(--md-surface-container-low)] px-4 text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] lg:bg-[var(--md-surface-container)]"
              >
                ${iconSvg('locate', 'h-4 w-4 text-[var(--md-primary)]', 16)}
                <span>Activar GPS para ver distancia y tiempo</span>
              </button>`
        }

        <div id="explore-list-container"></div>
      </div>
    `;

    this.renderExploreListOnly();

    const searchEl = this.sheetBodyEl.querySelector('#station-search-input') as HTMLInputElement | null;
    searchEl?.addEventListener('input', (e) => {
      this.searchQuery = (e.target as HTMLInputElement).value;
      this.renderExploreListOnly();
    });

    this.sheetBodyEl.querySelectorAll('[data-sort]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-sort') as SortMode | null;
        if (mode) {
          this.sortMode = mode;
          this.renderExploreTab();
        }
      });
    });

    this.sheetBodyEl
      .querySelector('[data-action="ask-gps"]')
      ?.addEventListener('click', () => this.triggerLocateUser(false));
  }

  private renderExploreListOnly(): void {
    const container = this.sheetBodyEl?.querySelector('#explore-list-container');
    if (!container) return;

    const fuelLabel =
      PRIMARY_FUELS.find((f) => f.key === this.activeFuel)?.label || 'Gasolina 95';

    const q = this.searchQuery.trim().toLowerCase();
    const list = this.fuelStations.filter((s) => {
      if (!q) return true;
      return (
        s.brand.toLowerCase().includes(q) ||
        s.municipality.toLowerCase().includes(q) ||
        s.locality.toLowerCase().includes(q) ||
        s.address.toLowerCase().includes(q)
      );
    });

    const withDist = list.map((s) => ({
      station: s,
      price: s.prices[this.activeFuel],
      distKm: this.userLocation
        ? haversineKm(this.userLocation.lat, this.userLocation.lng, s.lat, s.lng)
        : null,
    }));

    if (this.userLocation) {
      if (this.sortMode === 'nearest') {
        withDist.sort((a, b) => (a.distKm ?? 9999) - (b.distKm ?? 9999));
      } else {
        withDist.sort((a, b) => {
          const aNear = (a.distKm ?? 9999) <= 12;
          const bNear = (b.distKm ?? 9999) <= 12;
          if (aNear !== bNear) return aNear ? -1 : 1;
          if (a.price !== b.price) return a.price - b.price;
          return (a.distKm ?? 9999) - (b.distKm ?? 9999);
        });
      }
    } else {
      withDist.sort((a, b) => a.price - b.price);
    }

    const visibleItems = withDist.slice(0, 60);

    container.innerHTML = `
      ${this.renderOfflineBannerIfNeeded()}
      ${
        this.dataMode === 'loading'
          ? `<div class="py-10 text-center text-sm text-[var(--md-on-surface-variant)]">Cargando gasolineras…</div>`
          : visibleItems.length === 0 && this.dataMode !== 'offline-empty'
            ? `<div class="py-10 text-center text-sm text-[var(--md-on-surface-variant)]">No hay estaciones disponibles con ${fuelLabel} para esta búsqueda.</div>`
            : `<div class="divide-y divide-[var(--md-outline-variant)]/35">
                ${visibleItems
                  .map((item) => {
                    const st = item.station;
                    const isFav = Boolean(getFavorite(st.id));
                    const distMeta =
                      item.distKm !== null
                        ? `${formatDistance(item.distKm)} · ~${estimateDriveMinutes(item.distKm)} min`
                        : escapeHtml(st.municipality || st.locality);
                    return `
                      <button
                        type="button"
                        data-station-id="${escapeHtml(st.id)}"
                        class="md-focus md-transition flex min-h-[68px] w-full items-center justify-between gap-3 rounded-xl px-2 py-3 text-left hover:bg-[var(--md-surface-container-high)]/70 active:bg-[var(--md-surface-container-highest)]"
                      >
                        <div class="min-w-0 flex-1">
                          <div class="flex items-center gap-1.5">
                            <span class="truncate text-sm font-semibold text-[var(--md-on-surface)]">${escapeHtml(st.brand)}</span>
                            ${isFav ? `<span class="shrink-0 text-[var(--md-primary)]">${iconSvg('star-filled', 'h-3.5 w-3.5', 14)}</span>` : ''}
                          </div>
                          <p class="mt-0.5 truncate text-xs text-[var(--md-on-surface-variant)]">
                            ${escapeHtml(st.address)} · ${escapeHtml(st.locality || st.municipality)}
                          </p>
                          <p class="mt-0.5 text-xs font-medium text-[var(--md-secondary)] tabular-nums">
                            ${distMeta}
                          </p>
                        </div>
                        <div class="shrink-0 text-right">
                          <span class="font-mono-num text-base font-bold ${this.getPriceTextColorClass(item.price)}">
                            ${formatPrice(item.price)}
                          </span>
                          <div class="text-[11px] text-[var(--md-on-surface-variant)]">por litro</div>
                        </div>
                      </button>
                    `;
                  })
                  .join('')}
              </div>`
      }
      ${this.renderSheetFooter()}
    `;

    this.bindStationListActions();
  }

  private renderCheapTab(): void {
    if (!this.sheetBodyEl) return;
    const fuelLabel =
      PRIMARY_FUELS.find((f) => f.key === this.activeFuel)?.label || 'Gasolina 95';

    const sorted = [...this.fuelStations].sort(
      (a, b) => a.prices[this.activeFuel] - b.prices[this.activeFuel]
    );
    const avg =
      sorted.length > 0
        ? sorted.reduce((acc, s) => acc + s.prices[this.activeFuel], 0) / sorted.length
        : 0;

    const top = sorted.slice(0, 50);
    this.updateMobileSheetHeader(
      `Más baratas · ${fuelLabel}`,
      top.length > 0 ? `Desde ${formatPrice(top[0].prices[this.activeFuel])}` : ''
    );

    this.sheetBodyEl.innerHTML = `
      <div class="space-y-3">
        ${
          sorted.length > 0
            ? `<div class="flex items-end justify-between gap-4 rounded-[24px] bg-[var(--md-primary-container)] px-5 py-4 text-[var(--md-on-primary-container)]">
                <div>
                  <span class="text-xs font-medium opacity-85">Mejor precio · ${escapeHtml(this.activeProvince?.name || '')}</span>
                  <div class="font-mono-num mt-0.5 text-2xl font-bold tracking-tight">
                    ${formatPrice(sorted[0].prices[this.activeFuel])}
                  </div>
                </div>
                <div class="text-right">
                  <span class="text-xs font-medium opacity-80">Media provincial</span>
                  <div class="font-mono-num mt-0.5 text-sm font-semibold">
                    ${formatPrice(avg)}
                  </div>
                </div>
              </div>`
            : ''
        }

        ${this.renderOfflineBannerIfNeeded()}

        ${
          this.dataMode === 'loading'
            ? `<div class="py-10 text-center text-sm text-[var(--md-on-surface-variant)]">Calculando ranking…</div>`
            : top.length === 0 && this.dataMode !== 'offline-empty'
              ? `<div class="py-10 text-center text-sm text-[var(--md-on-surface-variant)]">Sin datos de ${fuelLabel} en esta provincia.</div>`
              : `<div class="divide-y divide-[var(--md-outline-variant)]/35">
                  ${top
                    .map((st, idx) => {
                      const price = st.prices[this.activeFuel];
                      const distKm = this.userLocation
                        ? haversineKm(this.userLocation.lat, this.userLocation.lng, st.lat, st.lng)
                        : null;
                      return `
                        <button
                          type="button"
                          data-station-id="${escapeHtml(st.id)}"
                          class="md-focus md-transition flex min-h-[64px] w-full items-center gap-3 rounded-xl px-2 py-3 text-left hover:bg-[var(--md-surface-container-high)]/70 active:bg-[var(--md-surface-container-highest)]"
                        >
                          <span class="font-mono-num w-7 shrink-0 text-sm font-semibold ${
                            idx < 3
                              ? 'text-[var(--md-primary)]'
                              : 'text-[var(--md-on-surface-variant)]'
                          }">
                            ${String(idx + 1).padStart(2, '0')}.
                          </span>
                          <div class="min-w-0 flex-1">
                            <div class="truncate text-sm font-semibold text-[var(--md-on-surface)]">
                              ${escapeHtml(st.brand)}
                            </div>
                            <p class="mt-0.5 truncate text-xs text-[var(--md-on-surface-variant)]">
                              ${escapeHtml(st.address)} · ${escapeHtml(st.municipality || st.locality)}
                            </p>
                            ${
                              distKm !== null
                                ? `<p class="mt-0.5 text-xs font-medium text-[var(--md-secondary)] tabular-nums">${formatDistance(distKm)} · ~${estimateDriveMinutes(distKm)} min</p>`
                                : ''
                            }
                          </div>
                          <span class="font-mono-num shrink-0 text-base font-bold ${this.getPriceTextColorClass(price)}">
                            ${formatPrice(price)}
                          </span>
                        </button>
                      `;
                    })
                    .join('')}
                </div>`
        }
        ${this.renderSheetFooter()}
      </div>
    `;

    this.bindStationListActions();
  }

  private renderFavoritesTab(): void {
    if (!this.sheetBodyEl) return;
    this.favorites = getFavorites();
    const fuelLabel =
      PRIMARY_FUELS.find((f) => f.key === this.activeFuel)?.label || 'Gasolina 95';

    this.updateMobileSheetHeader(
      'Mis gasolineras favoritas',
      `${this.favorites.length} guardadas`
    );

    if (this.favorites.length === 0) {
      this.sheetBodyEl.innerHTML = `
        <div class="rounded-[24px] bg-[var(--md-surface-container)] px-6 py-10 text-center">
          <div class="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]">
            ${iconSvg('star', 'h-6 w-6', 24)}
          </div>
          <h3 class="mt-3 text-base font-semibold text-[var(--md-on-surface)]">Sin favoritas todavía</h3>
          <p class="mx-auto mt-1.5 max-w-xs text-sm text-[var(--md-on-surface-variant)]">
            Abre cualquier gasolinera del mapa y guárdala como <strong class="text-[var(--md-on-surface)]">Casa</strong>, <strong class="text-[var(--md-on-surface)]">Trabajo</strong>, <strong class="text-[var(--md-on-surface)]">Uni</strong> o una etiqueta propia.
          </p>
        </div>
        ${this.renderSheetFooter()}
      `;
      return;
    }

    const keyThree = this.favorites.slice(0, 3);
    const others = this.favorites.slice(3);

    const renderFavRow = (fav: FavoriteEntry) => {
      const liveMatch = this.allStations.find((s) => s.id === fav.id);
      const st = liveMatch || fav.station;
      const price = st.prices[this.activeFuel];
      const statusLabel = liveMatch
        ? this.dataMode === 'online'
          ? 'Online'
          : 'Offline'
        : fav.priceSource === 'online'
          ? 'Online'
          : 'Offline';

      const distKm = this.userLocation
        ? haversineKm(this.userLocation.lat, this.userLocation.lng, st.lat, st.lng)
        : null;

      return `
        <div class="flex min-h-[72px] items-center justify-between gap-2 rounded-xl px-2 py-3 hover:bg-[var(--md-surface-container-high)]/60">
          <button
            type="button"
            data-fav-open="${escapeHtml(fav.id)}"
            class="md-focus min-w-0 flex-1 rounded-lg py-0.5 text-left"
          >
            <div class="flex items-center gap-1.5 text-xs font-medium text-[var(--md-on-surface-variant)]">
              <span class="font-semibold text-[var(--md-primary)]">${escapeHtml(fav.tag)}</span>
              <span aria-hidden="true">·</span>
              <span>${statusLabel}</span>
            </div>
            <div class="mt-0.5 truncate text-sm font-semibold text-[var(--md-on-surface)]">
              ${escapeHtml(st.brand)}
            </div>
            <p class="truncate text-xs text-[var(--md-on-surface-variant)]">
              ${escapeHtml(st.address)} · ${escapeHtml(st.municipality || st.locality)}${
                distKm !== null ? ` · ${formatDistance(distKm)}` : ''
              }
            </p>
          </button>

          <div class="flex shrink-0 items-center gap-1.5">
            <div class="text-right">
              ${
                typeof price === 'number'
                  ? `<div class="font-mono-num text-base font-bold text-[var(--md-on-surface)]">${formatPrice(price)}</div>
                     <div class="text-[11px] text-[var(--md-on-surface-variant)]">${fuelLabel}</div>`
                  : `<div class="text-xs font-medium text-[var(--md-on-surface-variant)]">Sin ${fuelLabel}</div>`
              }
            </div>
            <button
              type="button"
              data-fav-remove="${escapeHtml(fav.id)}"
              aria-label="Quitar de favoritas"
              class="md-focus md-transition flex h-11 w-11 items-center justify-center rounded-full text-[var(--md-on-surface-variant)] hover:bg-[var(--md-error-container)] hover:text-[var(--md-on-error-container)]"
            >
              ${iconSvg('trash', 'h-4 w-4', 16)}
            </button>
          </div>
        </div>
      `;
    };

    this.sheetBodyEl.innerHTML = `
      <div class="space-y-4">
        <div>
          <h3 class="px-2 text-xs font-semibold text-[var(--md-on-surface-variant)]">
            Tus ${keyThree.length === 1 ? 'estación clave' : `${keyThree.length} gasolineras clave`} · ${fuelLabel}
          </h3>
          <div class="mt-1 divide-y divide-[var(--md-outline-variant)]/35">
            ${keyThree.map(renderFavRow).join('')}
          </div>
        </div>

        ${
          others.length > 0
            ? `<div>
                <h3 class="px-2 text-xs font-semibold text-[var(--md-on-surface-variant)]">
                  Más guardadas
                </h3>
                <div class="mt-1 divide-y divide-[var(--md-outline-variant)]/35">
                  ${others.map(renderFavRow).join('')}
                </div>
              </div>`
            : ''
        }
        ${this.renderSheetFooter()}
      </div>
    `;

    this.sheetBodyEl.querySelectorAll('[data-fav-open]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-fav-open');
        const fav = this.favorites.find((f) => f.id === id);
        if (!fav) return;
        const live = this.allStations.find((s) => s.id === fav.id);
        if (live) {
          this.focusAndSelectStation(live);
        } else {
          const targetProv = getProvinceById(fav.station.provinceId);
          if (targetProv && targetProv.id !== this.activeProvince?.id) {
            this.selectProvince(targetProv, false);
            await this.loadActiveProvince();
            const refreshed = this.allStations.find((s) => s.id === fav.id) || fav.station;
            this.focusAndSelectStation(refreshed);
          } else {
            this.focusAndSelectStation(fav.station);
          }
        }
      });
    });

    this.sheetBodyEl.querySelectorAll('[data-fav-remove]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-fav-remove');
        if (!id) return;
        this.favorites = removeFavorite(id);
        this.map?.setFavorites(new Set(this.favorites.map((f) => f.id)));
        this.renderFavoritesTab();
      });
    });
  }

  private buildFuelPredictionMessage(
    trend: 'subida' | 'estable' | 'bajada',
    delta: number
  ): string {
    const cents = Math.abs(delta) * 100;
    const low = Math.max(1, Math.floor(cents));
    const high = Math.max(low + 1, Math.ceil(cents + 0.5));
    if (trend === 'subida') {
      return `Reposta hoy: se espera una subida de ~${low}-${high} cént./L esta semana`;
    }
    if (trend === 'bajada') {
      return `Espera si puedes: posible bajada de ~${low}-${high} cént./L en 7 días`;
    }
    return 'Precios estables esta semana: variación estimada menor de 1,5 cént./L';
  }

  private renderStationPredictionBlock(stationId: string): string {
    try {
      const pred: StationPrediction | undefined =
        this.predictionData?.estaciones?.[stationId];
      if (!pred) return '';

      const activeVarMap: Record<PrimaryFuelKey, number | null> = {
        g95: typeof pred.var_g95 === 'number' ? pred.var_g95 : null,
        da: typeof pred.var_goa === 'number' ? pred.var_goa : null,
        g98: typeof pred.var_g98 === 'number' ? pred.var_g98 : null,
        glp: typeof pred.var_glp === 'number' ? pred.var_glp : null,
      };

      const activeDelta = activeVarMap[this.activeFuel];
      const fallbackDelta =
        typeof pred.variacion_est === 'number' && Number.isFinite(pred.variacion_est)
          ? pred.variacion_est
          : 0;
      const effectiveDelta =
        typeof activeDelta === 'number' && Number.isFinite(activeDelta)
          ? activeDelta
          : fallbackDelta;

      const effectiveTrend: 'subida' | 'estable' | 'bajada' =
        typeof activeDelta === 'number' && Number.isFinite(activeDelta)
          ? effectiveDelta > 0.015
            ? 'subida'
            : effectiveDelta < -0.015
              ? 'bajada'
              : 'estable'
          : pred.tendencia || 'estable';

      const effectiveMessage =
        typeof activeDelta === 'number' && Number.isFinite(activeDelta)
          ? this.buildFuelPredictionMessage(effectiveTrend, effectiveDelta)
          : pred.mensaje || this.buildFuelPredictionMessage(effectiveTrend, effectiveDelta);

      const trendMap = {
        subida: {
          label: 'Subida prevista',
          icon: 'trend-up' as const,
          surface: 'bg-[var(--md-error-container)]/65 border-[var(--md-error)]/25',
          chip: 'text-[var(--md-on-error-container)]',
          delta: 'text-[var(--md-error)]',
        },
        bajada: {
          label: 'Bajada prevista',
          icon: 'trend-down' as const,
          surface: 'bg-[var(--md-success-container)]/75 border-[var(--md-success)]/25',
          chip: 'text-[var(--md-on-success-container)]',
          delta: 'text-[var(--md-success)]',
        },
        estable: {
          label: 'Precio estable',
          icon: 'trend-flat' as const,
          surface: 'bg-[var(--md-secondary-container)]/70 border-[var(--md-outline-variant)]/45',
          chip: 'text-[var(--md-on-secondary-container)]',
          delta: 'text-[var(--md-secondary)]',
        },
      };

      const meta = trendMap[effectiveTrend] || trendMap.estable;
      const sign = effectiveDelta > 0 ? '+' : '';
      const deltaStr = `${sign}${effectiveDelta.toFixed(3).replace('.', ',')} €/L`;
      const confLabel =
        pred.confianza === 'alta'
          ? 'Confianza alta'
          : pred.confianza === 'media'
            ? 'Confianza media'
            : 'Confianza inicial';

      const formatRange = (range: [number, number] | null | undefined): string => {
        if (
          !Array.isArray(range) ||
          range.length < 2 ||
          typeof range[0] !== 'number' ||
          typeof range[1] !== 'number'
        ) {
          return '';
        }
        return `${formatPrice(range[0]).replace(' €', '')} – ${formatPrice(range[1])}`;
      };

      const fuelRows: Array<{
        key: PrimaryFuelKey;
        label: string;
        range: [number, number] | null | undefined;
      }> = [
        { key: 'g95', label: 'Gasolina 95', range: pred.rango_g95 },
        { key: 'da', label: 'Diésel A', range: pred.rango_goa },
        { key: 'g98', label: 'Gasolina 98', range: pred.rango_g98 },
        { key: 'glp', label: 'GLP', range: pred.rango_glp },
      ];

      const rangeRows = fuelRows
        .map((row) => ({ row, text: formatRange(row.range) }))
        .filter((item) => Boolean(item.text))
        .map(({ row, text }) => {
          const isCurrent = row.key === this.activeFuel;
          return `<div class="flex items-center justify-between text-xs ${
            isCurrent
              ? 'font-semibold text-[var(--md-on-surface)]'
              : 'text-[var(--md-on-surface-variant)]'
          }"><span>${row.label}</span><span class="font-mono-num font-semibold text-[var(--md-on-surface)]">${text}</span></div>`;
        });

      const rawMarketPct = this.predictionData?.variacion_mercado_7d_pct;
      const marketPct =
        typeof rawMarketPct === 'number' && Number.isFinite(rawMarketPct)
          ? rawMarketPct
          : 0;

      return `
        <div class="rounded-[24px] border p-4 ${meta.surface}">
          <div class="flex items-center justify-between gap-2">
            <div class="inline-flex items-center gap-1.5 text-xs font-semibold ${meta.chip}">
              ${iconSvg(meta.icon, 'h-4 w-4 shrink-0', 16)}
              <span>${meta.label} · 7 días</span>
            </div>
            <span class="font-mono-num text-xs font-bold ${meta.delta}">
              ${deltaStr}
            </span>
          </div>

          <p class="mt-2 text-xs font-medium leading-relaxed text-[var(--md-on-surface)]">
            ${escapeHtml(effectiveMessage)}
          </p>

          ${
            rangeRows.length > 0
              ? `<div class="mt-3 space-y-1.5 border-t border-[var(--md-outline-variant)]/40 pt-2.5">
                  ${rangeRows.join('')}
                </div>`
              : ''
          }

          <div class="mt-2.5 flex items-center justify-between text-[11px] text-[var(--md-on-surface-variant)]">
            <span>${confLabel} · Mercado 7d: ${marketPct >= 0 ? '+' : ''}${marketPct.toFixed(2).replace('.', ',')}%</span>
          </div>
        </div>
      `;
    } catch {
      return '';
    }
  }

  private renderStationDetail(station: Station): void {
    if (!this.sheetBodyEl) return;
    this.sheetBodyEl.scrollTop = 0;

    const fav = getFavorite(station.id);
    const isFav = Boolean(fav);
    const distKm = this.userLocation
      ? haversineKm(this.userLocation.lat, this.userLocation.lng, station.lat, station.lng)
      : null;

    const is24h = /24\s*h/i.test(station.schedule);
    const scheduleLabel = is24h ? 'Abierto 24 horas' : station.schedule || 'Horario no especificado';

    const availableFuels = ALL_FUEL_META.filter(
      (meta) => typeof station.prices[meta.key] === 'number' && station.prices[meta.key] > 0
    );

    const activePrice = station.prices[this.activeFuel];
    const activeFuelName =
      PRIMARY_FUELS.find((f) => f.key === this.activeFuel)?.label || 'Carburante';

    const baseShareUrl = `${window.location.origin}${window.location.pathname}?estacion=${encodeURIComponent(station.id)}`;
    const mapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${station.lat},${station.lng}`;
    const whatsappText =
      typeof activePrice === 'number'
        ? `${station.brand} (${station.locality || station.municipality}) — ${activeFuelName}: ${formatPrice(activePrice)}\n${station.address}\nVía Combustible by XivIoT: ${baseShareUrl}`
        : `${station.brand} (${station.locality || station.municipality})\n${station.address}\nVía Combustible by XivIoT: ${baseShareUrl}`;
    const whatsappUrl = `https://wa.me/?text=${encodeURIComponent(whatsappText)}`;

    this.updateMobileSheetHeader(
      station.brand,
      typeof activePrice === 'number' ? formatPrice(activePrice) : station.locality
    );

    this.sheetBodyEl.innerHTML = `
      <div class="space-y-4 pb-4">
        <div class="flex items-center justify-between gap-2">
          <button
            type="button"
            id="detail-back-btn"
            class="md-focus md-transition flex min-h-[44px] items-center gap-1.5 rounded-full px-3 text-sm font-semibold text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-on-surface)]"
          >
            ${iconSvg('arrow-left', 'h-4 w-4', 16)}
            <span>Volver</span>
          </button>

          <button
            type="button"
            id="detail-fav-toggle"
            class="md-focus md-transition flex min-h-[44px] items-center gap-1.5 rounded-full px-4 text-xs font-semibold ${
              isFav
                ? 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]'
                : 'border border-[var(--md-outline-variant)] bg-[var(--md-surface-container-low)] text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)]'
            }"
          >
            ${iconSvg(isFav ? 'star-filled' : 'star', 'h-4 w-4', 16)}
            <span>${isFav ? `Guardada · ${escapeHtml(fav!.tag)}` : 'Guardar favorita'}</span>
          </button>
        </div>

        <div class="px-1">
          <h2 class="text-xl font-bold tracking-tight text-[var(--md-on-surface)]">
            ${escapeHtml(station.brand)}
          </h2>
          <p class="mt-1 flex items-start gap-1.5 text-sm text-[var(--md-on-surface-variant)]">
            ${iconSvg('map-pin', 'mt-0.5 h-4 w-4 shrink-0 text-[var(--md-primary)]', 16)}
            <span>${escapeHtml(station.address)} · ${escapeHtml(station.locality || station.municipality)}${station.cp ? ` (${escapeHtml(station.cp)})` : ''}</span>
          </p>
          <p class="mt-1.5 text-xs text-[var(--md-on-surface-variant)] tabular-nums">
            <span class="${is24h ? 'font-semibold text-[var(--md-primary)]' : ''}">${escapeHtml(scheduleLabel)}</span>${
              distKm !== null
                ? ` · ${formatDistance(distKm)} · ~${estimateDriveMinutes(distKm)} min en coche`
                : ''
            }
          </p>
        </div>

        <!-- Etiquetas rápidas de favorita -->
        <div class="rounded-[24px] bg-[var(--md-surface-container)] p-4">
          <div class="text-xs font-semibold text-[var(--md-on-surface-variant)]">
            Etiqueta rápida en Favoritas
          </div>
          <div class="mt-2.5 flex flex-wrap gap-1.5">
            ${QUICK_FAVORITE_TAGS.map((tag) => {
              const plain = tag.replace(/^[^\s]+\s+/, '');
              const activeTag = fav?.tag === tag || fav?.tag === plain;
              return `
                <button
                  type="button"
                  data-quick-tag="${escapeHtml(tag)}"
                  class="md-focus md-transition min-h-[40px] rounded-full px-3.5 text-xs font-semibold ${
                    activeTag
                      ? 'bg-[var(--md-primary)] text-[var(--md-on-primary)]'
                      : 'border border-[var(--md-outline-variant)]/60 bg-[var(--md-surface-container-low)] text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)]'
                  }"
                >
                  ${escapeHtml(tag)}
                </button>
              `;
            }).join('')}
          </div>
          <form id="custom-tag-form" class="mt-2.5 flex gap-2">
            <input
              id="custom-tag-input"
              type="text"
              maxlength="24"
              value="${escapeHtml(this.customTagDraft)}"
              placeholder="Etiqueta personalizada (ej. Pueblo)…"
              class="md-focus min-h-[44px] flex-1 rounded-full border border-[var(--md-outline-variant)]/60 bg-[var(--md-surface-container-lowest)] px-4 text-xs text-[var(--md-on-surface)] placeholder:text-[var(--md-on-surface-variant)]/75 focus:border-[var(--md-primary)]"
            />
            <button
              type="submit"
              class="md-focus md-transition min-h-[44px] shrink-0 rounded-full bg-[var(--md-primary)] px-4 text-xs font-semibold text-[var(--md-on-primary)] hover:opacity-92 active:scale-[0.98]"
            >
              Guardar
            </button>
          </form>
        </div>

        ${this.renderStationPredictionBlock(station.id)}

        <!-- Tabla completa de carburantes -->
        <div>
          <h3 class="px-1 text-xs font-semibold text-[var(--md-on-surface-variant)]">
            Todos los carburantes disponibles
          </h3>
          <div class="mt-2 overflow-hidden rounded-[24px] border border-[var(--md-outline-variant)]/40 bg-[var(--md-surface-container-low)]">
            <table class="w-full text-left text-sm">
              <tbody class="divide-y divide-[var(--md-outline-variant)]/30">
                ${availableFuels
                  .map((meta) => {
                    const price = station.prices[meta.key];
                    const isActiveFuel = meta.key === this.activeFuel;
                    return `
                      <tr class="${
                        isActiveFuel
                          ? 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]'
                          : 'text-[var(--md-on-surface)]'
                      }">
                        <td class="px-4 py-3 ${isActiveFuel ? 'font-semibold' : 'font-medium text-[var(--md-on-surface-variant)]'}">
                          ${escapeHtml(meta.label)}
                        </td>
                        <td class="font-mono-num px-4 py-3 text-right font-bold ${
                          isActiveFuel ? 'text-[var(--md-on-primary-container)]' : 'text-[var(--md-on-surface)]'
                        }">
                          ${formatPrice(price)}
                        </td>
                      </tr>
                    `;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>

        <!-- Acciones directas -->
        <div class="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-3">
          <a
            href="${mapsUrl}"
            target="_blank"
            rel="noopener noreferrer"
            class="md-focus md-transition flex min-h-[46px] items-center justify-center gap-2 rounded-full bg-[var(--md-primary)] px-4 text-xs font-semibold text-[var(--md-on-primary)] hover:opacity-92 active:scale-[0.98]"
          >
            ${iconSvg('navigation', 'h-4 w-4', 16)}
            <span>Cómo llegar</span>
          </a>

          <a
            href="${whatsappUrl}"
            target="_blank"
            rel="noopener noreferrer"
            class="md-focus md-transition flex min-h-[46px] items-center justify-center gap-2 rounded-full border border-[var(--md-outline-variant)] bg-[var(--md-surface-container-low)] px-4 text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)]"
          >
            ${iconSvg('share', 'h-4 w-4 text-[var(--md-primary)]', 16)}
            <span>WhatsApp</span>
          </a>

          <button
            type="button"
            id="copy-station-link"
            class="md-focus md-transition flex min-h-[46px] items-center justify-center gap-2 rounded-full border border-[var(--md-outline-variant)] bg-[var(--md-surface-container-low)] px-4 text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)]"
          >
            ${iconSvg(this.linkCopiedId === station.id ? 'check' : 'copy', 'h-4 w-4', 16)}
            <span>${this.linkCopiedId === station.id ? 'Copiado' : 'Copiar'}</span>
          </button>
        </div>
        ${this.renderSheetFooter()}
      </div>
    `;

    this.sheetBodyEl
      .querySelector('#detail-back-btn')
      ?.addEventListener('click', () => {
        this.selectedStation = null;
        this.map?.setSelectedStation(null);
        this.renderTabBars();
        this.renderSheetContent();
        this.updatePageMetadata();
      });

    this.sheetBodyEl
      .querySelector('#detail-fav-toggle')
      ?.addEventListener('click', () => {
        if (getFavorite(station.id)) {
          this.favorites = removeFavorite(station.id);
        } else {
          this.favorites = saveFavorite(
            station,
            QUICK_FAVORITE_TAGS[0],
            this.dataMode === 'online' ? 'online' : 'offline'
          );
        }
        this.map?.setFavorites(new Set(this.favorites.map((f) => f.id)));
        this.renderStationDetail(station);
      });

    this.sheetBodyEl.querySelectorAll('[data-quick-tag]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tag = btn.getAttribute('data-quick-tag');
        if (!tag) return;
        this.favorites = saveFavorite(
          station,
          tag,
          this.dataMode === 'online' ? 'online' : 'offline'
        );
        this.customTagDraft = tag;
        this.map?.setFavorites(new Set(this.favorites.map((f) => f.id)));
        this.renderStationDetail(station);
      });
    });

    this.sheetBodyEl
      .querySelector('#custom-tag-form')
      ?.addEventListener('submit', (e) => {
        e.preventDefault();
        const input = this.sheetBodyEl?.querySelector('#custom-tag-input') as HTMLInputElement | null;
        const val = input?.value.trim() || '⭐ Favorita';
        this.customTagDraft = val;
        this.favorites = saveFavorite(
          station,
          val,
          this.dataMode === 'online' ? 'online' : 'offline'
        );
        this.map?.setFavorites(new Set(this.favorites.map((f) => f.id)));
        this.renderStationDetail(station);
      });

    this.sheetBodyEl
      .querySelector('#copy-station-link')
      ?.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(baseShareUrl);
          this.linkCopiedId = station.id;
          this.renderStationDetail(station);
          setTimeout(() => {
            if (this.linkCopiedId === station.id) {
              this.linkCopiedId = null;
              if (this.selectedStation?.id === station.id) {
                this.renderStationDetail(station);
              }
            }
          }, 2200);
        } catch {
          // Fallback silencioso
        }
      });
  }

  private bindStationListActions(): void {
    if (!this.sheetBodyEl) return;

    this.sheetBodyEl
      .querySelector('[data-action="sheet-retry"]')
      ?.addEventListener('click', () => this.loadActiveProvince());

    this.sheetBodyEl
      .querySelector('[data-action="sheet-backup"]')
      ?.addEventListener('click', () => this.loadStaticBackup());

    this.sheetBodyEl.querySelectorAll('[data-station-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-station-id');
        const st = this.allStations.find((s) => s.id === id);
        if (!st) return;
        this.selectStation(st, true);
        this.map?.setView(st.lat, st.lng, Math.max(this.map.getView().zoom, 13.8), true);
      });
    });
  }
}
