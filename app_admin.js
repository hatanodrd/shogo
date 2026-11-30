// =========================================================
// app_admin.js : 画面遷移・GAS保存時限定同期・材料マスター(最新N枚削除対応)・OCR検査ステップ統合版
// =========================================================
window.adminActivePart = '';
window.adminStepsData = [];
let selectedAdminStepIdx = 0;

window.materialMastersCache = {};
window.activeMaterialCode = '';
let materialSearchQuery = '';

let headlessScannerBuffer = '';
let headlessScannerLastTime = 0;

let adminPartSearchQuery = '';

const video = document.getElementById('videoSource');
const mainCanvas = document.getElementById('mainCanvas');
const mainCtx = mainCanvas.getContext('2d', { willReadFrequently: true });
const adminCanvas = document.getElementById('adminCanvas');
const adminCtx = adminCanvas.getContext('2d', { willReadFrequently: true });

async function initializeAppAdmin() {
  if (window._appAdminInitialized) return;
  window._appAdminInitialized = true;

  await loadSavedConfigs();
  disableRoiResizeControlsUI();
  injectMaterialMasterPageAndMenu();
  injectAdminPartSearchUI();
  injectAddOcrStepButtonUI();
  hookCsvBuilderPreservingCustomSteps();
  setupKeyboardShortcuts();
  await updateProfileDropdowns();
  await updateMaterialMasterDropdowns();

  // 起動時にGASクラウド自動同期が有効なら最新マスタを自動受信
  if (typeof gasSyncConfig !== 'undefined' && gasSyncConfig.url && gasSyncConfig.autoSyncOnStart) {
    syncFromGasCloud(true);
  }

  await initAI();
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', initializeAppAdmin);
} else {
  initializeAppAdmin();
}

function disableRoiResizeControlsUI() {
  if (adminCanvas) adminCanvas.style.cursor = 'default';
  if (mainCanvas) mainCanvas.style.cursor = 'default';

  document.querySelectorAll('button[onclick*="setSelectedStepFullFrame"]').forEach(btn => {
    btn.style.display = 'none';
  });
  const nudgeBtn = document.querySelector('button[onclick*="nudgeAdminStep"]');
  if (nudgeBtn && nudgeBtn.parentElement) {
    nudgeBtn.parentElement.style.display = 'none';
  }
}

function injectAddOcrStepButtonUI() {
  const addBarcodeBtn = document.querySelector('button[onclick*="addAdminCustomStep(\'BARCODE\')"]');
  if (addBarcodeBtn && !document.getElementById('btnAddAdminOcrStep')) {
    const ocrBtn = document.createElement('button');
    ocrBtn.id = 'btnAddAdminOcrStep';
    ocrBtn.type = 'button';
    ocrBtn.className = 'btn btn-primary';
    ocrBtn.style.background = '#0097a7';
    ocrBtn.textContent = '＋ 🔤 OCR文字検査を追加';
    ocrBtn.onclick = () => addAdminCustomStep('OCR');
    addBarcodeBtn.parentNode.insertBefore(ocrBtn, addBarcodeBtn.nextSibling);
  }
}

function hookCsvBuilderPreservingCustomSteps() {
  if (typeof window.rebuildProfilesFromCsvTables === 'function' && !window._isCsvRebuildHooked) {
    window.rebuildProfilesFromCsvTables = async function() {
      const allParts = new Set([...Object.keys(csvTableA), ...Object.keys(csvTableB)]);
      if (allParts.size === 0) return;

      const stored = (await idbGet(STORAGE_KEY)) || {};
      let updatedCount = 0;

      allParts.forEach(partNo => {
        const codesFromBottom = csvTableA[partNo] || [];
        const refs = csvTableB[partNo] || [true, true, true];

        const existingSteps = (stored[partNo] && stored[partNo].stepsData) ? stored[partNo].stepsData : [];
        const customSteps = existingSteps.filter(s => !s.fromCsv);

        const newCsvSteps = [];
        for (let idx = 0; idx < 3; idx++) {
          const hasRefInB = csvTableB[partNo] ? !!refs[idx] : true;
          const codeVal = codesFromBottom[idx] || '';
          if (hasRefInB && codeVal) {
            newCsvSteps.push({
              name: BOX_NAMES[idx],
              type: 'BARCODE',
              fromCsv: true,
              refName: typeof refs[idx] === 'string' ? refs[idx] : '',
              isFullFrame: true,
              x: 0, y: 0, w: 640, h: 480,
              baseW: 640, baseH: 480,
              bakerySamples: [],
              bakeryThreshold: 80,
              expectedBarcode: codeVal
            });
          }
        }

        if (newCsvSteps.length > 0 || customSteps.length > 0) {
          stored[partNo] = { stepsData: [...newCsvSteps, ...customSteps] };
          updatedCount++;
        }
      });

      await idbSet(STORAGE_KEY, stored);
      await updateProfileDropdowns();
      if (window.adminActivePart && stored[window.adminActivePart]) {
        await loadAdminProfile(window.adminActivePart);
      }
      alert(`CSV連携完了：${updatedCount} 品番の照合ステップを端末内に反映しました。\n※クラウドへ反映する場合は「💾 この品番の設定を保存」または設定画面の「📤 今すぐクラウドへ送信」を押してください。`);
    };
    window._isCsvRebuildHooked = true;
  }
}

async function navigateTo(pageId) {
  blurActiveInput();
  headlessScannerBuffer = '';

  injectMaterialMasterPageAndMenu();

  if ((pageId === 'partScanPage' || pageId === 'inspectPage') && typeof isWorkerRegistered === 'function') {
    if (!isWorkerRegistered()) {
      playBuzzerPattern('NG');
      speakText('先に作業者IDを登録してください');
      await openWorkerQrModal(true, pageId);
      return;
    }
  }

  await stopPartScanCameras();
  if (typeof stopWorkerQrCamera === 'function') {
    await stopWorkerQrCamera();
  }
  stopMainCamera();

  if (pageId === 'topMenuPage' && typeof clearWorkerRegistration === 'function') {
    clearWorkerRegistration();
    if (typeof gasSyncConfig !== 'undefined' && gasSyncConfig.url && gasSyncConfig.autoSyncOnStart) {
      if (Date.now() - lastGasPullCheckTime > 15000) {
        syncFromGasCloud(true);
      }
    }
  }

  document.querySelectorAll('.page-view').forEach(p => p.classList.remove('active'));
  const targetEl = document.getElementById(pageId);
  if (targetEl) targetEl.classList.add('active');
  activePage = pageId;

  document.getElementById('btnBackToTop').style.display = (pageId === 'topMenuPage') ? 'none' : 'inline-flex';
  document.getElementById('btnBackToPartScan').style.display = (pageId === 'inspectPage') ? 'inline-flex' : 'none';

  await updateProfileDropdowns();
  await updateMaterialMasterDropdowns();

  if (pageId === 'inspectPage') {
    await startMainCamera();
  } else if (pageId === 'adminPage') {
    renderAdminStepsList();
    drawAdminCanvas();
  } else if (pageId === 'materialMasterPage') {
    renderMaterialEditorPanel();
    drawMaterialCanvas();
  }
}

async function startMainCamera() {
  if (isCamRunning) return;
  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 960 } },
      audio: false
    });
    video.srcObject = camStream;
    await video.play();
    mainCanvas.width = video.videoWidth || 640;
    mainCanvas.height = video.videoHeight || 480;
    adminCanvas.width = mainCanvas.width;
    adminCanvas.height = mainCanvas.height;
    const matCanvas = document.getElementById('materialCanvas');
    if (matCanvas) {
      matCanvas.width = mainCanvas.width;
      matCanvas.height = mainCanvas.height;
    }
    isCamRunning = true;
    const btnAdminCam = document.getElementById('btnAdminCam');
    if (btnAdminCam) btnAdminCam.textContent = '⏹ カメラ停止';
    const btnMatCam = document.getElementById('btnMaterialCam');
    if (btnMatCam) btnMatCam.textContent = '⏹ カメラ停止';
    requestAnimationFrame(renderLoop);
  } catch (e) {
    console.warn('Camera start failed:', e);
  }
}

function stopMainCamera() {
  if (camStream) {
    camStream.getTracks().forEach(t => t.stop());
    camStream = null;
  }
  video.pause();
  video.srcObject = null;
  isCamRunning = false;
  isTorchOn = false;
  const btnAdminCam = document.getElementById('btnAdminCam');
  if (btnAdminCam) btnAdminCam.textContent = '📷 設定用カメラ起動';
  const btnMatCam = document.getElementById('btnMaterialCam');
  if (btnMatCam) btnMatCam.textContent = '📷 材料撮影用カメラ起動';
}

async function toggleAdminCamera() {
  blurActiveInput();
  if (isCamRunning) stopMainCamera();
  else await startMainCamera();
}

function renderLoop() {
  if (!isCamRunning) return;
  if (activePage === 'inspectPage') {
    drawInspectCanvas();
  } else if (activePage === 'adminPage') {
    drawAdminCanvas();
  } else if (activePage === 'materialMasterPage') {
    drawMaterialCanvas();
  }
  requestAnimationFrame(renderLoop);
}

