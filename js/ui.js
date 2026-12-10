import * as THREE from 'three';
import { ITEMS, getItemCategory } from './blocks.js';
import { RECIPES, matchCraftingGrid, canCraftRecipe, quickCraftRecipe, matchesItemTag, SMELTING_RECIPES, FUEL_VALUES } from './recipes.js';
import { MOD_LIST } from './mods.js';
import { VILLAGER_TRADES } from './mobs.js';
import { DEFAULT_KEYBINDS, PLAYER_SKINS, getSavedPlayerName, savePlayerName, getSavedPlayerSkin, savePlayerSkin } from './storage.js';
import { createSteveModel, updateSteveArmor, updateSteveSkin, updateHeldItemRig } from './player.js';
import { formatRoomCode, getRecentRoomCodes } from './multiplayer.js';

// Smooth 24-stop non-linear Render Distance scale (2..1024 chunks — easy touch precision on iPad!)
const RD_STOPS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 16, 20, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024];
function rdFromIdx(idx) {
  return RD_STOPS[Math.max(0, Math.min(RD_STOPS.length - 1, idx | 0))];
}
function rdToIdx(chunks) {
  let best = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < RD_STOPS.length; i++) {
    const d = Math.abs(RD_STOPS[i] - chunks);
    if (d < bestDiff) { bestDiff = d; best = i; }
  }
  return best;
}
function rdLabel(v) {
  return v >= 768 ? `${v} (Mega LOD)` : (v > 128 ? `${v} (Ultra LOD)` : (v > 10 ? `${v} (LOD)` : `${v}`));
}

const HUD_EFFECT_KEYS = ['speed', 'jump', 'regen', 'nightvision'];
const HUD_EFFECT_NAMES = ['Speed', 'Jump Boost', 'Regen', 'Night Vision'];
const MINIMAP_BIOME_COLORS = {
  Plains: '#5da135',
  Forest: '#387526',
  'Birch Forest': '#66a83c',
  Desert: '#dfd09c',
  'Snowy Taiga': '#e4f0fa',
  Mountains: '#8a919c',
  Savanna: '#a8ab46',
  Jungle: '#2b9c30',
  Badlands: '#c96836',
  Swamp: '#4f663a',
  'Cherry Grove': '#f2a2c2',
  Ocean: '#1e64b4',
  'Deep Ocean': '#134280',
  'Nether Wastes': '#742520',
  'Crimson Forest': '#a41d28',
  'Warped Forest': '#16877e',
  'Soul Sand Valley': '#4b3d38',
  'Basalt Deltas': '#42404d'
};

const KEYBIND_ACTIONS = [
  { id: 'forward', label: 'Move Forward' },
  { id: 'backward', label: 'Move Backward' },
  { id: 'left', label: 'Strafe Left' },
  { id: 'right', label: 'Strafe Right' },
  { id: 'jump', label: 'Jump / Fly Up' },
  { id: 'sneak', label: 'Sneak / Fly Down' },
  { id: 'sprint', label: 'Sprint' },
  { id: 'drop', label: 'Drop Item' },
  { id: 'inventory', label: 'Inventory' },
  { id: 'chat', label: 'Chat / Commands' },
  { id: 'camera', label: 'Switch Camera' },
  { id: 'pause', label: 'Pause Menu' }
];

function formatKeyCode(code) {
  if (!code) return '---';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  const map = {
    Space: 'SPACE',
    ShiftLeft: 'L-SHIFT',
    ShiftRight: 'R-SHIFT',
    ControlLeft: 'L-CTRL',
    ControlRight: 'R-CTRL',
    AltLeft: 'L-ALT',
    AltRight: 'R-ALT',
    Escape: 'ESC',
    Tab: 'TAB',
    Enter: 'ENTER',
    Backspace: 'BKSP',
    ArrowUp: 'UP',
    ArrowDown: 'DOWN',
    ArrowLeft: 'LEFT',
    ArrowRight: 'RIGHT'
  };
  return map[code] || code.toUpperCase();
}

const SPLASH_TEXTS = [
  'MULTIPLAYER UPDATE!',
  'Play With Friends via Room Code!',
  '3D Held Pickaxes & Tools!',
  'Ultra-Fast Voxel Engine!',
  'Underground Villages & Deepslate!',
  'BSL Shaders & Mirror Water!',
  '100% WebGL Multiplayer!'
];

export class UIManager {
  constructor(textures, sound) {
    this.textures = textures;
    this.sound = sound;
    this.activeModal = null;
    this.isCraftingTable = false;
    this.craftGrid = new Array(9).fill(null);
    this.pickedSource = null; // { type: 'inv'|'armor'|'craft', index: number }
    this.activeFurnacePos = null;
    this.activeChestPos = null;
    this.creativeCategory = 'all';
    this.creativeGiveStack = true; // true = x64 (or max stack), false = x1

    // App callbacks wired by main.js
    this.game = null;
    this._lastStatsKey = '';
    this._lastCoords = '';
    this._lastBiome = '';
    this._lastTime = '';
    this._lastFps = '';
    this._lastTooltip = '';
    this._lastPlaceMode = null;
    this._lastBreakMode = null;
    this._lastEffectsKey = '';
    this.listeningKeybind = null;
    this._dragState = null;
    this._suppressNextClick = false;
    this._mmBgCanvas = null;
    this._mmLastPx = 1e9;
    this._mmLastPz = 1e9;
    this._mmLastSeed = null;

    // Classic Minecraft Create New World state (synced with stone toggle buttons on both Main & More World Options!)
    this.cwState = {
      mode: 'survival',
      worldType: 'infinite',
      difficulty: 'normal',
      allowCheats: false,
      generateStructures: true,
      bonusChest: false,
      keepInventory: false,
      mobSpawnRate: 1.0,
      hungerRate: 1.0,
      farmSpeed: 1.0,
      worldBorderEnabled: false,
      worldBorderChunks: 512
    };

    // Cache hot HUD DOM nodes to eliminate per-frame getElementById lookups!
    this.dom = {
      coords: document.getElementById('hud-coords'),
      biome: document.getElementById('hud-biome'),
      time: document.getElementById('hud-time'),
      fps: document.getElementById('hud-fps'),
      tooltip: document.getElementById('target-tooltip'),
      breakRing: document.getElementById('break-ring'),
      breakFill: document.getElementById('break-ring-fill'),
      btnBreak: document.getElementById('btn-break'),
      btnBreakIcon: document.getElementById('btn-break-icon'),
      btnBreakLbl: document.getElementById('btn-break-lbl'),
      btnPlace: document.getElementById('btn-place'),
      btnPlaceIcon: document.getElementById('btn-place-icon'),
      btnPlaceLbl: document.getElementById('btn-place-lbl'),
      btnFly: document.getElementById('btn-fly'),
      btnJumpLbl: document.getElementById('btn-jump-lbl'),
      btnSneakLbl: document.getElementById('btn-sneak-lbl'),
      survBars: document.getElementById('survival-bars'),
      modeBadge: document.getElementById('hud-mode-badge'),
      healthBar: document.getElementById('health-bar'),
      hungerBar: document.getElementById('hunger-bar'),
      armorBar: document.getElementById('armor-bar'),
      airBar: document.getElementById('air-bar'),
      xpFill: document.getElementById('xp-bar-fill'),
      xpLevel: document.getElementById('xp-level'),
      mmCanvas: document.getElementById('minimap-canvas'),
      mmHint: document.getElementById('minimap-village-hint'),
      effectsHud: document.getElementById('effects-hud')
    };

    this.bindStaticEvents();
  }

  bind(game) {
    this.game = game;
    this.hydratePixelIcons();
    this.buildHotbarDOM();
    // Creative catalog renders lazily on first Creative tab click for instant startup!
    this._creativeRendered = false;
    this.renderModsUI();
    this.renderKeybindsUI(game.settings.keybinds);
    this.syncCheatUI(game.areCheatsAllowed());
    const splash = document.getElementById('title-splash');
    if (splash) splash.textContent = SPLASH_TEXTS[0];
    this.syncMultiplayerHubInputs();
    this.renderRecentRoomCodes();
    this.renderTitleSkinCustomizer();
    this._startTitle3DLoop();
  }

  showLoadingScreen(show, progress = 0, status = 'Generating terrain...', worldName = '') {
    const el = document.getElementById('loading-screen');
    if (!el) return;
    el.classList.toggle('hidden', !show);
    if (show) {
      const fill = document.getElementById('loading-bar-fill');
      const st = document.getElementById('loading-status');
      const wn = document.getElementById('loading-world-name');
      if (fill) fill.style.width = `${Math.round(Math.max(5, Math.min(100, progress * 100)))}%`;
      if (st && status) st.textContent = status;
      if (wn && worldName) wn.textContent = `Loading "${worldName}"`;
    }
  }

  updateFlyUI(isCreative, isFlying) {
    if (this.dom.btnFly) {
      this.dom.btnFly.classList.toggle('hidden', !isCreative);
      this.dom.btnFly.classList.toggle('active', Boolean(isFlying));
    }
    if (this.dom.btnJumpLbl) {
      this.dom.btnJumpLbl.textContent = isFlying ? 'UP' : 'JUMP';
    }
    if (this.dom.btnSneakLbl) {
      this.dom.btnSneakLbl.textContent = isFlying ? 'DOWN' : 'SNEAK';
    }
  }

  showTitleView(viewName = 'home') {
    this.cancelKeybindListen();
    const views = ['home', 'singleplayer', 'create-world', 'multiplayer', 'mods', 'settings', 'guide'];
    for (const v of views) {
      const el = document.getElementById(`title-view-${v}`);
      if (el) el.classList.toggle('hidden', v !== viewName);
    }
    if (viewName === 'create-world') {
      document.getElementById('cw-page-main')?.classList.remove('hidden');
      document.getElementById('cw-page-more')?.classList.add('hidden');
      this.syncCreateWorldUI();
    }
    if (viewName === 'home') {
      this.syncMultiplayerHubInputs();
      this.renderTitleSkinCustomizer();
      this._startTitle3DLoop();
    } else {
      this._stopTitle3DLoop();
    }
    if (viewName === 'mods') this.renderModsUI();
    if (viewName === 'multiplayer') {
      this.syncMultiplayerHubInputs();
      this.renderRecentRoomCodes();
    }
    if (viewName === 'settings' && this.game) {
      this.syncSettingsUI(this.game.settings);
      this.syncCheatUI(this.game.areCheatsAllowed());
    }
  }

  syncCreateWorldUI() {
    const s = this.cwState;
    const setTxt = (id, txt) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };
    const nameEl = document.getElementById('new-world-name');
    setTxt('cw-save-hint', (nameEl?.value.trim() || 'My World'));

    // Game Mode
    const isCre = s.mode === 'creative';
    setTxt('cw-btn-mode', `Game Mode: ${isCre ? 'Creative' : 'Survival'}`);
    setTxt('cw-sub-mode', isCre
      ? 'Unlimited resources, free flying and destroy blocks instantly'
      : 'Search for resources, crafting, gain levels, health and hunger');

    // Difficulty
    const diffNames = { peaceful: 'Peaceful', easy: 'Easy', normal: 'Normal', hard: 'Hard' };
    const diffSubs = {
      peaceful: 'No hostile mobs; health & hunger regenerate automatically',
      easy: 'Gentle survival challenge with lower monster damage',
      normal: 'Standard survival challenge & hostile mobs',
      hard: 'Tougher monsters, higher damage & intense survival'
    };
    setTxt('cw-btn-difficulty', `Difficulty: ${diffNames[s.difficulty] || 'Normal'}`);
    setTxt('cw-sub-difficulty', diffSubs[s.difficulty] || diffSubs.normal);

    // World Type
    const isFlat = s.worldType === 'flat';
    const wtLbl = `World Type: ${isFlat ? 'Superflat' : 'Default'}`;
    const wtSub = isFlat ? 'Completely flat plains ideal for creative building' : 'Infinite Biomes, Oceans, Villages & Pyramids';
    setTxt('cw-btn-type', wtLbl);
    setTxt('cw-sub-type', wtSub);
    setTxt('cw-btn-type-2', wtLbl);
    setTxt('cw-sub-type-2', wtSub);

    // Allow Cheats
    const cheatLbl = `Allow Cheats: ${s.allowCheats ? 'ON' : 'OFF'}`;
    setTxt('cw-btn-cheats', cheatLbl);
    setTxt('cw-btn-cheats-2', cheatLbl);

    // Generate Structures & Bonus Chest
    setTxt('cw-btn-structures', `Generate Structures: ${s.generateStructures ? 'ON' : 'OFF'}`);
    setTxt('cw-btn-bonus', `Bonus Chest: ${s.bonusChest ? 'ON' : 'OFF'}`);
    setTxt('cw-btn-keep-inv', `Keep Inventory: ${s.keepInventory ? 'ON' : 'OFF'}`);

    // Mob Spawn Rate, Hunger Speed, Farm Speed
    const mobLabels = { 0: 'Off (0×)', 0.5: 'Low (0.5×)', 1: 'Normal (1.0×)', 1.8: 'High (1.8×)', 3: 'Swarm (3.0×)' };
    const hunLabels = { 0: 'Off (0×)', 0.5: 'Slow (0.5×)', 1: 'Normal (1.0×)', 1.8: 'Fast (1.8×)', 3: 'Extreme (3.0×)' };
    const farmLabels = { 0: 'Paused (0×)', 0.5: 'Slow (0.5×)', 1: 'Normal (1.0×)', 2: 'Fast (2.0×)', 4: 'Turbo (4.0×)', 10: 'Hyper (10×)' };
    setTxt('cw-btn-mob-rate', `Mob Spawn Rate: ${mobLabels[s.mobSpawnRate] || `${s.mobSpawnRate}×`}`);
    setTxt('cw-btn-hunger-rate', `Hunger Speed: ${hunLabels[s.hungerRate] || `${s.hungerRate}×`}`);
    setTxt('cw-btn-farm-speed', `Farm Speed: ${farmLabels[s.farmSpeed] || `${s.farmSpeed}×`}`);

