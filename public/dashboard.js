/**
 * SpotBoard Dashboard - Main UI Controller
 * 
 * Dependencies (must be loaded before this file):
 * - utils/dom-cleanup.js
 * - utils/fingerprint.js  
 * - utils/refresh-engine.js
 */

// ══════════════════════════════════════════════
// RE-CAPTURE — issue #52
// A card whose selector went stale can be re-captured in place from its stored URL: label,
// position, pause state and id are kept. The session handshake is tab-bound (background.ts
// CHECK_CAPTURE / RECAPTURE_CLAIM), so an abandoned attempt can never turn a later "Add card"
// into an overwrite. Button visibility rules live in refresh-engine.js shouldOfferRecapture().
// ══════════════════════════════════════════════
const RECAPTURE_BUTTON_HTML = '<button type="button" class="error-recapture-btn" title="Pick the section again on the original page. ' + RECAPTURE_NOTE + '">Re-capture</button>';

// #118: one template for the failure banner (first render + live failure). Message row on top,
// action row below; `has-recapture` makes Re-capture the primary button (Retry can't fix those failures).
// #226: recovery ladder for content_shrunk only. Step 0 = every other failure (banner as before), 1 = Retry only,
// 2 = Retry + Fetch latest, offered after that card's own banner Retry ended in content_shrunk again. The marker is a runtime Set in
// this open dashboard: never stored, so a reload (Refresh All reloads too), a delete or a re-capture always returns the card to step 1.
const shrunkRetryIds = new Set()
const FETCH_LATEST_WARNING = "Fetches the page again and replaces your saved copy with whatever it shows now. This may contain fewer items and can't be undone."
function shrunkLadderStep(component, errorCode) {
  if (errorCode !== 'content_shrunk') return 0
  return shrunkRetryIds.has(component.id) ? 2 : 1
}

// Keeps the marker honest after any outcome: set only by the card's own banner Retry failing with content_shrunk AGAIN (the failure it
// retried was already content_shrunk); cleared by anything else.
function updateShrunkMarker(component, { fromBannerRetry = false, previousCode = null } = {}) {
  const stillShrunk = component.lastOutcome === 'failed' && component.lastErrorCode === 'content_shrunk'
  if (stillShrunk && fromBannerRetry && previousCode === 'content_shrunk') shrunkRetryIds.add(component.id)
  else if (!stillShrunk) shrunkRetryIds.delete(component.id)
}

function buildErrorBannerHTML(component, errorCode) {
  const offerRecapture = shouldOfferRecapture(component)
  const step = shrunkLadderStep(component, errorCode)
  return `
    <div class="card-error-banner${offerRecapture ? ' has-recapture' : ''}">
      <span class="error-icon">⚠️</span>
      <span class="error-message">
        Refresh failed: <strong>${getErrorLabel(errorCode, component)}</strong>
      </span>
      ${step === 2 ? `<p class="error-fetch-warning">${FETCH_LATEST_WARNING}</p>` : ''}
      <div class="error-actions">
        <button class="error-retry-btn" data-component-id="${component.id}">
          Retry
        </button>
        ${step === 2 ? `<button class="error-fetch-btn" data-component-id="${component.id}">Fetch latest and replace</button>` : ''}
        ${step === 0 ? `<a href="${component.url}" target="_blank" class="error-open-btn">
          Open site
        </a>` : ''}
        ${offerRecapture ? RECAPTURE_BUTTON_HTML : ''}
      </div>
    </div>`
}

function startRecapture(component) {
  const label = component.customLabel || component.name || 'this card';
  chrome.tabs.create({ url: component.url }, (tab) => {
    chrome.storage.session.set({
      pendingCaptureTabId: tab.id,
      pendingRecapture: { tabId: tab.id, cardId: component.id, label, sessionId: crypto.randomUUID(), startedAt: Date.now() }
    });
  });
}

function wireRecaptureButtons(card, component) {
  card.querySelectorAll('.error-recapture-btn').forEach((btn) => {
    if (btn.dataset.wired) return;
    btn.dataset.wired = '1';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      startRecapture(component);
    });
  });
}

// The re-capture finishes in another tab; reload here so the fixed card shows fresh content.
chrome.runtime.onMessage.addListener((request) => {
  if (request && request.type === 'CARD_RECAPTURED') location.reload();
});

// ══════════════════════════════════════════════
// EXPORT / IMPORT — issue #59 (backup/recovery escape hatch)
// Manual-only, low-profile advanced menu. Not a "backup" feature — a full
// recovery artifact (sync metadata + local HTML per card) a user or the
// dev/AI workflow can restore from after a storage wipe. See issue #59 for
// the decision log (why manual export/import, not snapshots or cloud).
// ══════════════════════════════════════════════
const EXPORT_SCHEMA_VERSION = 1;