function drawInspectCanvas() {
  mainCtx.clearRect(0, 0, mainCanvas.width, mainCanvas.height);
  if (isCamRunning && video.readyState >= 2) {
    mainCtx.drawImage(video, 0, 0, mainCanvas.width, mainCanvas.height);
  }
  const step = window.currentSteps[window.currentStepIdx];
  if (step && typeof drawSmartRoiOverlay === 'function') {
    drawSmartRoiOverlay(mainCtx, mainCanvas.width, mainCanvas.height, step, `Step ${window.currentStepIdx + 1}: `);
  }
}

function drawAdminCanvas() {
  adminCtx.clearRect(0, 0, adminCanvas.width, adminCanvas.height);
  if (isCamRunning && video.readyState >= 2) {
    adminCtx.drawImage(video, 0, 0, adminCanvas.width, adminCanvas.height);
  } else {
    adminCtx.fillStyle = '#263238';
    adminCtx.fillRect(0, 0, adminCanvas.width, adminCanvas.height);
    adminCtx.fillStyle = '#cfd8dc';
    adminCtx.font = 'bold 16px sans-serif';
    adminCtx.fillText('「📷 設定用カメラ起動」を押すと映像が表示されます', 40, adminCanvas.height / 2);
  }
  const step = window.adminStepsData[selectedAdminStepIdx];
  if (step && typeof drawSmartRoiOverlay === 'function') {
    drawSmartRoiOverlay(adminCtx, adminCanvas.width, adminCanvas.height, step, `編集中 Step ${selectedAdminStepIdx + 1}: `);
  }
}

// =========================================================
// 🥐 材料マスター登録・編集画面（パターンA：最新N枚削除対応）
// =========================================================
function injectMaterialMasterPageAndMenu() {
  if (!document.getElementById('btnMenuMaterialMaster')) {
    const topPage = document.getElementById('topMenuPage');
    const adminMenuBtn = document.querySelector('#topMenuPage button[onclick*="adminPage"]') || document.querySelector('button[onclick*="adminPage"]');
    const menuContainer = (topPage && topPage.querySelector('.menu-grid')) || (adminMenuBtn && adminMenuBtn.parentNode) || topPage;

    if (menuContainer) {
      const matBtn = document.createElement('button');
      matBtn.id = 'btnMenuMaterialMaster';
      matBtn.type = 'button';
      matBtn.className = 'btn btn-ai menu-hero-btn';
      matBtn.style.cssText = 'width:100%; margin:6px 0;';
      matBtn.onclick = () => navigateTo('materialMasterPage');
      matBtn.innerHTML = `
        <span>🥐 パン屋AI 材料マスターの登録・編集（管理者用）</span>
        <span class="sub">材料品番のCSV一括取込・新規作成・検索・変更、良品マスター画像と👻半透明シルエットの撮影登録を行います（現在: <strong id="topMaterialCount">0</strong> 件）</span>
      `;
      if (adminMenuBtn && adminMenuBtn.parentNode === menuContainer) {
        menuContainer.insertBefore(matBtn, adminMenuBtn);
      } else {
        menuContainer.appendChild(matBtn);
      }
    }
  }

  if (!document.getElementById('materialMasterPage')) {
    const matPage = document.createElement('main');
    matPage.className = 'page-view';
    matPage.id = 'materialMasterPage';
    matPage.innerHTML = `
      <div class="nav-banner" style="background:var(--ai-light); color:var(--ai-color); border-left-color:var(--ai-color);">
        🥐 パン屋AI 材料マスター登録・編集画面（👻半透明シルエットガイド ＆ ☁️保存時クラウド同期に対応）
      </div>

      <div class="card">
        <div class="card-title" style="color:var(--ai-color); border-left-color:var(--ai-color);">
          📄 材料マスター（品番・名称メモ）のCSV一括取込 ／ 一覧CSV出力（UTF-8・Shift-JIS自動判別）
        </div>
        <p style="font-size:0.82rem; color:var(--muted); margin-bottom:10px;">
          <strong>A列: 材料品番</strong>（必須） ／ <strong>B列: 材料名・メモ</strong>（任意） ／ <strong>C列: 合格基準%</strong>（任意・省略時は80%）のCSVを読み込み、材料マスターの枠組みを一括登録します。<br>
          ※すでに良品画像を登録済みの材料品番が含まれている場合、<strong>撮影済みの良品データやシルエット画像は消さずに維持</strong>し、名称（メモ）のみを更新します。
        </p>

        <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap; background:#f9f5fc; border:1.5px solid #ce93d8; border-radius:8px; padding:10px 12px;">
          <input type="file" id="fileMaterialCsv" accept=".csv" style="flex:1; min-width:220px;" onchange="handleMaterialCsvSelect(event)">
          <label style="display:flex; align-items:center; gap:5px; font-size:0.82rem; font-weight:700; cursor:pointer;">
            <input type="checkbox" id="chkMatCsvSkipHeader" checked> 1行目を見出しとしてスキップ
          </label>
          <button type="button" class="btn" style="padding:6px 10px; font-size:0.8rem;" onclick="exportMaterialListCsv()">📤 登録済み材料リストをCSV出力</button>
          <button type="button" class="btn btn-danger" style="padding:6px 10px; font-size:0.8rem;" onclick="resetAllMaterialMasters()">🗑️ 材料マスター全リセット</button>
        </div>
      </div>

      <div class="card">
        <div class="card-title" style="color:var(--ai-color); border-left-color:var(--ai-color);">
          ① 材料品番の検索・新規追加・名称変更
        </div>

        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-bottom:10px; background:#f3e5f5; padding:8px 10px; border-radius:8px; border:1px solid #ce93d8;">
          <span style="font-size:0.85rem; font-weight:700; color:var(--ai-color);">🔎 材料品番を検索:</span>
          <input type="text" id="txtMaterialSearch" placeholder="材料品番や名称の一部を入力して絞り込み..." style="flex:1; min-width:180px; padding:6px 10px;" autocomplete="off">
          <span id="lblMaterialSearchCount" style="font-size:0.8rem; font-weight:700; color:var(--ai-color);">全 0 件</span>
          <button type="button" class="btn" style="padding:5px 10px; font-size:0.78rem;" onclick="clearMaterialSearch()">クリア</button>
        </div>

        <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
          <select id="selMaterialMaster" style="flex:1; min-width:220px;" onchange="loadMaterialMaster(this.value)">
            <option value="">-- 編集・確認する材料マスターを選択 --</option>
          </select>
          <input type="text" id="txtNewMaterialCode" placeholder="新規材料品番を入力 (例: MAT-01)" style="width:210px;">
          <button type="button" class="btn btn-ai" onclick="createOrSwitchMaterialMaster()">＋ 新規材料を追加 / 切替</button>
          <button type="button" class="btn btn-danger" onclick="deleteCurrentMaterialMaster()">🗑️ この材料を削除</button>
        </div>

        <div id="materialRenameBar" style="display:none; gap:8px; align-items:center; flex-wrap:wrap; padding:8px 10px; background:#fafafa; border:1px dashed var(--border); border-radius:8px;">
          <span style="font-size:0.82rem; font-weight:700;">✏️ 選択中の材料品番を変更:</span>
          <input type="text" id="txtRenameMaterialCode" placeholder="変更後の材料品番" style="width:170px; padding:5px 8px;">
          <span style="font-size:0.82rem; font-weight:700;">材料メモ/名称:</span>
          <input type="text" id="txtMaterialMemo" placeholder="例: M6袋ナット / 黒ゴムパッキン" style="flex:1; min-width:160px; padding:5px 8px;" onchange="saveCurrentMaterialMaster(false)">
          <button type="button" class="btn btn-primary" style="padding:5px 10px; font-size:0.8rem;" onclick="renameCurrentMaterialMaster()">品番名・メモを更新</button>
        </div>
      </div>

      <div class="card">
        <div class="card-title" style="color:var(--ai-color); border-left-color:var(--ai-color);">
          ② 良品マスター画像 ＆ 👻 半透明シルエットの撮影・変更（カメラ枠全体 100% 固定）
        </div>

        <div class="admin-layout">
          <div style="display:flex; flex-direction:column; gap:8px;">
            <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center; justify-content:space-between;">
              <button type="button" class="btn btn-ai" id="btnMaterialCam" onclick="toggleAdminCamera()">📷 材料撮影用カメラ起動</button>
              <span style="font-size:0.8rem; font-weight:700; color:var(--ai-color);">🔲 検査範囲: カメラ枠全体 (固定)</span>
            </div>

            <div class="viewport-box">
              <canvas id="materialCanvas" width="640" height="480" style="width:100%; height:100%; object-fit:contain; display:block; cursor:default;"></canvas>
            </div>
          </div>

          <div style="display:flex; flex-direction:column; gap:12px;">
            <div id="materialEditorContainer" style="background:#fdfbfe; border:1.5px solid #ce93d8; border-radius:10px; padding:14px; display:flex; flex-direction:column; gap:12px;">
              <p style="font-size:0.88rem; color:var(--muted);">上のリストから材料品番を選択するか、CSV一括取込・新規追加を行ってください。</p>
            </div>

            <div class="card" style="background:#f8fafc; margin-top:auto;">
              <div style="font-size:0.82rem; color:var(--muted); line-height:1.5;">
                💡 <strong>半透明シルエット（👻ゴーストガイド）＆ クラウド保存について:</strong><br>
                ・撮影や削除を行った後、<strong>「💾 この材料マスターの変更を保存」</strong>を押すと他端末へクラウド送信されます。
              </div>
              <div style="margin-top:10px; display:flex; justify-content:flex-end;">
                <button type="button" class="btn btn-dark" onclick="navigateTo('adminPage')">⚙️ 製品ごとの設定画面へ移動 ➔</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(matPage);

    const searchInp = document.getElementById('txtMaterialSearch');
    searchInp.addEventListener('input', async (e) => {
      materialSearchQuery = e.target.value;
      await updateMaterialMasterDropdowns(true);
    });
  }
}

function handleMaterialCsvSelect(event) {
  blurActiveInput();
  const file = event.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = async (e) => {
    const buf = e.target.result;
    let text = '';
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch (err) {
      text = new TextDecoder('shift-jis').decode(buf);
    }
    await importMaterialMastersFromCsvText(text);
    event.target.value = '';
  };
  reader.readAsArrayBuffer(file);
}

async function importMaterialMastersFromCsvText(text) {
  const lines = text.split(/\r\n|\n|\r/);
  const skipHeader = document.getElementById('chkMatCsvSkipHeader')?.checked ?? true;
  const startIdx = skipHeader ? 1 : 0;

  if (lines.length <= startIdx) {
    return alert('CSVに読み込むデータ行がありません。');
  }

  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  let addedCount = 0;
  let updatedCount = 0;
  let firstImportedCode = '';

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const cols = (typeof parseCsvLine === 'function') ? parseCsvLine(line) : line.split(',');
    const matCode = normalizeCodeString(cols[0] || '');
    if (!matCode) continue;

    const matMemo = String(cols[1] || '').normalize('NFKC').trim();
    const rawTh = parseInt(cols[2], 10);
    const matTh = (!isNaN(rawTh) && rawTh >= 50 && rawTh <= 99) ? rawTh : null;

    if (!firstImportedCode) firstImportedCode = matCode;

    if (materials[matCode]) {
      if (matMemo) materials[matCode].memo = matMemo;
      if (matTh !== null) materials[matCode].bakeryThreshold = matTh;
      materials[matCode].isFullFrame = true;
      materials[matCode].updatedAt = new Date().toLocaleString('ja-JP');
      updatedCount++;
    } else {
      materials[matCode] = {
        code: matCode,
        memo: matMemo,
        isFullFrame: true,
        x: 0, y: 0, w: 640, h: 480,
        baseW: 640, baseH: 480,
        bakerySamples: [],
        ghostImage: null,
        bakeryThreshold: matTh !== null ? matTh : 80,
        updatedAt: new Date().toLocaleString('ja-JP')
      };
      addedCount++;
    }
  }

  if (addedCount === 0 && updatedCount === 0) {
    return alert('有効な材料品番データが見つかりませんでした。A列に材料品番が入力されているか確認してください。');
  }

  await idbSet(MATERIAL_MASTER_KEY, materials);
  window.materialMastersCache = materials;
  await clearMaterialSearch();

  if (firstImportedCode && materials[firstImportedCode]) {
    await loadMaterialMaster(firstImportedCode);
  }

  playBuzzerPattern('OK');
  alert(
    `📄 材料マスターCSVの取込が完了しました！\n\n` +
    `・新規追加: ${addedCount} 件\n` +
    `・既存更新(良品データ保持): ${updatedCount} 件\n` +
    `・現在の材料マスター総数: ${Object.keys(materials).length} 件`
  );
}

async function exportMaterialListCsv() {
  blurActiveInput();
  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  const keys = Object.keys(materials).sort();
  if (keys.length === 0) return alert('登録されている材料マスターがありません。');

  let csv = '材料品番,材料名・メモ,合格一致率(%),登録済み良品枚数,最終更新日時\r\n';
  keys.forEach(k => {
    const m = materials[k];
    const safeCode = `"${String(k).replace(/"/g, '""')}"`;
    const safeMemo = `"${String(m.memo || '').replace(/"/g, '""')}"`;
    const th = m.bakeryThreshold || 80;
    const cnt = (m.bakerySamples || []).length;
    const dt = `"${String(m.updatedAt || '').replace(/"/g, '""')}"`;
    csv += `${safeCode},${safeMemo},${th},${cnt},${dt}\r\n`;
  });

  const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csv], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `Material_Masters_${Date.now()}.csv`;
  a.click();
}

