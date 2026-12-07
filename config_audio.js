// =========================================================
// config_audio.js : 定数・IndexedDB・GASクラウド同期(品番保存時のみ自動送信・A/B表自動展開・JSONP・実績ログ付)・音声制御
// =========================================================
const DB_NAME = 'pokayoke_idb_v1';
const DB_STORE = 'app_data';

const STORAGE_KEY = 'pokayoke_step_profiles_v5';
const MATERIAL_MASTER_KEY = 'pokayoke_material_masters_v5';
const TABLE_A_KEY = 'pokayoke_csv_table_a_v5';
const TABLE_B_KEY = 'pokayoke_csv_table_b_v5';
const QR_CONFIG_KEY = 'pokayoke_qr_range_config_v5';
const CASE_CONFIG_KEY = 'pokayoke_ignore_case_v5';
const OZERO_CONFIG_KEY = 'pokayoke_ignore_ozero_v5';
const ONE_I_CONFIG_KEY = 'pokayoke_ignore_one_i_v5';
const OCR_CONFIG_KEY = 'pokayoke_ocr_default_config_v5';
const GHOST_CONFIG_KEY = 'pokayoke_ghost_guide_config_v5';
const AUDIO_CONFIG_KEY = 'pokayoke_audio_config_v5';
const GAS_SYNC_CONFIG_KEY = 'pokayoke_gas_sync_config_v5';
const LOG_STORAGE_KEY = 'pokayoke_inspection_logs_v5';
const PENDING_GAS_LOGS_KEY = 'pokayoke_pending_gas_logs_v5';
const DEVICE_ID_KEY = 'pokayoke_device_id_v5';
const BOX_NAMES = ['外箱', '内箱', '小箱'];

let csvTableA = {};
let csvTableB = {};
let qrRangeConfig = { start: null, end: null };

let isIgnoreCase = true;
let isIgnoreOandZero = true;
let isIgnoreOneAndI = true;

let ocrDefaultConfig = {
  width: 75,
  height: 14,
  shadow: 14
};

let ghostGuideConfig = {
  enabled: true,
  opacity: 35
};

// Google Apps Script (GAS) クラウド自動同期設定
let gasSyncConfig = {
  url: '',
  autoSyncOnStart: true,
  autoPushOnSave: true,
  lastRemoteTimestamp: 0,
  lastSyncStatus: '未設定'
};
let gasAutoPushTimer = null;
let lastGasPullCheckTime = 0;

let isSpeechEnabled = true;
let audioConfig = {
  voiceURI: '',
  rate: 1.15,
  pitch: 1.0,
  volume: 1.0,
  buzzerPreset: 'STANDARD'
};
let availableVoices = [];

let isTorchOn = false;
let countOK = 0;
let countNG = 0;

let mobilenetModel = null;
let sharedBarcodeDetector = null;
if ('BarcodeDetector' in window) {
  try {
    sharedBarcodeDetector = new BarcodeDetector({
      formats: ['qr_code', 'ean_13', 'ean_8', 'code_128', 'code_39', 'itf', 'codabar', 'upc_a', 'upc_e']
    });
  } catch (e) {}
}
const reusableCropCanvas = document.createElement('canvas');
const reusableCropCtx = reusableCropCanvas.getContext('2d', { willReadFrequently: true });

let activePage = 'topMenuPage';
let camStream = null;
let isCamRunning = false;

let workerQrScanner = null;
let isWorkerQrLocked = false;
let pendingNavigatePageAfterWorker = null;

// =========================================================
// 🗄️ IndexedDB 非同期ラッパー（容量無制限ストレージ）
// =========================================================
function openAppDatabase() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(DB_STORE)) {
        db.createObjectStore(DB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// クラウド同期・バックアップ用の生データ取得（重複キーを付与しない）
async function idbGetRaw(key) {
  const db = await openAppDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readonly');
    const store = tx.objectStore(DB_STORE);
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result !== undefined ? req.result : null);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const res = await idbGetRaw(key);
  if ((key === STORAGE_KEY || key === MATERIAL_MASTER_KEY) && res && typeof res === 'object' && isIgnoreCase) {
    const clone = Object.assign({}, res);
    Object.keys(res).forEach(k => {
      const upKey = String(k).normalize('NFKC').trim().toUpperCase();
      if (!clone[upKey]) clone[upKey] = res[k];
    });
    return clone;
  }
  return res;
}

async function idbSet(key, val) {
  const db = await openAppDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    const store = tx.objectStore(DB_STORE);
    const req = store.put(val, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function idbDelete(key) {
  const db = await openAppDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    const store = tx.objectStore(DB_STORE);
    const req = store.delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function blurActiveInput() {
  if (document.activeElement && ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) {
    document.activeElement.blur();
  }
}

// =========================================================
// ☁️ Google Apps Script (GAS) クラウド ＆ スプレッドシート自動同期エンジン
// =========================================================
function showSyncToastBanner(message, type = 'info') {
  let toast = document.getElementById('gasSyncToastBanner');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'gasSyncToastBanner';
    toast.style.cssText = 'position:fixed; bottom:14px; right:14px; z-index:1200; padding:10px 14px; border-radius:8px; font-size:0.82rem; font-weight:700; box-shadow:0 4px 12px rgba(0,0,0,0.22); transition:opacity 0.3s; max-width:340px; pointer-events:none;';
    document.body.appendChild(toast);
  }
  if (type === 'ok') {
    toast.style.background = '#1b5e20';
    toast.style.color = '#ffffff';
  } else if (type === 'ng') {
    toast.style.background = '#b71c1c';
    toast.style.color = '#ffffff';
  } else {
    toast.style.background = '#0d47a1';
    toast.style.color = '#ffffff';
  }
  toast.textContent = message;
  toast.style.opacity = '1';

  clearTimeout(window._gasToastTimer);
  window._gasToastTimer = setTimeout(() => {
    toast.style.opacity = '0';
  }, 3500);
}

function updateGasSyncStatusUI(statusText, isError = false) {
  gasSyncConfig.lastSyncStatus = statusText;
  localStorage.setItem(GAS_SYNC_CONFIG_KEY, JSON.stringify(gasSyncConfig));
  const lbl = document.getElementById('lblGasSyncStatus');
  if (lbl) {
    lbl.textContent = statusText;
    lbl.style.color = isError ? 'var(--danger)' : 'var(--success)';
  }
}

function saveGasSyncSettings(testConnection = false) {
  blurActiveInput();
  const urlInp = document.getElementById('txtGasSyncUrl');
  const chkStart = document.getElementById('chkGasAutoStart');
  const chkPush = document.getElementById('chkGasAutoPush');

  const url = (urlInp ? urlInp.value : gasSyncConfig.url).trim();
  if (url && !url.startsWith('https://')) {
    alert('https:// で始まる同期用URL（Google Apps Script のウェブアプリURL等）を入力してください。');
    return;
  }

  gasSyncConfig.url = url;
  if (chkStart) gasSyncConfig.autoSyncOnStart = chkStart.checked;
  if (chkPush) gasSyncConfig.autoPushOnSave = chkPush.checked;
  localStorage.setItem(GAS_SYNC_CONFIG_KEY, JSON.stringify(gasSyncConfig));

  if (!url) {
    updateGasSyncStatusUI('URL未登録（同期オフ）', false);
    if (testConnection) alert('同期URLをクリアしました。');
    return;
  }

  if (testConnection) {
    syncFromGasCloud(false);
  }
}

// fetch通信がブロックされるAndroid端末向け：JSONP(<script>タグ)フォールバック受信
function fetchJsonViaJsonp(baseUrl, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const cbName = '__pokayokeGasCb_' + Date.now() + '_' + Math.floor(Math.random() * 100000);
    const script = document.createElement('script');
    let settled = false;

    const cleanup = () => {
      if (script.parentNode) script.parentNode.removeChild(script);
      try { delete window[cbName]; } catch (e) { window[cbName] = undefined; }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('JSONPタイムアウト（GAS側がJSONP未対応か通信遮断されています）'));
    }, timeoutMs);

    window[cbName] = (data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(data);
    };

    script.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(new Error('JSONPスクリプト読込エラー'));
    };

    const sep = baseUrl.includes('?') ? '&' : '?';
    script.src = `${baseUrl}${sep}callback=${encodeURIComponent(cbName)}&t=${Date.now()}`;
    document.head.appendChild(script);
  });
}