async function exportBoard() {
  const syncData = await new Promise(r => chrome.storage.sync.get(null, r));
  const localResult = await new Promise(r => chrome.storage.local.get(['componentsData'], r));
  const componentsData = localResult.componentsData || {};

  const cards = [];
  Object.keys(syncData).forEach(key => {
    if (!key.startsWith('comp-')) return;
    const comp = syncData[key];
    const local = componentsData[comp.id] || {};
    cards.push({ ...comp, ...local });
  });

  const payload = {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    boardName: syncData.boardName || null,
    boards: syncData.boards || [],
    cardOrder: syncData.cardOrder || {},
    cards
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `spotboard-export-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);

  showStyledToast('Exported', `Saved ${cards.length} card(s) to a file`, 'success');
}

// Validates shape before any storage is touched — a malformed/partial file must
// never be able to wipe the existing board (issue #59 acceptance criterion).
function validateExportPayload(payload) {
  const issues = [];
  if (!payload || typeof payload !== 'object') {
    issues.push('File is not a valid export');
    return issues;
  }
  if (payload.schemaVersion !== EXPORT_SCHEMA_VERSION) {
    issues.push(`Unsupported export version (${payload.schemaVersion ?? 'missing'})`);
  }
  if (!Array.isArray(payload.cards)) {
    issues.push('File is missing its card list');
  } else {
    const seenIds = new Set();
    payload.cards.forEach((c, i) => {
      if (!c || !c.id) issues.push(`Card ${i + 1}: missing id`);
      if (!c || !c.selector) issues.push(`Card ${i + 1}: missing selector`);
      if (c && c.excludedSelectors != null && !Array.isArray(c.excludedSelectors)) {
        issues.push(`Card ${i + 1}: excludedSelectors is not a list`);
      }
      // #128: optional field; an older export simply has none
      if (c && c.exclusionPatterns != null && !Array.isArray(c.exclusionPatterns)) {
        issues.push(`Card ${i + 1}: exclusionPatterns is not a list`);
      }
      // A duplicate id would silently collapse to one card when keyed into
      // syncWrites/componentsData in applyImportedBoard() — surface it instead.
      if (c && c.id) {
        if (seenIds.has(c.id)) issues.push(`Card ${i + 1}: duplicate id`);
        seenIds.add(c.id);
      }
    });
  }
  if (payload.boards != null && !Array.isArray(payload.boards)) {
    issues.push('File\'s "boards" field is not a list');
  }
  if (payload.cardOrder != null && (typeof payload.cardOrder !== 'object' || Array.isArray(payload.cardOrder))) {
    issues.push('File\'s "cardOrder" field is not valid');
  }
  return issues;
}

// chrome.storage callbacks never reject on failure (e.g. quota exceeded) — they just
// leave chrome.runtime.lastError set. Wrapping every write to actually reject lets
// applyImportedBoard() stop and report failure instead of claiming "Board restored"
// over a write that silently didn't happen (the reviewer-caught data-loss path).
function chromeStorageSet(area, items) {
  return new Promise((resolve, reject) => {
    area.set(items, () => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve();
    });
  });
}

function chromeStorageRemove(area, keys) {
  return new Promise((resolve, reject) => {
    area.remove(keys, () => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve();
    });
  });
}

async function importBoardFromFile(file) {
  let payload;
  try {
    payload = JSON.parse(await file.text());
  } catch (e) {
    showStyledToast('Import failed', 'That file is not valid JSON', 'info');
    return;
  }

  const issues = validateExportPayload(payload);
  if (issues.length) {
    showStyledToast('Import failed', issues[0], 'info');
    return;
  }

  showImportConfirmModal(payload);
}

function showImportConfirmModal(payload) {
  const modal = document.createElement('div');
  modal.style.cssText = `
    position: fixed; top: 0; left: 0; right: 0; bottom: 0;
    background: var(--modal-overlay);
    display: flex; justify-content: center; align-items: center;
    z-index: 10000;
  `;

  const modalContent = document.createElement('div');
  modalContent.style.cssText = `
    background: var(--surface-card);
    color: var(--text-primary);
    border: 1px solid var(--border-subtle);
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.35);
    padding: 20px;
    border-radius: 8px;
    max-width: 480px;
    width: 90%;
  `;

  modalContent.innerHTML = `
    <div style="font-weight: 600; margin-bottom: 8px; font-size: 15px;">Replace your current board?</div>
    <div id="importSummaryText" style="margin-bottom: 20px; color: var(--text-muted);"></div>
    <div style="display: flex; gap: 10px;">
      <button id="cancelImportBtn" style="flex: 1; padding: 10px; background: var(--surface-inset); color: var(--text-primary); border: none; border-radius: 4px; cursor: pointer; font-size: 14px;">Cancel</button>
      <button id="confirmImportBtn" style="flex: 1; padding: 10px; background: var(--accent-strong); color: var(--accent-text); border: none; border-radius: 4px; cursor: pointer; font-size: 14px;">Replace board</button>
    </div>
  `;
  // Dynamic values via textContent, not innerHTML interpolation — avoids any
  // possibility of a crafted export file injecting markup into the confirm dialog.
  const exportedAt = payload.exportedAt ? new Date(payload.exportedAt).toLocaleString() : 'an unknown date';
  modalContent.querySelector('#importSummaryText').textContent =
    `This file has ${payload.cards.length} card(s), exported ${exportedAt}. Importing will replace every card on your board now. This cannot be undone.`;

  modal.appendChild(modalContent);
  document.body.appendChild(modal);

  modal.querySelector('#cancelImportBtn').addEventListener('click', () => modal.remove());
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
  modal.querySelector('#confirmImportBtn').addEventListener('click', async () => {
    modal.remove();
    await applyImportedBoard(payload);
  });
}

async function applyImportedBoard(payload) {
  const syncWrites = {};
  const componentsData = {};

  payload.cards.forEach(card => {
    const id = card.id;
    // Spread the WHOLE card object into sync (minus the local-only bulk fields) rather
    // than hand-listing known fields — CLAUDE.md: "ALL code paths writing to
    // chrome.storage.sync MUST spread ALL fields". A fixed field list here would
    // silently drop anything not on it (e.g. legacy onboarding cards' `created_at`)
    // on the exact path meant to restore metadata, and would rot as new fields are
    // added to the app without this list being updated too.
    // #96: exclusionSignatures is local-only (like html_cache) -- keep it out of the sync record
    const { html_cache, rawCaptureLength, exclusionSignatures, ...syncFields } = card;
    // #90: the export carries the resolved exclusions inline; fitCompForSync decides
    // whether they stay in the sync record or go local-only. Local always keeps a copy.
    const exportedExclusions = Array.isArray(syncFields.excludedSelectors) ? syncFields.excludedSelectors : null;
    syncWrites[`comp-${id}`] = fitCompForSync(
      { id, excludedSelectors: exportedExclusions || undefined, exclusionsStorage: exportedExclusions ? undefined : syncFields.exclusionsStorage },
      {
        ...syncFields,
        excludedSelectors: exportedExclusions || [],
        positionBased: syncFields.positionBased || false,
        refreshPaused: syncFields.refreshPaused || false,
        cardSize: syncFields.cardSize || '1x1',
        // #103: anything but bullets/numbered (garbage in a hand-edited file) is dropped => off
        listFormat: window.ListFormat.normaliseListFormat(syncFields.listFormat) === 'off' ? undefined : syncFields.listFormat
      }
    );

    componentsData[id] = {
      html_cache: card.html_cache,
      last_refresh: card.last_refresh,
      ...(exportedExclusions ? { excludedSelectors: exportedExclusions } : {}),
      ...(Array.isArray(card.exclusionPatterns) ? { exclusionPatterns: card.exclusionPatterns } : {}),
      ...(rawCaptureLength ? { rawCaptureLength } : {}),
      ...(Array.isArray(exclusionSignatures) ? { exclusionSignatures } : {})
    };
  });

  if (payload.boardName) syncWrites.boardName = payload.boardName;
  syncWrites.boards = payload.boards || [];
  syncWrites.cardOrder = payload.cardOrder || {};

  // Replace, not merge: drop any comp-* key not present in the imported file.
  const existingSync = await new Promise(r => chrome.storage.sync.get(null, r));
  const staleKeys = Object.keys(existingSync).filter(k => k.startsWith('comp-') && !syncWrites[k]);

  // Write the new state FIRST, remove stale keys only after that succeeds — if the
  // write fails (e.g. sync quota), the existing board is still intact to fall back
  // to, instead of having already been deleted (reviewer-caught data-loss ordering).
  try {
    await chromeStorageSet(chrome.storage.sync, syncWrites);
    await chromeStorageSet(chrome.storage.local, { componentsData });
  } catch (e) {
    showStyledToast('Import failed', 'Could not save the imported board — your current board is unchanged', 'info');
    return;
  }

  // Stale-key removal is a separate failure domain from the writes above: by this
  // point the imported board is already fully and correctly persisted, so a removal
  // failure here means old comp-* keys merely linger alongside the new ones (extra
  // cards, non-destructive) — never "the import silently didn't happen" (reviewer
  // caught an earlier version that reported the same false "unchanged" message here).
  let staleRemovalFailed = false;
  if (staleKeys.length) {
    try {
      await chromeStorageRemove(chrome.storage.sync, staleKeys);
    } catch (e) {
      staleRemovalFailed = true;
    }
  }

  showStyledToast(
    'Board restored',
    staleRemovalFailed
      ? `Imported ${payload.cards.length} card(s) — some old cards may still show; reload if so`
      : `Imported ${payload.cards.length} card(s)`,
    'success'
  );
  setTimeout(() => location.reload(), 800);
}

function initAdvancedMenu() {
  const menuBtn = document.getElementById('advanced-menu-btn');
  const dropdown = document.getElementById('advanced-menu-dropdown');
  const exportBtn = document.getElementById('export-board-btn');
  const importBtn = document.getElementById('import-board-btn');
  const fileInput = document.getElementById('import-board-file');
  if (!menuBtn || !dropdown || !exportBtn || !importBtn || !fileInput) return;

  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    dropdown.classList.toggle('open');
  });
  document.addEventListener('click', () => dropdown.classList.remove('open'));

  exportBtn.addEventListener('click', () => {
    dropdown.classList.remove('open');
    exportBoard();
  });

  importBtn.addEventListener('click', () => {
    dropdown.classList.remove('open');
    fileInput.click();
  });

  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (file) importBoardFromFile(file);
  });
}

// NEW: Migration helper - converts old array format to per-component keys
async function migrateStorageIfNeeded() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(null, (syncData) => {
      // Check if old format exists (components array)
      if (syncData.components && Array.isArray(syncData.components)) {
        const oldComponents = syncData.components;
        const newFormat = {};
        
        // Convert array to per-component keys
        oldComponents.forEach(comp => {
          const key = `comp-${comp.id}`;
          newFormat[key] = {
            id: comp.id,
            name: comp.name,
            url: comp.url,
            favicon: comp.favicon,
            customLabel: comp.customLabel,
            selector: comp.selector,
            excludedSelectors: comp.excludedSelectors || [],
            headingFingerprint: comp.headingFingerprint,
            positionBased: comp.positionBased || false, // 🎯 BATCH 5: Ensure field exists for old captures
            refreshPaused: comp.refreshPaused || false, // Preserve pause state
            last_refresh: comp.last_refresh // IMPORTANT: Preserve timestamps!
          };
        });
        
        // Backup before migration (safety measure)
        chrome.storage.local.set({ 
          'backup-pre-migration': JSON.stringify(syncData) 
        }, () => {
          // Save new format and remove old
          chrome.storage.sync.set(newFormat, () => {
            chrome.storage.sync.remove('components', () => {
              resolve(newFormat);
            });
          });
        });
      } else {
        // Already new format or empty
        resolve(syncData);
      }
    });
  });
}

// Helper: Format ISO timestamp to relative time string (e.g., "2m ago", "3h ago")
function formatRelativeTime(isoTimestamp) {
  if (!isoTimestamp) return 'unknown';

  const now = Date.now();
  const then = new Date(isoTimestamp).getTime();
  const diffMs = now - then;
  const diffMins = Math.floor(diffMs / (1000 * 60));
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffMins < 1) {
    return 'just now';
  } else if (diffMins < 60) {
    return `${diffMins}m ago`;
  } else if (diffHours < 24) {
    return `${diffHours}h ago`;
  } else if (diffDays < 7) {
    return `${diffDays}d ago`;
  } else {
    return '1w+ ago';
  }
}

// NEW: Data integrity validation - checks for issues in stored components
async function validateStorageFormat() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(null, (syncData) => {
      let issues = [];
      let totalSize = 0;
      
      Object.keys(syncData).forEach(key => {
        if (!key.startsWith('comp-')) return; // Skip non-component keys
        
        const comp = syncData[key];
        const size = JSON.stringify(comp).length;
        totalSize += size;
        
        // Check required fields
        if (!comp.id) issues.push(`${key}: missing id`);
        if (!comp.selector) issues.push(`${key}: missing selector`);
        
        // Check size (8KB = 8192 bytes, warn at 7500)
        if (size > 7500) issues.push(`${key}: size ${size} bytes (approaching 8KB limit!)`);
        
        // Check excludedSelectors is array
        if (comp.excludedSelectors && !Array.isArray(comp.excludedSelectors)) {
          issues.push(`${key}: excludedSelectors not array`);
        }
      });
      
      if (issues.length === 0) {
        resolve({ valid: true, issues: [] });
      } else {
        console.warn('⚠️ Issues found:', issues);
        resolve({ valid: false, issues });
      }
    });
  });
}

// NEW: Load components from per-key format
function loadComponentsFromSync() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(null, (syncData) => {
      const components = [];
      
      // Extract all comp-* keys
      Object.keys(syncData).forEach(key => {
        if (key.startsWith('comp-')) {
          components.push(syncData[key]);
        }
      });
      
      resolve(components);
    });
  });
}

// ══════════════════════════════════════════════
// BOARDS MODULE — tabbed board organisation
// ══════════════════════════════════════════════

let activeBoard = 'all';
let allComponents = []; // live reference to IIFE components array

function loadBoards() {
  return new Promise(r => chrome.storage.sync.get(['boards'], d => r(d.boards || [])));
}

function saveBoards(arr) {
  return new Promise(r => chrome.storage.sync.set({ boards: arr }, r));
}

// ── Card ordering per view (issue #17) ───────────────────────────────────
// Persisted as a single sync key `cardOrder` = { "<boardId>": [id,…], "__all__": [id,…] }.
// Every view has its own independent order: each board, plus the All view under the
// "__all__" key (its own master arrangement across every card). Reordering in one view
// never touches another. A standalone key — NOT a field on comp-* — because refreshAll()
// rebuilds each comp-* from a fixed allowlist and would silently drop an unknown `order`
// field. `cardOrderCache` mirrors the stored value so the DOM reorder runs synchronously
// (no storage round-trip → no flash of natural order on view switch).
const CARD_ORDER_ALL = '__all__';
let cardOrderCache = {};

// The storage key for a view. 'all' (and any unassigned/null boardId) → the master list.
function orderKey(boardId) { return (boardId && boardId !== 'all') ? boardId : CARD_ORDER_ALL; }

function loadCardOrder() {
  return new Promise(r => chrome.storage.sync.get(['cardOrder'], d => {
    const raw = d.cardOrder || {};
    // Migrate the legacy "__none__" key (pre-All-sortable: an ordering for unassigned
    // cards, which is now simply part of the master All order). Non-destructive: merge
    // its ids into "__all__" preserving any existing "__all__" positions, then drop it.
    if (Array.isArray(raw['__none__'])) {
      const all = Array.isArray(raw[CARD_ORDER_ALL]) ? raw[CARD_ORDER_ALL].slice() : [];
      raw['__none__'].forEach(id => { if (!all.includes(id)) all.push(id); });
      if (all.length) raw[CARD_ORDER_ALL] = all;
      delete raw['__none__'];
      chrome.storage.sync.set({ cardOrder: raw });
    }
    r(raw);
  }));
}

// Prune ids with no live component (sync QUOTA_BYTES_PER_ITEM = 8KB) and drop empty
// lists, then persist. Also refreshes cardOrderCache to the cleaned value.
function saveCardOrder(order) {
  const liveIds = new Set(allComponents.map(c => c.id));
  const cleaned = {};
  for (const key of Object.keys(order || {})) {
    const list = (order[key] || []).filter(id => liveIds.has(id));
    if (list.length) cleaned[key] = list;
  }
  cardOrderCache = cleaned;
  return new Promise(r => chrome.storage.sync.set({ cardOrder: cleaned }, r));
}

// Reorder the .component-card DOM nodes in `grid` to match the stored order for `viewId`
// ('all' or a board id). DOM nodes are physically moved (not CSS `order`) so tab/focus
// order tracks visual order. Stored ids first (filtered to current members), then any
// unlisted members in natural capture order (data-natural-index) — so with no stored
// order the result equals natural order (unchanged behaviour until the view is sorted).
// A board with no stored order is left untouched; 'all' with no stored order falls back
// to natural order. Ghost cards + empty message stay trailing.
function reorderGridDom(grid, viewId) {
  if (!grid) return;
  const cardEls = Array.from(grid.querySelectorAll('.component-card'));
  if (cardEls.length < 2) return;
  const byId = new Map(cardEls.map(el => [el.dataset.cardId, el]));

  const isAll = viewId === 'all';
  const memberEls = isAll ? cardEls : cardEls.filter(el => (el.dataset.boardId || '') === viewId);
  if (memberEls.length < 2) return;
  const memberIds = memberEls.map(el => el.dataset.cardId);

  const stored = (cardOrderCache[orderKey(viewId)] || []).filter(id => memberIds.includes(id));
  if (!stored.length && !isAll) return; // board never sorted — keep natural order

  const naturalOrder = memberEls.slice()
    .sort((a, b) => (parseInt(a.dataset.naturalIndex, 10) || 0) - (parseInt(b.dataset.naturalIndex, 10) || 0))
    .map(el => el.dataset.cardId);
  const orderedMemberIds = stored.concat(naturalOrder.filter(id => !stored.includes(id)));

  // Walk existing DOM order; at each member slot substitute the next ordered member id.
  // Non-member cards keep their ordinal positions.
  const memberSet = new Set(memberIds);
  let mi = 0;
  const desiredIds = cardEls.map(el =>
    memberSet.has(el.dataset.cardId) ? orderedMemberIds[mi++] : el.dataset.cardId
  );

  desiredIds.forEach(id => { const el = byId.get(id); if (el) grid.appendChild(el); });
  grid.querySelectorAll('.ghost-card, .sb-board-empty').forEach(el => grid.appendChild(el));
}

// ── Drag-to-reorder within any view (issue #17) ─────────────────────────
// Attached once per full render to the grid element. Active in every view — each board
// and the All view — each with its own independent order. The insertion caret is an
// absolute overlay child of the grid — hit-testing reads .component-card rects ONLY,
// so the caret can never perturb the geometry it describes.
function setupGridReorder(grid) {
  if (!grid || grid.dataset.reorderWired === '1') return;
  grid.dataset.reorderWired = '1';

  let caret = grid.querySelector('.sb-drop-caret');
  if (!caret) {
    caret = document.createElement('div');
    caret.className = 'sb-drop-caret';
    caret.setAttribute('aria-hidden', 'true');
    grid.appendChild(caret);
  }

  let draggingId = null;
  let pendingDropIndex = null; // insertion index into the visible-member list (incl. dragged card), or null
  let rafPending = false;

  const visibleMembers = () =>
    Array.from(grid.querySelectorAll('.component-card')).filter(el =>
      el.style.display !== 'none' &&
      (activeBoard === 'all' || (el.dataset.boardId || '') === activeBoard)
    );

  function computeIndex(px, py, members) {
    if (!members.length) return 0;
    const rects = members.map(el => el.getBoundingClientRect());
    // Bucket cards into visual rows by top edge (tolerance covers sub-pixel drift).
    const rows = [];
    rects.forEach((r, i) => {
      let row = rows.find(ro => Math.abs(ro.top - r.top) < 12);
      if (!row) { row = { top: r.top, bottom: r.bottom, items: [] }; rows.push(row); }
      row.bottom = Math.max(row.bottom, r.bottom);
      row.items.push({ i, r });
    });
    rows.sort((a, b) => a.top - b.top);
    if (py < rows[0].top) return 0;
    if (py >= Math.max(...rows.map(ro => ro.bottom))) return members.length; // below everything
    // Assign the pointer to a row by row START only — so a tall card (1x2 / 2x2) in an
    // upper row can't stretch its hit-band over the row visually below it.
    let row = rows[0];
    for (const ro of rows) { if (py >= ro.top - 4) row = ro; else break; }
    for (const it of row.items) {
      if (px < it.r.left + it.r.width / 2) return it.i;
    }
    return row.items[row.items.length - 1].i + 1;
  }

  function positionCaret(members, index) {
    const CARET_HALF = 1.5;
    let left, top, height;
    if (index < members.length) {
      const el = members[index];
      left = el.offsetLeft - 10 - CARET_HALF;
      top = el.offsetTop;
      height = el.offsetHeight;
    } else {
      const el = members[members.length - 1];
      left = el.offsetLeft + el.offsetWidth + 10 - CARET_HALF;
      top = el.offsetTop;
      height = el.offsetHeight;
    }
    caret.style.left = left + 'px';
    caret.style.top = top + 'px';
    caret.style.height = height + 'px';
    caret.classList.add('visible');
  }

  function hideCaret() {
    caret.classList.remove('visible');
    pendingDropIndex = null;
  }

  function cleanup() {
    hideCaret();
    grid.classList.remove('sb-reordering');
    draggingId = null;
  }

  grid.addEventListener('dragstart', e => {
    // issue #76: in-grid manual reorder is disabled while A-Z sort is active, but the drag
    // itself must proceed uncancelled — calling preventDefault() here would abort the whole
    // drag operation (HTML5 DnD spec), breaking drag-to-tab reassignment too, not just reorder.
    if (sortMode === 'az') return;
    const card = e.target.closest && e.target.closest('.component-card');
    if (!card) return;
    draggingId = card.dataset.cardId;
    grid.classList.add('sb-reordering');
  });

  grid.addEventListener('dragover', e => {
    if (!draggingId) return;
    e.preventDefault();
    if (rafPending) return;
    rafPending = true;
    const px = e.clientX, py = e.clientY;
    requestAnimationFrame(() => {
      rafPending = false;
      if (!draggingId) return;
      const members = visibleMembers();
      if (!members.length) { hideCaret(); return; }
      const idx = computeIndex(px, py, members);
      const curIdx = members.findIndex(el => el.dataset.cardId === draggingId);
      // Dropping into the dragged card's own slot is a no-op — suppress the caret.
      if (idx === curIdx || idx === curIdx + 1) { hideCaret(); return; }
      if (idx === pendingDropIndex) return;
      pendingDropIndex = idx;
      positionCaret(members, idx);
    });
  });

  grid.addEventListener('dragleave', e => {
    if (e.relatedTarget && grid.contains(e.relatedTarget)) return;
    hideCaret();
  });

  grid.addEventListener('drop', e => {
    if (!draggingId) { cleanup(); return; }
    e.preventDefault();
    const idx = pendingDropIndex;
    const id = draggingId;
    cleanup();
    if (idx === null) return; // marker never showed → no change
    applyReorder(id, activeBoard, idx);
  });

  grid.addEventListener('dragend', cleanup);
}

// Commit a reorder in `viewId` ('all' or a board id): `targetIndex` is the insertion
// index within the visible-member list INCLUDING the dragged card (as computed during
// dragover). Persist to that view's cardOrder list and re-apply the DOM order. No-op if
// the resulting order is unchanged. Only this view's list is written — other views
// (the other board lists, and All vs a board) are never touched.
async function applyReorder(cardId, viewId, targetIndex) {
  const grid = document.querySelector('#components-container .components-grid');
  if (!grid) return;
  const isAll = viewId === 'all';
  const memberIds = Array.from(grid.querySelectorAll('.component-card'))
    .filter(el => el.style.display !== 'none' && (isAll || (el.dataset.boardId || '') === viewId))
    .map(el => el.dataset.cardId);
  const fromIndex = memberIds.indexOf(cardId);
  if (fromIndex === -1) return;

  const without = memberIds.filter(id => id !== cardId);
  let insertAt = targetIndex > fromIndex ? targetIndex - 1 : targetIndex;
  insertAt = Math.max(0, Math.min(insertAt, without.length));
  without.splice(insertAt, 0, cardId);
  if (without.join(' ') === memberIds.join(' ')) return; // unchanged

  await saveCardOrder({ ...cardOrderCache, [orderKey(viewId)]: without });
  reorderGridDom(grid, viewId);
  syncAllCardTopButtons(grid); // #251: a moved card is back at its top

  if (window.GA4 && window.GA4.sendEvent) {
    window.GA4.sendEvent('card_reordered', {
      is_all_view: viewId === 'all', // never the board id: it persists and encodes the board's creation time (#199)
      from_index: fromIndex,
      to_index: insertAt,
      card_count: Math.min(memberIds.length, 10)
    });
  }
}

function setBoardOnCard(componentId, boardId) {
  return new Promise(resolve => {
    chrome.storage.sync.get(`comp-${componentId}`, result => {
      const comp = result[`comp-${componentId}`];
      if (!comp) { resolve(); return; }
      if (boardId) comp.board = boardId;
      else delete comp.board;
      chrome.storage.sync.set({ [`comp-${componentId}`]: comp }, resolve);
    });
  });
}

function renderTabTray(boards, components) {
  const inner = document.getElementById('tab-tray-inner');
  if (!inner) return;
  inner.innerHTML = '';

  const boardCounts = {};
  (components || []).forEach(c => {
    const b = c.board || '';
    boardCounts[b] = (boardCounts[b] || 0) + 1;
  });
  const totalCount = (components || []).length;

  inner.appendChild(createTabBtn('all', '📋', 'All', totalCount, activeBoard === 'all', false));

  (boards || []).forEach(b => {
    inner.appendChild(createTabBtn(b.id, b.emoji || '📁', b.name, boardCounts[b.id] || 0, activeBoard === b.id, true));
  });

  if ((boards || []).length < 9) {
    const addBtn = document.createElement('button');
    addBtn.className = 'sb-tab-add';
    addBtn.title = 'New board';
    addBtn.textContent = '+';
    addBtn.addEventListener('click', addBoard);
    inner.appendChild(addBtn);
  }
}

function createTabBtn(id, emoji, name, count, isActive, hasKebab) {
  // #254: a tab with options is a pill holding two sibling buttons (select, ⋯): a button may not contain a button
  const btn = document.createElement(hasKebab ? 'div' : 'button');
  btn.className = 'sb-tab' + (isActive ? ' active' : '');
  btn.dataset.boardId = id;

  let main = btn;
  if (hasKebab) {
    main = document.createElement('button');
    main.type = 'button';
    main.className = 'sb-tab-main';
    btn.appendChild(main);
  }

  const emojiNode = document.createTextNode(emoji + ' ');
  main.appendChild(emojiNode);

  const label = document.createElement('span');
  label.className = 'sb-tab-label';
  label.textContent = name;
  if (hasKebab) {
    label.addEventListener('dblclick', e => { e.stopPropagation(); startBoardRenameLabel(label, id); });
  }
  main.appendChild(label);

  const badge = document.createElement('span');
  badge.className = 'sb-tab-count';
  badge.textContent = count;
  main.appendChild(badge);

  if (hasKebab) {
    const kebab = document.createElement('button');
    kebab.type = 'button';
    kebab.className = 'sb-tab-kebab';
    kebab.title = 'Board options';
    kebab.setAttribute('aria-label', 'Options for ' + name);
    kebab.setAttribute('aria-expanded', 'false');
    kebab.textContent = '⋯';
    kebab.addEventListener('click', e => { e.stopPropagation(); showBoardMenu(e, id); });
    btn.appendChild(kebab);
    btn.addEventListener('contextmenu', e => { e.preventDefault(); showBoardMenu(e, id); });
  }

  btn.addEventListener('click', () => setActiveBoard(id));
  // #252: Chrome leaves a half-hidden tab where it is on keyboard focus, which cuts off its focus ring.
  // Keyboard-focused buttons only (the rename field always matches :focus-visible), so a mouse never shifts the strip.
  btn.addEventListener('focusin', e => {
    if (e.target.matches('button:focus-visible')) btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  btn.addEventListener('dragenter',e => { e.preventDefault(); btn.classList.add('drag-over'); });
  btn.addEventListener('dragover', e => { e.preventDefault(); });
  btn.addEventListener('dragleave', e => { if (!btn.contains(e.relatedTarget)) btn.classList.remove('drag-over'); });
  btn.addEventListener('drop', e => { btn.classList.remove('drag-over'); handleTabDrop(e, id); });

  return btn;
}

function setActiveBoard(id) {
  activeBoard = id;
  try { sessionStorage.setItem('sb_activeBoard', id); } catch(e) { /* extension context may block sessionStorage */ }
  document.querySelectorAll('#tab-tray-inner .sb-tab').forEach(t => {
    t.classList.toggle('active', t.dataset.boardId === id);
  });
  filterCardsToBoard(id);
  if (id !== 'all' && window.GA4 && window.GA4.sendEvent) {
    loadBoards().then(boards => {
      window.GA4.sendEvent('board_switched', { total_boards: Math.min(boards.length, 10) });
    });
  }
}

function filterCardsToBoard(boardId) {
  const grid = document.querySelector('#components-container .components-grid');
  if (!grid) return;

  const cards = grid.querySelectorAll('.component-card[data-board-id]');
  let visibleCount = 0;
  cards.forEach(card => {
    const show = boardId === 'all' || (card.dataset.boardId || '') === boardId;
    card.style.display = show ? '' : 'none';
    if (show) visibleCount++;
  });

  // Ghost cards: only in All tab
  grid.querySelectorAll('.ghost-card').forEach(g => {
    g.style.display = boardId === 'all' ? '' : 'none';
  });

  // Empty board message
  let emptyMsg = grid.querySelector('.sb-board-empty');
  if (visibleCount === 0 && boardId !== 'all') {
    if (!emptyMsg) {
      emptyMsg = document.createElement('div');
      emptyMsg.className = 'sb-board-empty';
      emptyMsg.style.cssText = 'grid-column:1/-1;padding:56px 24px;text-align:center;color:var(--text-faint);font-size:14px;line-height:1.6;';
      emptyMsg.innerHTML = '📌 No spots here yet<br><span style="font-size:12px;">Drag a card onto this tab to add it</span>';
      grid.appendChild(emptyMsg);
    }
    emptyMsg.style.display = '';
  } else if (emptyMsg) {
    emptyMsg.style.display = 'none';
  }

  // issue #17: apply the per-board card order (or restore natural order for 'all')
  reorderGridDom(grid, boardId);

  // issue #76: sort/filter pills are a presentation layer on top of board visibility
  applyViewControls();
}

// ══════════════════════════════════════════════
// VIEW CONTROLS MODULE — sort + filter pills (issue #76)
// Presentation-only transforms layered after board visibility (filterCardsToBoard) and
// manual order (reorderGridDom). Never write to cardOrderCache — toggling sort off always
// restores the exact stored manual order for free, since nothing was mutated.
// Global across every tab (All + every board), persisted in localStorage like sb-theme —
// a device-local UI preference, not synced card data.
// ══════════════════════════════════════════════
let sortMode = 'default'; // 'default' | 'az'
let viewFilter = { active: true, paused: true }; // both true = no filter (default)
let openViewDropdown = null; // { el, trigger, kind, closeListener } — at most one open at a time

function loadViewControlsState() {
  try {
    if (localStorage.getItem('sb_sortMode') === 'az') sortMode = 'az';
    const storedFilter = localStorage.getItem('sb_filter');
    if (storedFilter) {
      const parsed = JSON.parse(storedFilter);
      if (typeof parsed.active === 'boolean') viewFilter.active = parsed.active;
      if (typeof parsed.paused === 'boolean') viewFilter.paused = parsed.paused;
      if (!viewFilter.active && !viewFilter.paused) { viewFilter.active = true; viewFilter.paused = true; }
    }
  } catch (e) { /* localStorage unavailable */ }
}

function saveViewControlsState() {
  try {
    localStorage.setItem('sb_sortMode', sortMode);
    localStorage.setItem('sb_filter', JSON.stringify(viewFilter));
  } catch (e) { /* localStorage unavailable */ }
}

function isSortActive() { return sortMode === 'az'; }
function isFilterActive() { return !(viewFilter.active && viewFilter.paused); }

// Filter + sort pass. Filter visibility is computed from card data (component.refreshPaused)
// on every call — never inferred from the board pass's current style.display — so repeated
// calls (board switch, pause toggle, filter change) can't confuse "hidden by board" with
// "hidden by filter". Sort is a pure DOM reorder of currently-visible cards; it never
// touches cardOrderCache, so switching sort back to 'default' just restores stored order.
function applyViewControls() {
  const grid = document.querySelector('#components-container .components-grid');
  if (!grid) return;

  const cards = Array.from(grid.querySelectorAll('.component-card[data-board-id]'));
  let anyBoardVisible = false;
  let anyFilterVisible = false;
  cards.forEach(card => {
    if (card.style.display === 'none') { card.classList.remove('sb-filter-hidden'); return; }
    anyBoardVisible = true;
    const comp = allComponents.find(c => c.id === card.dataset.cardId);
    const paused = !!(comp && comp.refreshPaused);
    const show = paused ? viewFilter.paused : viewFilter.active;
    card.classList.toggle('sb-filter-hidden', !show);
    if (show) anyFilterVisible = true;
  });

  if (sortMode === 'az') {
    const visible = cards.filter(c => c.style.display !== 'none' && !c.classList.contains('sb-filter-hidden'));
    visible.sort((a, b) => {
      const ca = allComponents.find(c => c.id === a.dataset.cardId);
      const cb = allComponents.find(c => c.id === b.dataset.cardId);
      const na = (ca && (ca.customLabel || ca.name)) || '';
      const nb = (cb && (cb.customLabel || cb.name)) || '';
      return na.localeCompare(nb, undefined, { sensitivity: 'base' });
    });
    visible.forEach(el => grid.appendChild(el));
    grid.querySelectorAll('.ghost-card, .sb-board-empty').forEach(el => grid.appendChild(el));
  } else {
    reorderGridDom(grid, activeBoard);
  }

  // "No cards match this filter" — distinct from the board-empty message so a user
  // doesn't think their cards vanished when it's just an active filter.
  let filterEmptyMsg = grid.querySelector('.sb-filter-empty');
  const showFilterEmpty = anyBoardVisible && !anyFilterVisible;
  if (showFilterEmpty) {
    if (!filterEmptyMsg) {
      filterEmptyMsg = document.createElement('div');
      filterEmptyMsg.className = 'sb-filter-empty';
      filterEmptyMsg.style.cssText = 'grid-column:1/-1;padding:56px 24px;text-align:center;color:var(--text-faint);font-size:14px;line-height:1.6;';
      filterEmptyMsg.textContent = '🔍 No cards match this filter';
    }
    grid.appendChild(filterEmptyMsg); // re-append last so it trails any sort/order moves above
    filterEmptyMsg.style.display = '';
  } else if (filterEmptyMsg) {
    filterEmptyMsg.style.display = 'none';
  }

  updateViewPillHighlights();
  syncAllCardTopButtons(grid); // #251: this pass hides and moves cards
}

function updateViewPillHighlights() {
  const sortPill = document.getElementById('sort-pill');
  const filterPill = document.getElementById('filter-pill');
  if (sortPill) sortPill.classList.toggle('active', isSortActive());
  if (filterPill) filterPill.classList.toggle('active', isFilterActive());
}

function closeViewDropdown() {
  if (!openViewDropdown) return;
  openViewDropdown.el.remove();
  document.removeEventListener('click', openViewDropdown.closeListener, true);
  document.removeEventListener('scroll', openViewDropdown.scrollListener, true);
  document.removeEventListener('keydown', openViewDropdown.keyListener);
  openViewDropdown.trigger.setAttribute('aria-expanded', 'false');
  openViewDropdown = null;
}

// Re-render the currently open filter dropdown's checkmarks from state, rather than
// trusting stale DOM — the sort dropdown closes itself after each click so it never needs this.
function refreshOpenDropdownOptions() {
  if (!openViewDropdown || openViewDropdown.kind !== 'filter') return;
  const state = [viewFilter.active, viewFilter.paused];
  openViewDropdown.el.querySelectorAll('.sb-view-dropdown-option').forEach((btn, i) => {
    const pressed = state[i];
    btn.setAttribute('aria-pressed', String(pressed));
    btn.querySelector('.sb-check').textContent = pressed ? '✓' : '';
  });
}

function toggleViewDropdown(triggerEl, kind) {
  if (openViewDropdown) {
    const wasSameTrigger = openViewDropdown.trigger === triggerEl;
    closeViewDropdown();
    if (wasSameTrigger) return; // clicking the open pill again just closes it
  }

  const menu = document.createElement('div');
  menu.className = 'sb-board-menu sb-view-dropdown';

  const renderOption = (label, pressed, onClick) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sb-view-dropdown-option';
    btn.setAttribute('aria-pressed', String(pressed));
    const check = document.createElement('span');
    check.className = 'sb-check';
    check.textContent = pressed ? '✓' : '';
    const text = document.createElement('span');
    text.textContent = label;
    btn.appendChild(check);
    btn.appendChild(text);
    btn.addEventListener('click', ev => { ev.stopPropagation(); onClick(); });
    menu.appendChild(btn);
  };

  if (kind === 'sort') {
    renderOption('A → Z', sortMode === 'az', () => {
      sortMode = sortMode === 'az' ? 'default' : 'az';
      saveViewControlsState();
      applyViewControls();
      closeViewDropdown();
    });
  } else {
    renderOption('Active', viewFilter.active, () => {
      if (viewFilter.active && !viewFilter.paused) return; // keep at least one option on
      viewFilter.active = !viewFilter.active;
      saveViewControlsState();
      applyViewControls();
      refreshOpenDropdownOptions();
    });
    renderOption('Paused', viewFilter.paused, () => {
      if (viewFilter.paused && !viewFilter.active) return;
      viewFilter.paused = !viewFilter.paused;
      saveViewControlsState();
      applyViewControls();
      refreshOpenDropdownOptions();
    });
  }

  const rect = triggerEl.getBoundingClientRect();
  menu.style.top = (rect.bottom + 4) + 'px';
  menu.style.left = rect.left + 'px';
  document.body.appendChild(menu);
  triggerEl.setAttribute('aria-expanded', 'true');

  const closeListener = ev => { if (!menu.contains(ev.target) && ev.target !== triggerEl) closeViewDropdown(); };
  const scrollListener = () => closeViewDropdown();
  const keyListener = ev => { if (ev.key === 'Escape') closeViewDropdown(); };
  setTimeout(() => document.addEventListener('click', closeListener, true), 0);
  document.addEventListener('scroll', scrollListener, { once: true, capture: true });
  document.addEventListener('keydown', keyListener, { once: true });

  openViewDropdown = { el: menu, trigger: triggerEl, kind, closeListener, scrollListener, keyListener };
}

function setupViewControls() {
  loadViewControlsState();

  const sortPill = document.getElementById('sort-pill');
  const filterPill = document.getElementById('filter-pill');
  if (sortPill) sortPill.addEventListener('click', e => { e.stopPropagation(); toggleViewDropdown(sortPill, 'sort'); });
  if (filterPill) filterPill.addEventListener('click', e => { e.stopPropagation(); toggleViewDropdown(filterPill, 'filter'); });

  updateViewPillHighlights();
}

async function handleTabDrop(e, boardId) {
  const cardId = e.dataTransfer.getData('cardId');
  if (!cardId) return;
  const newBoard = boardId === 'all' ? null : boardId;
  await setBoardOnCard(cardId, newBoard);
  // Update in-memory component
  const comp = allComponents.find(c => c.id === cardId);
  if (comp) {
    if (newBoard) comp.board = newBoard; else delete comp.board;
  }
  // Update DOM card attribute
  const card = document.querySelector(`.component-card[data-card-id="${cardId}"]`);
  if (card) card.dataset.boardId = newBoard || '';

  // issue #17: reassignment updates BOARD orders only — the master All order ("__all__")
  // is left exactly as-is so a card's All position never shifts when its board changes
  // (each view is independent). Drop the card from every board list; append it to the END
  // of the destination board's list (seeded from that board's current members so a
  // first-time reassignment lands it last, not first). If a master order already exists,
  // just make sure the card is still in it — but never create one here.
  const nextOrder = {};
  for (const k of Object.keys(cardOrderCache)) {
    nextOrder[k] = k === CARD_ORDER_ALL ? cardOrderCache[k].slice() : cardOrderCache[k].filter(id => id !== cardId);
  }
  if (newBoard) {
    const destMemberIds = allComponents
      .filter(c => (c.board || '') === newBoard && c.id !== cardId)
      .map(c => c.id);
    const destStored = (nextOrder[newBoard] || []).filter(id => destMemberIds.includes(id));
    const destRest = destMemberIds.filter(id => !destStored.includes(id));
    nextOrder[newBoard] = destStored.concat(destRest, cardId);
  }
  if (nextOrder[CARD_ORDER_ALL] && !nextOrder[CARD_ORDER_ALL].includes(cardId)) {
    nextOrder[CARD_ORDER_ALL].push(cardId);
  }
  await saveCardOrder(nextOrder);

  filterCardsToBoard(activeBoard);
  loadBoards().then(boards => renderTabTray(boards, allComponents));
}

const BOARD_EMOJI_MAP = {
  news: '📰', deal: '🛍️', deals: '🛍️', tech: '💻', technology: '💻',
  house: '🏠', houses: '🏠', property: '🏠', home: '🏠', homes: '🏠',
  sport: '⚽', sports: '⚽', finance: '💰', money: '💰', financial: '💰',
  food: '🍕', travel: '✈️', health: '💊', music: '🎵', film: '🎬',
  movies: '🎬', shopping: '🛒', work: '💼', jobs: '💼', other: '📦',
  others: '📦', misc: '📦'
};
const NUMBER_EMOJIS = ['1️⃣','2️⃣','3️⃣','4️⃣','5️⃣','6️⃣','7️⃣','8️⃣','9️⃣'];
const EMOJI_PICKER_LIST = ['📰','🛍️','💻','🏠','⚽','💰','🍕','✈️','💊','🎵','🎬','🛒','💼','📦','📚','🎮','🏋️','🌍','📷','🔬','🌱','⭐','🔥','💡'];

function assignBoardEmoji(name, position) {
  const key = (name || '').toLowerCase().trim();
  for (const [kw, em] of Object.entries(BOARD_EMOJI_MAP)) {
    if (key.includes(kw)) return em;
  }
  return NUMBER_EMOJIS[position] || '9️⃣';
}

async function addBoard() {
  const name = prompt('Board name:');
  if (!name || !name.trim()) return;
  const boards = await loadBoards();
  if (boards.length >= 9) return; // max 9 boards
  const emoji = assignBoardEmoji(name.trim(), boards.length);
  const id = Date.now().toString(36);
  boards.push({ id, name: name.trim(), emoji });
  await saveBoards(boards);
  renderTabTray(boards, allComponents);
  if (window.GA4 && window.GA4.sendEvent) {
    window.GA4.sendEvent('board_created', { board_count: Math.min(boards.length, 10), has_keyword_emoji: !NUMBER_EMOJIS.includes(emoji) });
  }
}

// #254: the two board popups (⋯ menu, emoji picker) sit at the end of <body>, so keyboard users are moved into them
// and back. At most one is open; closing removes every listener it added.
let closeBoardPopup = () => {};

function focusBoardControl(boardId, selector = '.sb-tab-kebab') {
  const tab = document.querySelector(`#tab-tray-inner .sb-tab[data-board-id="${boardId}"]`);
  if (tab) (tab.querySelector(selector) || tab).focus({ preventScroll: true });
}