async function resetAllMaterialMasters() {
  blurActiveInput();
  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  const total = Object.keys(materials).length;
  if (total === 0) return alert('削除する材料マスターがありません。');

  if (!confirm(`現在登録されている材料マスター（${total}件）をリセットしますか？`)) return;

  const keepTrained = confirm(
    'すでにカメラで「良品マスター画像（1枚以上）」を撮影済みの材料は残しますか？\n\n' +
    '・[OK] ＝ 良品撮影済みの材料は残し、未撮影（0枚）の枠組みのみ消去\n' +
    '・[キャンセル] ＝ すべての材料マスターを完全に初期化'
  );

  if (keepTrained) {
    Object.keys(materials).forEach(k => {
      if (!materials[k].bakerySamples || materials[k].bakerySamples.length === 0) {
        delete materials[k];
      }
    });
    await idbSet(MATERIAL_MASTER_KEY, materials);
    window.materialMastersCache = materials;
  } else {
    await idbDelete(MATERIAL_MASTER_KEY);
    window.materialMastersCache = {};
  }

  window.activeMaterialCode = '';
  const fileInp = document.getElementById('fileMaterialCsv');
  if (fileInp) fileInp.value = '';

  await updateMaterialMasterDropdowns(false);
  renderMaterialEditorPanel();
  drawMaterialCanvas();
  alert('材料マスターのリセットが完了しました。');
}

async function clearMaterialSearch() {
  materialSearchQuery = '';
  const inp = document.getElementById('txtMaterialSearch');
  if (inp) inp.value = '';
  await updateMaterialMasterDropdowns(false);
}

async function updateMaterialMasterDropdowns(fromSearch = false) {
  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  window.materialMastersCache = materials;
  const allKeys = Object.keys(materials).sort();

  const topCnt = document.getElementById('topMaterialCount');
  if (topCnt) topCnt.textContent = allKeys.length;

  const qNorm = normalizeCodeString(materialSearchQuery);
  const qUnified = (typeof unifyAmbiguousCharsKey === 'function') ? unifyAmbiguousCharsKey(qNorm) : qNorm;

  const filteredKeys = !qNorm ? allKeys : allKeys.filter(k => {
    const mat = materials[k] || {};
    const kNorm = normalizeCodeString(k);
    const memoNorm = normalizeCodeString(mat.memo || '');
    if (kNorm.includes(qNorm) || memoNorm.includes(qNorm)) return true;
    if (typeof unifyAmbiguousCharsKey === 'function') {
      return unifyAmbiguousCharsKey(kNorm).includes(qUnified);
    }
    return false;
  });

  const cntLbl = document.getElementById('lblMaterialSearchCount');
  if (cntLbl) {
    cntLbl.textContent = qNorm
      ? `該当 ${filteredKeys.length} / ${allKeys.length} 件`
      : `全 ${allKeys.length} 件`;
  }

  const sel = document.getElementById('selMaterialMaster');
  if (sel) {
    const opts = filteredKeys.map(k => {
      const m = materials[k];
      const memoStr = m.memo ? ` [${m.memo}]` : '';
      const cnt = (m.bakerySamples || []).length;
      const gIcon = m.ghostImage ? '👻' : '';
      return `<option value="${k}">${k}${memoStr} (良品:${cnt}枚${gIcon} / 基準:${m.bakeryThreshold || 80}%)</option>`;
    }).join('');
    sel.innerHTML = `<option value="">-- 編集・確認する材料マスターを選択 (${filteredKeys.length}件) --</option>` + opts;

    if (fromSearch && qNorm && filteredKeys.length > 0) {
      const target = filteredKeys.includes(window.activeMaterialCode) ? window.activeMaterialCode : filteredKeys[0];
      sel.value = target;
      window.activeMaterialCode = target;
      renderMaterialEditorPanel();
      drawMaterialCanvas();
    } else if (window.activeMaterialCode && materials[window.activeMaterialCode] && filteredKeys.includes(window.activeMaterialCode)) {
      sel.value = window.activeMaterialCode;
    }
  }
}

async function createOrSwitchMaterialMaster() {
  blurActiveInput();
  const rawName = document.getElementById('txtNewMaterialCode')?.value;
  const code = normalizeCodeString(rawName);
  if (!code) return alert('新規作成または切り替える「材料品番」を入力してください');

  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  if (!materials[code]) {
    materials[code] = {
      code: code,
      memo: '',
      isFullFrame: true,
      x: 0, y: 0, w: 640, h: 480,
      baseW: 640, baseH: 480,
      bakerySamples: [],
      ghostImage: null,
      bakeryThreshold: 80,
      updatedAt: new Date().toLocaleString('ja-JP')
    };
    await idbSet(MATERIAL_MASTER_KEY, materials);
  }
  document.getElementById('txtNewMaterialCode').value = '';
  await clearMaterialSearch();
  await loadMaterialMaster(code);
}