// クラウド（Googleドライブ ＋ スプレッドシート）から最新データを取得してローカルへ反映
async function syncFromGasCloud(silent = true) {
  if (!gasSyncConfig.url) {
    if (!silent) alert('先にGoogle Apps ScriptのウェブアプリURLを入力してください。');
    return false;
  }

  flushPendingInspectionLogsToGas();

  lastGasPullCheckTime = Date.now();
  if (!silent) showSyncToastBanner('☁️ Googleドライブ・スプレッドシートから最新データを確認中...', 'info');

  try {
    let obj = null;
    let usedJsonp = false;

    try {
      const fetchUrl = gasSyncConfig.url + (gasSyncConfig.url.includes('?') ? '&' : '?') + 't=' + Date.now();
      const res = await fetch(fetchUrl, {
        method: 'GET',
        redirect: 'follow',
        credentials: 'omit',
        referrerPolicy: 'no-referrer'
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      obj = await res.json();
    } catch (fetchErr) {
      console.warn('Standard fetch blocked, falling back to JSONP:', fetchErr);
      obj = await fetchJsonViaJsonp(gasSyncConfig.url);
      usedJsonp = true;
    }

    const debugText = obj && obj.sheetDebugInfo ? `\n[${obj.sheetDebugInfo}]` : '';

    if (!obj || obj.status === 'empty') {
      const msg = `接続成功（データなし） [${new Date().toLocaleTimeString('ja-JP')}]`;
      updateGasSyncStatusUI(msg, false);
      if (!silent) alert(`Google Apps Scriptへの接続に成功しましたが、データが空です。${debugText}`);
      return true;
    }

    const remoteTs = Number(obj.syncTimestamp || 0);
    const localTs = Number(gasSyncConfig.lastRemoteTimestamp || 0);
    const hasLocalTables = (csvTableA && Object.keys(csvTableA).length > 0) || (csvTableB && Object.keys(csvTableB).length > 0);

    // 手動受信(!silent)のときはタイムスタンプに関わらず必ず最新を取り込む
    if (silent && remoteTs > 0 && remoteTs <= localTs && (!obj.fromSpreadsheet || hasLocalTables)) {
      updateGasSyncStatusUI(`最新状態と同期済み (${obj.updatedAtStr || new Date().toLocaleTimeString('ja-JP')})`, false);
      return true;
    }

    if (obj.profiles) await idbSet(STORAGE_KEY, obj.profiles);
    if (obj.materialMasters) {
      await idbSet(MATERIAL_MASTER_KEY, obj.materialMasters);
      window.materialMastersCache = obj.materialMasters;
    }
    if (obj.csvTableA) {
      csvTableA = obj.csvTableA;
      await idbSet(TABLE_A_KEY, csvTableA);
    }
    if (obj.csvTableB) {
      csvTableB = obj.csvTableB;
      await idbSet(TABLE_B_KEY, csvTableB);
    }

    // スプレッドシートのAの表・Bの表から箱ステップを自動生成
    let rebuiltCount = 0;
    if (obj.fromSpreadsheet && (obj.csvTableA || obj.csvTableB)) {
      rebuiltCount = await rebuildStepsFromSyncedTables();
    }

    if (obj.qrRangeConfig) {
      qrRangeConfig = obj.qrRangeConfig;
      localStorage.setItem(QR_CONFIG_KEY, JSON.stringify(qrRangeConfig));
      if (document.getElementById('numQrStart')) document.getElementById('numQrStart').value = qrRangeConfig.start || '';
      if (document.getElementById('numQrEnd')) document.getElementById('numQrEnd').value = qrRangeConfig.end || '';
    }
    if (obj.audioConfig) {
      audioConfig = Object.assign(audioConfig, obj.audioConfig);
      localStorage.setItem(AUDIO_CONFIG_KEY, JSON.stringify(audioConfig));
      applyAudioConfigToUI();
    }

    if (remoteTs > 0) {
      gasSyncConfig.lastRemoteTimestamp = remoteTs;
    }
    const nowStr = obj.updatedAtStr || new Date().toLocaleString('ja-JP');
    const modeTag = usedJsonp ? ' [互換モード]' : '';
    const countA = Object.keys(csvTableA || {}).length;
    const countB = Object.keys(csvTableB || {}).length;
    updateGasSyncStatusUI(`✅ 同期完了 (${nowStr} / A表:${countA}件・B表:${countB}件)${modeTag}`, false);

    if (typeof updateProfileDropdowns === 'function') await updateProfileDropdowns(false);
    if (typeof updateMaterialMasterDropdowns === 'function') await updateMaterialMasterDropdowns(false);

    // 選択中の品番、または新しく生成された最初の品番を管理画面に即反映
    const allSyncedParts = Object.keys(csvTableA || {});
    const targetPart = window.adminActivePart || allSyncedParts[0] || '';
    if (targetPart && typeof loadAdminProfile === 'function') {
      await loadAdminProfile(targetPart);
    }
    if (window.activeMaterialCode && typeof loadMaterialMaster === 'function') {
      await loadMaterialMaster(window.activeMaterialCode);
    }

    showSyncToastBanner(`☁️ クラウドから最新マスタを受信しました (A表:${countA}件 / B表:${countB}件)`, 'ok');
    if (!silent) {
      playBuzzerPattern('OK');
      alert(
        `☁️ 同期が完了しました！\n` +
        `・更新日時: ${nowStr}${modeTag}\n` +
        `・Aの表: ${countA} 品番 ／ Bの表: ${countB} 品番（生成ステップ品番: ${rebuiltCount} 件）${debugText}`
      );
    }
    return true;
  } catch (err) {
    console.warn('GAS Sync Pull Error:', err);
    updateGasSyncStatusUI(`⚠️ 受信エラー: ${err.message}`, true);
    if (!silent) {
      alert(`同期に失敗しました。\n詳細: ${err.message}`);
    }
    return false;
  }
}

// スプレッドシート受信データ（Aの表・Bの表）から箱ステップを自動構築
async function rebuildStepsFromSyncedTables() {
  const storedProfiles = (await idbGetRaw(STORAGE_KEY)) || {};
  const allParts = new Set([...Object.keys(csvTableA || {}), ...Object.keys(csvTableB || {})]);
  const ignoreTokens = ['-', '―', '－', 'ー', 'なし', '無', '不要', '0', 'NONE', 'N/A', 'NA', '×'];
  const isValidRef = (r) => {
    const s = normalizeCodeString(r || '');
    return s !== '' && !ignoreTokens.includes(s);
  };

  const findTableRecord = (mapObj, partNo) => {
    if (!mapObj || !partNo) return null;
    if (mapObj[partNo]) return mapObj[partNo];
    const targetUni = unifyAmbiguousCharsKey(partNo);
    const keys = Object.keys(mapObj);
    for (let i = 0; i < keys.length; i++) {
      if (unifyAmbiguousCharsKey(keys[i]) === targetUni) {
        return mapObj[keys[i]];
      }
    }
    return null;
  };

  const makeStep = (boxName, codeVal, refText) => ({
    name: boxName,
    type: 'BARCODE',
    fromCsv: true,
    refName: refText || '',
    isFullFrame: true,
    x: 0, y: 0, w: 640, h: 480,
    baseW: 640, baseH: 480,
    bakerySamples: [],
    bakeryThreshold: 80,
    expectedBarcode: codeVal,
    expectedOcrText: '',
    ocrMatchMode: 'EXACT'
  });

  let updatedCount = 0;

  allParts.forEach(partNo => {
    const rawCodes = findTableRecord(csvTableA, partNo) || [];
    const codesFromBottom = rawCodes.slice().reverse();
    const bInfo = findTableRecord(csvTableB, partNo);
    let csvSteps = [];

    if (bInfo) {
      const activeBoxes = [
        { name: '外箱', ref: bInfo.outerRef },
        { name: '内箱', ref: bInfo.innerRef },
        { name: '小箱', ref: bInfo.smallRef }
      ].filter(b => isValidRef(b.ref));

      if (activeBoxes.length > 0 && codesFromBottom.length > 0) {
        const uniqueRefs = [];
        activeBoxes.forEach(b => {
          if (!uniqueRefs.includes(b.ref)) uniqueRefs.push(b.ref);
        });

        if (codesFromBottom.length === activeBoxes.length) {
          csvSteps = activeBoxes.map((b, idx) => makeStep(b.name, codesFromBottom[idx], b.ref));
        } else if (codesFromBottom.length === uniqueRefs.length) {
          const refCodeMap = {};
          uniqueRefs.forEach((rStr, idx) => { refCodeMap[rStr] = codesFromBottom[idx]; });
          csvSteps = activeBoxes.map(b => makeStep(b.name, refCodeMap[b.ref], b.ref));
        } else if (codesFromBottom.length === 1) {
          csvSteps = activeBoxes.map(b => makeStep(b.name, codesFromBottom[0], b.ref));
        } else {
          csvSteps = activeBoxes.map((b, idx) =>
            makeStep(b.name, codesFromBottom[Math.min(idx, codesFromBottom.length - 1)], b.ref)
          );
        }
      }
    } else if (codesFromBottom.length > 0) {
      csvSteps = codesFromBottom.slice(0, 3).map((c, idx) =>
        makeStep(BOX_NAMES[idx] || `コード ${idx + 1}`, c, '')
      );
    }

    const existingSteps = (storedProfiles[partNo] && storedProfiles[partNo].stepsData) ? storedProfiles[partNo].stepsData : [];
    const customSteps = existingSteps.filter(s => !s.fromCsv);

    if (csvSteps.length > 0 || customSteps.length > 0) {
      storedProfiles[partNo] = { stepsData: [...csvSteps, ...customSteps] };
      updatedCount++;
    }
  });

  await idbSet(STORAGE_KEY, storedProfiles);
  return updatedCount;
}

// 現在の全データをクラウド（Googleドライブ）へアップロード
async function pushToGasCloud(silent = true) {
  if (!gasSyncConfig.url) {
    if (!silent) alert('先にGoogle Apps ScriptのウェブアプリURLを入力してください。');
    return false;
  }

  if (!silent) showSyncToastBanner('☁️ Googleドライブへ全データを送信中...', 'info');

  try {
    const syncTs = Date.now();
    const updatedStr = new Date().toLocaleString('ja-JP');
    const payload = {
      syncTimestamp: syncTs,
      updatedAtStr: updatedStr,
      profiles: (await idbGetRaw(STORAGE_KEY)) || {},
      materialMasters: (await idbGetRaw(MATERIAL_MASTER_KEY)) || {},
      csvTableA,
      csvTableB,
      qrRangeConfig,
      audioConfig
    };

    const res = await fetch(gasSyncConfig.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      redirect: 'follow',
      credentials: 'omit',
      referrerPolicy: 'no-referrer'
    });

    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const result = await res.json();
    if (result && result.status === 'ok') {
      gasSyncConfig.lastRemoteTimestamp = syncTs;
      updateGasSyncStatusUI(`✅ クラウド保存完了 (${updatedStr})`, false);
      showSyncToastBanner(`☁️ Googleドライブへ保存しました (${updatedStr})`, 'ok');
      if (!silent) {
        playBuzzerPattern('OK');
        alert(`☁️ 現在の全マスター・設定をGoogleドライブへ送信しました！\n他デバイスでも自動的に最新データが読み込まれます。`);
      }
      return true;
    } else {
      throw new Error('GAS応答エラー');
    }
  } catch (err) {
    console.warn('GAS Sync Push Error:', err);
    updateGasSyncStatusUI(`⚠️ 送信エラー: ${err.message}`, true);
    if (!silent) {
      alert(`Googleドライブへの送信に失敗しました。\n詳細: ${err.message}`);
    }
    return false;
  }
}

// ★ 「品番設定を保存」ボタンが押されたときのみクラウド送信を実行する厳格制御 ★
let allowPartSavePush = false;
function triggerAutoPushToGas(explicitFromPartSave = false) {
  if (!gasSyncConfig.url || !gasSyncConfig.autoPushOnSave) return;

  // 呼び出し元が「品番設定保存（saveCurrentAdminProfileExplicit）」でない場合は自動送信しない
  const stack = (new Error()).stack || '';
  const isPartSaveCaller = explicitFromPartSave === true || allowPartSavePush || stack.includes('saveCurrentAdminProfileExplicit');
  if (!isPartSaveCaller) {
    return;
  }

  clearTimeout(gasAutoPushTimer);
  gasAutoPushTimer = setTimeout(() => {
    pushToGasCloud(true);
  }, 500);
}

// app_admin.js の「💾 この品番の設定を保存」ボタン実行時のみ自動送信フラグを有効化
function hookExplicitPartSaveButton() {
  if (typeof window.saveCurrentAdminProfileExplicit === 'function' && !window._isPartSaveHooked) {
    const origSave = window.saveCurrentAdminProfileExplicit;
    window.saveCurrentAdminProfileExplicit = async function(...args) {
      allowPartSavePush = true;
      try {
        const res = await origSave.apply(this, args);
        triggerAutoPushToGas(true);
        return res;
      } finally {
        allowPartSavePush = false;
      }
    };
    window._isPartSaveHooked = true;
  }
}

// =========================================================
// 🔤 文字列正規化 ＆ O/0 および 1/I あいまい一致解決
// =========================================================
function normalizeCodeString(str) {
  if (!str) return '';
  const cleaned = String(str).normalize('NFKC').trim();
  return isIgnoreCase ? cleaned.toUpperCase() : cleaned;
}

function unifyAmbiguousCharsKey(str) {
  let s = normalizeCodeString(str);
  if (isIgnoreOandZero) {
    s = s.replace(/[Oo0]/g, '0');
  }
  if (isIgnoreOneAndI) {
    s = s.replace(/[1Iil|]/g, '1');
  }
  return s;
}

function findMatchingMasterPart(rawPartNo, storedProfiles) {
  const cleaned = normalizeCodeString(rawPartNo);
  if (!cleaned || !storedProfiles) return null;

  if (storedProfiles[cleaned]) return cleaned;

  if (isIgnoreOandZero || isIgnoreOneAndI) {
    const targetUnified = unifyAmbiguousCharsKey(cleaned);
    const keys = Object.keys(storedProfiles);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (unifyAmbiguousCharsKey(k) === targetUnified) {
        return k;
      }
    }
  }
  return null;
}