// Enter / Space on a button fire a click with detail 0. A keyboard context menu is one that is not a right click,
// a Ctrl+click (macOS) or a touch / pen long press. (Chrome reports pointerType "mouse" for the keyboard one.)
const openedByKeyboard = e => e.type === 'contextmenu'
  ? e.button !== 2 && !e.ctrlKey && !['touch', 'pen'].includes(e.pointerType)
  : e.detail === 0;

// One press, one action: focus moves while the key is still down (menu, picker, rename field, back to the tab), so the
// auto-repeat of a held Enter must do nothing on any board control. Capture phase: it runs before their own handlers.
document.addEventListener('keydown', ev => {
  if (ev.key === 'Enter' && ev.repeat && ev.target.closest?.('#tab-tray-inner, .sb-board-menu:not(.sb-view-dropdown), .sb-emoji-picker')) {
    ev.preventDefault();
    ev.stopPropagation();
  }
}, true);

function openBoardPopup(popup, boardId, { byKeyboard, returnTo, closeOnInnerClick }) {
  closeBoardPopup();
  const tab = document.querySelector(`#tab-tray-inner .sb-tab[data-board-id="${boardId}"]`);
  if (!tab) return;
  const kebab = tab.querySelector('.sb-tab-kebab');
  const listeners = new AbortController();
  const { signal } = listeners;
  const close = () => {
    const hadFocus = popup.contains(document.activeElement);
    listeners.abort();
    popup.remove();
    kebab.setAttribute('aria-expanded', 'false');
    if (hadFocus) focusBoardControl(boardId, returnTo);
  };
  closeBoardPopup = close;

  // Position below the parent tab (not just the kebab) for consistent left-alignment
  const rect = tab.getBoundingClientRect();
  popup.style.top = (rect.bottom + 4) + 'px';
  popup.style.left = rect.left + 'px';
  document.body.appendChild(popup);
  kebab.setAttribute('aria-expanded', 'true');

  // Close on any scroll — prevents the popup drifting when tab tray is scrolled horizontally
  document.getElementById('tab-tray-inner')?.addEventListener('scroll', close, { signal });
  document.addEventListener('scroll', close, { capture: true, signal });

  document.addEventListener('keydown', ev => {
    const inside = popup.contains(ev.target);
    if (ev.key === 'Escape') { ev.preventDefault(); close(); }
    // Tab off either end: close and hand focus back first, so the browser carries on from the tab
    else if (ev.key === 'Tab' && inside && ev.target === (ev.shiftKey ? popup.firstElementChild : popup.lastElementChild)) close();
  }, { signal });

  setTimeout(() => {
    document.addEventListener('click', ev => { if (closeOnInnerClick || !popup.contains(ev.target)) close(); }, { signal });
  }, 0);

  if (byKeyboard) popup.firstElementChild.focus({ preventScroll: true });
}

function showEmojiPicker(boardId, { byKeyboard, returnTo }) {
  const picker = document.createElement('div');
  picker.className = 'sb-emoji-picker';

  EMOJI_PICKER_LIST.forEach(em => {
    const btn = document.createElement('button');
    btn.textContent = em;
    btn.addEventListener('click', async ev => {
      const pickedByKeyboard = openedByKeyboard(ev);
      btn.blur(); // so closing does not focus a tab that is about to be rebuilt
      closeBoardPopup();
      const boards = await loadBoards();
      const board = boards.find(b => b.id === boardId);
      if (board) { board.emoji = em; await saveBoards(boards); renderTabTray(boards, allComponents); }
      if (pickedByKeyboard) focusBoardControl(boardId, returnTo);
    });
    picker.appendChild(btn);
  });

  picker.style.position = 'fixed';
  openBoardPopup(picker, boardId, { byKeyboard, returnTo });
}

function showBoardMenu(e, boardId) {
  closeBoardPopup();
  document.querySelectorAll('.sb-board-menu').forEach(m => m.remove());
  const menu = document.createElement('div');
  menu.className = 'sb-board-menu';
  // where focus goes back to: the tab itself if a keyboard context menu opened this from it, otherwise the ⋯
  const returnTo = e.target.closest?.('.sb-tab-main') ? '.sb-tab-main' : '.sb-tab-kebab';

  const addItem = (text, onPick) => {
    const btn = document.createElement('button');
    btn.textContent = text;
    btn.addEventListener('click', ev => {
      const byKeyboard = openedByKeyboard(ev);
      btn.blur();
      closeBoardPopup();
      onPick(byKeyboard);
    });
    menu.appendChild(btn);
    return btn;
  };

  addItem('😀 Change emoji', byKeyboard => showEmojiPicker(boardId, { byKeyboard, returnTo }));
  addItem('✏️ Rename', byKeyboard => startBoardRenameById(boardId, byKeyboard));
  const deleteBtn = addItem('🗑 Delete board', async byKeyboard => {
    const deleted = await deleteBoard(boardId);
    if (byKeyboard) focusBoardControl(deleted ? 'all' : boardId, returnTo);
  });
  deleteBtn.className = 'sb-danger';
  // #254: act when Enter is released. Acting on the press opens the confirm dialog while the key is still down,
  // and the auto-repeat goes to that native dialog, where it would answer OK.
  let enterPressed = false;
  deleteBtn.addEventListener('keydown', ev => {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    enterPressed = true;
  });
  deleteBtn.addEventListener('keyup', ev => {
    if (ev.key === 'Enter' && enterPressed) { enterPressed = false; deleteBtn.click(); }
  });

  openBoardPopup(menu, boardId, { byKeyboard: openedByKeyboard(e), returnTo, closeOnInnerClick: true });
}

function startBoardRenameById(boardId, byKeyboard) {
  const label = document.querySelector(`#tab-tray-inner .sb-tab[data-board-id="${boardId}"] .sb-tab-label`);
  if (label) startBoardRenameLabel(label, boardId, byKeyboard);
}

function startBoardRenameLabel(label, boardId, byKeyboard) {
  label.setAttribute('contenteditable', 'true');
  label.focus();
  const range = document.createRange();
  range.selectNodeContents(label);
  window.getSelection().removeAllRanges();
  window.getSelection().addRange(range);

  const save = async () => {
    label.removeAttribute('contenteditable');
    const newName = label.textContent.trim();
    if (!newName) { label.textContent = label.textContent || 'Board'; return; }
    const boards = await loadBoards();
    const board = boards.find(b => b.id === boardId);
    if (board) { board.name = newName; await saveBoards(boards); }
    label.closest('.sb-tab')?.querySelector('.sb-tab-kebab')?.setAttribute('aria-label', 'Options for ' + newName);
  };
  label.onblur = save;
  label.onkeydown = ev => {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    label.blur();
    if (byKeyboard) focusBoardControl(boardId); // #254: not the page body
  };
}

async function deleteBoard(boardId) {
  const boards = await loadBoards();
  const board = boards.find(b => b.id === boardId);
  if (!board) return;
  if (!confirm(`Delete board "${board.name}"? Its spots will move to All.`)) return;

  // Unassign all cards in this board (sync storage + in-memory)
  const affected = allComponents.filter(c => c.board === boardId);
  await Promise.all(affected.map(c => setBoardOnCard(c.id, null)));
  affected.forEach(c => delete c.board);

  // Update DOM cards
  document.querySelectorAll(`.component-card[data-board-id="${boardId}"]`).forEach(card => {
    card.dataset.boardId = '';
  });

  const updated = boards.filter(b => b.id !== boardId);
  await saveBoards(updated);

  // issue #17: drop this board's order list (its cards fall back to All / natural order)
  if (cardOrderCache[boardId]) {
    const nextOrder = { ...cardOrderCache };
    delete nextOrder[boardId];
    await saveCardOrder(nextOrder);
  }

  if (activeBoard === boardId) activeBoard = 'all';
  renderTabTray(updated, allComponents);
  filterCardsToBoard(activeBoard);
  if (window.GA4 && window.GA4.sendEvent) {
    window.GA4.sendEvent('board_deleted', { board_count: Math.min(updated.length, 10) });
  }
  return true;
}

// ⏱️ ENGAGEMENT TIME TRACKING: Initialize timer variables (MUST be before async IIFE)
let engagementStartTime = null;
const MAX_ENGAGEMENT_MS = 30 * 60 * 1000; // 30 minutes cap

// Restore engagement time from previous page loads within same session
const storedEngagement = sessionStorage.getItem('cumulative_engagement_ms');
let cumulativeEngagementMs = storedEngagement ? parseInt(storedEngagement, 10) : 0;

// Helper: Persist engagement time to sessionStorage
function persistEngagementTime() {
  sessionStorage.setItem('cumulative_engagement_ms', cumulativeEngagementMs.toString());
}

// Helper: Update cumulative engagement time
function updateEngagementTime() {
  if (engagementStartTime !== null && !document.hidden) {
    const sessionNow = Date.now();
    const elapsed = sessionNow - engagementStartTime;
    cumulativeEngagementMs = Math.min(
      cumulativeEngagementMs + elapsed,
      MAX_ENGAGEMENT_MS
    );
    persistEngagementTime(); // Persist after each update
    engagementStartTime = sessionNow;
  }
}

// Helper: Start engagement timer
function startEngagementTimer() {
  if (document.hidden) return;
  engagementStartTime = Date.now();
}

// Helper: Pause engagement timer
function pauseEngagementTimer() {
  updateEngagementTime();
  engagementStartTime = null;
}

// Helper: Get current engagement time
function getEngagementTime() {
  updateEngagementTime();
  const timeMs = Math.round(cumulativeEngagementMs);
  if (DEBUG) {
    console.log(`⏱️ Engagement time: ${timeMs}ms (${(timeMs/1000).toFixed(1)}s)`);
  }
  return timeMs;
}

// Start engagement tracking immediately when script loads
startEngagementTimer();
/**
 * Shows the "Capture Quickstart" modal with 3-step instructions.
 * Attempts to open extension popup via chrome.action.openPopup()
 */
function showCaptureQuickstartModal() {
  // Create modal overlay
  const overlay = document.createElement('div');
  overlay.id = 'capture-modal-overlay';
  overlay.style.cssText = `
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(0, 0, 0, 0.6);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 10000;
  `;

  // Create modal box
  const modal = document.createElement('div');
  modal.id = 'capture-modal';
  modal.style.cssText = `
    background: white;
    border-radius: 12px;
    padding: 32px;
    max-width: 500px;
    width: 90%;
    box-shadow: 0 8px 32px rgba(0, 20, 60, 0.3);
  `;

  modal.innerHTML = `
    <h2 style="font-size: 22px; font-weight: 600; color: #1a1a1a; margin-bottom: 20px;">
      Capture your first card
    </h2>

    <ol style="font-size: 16px; color: #5f6368; line-height: 1.6; margin-bottom: 24px; padding-left: 20px;">
      <li style="margin-bottom: 8px;">Go to the webpage you want to capture <em style="color: #999;">(not the dashboard)</em></li>
      <li style="margin-bottom: 8px;">Click the SpotBoard icon in your toolbar</li>
      <li style="margin-bottom: 8px;">Select the section → click "Save"</li>
    </ol>

    <button
      id="open-popup-btn"
      style="
        width: 100%;
        padding: 14px 24px;
        font-size: 16px;
        font-weight: 600;
        color: white;
        background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
        border: none;
        border-radius: 8px;
        cursor: pointer;
        margin-bottom: 16px;
      ">
      Open extension popup
    </button>

    <div id="fallback-message" style="display: none; padding: 12px; background: #FFF3E0; border-left: 3px solid #FF9800; border-radius: 4px; margin-bottom: 16px;">
      <p style="font-size: 14px; color: #5D4037; margin: 0;">
        👉 Click the SpotBoard icon in your toolbar (pin it if needed)
      </p>
    </div>

    <div style="text-align: center; font-size: 14px;">
      <a href="https://bondybondbond.github.io/spotboard/sandbox.html" target="_blank" rel="noopener noreferrer" id="sandbox-link" style="color: #1a73e8; text-decoration: none; margin-right: 16px;">Practice capture on a sample page</a>
      <a href="https://bondybondbond.github.io/spotboard/demo.html" target="_blank" rel="noopener noreferrer" id="modal-demo-link" style="color: #1a73e8; text-decoration: none; margin-right: 16px;">Watch 30s demo</a>
      <a href="#" id="close-modal" style="color: #5f6368; text-decoration: none;">Close</a>
    </div>
  `;

  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  // Handle "Open extension popup" button click
  const openPopupBtn = modal.querySelector('#open-popup-btn');
  const fallbackMsg = modal.querySelector('#fallback-message');

  openPopupBtn.addEventListener('click', async function() {
    try {
      // CRITICAL: Call chrome.action.openPopup() immediately (no delays/awaits before this)
      await chrome.action.openPopup();

      // Track success
      if (window.GA4 && window.GA4.sendEvent) {
        window.GA4.sendEvent('open_popup_clicked', {
          result: 'succeeded',
          source: 'empty_state_modal'
        });
      }

      // Auto-close modal on success
      overlay.remove();

    } catch (error) {
      // Track failure
      if (window.GA4 && window.GA4.sendEvent) {
        window.GA4.sendEvent('open_popup_clicked', {
          result: 'failed',
          source: 'empty_state_modal'
        });
      }

      // Show fallback message (modal stays open)
      fallbackMsg.style.display = 'block';
    }
  });

  // Handle close link
  const closeLink = modal.querySelector('#close-modal');
  closeLink.addEventListener('click', function(e) {
    e.preventDefault();
    overlay.remove();
  });

  // Handle overlay click (dismiss)
  overlay.addEventListener('click', function(e) {
    if (e.target === overlay) {
      overlay.remove();
    }
  });

  // Handle Escape key
  function handleEscape(e) {
    if (e.key === 'Escape') {
      overlay.remove();
      document.removeEventListener('keydown', handleEscape);
    }
  }
  document.addEventListener('keydown', handleEscape);
}

