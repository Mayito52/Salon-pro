/**
 * SalonPro Accounting - Sistema Contable y Control de Inventario en Onzas
 * Creado a medida para salones de peluquería y belleza.
 */

// Estado global y configuración por defecto
const STORAGE_KEY = 'salonpro_accounting_v1';
const SAFETY_BACKUP_KEY = 'salonpro_local_backup_v1';
const PENDING_SYNC_KEY = 'salonpro_pending_sync_v1';
const DATA_COLS = ['products', 'purchases', 'jobs', 'expenses', 'appointments'];

function cloneData(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function stableJSON(v) {
  if (Array.isArray(v)) return '[' + v.map(stableJSON).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stableJSON(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

function emptyPendingOps(uid) {
  return {
    uid: uid || null,
    savedAt: null,
    errorCode: '',
    errorMessage: '',
    upserts: { products: {}, purchases: {}, jobs: {}, expenses: {}, appointments: {} },
    deletes: { products: [], purchases: [], jobs: [], expenses: [], appointments: [] },
    settingsChanged: false,
    settings: null
  };
}

function countPendingChanges(ops) {
  if (!ops) return 0;
  let total = ops.settingsChanged ? 1 : 0;
  DATA_COLS.forEach(col => {
    total += Object.keys((ops.upserts && ops.upserts[col]) || {}).length;
    total += ((ops.deletes && ops.deletes[col]) || []).length;
  });
  return total;
}

function computePendingOps(uid, baseData, currentData, meta = {}) {
  const ops = emptyPendingOps(uid);
  ops.savedAt = new Date().toISOString();
  ops.errorCode = meta.errorCode || '';
  ops.errorMessage = meta.errorMessage || '';
  const base = baseData || { settings: {}, products: [], purchases: [], jobs: [], expenses: [], appointments: [] };
  const curr = currentData || { settings: {}, products: [], purchases: [], jobs: [], expenses: [], appointments: [] };

  DATA_COLS.forEach(col => {
    const baseMap = new Map();
    (base[col] || []).forEach(it => { if (it && it.id) baseMap.set(it.id, cloneData(it)); });
    const seen = new Set();

    (curr[col] || []).forEach(it => {
      if (!it || !it.id) return;
      seen.add(it.id);
      const cleanItem = cloneData(it);
      const prev = baseMap.get(it.id);
      if (!prev || stableJSON(prev) !== stableJSON(cleanItem)) {
        ops.upserts[col][it.id] = cleanItem;
      }
    });

    for (const id of baseMap.keys()) {
      if (!seen.has(id)) ops.deletes[col].push(id);
    }
  });

  const baseSettings = cloneData(base.settings || {});
  const currSettings = cloneData(curr.settings || {});
  if (stableJSON(baseSettings) !== stableJSON(currSettings)) {
    ops.settingsChanged = true;
    ops.settings = currSettings;
  }
  return ops;
}

function mergePendingIntoRemote(remote, pending, defaultSettings) {
  const merged = {
    settings: Object.assign({}, defaultSettings, cloneData(remote.settings || {})),
    products: cloneData(remote.products || []),
    purchases: cloneData(remote.purchases || []),
    jobs: cloneData(remote.jobs || []),
    expenses: cloneData(remote.expenses || []),
    appointments: cloneData(remote.appointments || [])
  };
  if (!pending) return merged;

  DATA_COLS.forEach(col => {
    const delSet = new Set((pending.deletes && pending.deletes[col]) || []);
    const map = new Map();
    merged[col].forEach(it => {
      if (it && it.id && !delSet.has(it.id)) map.set(it.id, it);
    });
    const upserts = (pending.upserts && pending.upserts[col]) || {};
    Object.keys(upserts).forEach(id => {
      map.set(id, cloneData(upserts[id]));
    });
    const arr = Array.from(map.values());
    const dir = col === 'products' ? 1 : -1;
    arr.sort((a, b) => dir * ((a._t || 0) - (b._t || 0)));
    merged[col] = arr;
  });

  if (pending.settingsChanged && pending.settings) {
    merged.settings = Object.assign({}, merged.settings, cloneData(pending.settings));
  }
  return merged;
}

// ---- Utilidades de fecha, dinero e identificadores ----
// Fecha local en formato AAAA-MM-DD (toISOString usa hora UTC y a partir de las 7-8 pm
// en Cuba devolvería el día siguiente).
function localISO(d) {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}
function todayLocal() { return localISO(new Date()); }
// Redondeo a centavos (evita arrastrar 0.30000000000000004 a la contabilidad)
function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
function newId(prefix) {
  const rnd = (window.crypto && crypto.randomUUID)
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    : Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  return `${prefix}_${rnd}`;
}

const Calc = window.SalonCalc;

// Catálogo inicial. Los productos NO guardan su stock ni su costo promedio: eso se calcula
// (calc.js) a partir de las compras, los trabajos y los ajustes de inventario. Solo guardan
// un "saldo inicial" (cero para una cuenta nueva).
const CATALOG = [
  ['prod_perox_10', 'Peróxido de 10 Vol', 'peroxidos', 16, 0.35],
  ['prod_perox_20', 'Peróxido de 20 Vol', 'peroxidos', 20, 0.38],
  ['prod_perox_30', 'Peróxido de 30 Vol', 'peroxidos', 16, 0.40],
  ['prod_decolorante', 'Polvo para Decolorar', 'decolorantes', 12, 0.95],
  ['prod_tintes', 'Tintes y Coloración', 'tintes', 15, 1.50],
  ['prod_queratina', 'Queratina Brasileña', 'alisados', 8, 2.20],
  ['prod_tratamientos', 'Tratamientos Capilares', 'tratamientos', 10, 1.10]
];
function makeProducts(demo) {
  return CATALOG.map(([id, name, category, minStock, cost]) => ({
    id, name, category, unit: 'oz', minStock,
    openingStock: demo ? 100 : 0,
    openingCost: demo ? cost : 0,
    openingDate: Calc.EPOCH,
    adjustments: []
  }));
}
const DEFAULT_PRODUCTS = makeProducts(false);
const DEFAULT_PRODUCT_IDS = new Set(DEFAULT_PRODUCTS.map(p => p.id));
// Solo para los datos de ejemplo
const DEMO_PRODUCTS = makeProducts(true);
const MORE_TABS = ['citas', 'compras', 'gastos', 'cierre', 'ajustes'];

class SalonApp {
  constructor() {
    this.data = {
      settings: {
        currency: '$',
        salonName: 'Mi Salón de Peluquería'
      },
      products: [],
      purchases: [],
      jobs: [],
      expenses: [],
      appointments: []
    };

    this.pendingConfirmCallback = null;
    this.currentJobProducts = [];

    this.init();
  }

  init() {
    this.cloud = window.SalonCloud || null;
    this.cloudLoaded = false;
    this.initialChecked = false;
    this.pendingSaves = 0;
    this.saveRevision = 0;
    this.currentUid = null;
    this.baseSnapshot = null;
    this.pendingOps = emptyPendingOps(null);
    this.lastSyncError = null;
    this.usingSafetyFallback = false;
    this.localBackupAt = null;
    this.storageQuotaWarned = false;
    this.syncState = 'connecting';
    this.authMode = 'login';

    window.addEventListener('beforeunload', (e) => {
      if (this.cloud && (this.pendingSaves > 0 || this.hasPendingOps())) {
        e.preventDefault();
        e.returnValue = '';
      }
    });

    this.bindEvents();

    if (this.cloud) {
      this.startCloud();
    } else {
      // Sin conexión con Firebase (no se pudo cargar): se trabaja como antes, solo en este dispositivo
      this.hideAuthOverlay();
      this.loadFromStorage();
      this.applySettingsToUI();
      this.renderAll();
      this.setSyncStatus('local');
      this.updateCloudWarningBanner();
      this.showToast('No se pudo conectar con la nube. Los datos se guardan solo en este dispositivo.', 'danger');
    }
  }

  emptyData() {
    return {
      settings: { currency: '$', salonName: 'Mi Salón de Peluquería' },
      products: [],
      purchases: [],
      jobs: [],
      expenses: [],
      appointments: []
    };
  }

  // ================= NUBE (FIREBASE) Y RESPALDO LOCAL AUTOMÁTICO =================
  hasPendingOps() {
    return countPendingChanges(this.pendingOps) > 0;
  }

  readSafetyBackup(uid) {
    try {
      const raw = localStorage.getItem(SAFETY_BACKUP_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.data || !Array.isArray(parsed.data.products)) return null;
      if (uid && parsed.uid && parsed.uid !== uid) return null;
      return parsed;
    } catch (e) {
      return null;
    }
  }

  writeSafetyBackup(uid, data, dirty) {
    try {
      const savedAt = new Date().toISOString();
      localStorage.setItem(SAFETY_BACKUP_KEY, JSON.stringify({
        uid: uid || null,
        savedAt,
        dirty: !!dirty,
        data: cloneData(data)
      }));
      this.localBackupAt = savedAt;
      this.storageQuotaWarned = false;
      this.updateLocalSafetyUI();
    } catch (e) {
      console.error('No se pudo guardar copia local automática:', e);
      if (!this.storageQuotaWarned) {
        this.storageQuotaWarned = true;
        this.showToast('El almacenamiento del teléfono está lleno. Descarga una Copia (.JSON) en Ajustes.', 'danger');
      }
    }
  }

  readPendingSync(uid) {
    try {
      const raw = localStorage.getItem(PENDING_SYNC_KEY);
      if (!raw) return emptyPendingOps(uid);
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.uid !== uid) return emptyPendingOps(uid);
      return Object.assign(emptyPendingOps(uid), parsed, {
        upserts: Object.assign({ products: {}, purchases: {}, jobs: {}, expenses: {}, appointments: {} }, parsed.upserts || {}),
        deletes: Object.assign({ products: [], purchases: [], jobs: [], expenses: [], appointments: [] }, parsed.deletes || {})
      });
    } catch (e) {
      return emptyPendingOps(uid);
    }
  }

  writePendingSync(ops) {
    try {
      if (!ops || countPendingChanges(ops) === 0) {
        localStorage.removeItem(PENDING_SYNC_KEY);
        return true;
      }
      localStorage.setItem(PENDING_SYNC_KEY, JSON.stringify(ops));
      return true;
    } catch (e) {
      console.error('No se pudo guardar la cola de sincronización local:', e);
      if (!this.storageQuotaWarned) {
        this.storageQuotaWarned = true;
        this.showToast('No hay espacio en el teléfono para guardar cambios pendientes. Descarga una Copia (.JSON).', 'danger');
      }
      return false;
    }
  }

  clearPendingSync() {
    this.pendingOps = emptyPendingOps(this.currentUid);
    try { localStorage.removeItem(PENDING_SYNC_KEY); } catch (e) { /* nada */ }
  }

  isPermanentCloudError(code) {
    const c = String(code || '');
    return c.includes('permission-denied') || c.includes('unauthenticated');
  }

  startCloud() {
    this.setSyncStatus('connecting');

    window.addEventListener('online', () => {
      this.setSyncStatus(this.syncState);
      this.updateCloudWarningBanner();
      if (this.cloud && this.currentUid && this.hasPendingOps()) {
        const errCode = (this.lastSyncError && this.lastSyncError.code) || this.pendingOps.errorCode || '';
        if (!this.isPermanentCloudError(errCode)) {
          this.retryPendingSync(true);
        }
      }
    });
    window.addEventListener('offline', () => {
      this.setSyncStatus(this.syncState);
      this.updateCloudWarningBanner();
    });

    this.cloud.onAuthChanged(user => {
      this.showAuthForm();
      if (user) {
        this.hideAuthOverlay();
        this.updateAccountUI(user.email);
        this.currentUid = user.uid;
        this.cloudLoaded = false;
        this.initialChecked = false;
        this.usingSafetyFallback = false;
        this.lastSyncError = null;
        this.baseSnapshot = null;
        this.pendingOps = this.readPendingSync(user.uid);
        const safety = this.readSafetyBackup(user.uid);
        this.localBackupAt = safety ? safety.savedAt : null;

        // Si había cambios sin subir guardados en este teléfono, los mostramos desde ya
        // (nunca dejamos la pantalla en blanco si la nube tarda o falla).
        if (safety) {
          const defaults = this.emptyData().settings;
          this.baseSnapshot = cloneData(safety.data);
          this.data = this.hasPendingOps()
            ? mergePendingIntoRemote(safety.data, this.pendingOps, defaults)
            : cloneData(safety.data);
          this.normalizeData(this.data);
          this.recomputeInventory();
          this.applySettingsToUI();
          this.renderAll();
        }

        this.setSyncStatus('connecting');
        this.updateCloudWarningBanner();
        this.updateLocalSafetyUI();
        this.cloud.subscribe({
          onData: (remote, meta) => this.handleCloudData(remote, meta),
          onError: (err) => this.handleCloudError(err)
        });
      } else {
        this.cloud.unsubscribe();
        this.currentUid = null;
        this.cloudLoaded = false;
        this.initialChecked = false;
        this.usingSafetyFallback = false;
        this.lastSyncError = null;
        this.baseSnapshot = null;
        this.pendingOps = emptyPendingOps(null);
        this.data = this.emptyData();
        this.renderAll();
        this.updateAccountUI(null);
        this.updateCloudWarningBanner();
        this.updateLocalSafetyUI();
        this.showAuthOverlay();
      }
    });
  }

  // Llegan datos de la nube (al abrir y cada vez que cambian, también desde otro dispositivo)
  handleCloudData(remote, meta) {
    const defaults = this.emptyData().settings;
    const cleanRemote = {
      settings: Object.assign({}, defaults, cloneData(remote.settings || {})),
      products: cloneData(remote.products || []),
      purchases: cloneData(remote.purchases || []),
      jobs: cloneData(remote.jobs || []),
      expenses: cloneData(remote.expenses || []),
      appointments: cloneData(remote.appointments || [])
    };

    const hadPending = this.hasPendingOps();
    const prevErrCode = this.pendingOps.errorCode || '';
    const prevErrMsg = this.pendingOps.errorMessage || '';

    if (hadPending || this.pendingSaves > 0) {
      // Nunca pisar los cambios locales pendientes con una respuesta vieja del servidor
      this.data = mergePendingIntoRemote(cleanRemote, this.pendingOps, defaults);
      if (meta.allServer) {
        this.baseSnapshot = cleanRemote;
        const remaining = computePendingOps(this.currentUid, cleanRemote, this.data, {
          errorCode: prevErrCode,
          errorMessage: prevErrMsg
        });
        if (countPendingChanges(remaining) === 0 && this.pendingSaves === 0) {
          this.clearPendingSync();
          this.lastSyncError = null;
          this.writeSafetyBackup(this.currentUid, this.data, false);
        } else {
          this.pendingOps = remaining;
          this.writePendingSync(this.pendingOps);
          this.writeSafetyBackup(this.currentUid, this.data, true);
        }
      }
    } else {
      this.data = cleanRemote;
      this.baseSnapshot = cloneData(cleanRemote);
      if (meta.allServer || !this.localBackupAt) {
        this.writeSafetyBackup(this.currentUid, this.data, !!meta.hasPendingWrites);
      }
    }

    this.cloudLoaded = true;
    this.usingSafetyFallback = false;
    const migration = this.normalizeData(this.data);
    this.recomputeInventory();
    this.applySettingsToUI();
    this.renderAll();

    if (this.hasPendingOps()) {
      const hasPermErr = this.isPermanentCloudError((this.lastSyncError && this.lastSyncError.code) || this.pendingOps.errorCode);
      if (this.pendingSaves === 0) this.setSyncStatus(hasPermErr ? 'error' : 'pending');
      // Si el pendiente era solo por falta de conexión (no por rechazo de reglas) y la nube ya respondió, reintentar una vez
      if (meta.allServer && navigator.onLine && !hasPermErr && this.pendingSaves === 0 && !this.autoRetrying) {
        this.autoRetrying = true;
        this.retryPendingSync(true).finally(() => { this.autoRetrying = false; });
      }
    } else if (this.pendingSaves === 0) {
      this.lastSyncError = null;
      this.setSyncStatus(meta.hasPendingWrites ? 'pending' : 'synced');
    }

    this.updateCloudWarningBanner();
    this.updateLocalSafetyUI();

    // Datos guardados con el modelo anterior (stock dentro del producto): se convierten y se
    // guardan, pero solo cuando el servidor ya confirmó los datos y no hay cambios pendientes.
    if (migration.length && meta.allServer && !this.hasPendingOps()) {
      this.saveToStorage();
      this.offerSampleStockCleanup(migration);
    }

    // Cuenta nueva y confirmada por el servidor: se ofrece subir lo que hubiera en este teléfono
    if (meta.allServer && meta.empty && !this.initialChecked && !this.hasPendingOps()) {
      this.initialChecked = true;
      this.offerInitialData();
    }
  }

  handleCloudError(err) {
    console.error('Error de Firestore:', err);
    const code = (err && err.code) || '';
    const msg = this.cloudErrorMessage(err);
    this.lastSyncError = { code, message: msg };

    if (!this.cloudLoaded) {
      const safety = this.readSafetyBackup(this.currentUid);
      if (safety && !this.usingSafetyFallback) {
        const defaults = this.emptyData().settings;
        this.baseSnapshot = cloneData(safety.data);
        this.data = this.hasPendingOps()
          ? mergePendingIntoRemote(safety.data, this.pendingOps, defaults)
          : cloneData(safety.data);
        this.normalizeData(this.data);
        this.recomputeInventory();
        this.applySettingsToUI();
        this.renderAll();
        this.usingSafetyFallback = true;
      }
    }

    if (this.hasPendingOps()) {
      this.pendingOps.errorCode = code;
      this.pendingOps.errorMessage = msg;
      this.writePendingSync(this.pendingOps);
    }

    this.setSyncStatus('error');
    this.updateCloudWarningBanner();
    this.updateLocalSafetyUI();
    this.showToast(msg, 'danger');
  }

  retryPendingSync(silent = false) {
    if (!this.cloud || !this.currentUid) return Promise.resolve(false);

    if (!this.cloudLoaded) {
      this.setSyncStatus('connecting');
      this.updateCloudWarningBanner();
      if (!silent) this.showToast('Reconectando con la nube…', 'info');
      this.cloud.subscribe({
        onData: (remote, meta) => this.handleCloudData(remote, meta),
        onError: (err) => this.handleCloudError(err)
      });
      return Promise.resolve(false);
    }

    if (!navigator.onLine) {
      this.setSyncStatus('pending');
      this.updateCloudWarningBanner();
      if (!silent) this.showToast('No hay internet ahora. Tus cambios siguen guardados en este teléfono.', 'warning');
      return Promise.resolve(false);
    }

    const rev = ++this.saveRevision;
    const uid = this.currentUid;
    this.pendingSaves++;
    this.setSyncStatus('saving');
    this.updateCloudWarningBanner();

    return this.cloud.sync(this.data)
      .then(() => {
        this.pendingSaves = Math.max(0, this.pendingSaves - 1);
        if (uid !== this.currentUid) return false;
        if (this.saveRevision === rev) {
          this.clearPendingSync();
          this.lastSyncError = null;
          this.baseSnapshot = cloneData(this.data);
          this.writeSafetyBackup(uid, this.data, false);
          if (this.pendingSaves === 0) this.setSyncStatus('synced');
          this.updateCloudWarningBanner();
          this.updateLocalSafetyUI();
          if (!silent) this.showToast('¡Cambios subidos y confirmados en la nube!', 'success');
        }
        return true;
      })
      .catch(err => {
        this.pendingSaves = Math.max(0, this.pendingSaves - 1);
        if (uid !== this.currentUid) return false;
        const code = (err && err.code) || '';
        const msg = this.cloudErrorMessage(err);
        this.lastSyncError = { code, message: msg };
        this.pendingOps = computePendingOps(uid, this.baseSnapshot, this.data, {
          errorCode: code,
          errorMessage: msg
        });
        this.writePendingSync(this.pendingOps);
        this.writeSafetyBackup(uid, this.data, true);
        this.setSyncStatus('error');
        this.updateCloudWarningBanner();
        this.updateLocalSafetyUI();
        this.showToast(`${msg} Tus cambios siguen guardados en este teléfono.`, 'danger');
        return false;
      });
  }

  updateCloudWarningBanner() {
    const banner = document.getElementById('cloudWarningBanner');
    const textEl = document.getElementById('cloudWarningText');
    if (!banner || !textEl) return;

    if (!this.cloud || !this.currentUid) {
      banner.classList.add('hidden');
      return;
    }

    const pendingCount = countPendingChanges(this.pendingOps);
    const hasErr = !!this.lastSyncError || !!this.pendingOps.errorCode;

    if (pendingCount > 0 || hasErr || this.usingSafetyFallback) {
      banner.classList.remove('hidden');
      if (hasErr) {
        banner.className = 'alert-banner alert-banner-danger';
        const reason = (this.lastSyncError && this.lastSyncError.message) || this.pendingOps.errorMessage || 'Error con la nube.';
        if (pendingCount > 0) {
          textEl.textContent = `${reason} Tienes ${pendingCount} cambio${pendingCount === 1 ? '' : 's'} protegido${pendingCount === 1 ? '' : 's'} en este teléfono. No se han perdido.`;
        } else if (this.usingSafetyFallback) {
          textEl.textContent = `${reason} Estás viendo la última copia local guardada en este teléfono.`;
        } else {
          textEl.textContent = `${reason} Haz una copia local (.JSON) por seguridad.`;
        }
      } else {
        banner.className = 'alert-banner alert-banner-warn';
        textEl.textContent = `Tienes ${pendingCount} cambio${pendingCount === 1 ? '' : 's'} guardado${pendingCount === 1 ? '' : 's'} en este teléfono pendiente${pendingCount === 1 ? '' : 's'} de subir a la nube.`;
      }
    } else {
      banner.classList.add('hidden');
    }
  }

  updateLocalSafetyUI() {
    const el = document.getElementById('localSafetyText');
    const retryBtn = document.getElementById('settingsRetrySyncBtn');
    const pendingCount = countPendingChanges(this.pendingOps);

    if (retryBtn) {
      retryBtn.classList.toggle('hidden', !this.cloud || (pendingCount === 0 && !this.lastSyncError));
    }
    if (!el) return;
    if (!this.cloud) {
      el.textContent = 'Modo sin nube: todos los datos se guardan solo en este dispositivo.';
      el.className = 'text-sm text-muted mt-2';
      return;
    }
    const when = this.localBackupAt ? new Date(this.localBackupAt).toLocaleString('es') : null;
    if (pendingCount > 0) {
      el.textContent = `Copia automática en este teléfono: ${when || 'activa'}. Tienes ${pendingCount} cambio${pendingCount === 1 ? '' : 's'} pendiente${pendingCount === 1 ? '' : 's'} de subir a la nube.`;
      el.className = 'text-sm font-bold text-danger mt-2';
    } else if (when) {
      el.textContent = `Copia automática local actualizada: ${when}.`;
      el.className = 'text-sm text-muted mt-2';
    } else {
      el.textContent = 'La copia automática local se creará al cargar tus datos.';
      el.className = 'text-sm text-muted mt-2';
    }
  }

  cloudErrorMessage(err) {
    const code = (err && err.code) || '';
    if (code.includes('permission-denied')) {
      return 'La nube rechazó los datos. Revisa las reglas de Firestore en la consola de Firebase.';
    }
    if (code.includes('not-found') || code.includes('failed-precondition')) {
      return 'No se encontró la base de datos. Crea Firestore Database en la consola de Firebase.';
    }
    if (code.includes('unavailable')) {
      return 'Sin conexión con la nube. Se guardará cuando vuelva internet.';
    }
    return 'No se pudo guardar en la nube. Inténtalo de nuevo.';
  }

  // Datos que la versión anterior guardó en la memoria de este teléfono/navegador
  readLegacyLocal() {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (!stored) return null;
      const parsed = JSON.parse(stored);
      if (!parsed || !Array.isArray(parsed.products)) return null;
      parsed.settings = Object.assign({}, this.emptyData().settings, parsed.settings || {});
      parsed.purchases = parsed.purchases || [];
      parsed.jobs = parsed.jobs || [];
      parsed.expenses = parsed.expenses || [];
      const migration = this.normalizeData(parsed);
      Object.defineProperty(parsed, '__migration', { value: migration, enumerable: false });
      return parsed;
    } catch (e) {
      return null;
    }
  }

  offerInitialData() {
    const local = this.readLegacyLocal();
    const hasUserData = local && (
      local.jobs.length > 0 ||
      local.purchases.length > 0 ||
      local.expenses.length > 0 ||
      local.products.some(p => !DEFAULT_PRODUCT_IDS.has(p.id))
    );

    const startFresh = () => {
      this.data.products = JSON.parse(JSON.stringify(DEFAULT_PRODUCTS));
      this.saveToStorage();
      this.renderAll();
    };

    if (hasUserData) {
      const msg = `Encontré datos guardados en este dispositivo (${local.jobs.length} trabajos, ${local.purchases.length} compras, ${local.expenses.length} gastos). ¿Quieres subirlos a la nube?`;
      this.showConfirm(msg, () => {
        this.data = local;
        this.recomputeInventory();
        this.saveToStorage();
        this.applySettingsToUI();
        this.renderAll();
        this.showToast('Tus datos se subieron a la nube', 'success');
        this.offerSampleStockCleanup(local.__migration || []);
      }, startFresh);
    } else {
      startFresh();
    }
  }

  setSyncStatus(state) {
    this.syncState = state;
    const el = document.getElementById('syncStatus');
    if (!el) return;

    const offline = !navigator.onLine;
    let text = '';
    let cls = 'sync-wait';

    if (state === 'local') {
      text = '📱 Solo en este dispositivo';
      cls = 'sync-offline';
    } else if (state === 'error') {
      text = '⚠️ Error · guardado aquí';
      cls = 'sync-error';
    } else if (state === 'pending') {
      text = offline ? '📴 Sin conexión · guardado aquí' : '⏳ Pendiente de subir';
      cls = 'sync-offline';
    } else if (state === 'saving') {
      text = offline ? '📴 Sin conexión · guardado aquí' : '☁️ Guardando…';
      cls = offline ? 'sync-offline' : 'sync-wait';
    } else if (state === 'synced') {
      text = offline ? '📴 Sin conexión' : '☁️ Guardado en la nube';
      cls = offline ? 'sync-offline' : 'sync-ok';
    } else {
      text = '☁️ Conectando…';
    }

    el.textContent = text;
    el.className = 'sync-pill ' + cls;
  }

  // ================= INICIO DE SESIÓN =================
  showAuthOverlay() {
    const overlay = document.getElementById('authOverlay');
    if (overlay) overlay.classList.remove('hidden');
  }

  hideAuthOverlay() {
    const overlay = document.getElementById('authOverlay');
    if (overlay) overlay.classList.add('hidden');
  }

  // Ya se sabe si hay sesión o no: se muestra el formulario en lugar de "Conectando…"
  showAuthForm() {
    const loading = document.getElementById('authLoading');
    const form = document.getElementById('authBody');
    if (loading) loading.classList.add('hidden');
    if (form) form.classList.remove('hidden');
  }

  setAuthError(message) {
    const el = document.getElementById('authError');
    if (!el) return;
    if (message) {
      el.textContent = message;
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  }

  toggleAuthMode() {
    this.authMode = this.authMode === 'login' ? 'signup' : 'login';
    const isLogin = this.authMode === 'login';
    document.getElementById('authSubmitBtn').textContent = isLogin ? 'Entrar' : 'Crear cuenta';
    document.getElementById('authToggleBtn').textContent = isLogin ? 'Crear cuenta nueva' : 'Ya tengo cuenta';
    document.getElementById('authPassword').setAttribute('autocomplete', isLogin ? 'current-password' : 'new-password');
    this.setAuthError('');
  }

  async handleAuthSubmit(e) {
    e.preventDefault();
    if (!this.cloud) return;
    const email = document.getElementById('authEmail').value.trim();
    const password = document.getElementById('authPassword').value;
    const btn = document.getElementById('authSubmitBtn');

    this.setAuthError('');
    btn.disabled = true;
    try {
      if (this.authMode === 'signup') {
        await this.cloud.signUp(email, password);
      } else {
        await this.cloud.signIn(email, password);
      }
      document.getElementById('authPassword').value = '';
    } catch (err) {
      this.setAuthError(this.authErrorMessage(err));
    } finally {
      btn.disabled = false;
    }
  }

  async resetPassword() {
    if (!this.cloud) return;
    const email = document.getElementById('authEmail').value.trim();
    if (!email) {
      this.setAuthError('Escribe tu correo arriba y vuelve a pulsar "Olvidé mi contraseña".');
      return;
    }
    try {
      await this.cloud.resetPassword(email);
      this.setAuthError('');
      this.showToast('Te enviamos un correo para cambiar la contraseña', 'success');
    } catch (err) {
      this.setAuthError(this.authErrorMessage(err));
    }
  }

  authErrorMessage(err) {
    const code = (err && err.code) || '';
    const map = {
      'auth/invalid-email': 'El correo no es válido.',
      'auth/missing-password': 'Escribe la contraseña.',
      'auth/invalid-credential': 'Correo o contraseña incorrectos.',
      'auth/wrong-password': 'Correo o contraseña incorrectos.',
      'auth/user-not-found': 'Correo o contraseña incorrectos.',
      'auth/email-already-in-use': 'Ese correo ya tiene una cuenta. Pulsa "Ya tengo cuenta" para entrar.',
      'auth/weak-password': 'La contraseña es muy corta (mínimo 6 caracteres).',
      'auth/too-many-requests': 'Demasiados intentos. Espera unos minutos e inténtalo otra vez.',
      'auth/network-request-failed': 'No hay conexión a internet.',
      'auth/operation-not-allowed': 'Falta activar "Correo/contraseña" en Authentication, dentro de la consola de Firebase.'
    };
    return map[code] || 'No se pudo iniciar sesión. Inténtalo de nuevo.';
  }

  updateAccountUI(email) {
    const el = document.getElementById('cloudAccountText');
    if (!el) return;
    el.textContent = email
      ? `Sesión iniciada como ${email}. Tus datos se guardan en la nube y se ven igual desde cualquier dispositivo.`
      : 'No has iniciado sesión.';
  }

  signOutUser() {
    if (!this.cloud) return;
    const pendingCount = countPendingChanges(this.pendingOps);
    const msg = pendingCount > 0
      ? `⚠️ Tienes ${pendingCount} cambio${pendingCount === 1 ? '' : 's'} sin subir a la nube. Seguirán guardados en este teléfono para tu cuenta, pero te recomendamos pulsar "Cancelar" y descargar una copia antes de salir. ¿Cerrar sesión de todos modos?`
      : '¿Cerrar sesión? Tus datos siguen guardados en la nube.';
    this.showConfirm(msg, async () => {
      try {
        await this.cloud.signOut();
      } catch (err) {
        this.showToast('No se pudo cerrar la sesión', 'danger');
      }
    });
  }

  applySettingsToUI() {
    const cur = document.getElementById('currencySymbol');
    const name = document.getElementById('salonNameInput');
    if (cur && document.activeElement !== cur) cur.value = this.data.settings.currency || '$';
    if (name && document.activeElement !== name) name.value = this.data.settings.salonName || '';
    this.updateBackupInfo();
  }

  // ================= ALMACENAMIENTO =================
  // Modo sin nube (solo si Firebase no se pudo cargar): memoria del dispositivo
  loadFromStorage() {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored) {
        this.data = JSON.parse(stored);
        const migration = this.normalizeData(this.data);
        this.recomputeInventory();
        if (migration.length) {
          this.saveToStorage();
          setTimeout(() => this.offerSampleStockCleanup(migration), 400);
        }
      } else {
        // Cargar productos iniciales
        this.data.products = JSON.parse(JSON.stringify(DEFAULT_PRODUCTS));
        this.saveToStorage();
      }
    } catch (e) {
      console.error('Error cargando almacenamiento:', e);
      this.data.products = JSON.parse(JSON.stringify(DEFAULT_PRODUCTS));
    }
  }

  // ================= DATOS DERIVADOS (STOCK) Y CIERRES =================
  // Deja los datos con la forma actual y convierte los productos del modelo anterior.
  // Devuelve la lista de productos convertidos (vacía si no había nada que convertir).
  normalizeData(data) {
    data.settings = Object.assign({}, this.emptyData().settings, data.settings || {});
    ['products', 'purchases', 'jobs', 'expenses', 'appointments'].forEach(k => { if (!Array.isArray(data[k])) data[k] = []; });
    return Calc.migrateLegacyProducts(data);
  }

  // El stock, el costo promedio y lo consumido de cada producto se calculan repasando por fecha
  // las compras, los trabajos y los ajustes. Se ponen en el producto como propiedades "ocultas"
  // (no enumerables) para que se puedan leer como siempre (prod.stock) pero NO se guarden en la nube.
  recomputeInventory() {
    const st = Calc.inventory(this.data);
    this.inventoryState = st;
    this.data.products.forEach(p => {
      const s = st[p.id] || { stock: 0, avgCost: 0, consumed: 0 };
      Object.defineProperties(p, {
        stock: { value: s.stock, writable: true, configurable: true, enumerable: false },
        avgCost: { value: s.avgCost, writable: true, configurable: true, enumerable: false },
        totalConsumed: { value: s.consumed, writable: true, configurable: true, enumerable: false }
      });
    });
  }

  // ¿El producto ya se usa? (evita avisos de "stock bajo" para productos que nunca se han comprado)
  productInUse(p) {
    if (Number(p.openingStock) > 0 || (p.adjustments || []).length) return true;
    if (this.data.purchases.some(x => x.productId === p.id)) return true;
    return !!(this.inventoryState && this.inventoryState[p.id] && this.inventoryState[p.id].consumed > 0);
  }

  // Si la cuenta traía las existencias de ejemplo que venían con la app, se ofrece ponerlas en cero
  offerSampleStockCleanup(migration) {
    if (this.data.settings.sampleStockChecked) return;
    const samples = (migration || []).filter(m => m.looksLikeSample && m.opening > 0);
    this.data.settings.sampleStockChecked = true;
    if (samples.length === 0) { this.saveToStorage(); return; }

    const oz = samples.reduce((a, m) => a + m.opening, 0);
    const value = samples.reduce((a, m) => a + m.opening * m.openingCost, 0);
    const cur = this.data.settings.currency || '$';
    const msg = `Tu inventario trae ${oz.toFixed(1)} oz (unos ${cur}${value.toFixed(2)}) de existencias de ejemplo que venían con la app y no son compras tuyas. ¿Ponerlas en cero? (recomendado: así el valor de tu almacén será real)`;
    const done = () => { this.saveToStorage(); this.renderAll(); };
    this.showConfirm(msg, () => {
      samples.forEach(m => {
        const p = this.data.products.find(x => x.id === m.id);
        if (p) { p.openingStock = 0; p.openingCost = 0; }
      });
      this.recomputeInventory();
      done();
      this.showToast('Existencias de ejemplo puestas en cero', 'success');
    }, done);
  }

  // Los meses cerrados no se pueden modificar (hay que reabrirlos en "Cierre de mes")
  guardClosed(date) {
    if (date && Calc.isClosed(this.data.settings, date)) {
      this.showToast(`El mes ${this.monthLabel(String(date).slice(0, 7))} está cerrado. Reábrelo en "Cierre de mes" si necesitas cambiar algo.`, 'warning');
      return true;
    }
    return false;
  }

  // Guarda los cambios: SIEMPRE hace copia local de seguridad primero y luego sube a la nube.
  // Si se pasa { successMessage }, ese aviso verde SOLO aparece cuando Firestore confirma el guardado.
  saveToStorage(options = {}) {
    this.recomputeInventory();
    if (this.cloud) {
      const uid = this.currentUid;
      const rev = ++this.saveRevision;

      // 1) Respaldo local inmediato y cola persistente de cambios pendientes
      this.pendingOps = computePendingOps(uid, this.baseSnapshot, this.data, {
        errorCode: (this.lastSyncError && this.lastSyncError.code) || '',
        errorMessage: (this.lastSyncError && this.lastSyncError.message) || ''
      });
      this.writePendingSync(this.pendingOps);
      this.writeSafetyBackup(uid, this.data, this.hasPendingOps());

      // Si aún no se ha leído la nube, no sobrescribimos nada: los cambios quedan protegidos aquí
      if (!this.cloudLoaded) {
        this.setSyncStatus(this.lastSyncError ? 'error' : 'pending');
        this.updateCloudWarningBanner();
        this.updateLocalSafetyUI();
        if (options.successMessage) {
          this.showToast('Guardado solo en este teléfono (pendiente de subir a la nube).', 'warning');
        }
        return;
      }

      this.pendingSaves++;
      this.setSyncStatus('saving');
      this.updateCloudWarningBanner();

      if (!navigator.onLine && options.successMessage) {
        this.showToast('Sin conexión: guardado en este teléfono. Se subirá al volver internet.', 'warning');
      }

      this.cloud.sync(this.data)
        .then(() => {
          this.pendingSaves = Math.max(0, this.pendingSaves - 1);
          if (uid !== this.currentUid) return;
          if (this.saveRevision === rev) {
            this.clearPendingSync();
            this.lastSyncError = null;
            this.baseSnapshot = cloneData(this.data);
            this.writeSafetyBackup(uid, this.data, false);
            if (this.pendingSaves === 0) this.setSyncStatus('synced');
            this.updateCloudWarningBanner();
            this.updateLocalSafetyUI();
            if (options.successMessage) {
              this.showToast(options.successMessage, options.successType || 'success');
            }
          } else if (options.successMessage && !this.lastSyncError && navigator.onLine) {
            this.showToast(options.successMessage, options.successType || 'success');
          }
        })
        .catch(err => {
          this.pendingSaves = Math.max(0, this.pendingSaves - 1);
          if (uid !== this.currentUid) return;
          console.error('Error guardando en la nube:', err);
          const code = (err && err.code) || '';
          const msg = this.cloudErrorMessage(err);
          this.lastSyncError = { code, message: msg };
          this.pendingOps = computePendingOps(uid, this.baseSnapshot, this.data, {
            errorCode: code,
            errorMessage: msg
          });
          this.writePendingSync(this.pendingOps);
          this.writeSafetyBackup(uid, this.data, true);
          this.setSyncStatus('error');
          this.updateCloudWarningBanner();
          this.updateLocalSafetyUI();
          this.showToast(`${msg} Tus cambios quedaron guardados en este teléfono.`, 'danger');
        });
      return;
    }

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.data));
      this.writeSafetyBackup('local', this.data, false);
      if (options.successMessage) {
        this.showToast(options.successMessage, options.successType || 'success');
      }
    } catch (e) {
      console.error('Error guardando en almacenamiento:', e);
      this.showToast('Error al guardar datos localmente', 'danger');
    }
  }

  // ================= NAVEGACIÓN Y EVENTOS =================
  bindEvents() {
    // Pestañas
    const navButtons = document.querySelectorAll('.nav-btn[data-tab], .mobile-nav-item[data-tab], .more-sheet [data-tab]');
    navButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        const targetTab = btn.getAttribute('data-tab');
        this.switchTab(targetTab);
      });
    });

    // Fechas de hoy por defecto en modales
    const todayStr = todayLocal();
    const dateInputs = ['jobDate', 'purchaseDate', 'expenseDate'];
    dateInputs.forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = todayStr;
    });

    this.bindMobileUI();

    // Cerrar modales con ESC
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const openModals = document.querySelectorAll('.modal-backdrop:not(.hidden)');
        openModals.forEach(m => m.classList.add('hidden'));
      }
    });
  }

  switchTab(tabId) {
    document.querySelectorAll('.nav-btn, .mobile-nav-item').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));

    const pane = document.getElementById(`tab-${tabId}`);
    document.querySelectorAll(`[data-tab="${tabId}"]`).forEach(b => b.classList.add('active'));
    const moreBtn = document.querySelector('.mobile-nav-item[data-more]');
    if (moreBtn) moreBtn.classList.toggle('active', MORE_TABS.includes(tabId));
    if (pane) pane.classList.add('active');
    this.closeSheets();
    window.scrollTo({ top: 0 });

    if (tabId === 'dashboard') {
      this.renderDashboard();
      if (this.renderDashboardAppointments) this.renderDashboardAppointments();
    }
    if (tabId === 'trabajos') this.renderJobsTable();
    if (tabId === 'compras') this.renderPurchasesTable();
    if (tabId === 'inventario') this.renderInventory();
    if (tabId === 'gastos') this.renderExpenses();
    if (tabId === 'cobros') this.renderCobros();
    if (tabId === 'cierre') this.renderCierre();
    if (tabId === 'citas' && this.renderCitas) this.renderCitas();
  }

  renderAll() {
    this.recomputeInventory();
    this.renderDashboard();
    this.renderJobsTable();
    this.renderPurchasesTable();
    this.renderInventory();
    this.renderExpenses();
    this.renderCobros();
    this.renderCierre();
    if (this.renderCitas) this.renderCitas();
    this.checkStockAlerts();
    this.refreshSuggestions();
    this.updateBadges();
    if (this.checkTomorrowAppointmentReminder) this.checkTomorrowAppointmentReminder();
  }

  // ================= GESTIÓN DE PRODUCTOS =================
  openNewProductModal(fromPurchase = false) {
    document.getElementById('modalProductTitle').textContent = 'Crear Nuevo Producto en Inventario';
    document.getElementById('productEditId').value = '';
    document.getElementById('productName').value = '';
    document.getElementById('productCategory').value = 'otros';
    document.getElementById('productMinStock').value = '8';
    document.getElementById('productInitialStock').value = '0';
    document.getElementById('productInitialCost').value = '0.00';

    document.getElementById('productInitialStockContainer').classList.remove('hidden');
    document.getElementById('productInitialCostContainer').classList.remove('hidden');

    this.productOpenedFromPurchase = fromPurchase;
    this.openModal('modalProduct');
  }

  openEditProductModal(id) {
    const prod = this.data.products.find(p => p.id === id);
    if (!prod) return;

    document.getElementById('modalProductTitle').textContent = 'Editar Producto';
    document.getElementById('productEditId').value = prod.id;
    document.getElementById('productName').value = prod.name;
    document.getElementById('productCategory').value = prod.category || 'otros';
    document.getElementById('productMinStock').value = prod.minStock || 8;

    // En edición ocultamos stock inicial para no alterar el cálculo de compras
    document.getElementById('productInitialStockContainer').classList.add('hidden');
    document.getElementById('productInitialCostContainer').classList.add('hidden');

    this.productOpenedFromPurchase = false;
    this.openModal('modalProduct');
  }

  handleSaveProduct(e) {
    e.preventDefault();
    const editId = document.getElementById('productEditId').value;
    const name = document.getElementById('productName').value.trim();
    const category = document.getElementById('productCategory').value;
    const minStock = parseFloat(document.getElementById('productMinStock').value) || 0;

    if (!name) {
      this.showToast('Por favor escribe un nombre de producto', 'danger');
      return;
    }

    let successMsg = '';
    if (editId) {
      const prod = this.data.products.find(p => p.id === editId);
      if (prod) {
        prod.name = name;
        prod.category = category;
        prod.minStock = minStock;
        successMsg = `Producto "${name}" actualizado`;
      }
    } else {
      const initialStock = parseFloat(document.getElementById('productInitialStock').value) || 0;
      const initialCost = parseFloat(document.getElementById('productInitialCost').value) || 0;

      const newProd = {
        id: newId('prod'),
        name: name,
        category: category,
        unit: 'oz',
        minStock: minStock,
        openingStock: initialStock,
        openingCost: initialCost,
        openingDate: todayLocal(),
        adjustments: []
      };
      this.data.products.push(newProd);
      successMsg = `Nuevo producto "${name}" guardado en la nube`;

      if (this.productOpenedFromPurchase) {
        this.renderPurchaseProductOptions(newProd.id);
      }
    }

    this.saveToStorage({ successMessage: successMsg });
    this.closeModal('modalProduct');
    this.renderInventory();
    this.renderDashboard();
    this.checkStockAlerts();
  }

  deleteProduct(id) {
    const prod = this.data.products.find(p => p.id === id);
    if (!prod) return;

    // Verificar si tiene compras o trabajos asociados
    const hasPurchases = this.data.purchases.some(p => p.productId === id);
    const hasJobs = this.data.jobs.some(j => (j.consumedProducts || []).some(cp => cp.productId === id));

    let msg = `¿Deseas eliminar el producto "${prod.name}"?`;
    if (hasPurchases || hasJobs) {
      msg += ` Atención: Tiene registros de compras o consumos en trabajos.`;
    }

    this.showConfirm(msg, () => {
      this.data.products = this.data.products.filter(p => p.id !== id);
      this.saveToStorage({ successMessage: 'Producto eliminado', successType: 'info' });
      this.renderInventory();
      this.renderDashboard();
      this.checkStockAlerts();
    });
  }

  renderInventory() {
    const container = document.getElementById('inventoryGrid');
    const tableBody = document.getElementById('inventoryDetailTableBody');
    if (!container || !tableBody) return;

    container.innerHTML = '';
    tableBody.innerHTML = '';

    if (this.data.products.length === 0) {
      container.innerHTML = `
        <div class="col-span-full card p-4 text-center">
          <p class="text-muted">No tienes productos en catálogo aún.</p>
          <button class="btn btn-primary mt-2" onclick="app.openNewProductModal()">+ Agregar Primer Producto</button>
        </div>
      `;
      tableBody.innerHTML = `<tr><td colspan="8" class="text-center text-muted">No hay productos registrados.</td></tr>`;
      return;
    }

    const cur = this.data.settings.currency || '$';

    this.data.products.forEach(prod => {
      const stock = Number(prod.stock || 0);
      const minStock = Number(prod.minStock || 8);
      const avgCost = Number(prod.avgCost || 0);
      const totalVal = Math.max(0, stock) * avgCost;
      const consumed = Number(prod.totalConsumed || 0);

      // Nivel de stock
      let statusClass = 'stock-good';
      let statusFill = 'stock-good-fill';
      let statusLabel = 'Stock Óptimo';
      let percent = Math.min(100, Math.max(10, (stock / (minStock * 2.5)) * 100));

      if (stock <= 0) {
        statusClass = 'stock-danger';
        statusFill = 'stock-danger-fill';
        statusLabel = stock < 0
          ? `Faltan ${Math.abs(stock).toFixed(1)} oz (registra la compra)`
          : '¡Agotado!';
        percent = 5;
      } else if (stock <= minStock) {
        statusClass = 'stock-warn';
        statusFill = 'stock-warn-fill';
        statusLabel = 'Stock Bajo (Comprar)';
        percent = 25;
      }

      // Tarjeta de catálogo
      const card = document.createElement('div');
      card.className = 'prod-card';
      card.innerHTML = `
        <div>
          <span class="prod-badge-category">${this.formatCategoryName(prod.category)}</span>
          <h4 class="prod-title">${this.escapeHtml(prod.name)}</h4>
          <div class="prod-stock-badge">
            <span class="prod-stock-ounces ${statusClass}">${stock.toFixed(1)}</span>
            <span class="prod-stock-unit">onzas disponibles</span>
          </div>
          <div class="prod-bar">
            <div class="prod-bar-fill ${statusFill}" style="width: ${percent}%;"></div>
          </div>
          <div class="prod-meta-grid">
            <span class="prod-meta-label">Costo Promedio:</span>
            <span class="prod-meta-val">${cur}${avgCost.toFixed(2)} / oz</span>
            <span class="prod-meta-label">Valor en Almacén:</span>
            <span class="prod-meta-val">${cur}${totalVal.toFixed(2)}</span>
            <span class="prod-meta-label">Stock de Alerta:</span>
            <span class="prod-meta-val">${minStock} oz</span>
            <span class="prod-meta-label">Total Gastado:</span>
            <span class="prod-meta-val">${consumed.toFixed(1)} oz</span>
          </div>
        </div>
        <div class="prod-actions">
          <button class="btn btn-sm btn-secondary" style="flex:1;" onclick="app.quickAddPurchase('${prod.id}')">+ Comprar</button>
          <button class="btn btn-sm btn-outline" title="Corregir la cantidad después de contar" onclick="app.openAdjustModal('${prod.id}')">Contar</button>
          <button class="btn btn-sm btn-outline" onclick="app.openEditProductModal('${prod.id}')">Editar</button>
          <button class="btn btn-sm btn-outline text-danger" title="Eliminar" onclick="app.deleteProduct('${prod.id}')">&times;</button>
        </div>
      `;
      container.appendChild(card);

      // Fila de tabla detallada
      const row = document.createElement('tr');
      row.innerHTML = `
        <td><strong>${this.escapeHtml(prod.name)}</strong></td>
        <td><span class="prod-badge-category">${this.formatCategoryName(prod.category)}</span></td>
        <td><strong class="${statusClass}">${stock.toFixed(2)} oz</strong></td>
        <td>${cur}${avgCost.toFixed(2)} / oz</td>
        <td><strong>${cur}${totalVal.toFixed(2)}</strong></td>
        <td>${consumed.toFixed(1)} oz</td>
        <td><span class="${statusClass} font-bold">${statusLabel}</span></td>
        <td>
          <button class="btn btn-xs btn-outline" onclick="app.openAdjustModal('${prod.id}')">Contar</button>
          <button class="btn btn-xs btn-outline" onclick="app.openEditProductModal('${prod.id}')">Editar</button>
          <button class="btn btn-xs btn-outline text-danger" onclick="app.deleteProduct('${prod.id}')">Eliminar</button>
        </td>
      `;
      tableBody.appendChild(row);
    });
  }

  quickAddPurchase(productId) {
    this.openNewPurchaseModal();
    const select = document.getElementById('purchaseProductId');
    if (select) {
      select.value = productId;
      this.updatePurchaseUnitHelp();
    }
  }

  // ================= MÓDULO DE COMPRAS (PRECIOS VARIABLES Y ONZAS) =================
  openNewPurchaseModal() {
    document.getElementById('modalPurchaseTitle').textContent = 'Registrar Nueva Compra de Producto';
    document.getElementById('purchaseEditId').value = '';
    document.getElementById('purchaseDate').value = todayLocal();
    document.getElementById('purchaseTotalOunces').value = '';
    document.getElementById('purchasePackagesCount').value = '1';
    document.getElementById('purchaseOuncesPerPackage').value = '';
    document.getElementById('purchaseTotalCost').value = '';
    document.getElementById('purchaseSupplier').value = '';
    document.getElementById('purchaseInvoice').value = '';
    document.getElementById('purchaseNotes').value = '';

    // Modo por defecto
    const totalOzRadio = document.querySelector('input[name="purchaseEntryMode"][value="totalOunces"]');
    if (totalOzRadio) totalOzRadio.checked = true;
    this.togglePurchaseMode();

    this.renderPurchaseProductOptions();
    this.calculatePurchaseOunceCost();
    this.openModal('modalPurchase');
  }

  renderPurchaseProductOptions(selectedId = null) {
    const select = document.getElementById('purchaseProductId');
    const filterSelect = document.getElementById('filterPurchaseProduct');

    const optionsHtml = this.data.products.map(p => {
      const isSel = selectedId === p.id ? 'selected' : '';
      return `<option value="${p.id}" ${isSel}>${this.escapeHtml(p.name)} (Stock actual: ${Number(p.stock || 0).toFixed(1)} oz)</option>`;
    }).join('');

    if (select) {
      select.innerHTML = optionsHtml || '<option value="">Crea un producto primero</option>';
      this.updatePurchaseUnitHelp();
    }

    if (filterSelect) {
      filterSelect.innerHTML = `<option value="all">Todos los productos</option>` + this.data.products.map(p => {
        return `<option value="${p.id}">${this.escapeHtml(p.name)}</option>`;
      }).join('');
    }
  }

  updatePurchaseUnitHelp() {
    const select = document.getElementById('purchaseProductId');
    if (!select || !select.value) return;
    const prod = this.data.products.find(p => p.id === select.value);
    const notice = document.getElementById('purchaseImpactNotice');
    if (prod && notice) {
      const cur = this.data.settings.currency || '$';
      notice.textContent = `Stock actual: ${prod.stock.toFixed(1)} oz. Costo promedio anterior: ${cur}${prod.avgCost.toFixed(2)}/oz.`;
    }
  }

  togglePurchaseMode() {
    const mode = document.querySelector('input[name="purchaseEntryMode"]:checked')?.value || 'totalOunces';
    const totalOzBox = document.getElementById('modeTotalOuncesContainer');
    const pkgBox = document.getElementById('modeByPackagesContainer');

    if (mode === 'totalOunces') {
      totalOzBox.classList.remove('hidden');
      pkgBox.classList.add('hidden');
    } else {
      totalOzBox.classList.add('hidden');
      pkgBox.classList.remove('hidden');
      this.calculatePurchaseFromPackages();
    }
    this.calculatePurchaseOunceCost();
  }

  calculatePurchaseFromPackages() {
    const count = parseFloat(document.getElementById('purchasePackagesCount').value) || 0;
    const ozPerPkg = parseFloat(document.getElementById('purchaseOuncesPerPackage').value) || 0;
    const totalOz = count * ozPerPkg;
    document.getElementById('purchaseTotalOunces').value = totalOz > 0 ? totalOz.toFixed(2) : '';
    this.calculatePurchaseOunceCost();
  }

  calculatePurchaseOunceCost() {
    const totalCost = parseFloat(document.getElementById('purchaseTotalCost').value) || 0;
    const totalOz = parseFloat(document.getElementById('purchaseTotalOunces').value) || 0;
    const display = document.getElementById('purchaseCalculatedCostPerOunce');
    const cur = this.data.settings.currency || '$';

    if (totalOz > 0 && totalCost > 0) {
      const costPerOz = totalCost / totalOz;
      display.textContent = `${cur}${costPerOz.toFixed(3)} / oz`;
    } else {
      display.textContent = `${cur}0.00 / oz`;
    }
  }

  handleSavePurchase(e) {
    e.preventDefault();
    const editId = document.getElementById('purchaseEditId').value;
    const date = document.getElementById('purchaseDate').value;
    const productId = document.getElementById('purchaseProductId').value;
    const totalOunces = parseFloat(document.getElementById('purchaseTotalOunces').value) || 0;
    const totalCost = parseFloat(document.getElementById('purchaseTotalCost').value) || 0;
    const supplier = document.getElementById('purchaseSupplier').value.trim();
    const invoice = document.getElementById('purchaseInvoice').value.trim();
    const notes = document.getElementById('purchaseNotes').value.trim();

    if (!productId) {
      this.showToast('Selecciona un producto para la compra', 'danger');
      return;
    }
    if (totalOunces <= 0 || totalCost <= 0) {
      this.showToast('La cantidad de onzas y el costo deben ser mayores a cero', 'danger');
      return;
    }

    const costPerOunce = totalCost / totalOunces;
    const product = this.data.products.find(p => p.id === productId);

    if (!product) {
      this.showToast('El producto seleccionado no existe', 'danger');
      return;
    }

    // Modo de ingreso (para historial)
    const mode = document.querySelector('input[name="purchaseEntryMode"]:checked')?.value;
    let presentationInfo = `${totalOunces} oz directas`;
    if (mode === 'byPackages') {
      const count = document.getElementById('purchasePackagesCount').value;
      const ozPer = document.getElementById('purchaseOuncesPerPackage').value;
      presentationInfo = `${count} bote(s) de ${ozPer} oz`;
    }

    const oldPurchase = editId ? this.data.purchases.find(p => p.id === editId) : null;
    if (this.guardClosed(date) || (oldPurchase && this.guardClosed(oldPurchase.date))) return;

    const record = {
      id: editId || newId('purch'),
      date,
      productId,
      productName: product.name,
      presentationInfo,
      totalOunces,
      totalCost: round2(totalCost),
      costPerOunce,
      supplier,
      invoice,
      notes
    };

    // El stock y el costo promedio se recalculan solos a partir de las compras
    let successMsg = '';
    if (oldPurchase) {
      const idx = this.data.purchases.findIndex(p => p.id === editId);
      this.data.purchases[idx] = record;
      successMsg = 'Compra actualizada; el stock y el costo promedio se recalcularon';
    } else {
      this.data.purchases.unshift(record);
      successMsg = `Compra de ${totalOunces} oz de ${product.name} guardada en la nube`;
    }

    this.saveToStorage({ successMessage: successMsg });
    this.closeModal('modalPurchase');
    this.renderPurchasesTable();
    this.renderInventory();
    this.renderDashboard();
    this.checkStockAlerts();
  }

  openEditPurchaseModal(id) {
    const p = this.data.purchases.find(x => x.id === id);
    if (!p) return;
    this.openNewPurchaseModal();
    document.getElementById('modalPurchaseTitle').textContent = 'Editar Compra';
    document.getElementById('purchaseEditId').value = p.id;
    document.getElementById('purchaseDate').value = p.date;
    this.renderPurchaseProductOptions(p.productId);
    document.getElementById('purchaseTotalOunces').value = p.totalOunces;
    document.getElementById('purchaseTotalCost').value = p.totalCost;
    document.getElementById('purchaseSupplier').value = p.supplier || '';
    document.getElementById('purchaseInvoice').value = p.invoice || '';
    document.getElementById('purchaseNotes').value = p.notes || '';
    this.calculatePurchaseOunceCost();
  }

  deletePurchase(id) {
    const purchase = this.data.purchases.find(p => p.id === id);
    if (!purchase) return;
    if (this.guardClosed(purchase.date)) return;

    this.showConfirm(`¿Deseas eliminar esta compra de ${purchase.totalOunces} oz de ${purchase.productName}? El stock y el costo promedio se recalcularán.`, () => {
      this.data.purchases = this.data.purchases.filter(p => p.id !== id);
      this.saveToStorage({ successMessage: 'Compra eliminada y stock recalculado', successType: 'info' });
      this.renderPurchasesTable();
      this.renderInventory();
      this.renderDashboard();
      this.checkStockAlerts();
    });
  }

  renderPurchasesTable() {
    const tbody = document.getElementById('purchasesTableBody');
    if (!tbody) return;

    const filterProduct = document.getElementById('filterPurchaseProduct')?.value || 'all';
    const cur = this.data.settings.currency || '$';

    let filtered = this.data.purchases;
    if (filterProduct !== 'all') {
      filtered = filtered.filter(p => p.productId === filterProduct);
    }

    tbody.innerHTML = '';

    let totalAmount = 0;
    let totalOz = 0;

    filtered.forEach(p => {
      totalAmount += p.totalCost;
      totalOz += p.totalOunces;

      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${this.formatDate(p.date)}</td>
        <td><strong>${this.escapeHtml(p.productName)}</strong></td>
        <td><span class="text-muted">${this.escapeHtml(p.presentationInfo || '-')}</span></td>
        <td><strong class="text-success">+${Number(p.totalOunces).toFixed(1)} oz</strong></td>
        <td><strong>${cur}${Number(p.totalCost).toFixed(2)}</strong></td>
        <td><span class="badge-cost font-bold">${cur}${Number(p.costPerOunce).toFixed(3)} / oz</span></td>
        <td>
          <div>${this.escapeHtml(p.supplier || 'Comercio')}</div>
          ${p.notes ? `<small class="text-muted">${this.escapeHtml(p.notes)}</small>` : ''}
        </td>
        <td>
          <button class="btn btn-xs btn-outline" onclick="app.openEditPurchaseModal('${p.id}')">Editar</button>
          <button class="btn btn-xs btn-outline text-danger" onclick="app.deletePurchase('${p.id}')">Eliminar</button>
        </td>
      `;
      tbody.appendChild(tr);
    });

    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" class="text-center text-muted p-4">No hay compras registradas con este filtro.</td></tr>`;
    }

    // Actualizar KPIs de compras
    const kpiAmount = document.getElementById('kpiTotalPurchasesAmount');
    const kpiCount = document.getElementById('kpiPurchasesCount');
    const kpiOz = document.getElementById('kpiTotalPurchasesOunces');
    const kpiAvg = document.getElementById('kpiAvgOunceCost');

    if (kpiAmount) kpiAmount.textContent = `${cur}${totalAmount.toFixed(2)}`;
    if (kpiCount) kpiCount.textContent = `${filtered.length} compra(s)`;
    if (kpiOz) kpiOz.textContent = `${totalOz.toFixed(1)} oz`;
    if (kpiAvg) {
      const avg = totalOz > 0 ? (totalAmount / totalOz) : 0;
      kpiAvg.textContent = `${cur}${avg.toFixed(3)} / oz`;
    }
  }

  // ================= MÓDULO DE TRABAJOS (CONSUMO DE ONZAS Y FINANZAS) =================
  openNewJobModal() {
    this.pendingAppointmentId = null;
    document.getElementById('modalJobTitle').textContent = 'Registrar Nuevo Trabajo de Peluquería';
    document.getElementById('jobEditId').value = '';
    document.getElementById('jobDate').value = todayLocal();
    document.getElementById('jobClient').value = '';
    document.getElementById('jobService').value = '';
    document.getElementById('jobStylist').value = '';
    document.getElementById('jobCharge').value = '';
    document.getElementById('jobSalaryType').value = 'amount';
    document.getElementById('jobSalaryValue').value = '0';
    document.getElementById('jobNotes').value = '';

    this.currentJobProducts = [];
    this.renderJobProductRows();
    this.calculateJobFinancials();
    this.setupJobPayment(null);
    this.hideCopyHint();
    this.openModal('modalJob');
  }

  openEditJobModal(jobId) {
    this.pendingAppointmentId = null;
    const job = this.data.jobs.find(j => j.id === jobId);
    if (!job) return;

    document.getElementById('modalJobTitle').textContent = 'Editar Trabajo de Peluquería';
    document.getElementById('jobEditId').value = job.id;
    document.getElementById('jobDate').value = job.date;
    document.getElementById('jobClient').value = job.client;
    document.getElementById('jobService').value = job.service;
    document.getElementById('jobStylist').value = job.stylist || '';
    document.getElementById('jobCharge').value = job.chargedAmount;
    document.getElementById('jobSalaryType').value = job.salaryType || 'amount';
    document.getElementById('jobSalaryValue').value = job.salaryInputValue || job.salaryAmount || '0';
    document.getElementById('jobNotes').value = job.notes || '';

    // Cargar productos consumidos previamente
    this.currentJobProducts = (job.consumedProducts || []).map(cp => ({ ...cp }));
    this.renderJobProductRows();
    this.calculateJobFinancials();
    this.setupJobPayment(job);
    this.hideCopyHint();
    this.openModal('modalJob');
  }

  // Costo por onza de una fila: el que ya tenía el trabajo al editarlo (congelado);
  // si es una fila nueva o se cambió el producto, el costo promedio actual.
  itemUnitCost(item) {
    if (item && item.costPerOunce !== undefined && item.costPerOunce !== null) {
      return Number(item.costPerOunce) || 0;
    }
    const prod = this.data.products.find(p => p.id === (item && item.productId));
    return prod ? Number(prod.avgCost || 0) : 0;
  }

  addJobProductRow(productId = '', ounces = 1) {
    if (this.data.products.length === 0) {
      this.showToast('Primero debes crear productos en el inventario', 'warning');
      return;
    }
    const defaultProdId = productId || this.data.products[0].id;
    this.currentJobProducts.push({
      productId: defaultProdId,
      ounces: ounces
    });
    this.renderJobProductRows();
    this.calculateJobFinancials();
  }

  removeJobProductRow(index) {
    this.currentJobProducts.splice(index, 1);
    this.renderJobProductRows();
    this.calculateJobFinancials();
  }

  renderJobProductRows() {
    const container = document.getElementById('jobProductsContainer');
    if (!container) return;

    container.innerHTML = '';
    const cur = this.data.settings.currency || '$';

    if (this.currentJobProducts.length === 0) {
      container.innerHTML = `
        <div class="text-center text-muted p-2 text-sm">
          No has agregado productos consumidos para este servicio aún.
          <br><button type="button" class="btn btn-xs btn-outline-info mt-1" onclick="app.addJobProductRow()">+ Agregar Peróxido, Tinte, etc.</button>
        </div>
      `;
      return;
    }

    this.currentJobProducts.forEach((item, index) => {
      const prod = this.data.products.find(p => p.id === item.productId);
      const avgCost = this.itemUnitCost(item);
      const oz = parseFloat(item.ounces) || 0;
      const rowCost = oz * avgCost;

      const row = document.createElement('div');
      row.className = 'job-product-row';

      const selectOptions = this.data.products.map(p => {
        const isSel = p.id === item.productId ? 'selected' : '';
        return `<option value="${p.id}" ${isSel}>${this.escapeHtml(p.name)} (${cur}${Number(p.avgCost).toFixed(2)}/oz)</option>`;
      }).join('');

      row.innerHTML = `
        <div>
          <select class="form-control form-control-sm" onchange="app.updateJobProductRowProduct(${index}, this.value)">
            ${selectOptions}
          </select>
        </div>
        <div>
          <div class="flex-row gap-2">
            <input type="number" step="0.1" min="0.1" class="form-control form-control-sm" value="${item.ounces}" 
                   placeholder="Onzas" oninput="app.updateJobProductRowOunces(${index}, this.value)">
            <span class="text-xs font-bold text-muted">oz</span>
          </div>
        </div>
        <div class="job-product-cost-badge">
          Costó: <strong>${cur}${rowCost.toFixed(2)}</strong>
        </div>
        <div>
          <button type="button" class="btn btn-xs btn-outline text-danger" title="Quitar" onclick="app.removeJobProductRow(${index})">&times;</button>
        </div>
      `;
      container.appendChild(row);
    });
  }

  updateJobProductRowProduct(index, newProductId) {
    if (this.currentJobProducts[index]) {
      this.currentJobProducts[index].productId = newProductId;
      delete this.currentJobProducts[index].costPerOunce; // otro producto: costo actual
      this.renderJobProductRows();
      this.calculateJobFinancials();
    }
  }

  updateJobProductRowOunces(index, value) {
    if (this.currentJobProducts[index]) {
      this.currentJobProducts[index].ounces = parseFloat(value) || 0;
      this.calculateJobFinancials();
      // Actualizar etiqueta de costo sin redibujar todo el input
      const prod = this.data.products.find(p => p.id === this.currentJobProducts[index].productId);
      const cur = this.data.settings.currency || '$';
      const costBadge = document.querySelectorAll('.job-product-cost-badge')[index];
      if (costBadge && prod) {
        costBadge.innerHTML = `Costó: <strong>${cur}${(this.currentJobProducts[index].ounces * this.itemUnitCost(this.currentJobProducts[index])).toFixed(2)}</strong>`;
      }
    }
  }

  calculateJobFinancials() {
    const cur = this.data.settings.currency || '$';
    const charged = parseFloat(document.getElementById('jobCharge')?.value) || 0;
    const salaryType = document.getElementById('jobSalaryType')?.value || 'amount';
    const salaryValue = parseFloat(document.getElementById('jobSalaryValue')?.value) || 0;

    // Calcular costo de materiales consumidos
    let totalMaterialCost = 0;
    this.currentJobProducts.forEach(item => {
      const oz = parseFloat(item.ounces) || 0;
      if (oz > 0) {
        totalMaterialCost += oz * this.itemUnitCost(item);
      }
    });

    // Calcular salario
    let calculatedSalary = 0;
    if (salaryType === 'percent') {
      calculatedSalary = (charged * Math.min(100, Math.max(0, salaryValue))) / 100;
    } else {
      calculatedSalary = Math.max(0, salaryValue);
    }
    totalMaterialCost = round2(totalMaterialCost);
    calculatedSalary = round2(calculatedSalary);

    // Ganancia / Mano de Obra del Salón
    const salonProfit = round2(charged - totalMaterialCost - calculatedSalary);

    // Actualizar UI
    const materialCostDisplay = document.getElementById('jobTotalMaterialCostDisplay');
    if (materialCostDisplay) materialCostDisplay.textContent = `${cur}${totalMaterialCost.toFixed(2)}`;

    const splitCharged = document.getElementById('splitCharged');
    const splitMaterial = document.getElementById('splitMaterial');
    const splitSalary = document.getElementById('splitSalary');
    const splitProfit = document.getElementById('splitProfit');

    if (splitCharged) splitCharged.textContent = `${cur}${charged.toFixed(2)}`;
    if (splitMaterial) splitMaterial.textContent = `${cur}${totalMaterialCost.toFixed(2)}`;
    if (splitSalary) splitSalary.textContent = `${cur}${calculatedSalary.toFixed(2)}`;
    if (splitProfit) {
      splitProfit.textContent = `${cur}${salonProfit.toFixed(2)}`;
      splitProfit.className = salonProfit >= 0 ? 'split-amount text-success' : 'split-amount text-danger';
    }

    return {
      charged,
      totalMaterialCost,
      calculatedSalary,
      salonProfit
    };
  }

  handleSaveJob(e) {
    e.preventDefault();
    const editId = document.getElementById('jobEditId').value;
    const date = document.getElementById('jobDate').value;
    const client = document.getElementById('jobClient').value.trim();
    const service = document.getElementById('jobService').value.trim();
    const stylist = document.getElementById('jobStylist').value.trim();
    const salaryType = document.getElementById('jobSalaryType').value;
    const salaryInputValue = parseFloat(document.getElementById('jobSalaryValue').value) || 0;
    const notes = document.getElementById('jobNotes').value.trim();

    if (!client || !service) {
      this.showToast('Por favor completa el nombre de la clienta y el servicio', 'danger');
      return;
    }

    const financials = this.calculateJobFinancials();
    financials.charged = round2(financials.charged);
    if (financials.charged <= 0) {
      this.showToast('El cobro a la clienta debe ser mayor a 0', 'danger');
      return;
    }

    // Preparar lista de productos consumidos con nombres y costos congelados
    const consumedProductsDetails = this.currentJobProducts
      .filter(item => parseFloat(item.ounces) > 0)
      .map(item => {
        const prod = this.data.products.find(p => p.id === item.productId);
        const costPerOz = this.itemUnitCost(item);
        const oz = parseFloat(item.ounces);
        return {
          productId: item.productId,
          productName: prod ? prod.name : (item.productName || 'Insumo'),
          ounces: oz,
          costPerOunce: costPerOz,
          totalCost: round2(oz * costPerOz)
        };
      });

    // ---- Pagos de la clienta ----
    const old = editId ? this.data.jobs.find(j => j.id === editId) : null;
    if (this.guardClosed(date) || (old && this.guardClosed(old.date))) return;

    let payments;
    if (old) {
      // Al editar se conservan los abonos ya registrados (los trabajos antiguos cuentan como cobrados completos)
      payments = Array.isArray(old.payments)
        ? old.payments.map(p => ({ ...p }))
        : [{ id: newId('pay'), date: old.date, amount: round2(old.chargedAmount), method: '' }];
      const paid = round2(payments.reduce((a, p) => a + Number(p.amount || 0), 0));
      if (financials.charged + 0.004 < paid) {
        this.showToast(`El precio no puede ser menor a lo ya cobrado (${this.data.settings.currency || '$'}${paid.toFixed(2)}). Primero corrige los abonos en la pestaña Cobros.`, 'danger');
        return;
      }
    } else {
      payments = this.buildNewJobPayments(date, financials.charged);
      if (!payments) return;
    }

    const record = {
      id: editId || newId('job'),
      date,
      client,
      service,
      stylist,
      chargedAmount: financials.charged,
      materialCost: financials.totalMaterialCost,
      salaryType,
      salaryInputValue,
      salaryAmount: financials.calculatedSalary,
      salonProfit: financials.salonProfit,
      consumedProducts: consumedProductsDetails,
      payments,
      notes
    };

    // El consumo de onzas se descuenta solo: el stock se calcula a partir de los trabajos
    let successMsg = '';
    if (old) {
      const idx = this.data.jobs.findIndex(j => j.id === editId);
      this.data.jobs[idx] = record;
      successMsg = 'Trabajo actualizado y guardado en la nube';
    } else {
      this.data.jobs.unshift(record);
      successMsg = `Trabajo de "${client}" guardado en la nube`;
    }

    this.recomputeInventory();
    const negatives = [...new Set(this.currentJobProducts.map(i => i.productId))]
      .map(id => this.data.products.find(p => p.id === id))
      .filter(p => p && Number(p.stock) < 0)
      .map(p => `${p.name} (${Number(p.stock).toFixed(1)} oz)`);
    if (negatives.length) {
      this.showToast(`Atención: gastaste más de lo que tienes registrado de ${negatives.join(', ')}. Registra la compra que falta.`, 'warning');
    }

    if (this.pendingAppointmentId && !old) {
      const appt = (this.data.appointments || []).find(a => a.id === this.pendingAppointmentId);
      if (appt) {
        appt.status = 'done';
        appt.linkedJobId = record.id;
      }
      this.pendingAppointmentId = null;
    }

    this.saveToStorage({ successMessage: successMsg });
    this.closeModal('modalJob');
    this.renderJobsTable();
    this.renderInventory();
    this.renderDashboard();
    if (this.renderCitas) this.renderCitas();
    this.checkStockAlerts();
  }

  deleteJob(id) {
    const job = this.data.jobs.find(j => j.id === id);
    if (!job) return;
    if (this.guardClosed(job.date)) return;

    const hasPayments = Array.isArray(job.payments) && job.payments.length > 0;
    this.showConfirm(`¿Deseas eliminar el trabajo de "${job.client}"? Las onzas consumidas volverán al inventario.${hasPayments ? ' También se borrarán los pagos registrados de este trabajo.' : ''}`, () => {
      this.data.jobs = this.data.jobs.filter(j => j.id !== id);
      this.saveToStorage({ successMessage: 'Trabajo eliminado y stock restaurado', successType: 'info' });
      this.renderJobsTable();
      this.renderInventory();
      this.renderDashboard();
      this.renderCobros();
      this.checkStockAlerts();
      this.updateBadges();
    });
  }

  renderJobsTable() {
    const tbody = document.getElementById('jobsTableBody');
    if (!tbody) return;

    const searchText = (document.getElementById('searchJobText')?.value || '').toLowerCase();
    const dateFrom = document.getElementById('filterJobDateFrom')?.value;
    const dateTo = document.getElementById('filterJobDateTo')?.value;
    const cur = this.data.settings.currency || '$';

    let filtered = this.data.jobs.filter(j => {
      if (searchText) {
        const matchClient = (j.client || '').toLowerCase().includes(searchText);
        const matchService = (j.service || '').toLowerCase().includes(searchText);
        const matchStylist = (j.stylist || '').toLowerCase().includes(searchText);
        if (!matchClient && !matchService && !matchStylist) return false;
      }
      if (dateFrom && j.date < dateFrom) return false;
      if (dateTo && j.date > dateTo) return false;
      return true;
    });

    tbody.innerHTML = '';

    let totalCharged = 0;
    let totalMaterial = 0;
    let totalSalaries = 0;
    let totalProfit = 0;
    let totalPending = 0;

    filtered.forEach(job => {
      totalCharged += Number(job.chargedAmount || 0);
      totalMaterial += Number(job.materialCost || 0);
      totalSalaries += Number(job.salaryAmount || 0);
      totalProfit += Number(job.salonProfit || 0);
      totalPending += Calc.jobBalance(job);

      // Desglose de onzas consumidas
      let consumedSummary = '<span class="text-muted text-xs">Sin consumo</span>';
      if (job.consumedProducts && job.consumedProducts.length > 0) {
        consumedSummary = job.consumedProducts.map(cp => {
          return `<span class="badge-tag">${this.escapeHtml(cp.productName)}: <strong>${cp.ounces} oz</strong></span>`;
        }).join(' ');
      }

      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${this.formatDate(job.date)}</td>
        <td><strong>${this.escapeHtml(job.client)}</strong></td>
        <td>${this.escapeHtml(job.service)}</td>
        <td>${this.escapeHtml(job.stylist || '-')}</td>
        <td>
          <div class="mb-1">${consumedSummary}</div>
          <span class="text-xs text-muted">Costo mat: ${cur}${Number(job.materialCost).toFixed(2)}</span>
        </td>
        <td><strong class="text-primary">${cur}${Number(job.chargedAmount).toFixed(2)}</strong></td>
        <td>${this.payBadgeHtml(job)}</td>
        <td><span class="text-warning font-bold">${cur}${Number(job.salaryAmount).toFixed(2)}</span></td>
        <td><strong class="${job.salonProfit >= 0 ? 'text-success' : 'text-danger'}">${cur}${Number(job.salonProfit).toFixed(2)}</strong></td>
        <td>
          <div class="btn-group">
            <button class="btn btn-xs btn-outline" onclick="app.openEditJobModal('${job.id}')">Editar</button>
            <button class="btn btn-xs btn-outline text-danger" onclick="app.deleteJob('${job.id}')">Eliminar</button>
          </div>
        </td>
      `;
      tbody.appendChild(tr);
    });

    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="10" class="text-center text-muted p-4">No se encontraron trabajos con los filtros actuales.</td></tr>`;
    }

    const summaryEl = document.getElementById('jobsTotalsSummary');
    if (summaryEl) {
      summaryEl.innerHTML = `
        <span>Facturado: <strong class="text-primary">${cur}${totalCharged.toFixed(2)}</strong></span> |
        <span>Por cobrar: <strong class="${totalPending > 0.004 ? 'text-danger' : 'text-success'}">${cur}${totalPending.toFixed(2)}</strong></span> | 
        <span>Material: <strong class="text-danger">${cur}${totalMaterial.toFixed(2)}</strong></span> | 
        <span>Salarios: <strong class="text-warning">${cur}${totalSalaries.toFixed(2)}</strong></span> | 
        <span>Ganancia Salón: <strong class="${totalProfit >= 0 ? 'text-success' : 'text-danger'}">${cur}${totalProfit.toFixed(2)}</strong></span>
      `;
    }
  }

  resetJobFilters() {
    const s = document.getElementById('searchJobText');
    const f = document.getElementById('filterJobDateFrom');
    const t = document.getElementById('filterJobDateTo');
    if (s) s.value = '';
    if (f) f.value = '';
    if (t) t.value = '';
    this.renderJobsTable();
  }

  // ================= MÓDULO DE GASTOS DEL LOCAL =================
  openNewExpenseModal(preselectedCategory = null) {
    document.getElementById('modalExpenseTitle').textContent = 'Registrar Gasto del Local';
    document.getElementById('expenseEditId').value = '';
    document.getElementById('expenseDate').value = todayLocal();
    document.getElementById('expenseCategory').value = preselectedCategory || 'local';
    document.getElementById('expenseAmount').value = '';
    document.getElementById('expenseDescription').value = '';
    document.getElementById('expensePaymentMethod').value = 'Efectivo';
    document.getElementById('expenseReceipt').value = '';

    this.openModal('modalExpense');
  }

  openEditExpenseModal(id) {
    const exp = this.data.expenses.find(e => e.id === id);
    if (!exp) return;

    document.getElementById('modalExpenseTitle').textContent = 'Editar Gasto del Local';
    document.getElementById('expenseEditId').value = exp.id;
    document.getElementById('expenseDate').value = exp.date;
    document.getElementById('expenseCategory').value = exp.category;
    document.getElementById('expenseAmount').value = exp.amount;
    document.getElementById('expenseDescription').value = exp.description;
    document.getElementById('expensePaymentMethod').value = exp.paymentMethod || 'Efectivo';
    document.getElementById('expenseReceipt').value = exp.receipt || '';

    this.openModal('modalExpense');
  }

  handleSaveExpense(e) {
    e.preventDefault();
    const editId = document.getElementById('expenseEditId').value;
    const date = document.getElementById('expenseDate').value;
    const category = document.getElementById('expenseCategory').value;
    const amount = parseFloat(document.getElementById('expenseAmount').value) || 0;
    const description = document.getElementById('expenseDescription').value.trim();
    const paymentMethod = document.getElementById('expensePaymentMethod').value;
    const receipt = document.getElementById('expenseReceipt').value.trim();

    if (amount <= 0 || !description) {
      this.showToast('Ingresa un monto válido y la descripción del gasto', 'danger');
      return;
    }

    const oldExp = editId ? this.data.expenses.find(e => e.id === editId) : null;
    if (this.guardClosed(date) || (oldExp && this.guardClosed(oldExp.date))) return;

    let successMsg = '';
    if (editId) {
      const idx = this.data.expenses.findIndex(e => e.id === editId);
      if (idx !== -1) {
        this.data.expenses[idx] = {
          id: editId,
          date,
          category,
          amount,
          description,
          paymentMethod,
          receipt
        };
        successMsg = 'Gasto actualizado y guardado en la nube';
      }
    } else {
      const newExp = {
        id: newId('exp'),
        date,
        category,
        amount,
        description,
        paymentMethod,
        receipt
      };
      this.data.expenses.unshift(newExp);
      successMsg = 'Gasto guardado en la nube';
    }

    this.saveToStorage({ successMessage: successMsg });
    this.closeModal('modalExpense');
    this.renderExpenses();
    this.renderDashboard();
  }

  deleteExpense(id) {
    const exp = this.data.expenses.find(e => e.id === id);
    if (!exp) return;
    if (this.guardClosed(exp.date)) return;

    this.showConfirm(`¿Deseas eliminar el gasto "${exp.description}" de ${this.data.settings.currency || '$'}${exp.amount}?`, () => {
      this.data.expenses = this.data.expenses.filter(e => e.id !== id);
      this.saveToStorage({ successMessage: 'Gasto eliminado', successType: 'info' });
      this.renderExpenses();
      this.renderDashboard();
    });
  }

  renderExpenses() {
    this.renderExpenseCategories();
    this.renderExpensesTable();
  }

  renderExpenseCategories() {
    const container = document.getElementById('expenseCategoriesGrid');
    if (!container) return;

    const cur = this.data.settings.currency || '$';

    const categories = [
      { id: 'local', name: 'Pago del Local (Alquiler)', icon: '🏢' },
      { id: 'gestor', name: 'Gestor / Asesoría', icon: '📋' },
      { id: 'multas', name: 'Multas y Tasas', icon: '⚠️' },
      { id: 'servicios', name: 'Luz, Agua, Gas, Net', icon: '💡' },
      { id: 'limpieza', name: 'Limpieza y Descartables', icon: '🧴' },
      { id: 'publicidad', name: 'Publicidad y Redes', icon: '📢' },
      { id: 'mantenimiento', name: 'Mantenimiento Local', icon: '🔧' },
      { id: 'otros', name: 'Otros Gastos', icon: '📦' }
    ];

    container.innerHTML = '';
    categories.forEach(cat => {
      const totalInCat = this.data.expenses
        .filter(e => e.category === cat.id)
        .reduce((sum, e) => sum + Number(e.amount || 0), 0);

      const card = document.createElement('div');
      card.className = 'category-card';
      card.onclick = () => this.openNewExpenseModal(cat.id);
      card.innerHTML = `
        <span class="category-card-icon">${cat.icon}</span>
        <span class="category-card-name">${cat.name}</span>
        <span class="category-card-total">${cur}${totalInCat.toFixed(2)}</span>
        <span class="text-xs text-muted">+ Clic para agregar</span>
      `;
      container.appendChild(card);
    });
  }

  renderExpensesTable() {
    const tbody = document.getElementById('expensesTableBody');
    if (!tbody) return;

    const filterCat = document.getElementById('filterExpenseCategory')?.value || 'all';
    const cur = this.data.settings.currency || '$';

    let filtered = this.data.expenses;
    if (filterCat !== 'all') {
      filtered = filtered.filter(e => e.category === filterCat);
    }

    tbody.innerHTML = '';

    filtered.forEach(exp => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${this.formatDate(exp.date)}</td>
        <td><span class="prod-badge-category">${this.formatExpenseCategoryName(exp.category)}</span></td>
        <td>
          <strong>${this.escapeHtml(exp.description)}</strong>
          ${exp.receipt ? `<span class="text-xs text-muted block">Comprobante: ${this.escapeHtml(exp.receipt)}</span>` : ''}
        </td>
        <td>${this.escapeHtml(exp.paymentMethod || 'Efectivo')}</td>
        <td><strong class="text-danger">${cur}${Number(exp.amount).toFixed(2)}</strong></td>
        <td>
          <button class="btn btn-xs btn-outline" onclick="app.openEditExpenseModal('${exp.id}')">Editar</button>
          <button class="btn btn-xs btn-outline text-danger" onclick="app.deleteExpense('${exp.id}')">Eliminar</button>
        </td>
      `;
      tbody.appendChild(tr);
    });

    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="text-center text-muted p-4">No hay gastos registrados en esta categoría.</td></tr>`;
    }
  }

  // ================= PANEL DE CONTROL (DASHBOARD & GRÁFICOS) =================
  renderDashboard() {
    const periodEl = document.getElementById('dashboardPeriod');
    const cur = this.data.settings.currency || '$';

    // Las fechas se guardan como texto AAAA-MM-DD; se comparan como texto para que
    // la zona horaria no mueva un trabajo al día o al mes equivocado.
    const now = new Date();
    const todayStr = localISO(now);
    const monthStr = todayStr.slice(0, 7);
    const yearStr = todayStr.slice(0, 4);
    const prevMonthStr = localISO(new Date(now.getFullYear(), now.getMonth() - 1, 1)).slice(0, 7);

    // Poblar dinámicamente cada mes con movimientos para poder consultar cualquier mes anterior
    if (periodEl) {
      const selected = periodEl.value || 'month';
      const ymSet = new Set([monthStr, prevMonthStr]);
      const addYm = (d) => { const s = String(d || ''); if (/^\d{4}-\d{2}/.test(s)) ymSet.add(s.slice(0, 7)); };
      (this.data.jobs || []).forEach(j => { addYm(j.date); Calc.jobPayments(j).forEach(p => addYm(p.date)); });
      (this.data.expenses || []).forEach(e => addYm(e.date));
      (this.data.purchases || []).forEach(p => addYm(p.date));
      const monthsList = Array.from(ymSet).sort((a, b) => b.localeCompare(a));
      const monthNames = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
      const fmtYm = (ym) => {
        const [y, m] = ym.split('-').map(Number);
        return `${monthNames[(m || 1) - 1]} ${y}`;
      };
      const baseHtml = `
        <option value="all">Todo el Historial</option>
        <option value="today">Hoy</option>
        <option value="month">Este Mes</option>
        <option value="lastMonth">Mes Anterior</option>
        <option value="year">Este Año</option>
      `;
      const monthsHtml = `<optgroup label="Por Mes">${monthsList.map(ym => `<option value="ym:${ym}">${fmtYm(ym)}</option>`).join('')}</optgroup>`;
      periodEl.innerHTML = baseHtml + monthsHtml;
      if (Array.from(periodEl.options).some(o => o.value === selected)) {
        periodEl.value = selected;
      } else {
        periodEl.value = 'month';
      }
    }

    const period = periodEl?.value || 'month';

    const dateFilterFn = (itemDate) => {
      if (period === 'all') return true;
      const s = String(itemDate || '');
      if (period === 'today') return s === todayStr;
      if (period === 'month') return s.startsWith(monthStr);
      if (period === 'lastMonth') return s.startsWith(prevMonthStr);
      if (period === 'year') return s.startsWith(yearStr);
      if (period.startsWith('ym:')) return s.startsWith(period.slice(3));
      return true;
    };

    // Filtrar colecciones por periodo
    const periodJobs = this.data.jobs.filter(j => dateFilterFn(j.date));
    const periodExpenses = this.data.expenses.filter(e => dateFilterFn(e.date));

    // Cálculos Contables
    const totalIncome = periodJobs.reduce((sum, j) => sum + Number(j.chargedAmount || 0), 0);
    const totalMaterialUsed = periodJobs.reduce((sum, j) => sum + Number(j.materialCost || 0), 0);
    const totalSalaries = periodJobs.reduce((sum, j) => sum + Number(j.salaryAmount || 0), 0);
    const totalFixedExpenses = periodExpenses.reduce((sum, e) => sum + Number(e.amount || 0), 0);

    // Beneficio Neto Real del Salón en el periodo
    const netProfit = totalIncome - totalMaterialUsed - totalSalaries - totalFixedExpenses;

    // Cobros: lo realmente cobrado en el periodo (por fecha de cada pago) y lo que falta por cobrar
    let periodCollected = 0;
    let periodPayCount = 0;
    this.data.jobs.forEach(j => Calc.jobPayments(j).forEach(p => {
      if (dateFilterFn(p.date)) { periodCollected += Number(p.amount || 0); periodPayCount++; }
    }));
    const rec = Calc.receivables(this.data, todayStr);

    // Conteo de onzas gastadas en el periodo
    let totalOuncesUsed = 0;
    periodJobs.forEach(j => {
      (j.consumedProducts || []).forEach(cp => totalOuncesUsed += Number(cp.ounces || 0));
    });

    // Inventario actual total (almacén)
    let totalStockOunces = 0;
    let totalStockValue = 0;
    this.data.products.forEach(p => {
      const s = Math.max(0, Number(p.stock || 0));
      totalStockOunces += s;
      totalStockValue += (s * Number(p.avgCost || 0));
    });

    // Actualizar KPIs en el DOM
    const elIncome = document.getElementById('kpiIncome');
    const elJobsCount = document.getElementById('kpiIncomeJobs');
    const elMaterial = document.getElementById('kpiMaterial');
    const elOuncesUsed = document.getElementById('kpiOuncesUsed');
    const elSalaries = document.getElementById('kpiSalaries');
    const elExpenses = document.getElementById('kpiFixedExpenses');
    const elNetProfit = document.getElementById('kpiNetProfit');
    const elStockValue = document.getElementById('kpiStockValue');
    const elTotalOunces = document.getElementById('kpiTotalOunces');

    if (elIncome) elIncome.textContent = `${cur}${totalIncome.toFixed(2)}`;
    if (elJobsCount) elJobsCount.textContent = `${periodJobs.length} servicios realizados`;
    if (elMaterial) elMaterial.textContent = `${cur}${totalMaterialUsed.toFixed(2)}`;
    if (elOuncesUsed) elOuncesUsed.textContent = `${totalOuncesUsed.toFixed(1)} oz gastadas`;
    if (elSalaries) elSalaries.textContent = `${cur}${totalSalaries.toFixed(2)}`;
    if (elExpenses) elExpenses.textContent = `${cur}${totalFixedExpenses.toFixed(2)}`;
    if (elNetProfit) {
      elNetProfit.textContent = `${netProfit < 0 ? '-' : ''}${cur}${Math.abs(netProfit).toFixed(2)}`;
      const card = elNetProfit.closest('.stat-card');
      if (card) card.classList.toggle('is-loss', netProfit < 0);
    }
    const setText = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
    setText('kpiCollected', `${cur}${periodCollected.toFixed(2)}`);
    setText('kpiCollectedSub', `${periodPayCount} pago(s) recibidos`);
    setText('kpiReceivable', `${cur}${rec.total.toFixed(2)}`);
    setText('kpiReceivableSub', rec.clientCount > 0 ? `${rec.clientCount} clienta(s) te deben` : 'Nadie te debe');
    if (elStockValue) elStockValue.textContent = `${cur}${totalStockValue.toFixed(2)}`;
    if (elTotalOunces) elTotalOunces.textContent = `${totalStockOunces.toFixed(1)} oz en stock`;

    // Gráficos SVG Nativos
    this.renderDonutChart(totalIncome, totalMaterialUsed, totalSalaries, totalFixedExpenses, netProfit);
    this.renderOuncesBarChart(periodJobs);

    // Tablas rápidas de inicio
    this.renderDashboardRecentTables();
  }

  // Gráfico Donut de distribución contable (SVG puro)
  renderDonutChart(income, material, salaries, expenses, profit) {
    const container = document.getElementById('chartDistribution');
    const legend = document.getElementById('distributionLegend');
    if (!container || !legend) return;

    if (income <= 0) {
      container.innerHTML = `<div class="text-muted text-sm text-center">No hay ingresos registrados en este periodo para graficar.</div>`;
      legend.innerHTML = '';
      return;
    }

    const cur = this.data.settings.currency || '$';

    // Segmentos
    const segments = [
      { label: 'Ganancia Salón', value: Math.max(0, profit), color: '#10b981' },
      { label: 'Salarios', value: salaries, color: '#7c3aed' },
      { label: 'Materiales (oz)', value: material, color: '#f59e0b' },
      { label: 'Gastos Local', value: expenses, color: '#ef4444' }
    ];

    const total = segments.reduce((sum, s) => sum + s.value, 0) || income;

    // Calcular arcos SVG
    let currentAngle = 0;
    const cx = 100, cy = 100, r = 70, strokeWidth = 32;
    const circumference = 2 * Math.PI * r;

    let svgPaths = '';
    let offset = 0;

    segments.forEach(seg => {
      const fraction = seg.value / total;
      const strokeDash = fraction * circumference;
      const strokeGap = circumference - strokeDash;

      if (fraction > 0) {
        svgPaths += `
          <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${seg.color}"
                  stroke-width="${strokeWidth}"
                  stroke-dasharray="${strokeDash} ${strokeGap}"
                  stroke-dashoffset="${-offset}"
                  transform="rotate(-90 ${cx} ${cy})">
          </circle>
        `;
        offset += strokeDash;
      }
    });

    container.innerHTML = `
      <svg width="200" height="200" viewBox="0 0 200 200">
        ${svgPaths}
        <text x="100" y="95" text-anchor="middle" font-size="12" fill="#6b7280" font-weight="600">TOTAL</text>
        <text x="100" y="115" text-anchor="middle" font-size="14" fill="#111827" font-weight="700">${cur}${income.toFixed(0)}</text>
      </svg>
    `;

    legend.innerHTML = segments.map(seg => {
      const pct = ((seg.value / total) * 100).toFixed(0);
      return `
        <div class="legend-item">
          <div class="legend-color" style="background:${seg.color}"></div>
          <span>${seg.label}: <strong>${cur}${seg.value.toFixed(1)}</strong> (${pct}%)</span>
        </div>
      `;
    }).join('') + (profit < 0
      ? `<div class="legend-item text-danger font-bold">⚠️ Este periodo está en pérdida: ${cur}${profit.toFixed(2)}</div>`
      : '');
  }

  // Gráfico de barras de consumo de onzas por producto
  renderOuncesBarChart(jobs) {
    const container = document.getElementById('chartOuncesBar');
    if (!container) return;

    // Sumar onzas por producto
    const usageMap = {};
    jobs.forEach(j => {
      (j.consumedProducts || []).forEach(cp => {
        usageMap[cp.productName] = (usageMap[cp.productName] || 0) + Number(cp.ounces || 0);
      });
    });

    const entries = Object.entries(usageMap).sort((a, b) => b[1] - a[1]).slice(0, 5);

    if (entries.length === 0) {
      container.innerHTML = `<div class="text-muted text-sm text-center">No hay registros de consumo de onzas en este periodo.</div>`;
      return;
    }

    const maxVal = Math.max(...entries.map(e => e[1])) || 1;

    let barsHtml = `<div style="width:100%; display:flex; flex-direction:column; gap:0.65rem; justify-content:center;">`;
    entries.forEach(([name, oz]) => {
      const pct = (oz / maxVal) * 100;
      barsHtml += `
        <div>
          <div class="flex-between text-xs mb-1">
            <span class="font-bold">${this.escapeHtml(name)}</span>
            <span class="text-primary font-bold">${oz.toFixed(1)} oz</span>
          </div>
          <div style="background:#e5e7eb; border-radius:999px; height:10px; width:100%; overflow:hidden;">
            <div style="background:linear-gradient(90deg, #9d5b78, #c59b6b); width:${pct}%; height:100%; border-radius:999px;"></div>
          </div>
        </div>
      `;
    });
    barsHtml += `</div>`;

    container.innerHTML = barsHtml;
  }

  renderDashboardRecentTables() {
    // Últimos 4 trabajos
    const jobsTable = document.querySelector('#recentJobsTable tbody');
    if (jobsTable) {
      const recent = this.data.jobs.slice(0, 4);
      const cur = this.data.settings.currency || '$';
      jobsTable.innerHTML = recent.map(j => `
        <tr>
          <td>${this.formatDate(j.date)}</td>
          <td><strong>${this.escapeHtml(j.client)}</strong> <small class="text-muted block">${this.escapeHtml(j.service)}</small></td>
          <td><strong class="text-primary">${cur}${Number(j.chargedAmount).toFixed(2)}</strong></td>
          <td>${cur}${Number(j.materialCost).toFixed(2)}</td>
          <td>${cur}${Number(j.salaryAmount).toFixed(2)}</td>
          <td><strong class="${j.salonProfit >= 0 ? 'text-success' : 'text-danger'}">${cur}${Number(j.salonProfit).toFixed(2)}</strong></td>
        </tr>
      `).join('');
      if (recent.length === 0) {
        jobsTable.innerHTML = `<tr><td colspan="6" class="text-center text-muted">Aún no hay trabajos registrados.</td></tr>`;
      }
    }

    // Resumen de stock
    const stockTable = document.querySelector('#quickStockTable tbody');
    if (stockTable) {
      const cur = this.data.settings.currency || '$';
      stockTable.innerHTML = this.data.products.slice(0, 5).map(p => {
        const s = Number(p.stock || 0);
        const min = Number(p.minStock || 8);
        const cost = Number(p.avgCost || 0);
        const val = Math.max(0, s) * cost;
        const isLow = s <= min;
        return `
          <tr>
            <td><strong>${this.escapeHtml(p.name)}</strong></td>
            <td><strong class="${isLow ? 'text-danger' : 'text-success'}">${s.toFixed(1)} oz</strong></td>
            <td>${cur}${cost.toFixed(2)}</td>
            <td>${cur}${val.toFixed(2)}</td>
            <td><span class="${isLow ? 'badge-cost text-xs' : 'text-xs text-success'} font-bold">${isLow ? 'Pocas oz' : 'OK'}</span></td>
          </tr>
        `;
      }).join('');
      if (this.data.products.length === 0) {
        stockTable.innerHTML = `<tr><td colspan="5" class="text-center text-muted">No hay productos.</td></tr>`;
      }
    }
  }

  checkStockAlerts() {
    const lowStockProds = this.data.products.filter(p => this.productInUse(p) && Number(p.stock || 0) <= Number(p.minStock || 8));
    const banner = document.getElementById('stockAlertBanner');
    const text = document.getElementById('stockAlertText');

    if (!banner || !text) return;

    if (lowStockProds.length > 0) {
      const names = lowStockProds.map(p => `${p.name} (${Number(p.stock).toFixed(1)} oz)`).join(', ');
      text.textContent = `Atención: Hay ${lowStockProds.length} producto(s) con pocas onzas: ${names}`;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
  }

  // ================= RESPALDOS Y EXPORTACIONES =================
  // Descarga un archivo (Blob: soporta cualquier carácter, p. ej. "#" en un nombre)
  downloadFile(filename, mime, content) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  downloadBackup(silent = false) {
    const dateStr = todayLocal();
    this.downloadFile(`salonpro_respaldo_${dateStr}.json`, 'application/json', JSON.stringify(this.data, null, 2));
    this.data.settings.lastBackup = dateStr;
    if (this.cloud && (this.lastSyncError || !this.cloudLoaded)) {
      this.writeSafetyBackup(this.currentUid, this.data, this.hasPendingOps());
    } else {
      this.saveToStorage();
    }
    this.updateBackupInfo();
    if (!silent) this.showToast('Copia de seguridad descargada con éxito', 'success');
  }

  updateBackupInfo() {
    const el = document.getElementById('lastBackupText');
    if (!el) return;
    const last = this.data.settings.lastBackup;
    if (!last) {
      el.textContent = 'Aún no has descargado ninguna copia de seguridad.';
      el.className = 'text-sm font-bold text-danger mt-2';
      return;
    }
    const days = Math.floor((new Date(todayLocal()) - new Date(last)) / 86400000);
    el.textContent = `Última copia: ${this.formatDate(last)}` + (days > 0 ? ` (hace ${days} día${days === 1 ? '' : 's'})` : ' (hoy)');
    el.className = 'text-sm mt-2 ' + (days > 14 ? 'font-bold text-danger' : 'text-muted');
  }

  restoreBackup(event) {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const parsed = JSON.parse(e.target.result);
        const ok = parsed && ['products', 'purchases', 'jobs', 'expenses'].every(k => Array.isArray(parsed[k]));
        if (!ok) {
          this.showToast('El archivo no tiene el formato contable válido de SalonPro', 'danger');
          return;
        }
        const msg = `Esta copia tiene ${parsed.jobs.length} trabajos, ${parsed.purchases.length} compras, ${parsed.expenses.length} gastos y ${parsed.products.length} productos. ` +
                    `REEMPLAZARÁ todos los datos actuales (también en la nube). ¿Restaurar?`;
        this.showConfirm(msg, () => {
          this.normalizeData(parsed);
          this.data = parsed;
          this.recomputeInventory();
          this.saveToStorage({ successMessage: '¡Copia de seguridad restaurada y guardada en la nube!' });
          this.applySettingsToUI();
          this.renderAll();
        });
      } catch (err) {
        this.showToast('Error al procesar el archivo JSON', 'danger');
      }
    };
    reader.readAsText(file);
  }

  // Celda CSV: comillas escapadas y protección contra fórmulas (=, +, -, @) al abrir en Excel
  csvCell(v) {
    if (v === null || v === undefined) return '';
    let str = String(v);
    if (/^[=+\-@\t\r]/.test(str) && isNaN(Number(str))) str = "'" + str;
    return /[",;\n\r]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
  }

  exportToCSV(type) {
    let header = [];
    let rows = [];

    if (type === 'trabajos') {
      header = ['Fecha', 'Clienta', 'Servicio', 'Estilista', 'Precio', 'Pagado', 'PorCobrar', 'CostoMaterial', 'Salario', 'GananciaSalon', 'ProductosConsumidos'];
      rows = this.data.jobs.map(j => [j.date, j.client, j.service, j.stylist || '', j.chargedAmount, Calc.jobPaid(j), Calc.jobBalance(j), j.materialCost, j.salaryAmount, j.salonProfit,
        (j.consumedProducts || []).map(cp => `${cp.productName}: ${cp.ounces}oz`).join(' | ')]);
    } else if (type === 'compras') {
      header = ['Fecha', 'Producto', 'Presentacion', 'TotalOnzas', 'PrecioTotalPagado', 'CostoPorOnza', 'Proveedor', 'Factura', 'Notas'];
      rows = this.data.purchases.map(p => [p.date, p.productName, p.presentationInfo || '', p.totalOunces, p.totalCost, p.costPerOunce, p.supplier || '', p.invoice || '', p.notes || '']);
    } else if (type === 'gastos') {
      header = ['Fecha', 'Categoria', 'Descripcion', 'MetodoPago', 'Comprobante', 'Monto'];
      rows = this.data.expenses.map(e => [e.date, this.formatExpenseCategoryName(e.category), e.description, e.paymentMethod || '', e.receipt || '', e.amount]);
    } else if (type === 'cobros') {
      ({ header, rows } = this.csvCobros());
    } else if (type === 'cierre') {
      ({ header, rows } = this.csvCierre());
    } else if (type === 'inventario') {
      header = ['Producto', 'Categoria', 'StockActualOnzas', 'StockMinimoAlerta', 'CostoPromedioPorOnza', 'ValorTotalAlmacen', 'TotalOnzasConsumidas'];
      rows = this.data.products.map(p => [p.name, this.formatCategoryName(p.category), p.stock, p.minStock, p.avgCost,
        (Math.max(0, p.stock || 0) * (p.avgCost || 0)).toFixed(2), p.totalConsumed || 0]);
    } else {
      return;
    }

    const lines = [header, ...rows].map(r => r.map(c => this.csvCell(c)).join(','));
    // BOM ﻿ para que Excel respete las tildes
    this.downloadFile(`salon_${type}_${todayLocal()}.csv`, 'text/csv;charset=utf-8', '﻿' + lines.join('\r\n'));
    this.showToast(`Archivo CSV de ${type} descargado para Excel`, 'success');
  }

  loadDemoData() {
    // Los datos de ejemplo no deben mezclarse con la contabilidad real
    if (this.data.jobs.length || this.data.purchases.length || this.data.expenses.length) {
      this.showToast('Los datos de ejemplo solo se cargan con la cuenta sin movimientos, para no mezclarlos con tu contabilidad real.', 'warning');
      return;
    }

    this.showConfirm('¿Cargar datos de ejemplo? Se usarán productos y movimientos de mentira para que veas cómo funciona. Luego podrás borrarlos con "Borrar Todo".', () => {
      const today = new Date();
      this.data.products = JSON.parse(JSON.stringify(DEMO_PRODUCTS));
      const fmt = (daysAgo) => {
        const d = new Date(today);
        d.setDate(d.getDate() - daysAgo);
        return localISO(d);
      };

      // Compras de ejemplo
      this.data.purchases = [
        {
          id: 'purch_demo_1',
          date: fmt(15),
          productId: 'prod_perox_20',
          productName: 'Peróxido de 20 Vol',
          presentationInfo: '2 botes de 32 oz',
          totalOunces: 64,
          totalCost: 24.00,
          costPerOunce: 0.375,
          supplier: 'Cosméticos Pro',
          invoice: 'FAC-901',
          notes: 'Compra mayorista'
        },
        {
          id: 'purch_demo_2',
          date: fmt(12),
          productId: 'prod_decolorante',
          productName: 'Polvo para Decolorar',
          presentationInfo: '1 bote de 35 oz',
          totalOunces: 35,
          totalCost: 32.50,
          costPerOunce: 0.928,
          supplier: 'Distribuidora Capilar',
          invoice: 'FAC-945',
          notes: 'Polvo azul anti-amarillo'
        },
        {
          id: 'purch_demo_3',
          date: fmt(10),
          productId: 'prod_queratina',
          productName: 'Queratina Brasileña',
          presentationInfo: '1 botella de 32 oz',
          totalOunces: 32,
          totalCost: 68.00,
          costPerOunce: 2.125,
          supplier: 'Liss Beauty',
          invoice: 'FAC-102',
          notes: 'Fórmula sin formol'
        }
      ];

      // Trabajos de ejemplo
      this.data.jobs = [
        {
          id: 'job_demo_1',
          date: fmt(3),
          client: 'Camila Morales',
          service: 'Balayage Rubio Cenizo + Matiz',
          stylist: 'Laura',
          chargedAmount: 95.00,
          materialCost: 8.45,
          salaryType: 'percent',
          salaryInputValue: 35,
          salaryAmount: 33.25,
          salonProfit: 53.30,
          consumedProducts: [
            { productId: 'prod_perox_20', productName: 'Peróxido de 20 Vol', ounces: 4.5, costPerOunce: 0.38, totalCost: 1.71 },
            { productId: 'prod_decolorante', productName: 'Polvo para Decolorar', ounces: 2.5, costPerOunce: 0.95, totalCost: 2.38 },
            { productId: 'prod_tintes', productName: 'Tintes y Coloración', ounces: 2.0, costPerOunce: 1.50, totalCost: 3.00 },
            { productId: 'prod_tratamientos', productName: 'Tratamientos Capilares', ounces: 1.2, costPerOunce: 1.10, totalCost: 1.36 }
          ],
          payments: [{ id: 'pay_demo_1', date: fmt(3), amount: 95.00, method: 'Efectivo' }],
          notes: 'Clienta encantada con el matizado ceniza.'
        },
        {
          id: 'job_demo_2',
          date: fmt(2),
          client: 'Beatriz Soler',
          service: 'Alisado de Queratina + Lavado',
          stylist: 'Laura',
          chargedAmount: 80.00,
          materialCost: 8.80,
          salaryType: 'amount',
          salaryInputValue: 25,
          salaryAmount: 25.00,
          salonProfit: 46.20,
          consumedProducts: [
            { productId: 'prod_queratina', productName: 'Queratina Brasileña', ounces: 4.0, costPerOunce: 2.20, totalCost: 8.80 }
          ],
          payments: [{ id: 'pay_demo_2', date: fmt(2), amount: 30.00, method: 'Transferencia' }],
          notes: 'Cabello largo y con volumen.'
        },
        {
          id: 'job_demo_3',
          date: fmt(1),
          client: 'Mariana Pérez',
          service: 'Retoque de Tinte Raíz + Tratamiento',
          stylist: 'Ana',
          chargedAmount: 45.00,
          materialCost: 4.85,
          salaryType: 'percent',
          salaryInputValue: 30,
          salaryAmount: 13.50,
          salonProfit: 26.65,
          consumedProducts: [
            { productId: 'prod_perox_20', productName: 'Peróxido de 20 Vol', ounces: 2.0, costPerOunce: 0.38, totalCost: 0.76 },
            { productId: 'prod_tintes', productName: 'Tintes y Coloración', ounces: 2.0, costPerOunce: 1.50, totalCost: 3.00 },
            { productId: 'prod_tratamientos', productName: 'Tratamientos Capilares', ounces: 1.0, costPerOunce: 1.10, totalCost: 1.09 }
          ],
          payments: [],
          notes: 'Color castaño medio 5.1'
        },
        {
          id: 'job_demo_4',
          date: fmt(38),
          client: 'Beatriz Soler',
          service: 'Corte y Peinado',
          stylist: 'Ana',
          chargedAmount: 30.00,
          materialCost: 0,
          salaryType: 'percent',
          salaryInputValue: 40,
          salaryAmount: 12.00,
          salonProfit: 18.00,
          consumedProducts: [],
          payments: [{ id: 'pay_demo_4', date: fmt(38), amount: 30.00, method: 'Efectivo' }],
          notes: ''
        },
        {
          id: 'job_demo_5',
          date: fmt(34),
          client: 'Lucía Ramos',
          service: 'Tinte completo',
          stylist: 'Laura',
          chargedAmount: 60.00,
          materialCost: 5.00,
          salaryType: 'percent',
          salaryInputValue: 35,
          salaryAmount: 21.00,
          salonProfit: 34.00,
          consumedProducts: [{ productId: 'prod_tintes', productName: 'Tintes y Coloración', ounces: 3.0, costPerOunce: 1.50, totalCost: 4.50 }],
          payments: [{ id: 'pay_demo_5', date: fmt(34), amount: 20.00, method: 'Efectivo' }],
          notes: 'Quedó debiendo el resto'
        }
      ];

      // Gastos del local de ejemplo
      this.data.expenses = [
        {
          id: 'exp_demo_1',
          date: fmt(12),
          category: 'local',
          amount: 450.00,
          description: 'Alquiler mensual del local de peluquería',
          paymentMethod: 'Transferencia',
          receipt: 'REC-LOC-NOV'
        },
        {
          id: 'exp_demo_2',
          date: fmt(8),
          category: 'gestor',
          amount: 75.00,
          description: 'Honorarios del gestor contable y fiscal',
          paymentMethod: 'Transferencia',
          receipt: 'FAC-GEST-44'
        },
        {
          id: 'exp_demo_3',
          date: fmt(6),
          category: 'servicios',
          amount: 68.50,
          description: 'Factura de luz eléctrica (secadores y climas)',
          paymentMethod: 'Tarjeta',
          receipt: 'ELEC-987'
        },
        {
          id: 'exp_demo_4',
          date: fmt(4),
          category: 'limpieza',
          amount: 28.00,
          description: 'Caja de toallas descartables, guantes de nitrilo y capas',
          paymentMethod: 'Efectivo',
          receipt: 'TKT-334'
        }
      ];

      this.saveToStorage();
      this.renderAll();
      this.showToast('¡Datos de demostración cargados! Revisa el Panel General.', 'success');
      this.switchTab('dashboard');
    });
  }

  clearAllData() {
    this.showConfirm('⚠️ ATENCIÓN: se borrarán TODOS los trabajos, compras y gastos, también en la nube y en tus otros dispositivos. Antes se descargará una copia de seguridad automática. ¿Continuar?', () => {
      const word = window.prompt('Para confirmar, escribe BORRAR (en mayúsculas):');
      if (word === null || word.trim() !== 'BORRAR') {
        this.showToast('No se borró nada', 'info');
        return;
      }
      this.downloadBackup(true);
      this.data = {
        settings: {
          currency: '$',
          salonName: 'Mi Salón de Peluquería',
          sampleStockChecked: true
        },
        products: JSON.parse(JSON.stringify(DEFAULT_PRODUCTS)),
        purchases: [],
        jobs: [],
        expenses: [],
        appointments: []
      };
      this.saveToStorage();
      this.applySettingsToUI();
      this.renderAll();
      this.showToast('Se han restablecido los datos en blanco', 'info');
      this.switchTab('dashboard');
    });
  }

  updateCurrency(newCur) {
    this.data.settings.currency = newCur.trim() || '$';
    this.saveToStorage({ successMessage: `Moneda cambiada a ${this.data.settings.currency}`, successType: 'info' });
    this.renderAll();
  }

  updateSalonName(name) {
    this.data.settings.salonName = name.trim() || 'Mi Salón';
    this.saveToStorage({ successMessage: 'Nombre del salón guardado', successType: 'info' });
  }

  // ================= INSTALAR EN EL CELULAR =================
  getAppUrl() {
    return location.origin + location.pathname.replace(/index\.html$/, '');
  }

  openMobileModal() {
    const el = document.getElementById('mobileUrlDisplay');
    if (el) el.textContent = this.getAppUrl();
    this.openModal('modalMobile');
  }

  async copyMobileUrl() {
    const url = this.getAppUrl();
    try {
      await navigator.clipboard.writeText(url);
      this.showToast('Enlace copiado', 'success');
    } catch (e) {
      window.prompt('Copia el enlace:', url);
    }
  }

  // ================= MODAL HELPERS =================
  openModal(modalId) {
    const modal = document.getElementById(modalId);
    if (modal) modal.classList.remove('hidden');
  }

  closeModal(modalId) {
    const modal = document.getElementById(modalId);
    if (modal) modal.classList.add('hidden');
  }

  showConfirm(message, callback, onCancel) {
    this.pendingConfirmCallback = callback;
    this.pendingCancelCallback = onCancel || null;
    const msgEl = document.getElementById('confirmMessage');
    if (msgEl) msgEl.textContent = message;
    this.openModal('modalConfirm');
  }

  closeConfirm(confirmed) {
    this.closeModal('modalConfirm');
    const onOk = this.pendingConfirmCallback;
    const onCancel = this.pendingCancelCallback;
    this.pendingConfirmCallback = null;
    this.pendingCancelCallback = null;
    if (confirmed && typeof onOk === 'function') {
      onOk();
    } else if (!confirmed && typeof onCancel === 'function') {
      onCancel();
    }
  }

  showToast(message, type = 'info') {
    const container = document.getElementById('toastContainer');
    if (!container) return;

    // Máximo 3 avisos a la vez (el más viejo se retira) para no tapar la pantalla
    while (container.children.length >= 3) container.firstElementChild.remove();

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.innerHTML = `<span>${this.escapeHtml(message)}</span>`;
    container.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
      toast.style.transition = 'all 0.3s ease';
      setTimeout(() => toast.remove(), 300);
    }, 3500);
  }

  // ================= UTILIDADES =================
  formatDate(dateStr) {
    if (!dateStr) return '-';
    const parts = dateStr.split('-');
    if (parts.length === 3) {
      return `${parts[2]}/${parts[1]}/${parts[0]}`;
    }
    return dateStr;
  }

  formatCategoryName(cat) {
    const map = {
      peroxidos: 'Peróxidos',
      decolorantes: 'Decolorantes',
      tintes: 'Tintes',
      alisados: 'Alisados / Keratina',
      tratamientos: 'Tratamientos',
      shampoo: 'Shampoo / Lavado',
      otros: 'Otros Insumos'
    };
    return map[cat] || this.escapeHtml(cat) || 'General';
  }

  formatExpenseCategoryName(cat) {
    const map = {
      local: 'Alquiler del Local',
      gestor: 'Gestor Contable',
      multas: 'Multas y Tasas',
      servicios: 'Servicios Básicos',
      limpieza: 'Limpieza y Descartables',
      publicidad: 'Publicidad / Redes',
      mantenimiento: 'Mantenimiento',
      otros: 'Otros Gastos'
    };
    return map[cat] || this.escapeHtml(cat) || 'Gastos';
  }

  escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }
}

// Instanciar aplicación al cargar la ventana
let app;
window.addEventListener('DOMContentLoaded', () => {
  app = new SalonApp();
});

// Modo sin conexión: guarda la propia app en el teléfono para poder abrirla sin internet
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(err => console.warn('Service worker no registrado:', err));
  });
}