// =========================================================
// 👤 作業者ID管理（トップ画面復帰時リセット ＆ QRコード読取モーダル）
// =========================================================
function isWorkerRegistered() {
  const lbl = document.getElementById('lblWorker');
  if (!lbl) return false;
  const txt = lbl.textContent.trim();
  return txt !== '' && txt !== '未登録';
}

function clearWorkerRegistration() {
  const lbl = document.getElementById('lblWorker');
  if (lbl) {
    lbl.textContent = '未登録';
    lbl.style.color = 'var(--danger)';
  }
  const inp = document.getElementById('txtWorkerInput');
  if (inp) inp.value = '';
}

function setWorkerRegisteredValue(val) {
  const cleaned = String(val || '').normalize('NFKC').trim();
  if (!cleaned) return false;
  const lbl = document.getElementById('lblWorker');
  if (lbl) {
    lbl.textContent = cleaned;
    lbl.style.color = 'var(--success)';
  }
  const inp = document.getElementById('txtWorkerInput');
  if (inp) inp.value = '';
  const modalInp = document.getElementById('txtModalWorkerInput');
  if (modalInp) modalInp.value = '';
  playBuzzerPattern('OK');
  return true;
}

function registerWorker() {
  blurActiveInput();
  const val = document.getElementById('txtWorkerInput')?.value.trim();
  if (!val) {
    openWorkerQrModal(false);
    return;
  }
  setWorkerRegisteredValue(val);
}