// #105: illustrative board on the first-run empty state — shows the "several sites, one glance"
// value before the first capture. Static sample content; never stored, never clickable.
const EXAMPLE_BOARD_CARDS = [
  { title: 'BBC · Most read', domain: 'bbc.co.uk', rows: [['1. Rail strike called off after late talks'], ['2. Heatwave warning for south-east'], ['3. Interest rates held at 4%'], ['4. Museum returns stolen bronzes']] },
  { title: 'ESPN · Premier League', domain: 'espn.com', rows: [['1 Arsenal', '24'], ['2 Liverpool', '23'], ['3 Man City', '21'], ['4 Chelsea', '19']] },
  { title: 'HotUKDeals · Hottest', domain: 'hotukdeals.com', rows: [['Noise-cancelling headphones', '£89'], ['Air fryer 5.5L', '£44.99'], ['4K monitor 27"', '£179'], ['Coffee beans 1kg', '£11']] },
  { title: 'Yahoo · Market movers', domain: 'finance.yahoo.com', rows: [['NVDA', '▲ 3.2%', 'up'], ['TSLA', '▼ 1.8%', 'down'], ['AAPL', '▲ 0.6%', 'up'], ['BTC', '▼ 2.1%', 'down']] }
];

function renderExampleBoard() {
  const cards = EXAMPLE_BOARD_CARDS.map(card => {
    const rows = card.rows.map(([label, value, trend]) => {
      if (value == null) return `<div>${label}</div>`;
      const cls = trend ? ` class="sb-example-${trend}"` : '';
      return `<div class="sb-example-row"><span>${label}</span><span${cls}>${value}</span></div>`;
    }).join('');
    return `
      <div class="sb-example-card">
        <div class="sb-example-card-title">
          <img data-sb-favicon="https://www.google.com/s2/favicons?sz=32&domain=${card.domain}" alt="" />
          <span class="sb-example-card-name">${card.title}</span>
          <span class="sb-example-card-ago">2m ago</span>
        </div>
        <div class="sb-example-card-body">${rows}</div>
      </div>`;
  }).join('');
  return `
    <div class="sb-example" role="img" aria-label="Example board: BBC most read, Premier League table, HotUKDeals hottest deals and Yahoo market movers on one board">
      <span class="sb-example-badge" aria-hidden="true">EXAMPLE BOARD</span>
      <div class="sb-example-board" aria-hidden="true">${cards}</div>
    </div>`;
}

/**
 * Renders the empty dashboard state with primary CTA.
 * Used by both initial page load and "last card deleted" scenarios.
 */
function renderEmptyState(container) {
  container.innerHTML = `
    <div class="empty-state" style="display: block;">
      <div class="interactive-directory">
        <h2 class="interactive-directory-title">Check all your usual sites in one glance</h2>
        <p class="interactive-directory-subtitle">Save the parts of websites you keep going back to onto one board. Hit Refresh to see what's new, then click through to anything worth reading.</p>
        <div class="practice-cta-row">
          <button id="empty-state-start" class="practice-primary-btn" type="button">Try it on Wikipedia →</button>
        </div>
        <p class="practice-hint">Practice on Wikipedia's "In the news", which changes every day. Then add a site you check yourself.</p>
        <div class="practice-fallback">
          <a href="https://bondybondbond.github.io/spotboard/demo.html" target="_blank" rel="noopener noreferrer">Watch 30s demo →</a>
        </div>
        <div class="practice-skip-row">
          <a href="#" id="empty-state-skip" class="practice-skip-link">I already know how it works</a>
          <div id="empty-state-skip-confirm" class="practice-skip-confirm" style="display:none;">
            Skip the guided first capture?
            <button id="empty-skip-yes" class="practice-skip-yes">Yes, skip</button>
            <button id="empty-skip-cancel" class="practice-skip-cancel">Cancel</button>
          </div>
        </div>
        ${renderExampleBoard()}
      </div>
    </div>
  `;

  // MV3 CSP blocks inline onerror — hide a favicon that fails to load
  container.querySelectorAll('.sb-example-card-title img').forEach(img => {
    img.addEventListener('error', () => { img.style.display = 'none'; });
  });

  if (window.GA4 && window.GA4.sendEvent) {
    window.GA4.sendEvent('empty_state_viewed');
  }

  // Single first-run CTA: open Wikipedia and hand off to the coach via the tab-id pull model
  // (CHECK_ONBOARDING) — the same mechanism the "Need practice?" pills use. No
  // ?spotboard_onboarding=1 param, no pendingCaptureTabId, no capture auto-start: the coach
  // teaches the user to start capture from the toolbar icon themselves (#31).
  const startBtn = container.querySelector('#empty-state-start');
  if (startBtn) {
    startBtn.addEventListener('click', () => {
      startBtn.disabled = true; // guard against spam-click overwriting pendingOnboardingTabId
      if (window.GA4 && window.GA4.sendEvent) {
        window.GA4.sendEvent('onboarding_wikipedia_clicked');
      }
      chrome.tabs.create({ url: ONBOARDING_PRACTICE_URL }, (tab) => {
        chrome.storage.session.set({ pendingOnboardingTabId: tab.id });
      });
    });
  }

  // Skip link handlers
  const skipLink = container.querySelector('#empty-state-skip');
  if (skipLink) {
    skipLink.addEventListener('click', (e) => {
      e.preventDefault();
      container.querySelector('#empty-state-skip-confirm').style.display = 'inline';
    });
  }
  const skipYes = container.querySelector('#empty-skip-yes');
  if (skipYes) {
    skipYes.addEventListener('click', () => {
      chrome.storage.local.set({ onboardingCompleted: true, dashboardTourShown: true });
      localStorage.setItem('hasSeenWelcome', 'true');
      location.reload();
    });
  }
  const skipCancel = container.querySelector('#empty-skip-cancel');
  if (skipCancel) {
    skipCancel.addEventListener('click', () => {
      container.querySelector('#empty-state-skip-confirm').style.display = 'none';
    });
  }
}

// ===== SUBSEQUENT EMPTY STATE (returned user, board cleared after first capture) =====

const SUBSEQUENT_EMPTY_CATEGORIES = [
  { label: 'News',    domains: ['bbc.co.uk', 'cnn.com', 'npr.org'] },
  { label: 'Sports',  domains: ['espn.com', 'as.com', 'sportskeeda.com'] },
  { label: 'More',    domains: ['wired.com', 'theverge.com', 'hotukdeals.com'] }
];
// #153: every site listed here must pass a real capture + refresh on a fresh install.
// Removed after failing that audit: producthunt.com (#155), amazon.com, slickdeals.net (bot wall).

// Full URLs for domains whose bare-domain redirect drops query params (e.g. bbc.co.uk → www.bbc.co.uk/news)
const DOMAIN_URL_OVERRIDES = {
  'bbc.co.uk': 'https://www.bbc.co.uk/news',
  'cnn.com': 'https://edition.cnn.com/'
};

function renderSubsequentEmptyState(container) {
  const wrap = document.createElement('div');
  wrap.className = 'empty-state subsequent-empty-state';
  wrap.style.display = 'block';

  const h2 = document.createElement('h2');
  h2.className = 'subsequent-empty-heading';
  h2.textContent = 'Your board is empty';
  wrap.appendChild(h2);

  const sub = document.createElement('p');
  sub.className = 'subsequent-empty-subtitle';
  sub.textContent = "Out of ideas? Here's what others track:";
  wrap.appendChild(sub);

  const grid = document.createElement('div');
  grid.className = 'category-grid';

  SUBSEQUENT_EMPTY_CATEGORIES.forEach(cat => {
    const row = document.createElement('div');
    row.className = 'category-row';

    const catLabel = document.createElement('span');
    catLabel.className = 'category-row-label';
    catLabel.textContent = cat.label;
    row.appendChild(catLabel);

    cat.domains.forEach(domain => {
      const chip = document.createElement('a');
      chip.href = 'https://' + domain;
      chip.target = '_blank';
      chip.rel = 'noopener noreferrer';
      chip.className = 'favicon-chip';

      const img = document.createElement('img');
      img.setAttribute('data-sb-favicon', 'https://www.google.com/s2/favicons?domain=' + domain + '&sz=48');
      img.width = 48;
      img.height = 48;
      img.alt = domain.replace(/\..*$/, '');
      img.addEventListener('error', function() { this.style.display = 'none'; });
      chip.appendChild(img);

      const domainLabel = document.createElement('span');
      domainLabel.className = 'chip-label';
      domainLabel.textContent = domain.replace(/\..*$/, '');
      chip.title = domain;
      chip.appendChild(domainLabel);

      row.appendChild(chip);
    });

    grid.appendChild(row);
  });

  wrap.appendChild(grid);

  const footer = document.createElement('p');
  footer.className = 'subsequent-empty-footer';
  footer.appendChild(document.createTextNode('Need help? Open the '));
  // #149: help lives in the ☰ menu now. Inline hamburger glyph (createElementNS, no innerHTML).
  const menuSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  menuSvg.setAttribute('width', '16');
  menuSvg.setAttribute('height', '16');
  menuSvg.setAttribute('viewBox', '0 0 24 24');
  menuSvg.setAttribute('fill', 'none');
  menuSvg.setAttribute('stroke', 'currentColor');
  menuSvg.setAttribute('stroke-width', '2');
  menuSvg.setAttribute('stroke-linecap', 'round');
  menuSvg.setAttribute('aria-hidden', 'true');
  menuSvg.style.cssText = 'vertical-align:middle; margin:0 2px;';
  [6, 12, 18].forEach(y => {
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line.setAttribute('x1', '3');
    line.setAttribute('y1', String(y));
    line.setAttribute('x2', '21');
    line.setAttribute('y2', String(y));
    menuSvg.appendChild(line);
  });
  footer.appendChild(menuSvg);
  footer.appendChild(document.createTextNode(' menu in the top bar and choose Help & tutorial.'));
  wrap.appendChild(footer);

  container.textContent = '';
  container.appendChild(wrap);
}

// ===== DASHBOARD TOUR (post-onboarding) =====

// #183: ONE short callout pointing at the first card's Refresh button. It teaches the one thing a new
// user must know: a card is a saved copy and only changes when they press Refresh. It used to be a
// 3-screen tour that rendered (and burned its "shown" flag) in the BACKGROUND dashboard tab while the
// user was still capturing, then "Go to SpotBoard" reloaded the tab and wiped it — most new users never saw it.
// The gate: render only when the tab is actually visible, and write dashboardTourShown at that moment.
function showDashboardTourWhenVisible() {
  const start = () => {
    // Re-read: another dashboard tab may already have shown it.
    chrome.storage.local.get(['dashboardTourShown'], ({ dashboardTourShown }) => {
      if (dashboardTourShown) return
      // The tab can flip back to hidden while the read is in flight: wait again rather than render unseen.
      if (document.visibilityState !== 'visible') {
        waitForVisible()
        return
      }
      // "start == shown" (dev plan 16 / GitHub #16): persist as the tour appears so a mid-tour reload
      // cannot re-arm it on a board of real cards. Data safety outranks tour completion.
      chrome.storage.local.set({ dashboardTourShown: true })
      renderDashboardTour()
    })
  }
  const onVisible = () => {
    if (document.visibilityState !== 'visible') return
    // "Go to SpotBoard" (background.ts focusDashboard) stashes pendingHighlightCard, activates this tab, THEN
    // reloads it. Rendering in that gap would burn the flag and be wiped by the reload (seen in the real run),
    // so a fresh handoff means "a reload is coming — let the reloaded page show it". Same 60s window the
    // render uses to consume the handoff.
    chrome.storage.session.get('pendingHighlightCard', ({ pendingHighlightCard }) => {
      if (document.visibilityState !== 'visible') return
      if (pendingHighlightCard && Date.now() - (pendingHighlightCard.ts || 0) < 60000) return
      document.removeEventListener('visibilitychange', onVisible)
      start()
    })
  }
  const waitForVisible = () => document.addEventListener('visibilitychange', onVisible)
  if (document.visibilityState === 'visible') start()
  else waitForVisible()
}

function renderDashboardTour() {
  if (document.getElementById('sb-dashboard-tour')) return
  const findAnchor = () => [...document.querySelectorAll('.refresh-single-btn')].find(b => b.getBoundingClientRect().width > 0) || null
  let anchor = findAnchor()
  // Out of view (e.g. a long board): bring the button on screen before pointing at it.
  if (anchor) {
    const r = anchor.getBoundingClientRect()
    if (r.top < 0 || r.bottom + 260 > window.innerHeight) anchor.scrollIntoView({ block: 'center' }) // 260 = room for the callout below the button
  }

  const tourCard = document.createElement('div')
  tourCard.id = 'sb-dashboard-tour'
  tourCard.className = 'dashboard-tour-card'
  tourCard.dataset.step = '1'

  // Keeps the callout glued to the button through scroll / resize / a board re-render.
  let placeQueued = false
  function placeTour() {
    placeQueued = false
    // A board-tab switch hides the card (display:none, still connected, zero-size rect): re-find the next visible one.
    if (!anchor || !anchor.isConnected || anchor.getBoundingClientRect().width === 0) anchor = findAnchor()
    tourCard.classList.toggle('dashboard-tour-card--anchored', !!anchor)
    if (!anchor) { tourCard.style.left = tourCard.style.top = ''; return }
    const r = anchor.getBoundingClientRect()
    const w = tourCard.offsetWidth
    const left = Math.max(12, Math.min(r.right - w, window.innerWidth - w - 12))
    tourCard.style.left = left + 'px'
    // Never let "Got it" fall below a short window: cap the height (scroll inside if it still doesn't fit),
    // then clamp the top (the card may then overlap the button, but it stays fully reachable).
    const maxH = window.innerHeight - 24
    tourCard.style.maxHeight = maxH + 'px'
    tourCard.style.overflowY = tourCard.scrollHeight > maxH ? 'auto' : ''
    tourCard.style.top = Math.max(12, Math.min(r.bottom + 14, window.innerHeight - Math.min(tourCard.offsetHeight, maxH) - 12)) + 'px'
    const arrowLeft = Math.max(16, Math.min(r.left + r.width / 2 - left - 7, w - 30))
    tourCard.style.setProperty('--tour-arrow-left', arrowLeft + 'px')
  }
  function queuePlace() {
    if (placeQueued) return
    placeQueued = true
    requestAnimationFrame(placeTour)
  }

  // GitHub #21: an obvious, immediate exit (visible ✕ + Esc + Got it).
  // DATA-SAFETY INVARIANT (LEARNINGS UI-12 / GitHub #16): this only removes the
  // overlay DOM and sets a boolean flag — it never touches componentsData and
  // never clicks a card's Delete action. Nothing in onboarding/tour may delete user content.
  function exitTour(reason) {
    document.removeEventListener('keydown', onKeydown)
    window.removeEventListener('resize', queuePlace)
    window.removeEventListener('scroll', queuePlace, true)
    document.querySelectorAll('.tour-highlight-btn').forEach(el => el.classList.remove('tour-highlight-btn'))
    tourCard.remove()
    // "start == shown" is already written when the tour appears (#16); re-write defensively.
    // No location.reload() — the board is already rendered underneath.
    chrome.storage.local.set({ dashboardTourShown: true })
    if (window.GA4 && window.GA4.sendEvent) {
      window.GA4.sendEvent('dashboard_tour_dismissed', { step: '1', reason })
    }
  }

  function onKeydown(e) {
    if (e.key === 'Escape') exitTour('esc')
  }

  const arrow = document.createElement('span')
  arrow.className = 'dashboard-tour-arrow'
  tourCard.appendChild(arrow)
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'dashboard-tour-close'
  closeBtn.setAttribute('aria-label', 'Close tour')
  closeBtn.textContent = '✕'
  closeBtn.addEventListener('click', () => exitTour('close'))
  tourCard.appendChild(closeBtn)
  const title = document.createElement('p')
  title.className = 'dashboard-tour-title'
  title.textContent = 'Press this to update a card'
  tourCard.appendChild(title)
  const body = document.createElement('p')
  body.className = 'dashboard-tour-body'
  // Inline refresh SVG between text nodes (createElementNS, no innerHTML)
  body.appendChild(document.createTextNode('Cards are saved copies and do not update by themselves. Press '))
  const refreshWrapper = document.createElement('span')
  refreshWrapper.className = 'icon-circle-wrapper'
  const refreshSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  refreshSvg.setAttribute('width', '18')
  refreshSvg.setAttribute('height', '18')
  refreshSvg.setAttribute('viewBox', '0 0 1920 1920')
  refreshSvg.setAttribute('fill', '#f5f5f7')
  const rPath = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  rPath.setAttribute('d', 'M960 0v213.333c411.627 0 746.667 334.934 746.667 746.667S1371.627 1706.667 960 1706.667 213.333 1371.733 213.333 960c0-197.013 78.4-382.507 213.334-520.747v254.08H640V106.667H53.333V320h191.04C88.64 494.08 0 720.96 0 960c0 529.28 430.613 960 960 960s960-430.72 960-960S1489.387 0 960 0')
  rPath.setAttribute('fill-rule', 'evenodd')
  refreshSvg.appendChild(rPath)
  refreshWrapper.appendChild(refreshSvg)
  body.appendChild(refreshWrapper)
  body.appendChild(document.createTextNode(' here for this card, or Refresh All at the top for every card. Links inside a card open the original page.'))
  tourCard.appendChild(body)
  const btn = document.createElement('button')
  btn.className = 'dashboard-tour-btn'
  btn.textContent = 'Got it'
  btn.addEventListener('click', () => exitTour('got_it'))
  tourCard.appendChild(btn)

  document.querySelectorAll('.refresh-single-btn, #refresh-all-btn').forEach(el => el.classList.add('tour-highlight-btn'))
  document.body.appendChild(tourCard)
  placeTour()
  window.addEventListener('resize', queuePlace)
  window.addEventListener('scroll', queuePlace, true)
  document.addEventListener('keydown', onKeydown) // GitHub #21: Esc exits
  if (window.GA4 && window.GA4.sendEvent) window.GA4.sendEvent('dashboard_tour_started', {})
}

// ===== POST-FIRST-CAPTURE NUDGE: Ghost cards + site picker modal =====

function showAddCardModal(cardCount = 0) {
  if (document.getElementById('sb-add-card-modal')) return; // prevent double-open

  const overlay = document.createElement('div');
  overlay.id = 'sb-add-card-modal';
  overlay.style.cssText = `
    position: fixed; top: 0; left: 0; right: 0; bottom: 0;
    background: rgba(0,0,0,0.55);
    display: flex; align-items: center; justify-content: center;
    z-index: 9999; animation: fadeIn 0.2s ease;
  `;

  const sheet = document.createElement('div');
  sheet.style.cssText = `
    background: white; border-radius: 16px; padding: 32px;
    max-width: 520px; width: 90%; max-height: 85vh; overflow-y: auto;
    box-shadow: 0 20px 60px rgba(0,0,0,0.25); position: relative;
  `;

  // Close button
  const closeBtn = document.createElement('button');
  closeBtn.textContent = '×';
  closeBtn.style.cssText = `
    position: absolute; top: 14px; right: 18px;
    background: none; border: none; font-size: 22px; line-height: 1;
    color: #888; cursor: pointer; padding: 4px 8px; border-radius: 6px;
  `;
  closeBtn.addEventListener('click', () => {
    overlay.remove();
    if (window.GA4 && window.GA4.sendEvent) {
      window.GA4.sendEvent('add_card_modal_dismissed', { card_count: Math.min(cardCount, 10) });
    }
  });
  sheet.appendChild(closeBtn);

  // Title
  const title = document.createElement('h2');
  title.textContent = 'What will you track next?';
  title.style.cssText = 'font-size: 20px; font-weight: 700; color: #1a1a1a; margin: 0 0 6px 0; text-align: center;';
  sheet.appendChild(title);

  // Subtitle
  const sub = document.createElement('p');
  sub.textContent = 'Here are some popular sites you could try next.';
  sub.style.cssText = 'font-size: 18px; color: #666; margin: 0 0 24px 0; text-align: center;';
  sheet.appendChild(sub);

  // Category rows with favicon chips
  SUBSEQUENT_EMPTY_CATEGORIES.forEach(cat => {
    const row = document.createElement('div');
    row.style.cssText = 'display: flex; align-items: center; gap: 10px; margin-bottom: 14px;';

    const catLabel = document.createElement('span');
    catLabel.textContent = cat.label;
    catLabel.style.cssText = 'font-size: 16px; font-weight: 600; color: #999; width: 56px; flex-shrink: 0; text-transform: uppercase; letter-spacing: 0.04em;';
    row.appendChild(catLabel);

    const chips = document.createElement('div');
    chips.style.cssText = 'display: flex; gap: 10px; flex-wrap: wrap;';

    cat.domains.forEach(domain => {
      const chip = document.createElement('button');
      chip.title = domain;
      chip.style.cssText = `
        display: flex; flex-direction: column; align-items: center; gap: 4px;
        width: 84px; box-sizing: border-box; padding: 10px 8px;
        border: 1.5px solid #e5e7eb; border-radius: 10px;
        background: white; cursor: pointer; transition: border-color 0.12s, background 0.12s;
        font-family: inherit;
      `;
      chip.addEventListener('mouseenter', () => { chip.style.borderColor = '#667eea'; chip.style.background = 'rgba(102,126,234,0.05)'; });
      chip.addEventListener('mouseleave', () => { chip.style.borderColor = '#e5e7eb'; chip.style.background = 'white'; });

      const img = document.createElement('img');
      img.setAttribute('data-sb-favicon', 'https://www.google.com/s2/favicons?domain=' + domain + '&sz=48');
      img.width = 32; img.height = 32;
      img.alt = domain.replace(/\..*$/, '');
      img.addEventListener('error', function() { this.style.display = 'none'; });
      chip.appendChild(img);

      const chipLabel = document.createElement('span');
      chipLabel.textContent = domain.replace(/\..*$/, '');
      chipLabel.style.cssText = 'font-size: 15px; color: #555;';
      chip.appendChild(chipLabel);

      chip.addEventListener('click', () => {
        overlay.remove();
        if (window.GA4 && window.GA4.sendEvent) {
          window.GA4.sendEvent('add_card_modal_site_selected', { domain, card_count: Math.min(cardCount, 10) });
        }
        chrome.tabs.create({ url: DOMAIN_URL_OVERRIDES[domain] || 'https://' + domain }, (tab) => {
          chrome.storage.session.set({ pendingCaptureTabId: tab.id });
        });
      });

      chips.appendChild(chip);
    });

    row.appendChild(chips);
    sheet.appendChild(row);
  });

  overlay.appendChild(sheet);
  document.body.appendChild(overlay);
}

