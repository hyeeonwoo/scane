/* =========================================================
 * Scanner : OpenCV.js 를 이용한 문서 감지 · 원근 보정 · 화질 필터
 * 모든 처리는 브라우저 안에서만 이루어집니다 (서버 전송 없음).
 * ========================================================= */
(function () {
  'use strict';

  // OpenCV.js CDN (첫 번째가 실패하면 두 번째 시도)
  const OPENCV_SOURCES = [
    'https://docs.opencv.org/4.10.0/opencv.js',
    'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js',
  ];

  let readyPromise = null;
  let isReady = false;

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => { s.remove(); reject(new Error('스크립트 로드 실패: ' + src)); };
      document.head.appendChild(s);
    });
  }

  // OpenCV 빌드마다 초기화 방식이 달라서(Promise / onRuntimeInitialized) 모두 대응
  function waitRuntime(timeoutMs) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      let hooked = false;
      const timer = setInterval(() => {
        const c = window.cv;
        if (c && typeof c.Mat === 'function') { clearInterval(timer); resolve(); return; }
        if (c && !hooked) {
          hooked = true;
          if (c instanceof Promise) {
            // thenable 무한루프를 피하기 위해 객체를 감싸지 않고 전역만 교체
            c.then((m) => { window.cv = m; });
          } else if (typeof c === 'object' || typeof c === 'function') {
            const prev = c.onRuntimeInitialized;
            c.onRuntimeInitialized = () => { if (prev) try { prev(); } catch (e) { /* noop */ } };
          }
        }
        if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('OpenCV 초기화 시간 초과')); }
      }, 80);
    });
  }

  function load() {
    if (!readyPromise) {
      readyPromise = (async () => {
        let lastErr;
        for (const src of OPENCV_SOURCES) {
          try {
            await loadScript(src);
            await waitRuntime(90000);
            isReady = true;
            return;
          } catch (e) {
            lastErr = e;
            console.warn(e);
          }
        }
        throw lastErr || new Error('OpenCV 를 불러오지 못했습니다');
      })();
    }
    return readyPromise;
  }

  /* ---------- 유틸 ---------- */
  const odd = (n) => { n = Math.max(1, Math.round(n)); return n % 2 ? n : n + 1; };
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  function del(...mats) { for (const m of mats) if (m && !m.isDeleted()) m.delete(); }

  // 꼭짓점을 [좌상, 우상, 우하, 좌하] 순서로 정렬
  function orderCorners(pts) {
    const bySum = [...pts].sort((a, b) => (a.x + a.y) - (b.x + b.y));
    const byDiff = [...pts].sort((a, b) => (a.y - a.x) - (b.y - b.x));
    const tl = bySum[0], br = bySum[3], tr = byDiff[0], bl = byDiff[3];
    // 퇴화된 경우(같은 점이 중복 선택) 대비: 중심 기준 각도 정렬
    const set = new Set([tl, tr, br, bl]);
    if (set.size < 4) {
      const cx = pts.reduce((s, p) => s + p.x, 0) / 4;
      const cy = pts.reduce((s, p) => s + p.y, 0) / 4;
      const sorted = [...pts].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
      // atan2 기준: 좌상(-135°)부터 시계방향
      let start = 0, best = Infinity;
      sorted.forEach((p, i) => { const s = p.x + p.y; if (s < best) { best = s; start = i; } });
      return [0, 1, 2, 3].map((k) => ({ ...sorted[(start + k) % 4] }));
    }
    return [tl, tr, br, bl].map((p) => ({ x: p.x, y: p.y }));
  }

  function fullCorners(w, h) {
    return [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }];
  }

  /* ---------- 1. 문서 외곽선 자동 감지 ---------- */
  function detectCorners(canvas) {
    const cv = window.cv;
    const W = canvas.width, H = canvas.height;
    const scale = Math.min(1, 640 / Math.max(W, H));
    const sw = Math.round(W * scale), sh = Math.round(H * scale);

    const small = document.createElement('canvas');
    small.width = sw; small.height = sh;
    small.getContext('2d').drawImage(canvas, 0, 0, sw, sh);

    const src = cv.imread(small);
    const gray = new cv.Mat();
    const blur = new cv.Mat();
    const edges = new cv.Mat();
    const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
    const imgArea = sw * sh;
    let result = null;

    try {
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
      // 글씨를 지워 종이 덩어리만 남기기 (morphological close)
      cv.morphologyEx(gray, blur, cv.MORPH_CLOSE, kernel, new cv.Point(-1, -1), 3);
      cv.GaussianBlur(blur, blur, new cv.Size(5, 5), 0);

      // 여러 방법을 시도해서 가장 그럴듯한 사각형 선택
      const attempts = [
        () => { cv.Canny(blur, edges, 30, 120); cv.dilate(edges, edges, kernel); },
        () => { cv.Canny(blur, edges, 60, 200); cv.dilate(edges, edges, kernel); },
        () => { cv.threshold(blur, edges, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU); },
      ];

      let best = null;
      for (const run of attempts) {
        run();
        const quad = findQuad(edges, imgArea);
        if (quad && (!best || quad.area > best.area)) best = quad;
        if (best && best.area > imgArea * 0.3) break;
      }
      if (best) {
        // 종이 가장자리의 어두운 테두리가 들어가지 않도록 살짝 안쪽으로 당김
        const pts = best.pts.map((p) => ({ x: p.x / scale, y: p.y / scale }));
        const cx = pts.reduce((s, p) => s + p.x, 0) / 4;
        const cy = pts.reduce((s, p) => s + p.y, 0) / 4;
        const k = 0.012;
        result = orderCorners(pts.map((p) => ({ x: p.x + (cx - p.x) * k, y: p.y + (cy - p.y) * k })));
      }
    } finally {
      del(src, gray, blur, edges, kernel);
    }
    return result;
  }

  function findQuad(binary, imgArea) {
    const cv = window.cv;
    const contours = new cv.MatVector();
    const hierarchy = new cv.Mat();
    let found = null;
    try {
      cv.findContours(binary, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
      const list = [];
      for (let i = 0; i < contours.size(); i++) {
        const c = contours.get(i);
        list.push({ c, area: cv.contourArea(c) });
      }
      list.sort((a, b) => b.area - a.area);

      for (const { c, area } of list.slice(0, 8)) {
        if (area < imgArea * 0.12) break;
        const peri = cv.arcLength(c, true);
        // 엡실론을 조금씩 키우면서 4각형이 나올 때까지 근사
        for (const eps of [0.02, 0.03, 0.045, 0.06, 0.08]) {
          const approx = new cv.Mat();
          cv.approxPolyDP(c, approx, eps * peri, true);
          if (approx.rows === 4 && cv.isContourConvex(approx)) {
            const pts = [];
            for (let k = 0; k < 4; k++) pts.push({ x: approx.data32S[k * 2], y: approx.data32S[k * 2 + 1] });
            approx.delete();
            found = { pts, area: cv.contourArea(c) };
            break;
          }
          approx.delete();
        }
        if (found) break;
      }
      list.forEach(({ c }) => c.delete());
    } finally {
      contours.delete();
      hierarchy.delete();
    }
    return found;
  }

  /* ---------- 2. 원근 보정 (반듯하게 펴기) ---------- */
  // canvas(RGBA) + 꼭짓점 → 펴진 RGB Mat (호출한 쪽에서 delete 해야 함)
  function warp(canvas, corners, maxLong) {
    const cv = window.cv;
    const [tl, tr, br, bl] = corners;
    let w = Math.max(dist(tl, tr), dist(bl, br));
    let h = Math.max(dist(tl, bl), dist(tr, br));
    const s = Math.min(1, maxLong / Math.max(w, h));
    w = Math.max(10, Math.round(w * s));
    h = Math.max(10, Math.round(h * s));

    const rgba = cv.imread(canvas);
    const rgb = new cv.Mat();
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
    rgba.delete();

    const srcTri = cv.matFromArray(4, 1, cv.CV_32FC2, [tl.x, tl.y, tr.x, tr.y, br.x, br.y, bl.x, bl.y]);
    const dstTri = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, w, 0, w, h, 0, h]);
    const M = cv.getPerspectiveTransform(srcTri, dstTri);
    const out = new cv.Mat();
    cv.warpPerspective(rgb, out, M, new cv.Size(w, h), cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
    del(rgb, srcTri, dstTri, M);
    return out;
  }

  /* ---------- 3. 화질 필터 ---------- */

  // 종이 배경(그림자 포함) 추정: 축소 → 팽창(글씨 제거) → 중앙값 블러 → 원래 크기로 확대
  function estimateBackground(mat) {
    const cv = window.cv;
    const f = Math.min(1, 512 / Math.max(mat.cols, mat.rows));
    const small = new cv.Mat();
    cv.resize(mat, small, new cv.Size(Math.max(8, Math.round(mat.cols * f)), Math.max(8, Math.round(mat.rows * f))), 0, 0, cv.INTER_AREA);
    const minDim = Math.min(small.cols, small.rows);
    const k = odd(Math.max(3, minDim / 70));
    const kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(k, k));
    cv.dilate(small, small, kernel, new cv.Point(-1, -1), 2);
    cv.medianBlur(small, small, Math.min(odd(minDim / 18), 41));
    const bg = new cv.Mat();
    cv.resize(small, bg, new cv.Size(mat.cols, mat.rows), 0, 0, cv.INTER_LINEAR);
    del(small, kernel);
    return bg;
  }

  // ① 매직 컬러: 그림자/배경만 하얗게, 글씨·도장 색감 유지
  function magicColor(rgb) {
    const cv = window.cv;
    const bg = estimateBackground(rgb);
    const norm = new cv.Mat();
    cv.divide(rgb, bg, norm, 255); // 픽셀 / 배경 → 종이는 255(흰색) 근처로
    bg.delete();

    // 레벨 보정: 거의 흰색은 완전 흰색으로, 글씨는 더 진하게
    const black = 40, white = 232;
    const alpha = 255 / (white - black);
    norm.convertTo(norm, -1, alpha, -black * alpha);

    // 도장·서명 색이 바래지 않도록 채도 살짝 올리기
    const hsv = new cv.Mat();
    cv.cvtColor(norm, hsv, cv.COLOR_RGB2HSV);
    const ch = new cv.MatVector();
    cv.split(hsv, ch);
    const sat = ch.get(1);
    sat.convertTo(sat, -1, 1.35, 0);
    ch.set(1, sat);
    cv.merge(ch, hsv);
    cv.cvtColor(hsv, norm, cv.COLOR_HSV2RGB);
    del(hsv, sat);
    ch.delete();
    return norm;
  }

  // ② 고대비 흑백: 배경 평탄화 후 적응형 이진화
  function blackWhite(rgb, brightness) {
    const cv = window.cv;
    const gray = new cv.Mat();
    cv.cvtColor(rgb, gray, cv.COLOR_RGB2GRAY);
    const bg = estimateBackground(gray);
    cv.divide(gray, bg, gray, 255);
    bg.delete();
    cv.GaussianBlur(gray, gray, new cv.Size(3, 3), 0);

    const minDim = Math.min(gray.cols, gray.rows);
    const block = odd(Math.max(15, minDim / 40));
    // 밝기 슬라이더 → C 값 (클수록 배경이 깨끗해지고 글씨는 얇아짐)
    const C = 12 + brightness * 0.12;
    const out = new cv.Mat();
    cv.adaptiveThreshold(gray, out, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, block, C);
    gray.delete();
    return out;
  }

  function applyBrightnessContrast(mat, brightness, contrast) {
    if (!brightness && !contrast) return;
    const alpha = contrast >= 0 ? 1 + contrast / 50 : 1 + contrast / 110; // 0.1 ~ 3.0
    const beta = 128 * (1 - alpha) + brightness * 1.2;
    mat.convertTo(mat, -1, alpha, beta);
  }

  function rotate(mat, rotation) {
    const cv = window.cv;
    const r = ((rotation % 360) + 360) % 360;
    if (!r) return mat;
    const code = r === 90 ? cv.ROTATE_90_CLOCKWISE : r === 180 ? cv.ROTATE_180 : cv.ROTATE_90_COUNTERCLOCKWISE;
    const out = new cv.Mat();
    cv.rotate(mat, out, code);
    mat.delete();
    return out;
  }

  // 펴진 RGB Mat 에 필터 적용 → 새 Mat (원본 warped 는 그대로 둠)
  function applyFilter(warped, opts) {
    const { filter = 'magic', brightness = 0, contrast = 0, rotation = 0 } = opts;
    let out;
    if (filter === 'bw') {
      out = blackWhite(warped, brightness);
    } else if (filter === 'magic') {
      out = magicColor(warped);
      applyBrightnessContrast(out, brightness, contrast);
    } else {
      out = warped.clone();
      applyBrightnessContrast(out, brightness, contrast);
    }
    return rotate(out, rotation);
  }

  function matToCanvas(mat, canvas) {
    canvas = canvas || document.createElement('canvas');
    window.cv.imshow(canvas, mat);
    return canvas;
  }

  // 한 번에: 원본 캔버스 → 펴기 → 필터 → 결과 캔버스
  function process(canvas, corners, opts, maxLong) {
    const warped = warp(canvas, corners, maxLong || 2200);
    try {
      const out = applyFilter(warped, opts);
      const result = matToCanvas(out);
      out.delete();
      return result;
    } finally {
      warped.delete();
    }
  }

  window.Scanner = {
    load,
    get ready() { return isReady; },
    detectCorners,
    fullCorners,
    orderCorners,
    warp,
    applyFilter,
    matToCanvas,
    process,
  };
})();