async function loadMaterialMaster(code) {
  blurActiveInput();
  if (!code) {
    window.activeMaterialCode = '';
    renderMaterialEditorPanel();
    drawMaterialCanvas();
    return;
  }
  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  window.materialMastersCache = materials;
  if (!materials[code]) return;
  window.activeMaterialCode = code;
  const sel = document.getElementById('selMaterialMaster');
  if (sel) sel.value = code;
  renderMaterialEditorPanel();
  drawMaterialCanvas();
}

async function saveCurrentMaterialMaster(pushCloud = false) {
  if (!window.activeMaterialCode) return;
  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  const cur = materials[window.activeMaterialCode];
  if (!cur) return;

  const memoInp = document.getElementById('txtMaterialMemo');
  if (memoInp) cur.memo = memoInp.value.trim();
  cur.isFullFrame = true;
  cur.updatedAt = new Date().toLocaleString('ja-JP');

  await idbSet(MATERIAL_MASTER_KEY, materials);
  window.materialMastersCache = materials;
  if (pushCloud && typeof triggerAutoPushToGas === 'function') {
    triggerAutoPushToGas();
  }
  await updateMaterialMasterDropdowns(false);
}

async function renameCurrentMaterialMaster() {
  blurActiveInput();
  if (!window.activeMaterialCode) return;
  const oldCode = window.activeMaterialCode;
  const newCode = normalizeCodeString(document.getElementById('txtRenameMaterialCode')?.value);
  const newMemo = document.getElementById('txtMaterialMemo')?.value.trim() || '';

  if (!newCode) return alert('変更後の材料品番を入力してください');

  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  if (!materials[oldCode]) return;

  if (newCode !== oldCode && materials[newCode]) {
    if (!confirm(`材料品番 [ ${newCode} ] は既に存在します。上書き統合しますか？`)) return;
  }

  const matData = materials[oldCode];
  matData.code = newCode;
  matData.memo = newMemo;
  matData.isFullFrame = true;
  matData.updatedAt = new Date().toLocaleString('ja-JP');

  if (newCode !== oldCode) {
    materials[newCode] = matData;
    delete materials[oldCode];

    const profiles = (await idbGetRaw(STORAGE_KEY)) || {};
    let linkedUpdated = 0;
    Object.keys(profiles).forEach(pKey => {
      (profiles[pKey].stepsData || []).forEach(s => {
        if (s.materialCode === oldCode) {
          s.materialCode = newCode;
          if (s.name === oldCode) s.name = newCode;
          linkedUpdated++;
        }
      });
    });
    if (linkedUpdated > 0) {
      await idbSet(STORAGE_KEY, profiles);
    }
  }

  await idbSet(MATERIAL_MASTER_KEY, materials);
  window.activeMaterialCode = newCode;
  await updateMaterialMasterDropdowns(false);
  renderMaterialEditorPanel();
  drawMaterialCanvas();
  alert(`材料マスター [ ${newCode} ] の情報を更新しました。`);
}

async function deleteCurrentMaterialMaster() {
  blurActiveInput();
  if (!window.activeMaterialCode) return alert('削除する材料マスターを選択してください');
  if (!confirm(`材料マスター [ ${window.activeMaterialCode} ] を削除しますか？`)) return;

  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  delete materials[window.activeMaterialCode];
  await idbSet(MATERIAL_MASTER_KEY, materials);

  window.activeMaterialCode = '';
  await updateMaterialMasterDropdowns(false);
  renderMaterialEditorPanel();
  drawMaterialCanvas();
}