function renderGhostCards(grid, components) {
  if (components.length >= 3) return;
  const count = Math.min(2, 3 - components.length); // 1 card → 2 ghosts; 2 cards → 1 ghost
  for (let i = 0; i < count; i++) {
    const ghost = document.createElement('div');
    ghost.className = 'component-card ghost-card size-1x1';

    const inner = document.createElement('div');
    inner.className = 'ghost-card-inner';

    const plus = document.createElement('span');
    plus.className = 'ghost-plus';
    plus.textContent = '+';

    const label = document.createElement('span');
    label.className = 'ghost-label';
    label.textContent = 'Capture a site';

    inner.appendChild(plus);
    inner.appendChild(label);
    ghost.appendChild(inner);

    ghost.addEventListener('click', () => {
      if (window.GA4 && window.GA4.sendEvent) {
        window.GA4.sendEvent('ghost_card_clicked', { card_count: Math.min(components.length, 10) });
      }
      showAddCardModal(components.length);
    });

    grid.appendChild(ghost);
  }
}

function showDashboardTourCompletion(container) {
  // Remove all pulse highlights before clearing the tour card
  document.querySelectorAll('.tour-highlight-btn').forEach(el => el.classList.remove('tour-highlight-btn'));
  const tourCard = document.getElementById('sb-dashboard-tour');
  if (tourCard) tourCard.remove();
  // #31: the capture already got its celebration in-page ("You did it!"). The final tour
  // screen is a quiet close, not a second celebration — no confetti, no fanfare.
  const overlay = document.createElement('div');
  overlay.className = 'dashboard-tour-completion';
  const card = document.createElement('div');
  card.className = 'dashboard-tour-completion-card';
  const title = document.createElement('p');
  title.className = 'dashboard-tour-title';
  title.textContent = "That’s it.";
  card.appendChild(title);
  const body = document.createElement('p');
  body.className = 'dashboard-tour-body';
  body.textContent = 'Go capture what matters to you.';
  card.appendChild(body);
  const btn = document.createElement('button');
  btn.className = 'dashboard-tour-btn';
  btn.textContent = 'Done';
  btn.addEventListener('click', () => {
    location.reload(); // dashboardTourShown already written when the tour started
  });
  card.appendChild(btn);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
}

// ===== ONBOARDING: Category Picker + Pre-populated Cards =====

// First-run practice target (#31). One real, redirect-stable site — the new user experiences
// the actual product, not a chooser or a sandbox. BBC/NPR were dropped from first-run: their
// consent/redirect behaviour broke coach activation and made a messy first capture. The
// "Need practice?" pills in the info modal still offer BBC/NPR/Wikipedia for a second round.
const ONBOARDING_PRACTICE_URL = 'https://en.wikipedia.org/wiki/Main_Page';

// Still used by the info-modal "Need practice?" pills (see dashboard.html).
const ONBOARDING_PRACTICE_SITES = [
  { name: 'BBC News', url: 'https://www.bbc.co.uk/news', favicon: 'https://www.google.com/s2/favicons?sz=64&domain=bbc.co.uk', desc: 'Headlines & top stories' },
  { name: 'NPR', url: 'https://www.npr.org', favicon: 'https://www.google.com/s2/favicons?sz=64&domain=npr.org', desc: 'Public radio & news' },
  { name: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Main_Page', favicon: 'https://www.google.com/s2/favicons?sz=64&domain=wikipedia.org', desc: 'Free encyclopedia' }
];

function showCategoryPickerOverlay(container, { clearContainer = true, showCancel = false } = {}) {
  return new Promise((resolve) => {
    // Clear container and show full-screen overlay (skip when called from Inspire me)
    if (clearContainer) container.innerHTML = '';

    const overlay = document.createElement('div');
    overlay.id = 'category-picker-overlay';
    overlay.style.cssText = `
      position: fixed;
      top: 0; left: 0; right: 0; bottom: 0;
      background: rgba(0, 0, 0, 0.6);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 9999;
      animation: fadeIn 0.3s ease;
    `;

    const selected = new Set();

    overlay.innerHTML = `
      <div style="
        background: white;
        border-radius: 16px;
        padding: 40px;
        max-width: 600px;
        width: 90%;
        max-height: 85vh;
        overflow-y: auto;
        box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
      ">
        <h2 style="font-size: 24px; font-weight: 700; color: #1a1a1a; margin: 0 0 8px 0; text-align: center;">
          What do you want to track?
        </h2>
        <p style="font-size: 15px; color: #5f6368; margin: 0 0 28px 0; text-align: center;">
          Pick 1 or more categories. We'll set up starter cards for you.
        </p>

        <div id="category-tiles" style="
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 12px;
          margin-bottom: 28px;
        ">
          ${Object.entries(ONBOARDING_CATEGORIES).map(([key, cat]) => `
            <button data-category="${key}" style="
              display: flex;
              flex-direction: column;
              align-items: center;
              gap: 8px;
              padding: 20px 12px;
              border: 2px solid #e5e7eb;
              border-radius: 12px;
              background: white;
              cursor: pointer;
              transition: all 0.15s ease;
              font-family: inherit;
            ">
              <span style="font-size: 28px;">${cat.emoji}</span>
              <span style="font-size: 13px; font-weight: 500; color: #374151;">${cat.label}</span>
            </button>
          `).join('')}
        </div>

        <button id="category-submit" disabled style="
          width: 100%;
          padding: 14px;
          background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
          color: white;
          border: none;
          border-radius: 10px;
          font-size: 16px;
          font-weight: 600;
          cursor: pointer;
          opacity: 0.5;
          transition: opacity 0.2s ease;
          font-family: inherit;
        ">
          Get started
        </button>
        ${showCancel ? `<button id="category-cancel" style="
          width: 100%;
          padding: 10px;
          margin-top: 10px;
          background: none;
          color: #5f6368;
          border: none;
          border-radius: 10px;
          font-size: 14px;
          cursor: pointer;
          font-family: inherit;
        ">
          Cancel
        </button>` : ''}
      </div>
    `;

    document.body.appendChild(overlay);

    // Category tile toggle behavior
    overlay.querySelectorAll('[data-category]').forEach(tile => {
      tile.addEventListener('click', () => {
        const cat = tile.dataset.category;
        if (selected.has(cat)) {
          selected.delete(cat);
          tile.style.borderColor = '#e5e7eb';
          tile.style.background = 'white';
          tile.style.boxShadow = 'none';
        } else {
          selected.add(cat);
          tile.style.borderColor = '#667eea';
          tile.style.background = 'rgba(102, 126, 234, 0.06)';
          tile.style.boxShadow = '0 0 0 1px rgba(102, 126, 234, 0.3)';
        }
        const submitBtn = overlay.querySelector('#category-submit');
        submitBtn.disabled = selected.size === 0;
        submitBtn.style.opacity = selected.size > 0 ? '1' : '0.5';
      });
    });

    // Submit handler: create pre-populated cards
    overlay.querySelector('#category-submit').addEventListener('click', async () => {
      const submitBtn = overlay.querySelector('#category-submit');
      submitBtn.disabled = true;
      submitBtn.textContent = 'Setting up...';

      const now = new Date().toISOString();
      const syncBatch = {};
      let cardCount = 0;

      selected.forEach(catKey => {
        const cat = ONBOARDING_CATEGORIES[catKey];
        if (!cat) return;

        cat.cards.forEach(card => {
          const id = crypto.randomUUID();
          const syncKey = `comp-${id}`;
          syncBatch[syncKey] = {
            id,
            name: card.name,
            url: card.url,
            favicon: card.favicon,
            selector: card.selector,
            needsRefresh: true,
            isPrePopulated: true,
            last_refresh: now,
            created_at: now
          };
          cardCount++;
        });
      });

      // Save all pre-populated cards to sync storage
      await new Promise(resolve => chrome.storage.sync.set(syncBatch, resolve));
      await chrome.storage.local.set({ categoriesChosen: true });

      // GA4: Track category selection
      if (window.GA4 && window.GA4.sendEvent) {
        window.GA4.sendEvent('onboarding_category_selected', {
          categories: Array.from(selected).join(','),
          card_count: Math.min(cardCount, 10)
        }, getEngagementTime());
      }

      // Remove overlay
      overlay.remove();
      resolve();
    });

    // Cancel button (only shown when showCancel=true, i.e. Inspire me flow)
    const cancelBtn = overlay.querySelector('#category-cancel');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', () => {
        overlay.remove();
        resolve(null); // null = cancelled, no reload needed
      });
    }
  });
}