function injectWorkerModalUI() {
  const workerInp = document.getElementById('txtWorkerInput');
  if (workerInp && !document.getElementById('btnOpenWorkerQr')) {
    const qrBtn = document.createElement('button');
    qrBtn.id = 'btnOpenWorkerQr';
    qrBtn.type = 'button';
    qrBtn.className = 'btn btn-dark';
    qrBtn.style.cssText = 'padding:4px 8px; font-size:0.78rem;';
    qrBtn.textContent = '📷 QR読取';
    qrBtn.onclick = () => openWorkerQrModal(false);
    workerInp.parentNode.appendChild(qrBtn);
  }

  const oldStyle = document.getElementById('qrScannerFullFrameStyle');
  if (oldStyle) oldStyle.remove();

  if (!document.getElementById('workerAuthModal')) {
    const modal = document.createElement('div');
    modal.id = 'workerAuthModal';
    modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.72); z-index:1100; display:none; align-items:center; justify-content:center; padding:16px;';
    modal.innerHTML = `
      <div class="card" style="max-width:480px; width:100%; display:flex; flex-direction:column; gap:12px; border:2px solid var(--primary);">
        <div class="card-title" style="margin-bottom:0;">👤 作業者ID（担当者コード）の登録</div>
        <p id="workerModalNotice" style="font-size:0.85rem; color:var(--danger); font-weight:700;">
          ⚠️ 検査を開始するには、先に作業者IDを登録してください。
        </p>

        <div style="display:flex; gap:8px;">
          <input type="text" id="txtModalWorkerInput" placeholder="作業者IDを手入力 または 外付けリーダーで読取" style="flex:1;" autocomplete="off">
          <button type="button" class="btn btn-primary" onclick="submitModalWorkerInput()">登録して進む</button>
        </div>

        <div style="display:flex; gap:8px;">
          <button type="button" class="btn btn-success" id="btnStartWorkerQrCam" style="flex:1;" onclick="startWorkerQrCamera()">📷 カメラで作業者QR / バーコードを読取</button>
          <button type="button" class="btn btn-danger" id="btnStopWorkerQrCam" style="display:none;" onclick="stopWorkerQrCamera()">⏹ カメラ停止</button>
        </div>

        <div id="workerQrCamBox" style="display:none; width:100%; max-width:380px; margin:0 auto; aspect-ratio:4/3; background:#000; border-radius:8px; overflow:hidden;">
          <div id="workerQrReader" style="width:100%; height:100%;"></div>
        </div>

        <div style="display:flex; justify-content:flex-end; margin-top:4px;">
          <button type="button" class="btn" onclick="closeWorkerQrModal()">閉じる</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    const modalInp = document.getElementById('txtModalWorkerInput');
    modalInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitModalWorkerInput();
      }
    });
  }
}

async function openWorkerQrModal(autoStartCam = true, nextTargetPage = null) {
  blurActiveInput();
  injectWorkerModalUI();
  pendingNavigatePageAfterWorker = nextTargetPage;
  const notice = document.getElementById('workerModalNotice');
  if (notice) {
    notice.style.display = nextTargetPage ? 'block' : 'none';
  }
  document.getElementById('workerAuthModal').style.display = 'flex';
  if (autoStartCam) {
    await startWorkerQrCamera();
  }
}

async function closeWorkerQrModal() {
  await stopWorkerQrCamera();
  const modal = document.getElementById('workerAuthModal');
  if (modal) modal.style.display = 'none';
  pendingNavigatePageAfterWorker = null;
}

async function submitModalWorkerInput() {
  blurActiveInput();
  const val = document.getElementById('txtModalWorkerInput')?.value.trim();
  if (!val) return alert('作業者IDを入力するか、QRコードを読み取ってください');
  await completeWorkerModalRegistration(val);
}

async function completeWorkerModalRegistration(workerCode) {
  const next = pendingNavigatePageAfterWorker;
  await closeWorkerQrModal();
  if (setWorkerRegisteredValue(workerCode)) {
    speakText('作業者を登録しました');
    if (next && typeof navigateTo === 'function') {
      await navigateTo(next);
    }
  }
}

async function startWorkerQrCamera() {
  blurActiveInput();
  await stopWorkerQrCamera();
  isWorkerQrLocked = false;

  const box = document.getElementById('workerQrCamBox');
  const stopBtn = document.getElementById('btnStopWorkerQrCam');
  if (box) box.style.display = 'block';
  if (stopBtn) stopBtn.style.display = 'inline-flex';

  workerQrScanner = new Html5Qrcode('workerQrReader');
  workerQrScanner.start(
    { facingMode: 'environment' },
    { fps: 15, qrbox: { width: 220, height: 150 } },
    (decodedText) => {
      if (isWorkerQrLocked) return;
      const cleaned = String(decodedText || '').normalize('NFKC').trim();
      if (!cleaned) return;
      isWorkerQrLocked = true;
      completeWorkerModalRegistration(cleaned);
    },
    () => {}
  ).catch(err => {
    alert('作業者QR読取カメラの起動に失敗しました: ' + err);
    stopWorkerQrCamera();
  });
}

async function stopWorkerQrCamera() {
  if (workerQrScanner) {
    try {
      if (workerQrScanner.isScanning) await workerQrScanner.stop();
      await workerQrScanner.clear();
    } catch (e) {}
    workerQrScanner = null;
  }
  const box = document.getElementById('workerQrCamBox');
  const stopBtn = document.getElementById('btnStopWorkerQrCam');
  if (box) box.style.display = 'none';
  if (stopBtn) stopBtn.style.display = 'none';
}

// =========================================================
// ⚙️ 管理画面への拡張設定UI（GASクラウド同期 ／ 文字同一視 ／ シルエット ／ OCR初期値）自動挿入
// =========================================================
function injectCustomAdminSettingsUI() {
  const numQrStart = document.getElementById('numQrStart');
  if (!numQrStart) return;
  const card = numQrStart.closest('.card');
  if (!card) return;

  const titleEl = card.querySelector('.card-title');
  if (titleEl) {
    titleEl.textContent = '③ システム共通・読取ルール設定（QR桁数 ／ 文字同一視 ／ OCR初期値 ／ 👻半透明シルエット）';
  }

  // Googleドライブ (GAS) マルチデバイス自動同期設定カードを挿入
  if (!document.getElementById('gasCloudSyncCard')) {
    const syncCard = document.createElement('div');
    syncCard.id = 'gasCloudSyncCard';
    syncCard.className = 'card';
    syncCard.style.border = '2px solid #90caf9';
    syncCard.innerHTML = `
      <div class="card-title" style="color:#0d47a1; border-left-color:#0d47a1;">
        ☁️ Googleドライブ（GAS）マルチデバイス自動同期 ＆ 実績ログ自動送信設定
      </div>
      <p style="font-size:0.82rem; color:var(--muted); margin-bottom:8px;">
        発行した Google Apps Script のウェブアプリURL（<code>https://script.google.com/macros/s/.../exec</code>）を登録すると、スプレッドシートの<strong>Aの表・Bの表・マスターが自動受信</strong>され、<strong>検査OK/NG結果も自動記録</strong>されます。
      </p>

      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:8px;">
        <input type="text" id="txtGasSyncUrl" placeholder="https://script.google.com/macros/s/〇〇〇/exec を貼り付け" style="flex:1; min-width:240px;">
        <button type="button" class="btn btn-primary" onclick="saveGasSyncSettings(true)">💾 URL保存＆テスト接続</button>
      </div>

      <div style="display:flex; gap:14px; flex-wrap:wrap; align-items:center; background:#f0f7ff; padding:8px 12px; border-radius:8px; margin-bottom:8px; font-size:0.83rem;">
        <label style="display:flex; align-items:center; gap:5px; font-weight:700; cursor:pointer;">
          <input type="checkbox" id="chkGasAutoStart" checked onchange="saveGasSyncSettings(false)"> 起動時・トップ復帰時に自動で最新データを受信
        </label>
        <label style="display:flex; align-items:center; gap:5px; font-weight:700; cursor:pointer;">
          <input type="checkbox" id="chkGasAutoPush" checked onchange="saveGasSyncSettings(false)"> 「この品番の設定を保存」を押したときのみ自動でクラウドへ送信
        </label>
      </div>

      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
        <div style="font-size:0.8rem; font-weight:700;">
          同期ステータス: <span id="lblGasSyncStatus" style="color:var(--muted);">未設定</span>
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button type="button" class="btn btn-success" style="padding:6px 12px; font-size:0.82rem;" onclick="syncFromGasCloud(false)">📥 今すぐクラウドから受信</button>
          <button type="button" class="btn btn-dark" style="padding:6px 12px; font-size:0.82rem;" onclick="pushToGasCloud(false)">📤 今すぐクラウドへ送信</button>
        </div>
      </div>
    `;
    card.parentNode.insertBefore(syncCard, card.nextSibling);
  }

  if (!document.getElementById('ignoreCaseSettingRow')) {
    const caseRow = document.createElement('div');
    caseRow.id = 'ignoreCaseSettingRow';
    caseRow.style.cssText = 'margin-top: 12px; padding-top: 12px; border-top: 1px dashed var(--border); display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px;';
    caseRow.innerHTML = `
      <div>
        <strong style="font-size:0.9rem; color:var(--primary-dark);">🔤 アルファベットの大文字・小文字の判定</strong>
        <div style="font-size:0.78rem; color:var(--muted);">ONにすると、バーコードや品番の「abc」と「ABC」を同じ文字として合格判定します</div>
      </div>
      <button type="button" class="btn" id="btnToggleIgnoreCase" onclick="toggleIgnoreCaseSetting()" style="min-width: 260px;"></button>
    `;
    card.appendChild(caseRow);
  }

  if (!document.getElementById('ignoreOZeroSettingRow')) {
    const ozeroRow = document.createElement('div');
    ozeroRow.id = 'ignoreOZeroSettingRow';
    ozeroRow.style.cssText = 'margin-top: 12px; padding-top: 12px; border-top: 1px dashed var(--border); display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px;';
    ozeroRow.innerHTML = `
      <div>
        <strong style="font-size:0.9rem; color:var(--primary-dark);">🔄 OCR読取時の「O（オー）」と「0（ゼロ）」の区別</strong>
        <div style="font-size:0.78rem; color:var(--muted);">ONにすると、OCRで英字の「O」と数字の「0」が入れ替わって認識されても同じ品番として判定します</div>
      </div>
      <button type="button" class="btn" id="btnToggleIgnoreOZero" onclick="toggleIgnoreOZeroSetting()" style="min-width: 260px;"></button>
    `;
    card.appendChild(ozeroRow);
  }

  if (!document.getElementById('ignoreOneISettingRow')) {
    const oneIRow = document.createElement('div');
    oneIRow.id = 'ignoreOneISettingRow';
    oneIRow.style.cssText = 'margin-top: 12px; padding-top: 12px; border-top: 1px dashed var(--border); display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px;';
    oneIRow.innerHTML = `
      <div>
        <strong style="font-size:0.9rem; color:var(--primary-dark);">🔄 OCR読取時の「1（数字）」と「I（アイ）/ l（エル）」の区別</strong>
        <div style="font-size:0.78rem; color:var(--muted);">ONにすると、OCRで数字の「1」と英字の「I」「l」が入れ替わって認識されても同じ品番として判定します</div>
      </div>
      <button type="button" class="btn" id="btnToggleIgnoreOneI" onclick="toggleIgnoreOneISetting()" style="min-width: 260px;"></button>
    `;
    card.appendChild(oneIRow);
  }

  if (!document.getElementById('ghostGuideSettingRow')) {
    const ghostRow = document.createElement('div');
    ghostRow.id = 'ghostGuideSettingRow';
    ghostRow.style.cssText = 'margin-top: 12px; padding-top: 12px; border-top: 1px dashed var(--border); display: flex; flex-direction: column; gap: 8px;';
    ghostRow.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
        <div>
          <strong style="font-size:0.9rem; color:var(--ai-color);">👻 パン屋AIの半透明シルエット（ゴーストガイド）表示</strong>
          <div style="font-size:0.78rem; color:var(--muted);">ONにすると、手持ち撮影でも同じ距離・向きに合わせやすいようカメラ画面に良品シルエットを半透明で重ねて表示します</div>
        </div>
        <button type="button" class="btn" id="btnToggleGhostGuide" onclick="toggleGhostGuideSetting()" style="min-width: 260px;"></button>
      </div>

      <div style="background:#fdfbfe; border:1px solid #ce93d8; border-radius:8px; padding:10px; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px;">
        <div class="slider-row" style="flex:1; min-width:240px;">
          <label style="width:210px; font-weight:700; color:var(--ai-color);">💧 シルエットの不透明度・濃さ (<span id="lblAdminGhostOpacity">35</span>%):</label>
          <input type="range" id="rngAdminGhostOpacity" min="10" max="75" step="5" value="35" oninput="onGhostOpacitySliderChange(this.value)">
        </div>
        <span style="font-size:0.76rem; color:var(--muted);">※低いほど薄く(透ける)、高いほど濃く表示されます（推奨: 30%〜40%）</span>
      </div>
    `;
    card.appendChild(ghostRow);
  }

  if (!document.getElementById('ocrDefaultSettingRow')) {
    const ocrRow = document.createElement('div');
    ocrRow.id = 'ocrDefaultSettingRow';
    ocrRow.style.cssText = 'margin-top: 12px; padding-top: 12px; border-top: 1px dashed var(--border); display: flex; flex-direction: column; gap: 8px;';
    ocrRow.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px;">
        <div>
          <strong style="font-size:0.9rem; color:var(--primary-dark);">🔤 文字(OCR)読取の初期値設定（枠サイズ・影除去感度）</strong>
          <div style="font-size:0.78rem; color:var(--muted);">品番OCRカメラを起動した時に最初からセットされる検査枠の幅・高さ・影除去感度を設定します</div>
        </div>
        <div style="display:flex; gap:6px;">
          <button type="button" class="btn btn-primary" onclick="saveOcrDefaultConfig()">OCR初期値を保存</button>
          <button type="button" class="btn" onclick="resetOcrDefaultConfig()">標準に戻す</button>
        </div>
      </div>

      <div class="voice-grid" style="background:#f8fafc; border:1px solid var(--border); border-radius:8px; padding:10px; margin-top:2px;">
        <div class="slider-row">
          <label style="width:175px;">📏 初期・枠の横幅 (<span id="lblAdminOcrW">75</span>%):</label>
          <input type="range" id="rngAdminOcrW" min="25" max="95" step="1" value="75" oninput="document.getElementById('lblAdminOcrW').textContent=this.value">
        </div>
        <div class="slider-row">
          <label style="width:175px;">↕️ 初期・枠の高さ (<span id="lblAdminOcrH">14</span>%):</label>
          <input type="range" id="rngAdminOcrH" min="8" max="35" step="1" value="14" oninput="document.getElementById('lblAdminOcrH').textContent=this.value">
        </div>
        <div class="slider-row">
          <label style="width:175px;">☀️ 初期・影除去感度 (<span id="lblAdminOcrShadow">14</span>):</label>
          <input type="range" id="rngAdminOcrShadow" min="5" max="35" step="1" value="14" oninput="document.getElementById('lblAdminOcrShadow').textContent=this.value">
        </div>
      </div>
    `;
    card.appendChild(ocrRow);
  }

  applyGasSyncConfigToUI();
  updateIgnoreCaseUI();
  updateIgnoreOZeroUI();
  updateIgnoreOneIUI();
  updateGhostGuideUI();
  applyOcrDefaultToUI();
}

function applyGasSyncConfigToUI() {
  const urlInp = document.getElementById('txtGasSyncUrl');
  const chkStart = document.getElementById('chkGasAutoStart');
  const chkPush = document.getElementById('chkGasAutoPush');
  const lbl = document.getElementById('lblGasSyncStatus');

  if (urlInp) urlInp.value = gasSyncConfig.url || '';
  if (chkStart) chkStart.checked = gasSyncConfig.autoSyncOnStart !== false;
  if (chkPush) chkPush.checked = gasSyncConfig.autoPushOnSave !== false;
  if (lbl) lbl.textContent = gasSyncConfig.url ? (gasSyncConfig.lastSyncStatus || '設定済み') : '未設定';
}

function updateIgnoreCaseUI() {
  const btn = document.getElementById('btnToggleIgnoreCase');
  if (!btn) return;
  if (isIgnoreCase) {
    btn.className = 'btn btn-success';
    btn.textContent = '✅ 大文字・小文字を無視: ON (同一視)';
  } else {
    btn.className = 'btn btn-dark';
    btn.textContent = '❌ 大文字・小文字を無視: OFF (厳密に区別)';
  }
}

function toggleIgnoreCaseSetting() {
  blurActiveInput();
  isIgnoreCase = !isIgnoreCase;
  localStorage.setItem(CASE_CONFIG_KEY, JSON.stringify(isIgnoreCase));
  saveAudioSettings();
  updateIgnoreCaseUI();
}

function updateIgnoreOZeroUI() {
  const btn = document.getElementById('btnToggleIgnoreOZero');
  if (!btn) return;
  if (isIgnoreOandZero) {
    btn.className = 'btn btn-success';
    btn.textContent = '✅ O(オー)と0(ゼロ)を無視: ON (同一視)';
  } else {
    btn.className = 'btn btn-dark';
    btn.textContent = '❌ O(オー)と0(ゼロ)を無視: OFF (厳密に区別)';
  }
}

function toggleIgnoreOZeroSetting() {
  blurActiveInput();
  isIgnoreOandZero = !isIgnoreOandZero;
  localStorage.setItem(OZERO_CONFIG_KEY, JSON.stringify(isIgnoreOandZero));
  saveAudioSettings();
  updateIgnoreOZeroUI();
}

function updateIgnoreOneIUI() {
  const btn = document.getElementById('btnToggleIgnoreOneI');
  if (!btn) return;
  if (isIgnoreOneAndI) {
    btn.className = 'btn btn-success';
    btn.textContent = '✅ 1(数字)とI(アイ)を無視: ON (同一視)';
  } else {
    btn.className = 'btn btn-dark';
    btn.textContent = '❌ 1(数字)とI(アイ)を無視: OFF (厳密に区別)';
  }
}

function toggleIgnoreOneISetting() {
  blurActiveInput();
  isIgnoreOneAndI = !isIgnoreOneAndI;
  localStorage.setItem(ONE_I_CONFIG_KEY, JSON.stringify(isIgnoreOneAndI));
  saveAudioSettings();
  updateIgnoreOneIUI();
}

function updateGhostGuideUI() {
  const btn = document.getElementById('btnToggleGhostGuide');
  const rng = document.getElementById('rngAdminGhostOpacity');
  const lbl = document.getElementById('lblAdminGhostOpacity');
  const op = ghostGuideConfig.opacity ?? 35;

  if (btn) {
    if (ghostGuideConfig.enabled) {
      btn.className = 'btn btn-ai';
      btn.textContent = `👻 半透明シルエット表示: ON (濃さ ${op}%)`;
    } else {
      btn.className = 'btn btn-dark';
      btn.textContent = '👻 半透明シルエット表示: OFF (非表示)';
    }
  }
  if (rng) rng.value = op;
  if (lbl) lbl.textContent = op;
}

function toggleGhostGuideSetting() {
  blurActiveInput();
  ghostGuideConfig.enabled = !ghostGuideConfig.enabled;
  localStorage.setItem(GHOST_CONFIG_KEY, JSON.stringify(ghostGuideConfig));
  saveAudioSettings();
  updateGhostGuideUI();
  if (typeof drawAdminCanvas === 'function') drawAdminCanvas();
  if (typeof drawMaterialCanvas === 'function') drawMaterialCanvas();
}

function onGhostOpacitySliderChange(val) {
  const op = Math.max(10, Math.min(75, parseInt(val, 10) || 35));
  ghostGuideConfig.opacity = op;
  localStorage.setItem(GHOST_CONFIG_KEY, JSON.stringify(ghostGuideConfig));
  saveAudioSettings();
  updateGhostGuideUI();
  if (typeof drawAdminCanvas === 'function') drawAdminCanvas();
  if (typeof drawMaterialCanvas === 'function') drawMaterialCanvas();
}

function applyOcrDefaultToUI() {
  const w = ocrDefaultConfig.width ?? 75;
  const h = ocrDefaultConfig.height ?? 14;
  const s = ocrDefaultConfig.shadow ?? 14;

  const aW = document.getElementById('rngAdminOcrW');
  const aH = document.getElementById('rngAdminOcrH');
  const aS = document.getElementById('rngAdminOcrShadow');
  if (aW) { aW.value = w; document.getElementById('lblAdminOcrW').textContent = w; }
  if (aH) { aH.value = h; document.getElementById('lblAdminOcrH').textContent = h; }
  if (aS) { aS.value = s; document.getElementById('lblAdminOcrShadow').textContent = s; }

  const wW = document.getElementById('rngOcrW');
  const wH = document.getElementById('rngOcrH');
  const wS = document.getElementById('rngOcrShadow');
  if (wW) { wW.value = w; document.getElementById('lblOcrW').textContent = w; }
  if (wH) { wH.value = h; document.getElementById('lblOcrH').textContent = h; }
  if (wS) { wS.value = s; document.getElementById('lblOcrShadow').textContent = s; }

  const guide = document.getElementById('ocrRoiGuide');
  if (guide) {
    guide.style.width = w + '%';
    guide.style.height = h + '%';
  }
}

function saveOcrDefaultConfig() {
  blurActiveInput();
  const w = parseInt(document.getElementById('rngAdminOcrW')?.value, 10) || 75;
  const h = parseInt(document.getElementById('rngAdminOcrH')?.value, 10) || 14;
  const s = parseInt(document.getElementById('rngAdminOcrShadow')?.value, 10) || 14;

  ocrDefaultConfig = { width: w, height: h, shadow: s };
  localStorage.setItem(OCR_CONFIG_KEY, JSON.stringify(ocrDefaultConfig));
  saveAudioSettings();
  applyOcrDefaultToUI();
  alert(`OCR初期値を保存しました。\n・枠の横幅: ${w}%\n・枠の高さ: ${h}%\n・影除去感度: ${s}`);
}

function resetOcrDefaultConfig() {
  blurActiveInput();
  ocrDefaultConfig = { width: 75, height: 14, shadow: 14 };
  localStorage.setItem(OCR_CONFIG_KEY, JSON.stringify(ocrDefaultConfig));
  saveAudioSettings();
  applyOcrDefaultToUI();
  alert('OCR初期値を標準（横幅:75% / 高さ:14% / 影除去感度:14）に戻しました。');
}

function hookPartOcrScannerStart() {
  if (typeof window.startPartOcrScanner === 'function' && !window._isOcrStartHooked) {
    const origStart = window.startPartOcrScanner;
    window.startPartOcrScanner = async function(...args) {
      applyOcrDefaultToUI();
      return await origStart.apply(this, args);
    };
    window._isOcrStartHooked = true;
  }
}

async function loadSavedConfigs() {
  try {
    csvTableA = (await idbGet(TABLE_A_KEY)) || {};
    csvTableB = (await idbGet(TABLE_B_KEY)) || {};

    qrRangeConfig = JSON.parse(localStorage.getItem(QR_CONFIG_KEY) || '{"start":null,"end":null}');
    if (qrRangeConfig.start) document.getElementById('numQrStart').value = qrRangeConfig.start;
    if (qrRangeConfig.end) document.getElementById('numQrEnd').value = qrRangeConfig.end;

    const savedCase = localStorage.getItem(CASE_CONFIG_KEY);
    if (savedCase !== null) isIgnoreCase = JSON.parse(savedCase);

    const savedOZero = localStorage.getItem(OZERO_CONFIG_KEY);
    if (savedOZero !== null) isIgnoreOandZero = JSON.parse(savedOZero);

    const savedOneI = localStorage.getItem(ONE_I_CONFIG_KEY);
    if (savedOneI !== null) isIgnoreOneAndI = JSON.parse(savedOneI);

    const savedOcr = JSON.parse(localStorage.getItem(OCR_CONFIG_KEY) || 'null');
    if (savedOcr) ocrDefaultConfig = Object.assign(ocrDefaultConfig, savedOcr);

    const savedGhost = JSON.parse(localStorage.getItem(GHOST_CONFIG_KEY) || 'null');
    if (savedGhost) ghostGuideConfig = Object.assign(ghostGuideConfig, savedGhost);

    const savedGas = JSON.parse(localStorage.getItem(GAS_SYNC_CONFIG_KEY) || 'null');
    if (savedGas) gasSyncConfig = Object.assign(gasSyncConfig, savedGas);

    const savedAudio = JSON.parse(localStorage.getItem(AUDIO_CONFIG_KEY) || 'null');
    if (savedAudio) audioConfig = Object.assign(audioConfig, savedAudio);

    if (audioConfig.ignoreCase !== undefined && savedCase === null) isIgnoreCase = audioConfig.ignoreCase;
    if (audioConfig.ignoreOandZero !== undefined && savedOZero === null) isIgnoreOandZero = audioConfig.ignoreOandZero;
    if (audioConfig.ignoreOneAndI !== undefined && savedOneI === null) isIgnoreOneAndI = audioConfig.ignoreOneAndI;
    if (audioConfig.ocrDefaultConfig && !savedOcr) ocrDefaultConfig = Object.assign(ocrDefaultConfig, audioConfig.ocrDefaultConfig);
    if (audioConfig.ghostGuideConfig && !savedGhost) ghostGuideConfig = Object.assign(ghostGuideConfig, audioConfig.ghostGuideConfig);

    applyAudioConfigToUI();
  } catch (e) {
    console.error('Config load failed:', e);
  }
  injectWorkerModalUI();
  injectCustomAdminSettingsUI();
  hookPartOcrScannerStart();
  hookExplicitPartSaveButton();
  initSpeechVoices();
  flushPendingInspectionLogsToGas();
}

function initSpeechVoices() {
  if (!('speechSynthesis' in window)) return;
  const populate = () => {
    const all = window.speechSynthesis.getVoices() || [];
    const jaVoices = all.filter(v => v.lang && (v.lang.includes('ja') || v.lang.includes('JP')));
    const otherVoices = all.filter(v => !v.lang || (!v.lang.includes('ja') && !v.lang.includes('JP')));
    availableVoices = [...jaVoices, ...otherVoices];

    const sel = document.getElementById('selVoiceURI');
    if (!sel) return;
    sel.innerHTML = '<option value="">標準（端末デフォルト日本語音声）</option>' +
      availableVoices.map(v => `<option value="${v.voiceURI}">${v.name} (${v.lang})</option>`).join('');

    if (audioConfig.voiceURI) {
      sel.value = audioConfig.voiceURI;
    }
  };
  populate();
  window.speechSynthesis.onvoiceschanged = populate;
}

function applyAudioConfigToUI() {
  const rRate = document.getElementById('rngVoiceRate');
  const rPitch = document.getElementById('rngVoicePitch');
  const rVol = document.getElementById('rngVoiceVol');
  const sBuz = document.getElementById('selBuzzerPreset');
  if (rRate) { rRate.value = audioConfig.rate; document.getElementById('lblVoiceRate').textContent = audioConfig.rate; }
  if (rPitch) { rPitch.value = audioConfig.pitch; document.getElementById('lblVoicePitch').textContent = audioConfig.pitch; }
  if (rVol) { rVol.value = Math.round(audioConfig.volume * 100); document.getElementById('lblVoiceVol').textContent = Math.round(audioConfig.volume * 100); }
  if (sBuz) { sBuz.value = audioConfig.buzzerPreset || 'STANDARD'; }

  if (audioConfig.ocrDefaultConfig) {
    ocrDefaultConfig = Object.assign(ocrDefaultConfig, audioConfig.ocrDefaultConfig);
    localStorage.setItem(OCR_CONFIG_KEY, JSON.stringify(ocrDefaultConfig));
    applyOcrDefaultToUI();
  }
  if (audioConfig.ghostGuideConfig) {
    ghostGuideConfig = Object.assign(ghostGuideConfig, audioConfig.ghostGuideConfig);
    localStorage.setItem(GHOST_CONFIG_KEY, JSON.stringify(ghostGuideConfig));
    updateGhostGuideUI();
  }
  if (audioConfig.ignoreCase !== undefined) {
    isIgnoreCase = audioConfig.ignoreCase;
    localStorage.setItem(CASE_CONFIG_KEY, JSON.stringify(isIgnoreCase));
    updateIgnoreCaseUI();
  }
  if (audioConfig.ignoreOandZero !== undefined) {
    isIgnoreOandZero = audioConfig.ignoreOandZero;
    localStorage.setItem(OZERO_CONFIG_KEY, JSON.stringify(isIgnoreOandZero));
    updateIgnoreOZeroUI();
  }
  if (audioConfig.ignoreOneAndI !== undefined) {
    isIgnoreOneAndI = audioConfig.ignoreOneAndI;
    localStorage.setItem(ONE_I_CONFIG_KEY, JSON.stringify(isIgnoreOneAndI));
    updateIgnoreOneIUI();
  }
}

function onAudioSliderChange() {
  const rate = parseFloat(document.getElementById('rngVoiceRate').value) || 1.15;
  const pitch = parseFloat(document.getElementById('rngVoicePitch').value) || 1.0;
  const volPct = parseInt(document.getElementById('rngVoiceVol').value, 10) || 100;
  document.getElementById('lblVoiceRate').textContent = rate.toFixed(2);
  document.getElementById('lblVoicePitch').textContent = pitch.toFixed(2);
  document.getElementById('lblVoiceVol').textContent = volPct;
  saveAudioSettings();
}

// ローカル端末のみ保存（ここではクラウドへ自動送信しない）
function saveAudioSettings() {
  audioConfig.voiceURI = document.getElementById('selVoiceURI')?.value || '';
  audioConfig.rate = parseFloat(document.getElementById('rngVoiceRate')?.value) || 1.15;
  audioConfig.pitch = parseFloat(document.getElementById('rngVoicePitch')?.value) || 1.0;
  audioConfig.volume = (parseInt(document.getElementById('rngVoiceVol')?.value, 10) || 100) / 100;
  audioConfig.buzzerPreset = document.getElementById('selBuzzerPreset')?.value || 'STANDARD';
  audioConfig.ocrDefaultConfig = ocrDefaultConfig;
  audioConfig.ghostGuideConfig = ghostGuideConfig;
  audioConfig.ignoreCase = isIgnoreCase;
  audioConfig.ignoreOandZero = isIgnoreOandZero;
  audioConfig.ignoreOneAndI = isIgnoreOneAndI;
  localStorage.setItem(AUDIO_CONFIG_KEY, JSON.stringify(audioConfig));
}

function speakText(text) {
  if (!isSpeechEnabled || !('speechSynthesis' in window)) return;
  try {
    window.speechSynthesis.cancel();
    const uttr = new SpeechSynthesisUtterance(text);
    uttr.lang = 'ja-JP';
    uttr.rate = audioConfig.rate || 1.15;
    uttr.pitch = audioConfig.pitch || 1.0;
    uttr.volume = audioConfig.volume ?? 1.0;

    if (audioConfig.voiceURI && availableVoices.length > 0) {
      const matched = availableVoices.find(v => v.voiceURI === audioConfig.voiceURI);
      if (matched) uttr.voice = matched;
    }
    window.speechSynthesis.speak(uttr);
  } catch (e) {}
}

function toggleSpeech() {
  isSpeechEnabled = !isSpeechEnabled;
  document.getElementById('btnSpeechToggle').textContent = isSpeechEnabled ? '🔊 音声: ON' : '🔇 音声: OFF';
}

const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
function playTone(freq, dur, type = 'sine', delayMs = 0) {
  if (audioConfig.buzzerPreset === 'MUTE') return;
  setTimeout(() => {
    try {
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const osc = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      osc.type = type;
      osc.frequency.value = freq;
      g.gain.value = (audioConfig.volume ?? 1.0) * 0.35;
      osc.connect(g);
      g.connect(audioCtx.destination);
      osc.start();
      g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + dur);
      osc.stop(audioCtx.currentTime + dur);
    } catch (e) {}
  }, delayMs);
}

function playBuzzerPattern(kind) {
  const preset = audioConfig.buzzerPreset || 'STANDARD';
  if (preset === 'MUTE') return;

  if (kind === 'OK' || kind === 'COMPLETE') {
    if (preset === 'CHIME') {
      playTone(659.25, 0.16, 'sine', 0);
      playTone(523.25, 0.28, 'sine', 150);
    } else if (preset === 'DOUBLE') {
      playTone(1500, 0.08, 'sine', 0);
      playTone(1500, 0.10, 'sine', 100);
    } else {
      playTone(1400, 0.14, 'sine', 0);
    }
  } else {
    if (preset === 'CHIME') {
      playTone(240, 0.22, 'sawtooth', 0);
      playTone(200, 0.35, 'sawtooth', 220);
    } else if (preset === 'DOUBLE') {
      playTone(320, 0.12, 'square', 0);
      playTone(320, 0.12, 'square', 140);
      playTone(320, 0.22, 'square', 280);
    } else {
      playTone(280, 0.45, 'square', 0);
    }
  }
}

function testVoiceAndBuzzer(type) {
  blurActiveInput();
  if (type === 'OK') {
    playBuzzerPattern('OK');
    speakText('ステップ1合格、次は内箱のコードを読み取ってください');
  } else {
    playBuzzerPattern('NG');
    speakText('検査NG、外箱のコードを確認してください');
  }
}

function applyQrSubstring(rawStr, isQrFormat) {
  const norm = normalizeCodeString(rawStr);
  if (!isQrFormat) return norm;
  const s = qrRangeConfig.start ? parseInt(qrRangeConfig.start, 10) : null;
  const e = qrRangeConfig.end ? parseInt(qrRangeConfig.end, 10) : null;
  if (!s && !e) return norm;
  const startIdx = (s && s >= 1) ? (s - 1) : 0;
  const endIdx = (e && e >= 1) ? e : norm.length;
  if (startIdx >= norm.length) return norm;
  return norm.substring(startIdx, endIdx);
}

// ローカル端末のみ保存（ここではクラウドへ自動送信しない）
function saveQrRangeConfig() {
  blurActiveInput();
  const s = parseInt(document.getElementById('numQrStart').value, 10);
  const e = parseInt(document.getElementById('numQrEnd').value, 10);
  qrRangeConfig = {
    start: (!isNaN(s) && s >= 1) ? s : null,
    end: (!isNaN(e) && e >= 1) ? e : null
  };
  localStorage.setItem(QR_CONFIG_KEY, JSON.stringify(qrRangeConfig));
  alert(`QRコード読取範囲を保存しました（開始: ${qrRangeConfig.start || '先頭'} 〜 終了: ${qrRangeConfig.end || '末尾'}）\n※クラウドへ反映するには「この品番の設定を保存」または「今すぐクラウドへ送信」を押してください。`);
}

function resetQrRangeConfig() {
  blurActiveInput();
  qrRangeConfig = { start: null, end: null };
  document.getElementById('numQrStart').value = '';
  document.getElementById('numQrEnd').value = '';
  localStorage.setItem(QR_CONFIG_KEY, JSON.stringify(qrRangeConfig));
  alert('QRコードの桁数設定を解除しました（全桁読取）。');
}

async function toggleTorch() {
  const stream = camStream || window.partOcrStream;
  if (!stream) return alert('カメラ起動中に使用できます');
  const track = stream.getVideoTracks()[0];
  if (!track) return;
  try {
    isTorchOn = !isTorchOn;
    await track.applyConstraints({ advanced: [{ torch: isTorchOn }] });
  } catch (e) {
    alert('この端末・ブラウザは背面ライト制御に対応していません');
  }
}

function triggerBorderFlash(type) {
  const el = document.getElementById('borderFlash');
  el.className = type === 'OK' ? 'flash-ok' : 'flash-ng';
  setTimeout(() => { el.className = ''; }, 450);
}

function updateCounterUI() {
  document.getElementById('cntOkVal').textContent = countOK;
  document.getElementById('cntNgVal').textContent = countNG;
  const total = countOK + countNG;
  document.getElementById('cntRateVal').textContent = total > 0 ? Math.round((countOK / total) * 100) + '%' : '0%';
}

// =========================================================
// 📊 検査実績ログ記録（ローカル保存 ＆ スプレッドシート即時自動送信・オフライン再送）
// =========================================================
function getOrCreateDeviceId() {
  let devId = localStorage.getItem(DEVICE_ID_KEY);
  if (!devId) {
    devId = 'DEV-' + Math.random().toString(36).substring(2, 6).toUpperCase();
    localStorage.setItem(DEVICE_ID_KEY, devId);
  }
  return devId;
}

function recordInspectionLog(partNo, result, note) {
  const worker = document.getElementById('lblWorker')?.textContent || '未登録';
  const entry = {
    date: new Date().toLocaleString('ja-JP'),
    deviceId: getOrCreateDeviceId(),
    worker,
    partNo: partNo || '未選択',
    result,
    note
  };

  // 1. 端末内ローカル履歴へ保存（CSV出力用）
  const logs = JSON.parse(localStorage.getItem(LOG_STORAGE_KEY) || '[]');
  logs.unshift(entry);
  localStorage.setItem(LOG_STORAGE_KEY, JSON.stringify(logs.slice(0, 1000)));

  // 2. GAS未送信キューへ追加して即時送信を実行
  if (gasSyncConfig && gasSyncConfig.url) {
    const pending = JSON.parse(localStorage.getItem(PENDING_GAS_LOGS_KEY) || '[]');
    pending.push(entry);
    localStorage.setItem(PENDING_GAS_LOGS_KEY, JSON.stringify(pending.slice(-500)));
    flushPendingInspectionLogsToGas();
  }
}

let isFlushingGasLogs = false;
async function flushPendingInspectionLogsToGas() {
  if (isFlushingGasLogs || !gasSyncConfig || !gasSyncConfig.url) return;
  const pending = JSON.parse(localStorage.getItem(PENDING_GAS_LOGS_KEY) || '[]');
  if (pending.length === 0) return;

  isFlushingGasLogs = true;
  const batch = pending.slice();

  try {
    const bodyStr = JSON.stringify({
      action: 'append_log',
      logs: batch
    });

    try {
      const res = await fetch(gasSyncConfig.url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: bodyStr,
        redirect: 'follow',
        credentials: 'omit',
        referrerPolicy: 'no-referrer'
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (corsErr) {
      await fetch(gasSyncConfig.url, {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: bodyStr
      });
    }

    const current = JSON.parse(localStorage.getItem(PENDING_GAS_LOGS_KEY) || '[]');
    const remaining = current.slice(batch.length);
    localStorage.setItem(PENDING_GAS_LOGS_KEY, JSON.stringify(remaining));
  } catch (err) {
    console.warn('実績ログ自動送信待機中（次回再送）:', err);
  } finally {
    isFlushingGasLogs = false;
  }
}

window.addEventListener('online', flushPendingInspectionLogsToGas);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    flushPendingInspectionLogsToGas();
  }
});

function exportLogsCSV() {
  const logs = JSON.parse(localStorage.getItem(LOG_STORAGE_KEY) || '[]');
  if (logs.length === 0) return alert('出力する検査ログがありません');
  let csv = '日時,端末ID,担当者,品番,判定,詳細\r\n';
  logs.forEach(l => {
    csv += `"${l.date}","${l.deviceId || ''}","${l.worker}","${l.partNo}","${l.result}","${l.note}"\r\n`;
  });
  const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csv], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `Inspection_Log_${Date.now()}.csv`;
  a.click();
}