function renderMaterialEditorPanel() {
  const container = document.getElementById('materialEditorContainer');
  const renameBar = document.getElementById('materialRenameBar');
  if (!container) return;

  const mat = window.materialMastersCache[window.activeMaterialCode];
  if (!window.activeMaterialCode || !mat) {
    if (renameBar) renameBar.style.display = 'none';
    container.innerHTML = '<p style="font-size:0.88rem; color:var(--muted);">上の検索欄・プルダウンから材料品番を選択するか、CSV一括取込・新規追加を行ってください。</p>';
    return;
  }

  if (renameBar) {
    renameBar.style.display = 'flex';
    document.getElementById('txtRenameMaterialCode').value = window.activeMaterialCode;
    document.getElementById('txtMaterialMemo').value = mat.memo || '';
  }

  const sampleCnt = (mat.bakerySamples || []).length;
  const th = mat.bakeryThreshold || 80;
  const hasGhost = !!mat.ghostImage;
  const maxDel = Math.max(1, sampleCnt);

  container.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; border-bottom:1px solid #e1bee7; padding-bottom:8px;">
      <div>
        <span style="font-size:0.78rem; color:var(--muted);">選択中の材料マスター:</span>
        <div style="font-size:1.2rem; font-weight:700; color:var(--ai-color);">🥐 ${window.activeMaterialCode} ${mat.memo ? `<span style="font-size:0.9rem; color:var(--text);">(${mat.memo})</span>` : ''}</div>
      </div>
      <span style="font-size:0.75rem; background:#f3e5f5; color:var(--ai-color); padding:4px 8px; border-radius:6px; font-weight:700;">
        最終更新: ${mat.updatedAt || '---'}
      </span>
    </div>

    <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px;">
      <label style="font-size:0.9rem; font-weight:700;">🎯 標準の合格一致率 (%):</label>
      <div style="display:flex; align-items:center; gap:8px;">
        <input type="number" id="numMatThreshold" value="${th}" min="50" max="99" style="width:85px; font-weight:700; text-align:center;" onchange="updateMaterialThreshold(this.value)">
        <span style="font-size:0.82rem; color:var(--muted);">% 以上 (相対1位時は-5%まで自動救済)</span>
      </div>
    </div>

    <div style="background:#ffffff; border:1px solid #ce93d8; border-radius:8px; padding:12px; display:flex; flex-direction:column; gap:10px;">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px;">
        <span style="font-size:0.9rem; font-weight:700;">📸 登録済み良品マスター数: <strong style="font-size:1.2rem; color:${sampleCnt > 0 ? 'var(--success)' : 'var(--danger)'};">${sampleCnt} 枚</strong></span>
        <span style="font-size:0.82rem; font-weight:700; color:${hasGhost ? 'var(--ai-color)' : 'var(--muted)'};">
          ${hasGhost ? '👻 シルエット画像: 登録済' : '👻 シルエット画像: 未登録(1枚目追加で自動登録)'}
        </span>
      </div>

      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button type="button" class="btn btn-ai" style="flex:1.5; padding:12px; font-size:0.95rem;" onclick="captureMaterialMasterSample()">
          📸 カメラ枠全体を「良品マスター」として追加
        </button>
        <button type="button" class="btn btn-danger" style="padding:12px;" onclick="clearMaterialMasterSamples()">
          🗑️ 良品データを全クリア
        </button>
      </div>

      <!-- ★ パターンA：最新の指定枚数(N枚)を削除するコントロール ★ -->
      <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center; background:#fff8e1; border:1px solid #ffe082; border-radius:6px; padding:8px;">
        <span style="font-size:0.82rem; font-weight:700; color:#e65100;">↩️ 部分削除（直近から指定枚数消去）:</span>
        <div style="display:flex; align-items:center; gap:6px; margin-left:auto;">
          <input type="number" id="numDeleteRecentMatCount" value="1" min="1" max="${maxDel}" style="width:65px; padding:4px; text-align:center; font-weight:700;" ${sampleCnt === 0 ? 'disabled' : ''}>
          <span style="font-size:0.82rem;">枚</span>
          <button type="button" class="btn btn-danger" style="padding:5px 10px; font-size:0.8rem;" onclick="deleteRecentMaterialMasterSamples()" ${sampleCnt === 0 ? 'disabled' : ''}>
            最新の指定枚数を削除
          </button>
        </div>
      </div>

      <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
        <button type="button" class="btn" style="flex:1; padding:8px; font-size:0.82rem; border-color:#ce93d8; color:var(--ai-color);" onclick="updateMaterialGhostImageOnly()">
          👻 現在の映像でシルエット画像のみ更新
        </button>
        ${hasGhost ? `<img src="${mat.ghostImage}" alt="シルエット見本" style="width:64px; height:48px; object-fit:cover; border-radius:4px; border:1.5px solid var(--ai-color);">` : ''}
      </div>

      <button type="button" class="btn btn-primary" id="btnTestMatMaster" style="padding:10px;" onclick="testCurrentMaterialMasterLive()">
        🔍 3連写＋他材料ライバル比較でテスト照合する
      </button>
      <div id="lblMaterialTestResult" style="font-size:0.85rem; font-weight:700; text-align:center; min-height:1.4em; white-space:pre-line;"></div>
    </div>

    <button type="button" class="btn btn-success" style="padding:12px; font-size:1rem;" onclick="saveMaterialMasterExplicit()">
      💾 この材料マスターの変更を保存（クラウド同期）
    </button>
  `;
}

async function updateMaterialThreshold(val) {
  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  const mat = materials[window.activeMaterialCode];
  if (!mat) return;
  mat.bakeryThreshold = Math.max(50, Math.min(99, parseInt(val, 10) || 80));
  mat.updatedAt = new Date().toLocaleString('ja-JP');
  await idbSet(MATERIAL_MASTER_KEY, materials);
  window.materialMastersCache = materials;
  await updateMaterialMasterDropdowns(false);
}

async function captureMaterialMasterSample() {
  if (!isCamRunning) return alert('先に「📷 材料撮影用カメラ起動」を押してください');
  if (!window.activeMaterialCode) return alert('材料品番を選択してください');

  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  const mat = materials[window.activeMaterialCode];
  if (!mat) return;

  const matCanvas = document.getElementById('materialCanvas');
  const vec = await extractBakeryFeatureVector(matCanvas);
  if (!mat.bakerySamples) mat.bakerySamples = [];
  mat.bakerySamples.push(vec);

  if (!mat.ghostImage && typeof captureGhostImageDataUrl === 'function') {
    mat.ghostImage = captureGhostImageDataUrl(matCanvas);
  }

  mat.isFullFrame = true;
  mat.updatedAt = new Date().toLocaleString('ja-JP');

  await idbSet(MATERIAL_MASTER_KEY, materials);
  window.materialMastersCache = materials;
  playBuzzerPattern('OK');
  await updateMaterialMasterDropdowns(false);
  renderMaterialEditorPanel();
  drawMaterialCanvas();
}

// ★ パターンA：最新の指定枚数（N枚）を削除する関数（残り0枚時はシルエットも自動クリア） ★
async function deleteRecentMaterialMasterSamples() {
  blurActiveInput();
  if (!window.activeMaterialCode) return;

  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  const mat = materials[window.activeMaterialCode];
  if (!mat || !mat.bakerySamples || mat.bakerySamples.length === 0) {
    return alert('削除できる良品データがありません。');
  }

  const total = mat.bakerySamples.length;
  const inp = document.getElementById('numDeleteRecentMatCount');
  const delCount = Math.max(1, parseInt(inp?.value, 10) || 1);

  if (delCount > total) {
    return alert(`削除枚数（${delCount}枚）が現在の登録枚数（${total}枚）を超えています。`);
  }

  const remain = total - delCount;
  const confirmMsg = remain === 0
    ? `材料マスター [ ${window.activeMaterialCode} ] の最新 ${delCount} 枚を削除しますか？\n※残りが 0 枚になるため、シルエット画像も自動的にクリアされます。`
    : `材料マスター [ ${window.activeMaterialCode} ] の最新 ${delCount} 枚を削除しますか？\n（現在 ${total} 枚 ➔ 削除後 ${remain} 枚）`;

  if (!confirm(confirmMsg)) return;

  mat.bakerySamples.splice(total - delCount, delCount);
  if (mat.bakerySamples.length === 0) {
    mat.ghostImage = null;
  }
  mat.updatedAt = new Date().toLocaleString('ja-JP');

  await idbSet(MATERIAL_MASTER_KEY, materials);
  window.materialMastersCache = materials;
  playBuzzerPattern('OK');
  await updateMaterialMasterDropdowns(false);
  renderMaterialEditorPanel();
  drawMaterialCanvas();
}

async function updateMaterialGhostImageOnly() {
  if (!isCamRunning) return alert('先に「📷 材料撮影用カメラ起動」を押してください');
  if (!window.activeMaterialCode) return alert('材料品番を選択してください');

  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  const mat = materials[window.activeMaterialCode];
  if (!mat) return;

  const matCanvas = document.getElementById('materialCanvas');
  if (typeof captureGhostImageDataUrl === 'function') {
    mat.ghostImage = captureGhostImageDataUrl(matCanvas);
    mat.updatedAt = new Date().toLocaleString('ja-JP');
    await idbSet(MATERIAL_MASTER_KEY, materials);
    window.materialMastersCache = materials;
    playBuzzerPattern('OK');
    await updateMaterialMasterDropdowns(false);
    renderMaterialEditorPanel();
    drawMaterialCanvas();
  }
}

async function clearMaterialMasterSamples() {
  if (!window.activeMaterialCode) return;
  if (!confirm(`材料マスター [ ${window.activeMaterialCode} ] の良品学習データとシルエット画像をすべてクリアしますか？`)) return;

  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  const mat = materials[window.activeMaterialCode];
  if (!mat) return;
  mat.bakerySamples = [];
  mat.ghostImage = null;
  mat.updatedAt = new Date().toLocaleString('ja-JP');

  await idbSet(MATERIAL_MASTER_KEY, materials);
  window.materialMastersCache = materials;
  await updateMaterialMasterDropdowns(false);
  renderMaterialEditorPanel();
  drawMaterialCanvas();
}

async function testCurrentMaterialMasterLive() {
  if (!isCamRunning) return alert('先に「📷 材料撮影用カメラ起動」を押してください');
  const mat = window.materialMastersCache[window.activeMaterialCode];
  if (!mat || !mat.bakerySamples || mat.bakerySamples.length === 0) {
    return alert('先に「📸 良品マスターとして追加」で1枚以上登録してください');
  }

  const btn = document.getElementById('btnTestMatMaster');
  const resEl = document.getElementById('lblMaterialTestResult');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '📸 3連写＆ライバル比較中...';
  }

  try {
    const matCanvas = document.getElementById('materialCanvas');
    const evalRes = await evaluateBakeryWithBurstAndRivals(
      matCanvas,
      mat.bakerySamples,
      mat.bakeryThreshold || 80,
      window.activeMaterialCode,
      window.materialMastersCache
    );

    if (evalRes.passed) {
      playBuzzerPattern('OK');
      if (resEl) {
        resEl.style.color = 'var(--success)';
        resEl.textContent = `✅ テスト判定: 合格！ (${evalRes.detail})`;
      }
    } else {
      playBuzzerPattern('NG');
      if (resEl) {
        resEl.style.color = 'var(--danger)';
        resEl.textContent = `⚠️ テスト判定: NG\n${evalRes.reason}`;
      }
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔍 3連写＋他材料ライバル比較でテスト照合する';
    }
  }
}

async function saveMaterialMasterExplicit() {
  blurActiveInput();
  if (!window.activeMaterialCode) return alert('材料品番を選択してください');
  // 明示的な保存ボタン押下時のみクラウド送信を実行
  await saveCurrentMaterialMaster(true);
  alert(`材料マスター [ ${window.activeMaterialCode} ] を保存し、クラウド同期を予約しました。\nこの材料を使用している全ての製品品番に自動反映されます。`);
}

function drawMaterialCanvas() {
  const matCanvas = document.getElementById('materialCanvas');
  if (!matCanvas) return;
  const ctx = matCanvas.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, matCanvas.width, matCanvas.height);

  if (isCamRunning && video.readyState >= 2) {
    ctx.drawImage(video, 0, 0, matCanvas.width, matCanvas.height);
  } else {
    ctx.fillStyle = '#263238';
    ctx.fillRect(0, 0, matCanvas.width, matCanvas.height);
    ctx.fillStyle = '#cfd8dc';
    ctx.font = 'bold 16px sans-serif';
    ctx.fillText('「📷 材料撮影用カメラ起動」を押すと映像が表示されます', 40, matCanvas.height / 2);
  }

  const mat = window.materialMastersCache[window.activeMaterialCode];
  if (mat && typeof drawSmartRoiOverlay === 'function') {
    const dummyStep = {
      name: `${window.activeMaterialCode}${mat.memo ? ` (${mat.memo})` : ''}`,
      type: 'BAKERY',
      materialCode: window.activeMaterialCode,
      ghostImage: mat.ghostImage || null,
      isFullFrame: true
    };
    drawSmartRoiOverlay(ctx, matCanvas.width, matCanvas.height, dummyStep, '材料マスター: ');
  }
}

async function setSelectedStepFullFrame() {}
async function nudgeAdminStep() {}
async function setMaterialFullFrame() {}
async function nudgeMaterialRoi() {}

// =========================================================
// 🔎 管理者用：製品の品番検索 ＆ ステップ編集（保存ボタン時のみクラウド送信）
// =========================================================
function injectAdminPartSearchUI() {
  const aSel = document.getElementById('selAdminProfile');
  if (!aSel || document.getElementById('adminPartSearchRow')) return;
  const parentRow = aSel.parentElement;
  if (!parentRow) return;

  const searchRow = document.createElement('div');
  searchRow.id = 'adminPartSearchRow';
  searchRow.style.cssText = 'display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-bottom:8px; background:#f0f7ff; padding:8px 10px; border-radius:8px; border:1px solid #90caf9;';
  searchRow.innerHTML = `
    <span style="font-size:0.85rem; font-weight:700; color:var(--primary-dark);">🔎 製品品番を検索:</span>
    <input type="text" id="txtAdminPartSearch" placeholder="製品品番の一部を入力して絞り込み..." style="flex:1; min-width:180px; padding:6px 10px;" autocomplete="off">
    <span id="lblAdminSearchHitCount" style="font-size:0.8rem; font-weight:700; color:var(--primary);">全 0 件</span>
    <button type="button" class="btn" style="padding:5px 10px; font-size:0.78rem;" onclick="clearAdminPartSearch()">クリア</button>
    <button type="button" class="btn btn-ai" style="padding:5px 10px; font-size:0.78rem;" onclick="navigateTo('materialMasterPage')">🥐 材料マスター登録画面へ</button>
  `;
  parentRow.parentNode.insertBefore(searchRow, parentRow);

  const searchInp = document.getElementById('txtAdminPartSearch');
  searchInp.addEventListener('input', async (e) => {
    adminPartSearchQuery = e.target.value;
    await updateProfileDropdowns(true);
  });
  searchInp.addEventListener('keydown', async (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      blurActiveInput();
      const selVal = document.getElementById('selAdminProfile').value;
      if (selVal) await loadAdminProfile(selVal);
    }
  });
}

async function clearAdminPartSearch() {
  adminPartSearchQuery = '';
  const inp = document.getElementById('txtAdminPartSearch');
  if (inp) inp.value = '';
  await updateProfileDropdowns(false);
}

async function updateProfileDropdowns(fromSearchInput = false) {
  const stored = (await idbGetRaw(STORAGE_KEY)) || {};
  const materials = (await idbGetRaw(MATERIAL_MASTER_KEY)) || {};
  window.materialMastersCache = materials;

  const allKeys = Object.keys(stored).sort();

  const topRegEl = document.getElementById('topRegisteredCount');
  if (topRegEl) topRegEl.textContent = allKeys.length;
  const cntA = Object.keys(csvTableA).length;
  const cntB = Object.keys(csvTableB).length;
  const bdgA = document.getElementById('topBadgeA');
  const bdgB = document.getElementById('topBadgeB');
  if (bdgA) bdgA.textContent = cntA ? `${cntA}件読込済` : '未読込';
  if (bdgB) bdgB.textContent = cntB ? `${cntB}件読込済` : '未読込';

  const cardA = document.getElementById('cardCsvA');
  const cardB = document.getElementById('cardCsvB');
  if (cardA) cardA.classList.toggle('loaded', cntA > 0);
  if (cardB) cardB.classList.toggle('loaded', cntB > 0);
  const stA = document.getElementById('statusCsvA');
  const stB = document.getElementById('statusCsvB');
  if (stA) stA.textContent = cntA ? `読込済 (${cntA}品番)` : '未読込';
  if (stB) stB.textContent = cntB ? `読込済 (${cntB}品番)` : '未読込';

  const wSel = document.getElementById('selWorkerProfile');
  const allOpts = allKeys.map(k => `<option value="${k}">${k} (${(stored[k].stepsData || []).length}ステップ)</option>`).join('');
  if (wSel) wSel.innerHTML = '<option value="">-- 登録済み品番を選択 --</option>' + allOpts;

  const aSel = document.getElementById('selAdminProfile');
  if (!aSel) return;

  const qNorm = normalizeCodeString(adminPartSearchQuery);
  const qUnified = (typeof unifyAmbiguousCharsKey === 'function') ? unifyAmbiguousCharsKey(qNorm) : qNorm;

  const filteredKeys = !qNorm ? allKeys : allKeys.filter(k => {
    const kNorm = normalizeCodeString(k);
    if (kNorm.includes(qNorm)) return true;
    if (typeof unifyAmbiguousCharsKey === 'function') {
      return unifyAmbiguousCharsKey(kNorm).includes(qUnified);
    }
    return false;
  });

  const hitLbl = document.getElementById('lblAdminSearchHitCount');
  if (hitLbl) {
    hitLbl.textContent = qNorm
      ? `該当 ${filteredKeys.length} / ${allKeys.length} 件`
      : `全 ${allKeys.length} 件`;
  }

  const adminOpts = filteredKeys.map(k => `<option value="${k}">${k} (${(stored[k].stepsData || []).length}ステップ)</option>`).join('');
  aSel.innerHTML = `<option value="">-- 編集・確認する品番を選択 (${filteredKeys.length}件) --</option>` + adminOpts;

  if (fromSearchInput && qNorm && filteredKeys.length > 0) {
    const targetPart = filteredKeys.includes(window.adminActivePart) ? window.adminActivePart : filteredKeys[0];
    aSel.value = targetPart;
    window.adminActivePart = targetPart;
    window.adminStepsData = stored[targetPart].stepsData || [];
    selectedAdminStepIdx = 0;
    renderAdminStepsList();
    drawAdminCanvas();
  } else if (window.adminActivePart && stored[window.adminActivePart] && filteredKeys.includes(window.adminActivePart)) {
    aSel.value = window.adminActivePart;
  }
}

async function createOrSwitchAdminProfile() {
  blurActiveInput();
  const name = normalizeCodeString(document.getElementById('txtNewProfileName').value);
  if (!name) return alert('品番名を入力してください');
  const stored = (await idbGetRaw(STORAGE_KEY)) || {};
  if (!stored[name]) {
    stored[name] = {
      stepsData: [{
        name: '外箱',
        type: 'BARCODE',
        fromCsv: false,
        isFullFrame: true,
        x: 0, y: 0, w: 640, h: 480,
        baseW: 640, baseH: 480,
        bakerySamples: [],
        bakeryThreshold: 80,
        expectedBarcode: '',
        expectedOcrText: '',
        ocrMatchMode: 'EXACT'
      }]
    };
    await idbSet(STORAGE_KEY, stored);
  }
  document.getElementById('txtNewProfileName').value = '';
  await clearAdminPartSearch();
  await loadAdminProfile(name);
}

async function loadAdminProfile(partNo) {
  blurActiveInput();
  if (!partNo) return;
  const stored = (await idbGetRaw(STORAGE_KEY)) || {};
  if (!stored[partNo]) return;
  window.adminActivePart = partNo;
  window.adminStepsData = stored[partNo].stepsData || [];
  selectedAdminStepIdx = 0;
  document.getElementById('selAdminProfile').value = partNo;
  renderAdminStepsList();
  drawAdminCanvas();
}

// ★ ステップ編集時のローカル保存（クラウドへは送信しない） ★
async function autoSaveAdminProfile() {
  if (!window.adminActivePart) return;
  const stored = (await idbGetRaw(STORAGE_KEY)) || {};
  stored[window.adminActivePart] = { stepsData: window.adminStepsData };
  await idbSet(STORAGE_KEY, stored);
  await updateProfileDropdowns(false);
}

// ★ 「💾 この品番の設定を保存」ボタンを押したときのみクラウド送信を実行 ★
async function saveCurrentAdminProfileExplicit() {
  blurActiveInput();
  if (!window.adminActivePart) return alert('品番を選択してください');
  await autoSaveAdminProfile();
  if (typeof triggerAutoPushToGas === 'function') {
    triggerAutoPushToGas();
  }
  alert(`品番 [ ${window.adminActivePart} ] の検査ステップ設定を保存し、クラウド同期を予約しました。`);
}

async function deleteAdminProfile() {
  blurActiveInput();
  if (!window.adminActivePart) return;
  if (!confirm(`品番 [ ${window.adminActivePart} ] を削除しますか？`)) return;
  const stored = (await idbGetRaw(STORAGE_KEY)) || {};
  delete stored[window.adminActivePart];
  await idbSet(STORAGE_KEY, stored);
  window.adminActivePart = '';
  window.adminStepsData = [];
  if (typeof triggerAutoPushToGas === 'function') {
    triggerAutoPushToGas();
  }
  await updateProfileDropdowns(false);
  renderAdminStepsList();
}

function renderAdminStepsList() {
  const container = document.getElementById('adminStepsContainer');
  if (!container) return;
  if (!window.adminActivePart) {
    container.innerHTML = '<p style="font-size:0.85rem; color:var(--muted);">上の検索欄またはプルダウンから製品品番を選択するか、CSVを取り込んでください。</p>';
    return;
  }

  const materials = window.materialMastersCache || {};
  const matKeys = Object.keys(materials).sort();

  container.innerHTML = window.adminStepsData.map((s, idx) => {
    const isSel = idx === selectedAdminStepIdx ? 'selected' : '';
    let originBadge = '';
    if (s.fromCsv) {
      originBadge = `<span style="font-size:0.72rem; background:var(--primary-light); color:var(--primary-dark); padding:2px 6px; border-radius:4px; font-weight:700;">CSV連携${s.refName ? ` (${s.refName})` : ''}</span>`;
    } else if (s.type === 'BAKERY') {
      originBadge = `<span style="font-size:0.72rem; background:var(--ai-light); color:var(--ai-color); padding:2px 6px; border-radius:4px; font-weight:700;">👻シルエット＋3連写AI</span>`;
    } else if (s.type === 'OCR') {
      originBadge = `<span style="font-size:0.72rem; background:#e0f7fa; color:#006064; padding:2px 6px; border-radius:4px; font-weight:700;">🔤 OCR文字検査</span>`;
    } else {
      originBadge = `<span style="font-size:0.72rem; background:#e8f5e9; color:#2e7d32; padding:2px 6px; border-radius:4px; font-weight:700;">追加コードステップ</span>`;
    }

    const linkedMat = s.materialCode ? materials[s.materialCode] : null;
    const matSampleCnt = linkedMat ? (linkedMat.bakerySamples || []).length : (s.bakerySamples || []).length;
    const hasGhost = !!(linkedMat?.ghostImage || s.ghostImage);
    const matOptions = `<option value="">-- 材料マスターを選択 (${matKeys.length}件) --</option>` +
      matKeys.map(mk => {
        const mObj = materials[mk];
        const mMemo = mObj.memo ? ` [${mObj.memo}]` : '';
        const cnt = (mObj.bakerySamples || []).length;
        const gMark = mObj.ghostImage ? '👻' : '';
        return `<option value="${mk}" ${s.materialCode === mk ? 'selected' : ''}>${mk}${mMemo} (良品:${cnt}枚${gMark})</option>`;
      }).join('');

    let detailSettingHtml = '';
    if (s.type === 'BARCODE') {
      detailSettingHtml = `
        <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap; font-size:0.8rem;">
          <label>正解コード:</label>
          <input type="text" value="${s.expectedBarcode || ''}" style="flex:1; padding:4px;" onclick="event.stopPropagation();" onchange="updateAdminStepField(${idx}, 'expectedBarcode', this.value)">
          <button class="btn btn-primary" style="padding:4px 8px; font-size:0.75rem;" onclick="event.stopPropagation(); captureExpectedBarcodeFromCam(${idx})">🎯 枠内コード読取</button>
        </div>
      `;
    } else if (s.type === 'OCR') {
      const mMode = s.ocrMatchMode || 'EXACT';
      detailSettingHtml = `
        <div style="background:#e0f7fa; border:1px solid #80deea; border-radius:6px; padding:8px; display:flex; flex-direction:column; gap:6px; font-size:0.8rem;" onclick="event.stopPropagation();">
          <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
            <label style="font-weight:700; color:#006064;">🔤 正解文字列:</label>
            <input type="text" value="${s.expectedOcrText || ''}" placeholder="例: RU-L9LF(S) や LOT-01" style="flex:1; min-width:140px; padding:4px 6px;" onchange="updateAdminStepField(${idx}, 'expectedOcrText', normalizeCodeString(this.value))">
            <button type="button" class="btn btn-primary" style="background:#0097a7; padding:4px 8px; font-size:0.75rem;" onclick="captureExpectedOcrFromCam(${idx})">🎯 枠内文字読取</button>
          </div>
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px;">
            <span style="font-size:0.75rem; color:#006064;">※設定画面の「大文字小文字無視」「Oと0同一視」「1とI同一視」「OCR枠サイズ」が自動適用されます</span>
            <div style="display:flex; gap:4px; align-items:center;">
              <label style="font-weight:700; color:#006064;">判定条件:</label>
              <select style="padding:3px;" ontouchstart="event.stopPropagation();" onchange="updateAdminStepField(${idx}, 'ocrMatchMode', this.value)">
                <option value="EXACT" ${mMode === 'EXACT' ? 'selected' : ''}>完全一致</option>
                <option value="CONTAINS" ${mMode === 'CONTAINS' ? 'selected' : ''}>正解文字を含む (部分一致)</option>
              </select>
            </div>
          </div>
        </div>
      `;
    } else {
      detailSettingHtml = `
        <div style="background:#f3e5f5; border:1px solid #ce93d8; border-radius:6px; padding:8px; display:flex; flex-direction:column; gap:6px; font-size:0.8rem;" onclick="event.stopPropagation();">
          <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
            <label style="font-weight:700; color:var(--ai-color);">🥐 照合する材料マスター:</label>
            <input type="text" placeholder="🔎 材料絞り込み..." style="width:125px; padding:3px 6px; font-size:0.78rem;" oninput="filterStepMaterialSelect(${idx}, this.value)">
            <select id="selStepMat_${idx}" style="flex:1; min-width:170px; padding:4px;" ontouchstart="event.stopPropagation();" onchange="assignMaterialMasterToStep(${idx}, this.value)">
              ${matOptions}
            </select>
          </div>
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px;">
            <span>
              状態: ${s.materialCode
                ? (linkedMat ? `<strong style="color:var(--success);">✅ 材料 [${s.materialCode}] 連携中 (良品:${matSampleCnt}枚 / ${hasGhost ? '👻シルエット有' : 'シルエット未登録'})</strong>` : `<strong style="color:var(--danger);">⚠️ 材料 [${s.materialCode}] が未登録</strong>`)
                : `<span style="color:var(--muted);">材料マスター未選択 (個別良品:${matSampleCnt}枚)</span>`}
            </span>
            <div style="display:flex; gap:6px; align-items:center;">
              <label>合格一致率(%):</label>
              <input type="number" value="${s.bakeryThreshold || (linkedMat ? linkedMat.bakeryThreshold : 80)}" min="50" max="99" style="width:65px; padding:3px;" onchange="updateAdminStepField(${idx}, 'bakeryThreshold', parseInt(this.value,10))">
              <button type="button" class="btn btn-ai" style="padding:3px 8px; font-size:0.74rem;" onclick="openMaterialMasterFromStep('${s.materialCode || ''}')">✏️ 材料マスターを編集</button>
            </div>
          </div>
        </div>
      `;
    }

    return `
      <div class="step-admin-item ${isSel} ${s.fromCsv ? 'from-csv' : 'custom-step'}" onclick="selectAdminStep(${idx})">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:4px; flex-wrap:wrap;">
          <strong>Step ${idx + 1}: 【 ${s.name} 】 ${originBadge}</strong>
          <div style="display:flex; gap:4px;">
            <button class="btn" style="padding:2px 7px;" onclick="event.stopPropagation(); moveAdminStep(${idx}, -1)">▲</button>
            <button class="btn" style="padding:2px 7px;" onclick="event.stopPropagation(); moveAdminStep(${idx}, 1)">▼</button>
            <button class="btn btn-danger" style="padding:2px 7px;" onclick="event.stopPropagation(); deleteAdminStep(${idx})">✕</button>
          </div>
        </div>

        <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap; font-size:0.8rem;">
          <label>工程名:</label>
          <input type="text" value="${s.name}" style="width:120px; padding:4px;" onclick="event.stopPropagation();" onchange="updateAdminStepField(${idx}, 'name', this.value)">
          <label>種別:</label>
          <select style="padding:4px;" onclick="event.stopPropagation();" ontouchstart="event.stopPropagation();" onchange="updateAdminStepField(${idx}, 'type', this.value)">
            <option value="BARCODE" ${s.type === 'BARCODE' ? 'selected' : ''}>📷 QR/バーコード照合</option>
            <option value="OCR" ${s.type === 'OCR' ? 'selected' : ''}>🔤 OCR文字照合 (ラベル印字確認)</option>
            <option value="BAKERY" ${s.type === 'BAKERY' ? 'selected' : ''}>🥐 パン屋AI (材料マスター照合)</option>
          </select>
        </div>

        ${detailSettingHtml}
      </div>
    `;
  }).join('');
}

function filterStepMaterialSelect(stepIdx, query) {
  const sel = document.getElementById(`selStepMat_${stepIdx}`);
  if (!sel) return;
  const materials = window.materialMastersCache || {};
  const allKeys = Object.keys(materials).sort();
  const qNorm = normalizeCodeString(query);
  const filtered = !qNorm ? allKeys : allKeys.filter(k => {
    const m = materials[k] || {};
    return normalizeCodeString(k).includes(qNorm) || normalizeCodeString(m.memo || '').includes(qNorm);
  });
  const currentVal = window.adminStepsData[stepIdx]?.materialCode || '';
  sel.innerHTML = `<option value="">-- 材料マスターを選択 (${filtered.length}件) --</option>` +
    filtered.map(mk => {
      const mObj = materials[mk];
      const mMemo = mObj.memo ? ` [${mObj.memo}]` : '';
      const cnt = (mObj.bakerySamples || []).length;
      const gMark = mObj.ghostImage ? '👻' : '';
      return `<option value="${mk}" ${currentVal === mk ? 'selected' : ''}>${mk}${mMemo} (良品:${cnt}枚${gMark})</option>`;
    }).join('');
}

async function assignMaterialMasterToStep(stepIdx, matCode) {
  const step = window.adminStepsData[stepIdx];
  if (!step) return;
  step.materialCode = matCode || '';
  const mat = window.materialMastersCache[matCode];
  if (mat) {
    if (!step.name || step.name.startsWith('ワーク外観') || step.name.startsWith('材料照合')) {
      step.name = mat.memo ? `${matCode} (${mat.memo})` : matCode;
    }
    step.bakeryThreshold = mat.bakeryThreshold || 80;
  }
  step.isFullFrame = true;
  await autoSaveAdminProfile();
  renderAdminStepsList();
  drawAdminCanvas();
}

async function openMaterialMasterFromStep(matCode) {
  if (matCode && window.materialMastersCache[matCode]) {
    window.activeMaterialCode = matCode;
  }
  await navigateTo('materialMasterPage');
}

function selectAdminStep(idx) {
  selectedAdminStepIdx = idx;
  renderAdminStepsList();
  drawAdminCanvas();
}

async function updateAdminStepField(idx, field, val) {
  if (!window.adminStepsData[idx]) return;
  window.adminStepsData[idx][field] = val;
  window.adminStepsData[idx].isFullFrame = true;
  await autoSaveAdminProfile();
  renderAdminStepsList();
  drawAdminCanvas();
}

async function moveAdminStep(idx, dir) {
  const target = idx + dir;
  if (target < 0 || target >= window.adminStepsData.length) return;
  const temp = window.adminStepsData[idx];
  window.adminStepsData[idx] = window.adminStepsData[target];
  window.adminStepsData[target] = temp;
  selectedAdminStepIdx = target;
  await autoSaveAdminProfile();
  renderAdminStepsList();
  drawAdminCanvas();
}

async function deleteAdminStep(idx) {
  window.adminStepsData.splice(idx, 1);
  selectedAdminStepIdx = Math.max(0, window.adminStepsData.length - 1);
  await autoSaveAdminProfile();
  renderAdminStepsList();
  drawAdminCanvas();
}

async function addAdminCustomStep(type) {
  blurActiveInput();
  if (!window.adminActivePart) return alert('先に製品品番を選択または新規作成してください');

  const materials = window.materialMastersCache || {};
  const matKeys = Object.keys(materials).sort();
  const defaultMatCode = (type === 'BAKERY' && matKeys.length > 0) ? matKeys[0] : '';
  const defaultMat = defaultMatCode ? materials[defaultMatCode] : null;

  let defaultStepName = `追加コード ${window.adminStepsData.length + 1}`;
  if (type === 'BAKERY') {
    defaultStepName = defaultMatCode ? (defaultMat?.memo ? `${defaultMatCode} (${defaultMat.memo})` : defaultMatCode) : `材料照合 ${window.adminStepsData.length + 1}`;
  } else if (type === 'OCR') {
    defaultStepName = `ラベル文字確認 ${window.adminStepsData.length + 1}`;
  }

  window.adminStepsData.push({
    name: defaultStepName,
    type: type,
    materialCode: defaultMatCode,
    fromCsv: false,
    isFullFrame: true,
    x: 0, y: 0, w: adminCanvas.width, h: adminCanvas.height,
    baseW: adminCanvas.width, baseH: adminCanvas.height,
    bakerySamples: [],
    bakeryThreshold: defaultMat ? (defaultMat.bakeryThreshold || 80) : 80,
    expectedBarcode: '',
    expectedOcrText: type === 'OCR' ? window.adminActivePart : '',
    ocrMatchMode: 'EXACT'
  });
  selectedAdminStepIdx = window.adminStepsData.length - 1;
  await autoSaveAdminProfile();
  renderAdminStepsList();
  drawAdminCanvas();
}

async function duplicateSelectedStep() {
  const cur = window.adminStepsData[selectedAdminStepIdx];
  if (!cur) return;
  const copy = JSON.parse(JSON.stringify(cur));
  copy.name = cur.name + '_複製';
  copy.fromCsv = false;
  copy.isFullFrame = true;
  window.adminStepsData.push(copy);
  selectedAdminStepIdx = window.adminStepsData.length - 1;
  await autoSaveAdminProfile();
  renderAdminStepsList();
  drawAdminCanvas();
}

async function registerBakerySample(idx) {
  if (!isCamRunning) return alert('先に「📷 設定用カメラ起動」を押してください');
  const s = window.adminStepsData[idx];
  const vec = await extractBakeryFeatureVector(adminCanvas);
  if (!s.bakerySamples) s.bakerySamples = [];
  s.bakerySamples.push(vec);
  if (!s.ghostImage && typeof captureGhostImageDataUrl === 'function') {
    s.ghostImage = captureGhostImageDataUrl(adminCanvas);
  }
  s.isFullFrame = true;
  playBuzzerPattern('OK');
  await autoSaveAdminProfile();
  renderAdminStepsList();
  drawAdminCanvas();
}

async function clearBakerySamples(idx) {
  window.adminStepsData[idx].bakerySamples = [];
  window.adminStepsData[idx].ghostImage = null;
  await autoSaveAdminProfile();
  renderAdminStepsList();
  drawAdminCanvas();
}

async function captureExpectedBarcodeFromCam(idx) {
  if (!isCamRunning) return alert('先に「📷 設定用カメラ起動」を押してください');
  const s = window.adminStepsData[idx];
  const res = await detectBarcodeFromCanvas(adminCanvas, s);
  if (!res) return alert('枠内からコードを読み取れませんでした');
  s.expectedBarcode = applyQrSubstring(res.value, res.isQr);
  playBuzzerPattern('OK');
  await autoSaveAdminProfile();
  renderAdminStepsList();
}

async function captureExpectedOcrFromCam(idx) {
  if (!isCamRunning) return alert('先に「📷 設定用カメラ起動」を押してください');
  const s = window.adminStepsData[idx];
  if (!s) return;

  const coords = getScaledStepCoords(s, adminCanvas.width, adminCanvas.height);
  if (typeof recognizeOcrFromCanvasRect !== 'function') return;

  const videoEl = document.getElementById('videoSource');
  const rawSource = (videoEl && isCamRunning && videoEl.readyState >= 2) ? videoEl : adminCanvas;
  const readText = await recognizeOcrFromCanvasRect(rawSource, coords.x, coords.y, coords.w, coords.h);
  if (!readText) {
    return alert('水色の枠内から文字を読み取れませんでした。文字を枠の中央に合わせて再度お試しください。');
  }
  s.expectedOcrText = readText;
  playBuzzerPattern('OK');
  await autoSaveAdminProfile();
  renderAdminStepsList();
  drawAdminCanvas();
}

async function exportAllProfilesJson() {
  const data = {
    profiles: (await idbGetRaw(STORAGE_KEY)) || {},
    materialMasters: (await idbGetRaw(MATERIAL_MASTER_KEY)) || {},
    csvTableA,
    csvTableB,
    qrRangeConfig,
    audioConfig
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `pokayoke_master_backup_${Date.now()}.json`;
  a.click();
}

function importAllProfilesJson(e) {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async (evt) => {
    try {
      const obj = JSON.parse(evt.target.result);
      if (obj.profiles) await idbSet(STORAGE_KEY, obj.profiles);
      if (obj.materialMasters) {
        await idbSet(MATERIAL_MASTER_KEY, obj.materialMasters);
        window.materialMastersCache = obj.materialMasters;
      }
      if (obj.csvTableA) { csvTableA = obj.csvTableA; await idbSet(TABLE_A_KEY, csvTableA); }
      if (obj.csvTableB) { csvTableB = obj.csvTableB; await idbSet(TABLE_B_KEY, csvTableB); }
      if (obj.qrRangeConfig) { qrRangeConfig = obj.qrRangeConfig; localStorage.setItem(QR_CONFIG_KEY, JSON.stringify(qrRangeConfig)); }
      if (obj.audioConfig) { audioConfig = obj.audioConfig; localStorage.setItem(AUDIO_CONFIG_KEY, JSON.stringify(audioConfig)); applyAudioConfigToUI(); }
      await updateProfileDropdowns(false);
      await updateMaterialMasterDropdowns(false);
      alert('JSON設定データ（製品ステップ＆材料マスター含む）を復元しました。');
    } catch (err) {
      alert('JSONファイルの形式が正しくありません。');
    }
  };
  reader.readAsText(file);
}

function setupKeyboardShortcuts() {
  const extInp = document.getElementById('externalPartInput');
  if (extInp) {
    extInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submitExternalPartInput(); }
    });
  }
  const bcInp = document.getElementById('workerStepBarcodeInput');
  if (bcInp) {
    bcInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); handleWorkerBarcodeInput(); }
    });
  }
  const workerTopInp = document.getElementById('txtWorkerInput');
  if (workerTopInp) {
    workerTopInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); registerWorker(); }
    });
  }

  window.addEventListener('keydown', async (e) => {
    const tag = (e.target && e.target.tagName) ? e.target.tagName : '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    const ngOv = document.getElementById('ngOverlay');
    if (ngOv && ngOv.style.display === 'flex') return;

    if (e.code === 'Space' && activePage === 'inspectPage') {
      e.preventDefault();
      executeCurrentStepInspection();
      return;
    }

    const now = Date.now();
    if (now - headlessScannerLastTime > 500) {
      headlessScannerBuffer = '';
    }
    headlessScannerLastTime = now;

    if (e.key === 'Enter') {
      const scanned = normalizeCodeString(headlessScannerBuffer);
      headlessScannerBuffer = '';
      if (scanned.length >= 2) {
        e.preventDefault();
        const workerModal = document.getElementById('workerAuthModal');
        if (workerModal && workerModal.style.display === 'flex') {
          await completeWorkerModalRegistration(scanned);
          return;
        }
        if (activePage === 'partScanPage') {
          await tryStartInspectionWithPart(scanned);
        } else if (activePage === 'inspectPage' && !window.isChatteringCooldown && !isInspectingStep) {
          const step = window.currentSteps[window.currentStepIdx];
          if (step && step.type === 'BARCODE') {
            verifyStepBarcodeValue(scanned, false, step);
          } else if (step && step.type === 'OCR') {
            verifyStepOcrValue(scanned, step);
          }
        }
      }
    } else if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
      headlessScannerBuffer += e.key;
    }
  });
}