// Load and display components from hybrid storage (sync metadata + local data)
(async () => {
  try {
    // Step 1: Run migration if needed (old format → new format)
    await migrateStorageIfNeeded();
    
    // Step 2: Validate storage integrity
    const validation = await validateStorageFormat();
    if (!validation.valid) {
      console.error('⚠️ Storage validation failed:', validation.issues);
    }
    
    // Step 3: Load component metadata from sync storage
    const metadata = await loadComponentsFromSync();

    // GA4: Track welcome_viewed for first-time users
    const { hasSeenWelcome } = await chrome.storage.local.get('hasSeenWelcome');
    if (!hasSeenWelcome && window.GA4 && window.GA4.sendEvent) {
      window.GA4.sendEvent('welcome_viewed', {
        has_components: metadata.length > 0
      }, getEngagementTime());
      await chrome.storage.local.set({ hasSeenWelcome: true });
    }

    // ===== ONBOARDING: Playground capture cleanup + category picker =====
    const fromPlayground = new URLSearchParams(window.location.search).get('from') === 'playground';
    const allLocalData = await new Promise(resolve => chrome.storage.local.get(null, resolve));
    const playgroundKeys = Object.keys(allLocalData).filter(k => k.startsWith('playground-'));

    if (playgroundKeys.length > 0) {
      const container = document.getElementById('components-container');

      // GA4: Track reaching dashboard from playground
      if (fromPlayground && window.GA4 && window.GA4.sendEvent) {
        const { install_date } = await chrome.storage.local.get('install_date');
        const totalSec = install_date ? Math.round((Date.now() - parseInt(install_date)) / 1000) : 0;
        window.GA4.sendEvent('onboarding_dashboard_reached', {
          total_onboarding_sec: totalSec
        }, getEngagementTime());
      }

      // Briefly show the practice capture card (proof it worked)
      const pg = allLocalData[playgroundKeys[0]];
      container.innerHTML = `
        <div class="components-grid">
          <div class="component-card size-1x1" style="opacity: 1; transition: opacity 0.5s ease;">
            <div class="component-header">
              <div class="component-header-left">
                <img data-sb-favicon="${pg.favicon || ''}" class="component-favicon" width="16" height="16" alt="">
                <span class="component-title"></span>
              </div>
            </div>
            <div class="component-content">${pg.html_cache || '<p style="color:#999;padding:16px;">Practice capture content</p>'}</div>
          </div>
        </div>
      `;

      container.querySelector('.component-title').textContent = pg.name || 'Practice Capture';

      // Wait 2.5s, then fade out and clean up
      await new Promise(r => setTimeout(r, 2500));
      const practiceCard = container.querySelector('.component-card');
      if (practiceCard) practiceCard.style.opacity = '0';
      await new Promise(r => setTimeout(r, 500));

      // Delete all playground captures from storage.local
      await new Promise(resolve => chrome.storage.local.remove(playgroundKeys, resolve));

      // Mark onboarding as completed
      await chrome.storage.local.set({ onboardingCompleted: true });

      location.reload();
      return;
    }
    // Fallback: onboarding completed but no cards yet (user navigated away before capturing)
    // Guard: do NOT reload when dashboardTourShown=true — that's a valid empty state after tour completion.
    // Without this guard, the reload fires forever (onboardingCompleted=true + 0 sync cards = reload loop).
    if (allLocalData.onboardingCompleted && metadata.length === 0 && !allLocalData.dashboardTourShown) {
      location.reload();
      return;
    }
    // ===== END ONBOARDING =====

    // Step 4: Load component data from local storage
    const localResult = await new Promise(resolve => {
      chrome.storage.local.get(['componentsData'], resolve);
    });
    const localData = localResult.componentsData || {};

    const container = document.getElementById('components-container');

    // Step 5: Merge sync metadata with local HTML data by ID
  const components = metadata.map(meta => ({
    ...meta,
    ...localData[meta.id] // Add html_cache from local storage
  }));

  // issue #18: capture order is an explicit concept, not an accident of sync-key
  // enumeration (Chrome does not guarantee that order). Sort the "library" order by
  // created_at ascending so a newly captured card — which always carries the newest
  // created_at — is always the last tile in the All view, and stays there across
  // reloads and Refresh All. Legacy cards with no valid created_at keep their existing
  // relative order but sit before all timestamped cards, so the "newest is last"
  // guarantee holds with no exception. Stable via an original-index tiebreak.
  components
    .map((c, i) => [c, i])
    .sort(([a, ai], [b, bi]) => {
      const at = Date.parse(a.created_at); const bt = Date.parse(b.created_at);
      const ak = Number.isNaN(at) ? -Infinity : at;
      const bk = Number.isNaN(bt) ? -Infinity : bt;
      return (ak - bk) || (ai - bi);
    })
    .forEach(([c], i) => { components[i] = c; });

    // 📊 GA4: Track board opened/refreshed with intelligent detection
  const isReloadFromRefresh = sessionStorage.getItem('reloadFromRefresh');
  sessionStorage.removeItem('reloadFromRefresh'); // Clear flag immediately
  
  if (!isReloadFromRefresh) {
    // Detect navigation type using Performance API
    const navigationType = performance.getEntriesByType('navigation')[0]?.type;
    const sessionActive = sessionStorage.getItem('dashboard_session_active');
    
    const stats = await getBoardStats();
    
    // Fresh navigation (not reload) AND (new session OR explicit navigate)
    if (navigationType !== 'reload' && !sessionActive) {
      sendEvent('board_opened', {
        total_cards: stats.total,
        active_cards: stats.active
      }, getEngagementTime());
    } 
    // Manual reload (F5/Ctrl+R) - track separately
    else if (navigationType === 'reload') {
      sendEvent('board_refreshed', {
        total_cards: stats.total,
        active_cards: stats.active,
        refresh_method: 'manual_reload'
      }, getEngagementTime());
    }
    
    // Mark session as active (cleared on tab close)
    sessionStorage.setItem('dashboard_session_active', 'true');
  }
  
    // Inject CSS cleanup for whitespace compression
    injectCleanupCSS();

    // GA4: Track onboarding abandonment (dashboard loaded >24h after install, no onboarding)
    if (!allLocalData.onboardingCompleted && !allLocalData.onboardingAbandoned) {
      const { install_date } = await chrome.storage.local.get('install_date');
      if (install_date) {
        const hoursSinceInstall = (Date.now() - parseInt(install_date)) / 3600000;
        if (hoursSinceInstall > 24) {
          await chrome.storage.local.set({ onboardingAbandoned: true });
          if (window.GA4 && window.GA4.sendEvent) {
            window.GA4.sendEvent('onboarding_abandoned', {
              hours_since_install: Math.round(hoursSinceInstall)
            }, getEngagementTime());
          }
        }
      }
    }

    if (components.length === 0) {
      // Show empty state — first-time vs. returning user
      chrome.storage.local.get(['onboardingCompleted'], ({ onboardingCompleted }) => {
        if (onboardingCompleted) renderSubsequentEmptyState(container);
        else renderEmptyState(container);
      });
      return;
    }
  
    // Build grid
    container.innerHTML = '<div class="components-grid"></div>';
    const grid = container.querySelector('.components-grid');
    setupGridReorder(grid); // issue #17: drag-to-reorder within a board

    components.forEach((component, index) => {
      const card = document.createElement('div');
      
      // Add size class to card
      const cardSize = component.cardSize || '1x1';
      card.className = `component-card size-${cardSize}${component.refreshPaused ? ' paused' : ''}`;
      card.dataset.boardId = component.board || '';
      card.dataset.cardId = component.id;
      card.dataset.naturalIndex = index; // issue #17: stable "library" order for the All view
      card.setAttribute('draggable', 'true');
      card.addEventListener('dragstart', e => {
        e.dataTransfer.setData('cardId', component.id);
        e.dataTransfer.effectAllowed = 'move';
        card.style.opacity = '0.5';
      });
      card.addEventListener('dragend', () => { card.style.opacity = ''; });

      // Format timestamp with both absolute and relative time
      let timestampText = 'Never refreshed';
      if (component.last_refresh) {
        const lastUpdate = new Date(component.last_refresh);
        const now = new Date();
        const diffMs = now - lastUpdate;
        const diffMins = Math.floor(diffMs / 60000);
        const diffHours = Math.floor(diffMs / 3600000);
        const diffDays = Math.floor(diffMs / 86400000);
        
        // Format absolute time: "27 Nov 2025, 21:30"
        const day = lastUpdate.getDate();
        const month = lastUpdate.toLocaleString('en-GB', { month: 'short' });
        const year = lastUpdate.getFullYear();
        const hours = lastUpdate.getHours().toString().padStart(2, '0');
        const minutes = lastUpdate.getMinutes().toString().padStart(2, '0');
        const absoluteTime = `${day} ${month} ${year}, ${hours}:${minutes}`;
        
        // Format relative time
        let relativeTime = '';
        if (diffMins < 1) {
          relativeTime = 'just now';
        } else if (diffMins === 1) {
          relativeTime = '1 minute ago';
        } else if (diffMins < 60) {
          relativeTime = `${diffMins} minutes ago`;
        } else if (diffHours === 1) {
          relativeTime = '1 hour ago';
        } else if (diffHours < 24) {
          relativeTime = `${diffHours} hours ago`;
        } else if (diffDays === 1) {
          relativeTime = '1 day ago';
        } else if (diffDays < 7) {
          relativeTime = `${diffDays} days ago`;
        } else {
          relativeTime = 'over a week ago';
        }
        
        timestampText = `${absoluteTime} (${relativeTime})`;
      }
      
      // Extract domain from URL for compact display
      let displayDomain = 'unknown';
      try {
        const urlObj = new URL(component.url);
        displayDomain = urlObj.hostname.replace('www.', '');
      } catch (e) {
        displayDomain = 'unknown';
      }
      
      // Get just the relative time for compact view
      let relativeTime = 'not yet';
      if (component.last_refresh) {
        const lastUpdate = new Date(component.last_refresh);
        const now = new Date();
        const diffMs = now - lastUpdate;
        const diffMins = Math.floor(diffMs / 60000);
        const diffHours = Math.floor(diffMs / 3600000);
        const diffDays = Math.floor(diffMs / 86400000);
        
        if (diffMins < 1) {
          relativeTime = 'just now';
        } else if (diffMins === 1) {
          relativeTime = '1m ago';
        } else if (diffMins < 60) {
          relativeTime = `${diffMins}m ago`;
        } else if (diffHours === 1) {
          relativeTime = '1h ago';
        } else if (diffHours < 24) {
          relativeTime = `${diffHours}h ago`;
        } else if (diffDays === 1) {
          relativeTime = '1d ago';
        } else if (diffDays < 7) {
          relativeTime = `${diffDays}d ago`;
        } else {
          relativeTime = '1w+ ago';
        }
      }
      
      card.innerHTML = `
        <div class="card-header">
          <div class="card-header-meta">
            ${component.favicon ? `<img data-sb-favicon="${component.favicon}" alt="" style="width: 24px; height: 24px; flex-shrink: 0;" />` : ''}
            <span class="editable-title" title="Click to edit label"></span>
            ${component.isPrePopulated ? '<span class="template-badge">Template</span>' : ''}
          </div>
          <div class="card-header-actions">
            <button class="refresh-single-btn iconBtn" type="button" title="Refresh this card" aria-label="Refresh this card">
              <svg width="18" height="18" viewBox="0 0 1920 1920" fill="currentColor" xmlns="http://www.w3.org/2000/svg"><path d="M960 0v213.333c411.627 0 746.667 334.934 746.667 746.667S1371.627 1706.667 960 1706.667 213.333 1371.733 213.333 960c0-197.013 78.4-382.507 213.334-520.747v254.08H640V106.667H53.333V320h191.04C88.64 494.08 0 720.96 0 960c0 529.28 430.613 960 960 960s960-430.72 960-960S1489.387 0 960 0" fill-rule="evenodd"/></svg>
            </button>
            <div class="card-menu-wrap">
              <button class="card-menu-btn iconBtn" type="button" title="Card options" aria-label="Card options" aria-controls="card-menu-${component.id}" aria-expanded="false">
                <svg width="16" height="16" viewBox="0 0 15 15" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M3.625 7.5C3.625 8.12132 3.12132 8.625 2.5 8.625C1.87868 8.625 1.375 8.12132 1.375 7.5C1.375 6.87868 1.87868 6.375 2.5 6.375C3.12132 6.375 3.625 6.87868 3.625 7.5ZM8.625 7.5C8.625 8.12132 8.12132 8.625 7.5 8.625C6.87868 8.625 6.375 8.12132 6.375 7.5C6.375 6.87868 6.87868 6.375 7.5 6.375C8.12132 6.375 8.625 6.87868 8.625 7.5ZM13.625 7.5C13.625 8.12132 13.1213 8.625 12.5 8.625C11.8787 8.625 11.375 8.12132 11.375 7.5C11.375 6.87868 11.8787 6.375 12.5 6.375C13.1213 6.375 13.625 6.87868 13.625 7.5Z" fill="currentColor"/></svg>
              </button>
              <div class="card-menu" id="card-menu-${component.id}" role="group" aria-label="Card options" hidden>
                <div class="card-menu-label" id="list-format-label-${component.id}">List format</div>
                <div class="card-menu-seg card-menu-seg-format" role="radiogroup" aria-labelledby="list-format-label-${component.id}">
                  ${['off', 'bullets', 'numbered'].map(f => `<button type="button" role="radio" data-format="${f}" tabindex="${normalisedListFormat(component) === f ? 0 : -1}" aria-checked="${normalisedListFormat(component) === f}">${f[0].toUpperCase() + f.slice(1)}</button>`).join('')}
                </div>
                <div class="card-menu-hint" hidden>No list found in this card</div>
                <div class="card-menu-label" id="card-size-label-${component.id}">Card size</div>
                <div class="card-menu-seg card-menu-seg-size" role="radiogroup" aria-labelledby="card-size-label-${component.id}">
                  ${cardSizes().map(s =>`<button type="button" role="radio" data-size="${s}" tabindex="${normalisedCardSize(component) === s ? 0 : -1}" aria-checked="${normalisedCardSize(component) === s}">${cardSizeIcon(s)}${s.replace('x', '×')}</button>`).join('')}
                </div>
                <div class="card-menu-actions">
                  <button type="button" class="card-menu-action card-menu-pause">${component.refreshPaused ? 'Resume refresh' : 'Pause refresh'}</button>
                  <button type="button" class="card-menu-action card-menu-delete">Delete card</button>
                </div>
                <div class="card-menu-url" hidden>URL: <a target="_blank" rel="noopener noreferrer"></a></div>
                <button type="button" class="card-menu-meta card-menu-info${component.lastOutcome === 'failed' ? ' failed' : ''}">${cardStatusText(component, relativeTime)} ›</button>
              </div>
            </div>
          </div>
        </div>
        ${component.lastOutcome === 'failed' ? buildErrorBannerHTML(component, component.lastErrorCode) : ''}
        ${window.ExclusionStorage.exclusionsAreUnknown(component) ? `
          <div class="card-exclusions-note" style="padding: 6px 12px; font-size: 12px; color: inherit; opacity: 0.75;">
            Your exclusions for this card are saved on another device. Re-exclude here if hidden content reappears.
          </div>
        ` : ''}
        <div class="component-content">
          ${cleanupDuplicates(component.html_cache) || '<div class="card-empty-placeholder"><div style="font-size: 18px; margin-bottom: 8px;">📭</div><div style="font-weight: 600; margin-bottom: 4px;">No content yet</div><div style="font-size: 13px;">Click "Refresh All" to fetch latest content</div>' + (component.lastOutcome !== 'failed' && shouldOfferRecapture(component) ? RECAPTURE_BUTTON_HTML : '') + '</div>'}
        </div>
        <button type="button" class="card-top-btn" title="Back to top" aria-label="Back to top" hidden>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 13.5V3M3.5 7.5 8 3l4.5 4.5"/></svg>
        </button>
      `;

      card.querySelector('.editable-title').textContent = component.customLabel || component.name || 'Unnamed';

      // Fix relative URLs to absolute
      const contentDiv = card.querySelector('.component-content');
      finishCardContent(card, component); // fixRelativeUrls + cursor styles + #103 list format
      wireCardTopButton(card);
      if (contentDiv && component.url) {
        // GA4: Track component clicks (when user clicks card content to visit source)
        contentDiv.addEventListener('click', (e) => {
          // Only track if clicking a link or the content itself (not buttons)
          if (e.target.closest('a') || e.target === contentDiv || contentDiv.contains(e.target)) {
            const cardAgeDays = window.GA4.ageBandFromDays(Math.floor((Date.now() - new Date(component.created_at || component.last_refresh || Date.now()).getTime()) / (1000 * 60 * 60 * 24)));
            sendEvent('component_clicked', {
              url_domain: new URL(component.url).hostname,
              card_age_days: cardAgeDays
            }, getEngagementTime());
          }
        });
      }
      
      // Pause/Resume functionality
      // #148: lives in the card's ⋯ menu; the plum header tint is the on-card paused cue
      const pauseBtn = card.querySelector('.card-menu-pause');
      pauseBtn.addEventListener('click', async () => {
        // Toggle pause state
        component.refreshPaused = !component.refreshPaused;

        pauseBtn.textContent = component.refreshPaused ? 'Resume refresh' : 'Pause refresh';
        closeAllCardMenus();

        // Update card opacity
        if (component.refreshPaused) {
          card.classList.add('paused');
        } else {
          card.classList.remove('paused');
        }
        applyViewControls(); // issue #76: live pause toggle must respect an active active/paused filter
        card.querySelector('.card-menu-btn').focus(); // after applyViewControls: a re-sort moves the card in the DOM and drops focus

        // Save to sync storage
        chrome.storage.sync.get(`comp-${component.id}`, (result) => {
          const compData = result[`comp-${component.id}`];
          if (compData) {
            compData.refreshPaused = component.refreshPaused;
            chrome.storage.sync.set({ [`comp-${component.id}`]: compData });
          }
        });
        
        // Show toast notification
        showStyledToast(
          component.refreshPaused ? 'Paused' : 'Resumed',
          component.refreshPaused 
            ? `"${component.customLabel || component.name}" won't refresh` 
            : `"${component.customLabel || component.name}" will refresh`,
          component.refreshPaused ? 'info' : 'success'
        );
      });

      // Refresh single card functionality
      const refreshSingleBtn = card.querySelector('.refresh-single-btn');
      if (refreshSingleBtn) {
        refreshSingleBtn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const displayName = component.customLabel || component.name;

          // Disable button + show spinning animation
          refreshSingleBtn.disabled = true;
          refreshSingleBtn.classList.add('spinning');

          const isRetry = refreshSingleBtn.dataset.retry === '1';
          delete refreshSingleBtn.dataset.retry;
          const previousCode = component.lastOutcome === 'failed' ? component.lastErrorCode : null; // #226: read before this refresh overwrites it
          // #226: the banner's "Fetch latest" has its own one-shot flag (not `retry`, which also feeds the marker below)
          const isFetchLatest = refreshSingleBtn.dataset.fetchLatest === '1';
          delete refreshSingleBtn.dataset.fetchLatest;

          try {
            const result = await refreshComponent(component, { fetchLatest: isFetchLatest });

            // Shared safe apply path — same helper refreshAll() uses. Enforces
            // "a failed refresh never overwrites last-known-good html_cache".
            const { syncEntry, localEntry, committed } = applyRefreshResult(component, result);

            // Mirror persisted state into the in-memory component
            component.html_cache = localEntry.html_cache;
            component.last_refresh = localEntry.last_refresh;
            if (localEntry.rawCaptureLength) component.rawCaptureLength = localEntry.rawCaptureLength;
            component.lastAttemptAt = syncEntry.lastAttemptAt;
            component.lastSuccessAt = syncEntry.lastSuccessAt;
            component.lastOutcome = syncEntry.lastOutcome;
            component.lastErrorCode = syncEntry.lastErrorCode;
            component.lastErrorAt = syncEntry.lastErrorAt;
            if (result.requiresActiveFocus) component.requiresActiveFocus = true;

            const attemptTimestamp = syncEntry.lastAttemptAt;
            const errorCode = syncEntry.lastErrorCode;

            // #226: Fetch latest is consumed whatever its outcome; only the card's own banner Retry can arm step 2
            if (isFetchLatest) shrunkRetryIds.delete(component.id);
            updateShrunkMarker(component, { fromBannerRetry: isRetry, previousCode });
            // (before the write below: a storage error must not leave a stale marker behind)

            // Persist — one write path for every outcome (#116): only refresh-owned fields are
            // written, onto freshly-read records, so nothing else on the card is disturbed. Then
            // adopt what is now stored so this card's in-memory state can't write stale fields back.
            const persisted = await persistRefreshOutcomes([{ component, result }]);
            const storedNow = persisted.get(component.id);
            if (storedNow) Object.assign(component, storedNow);

            if (committed) {
              // ---- SUCCESS UI ----
              const contentDiv = card.querySelector('.component-content');
              contentDiv.innerHTML = cleanupDuplicates(result.html_cache);
              finishCardContent(card, component);

              // Clear error state if present
              const errorBanner = card.querySelector('.card-error-banner');
              if (errorBanner) errorBanner.remove();

              setCardMenuStatus(card, 'Last refresh: just now', false);

              showToast(`"${displayName}" refreshed`);
            } else if (!result.success) {
              // ---- FAILURE UI ---- (refreshComponent said failure; content-loss lands here too)
              trackRefreshFailure(component, result, isRetry || isFetchLatest); // Fetch latest is a user retry: same existing param, no new event

              // 1. Menu status line shows when the last attempt failed
              setCardMenuStatus(card, `Last attempt failed ${formatRelativeTime(attemptTimestamp)}`, true);

              // 2. Add error banner if not already present
              const cardHeader = card.querySelector('.card-header');
              let existingBanner = card.querySelector('.card-error-banner');
              // #226: the content_shrunk ladder changes the banner's buttons (Open site out, Fetch latest in), so a banner
              // that is entering, leaving or moving within the ladder is rebuilt instead of relabelled
              let restoreBannerFocus = false;
              if (existingBanner && (shrunkLadderStep(component, errorCode) !== 0 || !existingBanner.querySelector('.error-open-btn'))) {
                restoreBannerFocus = existingBanner.contains(document.activeElement); // the relabel path kept keyboard focus; so does the rebuild
                existingBanner.remove();
                existingBanner = null;
              }
              if (!existingBanner && cardHeader) {
                // Insert after card header
                cardHeader.insertAdjacentHTML('afterend', buildErrorBannerHTML(component, errorCode));
                const errorBanner = cardHeader.nextElementSibling;

                // Wire up retry button
                const retryBtn = errorBanner.querySelector('.error-retry-btn');
                retryBtn.addEventListener('click', (e) => {
                  e.stopPropagation();
                  if (refreshSingleBtn.disabled) return; // a click on a disabled button does nothing, so its one-shot flag would be left set for the NEXT refresh (#226)
                  refreshSingleBtn.dataset.retry = '1';
                  refreshSingleBtn.click();
                });
                const fetchBtn = errorBanner.querySelector('.error-fetch-btn');
                if (fetchBtn) {
                  fetchBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (refreshSingleBtn.disabled) return; // same: never leave the waiver flag set for a later ordinary refresh
                    refreshSingleBtn.dataset.fetchLatest = '1';
                    refreshSingleBtn.click();
                  });
                }
                wireRecaptureButtons(errorBanner, component);
                if (restoreBannerFocus) retryBtn.focus();
              } else if (existingBanner) {
                // Banner already up from a prior failure — refresh its label so a new
                // failure category (e.g. content_lost) isn't hidden behind a stale message.
                const label = existingBanner.querySelector('.error-message strong');
                if (label) label.textContent = getErrorLabel(errorCode, component);
                const existingRecapture = existingBanner.querySelector('.error-recapture-btn');
                if (shouldOfferRecapture(component) && !existingRecapture) {
                  existingBanner.querySelector('.error-actions')?.insertAdjacentHTML('beforeend', RECAPTURE_BUTTON_HTML);
                  wireRecaptureButtons(existingBanner, component);
                } else if (!shouldOfferRecapture(component) && existingRecapture) {
                  existingRecapture.remove();
                }
                existingBanner.classList.toggle('has-recapture', shouldOfferRecapture(component));
              }

              // Improved toast with error details (4-second auto-dismiss, non-actionable)
              const toastId = `refresh-fail-${component.id}`;
              // Remove existing toast for this card to prevent stacking
              const existingToast = document.querySelector(`[data-toast-id="${toastId}"]`);
              if (existingToast) existingToast.remove();

              showToast(`"${displayName}" didn't refresh`, `${getErrorLabel(errorCode)}. See the card to retry.`, 'warning', 4000, toastId);
            } else {
              // ---- INVARIANT ANOMALY ---- (result.success === true but html too thin to commit)
              // applyRefreshResult() already console.error'd. Keep old content, no fabricated
              // failure telemetry, no scary banner — lastOutcome stayed 'success'.
              showToast(`"${displayName}" couldn't be updated`);
            }
          } catch (err) {
            console.error('Single card refresh error:', err);
            showToast(`"${displayName}" refresh error`);
          } finally {
            if (isFetchLatest) shrunkRetryIds.delete(component.id); // #226: consumed whatever the outcome, a throw included
            refreshSingleBtn.disabled = false;
            refreshSingleBtn.classList.remove('spinning');
          }
        });
      }

      // Error banner retry button
      const errorRetryBtn = card.querySelector('.error-retry-btn');
      if (errorRetryBtn) {
        errorRetryBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          // Trigger single card refresh by simulating click on refresh button
          const refreshBtn = card.querySelector('.refresh-single-btn');
          if (refreshBtn && !refreshBtn.disabled) {
            refreshBtn.dataset.retry = '1';
            refreshBtn.click();
          }
        });
      }
      // #226: a banner built at first render never shows Fetch latest (the marker is empty after a load), but wire it anyway so a
      // later render without a reload cannot leave a dead button
      const errorFetchBtn = card.querySelector('.error-fetch-btn');
      if (errorFetchBtn) {
        errorFetchBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const refreshBtn = card.querySelector('.refresh-single-btn');
          if (refreshBtn && !refreshBtn.disabled) {
            refreshBtn.dataset.fetchLatest = '1';
            refreshBtn.click();
          }
        });
      }

      wireRecaptureButtons(card, component); // #52

      // Delete functionality
      const deleteBtn = card.querySelector('.card-menu-delete');
      deleteBtn.addEventListener('click', () => {
        // DATA-SAFETY INVARIANT (dev plan 16 / GitHub #16): deletion may only originate
        // from a real user delete action and must pass confirm(). No programmatic caller
        // (tour, onboarding, load, refresh, migration) may reach this branch.
        closeAllCardMenus();
        const shouldDelete = confirm(`Delete "${component.customLabel || component.name}"? This cannot be undone.`);
        if (!shouldDelete) card.querySelector('.card-menu-btn').focus();
        if (shouldDelete) {
          shrunkRetryIds.delete(component.id); // #226
          // GA4: Track component deletion
          const cardAgeDays = window.GA4.ageBandFromDays(Math.floor((Date.now() - new Date(component.created_at || component.last_refresh || Date.now()).getTime()) / (1000 * 60 * 60 * 24)));
          sendEvent('component_deleted', {
            url_domain: new URL(component.url).hostname,
            card_age_days: cardAgeDays,
            source: 'user'
          }, getEngagementTime());
          
          // Remove from in-memory array FIRST so subsequent deletes work correctly
          const componentId = component.id;
          const updated = components.filter(c => c.id !== componentId);
          
          // Update the components array in place for subsequent deletes
          components.length = 0;
          components.push(...updated);
          
          // Delete from sync storage (remove the component's key)
          chrome.storage.sync.remove(`comp-${componentId}`);

          // issue #17: drop the deleted id from every per-board order list
          // (components[] is already mutated above, so saveCardOrder's live-id prune covers it too)
          {
            const nextOrder = {};
            for (const k of Object.keys(cardOrderCache)) {
              const list = cardOrderCache[k].filter(id => id !== componentId);
              if (list.length) nextOrder[k] = list;
            }
            saveCardOrder(nextOrder);
          }

          // Update local storage (remove HTML data)
          chrome.storage.local.get(['componentsData'], (result) => {
            const localData = result.componentsData || {};
            delete localData[componentId];
            chrome.storage.local.set({ componentsData: localData });
          });
          
          // Remove card from DOM
          card.remove();

          // #154: the "Capture a site" count depends on the card count, so re-derive it here
          // (0 cards → the empty state below replaces them; filterCardsToBoard hides them off the All tab)
          grid.querySelectorAll('.ghost-card').forEach(g => g.remove());
          if (components.length > 0) renderGhostCards(grid, components);

          // Update board tab counts and per-board empty state
          filterCardsToBoard(activeBoard);
          loadBoards().then(boards => renderTabTray(boards, allComponents));

          // Show empty state — check tour completion first
          if (updated.length === 0) {
            chrome.storage.local.get(['onboardingCompleted', 'dashboardTourShown'], ({ onboardingCompleted, dashboardTourShown }) => {
              if (onboardingCompleted && !dashboardTourShown) {
                // Write dashboardTourShown BEFORE showing completion — prevents reload race
                // where a spurious reload between delete and "Let's go →" finds
                // dashboardTourShown=false and restarts the tour at step 1.
                chrome.storage.local.set({ dashboardTourShown: true }, () => {
                  showDashboardTourCompletion(container);
                });
              } else if (onboardingCompleted) {
                renderSubsequentEmptyState(container);
              } else {
                renderEmptyState(container);
              }
            });
          }
        }
      });
      
      // Editable title functionality
      const titleElement = card.querySelector('.editable-title');
      titleElement.addEventListener('click', () => {
        const currentLabel = component.customLabel || component.name || 'Unnamed Component';
        const input = document.createElement('input');
        input.type = 'text';
        input.value = currentLabel;
        input.style.cssText = 'width: 100%; font-size: inherit; font-weight: inherit; padding: 2px 4px; border: 2px solid #007bff; border-radius: 4px;';
        
        // Replace title with input
        titleElement.replaceWith(input);
        input.focus();
        input.select();
        
        let saved = false; // Flag to prevent double-save
        
        const saveLabel = () => {
          // Guard: prevent double-execution (Enter key + blur event)
          if (saved) return;
          saved = true;
          
          const newLabel = input.value.trim();
          
          // Restore title element
          input.replaceWith(titleElement);

          if (newLabel && newLabel !== currentLabel) {
            // Update component in array
            component.customLabel = newLabel;
            titleElement.textContent = newLabel;
            
            // Save metadata to sync storage (update only this component)
            chrome.storage.sync.get(`comp-${component.id}`, (result) => {
              const compData = result[`comp-${component.id}`];
              if (compData) {
                compData.customLabel = newLabel;
                chrome.storage.sync.set({ [`comp-${component.id}`]: compData });
              } else {
                console.warn('⚠️ Component not found in sync storage:', component.id);
              }
            });
          }
        };
        
        // Save on Enter key
        input.addEventListener('keypress', (e) => {
          if (e.key === 'Enter') {
            saveLabel();
          }
        });
        
        // Save on blur (click away)
        input.addEventListener('blur', saveLabel);
      });
      
      // Hover effect to show it's clickable — handled by the
      // `.card-header .editable-title:hover` CSS rule (themed, dark-mode safe).

      // Menu status line click handler (opens info modal — same modal the clock used to open)
      wireCardMenu(card, component);
      const clockBtn = card.querySelector('.card-menu-info');
      if (clockBtn) {
        clockBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          closeAllCardMenus();

          // Compute fresh at click time — component.last_refresh is updated in memory
          // after each single-card refresh, so this always shows the current value.
          let currentTimestampText = 'Never refreshed';
          if (component.last_refresh) {
            const lu = new Date(component.last_refresh);
            const now = new Date();
            const diffMs = now - lu;
            const diffMins = Math.floor(diffMs / 60000);
            const diffHours = Math.floor(diffMs / 3600000);
            const diffDays = Math.floor(diffMs / 86400000);
            const abs = `${lu.getDate()} ${lu.toLocaleString('en-GB', { month: 'short' })} ${lu.getFullYear()}, ${lu.getHours().toString().padStart(2,'0')}:${lu.getMinutes().toString().padStart(2,'0')}`;
            let rel = diffMins < 1 ? 'just now' : diffMins === 1 ? '1 minute ago' : diffMins < 60 ? `${diffMins} minutes ago` : diffHours === 1 ? '1 hour ago' : diffHours < 24 ? `${diffHours} hours ago` : diffDays === 1 ? '1 day ago' : diffDays < 7 ? `${diffDays} days ago` : 'over a week ago';
            currentTimestampText = `${abs} (${rel})`;
          }
          
          // Create custom modal with clickable URL
          const modal = document.createElement('div');
          modal.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            bottom: 0;
            background: rgba(0, 0, 0, 0.5);
            display: flex;
            justify-content: center;
            align-items: center;
            z-index: 10000;
          `;
          
          const modalContent = document.createElement('div');
          modalContent.style.cssText = `
            background: var(--surface-card);
            color: var(--text-primary);
            border: 1px solid var(--border-subtle);
            padding: 20px;
            border-radius: 8px;
            max-width: 500px;
            width: 90%;
          `;
          
          modalContent.innerHTML = `
            <div style="margin-bottom: 16px;">
              <div style="font-weight: 600; margin-bottom: 8px;">Full URL:</div>
              <a href="${component.url || '#'}" 
                 target="_blank" 
                 rel="noopener noreferrer"
                 title="${component.url || 'No URL'}"
                 style="color: var(--link-chrome); text-decoration: none; display: block; padding: 8px; background: var(--accent-tint); border-radius: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                ${component.url || 'No URL'}
              </a>
            </div>
            <div style="margin-bottom: 20px;">
              <div style="font-weight: 600; margin-bottom: 4px;">Last updated:</div>
              <div style="color: var(--text-muted);">${currentTimestampText}</div>
            </div>
            <button id="closeInfoModal" style="width: 100%; padding: 10px; background: var(--accent-strong); color: var(--accent-text); border: none; border-radius: 4px; cursor: pointer; font-size: 14px;">
              OK
            </button>
          `;
          
          modal.appendChild(modalContent);
          document.body.appendChild(modal);
          
          // Close modal handlers
          const closeBtn = modal.querySelector('#closeInfoModal');
          closeBtn.addEventListener('click', () => modal.remove());
          modal.addEventListener('click', (e) => {
            if (e.target === modal) modal.remove();
          });
        });
      }

      grid.appendChild(card);
    });

    // Boards: store live reference and render tab tray, then restore active board from sessionStorage
    allComponents = components;
    Promise.all([loadBoards(), loadCardOrder()]).then(async ([boards, cardOrder]) => {
      cardOrderCache = cardOrder; // issue #17: seed before any filterCardsToBoard() → reorderGridDom()
      renderTabTray(boards, allComponents);
      let restored = false;
      try {
        const savedBoard = sessionStorage.getItem('sb_activeBoard');
        if (savedBoard && savedBoard !== 'all' && boards.find(b => b.id === savedBoard)) {
          setActiveBoard(savedBoard);
          restored = true;
        }
      } catch(e) { /* sessionStorage unavailable */ }
      // issue #17: when the active view is All, setActiveBoard() isn't called — apply the
      // master order on first paint so a saved All arrangement shows immediately.
      if (!restored) reorderGridDom(grid, 'all');
      applyViewControls(); // issue #76: apply stored sort/filter on first paint too

      // #19: "View on SpotBoard" handoff — scroll to + briefly glow the just-captured card.
      try {
        const { pendingHighlightCard } = await chrome.storage.session.get('pendingHighlightCard');
        await chrome.storage.session.remove('pendingHighlightCard'); // consume once, no retries
        if (pendingHighlightCard && pendingHighlightCard.id
            && Date.now() - (pendingHighlightCard.ts || 0) < 60000) {
          // filterCardsToBoard only hides off-board cards (display:none), never removes them —
          // so this finds the card whatever view is active. A stale/deleted id → no match → no-op.
          const target = grid.querySelector(
            `.component-card[data-card-id="${CSS.escape(pendingHighlightCard.id)}"]`);
          if (target) {
            // a fresh capture is unassigned → make it visible before we scroll to it
            setActiveBoard('all');
            await new Promise(r => requestAnimationFrame(r)); // let the view switch settle
            const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
            target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' });
            // Start the glow only once the scroll has settled — otherwise a long smooth
            // scroll eats most of the 1.5s animation while the card is still off-screen.
            if (!reduce) {
              let lastY = window.scrollY, stable = 0;
              const t0 = performance.now();
              while (performance.now() - t0 < 1500) {
                await new Promise(r => requestAnimationFrame(r));
                const y = window.scrollY;
                if (Math.abs(y - lastY) < 1) { if (++stable >= 3) break; } else { stable = 0; }
                lastY = y;
              }
            }
            target.classList.add('sb-just-captured');
            setTimeout(() => target.classList.remove('sb-just-captured'), 5000); // match the 5s glow
          }
        }
      } catch (e) {
        console.warn('highlight-new-card failed:', e);
      }
    });

    // Post-first-capture nudge: ghost cards fill empty grid slots up to 3 total
    renderGhostCards(grid, components);

    // Dashboard tour: show after onboarding if not yet seen
    chrome.storage.local.get(['onboardingCompleted', 'dashboardTourShown', 'hasExistingCards'], ({ onboardingCompleted, dashboardTourShown, hasExistingCards }) => {
      if (hasExistingCards && !dashboardTourShown) {
        // Legacy state fallback: v1.3.4 upgraders have hasExistingCards but no dashboardTourShown
        chrome.storage.local.set({ dashboardTourShown: true });
        return;
      }
      if (onboardingCompleted && !dashboardTourShown && components.length > 0) {
        // #183: shown (and flagged) only once this tab is actually visible.
        showDashboardTourWhenVisible();
      }
    });

    // Issue #12: if the last Refresh All had failures, its toast was deferred to here so
    // the successfully-refreshed cards could render without waiting out a 10s delay.
    // Re-show it now, layered over the fresh board. Single source of truth: this hook,
    // not a pre-reload toast.
    try {
      const { pendingRefreshFailureToast } = await chrome.storage.session.get('pendingRefreshFailureToast');
      await chrome.storage.session.remove('pendingRefreshFailureToast');
      // #164: entries need a card id so "Retry failed cards" can target them (a stash written
      // by a pre-#164 build has none — drop it rather than offer a button that can't retry).
      const restoredFailures = pendingRefreshFailureToast && Array.isArray(pendingRefreshFailureToast.failed)
        ? pendingRefreshFailureToast.failed.filter(f => f && f.id)
        : [];
      if (restoredFailures.length
          && Date.now() - (pendingRefreshFailureToast.ts || 0) < 60000
          && typeof showRefreshFailureToast === 'function') {
        showRefreshFailureToast(restoredFailures, pendingRefreshFailureToast.successCount);
      }
    } catch (e) {
      console.warn('Pending refresh-failure toast restore failed:', e);
    }

  } catch (error) {
    console.error('❌ Error loading components:', error);
    container.innerHTML = `
      <div class="empty-state">
        <h2>Error loading components</h2>
        <p>Please refresh the page. If the issue persists, check the console for details.</p>
      </div>
    `;
  }
})(); // Close async IIFE

// ── #103: per-card list format + card options menu ──────────────────────────
function normalisedListFormat(component) {
  return window.ListFormat.normaliseListFormat(component && component.listFormat)
}

// A function, not a top-level const: the render IIFE above runs before a const down here would be initialised
function cardSizes() {
  return ['1x1', '2x1', '1x2', '2x2']
}

function normalisedCardSize(component) {
  return cardSizes().includes(component && component.cardSize) ? component.cardSize : '1x1'
}

// 2×2 grid picture of a size (filled squares = the space the card takes). Decorative: the button's text names it.
function cardSizeIcon(size) {
  const filled = { '1x1': [0], '2x1': [0, 1], '1x2': [0, 2], '2x2': [0, 1, 2, 3] }[size]
  const squares = [[1, 1], [11, 1], [1, 11], [11, 11]].map(([x, y], i) =>
    `<rect x="${x}" y="${y}" width="8" height="8" rx="1" fill="${filled.includes(i) ? '#667eea' : '#e0e0e0'}" stroke="${filled.includes(i) ? '#5a6fd8' : '#b0b0b0'}" stroke-width="0.5"/>`)
  return `<svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true">${squares.join('')}</svg>`
}

