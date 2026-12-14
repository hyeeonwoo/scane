/* =========================================================
 * 무제한 스캔 - 화면 / 페이지 관리 / 편집기 / PDF / 공유
 * ========================================================= */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const SRC_MAX = 2400;      // 원본 보관 해상도 (긴 변)
  const OUT_MAX = 2200;      // 최종 결과 해상도 (긴 변, A4 약 190dpi)
  const PREVIEW_MAX = 1100;  // 편집 미리보기 해상도
  const JPEG_Q = 0.88;

  const state = {
    pages: [],   // { id, srcBlob, srcW, srcH, corners, filter, brightness, contrast, rotation, outBlob, thumbUrl, busy }
    pdf: null,   // { blob }
  };
  let nextId = 1;

  /* ================= 공통 유틸 ================= */
  let toastTimer;
  function toast(msg, ms = 2200) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    if (ms) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }

  const canvasToBlob = (canvas, type = 'image/jpeg', q = JPEG_Q) =>
    new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('이미지 변환 실패'))), type, q));

  function loadImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('이미지를 열 수 없습니다')); };
      img.src = url;
    });
  }

  // 파일/Blob → (긴 변 maxLong 이하로 줄인) 캔버스. EXIF 회전은 브라우저가 자동 적용.
  async function blobToCanvas(blob, maxLong) {
    const img = await loadImage(blob);
    const iw = img.naturalWidth, ih = img.naturalHeight;
    const s = maxLong ? Math.min(1, maxLong / Math.max(iw, ih)) : 1;
    const c = document.createElement('canvas');
    c.width = Math.round(iw * s);
    c.height = Math.round(ih * s);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return c;
  }

  function freeCanvas(c) { if (c) { c.width = 0; c.height = 0; } }

  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

  function defaultFileName() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `스캔문서_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
  }

  function sanitizeName(name) {
    let n = (name || '').trim().replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
    if (!n) n = defaultFileName();
    return n + '.pdf';
  }

  function formatSize(bytes) {
    if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + 'KB';
    return (bytes / 1024 / 1024).toFixed(1) + 'MB';
  }

  /* ================= 스캔 엔진 로드 ================= */
  const engineChip = $('engineStatus');
  const engineReady = Scanner.load()
    .then(() => { engineChip.hidden = true; })
    .catch((e) => {
      console.error(e);
      engineChip.textContent = '엔진 로드 실패 · 새로고침';
      engineChip.className = 'chip chip-error';
      engineChip.onclick = () => location.reload();
      throw e;
    });
  engineReady.catch(() => {});

  /* ================= 페이지 처리 ================= */
  async function renderPageOutput(page) {
    const src = await blobToCanvas(page.srcBlob);
    try {
      const out = Scanner.process(src, page.corners, page, OUT_MAX);
      const blob = await canvasToBlob(out, 'image/jpeg', JPEG_Q);
      freeCanvas(out);
      if (page.thumbUrl) URL.revokeObjectURL(page.thumbUrl);
      page.outBlob = blob;
      page.thumbUrl = URL.createObjectURL(blob);
    } finally {
      freeCanvas(src);
    }
  }

  async function importFiles(fileList) {
    const files = [...fileList].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|heic|heif|webp)$/i.test(f.name));
    if (!files.length) return;

    if (!Scanner.ready) toast('스캔 엔진을 준비하는 중이에요… 잠시만요', 0);
    try { await engineReady; } catch { toast('스캔 엔진을 불러오지 못했어요. 인터넷 연결 후 새로고침해 주세요.', 4000); return; }

    const added = [];
    for (let i = 0; i < files.length; i++) {
      if (files.length > 1) toast(`처리 중… ${i + 1} / ${files.length}`, 0);
      const page = {
        id: nextId++, filter: 'magic', brightness: 0, contrast: 0, rotation: 0,
        busy: true, srcBlob: null, outBlob: null, thumbUrl: null,
      };
      state.pages.push(page);
      renderGrid();
      await nextFrame();
      try {
        const canvas = await blobToCanvas(files[i], SRC_MAX);
        page.srcW = canvas.width;
        page.srcH = canvas.height;
        page.srcBlob = await canvasToBlob(canvas, 'image/jpeg', 0.92);
        page.corners = Scanner.detectCorners(canvas) || Scanner.fullCorners(canvas.width, canvas.height);
        freeCanvas(canvas);
        await renderPageOutput(page);
        page.busy = false;
        added.push(page);
      } catch (e) {
        console.error(e);
        state.pages.splice(state.pages.indexOf(page), 1);
        toast(`사진을 처리하지 못했어요 (${files[i].name || '이미지'})`, 3000);
      }
      renderGrid();
    }
    if (files.length > 1) toast(`${added.length}장 추가했어요. 썸네일을 누르면 수정할 수 있어요.`);
    else $('toast').hidden = true;

    // 한 장만 찍었으면 바로 편집 화면으로 (꼭짓점 확인용)
    if (files.length === 1 && added.length === 1) openEditor(added[0]);
  }

  /* ================= 메인 화면 ================= */
  function renderGrid() {
    const grid = $('pageGrid');
    const n = state.pages.length;
    $('emptyState').hidden = n > 0;
    grid.hidden = n === 0;
    $('btnClearAll').hidden = n === 0;
    $('btnMakePdf').disabled = n === 0 || state.pages.some((p) => p.busy);
    $('pageCount').textContent = n ? `(${n}장)` : '';

    grid.innerHTML = '';
    state.pages.forEach((p, i) => {
      const li = document.createElement('li');
      li.className = 'card';
      li.innerHTML = `
        <button class="card-thumb" data-act="edit" aria-label="${i + 1}페이지 편집">
          ${p.thumbUrl ? `<img src="${p.thumbUrl}" alt="${i + 1}페이지" />` : ''}
        </button>
        <span class="card-num">${i + 1}</span>
        ${p.busy ? '<div class="card-busy"><div class="spinner"></div></div>' : ''}
        <div class="card-actions">
          <button data-act="left" aria-label="앞으로" ${i === 0 ? 'disabled' : ''}>◀</button>
          <button data-act="del" class="del" aria-label="삭제">🗑</button>
          <button data-act="right" aria-label="뒤로" ${i === n - 1 ? 'disabled' : ''}>▶</button>
        </div>`;
      li.dataset.id = p.id;
      grid.appendChild(li);
    });

    if (n) {
      const add = document.createElement('li');
      add.innerHTML = '<label class="add-card" for="inputCamera"><b>+</b>추가 촬영</label>';
      grid.appendChild(add);
    }
  }

  $('pageGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const li = btn.closest('li');
    const idx = state.pages.findIndex((p) => String(p.id) === li.dataset.id);
    if (idx < 0) return;
    const page = state.pages[idx];
    if (page.busy) return;
    const act = btn.dataset.act;
    if (act === 'edit') openEditor(page);
    else if (act === 'left' && idx > 0) {
      [state.pages[idx - 1], state.pages[idx]] = [state.pages[idx], state.pages[idx - 1]];
      renderGrid();
    } else if (act === 'right' && idx < state.pages.length - 1) {
      [state.pages[idx + 1], state.pages[idx]] = [state.pages[idx], state.pages[idx + 1]];
      renderGrid();
    } else if (act === 'del') {
      if (!confirm(`${idx + 1}페이지를 삭제할까요?`)) return;
      if (page.thumbUrl) URL.revokeObjectURL(page.thumbUrl);
      state.pages.splice(idx, 1);
      renderGrid();
    }
  });

  $('btnClearAll').addEventListener('click', () => {
    if (!confirm(`스캔한 ${state.pages.length}장을 모두 삭제할까요?`)) return;
    state.pages.forEach((p) => p.thumbUrl && URL.revokeObjectURL(p.thumbUrl));
    state.pages = [];
    renderGrid();
  });

  for (const id of ['inputCamera', 'inputAlbum']) {
    $(id).addEventListener('change', (e) => {
      const files = e.target.files;
      importFiles(files).finally(() => { e.target.value = ''; });
    });
  }

  // 작업 중 실수로 페이지를 닫지 않도록
  window.addEventListener('beforeunload', (e) => {
    if (state.pages.length) { e.preventDefault(); e.returnValue = ''; }
  });

  /* ================= 편집기 ================= */
  const ed = {
    page: null,
    src: null,          // 원본 캔버스 (SRC 해상도)
    view: null,         // 화면 표시용 축소 캔버스
    corners: null,      // 편집 중인 꼭짓점 (원본 좌표)
    opts: null,         // { filter, brightness, contrast, rotation }
    scale: 1,           // 원본 → 화면(CSS px) 배율
    dpr: 1,
    drag: -1,
    warped: null,       // 미리보기용 펴진 Mat (꼭짓점 바뀌면 다시 만듦)
    warpedKey: '',
    mode: 'crop',
  };

  const cropCanvas = $('cropCanvas');
  const previewCanvas = $('previewCanvas');
  const loupe = $('loupe');
  const stage = $('stage');

  async function openEditor(page) {
    try { await engineReady; } catch { return; }
    ed.page = page;
    ed.corners = page.corners.map((p) => ({ ...p }));
    ed.opts = { filter: page.filter, brightness: page.brightness, contrast: page.contrast, rotation: page.rotation };
    $('edTitle').textContent = `페이지 ${state.pages.indexOf(page) + 1} / ${state.pages.length}`;
    $('editor').hidden = false;
    setBusy(true);
    ed.src = await blobToCanvas(page.srcBlob);
    setBusy(false);
    syncFilterUI();
    setMode('crop');
  }

  function closeEditor() {
    $('editor').hidden = true;
    freeCanvas(ed.src); freeCanvas(ed.view);
    ed.src = ed.view = null;
    if (ed.warped) { ed.warped.delete(); ed.warped = null; ed.warpedKey = ''; }
    ed.page = null;
  }

  function setBusy(on) { $('stageBusy').hidden = !on; }

  function setMode(mode) {
    ed.mode = mode;
    $('tabCrop').classList.toggle('active', mode === 'crop');
    $('tabFilter').classList.toggle('active', mode === 'filter');
    $('cropTools').hidden = mode !== 'crop';
    $('filterTools').hidden = mode !== 'filter';
    cropCanvas.hidden = mode !== 'crop';
    previewCanvas.hidden = mode !== 'filter';
    if (mode === 'crop') layoutCrop();
    else renderPreview();
  }

  /* ----- 자르기 화면 ----- */
  function layoutCrop() {
    if (!ed.src) return;
    const pad = 36; // 손잡이가 잘리지 않게 여유
    const rect = stage.getBoundingClientRect();
    const availW = rect.width - pad * 2, availH = rect.height - pad * 2;
    const s = Math.min(availW / ed.src.width, availH / ed.src.height);
    ed.scale = s;
    ed.dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = Math.round(ed.src.width * s), cssH = Math.round(ed.src.height * s);
    ed.pad = 20;
    cropCanvas.style.width = cssW + ed.pad * 2 + 'px';
    cropCanvas.style.height = cssH + ed.pad * 2 + 'px';
    cropCanvas.width = Math.round((cssW + ed.pad * 2) * ed.dpr);
    cropCanvas.height = Math.round((cssH + ed.pad * 2) * ed.dpr);

    // 축소본 미리 만들어 두기 (드래그 중 빠르게 다시 그리기 위해)
    freeCanvas(ed.view);
    ed.view = document.createElement('canvas');
    ed.view.width = Math.round(cssW * ed.dpr);
    ed.view.height = Math.round(cssH * ed.dpr);
    const vctx = ed.view.getContext('2d');
    vctx.imageSmoothingQuality = 'high';
    vctx.drawImage(ed.src, 0, 0, ed.view.width, ed.view.height);
    drawCrop();
  }

  const toScreen = (p) => ({ x: ed.pad + p.x * ed.scale, y: ed.pad + p.y * ed.scale });

  function drawCrop() {
    const ctx = cropCanvas.getContext('2d');
    const d = ed.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cropCanvas.width, cropCanvas.height);
    ctx.setTransform(d, 0, 0, d, 0, 0);
    const vw = ed.view.width / d, vh = ed.view.height / d;
    ctx.drawImage(ed.view, ed.pad, ed.pad, vw, vh);

    const pts = ed.corners.map(toScreen);
    // 선택 영역 밖 어둡게
    ctx.save();
    ctx.beginPath();
    ctx.rect(ed.pad, ed.pad, vw, vh);
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 3; i >= 1; i--) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(0,0,0,.5)';
    ctx.fill('evenodd');
    ctx.restore();

    // 테두리
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.closePath();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#3b82f6';
    ctx.stroke();

    // 손잡이
    pts.forEach((p, i) => {
      ctx.beginPath();
      ctx.arc(p.x, p.y, i === ed.drag ? 15 : 12, 0, Math.PI * 2);
      ctx.fillStyle = i === ed.drag ? 'rgba(59,130,246,.55)' : 'rgba(255,255,255,.35)';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#fff';
      ctx.stroke();
    });
  }

  function pointerPos(e) {
    const r = cropCanvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  cropCanvas.addEventListener('pointerdown', (e) => {
    if (!ed.src) return;
    const p = pointerPos(e);
    let best = -1, bestD = 44; // 손가락 터치 반경
    ed.corners.map(toScreen).forEach((c, i) => {
      const dd = Math.hypot(c.x - p.x, c.y - p.y);
      if (dd < bestD) { bestD = dd; best = i; }
    });
    if (best < 0) return;
    e.preventDefault();
    ed.drag = best;
    const c = toScreen(ed.corners[best]);
    ed.grab = { dx: c.x - p.x, dy: c.y - p.y };
    cropCanvas.setPointerCapture(e.pointerId);
    moveCorner(p);
  });

  cropCanvas.addEventListener('pointermove', (e) => {
    if (ed.drag < 0) return;
    e.preventDefault();
    moveCorner(pointerPos(e));
  });

  function endDrag() {
    if (ed.drag < 0) return;
    ed.drag = -1;
    loupe.hidden = true;
    drawCrop();
  }
  cropCanvas.addEventListener('pointerup', endDrag);
  cropCanvas.addEventListener('pointercancel', endDrag);

  function moveCorner(p) {
    const x = (p.x + ed.grab.dx - ed.pad) / ed.scale;
    const y = (p.y + ed.grab.dy - ed.pad) / ed.scale;
    const c = ed.corners[ed.drag];
    c.x = Math.max(0, Math.min(ed.src.width, x));
    c.y = Math.max(0, Math.min(ed.src.height, y));
    drawCrop();
    drawLoupe(c);
  }

  // 손가락에 가려지는 부분을 확대해서 보여주는 돋보기
  function drawLoupe(c) {
    loupe.hidden = false;
    const sp = toScreen(c);
    const canvasRect = cropCanvas.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    const screenX = canvasRect.left - stageRect.left + sp.x;
    const screenY = canvasRect.top - stageRect.top + sp.y;
    loupe.classList.toggle('right', screenX < 150 && screenY < 150);

    const ctx = loupe.getContext('2d');
    const L = loupe.width;
    const zoom = 2.5; // 화면 대비 배율
    const srcSize = (L / zoom) / ed.scale / (L / 112); // 원본 좌표 기준 영역 크기
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, L, L);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(ed.src, c.x - srcSize / 2, c.y - srcSize / 2, srcSize, srcSize, 0, 0, L, L);
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(L / 2, L / 2 - 14); ctx.lineTo(L / 2, L / 2 + 14);
    ctx.moveTo(L / 2 - 14, L / 2); ctx.lineTo(L / 2 + 14, L / 2);
    ctx.stroke();
  }

  $('btnAutoDetect').addEventListener('click', () => {
    const found = Scanner.detectCorners(ed.src);
    if (found) { ed.corners = found; toast('문서 테두리를 찾았어요'); }
    else toast('테두리를 찾지 못했어요. 직접 조정해 주세요.');
    drawCrop();
  });
  $('btnFullImage').addEventListener('click', () => {
    ed.corners = Scanner.fullCorners(ed.src.width, ed.src.height);
    drawCrop();
  });
  $('btnToFilter').addEventListener('click', () => setMode('filter'));
  $('tabCrop').addEventListener('click', () => setMode('crop'));
  $('tabFilter').addEventListener('click', () => setMode('filter'));

  /* ----- 보정 화면 ----- */
  let previewQueued = false;
  function renderPreview() {
    if (previewQueued) return;
    previewQueued = true;
    requestAnimationFrame(() => {
      previewQueued = false;
      if (!ed.src || ed.mode !== 'filter') return;
      const key = JSON.stringify(ed.corners);
      if (key !== ed.warpedKey) {
        if (ed.warped) ed.warped.delete();
        ed.warped = Scanner.warp(ed.src, Scanner.orderCorners(ed.corners), PREVIEW_MAX);
        ed.warpedKey = key;
      }
      const out = Scanner.applyFilter(ed.warped, ed.opts);
      Scanner.matToCanvas(out, previewCanvas);
      out.delete();
    });
  }

  function syncFilterUI() {
    document.querySelectorAll('.filter-btn[data-filter]').forEach((b) => {
      b.classList.toggle('active', b.dataset.filter === ed.opts.filter);
    });
    $('slBrightness').value = ed.opts.brightness;
    $('slContrast').value = ed.opts.contrast;
    $('ovBrightness').textContent = ed.opts.brightness;
    $('ovContrast').textContent = ed.opts.contrast;
    const bw = ed.opts.filter === 'bw';
    $('contrastRow').classList.toggle('disabled', bw);
    $('bwHint').hidden = !bw;
  }

  document.querySelectorAll('.filter-btn[data-filter]').forEach((b) => {
    b.addEventListener('click', () => {
      ed.opts.filter = b.dataset.filter;
      syncFilterUI();
      renderPreview();
    });
  });
  $('btnRotate').addEventListener('click', () => {
    ed.opts.rotation = (ed.opts.rotation + 90) % 360;
    renderPreview();
  });
  $('slBrightness').addEventListener('input', (e) => {
    ed.opts.brightness = +e.target.value;
    $('ovBrightness').textContent = e.target.value;
    renderPreview();
  });
  $('slContrast').addEventListener('input', (e) => {
    ed.opts.contrast = +e.target.value;
    $('ovContrast').textContent = e.target.value;
    renderPreview();
  });

  $('edCancel').addEventListener('click', closeEditor);
  $('edDone').addEventListener('click', async () => {
    const page = ed.page;
    if (!page) return;
    setBusy(true);
    await nextFrame();
    try {
      page.corners = Scanner.orderCorners(ed.corners);
      Object.assign(page, ed.opts);
      await renderPageOutput(page);
      closeEditor();
      renderGrid();
    } catch (e) {
      console.error(e);
      toast('저장 중 문제가 생겼어요. 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  });

  window.addEventListener('resize', () => { if (!$('editor').hidden && ed.mode === 'crop') layoutCrop(); });

  /* ================= PDF 만들기 ================= */
  const A4 = [595.28, 841.89]; // pt (210 × 297mm)

  async function buildPdf() {
    if (!window.PDFLib) throw new Error('PDF 라이브러리를 불러오지 못했어요');
    const { PDFDocument } = window.PDFLib;
    const doc = await PDFDocument.create();
    for (const p of state.pages) {
      const img = await doc.embedJpg(await p.outBlob.arrayBuffer());
      const page = doc.addPage(A4);
      const s = Math.min(A4[0] / img.width, A4[1] / img.height);
      const w = img.width * s, h = img.height * s;
      page.drawImage(img, { x: (A4[0] - w) / 2, y: (A4[1] - h) / 2, width: w, height: h });
    }
    doc.setProducer('무제한 스캔');
    doc.setCreator('무제한 스캔');
    const bytes = await doc.save();
    return new Blob([bytes], { type: 'application/pdf' });
  }

  async function openPdfSheet() {
    if (!state.pages.length) return;
    $('pdfName').value = defaultFileName();
    $('pdfSheet').hidden = false;
    $('btnShare').disabled = true;
    $('btnDownload').disabled = true;
    $('pdfInfo').textContent = `PDF 만드는 중… (${state.pages.length}장)`;
    state.pdf = null;
    try {
      // 공유는 '버튼 클릭' 순간에 바로 호출돼야 해서(특히 iPhone) PDF를 미리 만들어 둡니다
      const blob = await buildPdf();
      state.pdf = { blob };
      $('pdfInfo').textContent = `준비 완료 · ${state.pages.length}페이지 · ${formatSize(blob.size)}`;
      $('btnShare').disabled = false;
      $('btnDownload').disabled = false;
      $('btnShare').textContent = canShareFiles()
        ? '☁️ 공유하기 (OneDrive 등)'
        : '☁️ 공유하기 (미지원 → 다운로드)';
    } catch (e) {
      console.error(e);
      $('pdfInfo').textContent = 'PDF를 만들지 못했어요: ' + e.message;
    }
  }

  function closePdfSheet() { $('pdfSheet').hidden = true; }

  function currentPdfFile() {
    const name = sanitizeName($('pdfName').value);
    return new File([state.pdf.blob], name, { type: 'application/pdf', lastModified: Date.now() });
  }

  function canShareFiles() {
    try {
      const test = new File([new Blob(['x'], { type: 'application/pdf' })], 't.pdf', { type: 'application/pdf' });
      return !!(navigator.canShare && navigator.share && navigator.canShare({ files: [test] }));
    } catch { return false; }
  }

  function downloadFile(file) {
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  $('btnMakePdf').addEventListener('click', openPdfSheet);
  $('btnSheetClose').addEventListener('click', closePdfSheet);
  $('pdfSheet').addEventListener('click', (e) => { if (e.target.id === 'pdfSheet') closePdfSheet(); });

  $('btnShare').addEventListener('click', async () => {
    if (!state.pdf) return;
    const file = currentPdfFile();
    if (navigator.canShare && navigator.share && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: file.name });
        toast('공유 완료!');
      } catch (e) {
        if (e.name === 'AbortError') return; // 사용자가 공유창을 닫음
        console.warn(e);
        toast('공유창을 열 수 없어 다운로드로 저장할게요');
        downloadFile(file);
      }
    } else {
      downloadFile(file);
      toast('PDF를 다운로드했어요');
    }
  });

  $('btnDownload').addEventListener('click', () => {
    if (!state.pdf) return;
    downloadFile(currentPdfFile());
    toast('PDF를 다운로드했어요');
  });

  /* ================= PWA ================= */
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW 등록 실패', e));
    });
  }

  renderGrid();

  // 디버그/테스트용 훅
  window.__scanApp = { state, importFiles, openEditor, buildPdf };
})();