    // World Border toggle & preset chunk radius selector (512, 1024, 2048, 4096 + smaller options!)
    const wbOn = Boolean(s.worldBorderEnabled);
    const wbChunks = Math.max(16, Math.min(4096, Math.floor(Number(s.worldBorderChunks) || 512)));
    setTxt('cw-btn-world-border', `World Border: ${wbOn ? 'ON' : 'OFF'}`);
    setTxt('cw-sub-world-border', wbOn
      ? `World stops generating past ${wbChunks.toLocaleString()} chunks from spawn`
      : 'Infinite world with no chunk border');
    const wbWrap = document.getElementById('cw-border-chunks-wrap');
    const wbSizeBtn = document.getElementById('cw-btn-border-size');
    if (wbWrap) wbWrap.style.opacity = wbOn ? '1' : '0.45';
    if (wbSizeBtn) {
      wbSizeBtn.disabled = !wbOn;
      wbSizeBtn.textContent = `Border Radius: ${wbChunks.toLocaleString()} Chunks`;
    }
    setTxt('cw-sub-border-chunks', `${(wbChunks * 2).toLocaleString()}×${(wbChunks * 2).toLocaleString()} chunks (±${(wbChunks * 16).toLocaleString()} blocks)`);
  }

  hydratePixelIcons() {
    document.querySelectorAll('img[data-px-icon]').forEach((img) => {
      const key = img.dataset.pxIcon;
      const src = this.textures.getUiIcon(key);
      if (src) img.src = src;
    });
  }

  bindStaticEvents() {
    // Modal close buttons (including classic Inventory, Crafting, Chest & Furnace close buttons + backdrop tap!)
    document.querySelectorAll('.close-modal-btn, .mc-classic-close').forEach((btn) => {
      btn.addEventListener('click', () => this.closeModals());
    });
    for (const mid of ['inventory-modal', 'crafting-modal', 'chest-modal', 'furnace-modal']) {
      document.getElementById(mid)?.addEventListener('click', (e) => {
        if (this._suppressNextClick) return;
        if (e.target && e.target.id === mid) {
          // If an item is selected, clicking outside drops it into the world instead of closing the modal!
          if (this.pickedSource) {
            this.dropSlotItem(this.pickedSource);
          } else {
            this.closeModals();
          }
        }
      });
    }
    document.getElementById('btn-furnace-book')?.addEventListener('click', () => {
      const panel = document.getElementById('furnace-book-panel');
      if (!panel) return;
      const willOpen = panel.classList.contains('hidden');
      panel.classList.toggle('hidden', !willOpen);
      document.getElementById('btn-furnace-book')?.classList.toggle('active', willOpen);
      if (willOpen) this.renderFurnaceRecipeBook();
      this.sound.playPop();
    });

    // Classic Inventory Green Recipe Book & Creative Drawer toggles
    this._invDrawerMode = null; // null | 'recipes' | 'creative'
    const setInvDrawer = (mode) => {
      const panel = document.getElementById('inv-book-panel');
      const recDiv = document.getElementById('inv-drawer-recipes');
      const creDiv = document.getElementById('inv-drawer-creative');
      const titleEl = document.getElementById('inv-drawer-title');
      if (!panel) return;
      const next = this._invDrawerMode === mode ? null : mode;
      this._invDrawerMode = next;
      panel.classList.toggle('hidden', !next);
      document.getElementById('btn-inv-book')?.classList.toggle('active', next === 'recipes');
      document.getElementById('btn-inv-creative')?.classList.toggle('active', next === 'creative');
      if (recDiv) recDiv.classList.toggle('hidden', next !== 'recipes');
      if (creDiv) creDiv.classList.toggle('hidden', next !== 'creative');
      if (titleEl) titleEl.textContent = next === 'creative' ? 'Creative Catalog' : 'Recipe Book';
      if (next === 'recipes') this.renderRecipeBook(false);
      if (next === 'creative') {
        this._creativeRendered = true;
        this.renderCreativeCatalog(document.getElementById('creative-search')?.value || '');
      }
      this.sound.playPop();
    };
    document.getElementById('btn-inv-book')?.addEventListener('click', () => setInvDrawer('recipes'));
    document.getElementById('btn-inv-creative')?.addEventListener('click', () => setInvDrawer('creative'));
    document.getElementById('btn-inv-drawer-close')?.addEventListener('click', () => setInvDrawer(null));

    // Classic 3x3 Crafting Table Green Recipe Book toggle
    document.getElementById('btn-craft-book')?.addEventListener('click', () => {
      const panel = document.getElementById('craft-book-panel');
      if (!panel) return;
      const willOpen = panel.classList.contains('hidden');
      panel.classList.toggle('hidden', !willOpen);
      document.getElementById('btn-craft-book')?.classList.toggle('active', willOpen);
      if (willOpen) this.renderRecipeBook(true);
      this.sound.playPop();
    });
    document.getElementById('btn-craft-drawer-close')?.addEventListener('click', () => {
      document.getElementById('craft-book-panel')?.classList.add('hidden');
      document.getElementById('btn-craft-book')?.classList.remove('active');
    });

    // Live smooth 3D Player cursor tracking for BOTH Inventory Doll AND Main Menu 3D Character!
    this._steveTargetX = 0.22;
    this._steveTargetY = 0.04;
    this._steveLookX = 0.22;
    this._steveLookY = 0.04;
    this._stevePreviewRAF = null;
    this._inv3d = null;

    this._titleTargetX = -0.18;
    this._titleTargetY = 0.02;
    this._titleLookX = -0.18;
    this._titleLookY = 0.02;
    this._titlePreviewRAF = null;
    this._title3d = null;
    this._titleWaveAnim = 0;

    const onCharacterPointer = (e) => {
      if (this.activeModal === 'inventory-modal') {
        const box = document.getElementById('inv-player-preview');
        if (!box) return;
        const r = box.getBoundingClientRect();
        const cx = r.left + r.width * 0.5;
        const cy = r.top + r.height * 0.28;
        this._steveTargetX = Math.max(-1, Math.min(1, (e.clientX - cx) / 210));
        this._steveTargetY = Math.max(-1, Math.min(1, (e.clientY - cy) / 180));
      }
      const titleEl = document.getElementById('title-screen');
      const homeEl = document.getElementById('title-view-home');
      if (titleEl && !titleEl.classList.contains('hidden') && homeEl && !homeEl.classList.contains('hidden')) {
        const stage = document.getElementById('title-avatar-stage');
        if (!stage) return;
        const r = stage.getBoundingClientRect();
        const cx = r.left + r.width * 0.5;
        const cy = r.top + r.height * 0.30;
        this._titleTargetX = Math.max(-1, Math.min(1, (e.clientX - cx) / 280));
        this._titleTargetY = Math.max(-1, Math.min(1, (e.clientY - cy) / 220));
      }
    };
    window.addEventListener('pointermove', onCharacterPointer, { passive: true });
    window.addEventListener('pointerdown', onCharacterPointer, { passive: true });

    // Creative search, categories, stack mode & clear inventory
    document.getElementById('creative-search')?.addEventListener('input', (e) => {
      this._creativeRendered = true;
      this.renderCreativeCatalog(e.target.value);
    });
    document.querySelectorAll('#creative-cats .cat-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        this.creativeCategory = chip.dataset.cat || 'all';
        document.querySelectorAll('#creative-cats .cat-chip').forEach((c) => c.classList.toggle('active', c === chip));
        this._creativeRendered = true;
        this.renderCreativeCatalog(document.getElementById('creative-search')?.value || '');
      });
    });
    const stackBtn = document.getElementById('btn-creative-stack');
    if (stackBtn) {
      stackBtn.addEventListener('click', () => {
        this.creativeGiveStack = !this.creativeGiveStack;
        stackBtn.textContent = this.creativeGiveStack ? '×64' : '×1';
        this.sound.playPop();
      });
    }
    const clearInvBtn = document.getElementById('btn-creative-clear');
    if (clearInvBtn) {
      clearInvBtn.addEventListener('click', () => {
        if (!this.game) return;
        this.game.inventory.slots.fill(null);
        this.game.inventory.armor.fill(null);
        this.game.inventory.offhand = null;
        this.sound.playPop();
        this.renderInventoryModal();
        this.updateHotbar();
        this.toast('Inventory cleared');
      });
    }
    document.getElementById('recipe-search')?.addEventListener('input', () => {
      this.renderRecipeBook(false);
    });
    document.getElementById('craft-recipe-search')?.addEventListener('input', () => {
      this.renderRecipeBook(true);
    });

    // Minecraft Java Main Menu navigation buttons
    document.querySelectorAll('[data-title-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (this.sound && this.sound.playPop) this.sound.playPop();
        this.showTitleView(btn.dataset.titleView);
      });
    });

    // Quick Accessibility / Large UI Scale toggle button (Java bottom-right square button)
    const quickScaleBtn = document.getElementById('btn-quick-scale');
    if (quickScaleBtn) {
      quickScaleBtn.addEventListener('click', () => {
        if (!this.game) return;
        const next = !this.game.settings.largeUI;
        this.game.updateSetting('largeUI', next);
        this.syncSettingsUI(this.game.settings);
        this.toast(next ? 'Large UI Scale ON' : 'Compact UI Scale ON');
      });
    }

    // Title Options controls (synced with Pause settings!)
    const titleShaders = document.getElementById('title-set-shaders');
    if (titleShaders) {
      titleShaders.addEventListener('change', (e) => {
        if (this.game) {
          this.game.updateSetting('shaders', e.target.value);
          this.syncSettingsUI(this.game.settings);
        }
      });
    }
    const titleRD = document.getElementById('title-set-render-dist');
    if (titleRD) {
      titleRD.addEventListener('input', (e) => {
        const v = rdFromIdx(parseInt(e.target.value, 10));
        document.getElementById('title-val-render-dist').textContent = rdLabel(v);
        if (this.game) {
          this.game.updateSetting('renderDistance', v);
          this.syncSettingsUI(this.game.settings);
        }
      });
    }
    const titleFS = document.getElementById('title-set-flight-speed');
    if (titleFS) {
      titleFS.addEventListener('input', (e) => {
        const v = parseFloat(e.target.value);
        const lbl = document.getElementById('title-val-flight-speed');
        if (lbl) lbl.textContent = v.toFixed(1);
        if (this.game) {
          this.game.updateSetting('flightSpeed', v);
          this.syncSettingsUI(this.game.settings);
        }
      });
    }

    // Live Main Menu Display Name, Skin Customizer & Multiplayer Hub bindings
    const titleNameInp = document.getElementById('title-player-name');
    titleNameInp?.addEventListener('input', (e) => this.setPlayerDisplayName(e.target.value, false));
    titleNameInp?.addEventListener('change', (e) => this.setPlayerDisplayName(e.target.value, true));
    document.getElementById('join-name-input')?.addEventListener('change', (e) => this.setPlayerDisplayName(e.target.value, true));

    const cycleSkin = (dir) => {
      const cur = getSavedPlayerSkin();
      const idx = Math.max(0, PLAYER_SKINS.findIndex((s) => s.id === cur));
      const next = PLAYER_SKINS[(idx + dir + PLAYER_SKINS.length) % PLAYER_SKINS.length];
      if (next) this.setPlayerSkin(next.id);
    };
    document.getElementById('btn-skin-prev')?.addEventListener('click', () => cycleSkin(-1));
    document.getElementById('btn-skin-next')?.addEventListener('click', () => cycleSkin(1));

    const openJoinWorld = (prefillCode = '') => this.openJoinWorldModal(prefillCode);
    document.getElementById('btn-open-join-world')?.addEventListener('click', () => openJoinWorld(''));
    document.getElementById('btn-mp-join-footer')?.addEventListener('click', () => openJoinWorld(''));
    document.getElementById('btn-cancel-join-world')?.addEventListener('click', () => this.closeJoinWorldModal());
    document.getElementById('btn-close-join-modal')?.addEventListener('click', () => this.closeJoinWorldModal());

    const joinCodeInput = document.getElementById('join-code-input');
    const submitJoinWorld = async () => {
      if (!this.game || this._joiningWorld) return;
      const rawCode = joinCodeInput?.value || '';
      const nameVal = document.getElementById('join-name-input')?.value || document.getElementById('title-player-name')?.value || getSavedPlayerName();
      const statusEl = document.getElementById('join-world-status');
      const confirmBtn = document.getElementById('btn-confirm-join-world');
      const setStatus = (txt, isError = false) => {
        if (!statusEl) return;
        statusEl.textContent = txt;
        statusEl.classList.remove('hidden');
        statusEl.classList.toggle('error', isError);
      };
      this._joiningWorld = true;
      if (confirmBtn) confirmBtn.disabled = true;
      setStatus('Connecting...', false);
      try {
        await this.game.joinMultiplayerWorld(rawCode, nameVal, (msg) => setStatus(msg, false));
        this.closeJoinWorldModal();
      } catch (err) {
        setStatus(err?.message || 'Could not join world. Check the code and try again.', true);
      } finally {
        this._joiningWorld = false;
        if (confirmBtn) confirmBtn.disabled = false;
      }
    };
    document.getElementById('btn-confirm-join-world')?.addEventListener('click', submitJoinWorld);
    joinCodeInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submitJoinWorld();
      if (e.key === 'Escape') this.closeJoinWorldModal();
    });
    joinCodeInput?.addEventListener('input', () => {
      const clean = joinCodeInput.value.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 8);
      if (joinCodeInput.value !== clean) joinCodeInput.value = clean;
    });

    // In-Game Pause/Settings -> "Multiplayer World" Host, Copy Code & Stop controls
    document.getElementById('btn-mp-world')?.addEventListener('click', async () => {
      if (!this.game) return;
      const mp = this.game.multiplayer;
      if (mp && mp.isActive()) {
        const panel = document.getElementById('pause-mp-panel');
        if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        this.toast(`World Code: ${formatRoomCode(mp.roomCode)}`);
        return;
      }
      const btn = document.getElementById('btn-mp-world');
      const lbl = document.getElementById('btn-mp-world-label');
      if (btn) btn.disabled = true;
      if (lbl) lbl.textContent = 'Starting Multiplayer...';
      try {
        const res = await this.game.startMultiplayerWorld();
        this.syncMultiplayerUI(this.game.multiplayer);
        const body = document.querySelector('#pause-modal .pause-body');
        if (body) body.scrollTop = 0;
        this.toast(`Multiplayer World Ready! Code: ${formatRoomCode(res.code)}`);
      } catch (err) {
        this.toast(err?.message || 'Could not start Multiplayer World');
      } finally {
        if (btn) btn.disabled = false;
        if (this.game?.multiplayer) this.syncMultiplayerUI(this.game.multiplayer);
      }
    });

    const copyActiveRoomCode = () => {
      const code = this.game?.multiplayer?.roomCode;
      if (!code) return;
      const formatted = formatRoomCode(code);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(code).catch(() => {});
      }
      this.sound.playPop();
      this.toast(`Copied World Code: ${formatted}`);
    };
    document.getElementById('btn-mp-copy-code')?.addEventListener('click', copyActiveRoomCode);
    document.getElementById('hud-mp-pill')?.addEventListener('click', copyActiveRoomCode);
    document.getElementById('btn-mp-stop')?.addEventListener('click', () => {
      if (this.game) this.game.stopMultiplayerWorld();
    });

    // HUD buttons
    document.getElementById('btn-inventory')?.addEventListener('click', () => this.openInventory(false));
    document.getElementById('btn-bag-hud')?.addEventListener('click', () => this.openInventory(false));
    document.getElementById('btn-mods-hud')?.addEventListener('click', () => this.openModsModal());
    document.getElementById('btn-pause')?.addEventListener('click', () => this.openPause());
    document.getElementById('btn-chat')?.addEventListener('click', () => this.openChat());
    document.getElementById('btn-camera')?.addEventListener('click', () => {
      if (this.game) this.game.toggleCamera();
    });

    // Pause buttons
    document.getElementById('btn-resume').addEventListener('click', () => this.closeModals());
    document.getElementById('btn-save-now')?.addEventListener('click', () => {
      if (this.game) this.game.saveCurrentWorld(true);
    });
    document.getElementById('btn-toggle-mode').addEventListener('click', () => {
      if (this.game) {
        const next = this.game.player.mode === 'survival' ? 'creative' : 'survival';
        if (this.game.setGameMode(next)) this.closeModals();
      }
    });
    document.getElementById('btn-respawn-spawn').addEventListener('click', async () => {
      if (this.game) {
        this.closeModals();
        await this.game.requestRespawn();
        this.toast('Teleported to spawn');
      }
    });
    document.getElementById('btn-save-quit')?.addEventListener('click', () => {
      if (this.game) this.game.quitToTitle();
    });

    // Inventory Drag-and-Drop + Delete / Trash Drop Zone
    this.bindInventoryDragAndTrash();

    // Settings inputs
    document.getElementById('set-render-dist').addEventListener('input', (e) => {
      const v = rdFromIdx(parseInt(e.target.value, 10));
      document.getElementById('val-render-dist').textContent = rdLabel(v);
      if (this.game) this.game.updateSetting('renderDistance', v);
    });
    document.getElementById('set-sensitivity').addEventListener('input', (e) => {
      const v = parseFloat(e.target.value);
      document.getElementById('val-sensitivity').textContent = v.toFixed(1);
      if (this.game) this.game.updateSetting('sensitivity', v);
    });
    document.getElementById('set-fov').addEventListener('input', (e) => {
      const v = parseInt(e.target.value, 10);
      document.getElementById('val-fov').textContent = v;
      if (this.game) this.game.updateSetting('fov', v);
    });
    document.getElementById('set-flight-speed')?.addEventListener('input', (e) => {
      const v = parseFloat(e.target.value);
      const lbl = document.getElementById('val-flight-speed');
      if (lbl) lbl.textContent = v.toFixed(1);
      if (this.game) {
        this.game.updateSetting('flightSpeed', v);
        const tFS = document.getElementById('title-set-flight-speed');
        const tFSLbl = document.getElementById('title-val-flight-speed');
        if (tFS) tFS.value = v;
        if (tFSLbl) tFSLbl.textContent = v.toFixed(1);
      }
    });
    document.getElementById('set-shaders').addEventListener('change', (e) => {
      if (this.game) this.game.updateSetting('shaders', e.target.value);
    });
    document.getElementById('set-difficulty')?.addEventListener('change', (e) => {
      if (this.game) this.game.setDifficulty(e.target.value);
    });
    document.getElementById('set-mob-rate')?.addEventListener('change', (e) => {
      if (this.game) this.game.setMobSpawnRate(parseFloat(e.target.value));
    });
    document.getElementById('set-hunger-rate')?.addEventListener('change', (e) => {
      if (this.game) this.game.setHungerRate(parseFloat(e.target.value));
    });
    document.getElementById('set-farm-speed')?.addEventListener('change', (e) => {
      if (this.game) this.game.setFarmSpeed(parseFloat(e.target.value));
    });
    document.getElementById('title-set-farm-speed')?.addEventListener('change', (e) => {
      const v = parseFloat(e.target.value);
      this.cwState.farmSpeed = v;
      if (this.game) {
        this.game.setFarmSpeed(v, true);
        this.syncSettingsUI(this.game.settings);
      }
    });
    document.getElementById('set-mc-ui').addEventListener('change', (e) => {
      if (this.game) this.game.updateSetting('minecraftUI', e.target.checked);
    });
    document.getElementById('set-large-ui').addEventListener('change', (e) => {
      if (this.game) this.game.updateSetting('largeUI', e.target.checked);
    });
    document.getElementById('set-biome-fx').addEventListener('change', (e) => {
      if (this.game) this.game.updateSetting('biomeEffects', e.target.checked);
    });
    document.getElementById('set-adaptive')?.addEventListener('change', (e) => {
      if (this.game) {
        this.game.updateSetting('adaptiveQuality', e.target.checked);
        this.syncSettingsUI(this.game.settings);
      }
    });
    document.getElementById('title-set-adaptive')?.addEventListener('change', (e) => {
      if (this.game) {
        this.game.updateSetting('adaptiveQuality', e.target.checked);
        this.syncSettingsUI(this.game.settings);
      }
    });
    document.getElementById('set-control-style').addEventListener('change', (e) => {
      if (this.game) this.game.updateSetting('controlStyle', e.target.value);
    });
    document.getElementById('set-show-coords')?.addEventListener('change', (e) => {
      if (this.game) {
        this.game.updateSetting('showCoords', e.target.checked);
        this.syncSettingsUI(this.game.settings);
      }
    });
    document.getElementById('title-set-show-coords')?.addEventListener('change', (e) => {
      if (this.game) {
        this.game.updateSetting('showCoords', e.target.checked);
        this.syncSettingsUI(this.game.settings);
      }
    });
    document.getElementById('set-transparent-leaves')?.addEventListener('change', (e) => {
      if (this.game) {
        this.game.updateSetting('transparentLeaves', e.target.checked);
        this.syncSettingsUI(this.game.settings);
      }
    });
    document.getElementById('title-set-transparent-leaves')?.addEventListener('change', (e) => {
      if (this.game) {
        this.game.updateSetting('transparentLeaves', e.target.checked);
        this.syncSettingsUI(this.game.settings);
      }
    });
    document.getElementById('set-keep-inventory')?.addEventListener('change', (e) => {
      if (this.game) this.game.setKeepInventory(e.target.checked);
    });
    document.getElementById('title-set-keep-inventory')?.addEventListener('change', (e) => {
      this.cwState.keepInventory = Boolean(e.target.checked);
      this.syncCreateWorldUI();
      if (this.game) this.game.setKeepInventory(e.target.checked, true);
    });
    document.getElementById('set-show-touch').addEventListener('change', (e) => {
      if (this.game) this.game.updateSetting('showTouch', e.target.checked);
    });
    document.getElementById('set-sound').addEventListener('change', (e) => {
      if (this.game) this.game.updateSetting('sound', e.target.checked);
    });
    document.getElementById('set-allow-cheats').addEventListener('change', (e) => {
      if (this.game) this.game.setAllowCheats(e.target.checked);
    });
    document.getElementById('title-set-allow-cheats').addEventListener('change', (e) => {
      this.cwState.allowCheats = Boolean(e.target.checked);
      this.syncCreateWorldUI();
      if (this.game) this.game.setAllowCheats(e.target.checked);
    });
    document.getElementById('btn-reset-keybinds').addEventListener('click', () => {
      this.cancelKeybindListen();
      if (this.game) this.game.resetKeybinds();
    });
    document.getElementById('btn-title-reset-keybinds').addEventListener('click', () => {
      this.cancelKeybindListen();
      if (this.game) this.game.resetKeybinds();
    });

    // Global capture listener for live Keybind rebinding
    window.addEventListener('keydown', (e) => {
      if (!this.listeningKeybind) return;
      e.preventDefault();
      e.stopPropagation();
      const action = this.listeningKeybind;
      this.cancelKeybindListen();
      if (e.code === 'Escape') {
        if (this.game) this.renderKeybindsUI(this.game.settings.keybinds);
        return;
      }
      if (this.game) {
        this.game.updateKeybind(action, e.code);
        this.toast(`Bound to ${formatKeyCode(e.code)}`);
      }
    }, true);

    // Chat & Quick commands
    const sendChat = () => {
      const inp = document.getElementById('chat-input');
      const txt = inp.value.trim();
      if (txt && this.game) {
        this.game.handleChatCommand(txt);
        inp.value = '';
      }
      this.closeModals();
    };
    document.getElementById('btn-send-chat').addEventListener('click', sendChat);
    document.getElementById('chat-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') sendChat();
    });
    document.querySelectorAll('.cmd-chip[data-cmd]').forEach((chip) => {
      chip.addEventListener('click', () => {
        if (this.game) this.game.handleChatCommand(chip.dataset.cmd);
        this.closeModals();
      });
    });

    // Quick Time-of-Day buttons inside Pause Menu
    document.querySelectorAll('.pause-time-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (this.game) {
          const ok = this.game.handleChatCommand(`/time set ${btn.dataset.time}`);
          if (ok) {
            this.closeModals();
            this.toast(`Time set to ${btn.dataset.time.toUpperCase()}`);
          }
        }
      });
    });

    // Death screen
    document.getElementById('btn-death-respawn').addEventListener('click', async () => {
      if (this.game) {
        await this.game.requestRespawn();
      }
      document.getElementById('death-screen').classList.add('hidden');
    });
    document.getElementById('btn-death-title').addEventListener('click', () => {
      document.getElementById('death-screen').classList.add('hidden');
      if (this.game) this.game.quitToTitle();
    });

    // Classic Minecraft Create New World screen stone cycle/toggle controls!
    const cycleVal = (arr, cur) => arr[(arr.indexOf(cur) + 1) % arr.length];
    document.getElementById('new-world-name')?.addEventListener('input', () => this.syncCreateWorldUI());
    document.getElementById('cw-btn-mode')?.addEventListener('click', () => {
      this.cwState.mode = this.cwState.mode === 'survival' ? 'creative' : 'survival';
      if (this.cwState.mode === 'creative') this.cwState.allowCheats = true;
      this.sound.playPop();
      this.syncCreateWorldUI();
    });
    document.getElementById('cw-btn-difficulty')?.addEventListener('click', () => {
      this.cwState.difficulty = cycleVal(['peaceful', 'easy', 'normal', 'hard'], this.cwState.difficulty);
      this.sound.playPop();
      this.syncCreateWorldUI();
    });
    const toggleWorldType = () => {
      this.cwState.worldType = this.cwState.worldType === 'infinite' ? 'flat' : 'infinite';
      this.sound.playPop();
      this.syncCreateWorldUI();
    };
    document.getElementById('cw-btn-type')?.addEventListener('click', toggleWorldType);
    document.getElementById('cw-btn-type-2')?.addEventListener('click', toggleWorldType);
    const toggleCheats = () => {
      this.cwState.allowCheats = !this.cwState.allowCheats;
      this.sound.playPop();
      this.syncCreateWorldUI();
    };
    document.getElementById('cw-btn-cheats')?.addEventListener('click', toggleCheats);
    document.getElementById('cw-btn-cheats-2')?.addEventListener('click', toggleCheats);
    document.getElementById('cw-btn-structures')?.addEventListener('click', () => {
      this.cwState.generateStructures = !this.cwState.generateStructures;
      this.sound.playPop();
      this.syncCreateWorldUI();
    });
    document.getElementById('cw-btn-bonus')?.addEventListener('click', () => {
      this.cwState.bonusChest = !this.cwState.bonusChest;
      this.sound.playPop();
      this.syncCreateWorldUI();
    });
    document.getElementById('cw-btn-keep-inv')?.addEventListener('click', () => {
      this.cwState.keepInventory = !this.cwState.keepInventory;
      this.sound.playPop();
      this.syncCreateWorldUI();
    });
    document.getElementById('cw-btn-mob-rate')?.addEventListener('click', () => {
      this.cwState.mobSpawnRate = cycleVal([0, 0.5, 1, 1.8, 3], this.cwState.mobSpawnRate);
      this.sound.playPop();
      this.syncCreateWorldUI();
    });
    document.getElementById('cw-btn-hunger-rate')?.addEventListener('click', () => {
      this.cwState.hungerRate = cycleVal([0, 0.5, 1, 1.8, 3], this.cwState.hungerRate);
      this.sound.playPop();
      this.syncCreateWorldUI();
    });
    document.getElementById('cw-btn-farm-speed')?.addEventListener('click', () => {
      this.cwState.farmSpeed = cycleVal([0, 0.5, 1, 2, 4, 10], this.cwState.farmSpeed);
      this.sound.playPop();
      this.syncCreateWorldUI();
    });
    document.getElementById('cw-btn-world-border')?.addEventListener('click', () => {
      this.cwState.worldBorderEnabled = !this.cwState.worldBorderEnabled;
      this.sound.playPop();
      this.syncCreateWorldUI();
    });
    document.getElementById('cw-btn-border-size')?.addEventListener('click', () => {
      const presets = [512, 1024, 2048, 4096, 32, 64, 128, 256];
      this.cwState.worldBorderChunks = cycleVal(presets, this.cwState.worldBorderChunks);
      this.sound.playPop();
      this.syncCreateWorldUI();
    });
    document.getElementById('cw-btn-more')?.addEventListener('click', () => {
      this.sound.playPop();
      document.getElementById('cw-page-main')?.classList.add('hidden');
      document.getElementById('cw-page-more')?.classList.remove('hidden');
      this.syncCreateWorldUI();
    });
    document.getElementById('cw-btn-done')?.addEventListener('click', () => {
      this.sound.playPop();
      document.getElementById('cw-page-more')?.classList.add('hidden');
      document.getElementById('cw-page-main')?.classList.remove('hidden');
      this.syncCreateWorldUI();
    });

    // Create World button
    document.getElementById('btn-create-world').addEventListener('click', () => {
      const s = this.cwState;
      const name = document.getElementById('new-world-name')?.value.trim() || 'My World';
      const seed = document.getElementById('new-world-seed')?.value.trim() || String(Math.floor(Math.random() * 9999999));
      if (this.game) {
        this.game.startNewWorld({
          name,
          mode: s.mode,
          worldType: s.worldType,
          difficulty: s.difficulty,
          mobSpawnRate: Number.isFinite(s.mobSpawnRate) ? s.mobSpawnRate : 1.0,
          hungerRate: Number.isFinite(s.hungerRate) ? s.hungerRate : 1.0,
          farmSpeed: Number.isFinite(s.farmSpeed) ? s.farmSpeed : 1.0,
          generateStructures: s.generateStructures !== false,
          bonusChest: Boolean(s.bonusChest),
          keepInventory: Boolean(s.keepInventory),
          worldBorderEnabled: Boolean(s.worldBorderEnabled),
          worldBorderChunks: Math.max(16, Math.min(4096, Math.floor(Number(s.worldBorderChunks) || 512))),
          seed,
          allowCheats: Boolean(s.allowCheats)
        });
      }
    });
  }

  syncWorldRulesUI(meta) {
    if (!meta) return;
    const diffSel = document.getElementById('set-difficulty');
    if (diffSel) diffSel.value = meta.difficulty || 'normal';
    const mobSel = document.getElementById('set-mob-rate');
    if (mobSel) {
      const mr = typeof meta.mobSpawnRate === 'number' ? meta.mobSpawnRate : 1.0;
      const opts = [0, 0.5, 1, 1.8, 3];
      const closest = opts.reduce((a, b) => (Math.abs(b - mr) < Math.abs(a - mr) ? b : a), 1);
      mobSel.value = String(closest);
    }
    const hunSel = document.getElementById('set-hunger-rate');
    if (hunSel) {
      const hr = typeof meta.hungerRate === 'number' ? meta.hungerRate : 1.0;
      const opts = [0, 0.5, 1, 1.8, 3];
      const closest = opts.reduce((a, b) => (Math.abs(b - hr) < Math.abs(a - hr) ? b : a), 1);
      hunSel.value = String(closest);
    }
    const farmSel = document.getElementById('set-farm-speed');
    if (farmSel) {
      const fr = typeof meta.farmSpeed === 'number' ? meta.farmSpeed : 1.0;
      const opts = [0, 0.5, 1, 2, 4, 10];
      const closest = opts.reduce((a, b) => (Math.abs(b - fr) < Math.abs(a - fr) ? b : a), 1);
      farmSel.value = String(closest);
    }
    const kiEl = document.getElementById('set-keep-inventory');
    if (kiEl) kiEl.checked = Boolean(meta.keepInventory);
    const tKiEl = document.getElementById('title-set-keep-inventory');
    if (tKiEl) tKiEl.checked = Boolean(meta.keepInventory);
  }

  syncSettingsUI(settings) {
    const rdIdx = rdToIdx(settings.renderDistance);
    const rdText = rdLabel(settings.renderDistance);
    document.getElementById('set-render-dist').value = rdIdx;
    document.getElementById('val-render-dist').textContent = rdText;
    document.getElementById('set-sensitivity').value = settings.sensitivity;
    document.getElementById('val-sensitivity').textContent = settings.sensitivity.toFixed(1);
    document.getElementById('set-fov').value = settings.fov;
    document.getElementById('val-fov').textContent = settings.fov;
    const fsVal = typeof settings.flightSpeed === 'number' ? settings.flightSpeed : 1.0;
    const fsEl = document.getElementById('set-flight-speed');
    const fsLbl = document.getElementById('val-flight-speed');
    if (fsEl) fsEl.value = fsVal;
    if (fsLbl) fsLbl.textContent = fsVal.toFixed(1);
    const tFS = document.getElementById('title-set-flight-speed');
    const tFSLbl = document.getElementById('title-val-flight-speed');
    if (tFS) tFS.value = fsVal;
    if (tFSLbl) tFSLbl.textContent = fsVal.toFixed(1);
    document.getElementById('set-shaders').value = settings.shaders || 'ultra';
    document.getElementById('set-mc-ui').checked = settings.minecraftUI !== false;
    document.getElementById('set-large-ui').checked = settings.largeUI !== false;
    document.getElementById('set-biome-fx').checked = settings.biomeEffects !== false;
    const adpEl = document.getElementById('set-adaptive');
    if (adpEl) adpEl.checked = settings.adaptiveQuality !== false;
    const tAdpEl = document.getElementById('title-set-adaptive');
    if (tAdpEl) tAdpEl.checked = settings.adaptiveQuality !== false;
    document.getElementById('set-control-style').value = settings.controlStyle;
    const scEl = document.getElementById('set-show-coords');
    if (scEl) scEl.checked = settings.showCoords !== false;
    const tScEl = document.getElementById('title-set-show-coords');
    if (tScEl) tScEl.checked = settings.showCoords !== false;
    const tlEl = document.getElementById('set-transparent-leaves');
    if (tlEl) tlEl.checked = settings.transparentLeaves !== false;
    const tTlEl = document.getElementById('title-set-transparent-leaves');
    if (tTlEl) tTlEl.checked = settings.transparentLeaves !== false;
    const kiEl = document.getElementById('set-keep-inventory');
    if (kiEl && !this.game?.worldMeta) kiEl.checked = Boolean(settings.keepInventory);
    const tKiEl = document.getElementById('title-set-keep-inventory');
    if (tKiEl) tKiEl.checked = Boolean(settings.keepInventory);
    document.getElementById('set-show-touch').checked = settings.showTouch;
    document.getElementById('set-sound').checked = settings.sound;
    const cheatCb = document.getElementById('set-allow-cheats');
    if (cheatCb) cheatCb.checked = Boolean(settings.allowCheats);
    const tCheatCb = document.getElementById('title-set-allow-cheats');
    if (tCheatCb) tCheatCb.checked = Boolean(settings.allowCheats);
    const farmVal = typeof settings.farmSpeed === 'number' ? settings.farmSpeed : 1.0;
    const farmOpts = [0, 0.5, 1, 2, 4, 10];
    const farmClosest = farmOpts.reduce((a, b) => (Math.abs(b - farmVal) < Math.abs(a - farmVal) ? b : a), 1);
    const setFarmEl = document.getElementById('set-farm-speed');
    if (setFarmEl) setFarmEl.value = String(farmClosest);
    const titleFarmEl = document.getElementById('title-set-farm-speed');
    if (titleFarmEl) titleFarmEl.value = String(farmClosest);
    this.cwState.allowCheats = Boolean(settings.allowCheats);
    if (settings.difficulty) this.cwState.difficulty = settings.difficulty;
    if (typeof settings.mobSpawnRate === 'number') this.cwState.mobSpawnRate = settings.mobSpawnRate;
    if (typeof settings.hungerRate === 'number') this.cwState.hungerRate = settings.hungerRate;
    this.cwState.farmSpeed = farmClosest;
    if (typeof settings.keepInventory === 'boolean') this.cwState.keepInventory = settings.keepInventory;
    this.syncCreateWorldUI();
    const tShaders = document.getElementById('title-set-shaders');
    if (tShaders) tShaders.value = settings.shaders || 'ultra';
    const tRD = document.getElementById('title-set-render-dist');
    const tRDVal = document.getElementById('title-val-render-dist');
    if (tRD) tRD.value = rdIdx;
    if (tRDVal) tRDVal.textContent = rdText;
    this.renderKeybindsUI(settings.keybinds);
  }

  cancelKeybindListen() {
    this.listeningKeybind = null;
    if (this.game && this.game.controls) this.game.controls.rebinding = false;
  }

  renderKeybindsUI(keybinds) {
    const kb = { ...DEFAULT_KEYBINDS, ...(keybinds || {}) };
    for (const containerId of ['keybinds-list', 'title-keybinds-list']) {
      const list = document.getElementById(containerId);
      if (!list) continue;
      list.innerHTML = '';
      for (const act of KEYBIND_ACTIONS) {
        const row = document.createElement('div');
        row.className = 'keybind-row';
        const lbl = document.createElement('span');
        lbl.className = 'keybind-label';
        lbl.textContent = act.label;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'keybind-btn';
        const isListening = this.listeningKeybind === act.id;
        if (isListening) btn.classList.add('listening');
        btn.textContent = isListening ? 'Press key...' : formatKeyCode(kb[act.id]);
        btn.addEventListener('click', () => {
          if (this.listeningKeybind === act.id) {
            this.cancelKeybindListen();
            this.renderKeybindsUI(kb);
            return;
          }
          this.listeningKeybind = act.id;
          if (this.game && this.game.controls) this.game.controls.rebinding = true;
          this.renderKeybindsUI(kb);
        });
        row.append(lbl, btn);
        list.appendChild(row);
      }
    }
  }

  syncCheatUI(allowed) {
    const flag = Boolean(allowed);
    const cb = document.getElementById('set-allow-cheats');
    if (cb) cb.checked = flag;
    const tcb = document.getElementById('title-set-allow-cheats');
    if (tcb) tcb.checked = flag;
    const modeBtn = document.getElementById('btn-toggle-mode');
    if (modeBtn) modeBtn.classList.toggle('cheat-locked', !flag);
    const note = document.getElementById('pause-time-cheat-note');
    if (note) note.textContent = flag ? '(Cheats ON)' : '(Requires Cheats)';
    document.querySelectorAll('.pause-time-btn').forEach((b) => {
      b.classList.toggle('cheat-locked', !flag);
    });
    document.querySelectorAll('.cmd-chip[data-cheat="true"]').forEach((c) => {
      c.classList.toggle('cheat-locked', !flag);
    });
    const banner = document.getElementById('chat-cheats-banner');
    const txt = document.getElementById('chat-cheats-text');
    if (banner && txt) {
      banner.classList.toggle('cheats-on', flag);
      txt.textContent = flag
        ? 'Cheats Enabled — /give, /effect, /time & /gamemode unlocked'
        : 'Cheats Disabled — Enable "Allow Cheats" in Settings for /commands';
    }
  }

  renderSavedWorlds(worlds) {
    const list = document.getElementById('saved-worlds-list');
    list.innerHTML = '';
    if (!worlds || worlds.length === 0) {
      list.innerHTML = '<div class="empty-worlds">No saved worlds yet. Create one to begin!</div>';
      return;
    }
    for (const w of worlds) {
      const card = document.createElement('div');
      card.className = 'world-card';
      const dateStr = w.updatedAt ? new Date(w.updatedAt).toLocaleDateString() : '';
      const diffLbl = (w.difficulty || 'normal').toUpperCase();
      card.innerHTML = `
        <div class="world-card-info">
          <div class="world-card-name">${this.escapeHtml(w.name)}</div>
          <div class="world-card-meta">${w.mode.toUpperCase()} • ${diffLbl} • ${w.worldType || 'infinite'} • Seed: ${w.seed} • ${dateStr}</div>
        </div>
        <div class="world-card-actions">
          <button class="mc-btn primary sm play-btn">Play</button>
          <button class="mc-btn danger sm del-btn" title="Delete"><img class="px-ui-icon close-px" src="${this.textures.getUiIcon('close')}" alt="Delete" /></button>
        </div>
      `;
      card.querySelector('.play-btn').addEventListener('click', () => {
        if (this.game) this.game.loadSavedWorld(w.id);
      });
      card.querySelector('.del-btn').addEventListener('click', () => {
        if (this.game) this.game.deleteSavedWorld(w.id);
      });
      list.appendChild(card);
    }
  }

  escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  showTitleScreen(show) {
    document.getElementById('title-screen').classList.toggle('hidden', !show);
    document.getElementById('hud').classList.toggle('hidden', show);
    if (show) {
      this.showTitleView('home');
    } else {
      // Release the Title Screen's 2nd WebGL context completely during gameplay so iPad Safari NEVER evicts main WebGL or skin textures!
      this._disposeTitle3DPreview();
    }
  }

  // Called when returning from iOS/iPadOS background or WebGL context restore so Inventory 2D canvas & icons repaint cleanly
  onResumeFromBackground(refreshIcons = false) {
    this._inv2d = null;
    this.cancelInventoryDrag();
    if (refreshIcons && this.game && this.game.running) {
      this.updateHotbar();
      if (this.activeModal === 'inventory-modal') this.renderInventoryModal();
      else if (this.activeModal === 'crafting-modal') this.renderCraftingModal();
      else if (this.activeModal === 'chest-modal') this.renderChestModal();
      else if (this.activeModal === 'furnace-modal') this.renderFurnaceModal();
    } else if (this.activeModal === 'inventory-modal') {
      this.renderPlayerPreview();
    }
  }

  // --- HUD ---
  buildHotbarDOM() {
    const container = document.getElementById('hotbar-slots');
    container.innerHTML = '';
    for (let i = 0; i < 9; i++) {
      const slot = document.createElement('div');
      slot.className = 'hotbar-slot';
      slot.dataset.idx = i;
      slot.addEventListener('click', () => {
        if (this.game) {
          this.game.inventory.selected = i;
          this.updateHotbar();
        }
      });
      container.appendChild(slot);
    }
  }

  renderSlotContent(el, item) {
    el.innerHTML = '';
    if (!item || !ITEMS[item.id]) return;
    const def = ITEMS[item.id];
    const img = document.createElement('img');
    img.className = 'slot-icon';
    img.src = this.textures.getIcon(item.id);
    img.alt = def.name;
    el.appendChild(img);

    if (item.count > 1) {
      const cnt = document.createElement('span');
      cnt.className = 'slot-count';
      cnt.textContent = item.count;
      el.appendChild(cnt);
    }

    if (item.durability !== undefined && def.durability) {
      const pct = Math.max(0, Math.min(100, (item.durability / def.durability) * 100));
      if (pct < 100) {
        const bar = document.createElement('div');
        bar.className = 'slot-durability';
        const fill = document.createElement('div');
        fill.className = 'slot-durability-fill';
        fill.style.width = `${pct}%`;
        fill.style.background = pct < 25 ? '#ff5252' : pct < 55 ? '#ffd54f' : '#52e052';
        bar.appendChild(fill);
        el.appendChild(bar);
      }
    }
  }

  updateHotbar() {
    if (!this.game) return;
    const inv = this.game.inventory;
    const slots = this._hotbarSlotEls || (this._hotbarSlotEls = document.querySelectorAll('#hotbar-slots .hotbar-slot'));
    for (let i = 0; i < slots.length; i++) {
      const el = slots[i];
      el.classList.toggle('selected', i === inv.selected);
      this.renderSlotContent(el, inv.slots[i]);
    }
    const held = inv.getHeldDef();
    const heldName = held ? held.name : '';
    const heldEl = this._heldItemNameEl || (this._heldItemNameEl = document.getElementById('held-item-name'));
    if (heldEl && heldEl.textContent !== heldName) heldEl.textContent = heldName;
  }

  updateStats(force = false) {
    if (!this.game || !this.game.player) return;
    const p = this.game.player;
    const isSurvival = p.mode === 'survival';
    const def = this.game.inventory.getArmorDefense();
    const airState = (p.headInWater || p.air < p.maxAir) ? Math.round(p.air * 4) : -1;
    const key = `${p.mode}|${p.flying?1:0}|${Math.ceil(p.hp)}|${Math.ceil(p.hunger)}|${def}|${airState}|${p.xp}|${p.level}`;
    if (!force && key === this._lastStatsKey) return;
    this._lastStatsKey = key;

    this.dom.survBars.classList.toggle('hidden', !isSurvival);
    if (this.dom.modeBadge) {
      if (p.flying) {
        this.dom.modeBadge.innerHTML = `${p.mode.toUpperCase()} <img class="px-ui-icon inline-px" src="${this.textures.getUiIcon('wing')}" alt="" />`;
      } else {
        this.dom.modeBadge.textContent = p.mode.toUpperCase();
      }
    }
    if (!isSurvival) return;

    const icons = this.textures.hudIcons || {};
    // Reuse existing <img> nodes in place to avoid tearing down/rebuilding 20+ DOM nodes on every HP/hunger tick
    const makePxRow = (el, keys, lowAlert = false) => {
      el.classList.toggle('low-alert', lowAlert);
      const count = keys.length;
      while (el.children.length > count) el.removeChild(el.lastChild);
      for (let i = 0; i < count; i++) {
        const k = keys[i];
        let img = el.children[i];
        if (!img) {
          img = document.createElement('img');
          img.className = 'hud-px-icon';
          img.alt = '';
          el.appendChild(img);
        }
        if (img._iconKey !== k) {
          img._iconKey = k;
          img.src = icons[k] || '';
        }
      }
    };

    // Pixel-Art Hearts (10 hearts for 20 HP)
    const hpKeys = [];
    for (let i = 0; i < 10; i++) {
      const v = p.hp - i * 2;
      hpKeys.push(v >= 2 ? 'heart_full' : v >= 1 ? 'heart_half' : 'heart_empty');
    }
    makePxRow(this.dom.healthBar, hpKeys, p.hp <= 4);

    // Pixel-Art Food / Hunger Drumsticks (right-to-left like Minecraft!)
    const foodKeys = [];
    for (let i = 9; i >= 0; i--) {
      const v = p.hunger - i * 2;
      foodKeys.push(v >= 2 ? 'food_full' : v >= 1 ? 'food_half' : 'food_empty');
    }
    makePxRow(this.dom.hungerBar, foodKeys, p.hunger <= 4);

    // Pixel-Art Armor Shields
    const armEl = this.dom.armorBar;
    if (def > 0) {
      const armKeys = [];
      for (let i = 0; i < 10; i++) {
        const v = def - i * 2;
        if (v >= 2) armKeys.push('armor_full');
        else if (v >= 1) armKeys.push('armor_half');
      }
      makePxRow(armEl, armKeys, false);
    } else {
      armEl.innerHTML = '';
    }

    // Pixel-Art Water / Air Bubbles when underwater
    const airEl = this.dom.airBar;
    if (airState >= 0) {
      airEl.classList.remove('hidden');
      const fullBubbles = Math.floor(p.air);
      const hasPop = (p.air - fullBubbles) > 0.05;
      const bubKeys = [];
      for (let i = 0; i < fullBubbles; i++) bubKeys.push('bubble_full');
      if (hasPop && bubKeys.length < 10) bubKeys.push('bubble_pop');
      makePxRow(airEl, bubKeys, p.air <= 2);
    } else {
      airEl.classList.add('hidden');
      airEl.innerHTML = '';
    }

    // Pixel-Art Segmented XP Level Bar
    const needed = 10 + p.level * 5;
    this.dom.xpFill.style.width = `${Math.min(100, (p.xp / needed) * 100)}%`;
    this._renderPixelXpLevel(p.level);
  }

  updateTopHUD(player, biomeName, sky, fps) {
    const x = Math.floor(player.pos.x);
    const y = Math.floor(player.pos.y);
    const z = Math.floor(player.pos.z);
    const coords = `${x}, ${y}, ${z}`;
    if (coords !== this._lastCoords) {
      this._lastCoords = coords;
      this.dom.coords.textContent = coords;
    }
    if (biomeName !== this._lastBiome) {
      this._lastBiome = biomeName;
      this.dom.biome.textContent = biomeName;
    }
    const timeStr = sky.getFormattedTime();
    if (timeStr !== this._lastTime) {
      this._lastTime = timeStr;
      this.dom.time.textContent = timeStr;
    }
    const fpsStr = `${fps} FPS`;
    if (fpsStr !== this._lastFps) {
      this._lastFps = fpsStr;
      this.dom.fps.textContent = fpsStr;
    }
  }

  // Dynamic context-aware buttons: PLACE <-> USE <-> EAT and MINE <-> DAMAGE!
  updateActionButtons(placeMode, damageMode) {
    const mode = typeof placeMode === 'boolean' ? (placeMode ? 'use' : 'place') : (placeMode || 'place');
    if (mode !== this._lastPlaceMode) {
      this._lastPlaceMode = mode;
      if (this.dom.btnPlace) {
        this.dom.btnPlace.classList.toggle('mode-use', mode === 'use');
        this.dom.btnPlace.classList.toggle('mode-eat', mode === 'eat');
        this.dom.btnPlace.classList.toggle('mode-pickup', mode === 'pickup');
        this.dom.btnPlace.classList.toggle('mode-till', mode === 'till' || mode === 'plant' || mode === 'path');
        const lblMap = { use: 'USE', eat: 'EAT', pickup: 'PICK UP', till: 'TILL', path: 'PATH', plant: 'PLANT', place: 'PLACE' };
        this.dom.btnPlaceLbl.textContent = lblMap[mode] || 'PLACE';
        const iconKey = mode === 'use' || mode === 'pickup' || mode === 'till' || mode === 'path' ? 'use' : (mode === 'eat' ? 'eat' : 'place');
        this.dom.btnPlaceIcon.src = this.textures.getUiIcon(iconKey);
      }
    }
    if (damageMode !== this._lastBreakMode) {
      this._lastBreakMode = damageMode;
      if (this.dom.btnBreak) {
        this.dom.btnBreak.classList.toggle('mode-damage', damageMode);
        this.dom.btnBreakLbl.textContent = damageMode ? 'DAMAGE' : 'MINE';
        this.dom.btnBreakIcon.src = this.textures.getUiIcon(damageMode ? 'damage' : 'mine');
      }
    }
  }

  updateMiningRing(progress, isEating = false) {
    const active = progress > 0 && progress < 1;
    if (!active) {
      if (this._miningRingVisible !== false) {
        this._miningRingVisible = false;
        this._miningRingEating = false;
        this._miningRingOffset = -1;
        this.dom.breakRing.classList.add('hidden');
        this.dom.breakRing.classList.remove('eating');
      }
      return;
    }
    const ring = this.dom.breakRing;
    if (this._miningRingVisible !== true) {
      this._miningRingVisible = true;
      ring.classList.remove('hidden');
    }
    const eatBool = Boolean(isEating);
    if (this._miningRingEating !== eatBool) {
      this._miningRingEating = eatBool;
      ring.classList.toggle('eating', eatBool);
    }
    const offsetQ = Math.round(113.1 * (1 - progress) * 10) * 0.1;
    if (offsetQ !== this._miningRingOffset) {
      this._miningRingOffset = offsetQ;
      this.dom.breakFill.setAttribute('stroke-dashoffset', String(offsetQ));
    }
  }

  updateTargetTooltip(text) {
    if (text === this._lastTooltip) return;
    this._lastTooltip = text;
    const el = this.dom.tooltip;
    if (text) {
      el.textContent = text;
      el.classList.remove('hidden');
    } else {
      el.classList.add('hidden');
    }
  }

  flashDamage() {
    const el = document.getElementById('damage-overlay');
    el.classList.remove('hidden');
    clearTimeout(this._dmgTimer);
    this._dmgTimer = setTimeout(() => el.classList.add('hidden'), 240);
  }

  // Crisp Crosshair Hit Marker & Damage Pop UI when hitting another player!
  flashHitMarker(dmg = 2, targetName = '') {
    const hm = document.getElementById('hit-marker');
    const pop = document.getElementById('hit-dmg-pop');
    if (hm) {
      hm.classList.remove('hidden', 'hit-pop-anim');
      void hm.offsetWidth;
      hm.classList.add('hit-pop-anim');
      clearTimeout(this._hitMarkerTimer);
      this._hitMarkerTimer = setTimeout(() => {
        hm.classList.add('hidden');
        hm.classList.remove('hit-pop-anim');
      }, 220);
    }
    if (pop) {
      pop.textContent = targetName ? `-${dmg} HP • ${targetName}` : `-${dmg} HP`;
      pop.classList.remove('hidden', 'dmg-float-anim');
      void pop.offsetWidth;
      pop.classList.add('dmg-float-anim');
      clearTimeout(this._hitPopTimer);
      this._hitPopTimer = setTimeout(() => {
        pop.classList.add('hidden');
        pop.classList.remove('dmg-float-anim');
      }, 520);
    }
  }

  setUnderwater(isUnder) {
    const v = Boolean(isUnder);
    if (this._lastUnderwater === v) return;
    this._lastUnderwater = v;
    const el = this._uwOverlay || (this._uwOverlay = document.getElementById('underwater-overlay'));
    if (el) el.classList.toggle('hidden', !v);
  }

  setInLava(isLava) {
    const v = Boolean(isLava);
    if (this._lastInLava === v) return;
    this._lastInLava = v;
    const el = this._lavaOverlay || (this._lavaOverlay = document.getElementById('lava-overlay'));
    if (el) el.classList.toggle('hidden', !v);
  }

  _renderPixelXpLevel(level) {
    const el = this.dom.xpLevel;
    if (!el) return;
    const str = String(Math.max(0, Math.floor(Number(level) || 0)));
    if (this._lastXpLevelStr === str && el.querySelector('canvas.xp-px-canvas')) return;
    this._lastXpLevelStr = str;
    el.setAttribute('aria-label', `Level ${str}`);
    el.dataset.level = str;
    const DIGITS = {
      '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
      '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
      '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
      '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
      '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
      '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
      '6': ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
      '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
      '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
      '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100']
    };
    const scale = 2;
    const charW = 5;
    const charH = 7;
    const gap = 1;
    const pad = 1;
    const gridW = pad * 2 + str.length * charW + Math.max(0, str.length - 1) * gap;
    const gridH = pad * 2 + charH;
    let cv = el.querySelector('canvas.xp-px-canvas');
    if (!cv) {
      el.textContent = '';
      cv = document.createElement('canvas');
      cv.className = 'xp-px-canvas';
      el.appendChild(cv);
    }
    cv.width = gridW;
    cv.height = gridH;
    cv.style.width = `${gridW * scale}px`;
    cv.style.height = `${gridH * scale}px`;
    const g = cv.getContext('2d');
    g.imageSmoothingEnabled = false;
    g.clearRect(0, 0, gridW, gridH);

    // Pass 1: crisp 1-pixel solid dark outline around every lit pixel for max readability
    g.fillStyle = '#071602';
    for (let i = 0; i < str.length; i++) {
      const bm = DIGITS[str[i]] || DIGITS['0'];
      const ox = pad + i * (charW + gap);
      for (let ry = 0; ry < charH; ry++) {
        for (let rx = 0; rx < charW; rx++) {
          if (bm[ry][rx] !== '1') continue;
          const px0 = ox + rx;
          const py0 = pad + ry;
          g.fillRect(px0 - 1, py0, 3, 1);
          g.fillRect(px0, py0 - 1, 1, 3);
          g.fillRect(px0 - 1, py0 - 1, 3, 3);
        }
      }
    }
    // Pass 2: vibrant two-tone low-poly XP green fill (#bdff4a top highlight -> #78eb1c body -> #52bd0e base)
    for (let i = 0; i < str.length; i++) {
      const bm = DIGITS[str[i]] || DIGITS['0'];
      const ox = pad + i * (charW + gap);
      for (let ry = 0; ry < charH; ry++) {
        g.fillStyle = ry <= 1 ? '#c6ff5e' : (ry <= 4 ? '#80f524' : '#55c710');
        for (let rx = 0; rx < charW; rx++) {
          if (bm[ry][rx] === '1') g.fillRect(ox + rx, pad + ry, 1, 1);
        }
      }
    }
  }

  setOnFire(isBurning) {
    const v = Boolean(isBurning);
    if (this._lastOnFire === v) return;
    this._lastOnFire = v;
    const el = this._fireOverlay || (this._fireOverlay = document.getElementById('fire-overlay'));
    if (!el) return;
    if (v && !this._fireLayersReady && this.textures && this.textures.createLowPolyFireOverlayData) {
      this._fireLayersReady = true;
      const fd = this.textures.createLowPolyFireOverlayData();
      const b = el.querySelector('.fire-flames-back');
      const m = el.querySelector('.fire-flames-mid');
      const f = el.querySelector('.fire-flames-front');
      const e = el.querySelector('.fire-embers');
      if (b) b.style.backgroundImage = `url("${fd.back}")`;
      if (m) m.style.backgroundImage = `url("${fd.mid}")`;
      if (f) f.style.backgroundImage = `url("${fd.front}")`;
      if (e) e.style.backgroundImage = `url("${fd.embers}")`;
    }
    el.classList.toggle('hidden', !v);
  }

  setPortalOverlay(progress) {
    const p = Math.max(0, Math.min(1, Number(progress) || 0));
    const el = this._portalOverlay || (this._portalOverlay = document.getElementById('portal-overlay'));
    if (!el) return;
    if (p <= 0.01) {
      if (!el.classList.contains('hidden')) el.classList.add('hidden');
      el.style.opacity = '0';
    } else {
      if (el.classList.contains('hidden')) el.classList.remove('hidden');
      el.style.opacity = (0.28 + p * 0.72).toFixed(3);
    }
  }

  playSleepTransition() {
    const el = document.getElementById('sleep-overlay');
    if (!el) return;
    el.classList.remove('hidden', 'fade-out');
    clearTimeout(this._sleepT1);
    clearTimeout(this._sleepT2);
    this._sleepT1 = setTimeout(() => el.classList.add('fade-out'), 850);
    this._sleepT2 = setTimeout(() => {
      el.classList.add('hidden');
      el.classList.remove('fade-out');
    }, 1450);
  }

  updateEffectsHUD(statusEffects) {
    const el = this.dom.effectsHud;
    if (!el || !statusEffects) return;
    // Zero-alloc fast path when no potion effects are active (99% of frames)
    const s0 = Math.ceil(statusEffects.speed || 0);
    const s1 = Math.ceil(statusEffects.jump || 0);
    const s2 = Math.ceil(statusEffects.regen || 0);
    const s3 = Math.ceil(statusEffects.nightvision || 0);
    if (s0 <= 0 && s1 <= 0 && s2 <= 0 && s3 <= 0) {
      if (this._lastEffectsKey !== '') {
        this._lastEffectsKey = '';
        el.classList.add('hidden');
        el.innerHTML = '';
      }
      return;
    }
    const key = `${s0}|${s1}|${s2}|${s3}`;
    if (key === this._lastEffectsKey) return;
    this._lastEffectsKey = key;

    const secs = [s0, s1, s2, s3];
    const potionSrc = this.textures.getUiIcon('potion');
    let html = '';
    for (let i = 0; i < 4; i++) {
      if (secs[i] > 0) {
        html += `<div class="effect-pill"><img class="px-ui-icon inline-px" src="${potionSrc}" alt="" /><span>${HUD_EFFECT_NAMES[i]} ${secs[i]}s</span></div>`;
      }
    }
    el.classList.remove('hidden');
    el.innerHTML = html;
  }

  showDeathScreen(reason) {
    document.getElementById('death-reason').textContent = reason;
    document.getElementById('death-screen').classList.remove('hidden');
  }

  toast(msg) {
    const area = document.getElementById('toast-area');
    const div = document.createElement('div');
    div.className = 'toast';
    div.textContent = msg;
    area.appendChild(div);
    setTimeout(() => div.remove(), 2400);
  }

  addChatMessage(msg) {
    const log = document.getElementById('chat-log');
    const div = document.createElement('div');
    div.className = 'chat-msg';
    div.textContent = msg;
    log.appendChild(div);
    while (log.children.length > 6) log.firstChild.remove();
    setTimeout(() => div.remove(), 9000);
  }

  // --- MODALS ---
  closeModals() {
    this.cancelKeybindListen();
    if (this.activeModal === 'inventory-modal' || this.activeModal === 'crafting-modal') {
      this.returnCraftGridToInventory();
      this.pickedSource = null;
    }
    document.querySelectorAll('.modal-backdrop').forEach((m) => m.classList.add('hidden'));
    this.activeModal = null;
    this.activeFurnacePos = null;
    this.activeChestPos = null;
    this.cancelInventoryDrag();
    if (this.game && this.game.player && !this.game.player.dead) {
      this.game.controls.enabled = true;
      this.updateHotbar();
      this.updateStats();
    }
  }

  returnCraftGridToInventory() {
    if (!this.game) return;
    for (let i = 0; i < 9; i++) {
      const slot = this.craftGrid[i];
      if (slot && slot.id && slot.count > 0) {
        const res = this.game.inventory.addItemPartial
          ? this.game.inventory.addItemPartial(slot.id, slot.count, slot.durability)
          : { remaining: this.game.inventory.addItem(slot.id, slot.count) ? 0 : slot.count };
        // If inventory is full, drop leftover crafting items into the world instead of deleting them!
        if (res.remaining > 0 && this.game.dropInventoryStack) {
          this.game.dropInventoryStack({ ...slot, count: res.remaining });
        }
        this.craftGrid[i] = null;
      }
    }
  }

  openModal(id) {
    this.closeModals();
    this.activeModal = id;
    document.getElementById(id).classList.remove('hidden');
    if (this.game) {
      this.game.controls.enabled = false;
      this.game.controls.resetInputs();
      if (document.pointerLockElement) {
        try { document.exitPointerLock(); } catch {}
      }
    }
  }

  openPause() {
    if (this.activeModal) {
      this.closeModals();
      return;
    }
    this.openModal('pause-modal');
    if (this.game) {
      this.syncCheatUI(this.game.areCheatsAllowed());
      this.renderKeybindsUI(this.game.settings.keybinds);
      this.syncMultiplayerUI(this.game.multiplayer);
    }
  }

  openChat() {
    this.openModal('chat-modal');
    if (this.game) this.syncCheatUI(this.game.areCheatsAllowed());
    setTimeout(() => document.getElementById('chat-input').focus(), 40);
  }

  openInventory(isTable = false) {
    if (!isTable && this.activeModal === 'inventory-modal') {
      this.closeModals();
      return;
    }
    if (isTable && this.activeModal === 'crafting-modal') {
      this.closeModals();
      return;
    }
    this.isCraftingTable = isTable;
    this.pickedSource = null;

    if (isTable) {
      this.openModal('crafting-modal');
      document.getElementById('craft-book-panel')?.classList.add('hidden');
      document.getElementById('btn-craft-book')?.classList.remove('active');
      this.renderCraftingModal();
      return;
    }

    this.openModal('inventory-modal');
    const isCreative = this.game && this.game.player.mode === 'creative';
    const creBtn = document.getElementById('btn-inv-creative');
    if (creBtn) creBtn.classList.toggle('hidden', !isCreative);

    // Start with the authentic classic Inventory screen cleanly framed (drawer closed by default!)
    this._invDrawerMode = null;
    document.getElementById('inv-book-panel')?.classList.add('hidden');
    document.getElementById('btn-inv-book')?.classList.remove('active');
    document.getElementById('btn-inv-creative')?.classList.remove('active');
    this.renderInventoryModal();
  }

  refreshActiveContainerModal() {
    // Never destroy/rebuild container slot DOM while the user is mid-drag — defer until pointerup!
    if (this._dragState && this._dragState.active) {
      this._pendingModalRefresh = true;
      return;
    }
    this._pendingModalRefresh = false;
    if (this.activeModal === 'inventory-modal') this.renderInventoryModal();
    else if (this.activeModal === 'crafting-modal') this.renderCraftingModal();
    else if (this.activeModal === 'chest-modal') this.renderChestModal();
    else if (this.activeModal === 'furnace-modal') this.renderFurnaceModal();
    if (this.game && this.game.player) {
      if (this.game.player.updateHeldItem) this.game.player.updateHeldItem();
      if (this.game.player.updateArmorVisuals) this.game.player.updateArmorVisuals();
    }
    this.updateHotbar();
    this.updateStats();
  }

  // Ultra-Fast Zero-WebGL-Overhead 2D Pixel-Art Steve + Live Equipped Armor Preview inside Inventory!
  // Eliminates spawning a 2nd WebGLRenderer & cross-context texture contention (instant 0ms armor equip on iPad & Desktop!)
  _ensureInv3DPreview() {
    if (this._inv2d) return this._inv2d;
    const canvas = document.getElementById('inv-steve-canvas');
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = false;
    this._inv2d = { canvas, ctx };
    return this._inv2d;
  }

  _drawInv3DFrame() {
    if (this.activeModal !== 'inventory-modal' || !this.game) {
      this._stevePreviewRAF = null;
      return;
    }
    const pv = this._ensureInv3DPreview();
    if (!pv) {
      this._stevePreviewRAF = null;
      return;
    }

    this._steveLookX += (this._steveTargetX - this._steveLookX) * 0.22;
    this._steveLookY += (this._steveTargetY - this._steveLookY) * 0.22;
    this._paintInvSteve2D(pv.ctx, pv.canvas.width, pv.canvas.height);

    // Only keep animating while cursor is smoothly settling; pauses cleanly when idle (0% CPU!)
    if (Math.abs(this._steveTargetX - this._steveLookX) > 0.008 || Math.abs(this._steveTargetY - this._steveLookY) > 0.008) {
      this._stevePreviewRAF = requestAnimationFrame(() => this._drawInv3DFrame());
    } else {
      this._stevePreviewRAF = null;
    }
  }

  _paintInvSteve2D(ctx, W, H) {
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#080a0f';
    ctx.fillRect(0, 0, W, H);

    // Subtle ground pedestal shadow
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.fillRect(24, H - 22, W - 48, 8);

    const skinId = getSavedPlayerSkin() || 'steve';
    const sTex = this.textures && this.textures.getPlayerSkinTextures ? this.textures.getPlayerSkinTextures(skinId) : null;
    const hex = (n, fb) => (typeof n === 'number' ? '#' + n.toString(16).padStart(6, '0') : fb);
    const skinCol = hex(sTex?.skinHex, '#c6906c');
    const shirtCol = hex(sTex?.sleeveHex, '#14a6ad');
    const pantCol = hex(sTex?.pantHex, '#262169');
    const shoeCol = hex(sTex?.shoeHex, '#303030');
    const slim = Boolean(sTex?.slimArms);

    const armPals = {
      leather: { base: '#965c34', dark: '#63391c', light: '#bc7c4d', rim: '#d9a473', buckle: '#c8b282' },
      iron:    { base: '#cfd6de', dark: '#8c96a3', light: '#edf2f7', rim: '#ffffff', buckle: '#555d69' },
      golden:  { base: '#f2c12e', dark: '#b3740e', light: '#ffe36e', rim: '#fff9c4', buckle: '#d93829' },
      diamond: { base: '#38d9e0', dark: '#148d9c', light: '#8ef8fc', rim: '#e0ffff', buckle: '#1a4966' }
    };
    const tierOf = (it) => {
      if (!it || !it.id) return null;
      if (it.id.startsWith('diamond')) return 'diamond';
      if (it.id.startsWith('iron')) return 'iron';
      if (it.id.startsWith('golden') || it.id.startsWith('gold')) return 'golden';
      if (it.id.startsWith('leather')) return 'leather';
      return null;
    };
    const arm = (this.game && this.game.inventory && this.game.inventory.armor) || [];
    const tHelm = tierOf(arm[0]);
    const tChest = tierOf(arm[1]);
    const tLeg = tierOf(arm[2]);
    const tBoot = tierOf(arm[3]);

    const cx = Math.round(W * 0.5 + this._steveLookX * 3);
    const headOffX = Math.round(this._steveLookX * 4);
    const headOffY = Math.round(this._steveLookY * 3);
    const u = 5; // 5px per Minecraft voxel unit -> 32 units = 160px tall cleanly centered in 128x196!
    const topY = 18;
    const armW = slim ? 16 : 20;

    // 1. Legs (y = 20..32 -> 12 units = 60px)
    const legY = topY + 20 * u;
    const legW = 4 * u;
    const legH = 12 * u;
    for (const side of [-1, 1]) {
      const lx = side < 0 ? cx - legW : cx;
      if (sTex && sTex.legFront && sTex.legFront.image) {
        ctx.drawImage(sTex.legFront.image, lx, legY, legW, legH);
      } else {
        ctx.fillStyle = pantCol;
        ctx.fillRect(lx, legY, legW, legH - 12);
        ctx.fillStyle = shoeCol;
        ctx.fillRect(lx, legY + legH - 12, legW, 12);
      }
      // Subtle center seam between legs
      ctx.fillStyle = 'rgba(0,0,0,0.22)';
      ctx.fillRect(cx - 1, legY, 2, legH);

      // Leggings overlay
      if (tLeg) {
        const p = armPals[tLeg];
        ctx.fillStyle = p.base;
        ctx.fillRect(lx - 1, legY, legW + 2, 38);
        ctx.fillStyle = p.light;
        ctx.fillRect(lx + 4, legY + 4, legW - 8, 24);
        ctx.fillStyle = p.rim;
        ctx.fillRect(lx + 5, legY + 18, legW - 10, 5);
        ctx.fillStyle = p.dark;
        ctx.fillRect(lx - 1, legY, legW + 2, 4);
        ctx.fillRect(lx - 1, legY + 34, legW + 2, 4);
      }
      // Boots overlay
      if (tBoot) {
        const p = armPals[tBoot];
        const by = legY + legH - 20;
        ctx.fillStyle = p.base;
        ctx.fillRect(lx - 2, by, legW + 4, 21);
        ctx.fillStyle = p.light;
        ctx.fillRect(lx - 2, by, legW + 4, 5);
        ctx.fillStyle = p.rim;
        ctx.fillRect(lx + 4, by + 6, legW - 8, 6);
        ctx.fillStyle = p.dark;
        ctx.fillRect(lx - 2, by + 16, legW + 4, 5);
      }
    }

    // 2. Torso (8x12 units = 40x60px)
    const torsoW = 8 * u;
    const torsoH = 12 * u;
    const torsoX = cx - (torsoW >> 1);
    const torsoY = topY + 8 * u;
    if (sTex && sTex.torsoFront && sTex.torsoFront.image) {
      ctx.drawImage(sTex.torsoFront.image, torsoX, torsoY, torsoW, torsoH);
    } else {
      ctx.fillStyle = shirtCol;
      ctx.fillRect(torsoX, torsoY, torsoW, torsoH);
    }
    // Waist leggings belt
    if (tLeg) {
      const p = armPals[tLeg];
      ctx.fillStyle = p.dark;
      ctx.fillRect(torsoX - 1, torsoY + torsoH - 9, torsoW + 2, 10);
      ctx.fillStyle = p.buckle;
      ctx.fillRect(cx - 5, torsoY + torsoH - 8, 10, 7);
    }
    // Chestplate overlay
    if (tChest) {
      const p = armPals[tChest];
      ctx.fillStyle = p.base;
      ctx.fillRect(torsoX - 2, torsoY - 1, torsoW + 4, torsoH + 2);
      ctx.fillStyle = p.dark;
      ctx.fillRect(cx - 10, torsoY - 1, 20, 10); // collar notch
      ctx.fillStyle = p.light;
      ctx.fillRect(torsoX + 4, torsoY + 10, torsoW - 8, 16);
      ctx.fillStyle = p.rim;
      ctx.fillRect(torsoX + 9, torsoY + 14, torsoW - 18, 5);
      ctx.fillStyle = p.dark;
      ctx.fillRect(torsoX - 2, torsoY + 45, torsoW + 4, 10);
      ctx.fillStyle = p.buckle;
      ctx.fillRect(cx - 5, torsoY + 45, 10, 10);
    }

    // 3. Arms (left & right beside torso)
    for (const side of [-1, 1]) {
      const ax = side < 0 ? torsoX - armW - 1 : torsoX + torsoW + 1;
      const ay = torsoY;
      if (sTex && sTex.armFront && sTex.armFront.image) {
        ctx.drawImage(sTex.armFront.image, ax, ay, armW, torsoH);
      } else {
        ctx.fillStyle = shirtCol;
        ctx.fillRect(ax, ay, armW, 20);
        ctx.fillStyle = skinCol;
        ctx.fillRect(ax, ay + 20, armW, torsoH - 20);
      }
      // Pauldron overlay when chestplate equipped
      if (tChest) {
        const p = armPals[tChest];
        ctx.fillStyle = p.base;
        ctx.fillRect(ax - 2, ay - 2, armW + 4, 28);
        ctx.fillStyle = p.rim;
        ctx.fillRect(ax - 2, ay - 2, armW + 4, 5);
        ctx.fillStyle = p.light;
        ctx.fillRect(ax + 3, ay + 5, armW - 6, 13);
        ctx.fillStyle = p.dark;
        ctx.fillRect(ax - 2, ay + 21, armW + 4, 5);
      }
    }

    // 4. Head (8x8 units = 40x40px, gently looking toward cursor!)
    const headS = 8 * u;
    const headX = cx - (headS >> 1) + headOffX;
    const headY = topY + headOffY;
    if (sTex && sTex.headFront && sTex.headFront.image) {
      ctx.drawImage(sTex.headFront.image, headX, headY, headS, headS);
    } else {
      ctx.fillStyle = skinCol;
      ctx.fillRect(headX, headY, headS, headS);
    }
    // Helmet overlay (with open face visor so eyes & expression remain crisp!)
    if (tHelm) {
      const p = armPals[tHelm];
      const hx = headX - 3, hy = headY - 3, hs = headS + 6;
      ctx.fillStyle = p.base;
      ctx.fillRect(hx, hy, hs, 16); // brow crown
      ctx.fillStyle = p.light;
      ctx.fillRect(hx, hy, hs, 5);
      ctx.fillStyle = p.rim;
      ctx.fillRect(hx + 6, hy + 5, hs - 12, 5);
      ctx.fillStyle = p.dark;
      ctx.fillRect(hx, hy + 12, hs, 4);
      // Noseguard & cheek guards
      ctx.fillStyle = p.base;
      ctx.fillRect(hx + (hs >> 1) - 5, hy + 12, 10, 10);
      ctx.fillStyle = p.dark;
      ctx.fillRect(hx + (hs >> 1) - 5, hy + 18, 10, 4);
      ctx.fillStyle = p.base;
      ctx.fillRect(hx, hy + 15, 6, 16);
      ctx.fillRect(hx + hs - 6, hy + 15, 6, 16);
      ctx.fillStyle = p.dark;
      ctx.fillRect(hx, hy + 28, 6, 4);
      ctx.fillRect(hx + hs - 6, hy + 28, 6, 4);
    }
  }

  renderPlayerPreview() {
    if (!this.game || this.activeModal !== 'inventory-modal') return;
    const pv = this._ensureInv3DPreview();
    if (!pv) return;
    this._paintInvSteve2D(pv.ctx, pv.canvas.width, pv.canvas.height);
  }

  _bindCraftOutputSlot(outEl, size) {
    const inv = this.game.inventory;
    const matched = matchCraftingGrid(this.craftGrid.slice(0, size * size), size);
    this.renderSlotContent(outEl, matched ? { id: matched.out, count: matched.count } : null);
    outEl.classList.toggle('mc-craft-ready', !!matched);
    outEl.onclick = (e) => {
      if (!matched) return;
      const craftOnce = () => {
        const curMatch = matchCraftingGrid(this.craftGrid.slice(0, size * size), size);
        if (!curMatch || curMatch.out !== matched.out) return false;
        if (!inv.addItem(curMatch.out, curMatch.count)) {
          this.toast('Inventory full');
          return false;
        }
        for (let i = 0; i < size * size; i++) {
          if (this.craftGrid[i]) {
            this.craftGrid[i].count--;
            if (this.craftGrid[i].count <= 0) this.craftGrid[i] = null;
          }
        }
        return true;
      };
      if (e && e.shiftKey) {
        let crafted = 0;
        while (crafted < 64 && craftOnce()) crafted++;
        if (crafted > 0) this.sound.playCraft();
      } else {
        if (craftOnce()) this.sound.playCraft();
      }
      this.refreshActiveContainerModal();
      if (this._invDrawerMode === 'recipes') this.renderRecipeBook(false);
      if (!document.getElementById('craft-book-panel')?.classList.contains('hidden')) this.renderRecipeBook(true);
    };
  }

  renderInventoryModal() {
    if (!this.game) return;
    const inv = this.game.inventory;

    // Cursor info & Trash active state
    const curEl = document.getElementById('selected-cursor-info');
    const trashEl = document.getElementById('inv-trash-slot');
    if (this.pickedSource) {
      const it = this.getSlotByRef(this.pickedSource);
      const itDef = it ? ITEMS[it.id] : null;
      if (curEl) curEl.textContent = itDef ? `Selected: ${itDef.name} — tap slot or Trash` : '';
      if (trashEl) trashEl.classList.toggle('ready-delete', !!itDef);
      if (!itDef) this.pickedSource = null;
    } else {
      if (curEl) curEl.textContent = '';
      if (trashEl) trashEl.classList.remove('ready-delete');
    }

    // 4 Vertical Classic Armor Slots
    const armorGrid = document.getElementById('armor-slots');
    if (armorGrid) {
      armorGrid.innerHTML = '';
      const armorPlaceholders = ['slot_helmet', 'slot_chestplate', 'slot_leggings', 'slot_boots'];
      for (let i = 0; i < 4; i++) {
        const el = document.createElement('div');
        el.className = 'mc-classic-slot';
        if (this.pickedSource && this.pickedSource.type === 'armor' && this.pickedSource.index === i) el.classList.add('picked');
        if (inv.armor[i]) this.renderSlotContent(el, inv.armor[i]);
        else el.innerHTML = `<img class="slot-placeholder-px" src="${this.textures.getUiIcon(armorPlaceholders[i])}" alt="" />`;
        this.attachSlotInteractions(el, { type: 'armor', index: i });
        armorGrid.appendChild(el);
      }
    }

    // Live Pixel-Art Steve Character Preview
    this.renderPlayerPreview();

    // Classic Offhand / Shield Slot (bind listeners once — never cloneNode/replace mid-interaction!)
    const offEl = document.getElementById('offhand-slot');
    if (offEl) {
      if (!offEl._slotBound) {
        offEl._slotBound = true;
        this.attachSlotInteractions(offEl, { type: 'offhand', index: 0 });
      }
      offEl.classList.toggle('picked', !!(this.pickedSource && this.pickedSource.type === 'offhand'));
      if (inv.offhand) {
        this.renderSlotContent(offEl, inv.offhand);
      } else {
        offEl.innerHTML = `<svg viewBox="0 0 16 16" shape-rendering="crispEdges" class="slot-placeholder-svg" aria-hidden="true"><path d="M3 2h10v6h-1v2h-1v2h-2v2H7v-2H5v-2H4V8H3V2zm1 1v5h1v2h1v2h2v1h0v-1h2v-2h1V8h1V3H4z" fill="#525252"/></svg>`;
      }
    }

    // 2×2 Hand Crafting Grid
    const cg = document.getElementById('craft-grid-2x2');
    if (cg) {
      cg.innerHTML = '';
      for (let i = 0; i < 4; i++) {
        const el = document.createElement('div');
        el.className = 'mc-classic-slot';
        if (this.pickedSource && this.pickedSource.type === 'craft' && this.pickedSource.index === i) el.classList.add('picked');
        this.renderSlotContent(el, this.craftGrid[i]);
        this.attachSlotInteractions(el, { type: 'craft', index: i });
        cg.appendChild(el);
      }
    }

    // 2×2 Craft Output
    const outEl = document.getElementById('craft-output-2x2');
    if (outEl) this._bindCraftOutputSlot(outEl, 2);

    // Main Inventory (9..35)
    const mainGrid = document.getElementById('main-inv-grid');
    if (mainGrid) {
      mainGrid.innerHTML = '';
      for (let i = 9; i < 36; i++) {
        const el = document.createElement('div');
        el.className = 'mc-classic-slot';
        if (this.pickedSource && this.pickedSource.type === 'inv' && this.pickedSource.index === i) el.classList.add('picked');
        this.renderSlotContent(el, inv.slots[i]);
        this.attachSlotInteractions(el, { type: 'inv', index: i });
        mainGrid.appendChild(el);
      }
    }

    // Hotbar (0..8)
    const hbGrid = document.getElementById('modal-hotbar-grid');
    if (hbGrid) {
      hbGrid.innerHTML = '';
      for (let i = 0; i < 9; i++) {
        const el = document.createElement('div');
        el.className = 'mc-classic-slot';
        if (this.pickedSource && this.pickedSource.type === 'inv' && this.pickedSource.index === i) el.classList.add('picked');
        this.renderSlotContent(el, inv.slots[i]);
        this.attachSlotInteractions(el, { type: 'inv', index: i });
        hbGrid.appendChild(el);
      }
    }
  }

  renderCraftingModal() {
    if (!this.game) return;
    const inv = this.game.inventory;

    const curEl = document.getElementById('craft-cursor-info');
    if (curEl) {
      if (this.pickedSource) {
        const it = this.getSlotByRef(this.pickedSource);
        const itDef = it ? ITEMS[it.id] : null;
        curEl.textContent = itDef ? `— Selected: ${itDef.name}` : '';
        if (!itDef) this.pickedSource = null;
      } else {
        curEl.textContent = '';
      }
    }

    // 3×3 Crafting Grid
    const cg = document.getElementById('craft-grid-3x3');
    if (cg) {
      cg.innerHTML = '';
      for (let i = 0; i < 9; i++) {
        const el = document.createElement('div');
        el.className = 'mc-classic-slot';
        if (this.pickedSource && this.pickedSource.type === 'craft' && this.pickedSource.index === i) el.classList.add('picked');
        this.renderSlotContent(el, this.craftGrid[i]);
        this.attachSlotInteractions(el, { type: 'craft', index: i });
        cg.appendChild(el);
      }
    }

    // 3×3 Craft Output
    const outEl = document.getElementById('craft-output-3x3');
    if (outEl) this._bindCraftOutputSlot(outEl, 3);

    // Main Inventory (9..35)
    const mainGrid = document.getElementById('craft-player-inv');
    if (mainGrid) {
      mainGrid.innerHTML = '';
      for (let i = 9; i < 36; i++) {
        const el = document.createElement('div');
        el.className = 'mc-classic-slot';
        if (this.pickedSource && this.pickedSource.type === 'inv' && this.pickedSource.index === i) el.classList.add('picked');
        this.renderSlotContent(el, inv.slots[i]);
        this.attachSlotInteractions(el, { type: 'inv', index: i });
        mainGrid.appendChild(el);
      }
    }

    // Hotbar (0..8)
    const hbGrid = document.getElementById('craft-player-hotbar');
    if (hbGrid) {
      hbGrid.innerHTML = '';
      for (let i = 0; i < 9; i++) {
        const el = document.createElement('div');
        el.className = 'mc-classic-slot';
        if (this.pickedSource && this.pickedSource.type === 'inv' && this.pickedSource.index === i) el.classList.add('picked');
        this.renderSlotContent(el, inv.slots[i]);
        this.attachSlotInteractions(el, { type: 'inv', index: i });
        hbGrid.appendChild(el);
      }
    }
  }

  bindInventoryDragAndTrash() {
    const trashEl = document.getElementById('inv-trash-slot');
    if (trashEl) {
      trashEl.addEventListener('click', () => {
        if (this._suppressNextClick) return;
        if (this.pickedSource) {
          this.deleteSlotItem(this.pickedSource);
        } else {
          this.toast('Drag an item here or tap an item first to delete');
        }
      });
    }

    window.addEventListener('pointermove', (e) => {
      const st = this._dragState;
      if (!st || e.pointerId !== st.pointerId) return;

      if (!st.active) {
        const dist = Math.hypot(e.clientX - st.startX, e.clientY - st.startY);
        if (dist < 8) return;
        st.active = true;
        if (st.srcEl) st.srcEl.classList.add('dragging-src');
        const ghost = document.getElementById('drag-ghost');
        if (ghost) {
          this.renderSlotContent(ghost, st.item);
          ghost.classList.remove('hidden');
          ghost.style.left = `${e.clientX}px`;
          ghost.style.top = `${e.clientY}px`;
        }
        document.getElementById('inv-trash-slot')?.classList.add('drag-active');
      }

      if (st.active) {
        e.preventDefault();
        const ghost = document.getElementById('drag-ghost');
        if (ghost) {
          ghost.style.left = `${e.clientX}px`;
          ghost.style.top = `${e.clientY}px`;
        }
        const rawEl = document.elementFromPoint(e.clientX, e.clientY);
        const dropTarget = rawEl?.closest('[data-slot-type], #inv-trash-slot') || null;
        if (st.hoverEl !== dropTarget) {
          if (st.hoverEl) st.hoverEl.classList.remove('drag-over');
          st.hoverEl = dropTarget;
          if (st.hoverEl) st.hoverEl.classList.add('drag-over');
        }
      }
    }, { passive: false });

    const finishDrag = (e) => {
      const st = this._dragState;
      if (!st || e.pointerId !== st.pointerId) return;
      const wasActive = st.active;
      const srcRef = st.ref;
      this.cancelInventoryDrag();

      if (wasActive && e.type === 'pointerup') {
        this._suppressNextClick = true;
        setTimeout(() => { this._suppressNextClick = false; }, 90);

        const rawEl = document.elementFromPoint(e.clientX, e.clientY);
        const target = rawEl?.closest('[data-slot-type], #inv-trash-slot');
        if (!target) {
          // Released outside the inventory/container window -> drop the dragged item stack into the world!
          const insideWindow = rawEl && rawEl.closest('.mc-classic-panel, .mc-classic-shell, .modal-card, .mc-modal-box');
          if (!insideWindow) {
            this.dropSlotItem(srcRef);
          }
          return;
        }

        if (target.id === 'inv-trash-slot' || target.dataset.dropTrash === 'true') {
          this.deleteSlotItem(srcRef);
        } else if (target.dataset.slotType) {
          const dstRef = { type: target.dataset.slotType, index: Number(target.dataset.slotIndex) };
          if (dstRef.type !== srcRef.type || dstRef.index !== srcRef.index) {
            this.moveOrSwapSlot(srcRef, dstRef, false);
          } else if (this._pendingModalRefresh) {
            this.refreshActiveContainerModal();
          }
        }
      } else if (this._pendingModalRefresh) {
        this.refreshActiveContainerModal();
      }
    };

    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
    window.addEventListener('blur', () => this.cancelInventoryDrag());
  }

  cancelInventoryDrag() {
    const st = this._dragState;
    if (st) {
      if (st.srcEl) st.srcEl.classList.remove('dragging-src');
      if (st.hoverEl) st.hoverEl.classList.remove('drag-over');
    }
    this._dragState = null;
    document.getElementById('drag-ghost')?.classList.add('hidden');
    const trashEl = document.getElementById('inv-trash-slot');
    if (trashEl) trashEl.classList.remove('drag-active', 'drag-over');
  }

  attachSlotInteractions(el, ref, customClick = null) {
    el.dataset.slotType = ref.type;
    el.dataset.slotIndex = String(ref.index);
    el.addEventListener('pointerdown', (e) => {
      if (e.button && e.button !== 0) return;
      const item = this.getSlotByRef(ref);
      if (!item) return;
      this._dragState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        ref,
        item,
        srcEl: el,
        hoverEl: null,
        active: false
      };
    });
    // Authentic Minecraft right-click: place 1 item from selected slot into crafting/inventory slot!
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (this.pickedSource && (this.pickedSource.type !== ref.type || this.pickedSource.index !== ref.index)) {
        this.moveOrSwapSlot(this.pickedSource, ref, true, true);
      }
    });
    el.addEventListener('click', () => {
      if (this._suppressNextClick) return;
      if (customClick) customClick();
      else this.handleSlotClick(ref);
    });
  }

  deleteSlotItem(ref) {
    const item = this.getSlotByRef(ref);
    if (!item) return;
    const def = ITEMS[item.id];
    const label = def ? def.name : item.id;
    const qty = item.count > 1 ? `${item.count}× ` : '';
    this.setSlotByRef(ref, null);
    this.pickedSource = null;
    this.sound.playPop();
    this.toast(`Deleted ${qty}${label}`);
    this.refreshActiveContainerModal();
  }

  dropSlotItem(ref) {
    const item = this.getSlotByRef(ref);
    if (!item || !this.game || !this.game.dropInventoryStack) return;
    const def = ITEMS[item.id];
    const label = def ? def.name : item.id;
    const qty = item.count > 1 ? `${item.count}× ` : '';
    const dropped = { ...item };
    this.setSlotByRef(ref, null);
    this.pickedSource = null;
    this.game.dropInventoryStack(dropped);
    this.toast(`Dropped ${qty}${label}`);
    this.refreshActiveContainerModal();
  }

  moveOrSwapSlot(srcRef, dstRef, singleCraft = true, forceSingle = false) {
    const src = this.getSlotByRef(srcRef);
    const dst = this.getSlotByRef(dstRef);
    if (!src) return;

    // Furnace output is take-only (authentic Minecraft!)
    if (dstRef.type === 'furnace_out') {
      this.toast('Cannot place items into furnace output');
      this.pickedSource = null;
      this.refreshActiveContainerModal();
      return;
    }

    // Armor slot validation (both directions — never swap a non-armor block into an armor slot!)
    if (dstRef.type === 'armor') {
      const def = ITEMS[src.id];
      if (!def || def.armorSlot !== dstRef.index) {
        this.toast('Cannot equip that here');
        this.pickedSource = null;
        this.refreshActiveContainerModal();
        return;
      }
    }
    if (srcRef.type === 'armor' && dst) {
      const dstDef = ITEMS[dst.id];
      if (!dstDef || dstDef.armorSlot !== srcRef.index) {
        this.toast('Cannot equip that here');
        this.pickedSource = null;
        this.refreshActiveContainerModal();
        return;
      }
    }

    // Furnace fuel validation (both directions!)
    if (dstRef.type === 'furnace_fuel' && !FUEL_VALUES[src.id]) {
      this.toast('That item cannot be used as fuel');
      this.pickedSource = null;
      this.refreshActiveContainerModal();
      return;
    }
    if (srcRef.type === 'furnace_fuel' && dst && !FUEL_VALUES[dst.id]) {
      this.toast('That item cannot be used as fuel');
      this.pickedSource = null;
      this.refreshActiveContainerModal();
      return;
    }

    // If tapping/right-clicking into craft grid (or forceSingle) and src has >1, place 1 item for authentic Minecraft pattern crafting!
    const srcMax = (ITEMS[src.id] && ITEMS[src.id].stackSize) || 64;
    if ((forceSingle || (singleCraft && dstRef.type === 'craft')) && src.count > 1 && (!dst || dst.id === src.id)) {
      if (!dst || dst.count < srcMax) {
        src.count -= 1;
        if (!dst) this.setSlotByRef(dstRef, { ...src, count: 1 });
        else dst.count += 1;
        if (src.count <= 0) this.setSlotByRef(srcRef, null);
      }
    } else if (dst && src.id === dst.id && srcMax > 1) {
      // Merge stacks
      const move = Math.min(srcMax - dst.count, src.count);
      dst.count += move;
      src.count -= move;
      if (src.count <= 0) this.setSlotByRef(srcRef, null);
      this.pickedSource = null;
    } else {
      // Cannot swap an item into furnace_out even from reverse drag
      if (srcRef.type === 'furnace_out' && dst) {
        this.toast('Drop furnace output into an empty or matching slot');
        this.pickedSource = null;
        this.refreshActiveContainerModal();
        return;
      }
      // Swap
      this.setSlotByRef(dstRef, src);
      this.setSlotByRef(srcRef, dst);
      this.pickedSource = null;
    }

    // Sync chest edits over Multiplayer when dragging/swapping in a chest!
    if ((srcRef.type === 'chest' || dstRef.type === 'chest') && this.activeChestPos && this.game?.multiplayer?.isActive()) {
      const chest = this.game.world.chests.get(this.activeChestPos);
      if (chest) this.game.multiplayer.sendChest(this.activeChestPos, chest);
    }

    this.sound.playPop();
    this.refreshActiveContainerModal();
  }

  getSlotByRef(ref) {
    if (!ref || !this.game) return null;
    if (ref.type === 'inv') return this.game.inventory.slots[ref.index];
    if (ref.type === 'armor') return this.game.inventory.armor[ref.index];
    if (ref.type === 'offhand') return this.game.inventory.offhand;
    if (ref.type === 'craft') return this.craftGrid[ref.index];
    if (ref.type === 'chest' && this.activeChestPos) {
      const chest = this.game.world.chests.get(this.activeChestPos);
      return chest ? chest[ref.index] : null;
    }
    if (this.activeFurnacePos) {
      const f = this.game.world.furnaces.get(this.activeFurnacePos);
      if (!f) return null;
      if (ref.type === 'furnace_in') return f.input;
      if (ref.type === 'furnace_fuel') return f.fuel;
      if (ref.type === 'furnace_out') return f.output;
    }
    return null;
  }

  setSlotByRef(ref, val) {
    if (!ref || !this.game) return;
    if (ref.type === 'inv') this.game.inventory.slots[ref.index] = val;
    else if (ref.type === 'armor') this.game.inventory.armor[ref.index] = val;
    else if (ref.type === 'offhand') this.game.inventory.offhand = val;
    else if (ref.type === 'craft') this.craftGrid[ref.index] = val;
    else if (ref.type === 'chest' && this.activeChestPos) {
      const chest = this.game.world.chests.get(this.activeChestPos);
      if (chest) chest[ref.index] = val;
    } else if (this.activeFurnacePos) {
      const f = this.game.world.furnaces.get(this.activeFurnacePos);
      if (!f) return;
      if (ref.type === 'furnace_in') f.input = val;
      else if (ref.type === 'furnace_fuel') f.fuel = val;
      else if (ref.type === 'furnace_out') f.output = val;
    }
  }

  handleSlotClick(ref) {
    if (!this.pickedSource) {
      const cur = this.getSlotByRef(ref);
      if (cur) this.pickedSource = ref;
      this.refreshActiveContainerModal();
    } else if (this.pickedSource.type === ref.type && this.pickedSource.index === ref.index) {
      this.pickedSource = null;
      this.refreshActiveContainerModal();
    } else {
      this.moveOrSwapSlot(this.pickedSource, ref, true);
    }
  }

  // Authentic Minecraft Recipe Book Auto-Fill: places the exact recipe pattern into the 2×2 or 3×3 grid!
  loadRecipeIntoGrid(recipe, isTable) {
    if (!this.game) return false;
    const size = isTable ? 3 : 2;
    if (recipe.table && !isTable) return false;

    const inv = this.game.inventory;
    // Return any current craft grid items first so all player items are available
    this.returnCraftGridToInventory();
    if (!canCraftRecipe(recipe, inv, isTable)) {
      this.refreshActiveContainerModal();
      return false;
    }

    const takeOneFromInv = (req) => {
      for (let i = 0; i < inv.slots.length; i++) {
        const s = inv.slots[i];
        if (s && matchesItemTag(s.id, req)) {
          const id = s.id;
          s.count -= 1;
          if (s.count <= 0) inv.slots[i] = null;
          return id;
        }
      }
      return null;
    };

    if (recipe.pattern) {
      for (let r = 0; r < recipe.pattern.length; r++) {
        for (let c = 0; c < recipe.pattern[r].length; c++) {
          const ch = recipe.pattern[r][c];
          if (ch === ' ') continue;
          const req = recipe.map[ch];
          const taken = takeOneFromInv(req);
          if (taken) {
            this.craftGrid[r * size + c] = { id: taken, count: 1 };
          }
        }
      }
    } else if (recipe.ingredients) {
      let slotIdx = 0;
      for (const [req, cnt] of Object.entries(recipe.ingredients)) {
        for (let k = 0; k < cnt && slotIdx < size * size; k++) {
          const taken = takeOneFromInv(req);
          if (taken) {
            this.craftGrid[slotIdx++] = { id: taken, count: 1 };
          }
        }
      }
    }

    this.pickedSource = null;
    this.sound.playPop();
    this.refreshActiveContainerModal();
    this.renderRecipeBook(isTable);
    return true;
  }

  renderRecipeBook(isTable = this.isCraftingTable) {
    if (!this.game) return;
    const listId = isTable ? 'craft-recipe-list' : 'recipe-list';
    const searchId = isTable ? 'craft-recipe-search' : 'recipe-search';
    const list = document.getElementById(listId);
    if (!list) return;
    list.innerHTML = '';
    const q = (document.getElementById(searchId)?.value || '').trim().toLowerCase();

    const sorted = [...RECIPES]
      .filter((r) => {
        if (r.table && !isTable) return false;
        if (!q) return true;
        const def = ITEMS[r.out];
        return def && (def.name.toLowerCase().includes(q) || def.id.includes(q));
      })
      .sort((a, b) => {
        const ca = canCraftRecipe(a, this.game.inventory, isTable) ? 0 : 1;
        const cb = canCraftRecipe(b, this.game.inventory, isTable) ? 0 : 1;
        return ca - cb;
      });

    for (const r of sorted) {
      const ok = canCraftRecipe(r, this.game.inventory, isTable);
      const outDef = ITEMS[r.out];
      if (!outDef) continue;

      const costStr = Object.entries(r.cost)
        .map(([k, n]) => `${n}× ${k === 'any_planks' ? 'Planks' : (k === 'any_wool' ? 'Wool' : (ITEMS[k]?.name || k))}`)
        .join(', ');

      const card = document.createElement('button');
      card.type = 'button';
      card.className = `mc-recipe-row ${ok ? 'craftable' : 'disabled'}`;
      card.innerHTML = `
        <img src="${this.textures.getIcon(r.out)}" alt="" />
        <div>
          <div class="mc-recipe-row-name">${outDef.name}${r.count > 1 ? ` ×${r.count}` : ''}</div>
          <div class="mc-recipe-row-cost">${costStr}</div>
        </div>
      `;
      card.addEventListener('click', () => {
        if (!this.loadRecipeIntoGrid(r, isTable)) {
          this.toast(`Need: ${costStr}`);
        }
      });
      list.appendChild(card);
    }
  }

  renderCreativeCatalog(query) {
    const cat = document.getElementById('creative-catalog');
    if (!cat) return;
    cat.innerHTML = '';
    const q = (query || '').trim().toLowerCase();
    const activeCat = this.creativeCategory || 'all';
    let shown = 0;

    for (const def of Object.values(ITEMS)) {
      if (def.hiddenFromCreative) continue;
      if (activeCat !== 'all' && getItemCategory(def) !== activeCat) continue;
      if (q && !def.name.toLowerCase().includes(q) && !def.id.includes(q)) continue;

      shown++;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'creative-tile';
      card.title = def.name;
      const img = document.createElement('img');
      img.className = 'creative-tile-icon';
      img.src = this.textures.getIcon(def.id);
      img.alt = def.name;
      const lbl = document.createElement('span');
      lbl.className = 'creative-tile-name';
      lbl.textContent = def.name;
      card.append(img, lbl);

      card.addEventListener('click', () => {
        if (this.game) {
          const amt = this.creativeGiveStack ? (def.stackSize || 64) : 1;
          const ok = this.game.inventory.addItem(def.id, amt);
          this.sound.playPop();
          this.renderInventoryModal();
          this.updateHotbar();
          this.toast(ok ? `Added ${amt > 1 ? `${amt}× ` : ''}${def.name}` : 'Inventory full — tap Clear to make room');
        }
      });
      cat.appendChild(card);
    }

    const cntLbl = document.getElementById('creative-count-label');
    if (cntLbl) {
      cntLbl.textContent = `${shown} item${shown === 1 ? '' : 's'} shown — tap any tile to add`;
    }
  }

  // --- FURNACE (Authentic Classic Minecraft Furnace GUI!) ---
  openFurnace(posKey) {
    this.openModal('furnace-modal');
    this.activeFurnacePos = posKey;
    const panel = document.getElementById('furnace-book-panel');
    if (panel) panel.classList.add('hidden');
    document.getElementById('btn-furnace-book')?.classList.remove('active');
    this.renderFurnaceModal();
  }

  renderFurnaceRecipeBook() {
    if (!this.game || !this.activeFurnacePos) return;
    const f = this.game.world.furnaces.get(this.activeFurnacePos);
    const list = document.getElementById('furnace-book-list');
    if (!f || !list) return;
    const inv = this.game.inventory;
    list.innerHTML = '';

    for (const [inId, outId] of Object.entries(SMELTING_RECIPES)) {
      const inDef = ITEMS[inId];
      const outDef = ITEMS[outId];
      if (!inDef || !outDef) continue;
      let have = 0;
      for (const s of inv.slots) {
        if (s && s.id === inId) have += s.count;
      }

      const row = document.createElement('button');
      row.type = 'button';
      row.className = `furnace-book-row ${have > 0 ? 'available' : 'missing'}`;
      row.innerHTML = `
        <img src="${this.textures.getIcon(inId)}" alt="${inDef.name}" />
        <span class="fb-arrow">→</span>
        <img src="${this.textures.getIcon(outId)}" alt="${outDef.name}" />
        <span class="fb-name">${outDef.name}</span>
      `;
      row.addEventListener('click', () => {
        if (have <= 0) {
          this.toast(`Need ${inDef.name} to smelt`);
          return;
        }
        // Auto-load matching input from inventory
        for (let i = 0; i < 36; i++) {
          const s = inv.slots[i];
          if (s && s.id === inId && (!f.input || f.input.id === inId)) {
            const max = inDef.stackSize || 64;
            const cur = f.input ? f.input.count : 0;
            const move = Math.min(max - cur, s.count);
            if (move > 0) {
              if (!f.input) f.input = { id: inId, count: move };
              else f.input.count += move;
              s.count -= move;
              if (s.count <= 0) inv.slots[i] = null;
            }
          }
        }
        // Also auto-load fuel if furnace has none yet
        if (!f.fuel) {
          for (let i = 0; i < 36; i++) {
            const s = inv.slots[i];
            if (s && FUEL_VALUES[s.id]) {
              f.fuel = { id: s.id, count: s.count };
              inv.slots[i] = null;
              break;
            }
          }
        }
        this.sound.playPop();
        this.renderFurnaceModal();
        this.renderFurnaceRecipeBook();
        this.updateHotbar();
      });
      list.appendChild(row);
    }
  }

  renderFurnaceModal(tickOnly = false) {
    if (!this.game || !this.activeFurnacePos) return;
    const f = this.game.world.furnaces.get(this.activeFurnacePos);
    if (!f) return;
    const inv = this.game.inventory;

    const flame = document.getElementById('furnace-flame');
    if (flame) flame.classList.toggle('lit', f.burnTime > 0);
    const burnPct = f.burnMax > 0 ? Math.max(0, Math.min(100, (f.burnTime / f.burnMax) * 100)) : 0;
    const cookPct = Math.max(0, Math.min(100, (f.cookTime / 5.0) * 100));
    const fuelBar = document.getElementById('furnace-fuel-bar');
    const cookBar = document.getElementById('furnace-cook-bar');
    if (fuelBar) fuelBar.style.height = `${burnPct}%`;
    if (cookBar) cookBar.style.width = `${cookPct}%`;

    // Never replace slot DOM nodes while pointer is down or actively dragging, or during tick-only updates if stacks are unchanged!
    if (this._dragState) return;
    const fSig = `${f.input ? `${f.input.id}:${f.input.count}` : ''}|${f.fuel ? `${f.fuel.id}:${f.fuel.count}` : ''}|${f.output ? `${f.output.id}:${f.output.count}` : ''}`;
    if (tickOnly && this._lastFurnaceSig === fSig) return;
    this._lastFurnaceSig = fSig;

    const resetSlotNode = (id, ref, item, onTap) => {
      const oldEl = document.getElementById(id);
      if (!oldEl) return;
      const el = oldEl.cloneNode(false);
      oldEl.parentNode.replaceChild(el, oldEl);
      this.renderSlotContent(el, item);
      this.attachSlotInteractions(el, ref, onTap);
    };

    resetSlotNode('furnace-input', { type: 'furnace_in', index: 0 }, f.input, () => {
      if (f.input && inv.addItem(f.input.id, f.input.count)) {
        f.input = null;
        this.sound.playPop();
        this.renderFurnaceModal();
        this.updateHotbar();
      }
    });
    resetSlotNode('furnace-fuel', { type: 'furnace_fuel', index: 0 }, f.fuel, () => {
      if (f.fuel && inv.addItem(f.fuel.id, f.fuel.count)) {
        f.fuel = null;
        this.sound.playPop();
        this.renderFurnaceModal();
        this.updateHotbar();
      }
    });
    resetSlotNode('furnace-output', { type: 'furnace_out', index: 0 }, f.output, () => {
      if (f.output && inv.addItem(f.output.id, f.output.count)) {
        f.output = null;
        this.sound.playPop();
        this.renderFurnaceModal();
        this.updateHotbar();
      }
    });

    const bindFurnaceSlot = (i, parent) => {
      const el = document.createElement('div');
      el.className = 'mc-classic-slot';
      this.renderSlotContent(el, inv.slots[i]);
      this.attachSlotInteractions(el, { type: 'inv', index: i }, () => {
        const s = inv.slots[i];
        if (!s) return;
        const max = (ITEMS[s.id] && ITEMS[s.id].stackSize) || 64;
        if (SMELTING_RECIPES[s.id] && (!f.input || (f.input.id === s.id && f.input.count < max))) {
          const cur = f.input ? f.input.count : 0;
          const move = Math.min(max - cur, s.count);
          if (!f.input) f.input = { id: s.id, count: move };
          else f.input.count += move;
          s.count -= move;
          if (s.count <= 0) inv.slots[i] = null;
          this.sound.playPop();
        } else if (FUEL_VALUES[s.id] && (!f.fuel || (f.fuel.id === s.id && f.fuel.count < max))) {
          const cur = f.fuel ? f.fuel.count : 0;
          const move = Math.min(max - cur, s.count);
          if (!f.fuel) f.fuel = { id: s.id, count: move };
          else f.fuel.count += move;
          s.count -= move;
          if (s.count <= 0) inv.slots[i] = null;
          this.sound.playPop();
        } else {
          this.toast('Not smeltable or fuel');
        }
        this.renderFurnaceModal();
        this.updateHotbar();
      });
      parent.appendChild(el);
    };

    const invGrid = document.getElementById('furnace-player-inv');
    const hbGrid = document.getElementById('furnace-player-hotbar');
    if (invGrid) {
      invGrid.innerHTML = '';
      for (let i = 9; i < 36; i++) bindFurnaceSlot(i, invGrid);
    }
    if (hbGrid) {
      hbGrid.innerHTML = '';
      for (let i = 0; i < 9; i++) bindFurnaceSlot(i, hbGrid);
    }
  }

  // --- CHEST (Authentic Classic Minecraft Chest GUI with Full Drag-and-Drop!) ---
  openChest(posKey) {
    this.openModal('chest-modal');
    this.activeChestPos = posKey;
    this.renderChestModal();
  }

  renderChestModal() {
    if (!this.game || !this.activeChestPos) return;
    const chest = this.game.world.chests.get(this.activeChestPos);
    if (!chest) return;
    const inv = this.game.inventory;

    const cGrid = document.getElementById('chest-grid');
    cGrid.innerHTML = '';
    for (let i = 0; i < 27; i++) {
      const el = document.createElement('div');
      el.className = 'mc-classic-slot';
      this.renderSlotContent(el, chest[i]);
      this.attachSlotInteractions(el, { type: 'chest', index: i }, () => {
        if (chest[i] && inv.addItem(chest[i].id, chest[i].count)) {
          chest[i] = null;
          this.sound.playPop();
          this.renderChestModal();
          this.updateHotbar();
          if (this.game?.multiplayer?.isActive()) {
            this.game.multiplayer.sendChest(this.activeChestPos, chest);
          }
        }
      });
      cGrid.appendChild(el);
    }

    const bindChestPlayerSlot = (i, parent) => {
      const el = document.createElement('div');
      el.className = 'mc-classic-slot';
      this.renderSlotContent(el, inv.slots[i]);
      this.attachSlotInteractions(el, { type: 'inv', index: i }, () => {
        const s = inv.slots[i];
        if (!s) return;
        const max = (ITEMS[s.id] && ITEMS[s.id].stackSize) || 64;
        // 1. Merge into existing partial stacks inside the chest first
        if (max > 1) {
          for (let ci = 0; ci < 27 && s.count > 0; ci++) {
            const cs = chest[ci];
            if (cs && cs.id === s.id && cs.count < max) {
              const add = Math.min(max - cs.count, s.count);
              cs.count += add;
              s.count -= add;
            }
          }
        }
        // 2. Place remaining into first empty chest slot
        if (s.count > 0) {
          const emptyIdx = chest.findIndex((c) => !c);
          if (emptyIdx !== -1) {
            chest[emptyIdx] = { ...s };
            s.count = 0;
          } else {
            this.toast('Chest is full');
          }
        }
        if (s.count <= 0) inv.slots[i] = null;
        this.sound.playPop();
        this.renderChestModal();
        this.updateHotbar();
        if (this.game?.multiplayer?.isActive()) {
          this.game.multiplayer.sendChest(this.activeChestPos, chest);
        }
      });
      parent.appendChild(el);
    };

    const pGrid = document.getElementById('chest-player-inv');
    const hbGrid = document.getElementById('chest-player-hotbar');
    if (pGrid) {
      pGrid.innerHTML = '';
      for (let i = 9; i < 36; i++) bindChestPlayerSlot(i, pGrid);
    }
    if (hbGrid) {
      hbGrid.innerHTML = '';
      for (let i = 0; i < 9; i++) bindChestPlayerSlot(i, hbGrid);
    }
  }

  // --- MODS & ADD-ONS ---
  openModsModal() {
    this.openModal('mods-modal');
    this.renderModsUI();
  }

  renderModsUI() {
    if (!this.game || !this.game.mods) return;
    const mods = this.game.mods;
    const countEl = document.getElementById('title-mod-count');
    if (countEl) countEl.textContent = mods.getActiveCount();

    const minimapWrap = document.getElementById('minimap-wrap');
    if (minimapWrap) minimapWrap.classList.toggle('hidden', !mods.isEnabled('minimap'));

    for (const containerId of ['title-mods-list', 'ingame-mods-list']) {
      const wrap = document.getElementById(containerId);
      if (!wrap) continue;
      wrap.innerHTML = '';
      for (const m of MOD_LIST) {
        const isOn = mods.isEnabled(m.id);
        const card = document.createElement('button');
        card.className = `mod-card ${isOn ? 'enabled' : ''}`;
        card.innerHTML = `
          <div class="mod-card-left">
            <img class="px-ui-icon mod-px" src="${this.textures.getUiIcon(m.icon)}" alt="" />
            <div>
              <div class="mod-name">${m.name}</div>
              <div class="mod-desc">${m.desc}</div>
            </div>
          </div>
          <span class="mod-pill">${isOn ? 'ON' : 'OFF'}</span>
        `;
        card.addEventListener('click', () => {
          mods.setEnabled(m.id, !isOn);
          this.sound.playPop();
          this.renderModsUI();
          this.toast(`${m.name}: ${!isOn ? 'ON' : 'OFF'}`);
        });
        wrap.appendChild(card);
      }
    }
  }

  // --- VILLAGER TRADING ---
  openTradeModal(villager) {
    this.activeVillager = villager;
    this.openModal('trade-modal');
    const prof = villager.profession || 'Farmer';
    document.getElementById('trade-modal-title').textContent = `Villager Trade — ${prof}`;
    this.renderTradeModal(prof);
  }

  renderTradeModal(prof) {
    if (!this.game) return;
    const inv = this.game.inventory;
    const list = document.getElementById('trade-list');
    list.innerHTML = '';
    const trades = VILLAGER_TRADES[prof] || VILLAGER_TRADES.Farmer;

    for (const tr of trades) {
      let have = 0;
      for (const s of inv.slots) {
        if (s && s.id === tr.give) have += s.count;
      }
      const canTrade = have >= tr.giveCount;
      const giveDef = ITEMS[tr.give];
      const getDef = ITEMS[tr.get];
      if (!giveDef || !getDef) continue;

      const row = document.createElement('button');
      row.className = `trade-row ${canTrade ? 'available' : 'disabled'}`;
      row.innerHTML = `
        <div class="trade-side">
          <img src="${this.textures.getIcon(tr.give)}" alt="" />
          <span>${tr.giveCount}× ${giveDef.name}</span>
        </div>
        <img class="px-ui-icon arrow-px" src="${this.textures.getUiIcon('arrow_right_gold')}" alt="" />
        <div class="trade-side">
          <img src="${this.textures.getIcon(tr.get)}" alt="" />
          <span>${tr.getCount}× ${getDef.name}</span>
        </div>
      `;
      row.addEventListener('click', () => {
        if (!canTrade) {
          this.toast(`Need ${tr.giveCount}× ${giveDef.name}`);
          return;
        }
        let rem = tr.giveCount;
        for (let i = 0; i < inv.slots.length && rem > 0; i++) {
          const s = inv.slots[i];
          if (s && s.id === tr.give) {
            const take = Math.min(s.count, rem);
            s.count -= take;
            rem -= take;
            if (s.count <= 0) inv.slots[i] = null;
          }
        }
        inv.addItem(tr.get, tr.getCount);
        this.sound.playCraft();
        this.updateHotbar();
        this.renderTradeModal(prof);
        this.toast(`Traded for ${tr.getCount}× ${getDef.name}!`);
      });
      list.appendChild(row);
    }
  }

  // --- LIVE MINI-MAP RADAR (Incremental scroll-blitted biome cache for ~20x less CPU while walking!) ---
  renderMinimap(player, world, entities, biomeName = 'Plains') {
    const canvas = this.dom.mmCanvas;
    if (!canvas || !this.game?.mods?.isEnabled('minimap')) return;
    const ctx = this._mmCtx || (this._mmCtx = canvas.getContext('2d'));
    const w = canvas.width;
    const h = canvas.height;
    const half = w / 2;
    const scale = 2;
    const step = 6;
    const cellWorld = step * scale; // 12 world blocks per minimap cell
    const bgW = w + step * 2;
    const bgH = h + step * 2;

    const px = Math.floor(player.pos.x);
    const pz = Math.floor(player.pos.z);
    const cx0 = Math.floor(px / cellWorld) * cellWorld;
    const cz0 = Math.floor(pz / cellWorld) * cellWorld;

    if (!this._mmBgCanvas || this._mmBgCanvas.width !== bgW || this._mmBgCanvas.height !== bgH) {
      this._mmBgCanvas = document.createElement('canvas');
      this._mmBgCanvas.width = bgW;
      this._mmBgCanvas.height = bgH;
      this._mmBgCtx = this._mmBgCanvas.getContext('2d');
      this._mmTmpCanvas = document.createElement('canvas');
      this._mmTmpCanvas.width = bgW;
      this._mmTmpCanvas.height = bgH;
      this._mmTmpCtx = this._mmTmpCanvas.getContext('2d');
      this._mmLastSeed = null;
    }

    // Incrementally scroll-blit the cached biome grid when crossing a 12-block cell boundary (or switching dimension!)
    const dim = world.dimension || 'overworld';
    if (this._mmLastSeed !== world.seed || this._mmLastDim !== dim || this._mmLastCx !== cx0 || this._mmLastCz !== cz0) {
      const bctx = this._mmBgCtx;
      const cols = Math.ceil(bgW / step);
      const rows = Math.ceil(bgH / step);
      let validMinX = 0, validMaxX = 0, validMinY = 0, validMaxY = 0;

      if (this._mmLastSeed === world.seed && this._mmLastDim === dim && typeof this._mmLastCx === 'number') {
        const dxCells = Math.round((cx0 - this._mmLastCx) / cellWorld);
        const dzCells = Math.round((cz0 - this._mmLastCz) / cellWorld);
        if (Math.abs(dxCells) < cols && Math.abs(dzCells) < rows) {
          this._mmTmpCtx.clearRect(0, 0, bgW, bgH);
          this._mmTmpCtx.drawImage(this._mmBgCanvas, 0, 0);
          bctx.clearRect(0, 0, bgW, bgH);
          bctx.drawImage(this._mmTmpCanvas, -dxCells * step, -dzCells * step);
          validMinX = Math.max(0, -dxCells);
          validMaxX = Math.min(cols, cols - dxCells);
          validMinY = Math.max(0, -dzCells);
          validMaxY = Math.min(rows, rows - dzCells);
        }
      }

      this._mmLastSeed = world.seed;
      this._mmLastDim = dim;
      this._mmLastCx = cx0;
      this._mmLastCz = cz0;

      for (let gy = 0; gy < rows; gy++) {
        const sy = gy * step;
        const wz = cz0 + (sy - step - half) * scale;
        const yInValid = gy >= validMinY && gy < validMaxY;
        for (let gx = 0; gx < cols; gx++) {
          if (yInValid && gx >= validMinX && gx < validMaxX) continue;
          const sx = gx * step;
          const wx = cx0 + (sx - step - half) * scale;
          const b = world.getBiomeAt(wx, wz);
          bctx.fillStyle = MINIMAP_BIOME_COLORS[b] || '#5da135';
          bctx.fillRect(sx, sy, step, step);
        }
      }
    }

    const ox = -step - (px - cx0) / scale;
    const oy = -step - (pz - cz0) / scale;
    ctx.drawImage(this._mmBgCanvas, ox, oy);

    // Draw nearby villages as gold markers (and Underground Villages as bright cyan-teal diamonds!)
    let nearestVDist = Infinity;
    let nearestVLabel = 'Village';
    for (const v of world.villageChunks.values()) {
      const dx = (v.x - px) / scale;
      const dz = (v.z - pz) / scale;
      const dist = Math.hypot(v.x - px, v.z - pz);
      if (dist < nearestVDist) {
        nearestVDist = dist;
        nearestVLabel = v.isUnderground ? 'Underground Village' : 'Village';
      }
      const mx = half + dx;
      const my = half + dz;
      if (mx >= 4 && mx <= w - 4 && my >= 4 && my <= h - 4) {
        ctx.fillStyle = v.isUnderground ? '#22d3ee' : '#ffd54f';
        ctx.strokeStyle = '#000';
        ctx.lineWidth = 1;
        if (v.isUnderground) {
          ctx.beginPath();
          ctx.moveTo(mx, my - 4.5);
          ctx.lineTo(mx + 4.5, my);
          ctx.lineTo(mx, my + 4.5);
          ctx.lineTo(mx - 4.5, my);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        } else {
          ctx.fillRect(mx - 3, my - 3, 6, 6);
          ctx.strokeRect(mx - 3, my - 3, 6, 6);
        }
      }
    }

    // Draw nearby Mega-Structures (Great Pyramid & Grand Citadel!) as bright gold/orange pyramid triangles!
    let nearestMegaDist = Infinity;
    let nearestMegaName = '';
    if (world.megaStructures) {
      for (const ms of world.megaStructures.values()) {
        const dx = (ms.x - px) / scale;
        const dz = (ms.z - pz) / scale;
        const dist = Math.hypot(ms.x - px, ms.z - pz);
        if (dist < nearestMegaDist) {
          nearestMegaDist = dist;
          nearestMegaName = ms.name || 'Mega Structure';
        }
        const mx = half + dx;
        const my = half + dz;
        if (mx >= 6 && mx <= w - 6 && my >= 6 && my <= h - 6) {
          ctx.fillStyle = ms.type === 'mega_city' ? '#22c55e' : (ms.type === 'great_pyramid' ? '#ff9800' : '#a855f7');
          ctx.strokeStyle = '#000';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(mx, my - 5.5);
          ctx.lineTo(mx + 5.5, my + 4.5);
          ctx.lineTo(mx - 5.5, my + 4.5);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        }
      }
    }

    const hintEl = this.dom.mmHint;
    if (hintEl) {
      let hintTxt = biomeName;
      if (nearestMegaDist < 260 && nearestMegaDist <= nearestVDist + 40) {
        hintTxt = `${nearestMegaName} ${Math.round(nearestMegaDist)}m`;
      } else if (nearestVDist < 240) {
        hintTxt = `${nearestVLabel} ${Math.round(nearestVDist)}m`;
      }
      if (hintEl.textContent !== hintTxt) hintEl.textContent = hintTxt;
    }

    // Draw nearby mobs & wildlife
    for (const m of entities.mobs) {
      const mx = half + (m.pos.x - px) / scale;
      const my = half + (m.pos.z - pz) / scale;
      if (mx < 2 || mx > w - 2 || my < 2 || my > h - 2) continue;
      ctx.fillStyle = m.def.hostile
        ? '#ff4444'
        : (m.def.villager ? '#ffe066' : ((m.def.flying || m.def.aquatic) ? '#6ee7ff' : '#a8ff8a'));
      ctx.fillRect(mx - 2, my - 2, 4, 4);
    }

    // Draw connected alive Multiplayer friends as bright emerald-cyan circles on the minimap!
    if (this.game?.multiplayer?.remotePlayers?.size > 0) {
      for (const rp of this.game.multiplayer.remotePlayers.values()) {
        if (rp.dead) continue;
        const mx = Math.max(5, Math.min(w - 5, half + (rp.pos.x - px) / scale));
        const my = Math.max(5, Math.min(h - 5, half + (rp.pos.z - pz) / scale));
        ctx.fillStyle = '#4ade80';
        ctx.strokeStyle = '#052e16';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(mx, my, 4.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    // Player directional triangle in center
    ctx.save();
    ctx.translate(half, half);
    ctx.rotate(-player.yaw);
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, -6);
    ctx.lineTo(4.5, 5);
    ctx.lineTo(0, 2.5);
    ctx.lineTo(-4.5, 5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  // --- MAIN MENU 3D CHARACTER PREVIEW, DISPLAY NAME & SKIN CUSTOMIZER ---
  _ensureTitle3DPreview() {
    if (this._title3d) return this._title3d;
    const canvas = document.getElementById('title-player-canvas');
    if (!canvas) return null;
    try {
      const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: false, powerPreference: 'low-power' });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
      renderer.setSize(canvas.width, canvas.height, false);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.setClearColor(0x000000, 0);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(31, canvas.width / canvas.height, 0.1, 20);
      camera.position.set(0, 1.02, 3.85);
      camera.lookAt(0, 0.96, 0);

      const hemi = new THREE.HemisphereLight(0xffffff, 0x6b7280, 1.2);
      const key = new THREE.DirectionalLight(0xfff7e6, 1.08);
      key.position.set(2.4, 3.6, 3.4);
      const rim = new THREE.DirectionalLight(0x93c5fd, 0.48);
      rim.position.set(-2.5, 1.8, -2.0);
      scene.add(hemi, key, rim);

      const steve = createSteveModel(this.textures, getSavedPlayerSkin());
      // Clone all CanvasTextures onto dedicated Title-WebGL-context textures so the title preview NEVER shares
      // GPU texture handles with the main game WebGLRenderer (prevents skin glitching/disappearing on world exit!).
      const clonedTexMap = new Map();
      const isolateTex = (t) => {
        if (!t || !t.image) return t;
        if (clonedTexMap.has(t)) return clonedTexMap.get(t);
        const nt = new THREE.CanvasTexture(t.image);
        nt.magFilter = THREE.NearestFilter;
        nt.minFilter = THREE.NearestFilter;
        nt.colorSpace = THREE.SRGBColorSpace;
        nt.generateMipmaps = false;
        nt.wrapS = t.wrapS;
        nt.wrapT = t.wrapT;
        nt.needsUpdate = true;
        clonedTexMap.set(t, nt);
        return nt;
      };
      steve.root.traverse((obj) => {
        if (!obj.isMesh || !obj.material) return;
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (m && m.map) {
            m.map = isolateTex(m.map);
            m.needsUpdate = true;
          }
        }
      });
      steve._titleClonedTextures = clonedTexMap;
      steve.root.rotation.y = Math.PI;
      // Hold a crisp 3D Diamond Pickaxe on the Main Menu showcase so 3D held tools shine right away!
      if (ITEMS.diamond_pickaxe) {
        updateHeldItemRig(steve.heldRig, ITEMS.diamond_pickaxe, this.textures, false);
        steve.heldRig.traverse((obj) => {
          if (!obj.isMesh || !obj.material) return;
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const m of mats) {
            if (m && m.map) {
              m.map = isolateTex(m.map);
              m.needsUpdate = true;
            }
          }
        });
      }
      scene.add(steve.root);

      this._title3d = { renderer, scene, camera, steve, canvas };
      return this._title3d;
    } catch {
      return null;
    }
  }

  _startTitle3DLoop() {
    if (this._titlePreviewRAF) return;
    this._drawTitle3DFrame();
  }

  _stopTitle3DLoop() {
    if (this._titlePreviewRAF) {
      cancelAnimationFrame(this._titlePreviewRAF);
      this._titlePreviewRAF = null;
    }
  }

  _disposeTitle3DPreview() {
    this._stopTitle3DLoop();
    const ctx3d = this._title3d;
    if (!ctx3d) return;
    this._title3d = null;
    try {
      const { renderer, scene, steve, canvas } = ctx3d;
      if (steve && steve._titleClonedTextures) {
        for (const nt of steve._titleClonedTextures.values()) {
          nt.dispose?.();
        }
        steve._titleClonedTextures.clear();
      }
      if (scene) {
        scene.traverse((obj) => {
          if (obj.isMesh) {
            obj.geometry?.dispose();
            const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
            for (const m of mats) {
              if (m && typeof m.dispose === 'function') m.dispose();
            }
          }
        });
      }
      if (renderer) {
        const gl = renderer.getContext ? renderer.getContext() : null;
        renderer.dispose();
        if (gl && gl.getExtension) {
          gl.getExtension('WEBGL_lose_context')?.loseContext();
        }
      }
      // Replace the old <canvas> element whose WebGL context was just explicitly lost with a pristine fresh <canvas>
      // so returning to the Title Screen after exiting a world ALWAYS creates a clean live WebGL context!
      const oldCanvas = canvas || document.getElementById('title-player-canvas');
      if (oldCanvas && oldCanvas.parentNode) {
        const fresh = oldCanvas.cloneNode(false);
        oldCanvas.parentNode.replaceChild(fresh, oldCanvas);
      }
    } catch {}
  }

  _drawTitle3DFrame() {
    const titleEl = document.getElementById('title-screen');
    const homeEl = document.getElementById('title-view-home');
    if (!titleEl || titleEl.classList.contains('hidden') || !homeEl || homeEl.classList.contains('hidden')) {
      this._titlePreviewRAF = null;
      return;
    }
    const ctx3d = this._ensureTitle3DPreview();
    if (!ctx3d) {
      this._titlePreviewRAF = null;
      return;
    }

    this._titleLookX += (this._titleTargetX - this._titleLookX) * 0.16;
    this._titleLookY += (this._titleTargetY - this._titleLookY) * 0.16;
    if (this._titleWaveAnim > 0) this._titleWaveAnim = Math.max(0, this._titleWaveAnim - 0.045);

    const { renderer, scene, camera, steve } = ctx3d;
    const t = performance.now() * 0.001;
    const lx = this._titleLookX;
    const ly = this._titleLookY;
    const wave = Math.sin(this._titleWaveAnim * Math.PI);

    steve.root.rotation.y = Math.PI + lx * 0.38;
    steve.bodyPivot.rotation.x = -ly * 0.07;
    steve.headPivot.rotation.y = lx * 0.64;
    steve.headPivot.rotation.x = -ly * 0.45;

    const breath = Math.sin(t * 2.1) * 0.024;
    steve.leftArm.rotation.z = 0.06 + breath;
    steve.rightArm.rotation.z = -0.06 - breath;
    steve.leftArm.rotation.x = Math.sin(t * 1.4) * 0.04;
    steve.rightArm.rotation.x = 0.24 - Math.sin(t * 1.4) * 0.03 + wave * 0.72;
    steve.leftLeg.rotation.x = 0.03;
    steve.rightLeg.rotation.x = -0.03;

    renderer.render(scene, camera);
    this._titlePreviewRAF = requestAnimationFrame(() => this._drawTitle3DFrame());
  }

  setPlayerDisplayName(rawVal, commit = true) {
    const trimmed = String(rawVal || '').slice(0, 16);
    const display = trimmed.trim() || 'Player';
    const clean = commit ? savePlayerName(display) : display;
    if (!commit && trimmed.trim()) savePlayerName(trimmed.trim());

    const tagEl = document.getElementById('title-player-nametag');
    if (tagEl) tagEl.textContent = clean;
    const titleInp = document.getElementById('title-player-name');
    if (titleInp && commit && titleInp.value !== clean) titleInp.value = clean;
    const modalInp = document.getElementById('join-name-input');
    if (modalInp && modalInp.value !== clean) modalInp.value = clean;
    const mpName = document.getElementById('mp-profile-name');
    if (mpName) mpName.textContent = clean;

    if (this.game?.multiplayer) this.game.multiplayer.playerName = clean;
    if (this.game?.player) this.game.player.setDisplayName(clean, this.game.multiplayer?.role === 'host');
  }

  setPlayerSkin(skinId) {
    const valid = savePlayerSkin(skinId);
    this._titleWaveAnim = 1.0;
    if (this._title3d?.steve) {
      updateSteveSkin(this._title3d.steve, valid);
      // Re-isolate updated skin textures into Title WebGL context so switching skins after world exit never glitches!
      const clonedMap = this._title3d.steve._titleClonedTextures || new Map();
      this._title3d.steve._titleClonedTextures = clonedMap;
      this._title3d.steve.root.traverse((obj) => {
        if (!obj.isMesh || !obj.material) return;
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (m && m.map && m.map.image) {
            let nt = clonedMap.get(m.map);
            if (!nt) {
              nt = new THREE.CanvasTexture(m.map.image);
              nt.magFilter = THREE.NearestFilter;
              nt.minFilter = THREE.NearestFilter;
              nt.colorSpace = THREE.SRGBColorSpace;
              nt.generateMipmaps = false;
              nt.needsUpdate = true;
              clonedMap.set(m.map, nt);
            }
            m.map = nt;
            m.needsUpdate = true;
          }
        }
      });
    }
    if (this._inv3d?.steve) updateSteveSkin(this._inv3d.steve, valid);
    if (this.game?.player) this.game.player.setSkin(valid);
    if (this.game?.multiplayer) this.game.multiplayer.playerSkin = valid;
    this.sound.playPop();
    this.renderTitleSkinCustomizer();
  }

  renderTitleSkinCustomizer() {
    const cur = getSavedPlayerSkin();
    const curDef = PLAYER_SKINS.find((s) => s.id === cur) || PLAYER_SKINS[0];
    const lbl = document.getElementById('title-skin-name');
    if (lbl) lbl.textContent = curDef.name;
    const mpSkin = document.getElementById('mp-profile-skin');
    if (mpSkin) mpSkin.textContent = curDef.name;

    const grid = document.getElementById('title-skin-grid');
    if (!grid) return;
    grid.innerHTML = '';
    for (const sk of PLAYER_SKINS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `skin-pill${sk.id === cur ? ' active' : ''}`;
      btn.innerHTML = `<span class="skin-dot" style="background:${sk.swatch}"></span><span>${sk.name}</span>`;
      btn.addEventListener('click', () => this.setPlayerSkin(sk.id));
      grid.appendChild(btn);
    }
  }

  // --- MULTIPLAYER UI HELPERS ---
  syncMultiplayerHubInputs() {
    const saved = getSavedPlayerName();
    const curSkin = PLAYER_SKINS.find((s) => s.id === getSavedPlayerSkin()) || PLAYER_SKINS[0];
    const titleInp = document.getElementById('title-player-name');
    const modalInp = document.getElementById('join-name-input');
    const tagEl = document.getElementById('title-player-nametag');
    const mpName = document.getElementById('mp-profile-name');
    const mpSkin = document.getElementById('mp-profile-skin');
    if (titleInp && !titleInp.value) titleInp.value = saved;
    if (modalInp && !modalInp.value) modalInp.value = saved;
    if (tagEl) tagEl.textContent = saved;
    if (mpName) mpName.textContent = saved;
    if (mpSkin) mpSkin.textContent = curSkin.name;
  }

  renderRecentRoomCodes() {
    const wrap = document.getElementById('mp-recent-list');
    if (!wrap) return;
    const recent = getRecentRoomCodes();
    if (!recent.length) {
      wrap.innerHTML = '<div class="mp-recent-empty">No recent room codes yet. Click <strong>Join World</strong> above to enter a code!</div>';
      return;
    }
    wrap.innerHTML = '';
    for (const item of recent) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mp-recent-chip';
      btn.innerHTML = `<code>${formatRoomCode(item.code)}</code><span>${item.worldName || 'Multiplayer World'}</span>`;
      btn.addEventListener('click', () => this.openJoinWorldModal(item.code));
      wrap.appendChild(btn);
    }
  }

  openJoinWorldModal(prefillCode = '') {
    this.syncMultiplayerHubInputs();
    const modal = document.getElementById('join-world-modal');
    const codeInp = document.getElementById('join-code-input');
    const statusEl = document.getElementById('join-world-status');
    if (statusEl) {
      statusEl.textContent = '';
      statusEl.classList.add('hidden');
      statusEl.classList.remove('error');
    }
    if (codeInp) {
      codeInp.value = prefillCode ? formatRoomCode(prefillCode) : '';
    }
    if (modal) modal.classList.remove('hidden');
    setTimeout(() => {
      codeInp?.focus();
      codeInp?.select();
    }, 40);
  }

  closeJoinWorldModal() {
    document.getElementById('join-world-modal')?.classList.add('hidden');
  }

  syncMultiplayerUI(mp) {
    const active = Boolean(mp && mp.isActive());
    const panel = document.getElementById('pause-mp-panel');
    const btnLbl = document.getElementById('btn-mp-world-label');
    const codeEl = document.getElementById('pause-mp-code');
    const countEl = document.getElementById('pause-mp-count');
    const playersEl = document.getElementById('pause-mp-players');
    const titleEl = document.getElementById('pause-mp-status-title');
    const modeTag = document.getElementById('pause-mp-mode-tag');
    const stopBtn = document.getElementById('btn-mp-stop');
    const hudPill = document.getElementById('hud-mp-pill');
    const hudTxt = document.getElementById('hud-mp-text');

    if (panel) panel.classList.toggle('hidden', !active);
    if (hudPill) hudPill.classList.toggle('hidden', !active);

    if (!active) {
      if (btnLbl) btnLbl.textContent = 'Multiplayer World';
      return;
    }

    const formatted = formatRoomCode(mp.roomCode);
    const count = mp.getPlayerCount();
    if (btnLbl) btnLbl.textContent = mp.role === 'host' ? `Multiplayer Active (${formatted})` : `Connected (${formatted})`;
    if (titleEl) titleEl.textContent = mp.role === 'host' ? 'Hosting Multiplayer World' : 'Connected to Multiplayer World';
    if (modeTag) {
      modeTag.textContent = mp.onlineMode === 'online'
        ? 'ONLINE + LOCAL'
        : (mp.onlineMode === 'connecting' ? 'CONNECTING...' : 'LOCAL CO-OP');
    }
    if (codeEl) codeEl.textContent = formatted;
    if (countEl) countEl.textContent = String(count);
    if (stopBtn) stopBtn.textContent = mp.role === 'host' ? 'Stop Multiplayer World' : 'Leave Multiplayer World';
    if (hudTxt) hudTxt.textContent = `${formatted} • ${count}P`;

    if (playersEl) {
      playersEl.innerHTML = '';
      for (const p of mp.getPlayerRoster()) {
        const chip = document.createElement('span');
        chip.className = `pause-mp-player-chip${p.isHost ? ' host' : ''}`;
        chip.textContent = `${p.isHost ? '★ ' : ''}${p.name}${p.isLocal ? ' (You)' : ''}`;
        playersEl.appendChild(chip);
      }
    }
  }
}