function cardStatusText(component, relativeTime) {
  return component.lastOutcome === 'failed'
    ? `Last attempt failed ${component.lastErrorAt ? formatRelativeTime(component.lastErrorAt) : relativeTime}`
    : `Last refresh: ${relativeTime}`
}

function setCardMenuStatus(card, text, failed) {
  const meta = card.querySelector('.card-menu-info')
  if (!meta) return
  meta.textContent = text + ' ›'
  meta.classList.toggle('failed', failed)
}

// The ONE step that turns a card's freshly injected html_cache into what the user sees.
// Every route that writes .component-content must call this afterwards, so all refresh tiers
// (and re-capture, and a format change) render identically. html_cache itself is never touched.
function finishCardContent(card, component) {
  const contentDiv = card.querySelector('.component-content')
  if (!contentDiv) return
  if (component.url) {
    fixRelativeUrls(contentDiv, component.url)
    removeCursorStyles(contentDiv) // Force remove all cursor styles
  }
  // Read "is there a list to format?" BEFORE formatting: a formatted card has no runs left.
  const listable = !contentDiv.querySelector('.card-empty-placeholder') && window.ListFormat.hasListableItems(contentDiv)
  card.dataset.listable = listable ? '1' : '0'
  if (listable) window.ListFormat.applyListFormat(contentDiv, component.listFormat)
  const hint = card.querySelector('.card-menu-hint')
  if (hint) hint.hidden = listable
  card.querySelectorAll('.card-menu-seg-format [role="radio"]').forEach(b => { b.disabled = !listable })
  syncCardTopButton(card) // #251: new content may have moved or clamped the scroll position
}

// #251: back-to-top button. Appears once the content is more than 24px down, then stays until it is
// really back at the top. Derived from scrollTop every time; nothing is stored.
function syncCardTopButton(card) {
  const content = card.querySelector('.component-content')
  const btn = card.querySelector('.card-top-btn')
  if (!content || !btn) return
  const show = content.scrollTop >= (btn.hidden ? 25 : 1)
  // Hiding a focused button would drop keyboard focus to the page; ⋯ sits just before the content in Tab order
  if (!show && document.activeElement === btn) card.querySelector('.card-menu-btn')?.focus({ preventScroll: true })
  btn.hidden = !show
  content.classList.toggle('has-top-btn', show)
  if (!show) return
  btn.style.right = `${content.offsetWidth - content.clientWidth + 8}px`
  btn.style.bottom = `${content.offsetHeight - content.clientHeight + 10}px`
}

// Chrome resets a card's scroll position when it is hidden or moved in the grid, with no scroll event
function syncAllCardTopButtons(grid) {
  grid.querySelectorAll('.component-card[data-card-id]').forEach(syncCardTopButton)
}

function wireCardTopButton(card) {
  const content = card.querySelector('.component-content')
  const btn = card.querySelector('.card-top-btn')
  if (!content || !btn) return
  content.addEventListener('scroll', () => syncCardTopButton(card), { passive: true })
  btn.addEventListener('click', () => {
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches
    content.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' })
  })
}

// Read-then-spread write (CLAUDE.md: never a partial write). 'off' removes the field so
// unformatted cards carry no extra bytes.
async function updateCardListFormat(componentId, format) {
  return new Promise((resolve) => {
    chrome.storage.sync.get([`comp-${componentId}`], (result) => {
      const stored = result[`comp-${componentId}`]
      if (!stored) { resolve(); return }
      const next = { ...stored }
      if (format === 'off') delete next.listFormat
      else next.listFormat = format
      chrome.storage.sync.set({ [`comp-${componentId}`]: next }, () => resolve())
    })
  })
}

function closeAllCardMenus() {
  document.querySelectorAll('.card-menu:not([hidden])').forEach(menu => {
    menu.hidden = true
    const btn = menu.parentElement.querySelector('.card-menu-btn')
    if (btn) btn.setAttribute('aria-expanded', 'false')
  })
}

let cardMenuGlobalsWired = false
function wireCardMenuGlobals() {
  if (cardMenuGlobalsWired) return
  cardMenuGlobalsWired = true
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.card-menu-wrap')) closeAllCardMenus()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    const open = document.querySelector('.card-menu:not([hidden])')
    if (!open) return
    const btn = open.parentElement.querySelector('.card-menu-btn')
    closeAllCardMenus()
    if (btn) btn.focus()
    e.stopPropagation()
  })
  // A fixed-position menu would float away from its button if the page moved under it
  window.addEventListener('scroll', closeAllCardMenus, true)
  window.addEventListener('resize', closeAllCardMenus)
}

function wireCardMenu(card, component) {
  wireCardMenuGlobals()
  const btn = card.querySelector('.card-menu-btn')
  const menu = card.querySelector('.card-menu')
  if (!btn || !menu) return

  const urlRow = menu.querySelector('.card-menu-url')
  if (urlRow && component.url) {
    const urlLink = urlRow.querySelector('a')
    urlLink.href = component.url
    urlLink.textContent = component.url
    urlLink.title = component.url
    urlRow.hidden = false
  }

  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    const wasOpen = !menu.hidden
    closeAllCardMenus()
    if (wasOpen) return
    const rect = btn.getBoundingClientRect()
    menu.hidden = false
    const width = menu.offsetWidth
    const below = rect.bottom + 6
    const top = below + menu.offsetHeight + 8 > window.innerHeight ? rect.top - 6 - menu.offsetHeight : below
    menu.style.top = `${Math.max(8, top)}px`
    menu.style.left = `${Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))}px`
    btn.setAttribute('aria-expanded', 'true')
    // First usable selected choice: List format, or Card size when the card has no list
    const checked = menu.querySelector('[role="radio"][aria-checked="true"]:not(:disabled)')
    if (checked) checked.focus()
  })
  menu.addEventListener('click', (e) => e.stopPropagation())

  // Focus leaving the whole menu (Tab out) closes it, so it never floats detached from focus
  card.querySelector('.card-menu-wrap').addEventListener('focusout', (e) => {
    if (!menu.hidden && e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) closeAllCardMenus()
  })

  const formatGroup = menu.querySelector('.card-menu-seg-format')
  const sizeGroup = menu.querySelector('.card-menu-seg-size')

  const setTabStop = (group, stop) => group.querySelectorAll('[role="radio"]').forEach(b => { b.tabIndex = b === stop ? 0 : -1 })
  const markChecked = (group, choice) => {
    group.querySelectorAll('[role="radio"]').forEach(b => b.setAttribute('aria-checked', String(b === choice)))
    setTabStop(group, choice)
  }

  // Radiogroup keyboard, each group on its own (one tab stop each). List format: arrows move + select.
  // Card size: arrows only move (#250), because selecting reshapes the card and closes the menu; Enter / Space picks.
  const wireArrows =(group, selectOnMove) => group.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
    if (!step) return
    const radios = [...group.querySelectorAll('[role="radio"]')]
    const next = radios[(radios.indexOf(document.activeElement) + step + radios.length) % radios.length]
    if (!next) return
    e.preventDefault()
    setTabStop(group, next) // the tab stop follows focus, so Tab / Shift+Tab leave the row from here
    next.focus()
    if (selectOnMove) next.click()
  })
  wireArrows(formatGroup, true)
  wireArrows(sizeGroup, false)

  // Left the size row without picking: its tab stop goes back to the selected size
  sizeGroup.addEventListener('focusout', (e) => {
    if (!sizeGroup.contains(e.relatedTarget)) setTabStop(sizeGroup, sizeGroup.querySelector('[aria-checked="true"]'))
  })

  sizeGroup.addEventListener('click', async (e) => {
    const choice = e.target.closest('[data-size]')
    if (!choice) return
    const oldSize = component.cardSize || '1x1'
    const newSize = choice.dataset.size
    component.cardSize = newSize
    card.classList.remove(...cardSizes().map(s => `size-${s}`))
    card.classList.add(`size-${newSize}`)
    syncCardTopButton(card) // #251: a resize can clamp the scroll position or move the scrollbars
    markChecked(sizeGroup, choice)
    // The card changes shape under a fixed-position menu, so close it. e.detail is 0 for a keyboard pick:
    // only then scroll to the moved card; a mouse pick leaves the page where it is.
    closeAllCardMenus()
    btn.focus({ preventScroll: e.detail > 0 })
    await updateCardSize(component.id, newSize)
    if (window.GA4 && window.GA4.sendEvent) {
      window.GA4.sendEvent('card_size_changed', {
        old_size: oldSize,
        new_size: newSize,
        extension_version: chrome.runtime.getManifest().version
      }, getEngagementTime())
    }
  })

  formatGroup.addEventListener('click', async (e) => {
    const choice = e.target.closest('[data-format]')
    if (!choice) return
    const format = window.ListFormat.normaliseListFormat(choice.dataset.format)
    if (format === normalisedListFormat(component)) return
    component.listFormat = format === 'off' ? undefined : format
    markChecked(formatGroup, choice)
    // Re-derive from the stored capture every time, never from the previously formatted DOM
    const contentDiv = card.querySelector('.component-content')
    if (component.html_cache && contentDiv) {
      contentDiv.innerHTML = cleanupDuplicates(component.html_cache)
      finishCardContent(card, component)
    }
    await updateCardListFormat(component.id, format)
  })
}

/**
 * Update card size in storage (preserves all fields)
 * @param {string} componentId - Component UUID
 * @param {string} newSize - One of: 1x1, 2x1, 1x2, 2x2
 */
async function updateCardSize(componentId, newSize) {
  return new Promise((resolve) => {
    // Read current component data
    chrome.storage.sync.get([`comp-${componentId}`], (result) => {
      const component = result[`comp-${componentId}`];
      if (!component) {
        console.error('Component not found:', componentId);
        resolve();
        return;
      }

      // Update with ALL fields preserved (CRITICAL per LEARNINGS.md §1.3)
      chrome.storage.sync.set({
        [`comp-${componentId}`]: {
          ...component, // Preserve ALL existing fields
          cardSize: newSize // Update only cardSize
        }
      }, () => {
        resolve();
      });
    });
  });
}

// 📊 GA4: Clear session flag on tab close (for board_opened tracking)
window.addEventListener('beforeunload', () => {
  pauseEngagementTimer(); // Capture final engagement time before unload
  sessionStorage.removeItem('dashboard_session_active');
  sessionStorage.removeItem('reloadFromRefresh');
  sessionStorage.removeItem('cumulative_engagement_ms');
});

// ⏱️ ENGAGEMENT TIME TRACKING: Page Visibility API listener
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    pauseEngagementTimer();
  } else {
    startEngagementTimer();
  }
});

// ⏱️ ENGAGEMENT TIME TRACKING: Window focus/blur listeners
window.addEventListener('blur', () => {
  pauseEngagementTimer();
});

window.addEventListener('focus', () => {
  if (!document.hidden) {
    startEngagementTimer();
  }
});

// 🎯 BATCH 1.5: Auto-refresh dashboard when new components captured
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'sync') {
    // Check if a new comp-* key was added (new component captured)
    for (const key in changes) {
      if (key.startsWith('comp-') && !changes[key].oldValue && changes[key].newValue) {
        // If user already had other cards, they're an upgrading/existing user —
        // mark tour as shown so the dashboard tour doesn't fire incorrectly.
        chrome.storage.local.get(['hasExistingCards'], ({ hasExistingCards }) => {
          const update = { onboardingCompleted: true };
          if (hasExistingCards) update.dashboardTourShown = true;
          chrome.storage.local.set(update, () => location.reload());
        });
        return; // Only handle once
      }
    }
  }
});

// Attach refresh handler and measure header height for sticky tab tray offset
document.addEventListener('DOMContentLoaded', () => {
  const refreshBtn = document.getElementById('refresh-all-btn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      if (activeBoard === 'all') {
        refreshAll();
      } else {
        const ids = allComponents.filter(c => (c.board || '') === activeBoard).map(c => c.id);
        refreshAll(ids.length ? ids : null);
      }
    });
  }

  // Set --header-h so #tab-tray sticky top tracks the actual header height
  const header = document.querySelector('.header');
  if (header) {
    document.documentElement.style.setProperty('--header-h', header.offsetHeight + 'px');
  }

  setupViewControls(); // issue #76: sort + filter pills

  initThemeToggle();
  initAdvancedMenu();
});

// ===== Theme toggle (issue #22) =====
// 2-state: follow system until the first explicit click, then the stored choice
// wins. theme-init.js has already applied any stored choice to <html> before
// first paint; this only wires the button and keeps its label in sync.
function initThemeToggle() {
  const btn = document.getElementById('theme-toggle-btn');
  if (!btn) return;

  const systemDark = () =>
    window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const effectiveTheme = () => {
    const attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'dark' || attr === 'light') return attr;
    return systemDark() ? 'dark' : 'light';
  };
  const syncLabel = () => {
    const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
    btn.setAttribute('aria-label', `Switch to ${next} theme`);
    btn.textContent = `Switch to ${next} theme`;
  };

  syncLabel();

  btn.addEventListener('click', () => {
    const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('sb-theme', next); } catch (e) { /* storage disabled */ }
    syncLabel();
    // header height is theme-invariant today, but re-measure in case a token
    // ever changes header metrics.
    const hdr = document.querySelector('.header');
    if (hdr) document.documentElement.style.setProperty('--header-h', hdr.offsetHeight + 'px');
  });

  // Keep the label correct if the OS theme flips while the user has no explicit choice.
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      if (!['dark', 'light'].includes(document.documentElement.getAttribute('data-theme'))) {
        syncLabel();
      }
    };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  }
}

// Simple toast notification for pause/resume
function showStyledToast(title, message, type = 'info') {
  // Remove any existing toast
  const existingToast = document.querySelector('.simple-toast');
  if (existingToast) {
    existingToast.remove();
  }
  
  // Create toast element
  const toast = document.createElement('div');
  toast.className = `simple-toast simple-toast--${type}`;
  toast.innerHTML = `
    <div style="display: flex; align-items: center; gap: 12px;">
      <div style="display: flex; align-items: center;">
        ${type === 'success' 
          ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="white"><polygon points="5 3 19 12 5 21"/></svg>'
          : type === 'info' 
          ? '<svg width="20" height="20" viewBox="0 0 330 330" fill="white"><path d="M315,0H15C6.716,0,0,6.716,0,15v300c0,8.284,6.716,15,15,15h300c8.284,0,15-6.716,15-15V15C330,6.716,323.284,0,315,0z M300,300H30V30h270V300z"/><path d="M194.25,247.5c8.284,0,15-6.716,15-15v-135c0-8.284-6.716-15-15-15c-8.284,0-15,6.716-15,15v135C179.25,240.784,185.966,247.5,194.25,247.5z"/><path d="M135.75,247.5c8.284,0,15-6.716,15-15v-135c0-8.284-6.716-15-15-15s-15,6.716-15,15v135C120.75,240.784,127.466,247.5,135.75,247.5z"/></svg>'
          : '<svg width="20" height="20" viewBox="0 0 48 48"><circle fill="#2196F3" cx="24" cy="24" r="21"/><rect x="22" y="22" fill="#ffffff" width="4" height="11"/><circle fill="#ffffff" cx="24" cy="16.5" r="2.5"/></svg>'
        }
      </div>
      <div style="flex: 1;">
        <div style="font-weight: 600; margin-bottom: 2px;">${title}</div>
        <div style="font-size: 13px; opacity: ${type === 'success' ? 0.95 : 0.9};">${message}</div>
      </div>
    </div>
  `;
  
  // Add toast styles
  toast.style.cssText = `
    position: fixed;
    bottom: 24px;
    right: 24px;
    background: ${type === 'success' ? 'linear-gradient(135deg, #15803d 0%, #166534 100%)' :
                 type === 'info' ? 'linear-gradient(135deg, #b91c1c 0%, #991b1b 100%)' :
                 'linear-gradient(135deg, rgba(25, 35, 55, 0.95) 0%, rgba(35, 45, 65, 0.95) 100%)'};
    color: white;
    padding: 16px 20px;
    border-radius: 12px;
    box-shadow: 0 8px 32px rgba(0, 20, 60, 0.3);
    z-index: 10000;
    animation: slideInCool 0.4s cubic-bezier(0.25, 0.46, 0.45, 0.94);
    max-width: 380px;
  `;
  
  document.body.appendChild(toast);
  
  // Auto-hide after 2 seconds
  setTimeout(() => {
    toast.style.animation = 'slideOutCool 0.3s ease-in';
    setTimeout(() => toast.remove(), 300);
  }, 2000);
}

// Board name editing functionality
const boardNameElement = document.getElementById('board-name');
if (boardNameElement) {
  // Load saved board name
  chrome.storage.sync.get(['boardName'], (result) => {
    if (result.boardName) {
      boardNameElement.textContent = result.boardName;
    }
  });
  
  // Make it editable on click
  boardNameElement.addEventListener('click', () => {
    const currentName = boardNameElement.textContent;
    const input = document.createElement('input');
    input.type = 'text';
    input.value = currentName;
    input.style.cssText = 'font-size: inherit; font-weight: inherit; padding: 2px 6px; border: 2px solid #667eea; border-radius: 4px; background: white;';
    
    boardNameElement.replaceWith(input);
    input.focus();
    input.select();
    
    const saveName = () => {
      const newName = input.value.trim() || 'My Dashboard';
      input.replaceWith(boardNameElement);
      boardNameElement.textContent = newName;
      
      // Save to storage
      chrome.storage.sync.set({ boardName: newName });
    };
    
    input.addEventListener('keypress', (e) => {
      if (e.key === 'Enter') saveName();
    });
    input.addEventListener('blur', saveName);
  });
  
  // Hover effect
  boardNameElement.addEventListener('mouseenter', () => {
    boardNameElement.style.background = 'rgba(102, 126, 234, 0.1)';
  });
  boardNameElement.addEventListener('mouseleave', () => {
    boardNameElement.style.background = '';
  });
}

// ===== WELCOME MODAL LOGIC =====
// #welcome-modal is now the info modal only (opened via the ☰ menu Help & tutorial row).
// #31: the separate first-run "Welcome to SpotBoard!" modal was removed — it only gated the
// empty state and its "Let's go →" just reloaded to the same screen. The empty-state
// heading + "Try it on Wikipedia →" CTA now carries the welcome.

const welcomeModal = document.getElementById('welcome-modal');
const gotItBtn = document.getElementById('got-it-btn');
const infoBtn = document.getElementById('info-btn');

const hasSeenWelcome = localStorage.getItem('hasSeenWelcome');

// "Got it" button - dismiss welcome/info modal
if (gotItBtn) {
  gotItBtn.addEventListener('click', () => {
    welcomeModal.style.display = 'none';
    localStorage.setItem('hasSeenWelcome', 'true');
  });
}

// Help & tutorial menu row - open welcome/info modal
if (infoBtn) {
  infoBtn.addEventListener('click', () => {
    welcomeModal.style.display = 'flex';
  });
}

// Practice pills: re-trigger onboarding coach on target site via tabId pull model
document.querySelectorAll('.practice-pill[data-onboarding-url]').forEach(btn => {
  btn.addEventListener('click', () => {
    btn.disabled = true; // prevent spam-click overwriting pendingOnboardingTabId
    const url = btn.dataset.onboardingUrl;
    chrome.tabs.create({ url }, (tab) => {
      console.debug('[sb-onboarding] tab created:', tab.id, 'url:', url);
      chrome.storage.session.set({ pendingOnboardingTabId: tab.id });
    });
  });
});


// ===== ROLLING WINDOW TRACKING HELPER =====
// Stores timestamp arrays instead of counters
// Survives version updates because localStorage persists
// Provides TRUE rolling 7-day windows (no artificial resets)
function addEventTimestamp(storageKey, maxAge = 30) {
  const raw = localStorage.getItem(storageKey) || '[]';
  const timestamps = JSON.parse(raw);
  
  // Add current timestamp
  timestamps.push(Date.now());
  
  // Clean up old timestamps (keep last 30 days max for storage efficiency)
  const cutoff = Date.now() - (maxAge * 24 * 60 * 60 * 1000);
  const cleaned = timestamps.filter(t => t > cutoff);
  
  localStorage.setItem(storageKey, JSON.stringify(cleaned));
  
  // Calculate last 7 days for logging
  const sevenDaysAgo = Date.now() - (7 * 24 * 60 * 60 * 1000);
  const count7d = cleaned.filter(t => t > sevenDaysAgo).length;
  
  return count7d;
}

// ===== BOARD OPENS COUNTER (Batch 3 - ROLLING WINDOW) =====
// Track dashboard visits using timestamp array
// Survives version updates ✅ No artificial resets ✅
function trackBoardOpen() {
  const count = addEventTimestamp('board_open_timestamps');
  // Board open tracking (no console spam)
}

// Call immediately when dashboard loads
trackBoardOpen();

// ===== GA4 TEST EVENT (Batch 1) =====
// ===== REFRESH CLICKS COUNTER (Batch 4 - ROLLING WINDOW) =====
// Track "Refresh All" clicks using timestamp array  
// Survives version updates ✅ No artificial resets ✅
async function trackRefreshClick() {
  const count = addEventTimestamp('refresh_click_timestamps');
  // Refresh click tracking (no console spam)
  
  // GA4: Track every refresh click (Batch 4 core loop event)
  try {
    if (window.GA4 && window.GA4.getBoardStats && window.GA4.sendEvent) {
      const stats = await window.GA4.getBoardStats();
      
      window.GA4.sendEvent('refresh_clicked', {
        total_cards: stats.total,
        active_cards: stats.active
      }, getEngagementTime());
    }
  } catch (e) {
    console.warn('GA4 refresh_clicked failed:', e);
  }
  
  // GA4: Track first refresh within 24h (Batch 3 activation event)
  try {
    const result = await chrome.storage.local.get(['firstRefreshCompleted', 'install_date']);
    const { firstRefreshCompleted, install_date } = result;
    
    if (!firstRefreshCompleted && install_date) {
      const hoursSinceInstall = (Date.now() - parseInt(install_date)) / 3600000;
      
      // Only track if within 24 hours of install
      if (hoursSinceInstall <= 24) {
        if (window.GA4 && window.GA4.sendEvent) {
          window.GA4.sendEvent('first_refresh_24h', {
            time_since_install_hours: Math.round(hoursSinceInstall)
          }, getEngagementTime());
        }
        await chrome.storage.local.set({ firstRefreshCompleted: true });
      }
    }
  } catch (error) {
    console.error('❌ Error tracking first refresh:', error);
  }
}

// Close on backdrop click
const backdrop = document.querySelector('.welcome-modal-backdrop');
if (backdrop) {
  backdrop.addEventListener('click', () => {
    welcomeModal.style.display = 'none';
    // Only set flag if user deliberately closes (not first visit auto-show)
    if (!hasSeenWelcome) {
      localStorage.setItem('hasSeenWelcome', 'true');
    }
  });
}

// ===== V2: FEEDBACK BUBBLE LOGIC =====

// ===== HELPER FUNCTIONS FOR FEEDBACK TRIGGERS =====

// Count events within last N days from timestamp array (copied from feedback-data.js)
function countEventsInWindow(storageKey, windowDays) {
  const raw = localStorage.getItem(storageKey) || '[]';
  const timestamps = JSON.parse(raw);
  const cutoff = Date.now() - (windowDays * 24 * 60 * 60 * 1000);
  
  return timestamps.filter(t => t > cutoff).length;
}

// Check if board opens happened on at least N different days
function checkDifferentDays(storageKey, minDays, windowDays) {
  const raw = localStorage.getItem(storageKey) || '[]';
  const timestamps = JSON.parse(raw);
  const cutoff = Date.now() - (windowDays * 24 * 60 * 60 * 1000);
  
  // Filter to last N days
  const recentTimestamps = timestamps.filter(t => t > cutoff);
  
  // Extract unique dates (YYYY-MM-DD format)
  const uniqueDates = new Set(
    recentTimestamps.map(ts => {
      const d = new Date(ts);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    })
  );
  
  return uniqueDates.size >= minDays;
}

// Show temporary toast notification (bottom-right corner)
function showToast(message, subtitle = null, type = 'info', duration = 3000, toastId = null) {
  // Remove existing toast with same ID (deduplication)
  if (toastId) {
    const existing = document.querySelector(`[data-toast-id="${toastId}"]`);
    if (existing) existing.remove();
  }

  const toast = document.createElement('div');
  if (toastId) toast.setAttribute('data-toast-id', toastId);

  // Build toast content
  let content = `<div style="font-weight: 500;">${message}</div>`;
  if (subtitle) {
    content += `<div style="font-size: 12px; margin-top: 4px; opacity: 0.9;">${subtitle}</div>`;
  }
  toast.innerHTML = content;

  // Style based on type
  let backgroundColor = '#333';
  let textColor = 'white';
  if (type === 'warning') {
    backgroundColor = '#FF9800';
    textColor = '#1a1a1a'; // Black text for warning (better contrast)
  }
  if (type === 'error') backgroundColor = '#dc2626';
  if (type === 'success') backgroundColor = '#16a34a';

  toast.style.cssText = `
    position: fixed;
    bottom: 20px;
    right: 20px;
    background: ${backgroundColor};
    color: ${textColor};
    padding: 12px 20px;
    border-radius: 8px;
    font-size: 14px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
    z-index: 10002;
    opacity: 0;
    transform: translateY(20px);
    transition: opacity 0.3s ease-out, transform 0.3s ease-out;
  `;

  document.body.appendChild(toast);

  // Trigger slide-in animation
  setTimeout(() => {
    toast.style.opacity = '1';
    toast.style.transform = 'translateY(0)';
  }, 10);

  // Auto-dismiss after duration
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(10px)';
    setTimeout(() => toast.remove(), 300);
  }, duration);
}

// Snooze feedback with smart durations based on user action
function snoozeFeedback(days, reason) {
  const snoozeUntil = Date.now() + (days * 24 * 60 * 60 * 1000);
  localStorage.setItem('feedback_snoozed_until', snoozeUntil.toString());
  localStorage.setItem('feedback_snooze_reason', reason);
  
  // Analytics: Track snooze reason
  trackSnoozeReason(reason);
  
  const snoozeDate = new Date(snoozeUntil).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  });
  
  // Feedback snoozed (user sees UI confirmation)
}

// ===== ANALYTICS TRACKING =====
// Lightweight metrics stored in localStorage (no backend needed)

function getAnalytics() {
  const raw = localStorage.getItem('feedback_analytics') || '{}';
  return JSON.parse(raw);
}

function saveAnalytics(data) {
  localStorage.setItem('feedback_analytics', JSON.stringify(data));
}

function trackSnoozeReason(reason) {
  const analytics = getAnalytics();
  if (!analytics.snooze_reasons) analytics.snooze_reasons = {};
  analytics.snooze_reasons[reason] = (analytics.snooze_reasons[reason] || 0) + 1;
  saveAnalytics(analytics);
}

// #194: the feedback buttons open the Tally survey in a NEW TAB. No frame is embedded, so the extension's
// content-security policy is unchanged, and nothing is sent to Tally before the click. The address carries
// only the fields built in feedback-data.js. A click proves the survey was opened, not that it was submitted.
async function openFeedbackSurvey(sentiment) {
  const url = await buildTallyURL(sentiment);
  chrome.tabs.create({ url });
  snoozeFeedback(45, 'opened_survey');
  const picker = document.getElementById('sentiment-picker');
  const bubble = document.getElementById('feedback-bubble');
  if (picker) picker.style.display = 'none';
  if (bubble) bubble.style.display = 'none';
  showToast('Thank you! The survey opened in a new tab.');
}

function attachFeedbackButtonListeners() {
  const posBtn = document.getElementById('sentiment-positive');
  const negBtn = document.getElementById('sentiment-negative');
  const delBtn = document.getElementById('sentiment-delay');
  const picker = document.getElementById('sentiment-picker');
  const bubble = document.getElementById('feedback-bubble');

  if (posBtn) posBtn.addEventListener('click', () => openFeedbackSurvey('positive'));
  if (negBtn) negBtn.addEventListener('click', () => openFeedbackSurvey('negative'));

  if (delBtn) {
    delBtn.addEventListener('click', () => {
      snoozeFeedback(7, 'remind_later');
      if (picker) picker.style.display = 'none';
      if (bubble) bubble.style.display = 'none';
      showToast("No problem - we'll ask again later! 👋");
    });
  }
}

// Initialize feedback bubble (show/hide based on conditions)
async function initFeedbackBubble() {
  const bubble = document.getElementById('feedback-bubble');
  const picker = document.getElementById('sentiment-picker');

  if (!bubble || !picker) return; // Elements not found

  // ===== ATTACH EVENT LISTENERS FIRST (always, regardless of visibility) =====
  
  // Toggle drawer on bubble click (open/close)
  bubble.addEventListener('click', () => {
    picker.style.display = picker.style.display === 'block' ? 'none' : 'block';
  });

  // Sentiment button listeners
  attachFeedbackButtonListeners();

  // Dismissing the drawer without choosing - snooze 7 days
  const overlay = document.querySelector('.sentiment-overlay');
  if (overlay) {
    overlay.addEventListener('click', () => {
      snoozeFeedback(7, 'dismissed');
      picker.style.display = 'none';
      showToast("No problem - we'll ask again later! 👋");
    });
  }

  // ===== NOW CHECK VISIBILITY CRITERIA =====

  // Check display conditions
  const updatedSnoozeUntil = parseInt(localStorage.getItem('feedback_snoozed_until') || '0');
  const firstFeedbackShown = localStorage.getItem('first_feedback_shown') === 'true';
  
  // ALWAYS hide if snoozed
  if (Date.now() < updatedSnoozeUntil) {
    bubble.style.display = 'none';
    return; // OK to return now - listeners already attached
  }
  
  // Returning user - show immediately after snooze expires
  if (firstFeedbackShown) {
    bubble.style.display = 'flex';
    return;
  }
  
  // FIRST TIME: Apply strict criteria
  const { install_date } = await chrome.storage.local.get('install_date');
  const installDate = parseInt(install_date || Date.now());
  const daysSinceInstall = Math.floor((Date.now() - installDate) / (1000 * 60 * 60 * 24));
  
  const syncData = await chrome.storage.sync.get(null);
  const totalCards = Object.keys(syncData).filter(k => k.startsWith('comp-')).length;
  
  // Rolling window counts (last 7 days)
  const boardOpens = countEventsInWindow('board_open_timestamps', 7);
  const refreshClicks = countEventsInWindow('refresh_click_timestamps', 7);
  const openedDifferentDays = checkDifferentDays('board_open_timestamps', 2, 7);
  
  // Criteria: 2+ days install AND 1+ cards AND 2+ opens AND opened on 2+ different days
  const meetsFirstTimeCriteria =
    daysSinceInstall >= 2 &&
    totalCards >= 1 &&
    boardOpens >= 2 &&
    openedDifferentDays;
  
  if (meetsFirstTimeCriteria) {
    bubble.style.display = 'flex';
    localStorage.setItem('first_feedback_shown', 'true');
  } else {
    bubble.style.display = 'none';
  }
}

// ===== TEST FUNCTION: Force show feedback banner (bypasses all criteria) =====
window.testFeedbackBanner = function() {
  const bubble = document.getElementById('feedback-bubble');
  const picker = document.getElementById('sentiment-picker');
  
  if (!bubble || !picker) {
    console.error('❌ Feedback elements not found in DOM');
    return;
  }
  
  picker.style.display = 'none';
  
  // Force show bubble (but let user click it manually)
  bubble.style.display = 'flex';
  
  console.log('✅ Feedback button visible - click it to open drawer');
  console.log('📊 Current criteria status:');
  console.log('💡 Tip: After opening, click outside overlay or feedback button to close');
  
  // Show current stats for debugging
  chrome.storage.local.get(['install_date'], async (data) => {
    const installDate = parseInt(data.install_date || Date.now());
    const daysSinceInstall = Math.floor((Date.now() - installDate) / (1000 * 60 * 60 * 24));
    const boardOpens = countEventsInWindow('board_open_timestamps', 7);
    const refreshClicks = countEventsInWindow('refresh_click_timestamps', 7);
    
    const syncData = await chrome.storage.sync.get(null);
    const totalCards = Object.keys(syncData).filter(k => k.startsWith('comp-')).length;
    
    console.table({
      'Days Since Install': `${daysSinceInstall} (need 3+)`,
      'Board Opens (7d)': `${boardOpens} (need 3+)`,
      'Refresh Clicks (7d)': `${refreshClicks} (need 2+)`,
      'Total Cards': `${totalCards} (need 2+)`,
    });
  });
};

// Initialize feedback bubble when DOM ready
document.addEventListener('DOMContentLoaded', () => {
  initFeedbackBubble();
});
