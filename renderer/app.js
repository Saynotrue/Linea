const { ipcRenderer } = require('electron');

// ═════════════════════════════════════════════════════════════
//  1. 전역 상태 및 변수 관리
// ═════════════════════════════════════════════════════════════
let currentLyrics = [];
let lastTitle = '';
let lastArtist = '';
let isFetchingLyrics = false;
let shownTitle = ''; // 화면에 보이는 곡 제목 (원래 제목. displayTitle 전)
// 제목에서 "(feat. ~)" 이후를 뺀 것으로 비교: 유튜브 뮤직이 피처링 표기를 늦게 붙여 줘도 다른 곡으로 보지 않음
const FEAT_TAIL = /\s*[(\[（]\s*(?:feat|ft|featuring)\b.*$/i;
const sameSongTitle = (a, b) => a === b || (a || '').replace(FEAT_TAIL, '') === (b || '').replace(FEAT_TAIL, '');
let lyricsSettledTitle = ''; // 가사 찾기가 끝난(찾았거나 끝내 없음) 곡 — 그 전에는 다음 곡을 미리 준비하지 않음
let lastLyricIdx = -1;
let isPausedDisplayed = false;
let lastLyricCheckTime = 0;

// 로컬 재생 상태 추적
let localProgress = 0;
let lastSyncTime = null;
let isPlaying = false;

// 재생 상태를 메인 프로세스에 알림 → 재생 중에는 Mac/PC가 잠자기(대기 모드)에 들어가지 않게 막음 (바뀔 때만 전송)
let reportedPlaying = null;
function reportPlaybackState(playing) {
    if (playing === reportedPlaying) return;
    reportedPlaying = playing;
    ipcRenderer.send('playback-state', playing);
}
let trackDuration = 0;

// 애니메이션/테마 상태
let fadeTimer = null;
let lastAlbumImg = null;

// ═════════════════════════════════════════════════════════════
//  2. 앱 설정 (Config) 초기화 및 관리
// ═════════════════════════════════════════════════════════════
let appConfig = {
    opacity: 1.0,
    autoFade: false,
    theme: 'auto',
    syncOffset: 0,
    alwaysOnTop: true,
    globalShortcut: true,
    widgetStyle: 'eq',
    trayIcon: 'player',
    showLyrics: false, // 전체화면 가사 창 (기본: 숨김 → 곡 정보가 가운데)
    showTranslation: false, // 전체화면 가사 번역 (원문 아래에 한국어 번역)
    videoBackground: 'blur' // 영상으로 볼 때의 배경: 'blur'(같은 영상을 흐리게) | 'album'(앨범 아트 색. 영상을 하나만 재생해 가벼움)
};

function initSettings() {
    const saved = localStorage.getItem('lyricsBarSettings');
    if (saved) {
        // 예전 버전에서 저장된 Pro/Spotify 설정값은 버림
        const { isPro, musicService, ...rest } = JSON.parse(saved);
        appConfig = { ...appConfig, ...rest };
    }

    applyConfigToUI();
    applyConfigToApp();
}

function saveSettings() {
    localStorage.setItem('lyricsBarSettings', JSON.stringify(appConfig));
    applyConfigToApp();
}

// ═════════════════════════════════════════════════════════════
//  3. 🎨 테마 및 색상 추출 (배경 그라데이션 적용)
// ═════════════════════════════════════════════════════════════
function extractColor(imgEl) {
    const canvas = document.createElement('canvas');
    canvas.width = 10; canvas.height = 10;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(imgEl, 0, 0, 10, 10);
    const data = ctx.getImageData(0, 0, 10, 10).data;
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < data.length; i += 4) { r += data[i]; g += data[i + 1]; b += data[i + 2]; }
    const count = data.length / 4;
    return `${Math.floor(r / count)}, ${Math.floor(g / count)}, ${Math.floor(b / count)}`;
}

// 앨범 아트에서 서로 다른 대표 색 여러 개 추출 (많이 쓰인 색 + 채도 높은 색 우선, 비슷한 색은 제외)
function extractPalette(imgEl, count = 5) {
    const size = 32;
    const canvas = document.createElement('canvas');
    canvas.width = size; canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(imgEl, 0, 0, size, size);
    const data = ctx.getImageData(0, 0, size, size).data;

    const buckets = new Map();
    for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const key = (r >> 5) << 6 | (g >> 5) << 3 | (b >> 5);
        const bucket = buckets.get(key) || { r: 0, g: 0, b: 0, n: 0 };
        bucket.r += r; bucket.g += g; bucket.b += b; bucket.n++;
        buckets.set(key, bucket);
    }

    const candidates = [...buckets.values()].map(({ r, g, b, n }) => {
        const c = [r / n, g / n, b / n];
        const max = Math.max(...c), min = Math.min(...c);
        const saturation = max === 0 ? 0 : (max - min) / max;
        return { c, score: n * (0.4 + saturation) };
    }).sort((a, b) => b.score - a.score);

    const picked = [];
    const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    for (const { c } of candidates) {
        if (picked.every(p => distance(p, c) > 48)) picked.push(c);
        if (picked.length >= count) break;
    }
    // 색이 단조로운 이미지는 밝기만 바꾼 변형으로 채움
    for (let i = 0; picked.length < count && picked.length > 0; i++) {
        const base = picked[i % picked.length];
        const k = i % 2 === 0 ? 0.7 : 1.25;
        picked.push(base.map(v => Math.min(255, v * k)));
    }
    return picked.map(c => c.map(Math.round).join(', '));
}

// isLight: 글자가 검정(true)/흰색(false)인지. 색 덩어리가 글자 뒤를 지나가도 읽히도록 밝기 범위를 제한
//  (예: 빨간 앨범의 흰색 로고 색이 흰 글자 뒤로 오면 글자가 사라짐)
function applyAmbientBackground(img, isLight) {
    let palette;
    try { palette = extractPalette(img, AmbientPaint.COLOR_COUNT); } catch (e) { return; }
    if (!palette.length) return;
    AmbientPaint.setColors(palette.map(c => {
        const [h, sat, l] = rgbToHsl(...c.split(',').map(Number));
        const light = isLight ? Math.max(l, 0.62) : Math.min(l, 0.42);
        return hslToRgb(h, sat, light);
    }));
}

function hslToRgb(h, s, l) {
    const k = n => (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return [f(0) * 255, f(8) * 255, f(4) * 255];
}

// ─── 🎨 물감 배경 ───────────────────────────────────────────
// 색마다 하나씩 매끄러운 3D 노이즈(x, y, 시간)를 두고, 각 지점에서 노이즈 값이 큰 색일수록 많이 섞어 칠함.
// 좌표를 노이즈로 한 번 더 비틀어(domain warp) 원이 아닌 물감이 휘도는 듯한 불규칙한 영역을 만듦.
// 곡이 바뀌어도 시간(t)은 계속 흐르므로 모양은 이어지고, 색만 목표 색으로 서서히 바뀜.
const AmbientPaint = (() => {
    const COLOR_COUNT = 5;
    const W = 64, H = 40;            // 저해상도로 그린 뒤 CSS로 늘림 (성능)
    const SPEED = 0.06;              // 모양이 변하는 속도
    const SCALE = 1.6;               // 색 영역 크기 (작을수록 큰 덩어리)
    const SHARPNESS = 6;             // 색 영역 경계 선명도
    const COLOR_FADE_MS = 1500;      // 곡 전환 시 색이 바뀌는 시간
    const FRAME_MS = 1000 / 30;

    // 3D 값 노이즈 (부드러운 보간)
    const perm = new Uint8Array(512);
    const vals = new Float32Array(256);
    for (let i = 0; i < 256; i++) { perm[i] = i; vals[i] = Math.random(); }
    for (let i = 255; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1));[perm[i], perm[j]] = [perm[j], perm[i]]; }
    for (let i = 0; i < 256; i++) perm[i + 256] = perm[i];
    const fade = t => t * t * (3 - 2 * t);
    const lerp = (a, b, t) => a + (b - a) * t;
    const v = (x, y, z) => vals[perm[perm[perm[x & 255] + (y & 255)] + (z & 255)]];
    function noise(x, y, z) {
        const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
        const xf = fade(x - xi), yf = fade(y - yi), zf = fade(z - zi);
        return lerp(
            lerp(lerp(v(xi, yi, zi), v(xi + 1, yi, zi), xf), lerp(v(xi, yi + 1, zi), v(xi + 1, yi + 1, zi), xf), yf),
            lerp(lerp(v(xi, yi, zi + 1), v(xi + 1, yi, zi + 1), xf), lerp(v(xi, yi + 1, zi + 1), v(xi + 1, yi + 1, zi + 1), xf), yf),
            zf);
    }

    // 그릴 대상: 전체화면 배경, LP 위젯 배경 (무늬는 한 번만 계산해 보이는 쪽에만 그림)
    //   blur: 작은 캔버스 안에서 주는 흐림 (전체화면은 CSS로 화면 크기에 흐림을 주면 GPU 부담이 커서 여기서 줌.
    //         캔버스 1칸이 화면에서 약 26px이라 1.5칸 ≈ 예전 CSS blur(40px)). LP는 작아서 CSS 흐림 그대로
    const TARGETS = [
        // 영상 배경이 화면을 완전히 덮은 동안(art-video-bg-covered, app.js ArtVideo)은 보이지 않으므로 그리지 않음
        { id: 'ambient-canvas', blur: 'blur(1.5px) saturate(1.1)', visible: () => document.body.classList.contains('fullscreen-mode') && !document.body.classList.contains('art-video-bg-covered') },
        { id: 'lp-ambient-canvas', visible: () => !document.body.classList.contains('fullscreen-mode') && !!document.getElementById('lp-mode')?.classList.contains('mode-active') },
    ];
    let targets = [], image = null, source = null, sourceCtx = null;
    let current = Array.from({ length: COLOR_COUNT }, () => [26, 26, 26]);
    let from = current.map(c => [...c]), target = current.map(c => [...c]);
    let fadeStart = 0;
    let t = Math.random() * 100;     // 시작 모양도 매번 랜덤
    let lastFrame = 0, rafId = null;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const weights = new Float32Array(COLOR_COUNT);

    function init() {
        targets = TARGETS.map(tg => ({ ...tg, canvas: document.getElementById(tg.id) })).filter(tg => tg.canvas);
        if (!targets.length) return false;
        targets.forEach(tg => { tg.canvas.width = W; tg.canvas.height = H; tg.ctx = tg.canvas.getContext('2d'); });
        image = targets[0].ctx.createImageData(W, H);
        // 계산한 무늬를 한 번 받아 두는 작은 캔버스 (흐림을 줄 대상은 여기서 필터를 걸어 옮겨 그림)
        source = document.createElement('canvas');
        source.width = W; source.height = H;
        sourceCtx = source.getContext('2d');
        return true;
    }

    function draw() {
        const data = image.data;
        const aspect = W / H;
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const nx = (x / W) * SCALE * aspect, ny = (y / H) * SCALE;
                // domain warp: 좌표를 노이즈로 비틀어 휘도는 물감 무늬
                const wx = nx + (noise(nx * 1.3, ny * 1.3, t * 0.7 + 50) - 0.5) * 1.8;
                const wy = ny + (noise(nx * 1.3 + 31, ny * 1.3, t * 0.7 + 80) - 0.5) * 1.8;
                let sum = 0;
                for (let i = 0; i < COLOR_COUNT; i++) {
                    const w = Math.exp(noise(wx + i * 17.3, wy - i * 9.1, t + i * 3.7) * SHARPNESS);
                    weights[i] = w; sum += w;
                }
                let r = 0, g = 0, b = 0;
                for (let i = 0; i < COLOR_COUNT; i++) {
                    const k = weights[i] / sum;
                    r += current[i][0] * k; g += current[i][1] * k; b += current[i][2] * k;
                }
                const o = (y * W + x) * 4;
                data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
            }
        }
        sourceCtx.putImageData(image, 0, 0);
        targets.forEach(tg => {
            if (!tg.visible()) return;
            if (!tg.blur) { tg.ctx.putImageData(image, 0, 0); return; }
            tg.ctx.clearRect(0, 0, W, H); // 흐림으로 반투명해지는 가장자리에 이전 프레임이 겹치지 않게 (화면 밖으로 나가는 부분)
            tg.ctx.filter = tg.blur;
            tg.ctx.drawImage(source, 0, 0);
        });
    }

    function updateColors(now) {
        const k = Math.min(1, (now - fadeStart) / COLOR_FADE_MS);
        const e = k * k * (3 - 2 * k);
        current = from.map((c, i) => c.map((ch, j) => ch + (target[i][j] - ch) * e));
        return k < 1;
    }

    function isVisible() {
        return targets.some(tg => tg.visible() && tg.canvas.offsetParent !== null);
    }

    function loop(now) {
        rafId = null;
        if (!isVisible()) return; // 전체화면/LP 모드가 아니면 멈춤 (start()로 재개)
        if (now - lastFrame >= FRAME_MS) {
            const dt = lastFrame ? Math.min(now - lastFrame, 100) : FRAME_MS;
            lastFrame = now;
            const fading = updateColors(now);
            if (!reduceMotion) t += SPEED * dt / 1000;
            draw();
            if (reduceMotion && !fading) return; // 동작 줄이기: 색 전환이 끝나면 정지
        }
        rafId = requestAnimationFrame(loop);
    }

    function start() {
        if (!targets.length && !init()) return;
        if (rafId === null) { lastFrame = 0; rafId = requestAnimationFrame(loop); }
    }

    function setColors(colors) {
        if (!colors.length) return;
        from = current.map(c => [...c]);
        target = Array.from({ length: COLOR_COUNT }, (_, i) => colors[i % colors.length]);
        fadeStart = performance.now();
        start();
    }

    // 전체화면 진입 감지 → 그리기 재개
    // 전체화면 진입 / LP 모드 전환 감지 → 그리기 재개
    const observer = new MutationObserver(() => { if (TARGETS.some(tg => tg.visible())) start(); });
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    const lpModeEl = document.getElementById('lp-mode');
    if (lpModeEl) observer.observe(lpModeEl, { attributes: true, attributeFilter: ['class'] });

    return { COLOR_COUNT, setColors, start };
})();

// 바 모드 이퀄라이저: 앨범 아트의 여러 색을 막대마다 이어지는 그라데이션으로 칠함
function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return [0, 0, l];
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [h * 60, s, l];
}

function applyEqPalette(img) {
    const bars = document.querySelectorAll('#equalizer .bar');
    if (!bars.length) return;
    let palette;
    // 전체화면 배경과 같은 색을 쓰도록 같은 팔레트에서 뽑음
    try { palette = extractPalette(img, AmbientPaint.COLOR_COUNT); } catch (e) { return; }
    if (!palette.length) return;

    // 어두운 바 배경에서도 보이도록 밝기만 올림 (채도를 억지로 올리면 흰색/회색이 엉뚱한 색으로 바뀜)
    // 색상(hue) 순으로 정렬해 자연스럽게 이어지게 하고, 무채색(흰색/회색)은 끝에 둠
    // 어두운 색은 HSL 채도 값이 과장되므로(예: 살짝 붉은 검정 → 채도 50%) 실제 색 진하기(chroma)를 유지하도록 채도를 다시 계산
    //   (그대로 밝히면 흑백 앨범의 검정이 진한 빨강/분홍 막대가 됨)
    const colors = palette.map(c => {
        const rgb = c.split(',').map(Number);
        const chroma = (Math.max(...rgb) - Math.min(...rgb)) / 255;
        const [h, , l0] = rgbToHsl(...rgb);
        const l = Math.min(Math.max(l0, 0.6), 0.8);
        return { h, s: Math.min(1, chroma / (1 - Math.abs(2 * l - 1))), l, chroma };
    });
    const vivid = colors.filter(c => c.chroma >= 0.12).sort((a, b) => a.h - b.h);
    const neutral = colors.filter(c => c.chroma < 0.12).map(c => ({ ...c, s: 0 }));
    let stops = [...vivid, ...neutral];

    // 한 계열 색뿐인 앨범(예: 빨강+검정)은 막대가 거의 같은 색이 되므로, 대표 색의 밝기를 달리해 그라데이션을 만듦
    const hueSpread = vivid.length ? vivid[vivid.length - 1].h - vivid[0].h : 0;
    if (vivid.length > 0 && hueSpread < 25) {
        const { h, s } = vivid.reduce((best, c) => (c.s > best.s ? c : best));
        stops = [{ h, s, l: 0.72 }, { h, s, l: 0.6 }, ...neutral.slice(0, 1)];
    }

    // 색 사이는 RGB로 보간 (hue로 보간하면 파랑 → 분홍 사이에 앨범에 없는 보라/초록 등이 끼어 무지개처럼 보임)
    const rgbStops = stops.map(c => hslToRgb(c.h, c.s, c.l));
    bars.forEach((bar, i) => {
        const pos = bars.length > 1 ? (i / (bars.length - 1)) * (rgbStops.length - 1) : 0;
        const a = rgbStops[Math.floor(pos)], b = rgbStops[Math.min(Math.ceil(pos), rgbStops.length - 1)];
        const t = pos - Math.floor(pos);
        const [r, g, bl] = a.map((v, k) => Math.round(v + (b[k] - v) * t));
        bar.style.setProperty('--bar-color', `rgb(${r}, ${g}, ${bl})`);
    });
}

function applyGradient(imgEl) {
    if (imgEl) lastAlbumImg = imgEl;
    const img = lastAlbumImg;
    if (!img) return;

    const bar = document.getElementById('bar');
    const lpMode = document.getElementById('lp-mode');
    const titleEl = document.getElementById('title');
    const artistEl = document.getElementById('artist');

    applyEqPalette(img);

    if (appConfig.theme === 'dark') {
        if (bar) { bar.style.background = 'rgba(15, 15, 15, 0.95)'; bar.style.backdropFilter = ''; }
        if (lpMode) lpMode.style.background = 'rgba(15, 15, 15, 0.95)';
        if (titleEl) titleEl.style.color = '#fff';
        if (artistEl) artistEl.style.color = 'rgba(255,255,255,0.5)';
        if (titleEl) titleEl.style.setProperty('--title-sub-color', 'rgba(255,255,255,0.5)'); // 부가 정보 줄 = 가수 이름 색
        return;
    }

    if (appConfig.theme === 'glass') {
        if (bar) { bar.style.background = 'rgba(255, 255, 255, 0.07)'; bar.style.backdropFilter = 'blur(40px) saturate(180%)'; }
        if (titleEl) titleEl.style.color = '#fff';
        if (artistEl) artistEl.style.color = 'rgba(255,255,255,0.5)';
        if (titleEl) titleEl.style.setProperty('--title-sub-color', 'rgba(255,255,255,0.5)'); // 부가 정보 줄 = 가수 이름 색
        return;
    }

    if (bar) bar.style.backdropFilter = '';
    const color = extractColor(img);
    const [r, g, b] = color.split(',').map(Number);
    const brightness = (r * 299 + g * 587 + b * 114) / 1000;
    const isLight = brightness > 128;
    applyAmbientBackground(img, isLight);

    if (appConfig.theme === 'accent') {
        if (bar) bar.style.background = `linear-gradient(90deg, rgba(${color}, 1.0) 0%, rgba(${color}, 0.85) 45%, rgba(${color}, 0.2) 100%)`;
    } else {
        if (bar) bar.style.background = `linear-gradient(90deg, rgba(${color}, 0.9) 0%, rgba(${color}, 0.5) 25%, rgba(15,15,15,0.92) 55%)`;
        // LP 배경은 물감 캔버스(#lp-ambient-canvas)가 그림. 캔버스가 꺼진 테마용 바탕색만 지정
        if (lpMode) lpMode.style.background = `rgb(${color})`;
    }

    if (titleEl) titleEl.style.color = isLight ? '#000' : '#fff';
    if (artistEl) artistEl.style.color = isLight ? 'rgba(0,0,0,0.6)' : 'rgba(255,255,255,0.5)';
    if (titleEl) titleEl.style.setProperty('--title-sub-color', isLight ? 'rgba(0,0,0,0.6)' : 'rgba(255,255,255,0.5)'); // 부가 정보 줄 = 가수 이름 색

    if (isLight) {
        document.documentElement.style.setProperty('--ui-primary', '#000000');
        document.documentElement.style.setProperty('--ui-secondary', 'rgba(0, 0, 0, 0.6)');
        document.documentElement.style.setProperty('--ui-lyric-dim', 'rgba(0, 0, 0, 0.3)');
        document.documentElement.style.setProperty('--ui-glow', 'rgba(0, 0, 0, 0.2)'); // 검은 네온 그림자
        document.documentElement.style.setProperty('--ui-glow-dim', 'rgba(0, 0, 0, 0.1)');
        document.documentElement.style.setProperty('--ui-bg', 'rgba(0, 0, 0, 0.15)');
        // 아이콘 버튼·소리 슬라이더 배경: 밝은 화면에서는 흰색 반투명 (검정을 섞으면 진한 갈색 얼룩처럼 보임)
        document.documentElement.style.setProperty('--ui-surface', 'rgba(255, 255, 255, 0.4)');
        document.documentElement.style.setProperty('--ui-surface-hover', 'rgba(255, 255, 255, 0.3)');
        document.documentElement.style.setProperty('--ui-surface-active', 'rgba(255, 255, 255, 0.45)');
    } else {
        document.documentElement.style.setProperty('--ui-primary', '#ffffff');
        document.documentElement.style.setProperty('--ui-secondary', 'rgba(255, 255, 255, 0.6)');
        document.documentElement.style.setProperty('--ui-lyric-dim', 'rgba(255, 255, 255, 0.25)');
        document.documentElement.style.setProperty('--ui-glow', 'rgba(255, 255, 255, 0.8)'); // 하얀 네온 그림자
        document.documentElement.style.setProperty('--ui-glow-dim', 'rgba(255, 255, 255, 0.5)');
        document.documentElement.style.setProperty('--ui-bg', 'rgba(255, 255, 255, 0.15)');
        document.documentElement.style.setProperty('--ui-surface', 'rgba(36, 36, 36, 0.5)');
        document.documentElement.style.setProperty('--ui-surface-hover', 'rgba(255, 255, 255, 0.1)');
        document.documentElement.style.setProperty('--ui-surface-active', 'rgba(255, 255, 255, 0.18)');
    }

    document.documentElement.style.setProperty('--theme-color', `rgb(${color})`);
    document.documentElement.style.setProperty('--bg-color', `rgb(${color})`);
}

// ═════════════════════════════════════════════════════════════
//  4. 📝 가사(LRC) 파싱 및 렌더링
// ═════════════════════════════════════════════════════════════
function parseLRC(lrc) {
    const timeRegex = /\[(\d{2}):(\d{2})\.(\d{2,3})\]/g;
    const result = [];
    for (const line of lrc.split('\n')) {
        const times = [];
        let match;
        timeRegex.lastIndex = 0;
        while ((match = timeRegex.exec(line)) !== null) {
            times.push(+match[1] * 60000 + +match[2] * 1000 + +match[3].padEnd(3, '0'));
        }
        const text = line.replace(/\[\d{2}:\d{2}\.\d{2,3}\]/g, '').trim();
        if (text) times.forEach(t => result.push({ time: t, text }));
    }
    result.sort((a, b) => a.time - b.time); // 같은 시간 줄은 파일에 적힌 순서 유지 (안정 정렬)
    const merged = mergeSameTimeLines(result);
    splitEmbeddedTranslation(merged);
    if (!merged.embeddedTranslation && isKoreanLyrics(merged.map(l => l.text))) merged.koreanLyrics = true;
    return merged;
}

// 글자가 있는 줄 중 30% 이상에 한글이 있으면 한국어 가사 → 구글·AI 번역을 모두 요청하지 않음 (server.js와 같은 기준)
function isKoreanLyrics(texts) {
    const withLetters = texts.filter(t => /\p{L}/u.test(t));
    return withLetters.length > 0 && withLetters.filter(t => HANGUL_CHAR.test(t)).length / withLetters.length >= 0.3;
}

// lrclib에 올라온 가사 중 같은 시간에 "원문 줄 + 번역 줄"을 겹쳐 적은 경우가 있음
//   예: [00:19.96]やっと眼を覚ましたかい / [00:19.96]Cuối cùng em cũng tỉnh lại rồi à? (베트남어 번역)
//   → 같은 시간의 첫 줄만 가사로 쓰고, 뒤 줄이 한국어 번역이면 번역 줄로 사용, 그 외 언어는 버림
function mergeSameTimeLines(lines) {
    const out = [];
    let koTr = 0;
    for (const l of lines) {
        const prev = out[out.length - 1];
        if (!prev || prev.time !== l.time) { out.push(l); continue; }
        if (!prev.tr && HANGUL_CHAR.test(l.text) && !HANGUL_CHAR.test(prev.text)) { prev.tr = l.text; koTr++; }
    }
    // 대부분의 줄에 한국어 번역이 들어 있으면 번역 서버에 보내지 않고 그대로 사용
    if (koTr > 0 && koTr >= out.length * 0.6) { out.translationDone = true; out.embeddedTranslation = true; }
    else out.forEach(l => { delete l.tr; });
    return out;
}

// lrclib에 한국 사용자가 올린 가사 중 한 줄에 "원문 / 한글 발음 / 한국어 번역"을 이어 붙인 경우가 있음
//   예: "君にもらった思い出や温もりが / 키미니 모랏타 오모이데야 누쿠모리가 / 너에게 받은 추억과 온기가"
//   → 원문만 가사로 보여 주고 마지막 칸은 번역으로 사용 (발음 칸은 버림). 곡 전체가 이 형식일 때만 적용
const HANGUL_CHAR = /[가-힣]/;
const FOREIGN_CHAR = /[ぁ-ゟァ-ヿ一-龥a-zA-Z]/;
function splitEmbeddedTranslation(lines) {
    const split = lines.map(l => {
        const parts = l.text.split(/\s+\/\s+/);
        return parts.length === 3 && FOREIGN_CHAR.test(parts[0]) && !HANGUL_CHAR.test(parts[0])
            && HANGUL_CHAR.test(parts[1]) && HANGUL_CHAR.test(parts[2]) ? parts : null;
    });
    if (split.filter(Boolean).length < lines.length * 0.6) return;
    lines.forEach((l, i) => {
        if (!split[i]) return;
        l.text = split[i][0].trim();
        l.tr = split[i][2].trim();
    });
    lines.translationDone = true; // 번역이 이미 들어 있으므로 번역 서버에 보내지 않음
    lines.embeddedTranslation = true;
}

// 첫 가사가 시작되기 전(전주) 상태: 현재 줄에 ♪를 띄우고 첫 가사는 다음 줄에서 대기
const LYRIC_INTRO_MARK = '♪';
const LYRIC_INTRO_IDX = -100; // lastLyricIdx 초기값(-1)과 겹치지 않는 값

// 번역을 켜면 각 줄 텍스트를 "원문 + 구분 문자 + 번역"으로 만들어 넘기고, 화면에 넣을 때 번역은 원문 아래 작은 줄로 그림
// (줄 비교(한 줄씩 넘어가는지 판단)도 이 합친 텍스트로 하므로 번역이 나중에 도착해도 자연스럽게 갱신됨)
const LYRIC_TR_SEP = '\u2063';
function lyricLabel(i) {
    const line = currentLyrics[i];
    if (!line) return '';
    return appConfig.showTranslation && line.tr ? `${line.text}${LYRIC_TR_SEP}${line.tr}` : line.text;
}
const plainLyric = (label) => (label || '').split(LYRIC_TR_SEP)[0];

function setLyricText(el, label) {
    el.dataset.key = label || '';
    const [text, tr] = (label || '').split(LYRIC_TR_SEP);
    if (!tr) el.textContent = text;
    else {
        const trEl = document.createElement('span');
        trEl.className = 'lyric-tr';
        trEl.textContent = tr;
        el.replaceChildren(document.createTextNode(text), trEl);
    }
    fitLyricLine(el);
}

// 전체화면 가사가 가사 창 폭보다 "조금만" 넘치면 글자를 살짝 줄여 한 줄로 (예: 일본어 줄 끝 글자 "う" 하나만 다음 줄로 넘어가는 경우)
// 많이 넘치는 줄은 줄이지 않고 두 줄로 나눔 (글자가 지나치게 작아지지 않게)
//   자리(이전/현재/다음 줄)마다 기본 글자 크기가 다르므로 매번 기본 크기로 되돌린 뒤 다시 잼
const LYRIC_SLOT_IDS = ['prev2-lyric', 'prev-lyric', 'current-lyric', 'next-lyric', 'next2-lyric'];
const LYRIC_SHRINK_MIN = 0.82; // 이 비율보다 더 줄여야 한 줄에 들어가면 두 줄로 나눔
function fitLyricLine(el) {
    el.style.removeProperty('font-size');
    el.style.removeProperty('white-space');
    if (!document.body.classList.contains('fullscreen-mode') || !LYRIC_SLOT_IDS.includes(el.id) || !el.clientWidth) return;
    el.style.setProperty('white-space', 'nowrap', 'important'); // 한 줄일 때의 폭을 잼
    const ratio = el.clientWidth / el.scrollWidth;
    if (ratio >= 1 || ratio < LYRIC_SHRINK_MIN) { el.style.removeProperty('white-space'); return; }
    const base = parseFloat(getComputedStyle(el).fontSize);
    // 굵은 글씨 끝이 살짝 잘리지 않게 2% 여유
    el.style.setProperty('font-size', `${Math.floor(base * ratio * 0.98 * 10) / 10}px`, 'important');
}

function refitLyricLines() {
    LYRIC_SLOT_IDS.forEach(id => { const el = document.getElementById(id); if (el) fitLyricLine(el); });
}

// 전체화면 곡 제목은 곡명과 부가 정보를 나눠, 부가 정보는 곡명 아래 작은 글씨로 (바·LP 모드는 한 줄 그대로)
//   부가 정보: 제목 "끝에" 붙은 괄호 (Movie Edit), (from ~), [Remastered] 와 " - " 뒤 부분
//   가운데 괄호는 곡명의 일부일 수 있어 그대로 (예: 運命(サダメ)とは). 피처링 "(feat. ~)"도 부가 정보
//   예: "Only Us (from the VALORANT Short Film)" → "Only Us" / "from the VALORANT Short Film"
//       "愛にできることはまだあるかい (Movie edit) - Is There Still …" → "愛にできることはまだあるかい" / "Movie edit · Is There Still …"
//   " - " 앞이 가수 이름이면("가수 - 곡명" 형태 영상 제목) 뒤쪽이 곡명
// originalArtist: 커버곡의 원곡 가수 (서버가 알려 줌). 부가 정보가 "Cover"뿐이면 "원곡 가수 · Cover"로
//   (예: "HELP!! [Kobo Kanaeru] / 시즈키 토아 Cover" → "HELP!!" / "Kobo Kanaeru · Cover".
//    "가짜 얼굴(yama) (Cover)"처럼 제목에 이미 원곡 가수가 남아 있으면 그대로 "yama · Cover")
// 제목 끝의 괄호 묶음 하나 (안에 괄호가 또 있어도 됨. 예: "(feat. 개코, 넉살 (Nucksal))")
//   앞에 곡명이 남아 있을 때만 (제목 전체가 괄호면 null)
function trailingBracketGroup(text) {
    const t = text.trimEnd();
    const OPEN = '([（【', CLOSE = ')]）】';
    if (!CLOSE.includes(t.slice(-1))) return null;
    let depth = 0;
    for (let i = t.length - 1; i >= 0; i--) {
        if (CLOSE.includes(t[i])) depth++;
        else if (OPEN.includes(t[i]) && --depth === 0) {
            const rest = t.slice(0, i).trimEnd();
            if (!rest) return null;
            return { rest, group: t.slice(i), inner: t.slice(i + 1, -1) };
        }
    }
    return null;
}
// artistPart: " - " 한쪽이 원곡 가수의 한국어 표기일 때 그 부분 (서버가 알려 줌. 예: "콧치노 켄토 - 네, 기꺼이"의 콧치노 켄토)
function splitTitle(full, artist = '', originalArtist = '', artistPart = '') {
    let main = full.trim();
    let dashPart = '';
    const dash = main.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    if (dash && artistPart && dash[1].trim() === artistPart.trim()) {
        main = dash[2]; // 원곡 가수 이름은 부가 정보 줄에 originalArtist로 나옴
    } else if (dash && artistPart && dash[2].trim().startsWith(artistPart.trim())) {
        main = dash[1] + dash[2].trim().slice(artistPart.trim().length); // 뒤에 붙은 "(Cover)" 등은 남김
    } else if (dash) {
        const norm = t => t.toLowerCase().replace(/[\s.]+/g, '');
        const a = norm(artist);
        // 가수 이름 표기별 조각 (예: "아오쿠모 린 AOKUMO RIN" → 아오쿠모린 / aokumorin)
        //   "네리사 레이븐크로프트 x 아오쿠모 린 - Dynamite"처럼 앞쪽에 가수 이름이 들어 있어도 가수 부분으로 봄
        const variants = (artist.match(/[a-zA-Z][a-zA-Z0-9 .'&_-]*|[가-힣][가-힣 ]*|[ぁ-ゟァ-ヿ一-龥][ぁ-ゟァ-ヿ一-龥ー・ ]*/g) || []).map(norm).filter(v => v.length >= 2);
        const left = norm(dash[1]);
        if (a && (left === a || a.includes(left) || variants.some(v => left.includes(v)))) main = dash[2];
        else { main = dash[1]; dashPart = dash[2]; }
    }
    const extras = [];
    let m;
    const peeled = []; // 끝에서 떼어 낸 괄호 묶음 (제목 순서대로)
    while ((m = trailingBracketGroup(main))) {
        peeled.unshift(m);
        main = m.rest;
    }
    // 피처링(feat.)·프로듀싱(Prod.)도 모두 부가 정보 줄로 (예: "Prod. by 코드 쿤스트 · feat. 개코, 넉살 (Nucksal)")
    for (const g of peeled) if (g.inner.trim() && !extras.includes(g.inner.trim())) extras.push(g.inner.trim());
    if (dashPart) extras.push(dashPart);
    // 서버가 원곡 가수를 알려 주면 커버곡 (채널 가수와 원곡 가수가 다름). 제목에 커버 표시가 없어도 "Cover"를 붙임
    if (originalArtist && !extras.some(e => /^cover$/i.test(e))) extras.push('Cover');
    if (originalArtist) {
        // "(全方向美少女 / noa)"처럼 원곡자가 든 괄호는 원곡자 이름만 (곡명은 이미 위에 있음)
        const n = t => t.toLowerCase().replace(/\s+/g, '');
        const at = extras.findIndex(e => n(e).includes(n(originalArtist)));
        if (at >= 0) extras[at] = originalArtist;
        else extras.splice(extras.findIndex(e => /^cover$/i.test(e)), 0, originalArtist);
    }
    if (!main.trim() || (!extras.length && !dash)) return { main: full, sub: '' };
    return { main: main.trim(), sub: extras.join(' · ') };
}
// 곡 제목을 넣을 때는 이 함수로 (전체제목을 기억해 두고, 전체화면이면 나눠서 보여 줌)
function setTitleText(full, artist = '', keepOriginalArtist = false, rawTitle = full) {
    const el = document.getElementById('title');
    if (!el) return;
    el.__fullTitle = full;
    el.__titleArtist = artist;
    if (!keepOriginalArtist) {
        // 새 곡: 제목만 보고 먼저 판단한 값을 바로 받고, 가사를 받으면 서버가 다시 알려 줌 (setTitleOriginalArtist)
        el.__originalArtist = null; el.__titleArtistPart = null;
        fetch(`http://127.0.0.1:8888/title-info?title=${encodeURIComponent(rawTitle)}&artist=${encodeURIComponent(artist)}`)
            .then(r => r.json())
            .then(info => { if (el.__fullTitle === full && !el.__originalArtist && info.originalArtist) setTitleOriginalArtist(info.originalArtist, info.titleArtistPart); })
            .catch(() => { });
    }
    el.__shownSplit = null;
    el.textContent = full;
    fitTitle();
}
// 커버곡의 원곡 가수 (가사 응답에 함께 옴). 바뀌었을 때만 제목을 다시 그림
function setTitleOriginalArtist(name, artistPart = null) {
    const el = document.getElementById('title');
    if (!el || ((el.__originalArtist || null) === (name || null) && (el.__titleArtistPart || null) === (artistPart || null))) return;
    el.__originalArtist = name || null;
    el.__titleArtistPart = artistPart || null;
    el.__shownSplit = null;
    fitTitle();
}
// 지금 모드에 맞게 제목 내용을 채움: 전체화면이면 곡명 + 부가 정보 줄, 아니면 전체 제목 한 줄
function renderTitleParts(el) {
    const full = el.__fullTitle ?? el.textContent;
    if (document.body.classList.contains('fullscreen-mode')) {
        if (el.__shownSplit === full) return;
        const { main, sub } = splitTitle(full, el.__titleArtist, el.__originalArtist, el.__titleArtistPart);
        el.textContent = main;
        if (sub) {
            const subEl = document.createElement('span');
            subEl.className = 'title-sub';
            subEl.textContent = sub;
            el.appendChild(subEl);
            watchMarquee(subEl); // 넘치면 가수 이름처럼 좌우로 흐름
        }
        el.__fullTitle = full;
        el.__shownSplit = full;
    } else if (el.__shownSplit != null) {
        el.textContent = full;
        el.__shownSplit = null;
    }
}

// 전체화면 곡 제목: 곡 정보 폭을 넘으면 글자를 줄여 한 줄로. 단 원래 크기의 TITLE_MIN_RATIO까지만 줄이고,
//   그보다 길면(유튜브 커버 영상 제목 등) 그 크기로 필요한 만큼 여러 줄에 나눠 전부 보여 줌 (말줄임·흘림 없이)
//   (끝없이 줄이면 긴 제목이 가사보다 훨씬 작은 글씨가 됨. 아래 버튼들은 곡 정보 높이(--ti-h)만큼 따라 내려감.
//    예전에는 두 줄까지만 보여 주고 넘치면 …로 잘랐음)
const TITLE_MIN_RATIO = 0.75;
const TITLE_WRAP_PROPS = ['font-size', 'white-space', 'display', 'overflow', '-webkit-line-clamp', '-webkit-box-orient', 'text-wrap', 'word-break', 'overflow-wrap'];
function fitTitle() {
    const el = document.getElementById('title');
    if (!el) return;
    // 바 모드에서 흐르던 제목이면 먼저 원래 글자로 (감싼 span이 있으면 여러 줄로 나뉘지 않음)
    if (document.body.classList.contains('fullscreen-mode') && el.__marqueeInner) unwrapMarquee(el);
    renderTitleParts(el);
    TITLE_WRAP_PROPS.forEach(p => el.style.removeProperty(p));
    if (!document.body.classList.contains('fullscreen-mode') || !el.clientWidth) return;
    const overflow = el.scrollWidth / el.clientWidth;
    if (overflow <= 1.001) return;
    const base = parseFloat(getComputedStyle(el).fontSize);
    if (1 / overflow >= TITLE_MIN_RATIO) {
        el.style.setProperty('font-size', `${Math.floor(base / overflow * 10) / 10}px`, 'important');
        return;
    }
    // 줄 길이를 비슷하게 맞춰(balance) 나누고, 한국어는 단어 중간에서 끊지 않음 (아주 긴 단어만 어디서든 끊음)
    const wrap = {
        'font-size': `${Math.floor(base * TITLE_MIN_RATIO * 10) / 10}px`,
        'white-space': 'normal', 'text-wrap': 'balance', 'word-break': 'keep-all', 'overflow-wrap': 'anywhere',
    };
    for (const [k, v] of Object.entries(wrap)) el.style.setProperty(k, v, 'important');
}

// 넘쳐서 잘리는 글자(곡 제목·가수, LP 위젯의 제목·가수·가사): 말줄임(…) 대신 Bar 가사처럼 좌우로 천천히 흘려 전체를 보여 줌
//   앞부분에서 잠깐 멈춤 → 끝까지 흘림 → 끝에서 잠깐 멈춤 → 다시 앞으로, 반복
//   넘칠 때만 글자를 안쪽 span으로 감싸 transform으로 밈 (GPU에서 1px보다 잘게 움직여 매끄러움.
//   text-indent로 밀면 매 프레임 레이아웃을 다시 하고 1px 단위로 끊겨 계단처럼 보였음)
//   다른 곳에서 textContent를 바꾸면 span이 사라지는데, 그 변화를 감지해 다시 잼
//   전체화면 곡 제목은 흘리지 않고 여러 줄로 다 보여 줌 (fitTitle)
const MARQUEE_IDS = ['title', 'artist', 'lp-widget-title', 'lp-widget-artist', 'lp-current-lyric'];
const MARQUEE_SPEED = 30;     // 흘리는 속도 (px/초)
const MARQUEE_HOLD_MS = 2000; // 앞·끝에서 멈추는 시간
const MARQUEE_FADE_EM = 1;    // 잘리는 양 끝을 흐리게 하는 폭 (글자 크기 기준, 끝까지 흘렸을 때는 마지막 글자가 흐린 곳을 벗어나도록 그만큼 더 흘림)
const MARQUEE_FADE_RAMP_MS = 300; // 왼쪽 흐림이 생기고 사라지는 시간
// 왼쪽 흐림 폭: 앞부분에 멈춰 있을 때는 0(첫 글자가 흐려지지 않게), 흐르기 시작하면 오른쪽과 같은 폭
//   마스크 안의 값을 애니메이션하려면 길이 타입으로 등록해야 함
try { CSS.registerProperty({ name: '--marquee-left', syntax: '<length>', inherits: false, initialValue: '0px' }); } catch (e) { }
const MARQUEE_PROPS = ['overflow', 'text-overflow', 'text-align', '-webkit-mask-image', 'mask-image'];
function unwrapMarquee(el) {
    el.__marqueeLoop?.cancel();
    el.__marqueeLoop = null;
    el.__marqueeFade?.cancel();
    el.__marqueeFade = null;
    MARQUEE_PROPS.forEach(p => el.style.removeProperty(p));
    if (el.__marqueeInner?.parentNode === el) el.textContent = el.textContent; // span을 벗기고 글자만 남김
    el.__marqueeInner = null;
    el.__marqueeKey = null; // 다음 updateMarquee에서 처음부터 다시 잼
}
function updateMarquee(el) {
    // 같은 글자·크기면 흐르던 것을 처음으로 되돌리지 않음 (단 다른 곳에서 글자를 다시 넣어 span이 사라졌으면 다시 만듦)
    const key = [el.textContent, el.clientWidth, getComputedStyle(el).fontSize, document.body.classList.contains('fullscreen-mode')].join('|');
    const wrapped = el.__marqueeInner?.parentNode === el;
    if (key === el.__marqueeKey && (wrapped || !el.__marqueeLoop)) return;
    // 같은 글자를 다시 넣어 span만 사라진 경우: 흐르던 위치에서 이어서
    const resumeAt = key === el.__marqueeKey ? el.__marqueeLoop?.currentTime : null;
    unwrapMarquee(el);
    el.__marqueeKey = key;
    if (!el.clientWidth) return;
    if (el.id === 'title' && document.body.classList.contains('fullscreen-mode')) return; // 전체화면 제목은 여러 줄로 다 보여 줌 (fitTitle)
    const over = el.scrollWidth - el.clientWidth;
    if (over <= 1) return;
    const fadePx = Math.round(parseFloat(getComputedStyle(el).fontSize) * MARQUEE_FADE_EM);
    const dist = over + fadePx;
    const fade = `linear-gradient(to right, transparent 0, #000 var(--marquee-left), #000 calc(100% - ${fadePx}px), transparent)`;
    // 말줄임 대신 그냥 자르고, 가운데 정렬 글자도 왼쪽부터
    el.style.setProperty('overflow', 'hidden', 'important'); // 전체화면 제목은 원래 overflow: visible
    el.style.setProperty('text-overflow', 'clip', 'important');
    el.style.setProperty('text-align', 'left', 'important');
    el.style.setProperty('-webkit-mask-image', fade);
    el.style.setProperty('mask-image', fade);
    const inner = document.createElement('span');
    inner.style.cssText = 'display:inline-block;will-change:transform';
    inner.textContent = el.textContent;
    el.__marqueeInner = inner;
    el.replaceChildren(inner);
    const move = Math.max(1200, dist / MARQUEE_SPEED * 1000);
    const total = 2 * (MARQUEE_HOLD_MS + move);
    const at = x => ({ transform: `translateX(${x}px)` });
    el.__marqueeLoop = inner.animate([
        { ...at(0), offset: 0 },
        { ...at(0), offset: MARQUEE_HOLD_MS / total, easing: 'ease-in-out' },
        { ...at(-dist), offset: (MARQUEE_HOLD_MS + move) / total },
        { ...at(-dist), offset: (2 * MARQUEE_HOLD_MS + move) / total, easing: 'ease-in-out' },
        { ...at(0), offset: 1 },
    ], { duration: total, iterations: Infinity });
    // 왼쪽 흐림: 흐르기 시작할 때 생기고, 앞부분으로 돌아오면 사라짐 (글자 움직임과 같은 시간표)
    const ramp = Math.min(MARQUEE_FADE_RAMP_MS, move / 2);
    const left = (v, t) => ({ '--marquee-left': `${v}px`, offset: t / total });
    el.__marqueeFade = el.animate([
        left(0, 0), left(0, MARQUEE_HOLD_MS), left(fadePx, MARQUEE_HOLD_MS + ramp),
        left(fadePx, total - ramp), left(0, total),
    ], { duration: total, iterations: Infinity });
    if (resumeAt != null) { el.__marqueeLoop.currentTime = resumeAt; el.__marqueeFade.currentTime = resumeAt; }
}
function scheduleMarquee(el) {
    if (!el || !el.isConnected || el.__marqueePending) return;
    el.__marqueePending = true;
    requestAnimationFrame(() => { el.__marqueePending = false; updateMarquee(el); });
}
// 흐르게 할 글자 칸 목록. 나중에 만들어지는 칸(전체화면 제목의 부가 정보 줄)은 watchMarquee로 추가
const marqueeEls = new Set();
let marqueeResizeObs = null, marqueeTextObs = null;
function watchMarquee(el) {
    if (!el || !marqueeResizeObs) return;
    for (const old of marqueeEls) if (!old.isConnected) { marqueeEls.delete(old); marqueeResizeObs.unobserve(old); }
    marqueeEls.add(el);
    marqueeResizeObs.observe(el);
    marqueeTextObs.observe(el, { childList: true, characterData: true, subtree: true });
    scheduleMarquee(el);
}
(function setupMarquees() {
    marqueeResizeObs = new ResizeObserver(entries => entries.forEach(e => scheduleMarquee(e.target)));
    marqueeTextObs = new MutationObserver(records => records.forEach(r => {
        const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
        // 글자가 바뀐 칸과 그 칸을 품은 칸 모두 다시 잼 (제목 안의 부가 정보 줄 등)
        marqueeEls.forEach(x => { if (x === el || x.contains(el)) scheduleMarquee(x); });
    }));
    MARQUEE_IDS.map(id => document.getElementById(id)).forEach(watchMarquee);
    const els = { forEach: f => marqueeEls.forEach(f) };
    // 전체화면을 켜고 끄면 글자 크기가 바뀌므로 모두 다시 잼 (마우스를 멈출 때 붙는 idle 같은 다른 class에는 반응하지 않음:
    //   반응하면 흐르던 글자가 처음으로 되돌아감. 바·LP 전환은 요소가 보이고 숨으며 크기가 바뀌어 ResizeObserver가 잡음)
    let wasFullscreen = document.body.classList.contains('fullscreen-mode');
    new MutationObserver(() => {
        const now = document.body.classList.contains('fullscreen-mode');
        if (now !== wasFullscreen) { wasFullscreen = now; els.forEach(scheduleMarquee); }
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    document.fonts?.ready.then(() => els.forEach(scheduleMarquee));
})();

function getLyricContext(progress) {
    if (currentLyrics.length > 0 && progress < currentLyrics[0].time) {
        return {
            prev2: '', prev: '',
            current: LYRIC_INTRO_MARK,
            next: lyricLabel(0),
            next2: lyricLabel(1),
            idx: LYRIC_INTRO_IDX,
        };
    }
    let idx = 0;
    for (let i = 0; i < currentLyrics.length; i++) {
        if (currentLyrics[i].time <= progress) idx = i;
        else break;
    }
    return {
        prev2: lyricLabel(idx - 2),
        prev: lyricLabel(idx - 1),
        current: lyricLabel(idx),
        next: lyricLabel(idx + 1),
        next2: lyricLabel(idx + 2),
        idx,
    };
}

// 전체화면 가사: 한 줄씩 실제로 위로 스크롤 (사라졌다 나타나는 빈 간격 없음)
//  현재 줄 → 이전 줄 자리로 올라가며 작고 흐려지고, 다음 줄 → 현재 줄 자리로 올라오며 커지고 진해짐
const LYRIC_SCROLL_MS = 590;
// 천천히 시작해 천천히 멈추는 곡선 (초반에 확 튀어나가지 않도록)
const LYRIC_SCROLL_EASING = 'cubic-bezier(0.33, 0.5, 0.2, 1)';
// 사라지는 이전 줄/새로 나타나는 다음 줄은 줄 간격의 일부만 움직이며 흐려지고 나타남
const LYRIC_EDGE_TRAVEL = 0.7;

// els/texts: [이전2, 이전, 현재, 다음, 다음2] 순서
// 번역 줄 등장/퇴장: 번역은 원문 줄에서 튀어나와 아래로 내려오고(끌 때는 왼쪽 정렬 그대로 위로 올라가며 사라짐),
// 줄 높이가 바뀌어 위치가 달라지는 다른 줄들은 순간 이동 대신 새 자리로 미끄러지듯 이동 (FLIP)
const TRANSLATION_ANIM_MS = 520;
const TRANSLATION_POP_EASING = 'cubic-bezier(0.34, 1.4, 0.64, 1)'; // 살짝 튀어나왔다 자리 잡는 느낌
let lyricAnimSeq = 0; // 가사 전환 순번 (번역 퇴장 애니메이션이 끝나기 전에 다음 전환이 오면 늦게 끝난 정리는 건너뜀)

function animateTranslationChange(els, texts) {
    const seq = lyricAnimSeq;
    const container = document.getElementById('lyrics-container');
    const removing = els.filter((el, i) => el.querySelector('.lyric-tr') && !(texts[i] || '').includes(LYRIC_TR_SEP));

    const applyAndSlide = () => {
        const oldRects = els.map(el => el.getBoundingClientRect());
        const oldTr = els.map(el => el.querySelector('.lyric-tr')?.textContent ?? null);
        els.forEach((el, i) => setLyricText(el, texts[i]));
        updateLyricEdgeMask(container, els);
        els.forEach((el, i) => {
            const dy = oldRects[i].top - el.getBoundingClientRect().top;
            if (Math.abs(dy) > 0.5) {
                el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }],
                    { duration: TRANSLATION_ANIM_MS, easing: LYRIC_SCROLL_EASING });
            }
            // 새로 붙은 번역: 원문 바로 밑에서 작게 튀어나와 아래로 내려오며 나타남
            const tr = el.querySelector('.lyric-tr');
            // 번역 문구만 바뀜 (구글 번역 → 문맥 번역): 제자리에서 부드럽게 바뀜
            if (tr && oldTr[i] !== null && oldTr[i] !== tr.textContent) {
                tr.animate([{ opacity: 0, filter: 'blur(4px)' }, { opacity: 1, filter: 'none' }],
                    { duration: 450, easing: 'ease-out', delay: i * 35, fill: 'backwards' });
            }
            if (tr && oldTr[i] === null) {
                tr.animate([
                    { opacity: 0, transform: 'translateY(-0.9em)' },
                    { opacity: 1, transform: 'none' },
                ], { duration: TRANSLATION_ANIM_MS, easing: TRANSLATION_POP_EASING, delay: 60 + i * 35, fill: 'backwards' });
            }
        });
    };

    if (removing.length === 0) { applyAndSlide(); return; }
    // 번역 끄기: 번역 줄을 원문 쪽으로 올리며 먼저 사라지게 한 뒤 줄을 정리
    const outs = removing.map(el => el.querySelector('.lyric-tr').animate([
        { opacity: 1, transform: 'none' },
        { opacity: 0, transform: 'translateY(-0.9em)' },
    ], { duration: 220, easing: 'ease-in', fill: 'forwards' }));
    Promise.all(outs.map(a => a.finished)).catch(() => { }).then(() => { if (seq === lyricAnimSeq) applyAndSlide(); });
}

function animateLyricScroll(els, texts) {
    // 바뀐 게 없으면 그대로 둠. 진행 중인 애니메이션도 끊지 않음
    if (els.every((el, i) => (el.dataset.key ?? el.textContent) === (texts[i] || ''))) return;
    lyricAnimSeq++;
    // 진행 중인 애니메이션(번역 줄 포함)을 끝낸 상태로 정리하고 시작
    els.forEach(el => { el.getAnimations({ subtree: true }).forEach(a => a.finish()); el.style.removeProperty('opacity'); el.style.removeProperty('transform'); });
    const container = document.getElementById('lyrics-container');
    const last = els.length - 1;

    const oldTexts = els.map(el => el.dataset.key ?? el.textContent);
    // 한 줄씩 위로 넘어가는 경우만 스크롤 (현재 → 이전, 다음 → 현재)
    // 전주(♪) → 첫 가사로 넘어갈 때도 스크롤 (♪는 이전 줄로 가지 않고 사라짐)

    // 원문은 그대로이고 번역만 붙거나 떨어진 경우 (번역 도착 / 번역 버튼 켜고 끄기)
    const sameOriginals = texts.every((t, i) => plainLyric(t) === plainLyric(oldTexts[i]));
    if (sameOriginals && texts.some((t, i) => t !== oldTexts[i])) {
        animateTranslationChange(els, texts);
        return;
    }

    const isStep = !!oldTexts[2] && texts[2] === oldTexts[3] && (texts[1] === oldTexts[2] || oldTexts[2] === LYRIC_INTRO_MARK);

    if (!isStep) {
        // 곡 변경/탐색 등: 짧게 겹쳐 바뀌는 페이드 (빈 간격 없음)
        els.forEach((el, i) => setLyricText(el, texts[i]));
        updateLyricEdgeMask(container, els);
        els.forEach(el => el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 285, easing: 'ease-out' }));
        return;
    }

    // 자리(slot)별 위치·글자 크기·색 (교체 전에 측정)
    const oldRects = els.map(el => el.getBoundingClientRect());
    const styles = els.map(el => getComputedStyle(el));
    const sizes = styles.map(st => parseFloat(st.fontSize));
    const colors = styles.map(st => st.color);

    // 맨 위 줄: 복제본을 그 자리에 두고 위로 밀어 올리며 사라지게 함
    if (oldTexts[0]) {
        const ghost = els[0].cloneNode(true);
        ghost.removeAttribute('id');
        ghost.className = 'lyric-ghost';
        Object.assign(ghost.style, {
            left: `${oldRects[0].left}px`, top: `${oldRects[0].top}px`, width: `${oldRects[0].width}px`,
            fontSize: styles[0].fontSize, fontWeight: styles[0].fontWeight, fontFamily: styles[0].fontFamily,
            // 줄 영역(rect)에 안쪽 여백이 포함되므로 복제본에도 같은 여백을 줘야 글자 위치가 맞음
            paddingTop: styles[0].paddingTop, paddingBottom: styles[0].paddingBottom, boxSizing: 'border-box',
            lineHeight: styles[0].lineHeight, color: colors[0], textAlign: styles[0].textAlign,
        });
        document.body.appendChild(ghost);
        const lift = (oldRects[1].top - oldRects[0].top) * LYRIC_EDGE_TRAVEL;
        // 가장자리 흐림 영역에 있던 줄이므로 반투명에서 시작
        ghost.animate(
            [{ transform: 'translateY(0)', opacity: 0.35 }, { transform: `translateY(${-lift}px)`, opacity: 0 }],
            { duration: LYRIC_SCROLL_MS, easing: LYRIC_SCROLL_EASING }
        ).onfinish = () => ghost.remove();
    }

    els.forEach((el, i) => setLyricText(el, texts[i]));
    const newRects = els.map(el => el.getBoundingClientRect());
    updateLyricEdgeMask(container, els);

    // 각 줄은 바로 아래 자리(i+1)의 위치·크기·색에서 출발해 제자리로 올라옴
    for (let i = 0; i < last; i++) {
        els[i].animate([
            { transform: `translateY(${oldRects[i + 1].top - newRects[i].top}px) scale(${sizes[i + 1] / sizes[i]})`, color: colors[i + 1] },
            { transform: 'none', color: colors[i] },
        ], { duration: LYRIC_SCROLL_MS, easing: LYRIC_SCROLL_EASING });
    }

    // 맨 아래 새 줄: 아래에서 올라오며 나타남
    const rise = (newRects[last].top - newRects[last - 1].top) * LYRIC_EDGE_TRAVEL;
    els[last].animate([
        { transform: `translateY(${rise}px)`, opacity: 0 },
        { transform: 'none', opacity: 1 },
    ], { duration: LYRIC_SCROLL_MS, easing: LYRIC_SCROLL_EASING });
}

// 창 크기가 바뀌면 줄 위치가 달라지므로 흐림 경계 다시 계산
window.addEventListener('resize', () => {
    fitTitle(); // 곡 정보 폭이 바뀌면 제목 한 줄 맞춤도 다시 (전체화면이 아니면 원래 크기로)
    refitLyricLines(); // 가사 창 폭이 바뀌면 가사 한 줄 맞춤도 다시
    if (!document.body.classList.contains('fullscreen-mode')) return;
    const els = LYRIC_SLOT_IDS.map(id => document.getElementById(id));
    if (els.every(Boolean)) updateLyricEdgeMask(document.getElementById('lyrics-container'), els);
});

// 가사 창 위아래 끝 흐림: 맨 위/맨 아래 줄이 절반쯤만 보이도록 그 줄 위치에 맞춰 마스크 경계를 설정
function updateLyricEdgeMask(container, els) {
    if (!container) return;
    const box = container.getBoundingClientRect();
    const first = els[0].getBoundingClientRect();
    const lastRect = els[els.length - 1].getBoundingClientRect();
    // 줄 영역에는 위아래 안쪽 여백이 있으므로 글자 부분만 기준으로 흐림 경계를 잡음
    const pad = parseFloat(getComputedStyle(els[0]).paddingTop) || 0;
    container.style.setProperty('--fade-top-start', `${Math.max(0, first.top + pad - box.top)}px`);
    container.style.setProperty('--fade-top-end', `${Math.max(0, first.bottom - pad - box.top)}px`);
    container.style.setProperty('--fade-bottom-start', `${Math.max(0, lastRect.top + pad - box.top)}px`);
    container.style.setProperty('--fade-bottom-end', `${Math.max(0, lastRect.bottom - pad - box.top)}px`);
}

function updateLyrics(prev, current, next, prev2 = '', next2 = '') {
    updateTranslateBadge(); // 곡이 바뀌면 AI 표시도 그 곡 기준으로
    const prevEl = document.getElementById('prev-lyric');
    const currentEl = document.getElementById('current-lyric');
    const nextEl = document.getElementById('next-lyric');
    const container = document.getElementById('lyrics-container');
    const lpCurrentEl = document.getElementById('lp-current-lyric');

    const isFull = document.body.classList.contains('fullscreen-mode');

    const prev2El = document.getElementById('prev2-lyric');
    const next2El = document.getElementById('next2-lyric');
    const fullEls = [prev2El, prevEl, currentEl, nextEl, next2El];

    if (isFull && fullEls.every(Boolean)) {
        animateLyricScroll(fullEls, [prev2, prev, current, next, next2]);
        if (lpCurrentEl) lpCurrentEl.textContent = plainLyric(current);
        return;
    }

    // 위젯(바) 모드: 한 줄씩 넘어갈 때는 전체화면처럼 가로로 미끄러지며 이동
    if (barLyricStep([prevEl, currentEl, nextEl], [prev, current, next], container, lpCurrentEl)) return;

    // 위젯(바) 모드: 짧게 페이드아웃 → 글자 교체 → 가로 중앙 정렬 후 페이드인
    [prevEl, currentEl, nextEl].forEach(el => {
        if (el) el.style.setProperty('opacity', '0', 'important');
    });
    if (lpCurrentEl) lpCurrentEl.style.opacity = '0';

    const seq = ++lyricAnimSeq;
    setTimeout(() => {
        // 기다리는 사이 다음 가사로 또 바뀌었으면 늦은 이 갱신은 건너뜀 (새 줄을 옛 줄로 덮지 않게)
        if (seq !== lyricAnimSeq) return;
        // 대기 중 전체화면으로 바뀌었다면 전체화면 방식으로 처리
        if (document.body.classList.contains('fullscreen-mode') && fullEls.every(Boolean)) {
            [prevEl, currentEl, nextEl].forEach(el => el.style.removeProperty('opacity'));
            animateLyricScroll(fullEls, [prev2, prev, current, next, next2]);
            if (lpCurrentEl) { lpCurrentEl.textContent = plainLyric(current); lpCurrentEl.style.opacity = '1'; }
            return;
        }

        // 바 모드는 한 줄에 가로로 놓이므로 번역 없이 원문만
        [[prevEl, prev], [currentEl, current], [nextEl, next], [prev2El, prev2], [next2El, next2]].forEach(([el, label]) => {
            if (el) setLyricText(el, plainLyric(label));
        });
        if (lpCurrentEl) lpCurrentEl.textContent = plainLyric(current);

        fitBarLyric(currentEl, container);
        placeBarSideLyrics(prevEl, currentEl, nextEl, container);
        [prevEl, currentEl, nextEl].forEach(el => {
            if (el) el.style.setProperty('opacity', '1', 'important');
        });

        if (lpCurrentEl) lpCurrentEl.style.opacity = '1';
    }, 250);
}

// 바 모드: 이전/다음 줄을 현재 줄 양옆에 배치
function placeBarSideLyrics(prevEl, currentEl, nextEl, container) {
    if (!container || !currentEl || !prevEl || !nextEl) return;
    const containerCenter = container.offsetWidth / 2;
    const currentHalf = currentEl.offsetWidth / 2;
    const gap = 32;
    prevEl.style.left = (containerCenter - currentHalf - gap - prevEl.offsetWidth) + 'px';
    nextEl.style.left = (containerCenter + currentHalf + gap) + 'px';
}

// 바 모드 가사 가로 스크롤: 현재 줄 → 왼쪽(이전 줄 자리)으로 가며 작고 흐려지고, 다음 줄 → 가운데로 오며 커지고 진해짐
//   맨 왼쪽 이전 줄은 왼쪽으로 밀려 사라지고, 새 다음 줄은 오른쪽에서 들어옴. 한 줄씩 넘어가는 경우가 아니면 false (기존 페이드)
const BAR_SCROLL_MS = 560;
function barSlotTransform(el, dx, scale) {
    return el.id === 'current-lyric'
        ? `translate(calc(-50% + ${dx.toFixed(1)}px), -50%) scale(${scale})`
        : `translateX(${dx.toFixed(1)}px) translateY(-50%) scale(${scale})`;
}
function barLyricStep(els, labels, container, lpCurrentEl) {
    if (!container || !els.every(Boolean) || document.hidden) return false;
    const [prevEl, currentEl, nextEl] = els;
    const texts = labels.map(plainLyric);
    const old = els.map(el => el.textContent);
    if (texts.every((t, i) => t === old[i])) return true; // 번역만 바뀜 등: 바 모드는 원문만이라 그대로
    const fromIntro = old[1] === LYRIC_INTRO_MARK;
    const isStep = !!old[1] && texts[1] === old[2] && (texts[0] === old[1] || fromIntro);
    if (!isStep) return false;

    lyricAnimSeq++;
    els.forEach(el => {
        el.getAnimations().forEach(a => { if (a !== el.__marquee) a.finish(); });
        el.style.removeProperty('opacity');
    });
    const box = container.getBoundingClientRect();
    const oldRects = els.map(el => el.getBoundingClientRect());
    const oldStyles = els.map(el => { const st = getComputedStyle(el); return { size: parseFloat(st.fontSize), color: st.color, weight: st.fontWeight }; });

    // 사라지는 줄(맨 왼쪽 이전 줄, 전주 ♪)의 복제본: 그 자리에서 왼쪽으로 밀리며 사라짐
    const ghostOut = (i) => {
        if (!old[i]) return;
        const g = document.createElement('span');
        g.textContent = old[i];
        g.className = 'bar-lyric-ghost';
        Object.assign(g.style, {
            left: `${oldRects[i].left - box.left}px`, fontSize: `${oldStyles[i].size}px`,
            fontWeight: oldStyles[i].weight, color: oldStyles[i].color,
        });
        container.appendChild(g);
        const w = oldRects[i].width;
        g.animate([{ transform: 'translateY(-50%)', opacity: 1 }, { transform: `translateX(${-Math.min(80, w * 0.5)}px) translateY(-50%)`, opacity: 0 }],
            { duration: BAR_SCROLL_MS, easing: LYRIC_SCROLL_EASING }).onfinish = () => g.remove();
    };
    ghostOut(0);
    if (fromIntro) ghostOut(1);

    stopBarMarquee(currentEl);
    els.forEach((el, i) => setLyricText(el, texts[i]));
    if (lpCurrentEl) { lpCurrentEl.textContent = texts[1]; lpCurrentEl.style.opacity = '1'; }
    fitBarLyric(currentEl, container, BAR_SCROLL_MS);
    placeBarSideLyrics(prevEl, currentEl, nextEl, container);
    const newRects = els.map(el => el.getBoundingClientRect());
    const newStyles = els.map(el => { const st = getComputedStyle(el); return { size: parseFloat(st.fontSize), color: st.color }; });
    const center = r => r.left + r.width / 2;

    // 이전 줄 ← 옛 현재 줄, 현재 줄 ← 옛 다음 줄: 옛 자리의 위치·크기·색에서 출발
    [[0, 1], [1, 2]].forEach(([to, from]) => {
        if (to === 0 && fromIntro) {
            if (texts[0]) els[0].animate([{ opacity: 0 }, { opacity: 1 }], { duration: BAR_SCROLL_MS, easing: 'ease-out' });
            return;
        }
        const el = els[to];
        const dx = center(oldRects[from]) - center(newRects[to]);
        const scale = (oldStyles[from].size / newStyles[to].size).toFixed(3);
        const end = to === 1 && el.__marqueeFrom ? el.__marqueeFrom : barSlotTransform(el, 0, 1);
        el.animate([
            { transform: barSlotTransform(el, dx, scale), color: oldStyles[from].color },
            { transform: end, color: newStyles[to].color },
        ], { duration: BAR_SCROLL_MS, easing: LYRIC_SCROLL_EASING });
    });

    // 새 다음 줄: 오른쪽에서 들어오며 나타남
    if (texts[2]) {
        nextEl.animate([
            { transform: barSlotTransform(nextEl, Math.min(80, newRects[2].width * 0.5), 1), opacity: 0 },
            { transform: barSlotTransform(nextEl, 0, 1), opacity: 1 },
        ], { duration: BAR_SCROLL_MS, easing: LYRIC_SCROLL_EASING });
    }
    return true;
}

// 바 모드의 긴 가사: 가사 칸보다 조금 넘치면 글자를 살짝 줄여 한 줄에 맞추고(최대 BAR_LYRIC_SHRINK_MIN까지),
//   그래도 넘치면 앞부분부터 보여 준 뒤 그 줄이 불리는 동안 천천히 왼쪽으로 흘려 끝부분까지 보여 줌
//   (가운데 정렬이라 그냥 두면 앞뒤가 같이 잘림. 가사 칸 양 끝 10%는 흐려지므로 가운데 80%를 보이는 폭으로 봄)
const BAR_LYRIC_SHRINK_MIN = 0.85;
const BAR_LYRIC_VISIBLE = 0.8;
function stopBarMarquee(el) {
    if (!el) return;
    el.__marquee?.cancel();
    el.__marquee = null;
    el.__marqueeFrom = null;
}
function fitBarLyric(el, container, startDelay = 0) {
    if (!el || !container) return;
    stopBarMarquee(el);
    el.style.removeProperty('font-size');
    if (document.body.classList.contains('fullscreen-mode') || !container.clientWidth) return;
    const avail = container.clientWidth * BAR_LYRIC_VISIBLE;
    let width = el.scrollWidth;
    if (width <= avail) return;
    const base = parseFloat(getComputedStyle(el).fontSize);
    const ratio = avail / width;
    if (ratio >= BAR_LYRIC_SHRINK_MIN) {
        el.style.setProperty('font-size', `${Math.floor(base * ratio * 0.98 * 10) / 10}px`, 'important');
        return;
    }
    el.style.setProperty('font-size', `${Math.floor(base * BAR_LYRIC_SHRINK_MIN * 10) / 10}px`, 'important');
    width = el.scrollWidth;
    const shift = (width - avail) / 2; // 가운데 정렬 기준: +shift면 앞부분, -shift면 끝부분이 보임
    // 이 줄이 불리는 시간 (다음 줄 시각 - 지금 줄 시각). 모르면 5초
    const cur = currentLyrics[shownLyricIdx], nxt = currentLyrics[shownLyricIdx + 1];
    const lineMs = cur && nxt ? Math.max(2500, Math.min(12000, nxt.time - cur.time)) : 5000;
    const at = (dx) => `translate(calc(-50% + ${dx.toFixed(1)}px), -50%)`;
    // 앞부분을 잠깐 보여 준 뒤(20%) 끝까지 흘리고(85%) 끝부분에서 멈춤. 다음 줄로 넘어가기 전에 끝나 되돌아가지 않게 조금 길게
    el.__marqueeFrom = at(shift);
    el.__marquee = el.animate([
        { transform: at(shift), offset: 0 },
        { transform: at(shift), offset: 0.2 },
        { transform: at(-shift), offset: 0.85 },
        { transform: at(-shift), offset: 1 },
    ], { duration: lineMs * 1.15, delay: startDelay, easing: 'linear', fill: 'forwards' });
    if (!isPlaying) el.__marquee.pause();
}

// ─── 곡별 가사 싱크 저장: ↑/↓나 설정 창으로 조절한 싱크를 곡마다 기억해 두고, 그 곡을 다시 들으면 자동으로 적용 ───
//   곡: 유튜브 영상 ID(없으면 제목+가수). 가사가 바뀌면(다른 제공처 가사) 맞지 않으므로 가사 지문도 같을 때만 적용
//   이 컴퓨터에만 저장 (localStorage, 최근 SYNC_OFFSETS_MAX곡). 0으로 되돌리면 지움
const SYNC_OFFSETS_KEY = 'lyricsSyncOffsets';
const SYNC_OFFSETS_MAX = 3000;
function lyricsFingerprint(lyrics) {
    let h = 2166136261; // FNV-1a
    const text = `${lyrics.length}|${lyrics[0]?.time}|` + lyrics.map(l => l.text).join('\n');
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
}
function loadSyncOffsets() {
    try { return JSON.parse(localStorage.getItem(SYNC_OFFSETS_KEY)) || {}; } catch (e) { return {}; }
}
function applySavedSyncOffset(lyrics) {
    const saved = loadSyncOffsets()[lyrics.songKey];
    const ms = saved && saved.fp === lyricsFingerprint(lyrics) ? saved.ms : 0;
    if (ms === appConfig.syncOffset) return;
    appConfig.syncOffset = ms;
    saveSettings();
    applyConfigToUI();
    if (ms) showToast(`저장한 가사 싱크 ${ms > 0 ? '+' : ''}${ms}ms 적용`, 1800);
}
// 지금 곡의 싱크를 저장 (싱크를 조절할 때마다)
function rememberSyncOffset() {
    const lyrics = currentLyrics;
    if (!lyrics.length || !lyrics.songKey) return;
    const all = loadSyncOffsets();
    if (appConfig.syncOffset) all[lyrics.songKey] = { ms: appConfig.syncOffset, fp: lyricsFingerprint(lyrics), at: Date.now() };
    else delete all[lyrics.songKey];
    const keys = Object.keys(all);
    if (keys.length > SYNC_OFFSETS_MAX) {
        keys.sort((a, b) => (all[a].at || 0) - (all[b].at || 0)).slice(0, keys.length - SYNC_OFFSETS_MAX).forEach(k => delete all[k]);
    }
    try { localStorage.setItem(SYNC_OFFSETS_KEY, JSON.stringify(all)); } catch (e) { }
}

// 🚨 매개변수에 videoId를 추가 (기본값 null)
// lrclib 과부하(503)로 서버가 검색을 미룬 경우(retry) 다시 묻는 간격: 과부하가 풀리도록 점점 길게
const LYRICS_BUSY_RETRY_DELAYS = [5000, 10000, 20000, 30000];

async function fetchLyrics(title, artist, album, videoId = null, retryCount = 0) {
    if (title !== lastTitle || artist !== lastArtist) return;

    if (retryCount === 0) {
        isFetchingLyrics = true;
        updateLyrics('', '🎵 가사 찾는 중...', '');
    }

    try {
        // 🚨 1. URL 조립: videoId가 있으면 주소 끝에 붙여줍니다.
        let url = `http://127.0.0.1:8888/lyrics?title=${encodeURIComponent(title)}&artist=${encodeURIComponent(artist)}&album=${encodeURIComponent(album)}`;
        if (videoId) {
            url += `&videoId=${encodeURIComponent(videoId)}`;
        }
        // 마지막 시도: 서버가 더 미루지 않고 유튜브 자막 등 남은 방법까지 써서 결론을 냄
        if (retryCount >= LYRICS_BUSY_RETRY_DELAYS.length) url += '&final=1';

        const res = await fetch(url).then(r => r.json());
        if (title !== lastTitle || artist !== lastArtist) return;
        setTitleOriginalArtist(res.originalArtist, res.titleArtistPart);

        currentLyrics = res.lyrics ? parseLRC(res.lyrics) : [];
        updateTranslateBadge(); // 한국어 가사면 번역 버튼을 끈 모양으로, 외국어 가사면 설정대로
        if (currentLyrics.length > 0) {
            lyricsSettledTitle = title;
            lastLyricIdx = -1;
            currentLyrics.songKey = videoId || `${title}\n${artist}`;
            applySavedSyncOffset(currentLyrics);
            requestTranslation();
        } else {
            // 🚨 2. 재시도할 때도 videoId를 잊지 않고 넘겨줍니다.
            // 서버가 lrclib 검색 실패로 결과를 보류한 경우(retry)는 과부하가 풀리도록 조금 더 기다렸다가 재시도
            if (res.retry && retryCount < LYRICS_BUSY_RETRY_DELAYS.length) {
                setTimeout(() => fetchLyrics(title, artist, album, videoId, retryCount + 1), LYRICS_BUSY_RETRY_DELAYS[retryCount]);
                return;
            }
            if (!res.retry && retryCount < 2) { setTimeout(() => fetchLyrics(title, artist, album, videoId, retryCount + 1), 2000); return; }
            lyricsSettledTitle = title;
            updateLyrics('', '가사 없음', '');
        }
    } catch (e) {
        if (title !== lastTitle || artist !== lastArtist) return;
        // 🚨 3. 에러로 인한 재시도 시에도 videoId를 넘겨줍니다.
        if (retryCount < 2) { setTimeout(() => fetchLyrics(title, artist, album, videoId, retryCount + 1), 2000); return; }
        lyricsSettledTitle = title;
        updateLyrics('', '가사 없음', '');
    } finally {
        isFetchingLyrics = false;
    }
}

// 괄호 밖의 구분선에서만 나눔 (예: "orion - [米津玄師 / 요네즈 켄시] ㅣ아카네 리제"의 괄호 안 " / "는 구분선이 아님)
function splitTitleParts(title) {
    const masked = title.replace(/[\[(（【][^\])）】]*[\])）】]/g, m => '\0'.repeat(m.length));
    const parts = [];
    let start = 0;
    // " / "처럼 양쪽에 공백이 있거나, "가짜 얼굴(yama) /하나코 나나 COVER"처럼 한쪽에만 있어도 구분선 ("AC/DC"처럼 붙은 /는 아님)
    for (const m of masked.matchAll(/\s+(?:\/\/?|[|｜])\s*|\s*(?:\/\/?|[|｜])\s+|\s*[ㅣ┃│]\s*|\s+l\s+(?=\S)/g)) {
        parts.push(title.slice(start, m.index));
        start = m.index + m[0].length;
    }
    parts.push(title.slice(start));
    return parts;
}

// 화면에 보여줄 곡 제목: 일반 영상(커버 등)은 "orion - [米津玄師 / 요네즈 켄시] ㅣ아카네 리제 【COVER】"처럼
// 영상 제목 전체가 오므로 곡명만 남김. 구분선이나 [ ], 【 】가 없는 제목(공식 음원 등)은 그대로 둠
// 따옴표로 감싼 곡명 (서버 parseOriginalSong과 같은 기준. 예: "네네코 마시로(Neneko Mashiro) | ‘봄꿈’" → 봄꿈)
const QUOTED_TITLE = /(?:^|[\s|ㅣ｜/])[‘'"“]([^’'"”]{1,60})[’'"”](?=$|[\s|ㅣ｜/,])/;

// 커버 곡 표시는 남김: 긴 영상 제목을 곡명만 남기며 "【COVER】", "┃Cover by ~" 등이 지워졌으면 곡명 뒤에 "(Cover)"를 붙임
const COVER_MARK = /\bcover(?:ed)?\b|커버|歌ってみた|불러\s*(?:보았|봤)/i;
function displayTitle(title) {
    const raw = (title || '').trim();
    const base = songTitleOnly(raw);
    return COVER_MARK.test(raw) && !COVER_MARK.test(base) ? `${base} (Cover)` : base;
}

function songTitleOnly(raw) {
    const quoted = raw.match(QUOTED_TITLE);
    if (quoted) return quoted[1].trim();
    if (!/\s[\/|｜]|[\/|｜]\s|[ㅣ┃│]|[\[【]/.test(raw)) return raw;
    const parts = splitTitleParts(raw);
    let songPart = parts[0];
    // "원곡 가수 / 곡명 (原題) ┃ 커버 가수" 형태는 두 번째 부분이 곡명 (서버 parseOriginalSong과 같은 기준)
    // 예: "Vaundy / 날아오를 때 (飛ぶ時)┃Cover by Hebi" → 날아오를 때 (飛ぶ時)
    if (parts.length >= 2 && !/[\[(（【]/.test(parts[0]) && !/[ぁ-ゟァ-ヿ一-龥]/.test(parts[0])
        && /^[^\[(（【]+[\[(（【][^\])）】]*[ぁ-ゟァ-ヿ一-龥][^\])）】]*[\])）】]\s*$/.test(parts[1].trim())
        && !/cover|커버|歌ってみた/i.test(parts[1])) {
        songPart = parts[1];
    }
    const cleaned = songPart
        .replace(/\[[^\]]*\]|【[^】]*】/g, ' ')
        // 피처링 괄호 "(feat. Oliver)"는 이름에 ver·live 같은 글자가 있어도 지우지 않음
        .replace(/[(（](?!\s*(?:feat|ft|featuring)\b)[^)）]*(cover|커버|official|m\/?v|live|라이브|ver\.?|version|歌ってみた)[^)）]*[)）]/gi, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^[\s\-–~:]+|[\s\-–~:]+$/g, '')
        .trim();
    return cleaned || raw;
}

// ═════════════════════════════════════════════════════════════
//  5. 🖥️ 전체화면 토글 및 UI 겹침 방지 (높이 센서)
// ═════════════════════════════════════════════════════════════
let isFullscreen = false;
const iconMaximize = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>`;
const btnFullscreen = document.getElementById('btn-fullscreen');

if (btnFullscreen) {
    btnFullscreen.innerHTML = iconMaximize;
    btnFullscreen.addEventListener('click', toggleFullscreen);
}

// ─── 전체화면 가사 번역 버튼 (오른쪽 위): 외국어 가사를 한국어로 옮겨 원문 아래에 표시 ───
// 구글 번역(1초 안팎)을 먼저 붙이고, 곡 전체 문맥을 살린 번역이 오면 바꿔 끼움
const btnTranslate = document.getElementById('btn-translate');
let translationRequestFor = null; // 지금 번역을 요청 중인 가사 (곡이 바뀌면 늦게 온 결과는 버림)

const fetchTranslation = (lines, title, artist, prefetch = false) => fetch('http://127.0.0.1:8888/translate', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lines, title, artist, prefetch }),
}).then(r => r.json());

async function requestTranslation() {
    if (!appConfig.showTranslation || currentLyrics.length === 0) return;
    const lyrics = currentLyrics;
    if (lyrics.translationDone || translationRequestFor === lyrics) return;
    if (lyrics.koreanLyrics) { // 번역 서버에 보내지 않고 끝냄 (버튼은 꺼진 모양으로 보임)
        lyrics.translationDone = true;
        return;
    }
    translationRequestFor = lyrics;
    btnTranslate?.classList.add('loading');
    try {
        const res = await fetchTranslation(lyrics.map(l => l.text), lastTitle, lastArtist);
        if (currentLyrics !== lyrics) return; // 그사이 곡이 바뀜
        if (res.translations) {
            lyrics.translationDone = true;
            res.translations.forEach((tr, i) => { if (lyrics[i] && tr) lyrics[i].tr = tr; });
            if (res.engine === 'gemini') lyrics.aiTranslated = true; // 저장된 Gemini 번역
            lastLyricIdx = -1; // 번역이 붙은 줄로 바로 다시 그림
            updateTranslateBadge();
            if (res.refine) refineTranslation(lyrics);
        } else if (res.refine) {
            // 구글 번역이 실패해도 Gemini 번역은 받아 봄
            refineTranslation(lyrics);
        } else if (res.skip) {
            lyrics.translationDone = true;
            showToast('한국어 가사라 번역하지 않아요', 1800);
        } else if (res.error === 'rate_limited') {
            showToast('번역 요청이 많아 잠시 막혔어요. 조금 뒤 다시 눌러 주세요', 3000);
        } else {
            showToast('번역에 실패했어요. 잠시 후 다시 눌러 주세요', 2500);
        }
    } catch (e) {
        showToast('번역 서버에 연결하지 못했어요', 2500);
    } finally {
        if (translationRequestFor === lyrics) translationRequestFor = null;
        btnTranslate?.classList.remove('loading');
    }
}


// Gemini 번역: 빠른 번역을 붙인 뒤 곡 전체 문맥을 이해한 번역을 받아 오면 바꿔 끼움 (번역 줄이 제자리에서 부드럽게 바뀜)
//   실패하거나 무료 한도를 넘으면 빠른 번역을 그대로 둠
const fetchRefinedTranslation = (lines, title, artist, prefetch = false) => fetch('http://127.0.0.1:8888/translate-refine', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lines, title, artist, prefetch }),
}).then(r => r.json());
// 지금 곡 번역이 Gemini 번역(AI)이면 번역 버튼 "가" 아래에 AI 표시, Gemini가 번역 중이면 버튼이 밝아졌다 어두워졌다 함
// 번역 버튼 켜짐 표시: 번역을 켜 뒀어도 한국어 가사인 곡에서는 꺼진 모양으로 보이고,
//   다음 곡이 외국어 가사면 다시 켜진 모양으로 돌아옴 (설정값 showTranslation은 그대로 둠)
function updateTranslateBadge() {
    const btn = document.getElementById('btn-translate'); // 앱 시작 직후(위 상수가 준비되기 전)에도 불릴 수 있어 직접 찾음
    const lyrics = currentLyrics || [];
    const active = !!appConfig.showTranslation && !lyrics.koreanLyrics;
    btn?.classList.toggle('active', active);
    btn?.setAttribute('aria-pressed', String(active));
    btn?.classList.toggle('ai', !!(appConfig.showTranslation && lyrics.aiTranslated));
    btn?.classList.toggle('ai-working', !!(appConfig.showTranslation && lyrics.refining && !lyrics.aiTranslated));
}
async function refineTranslation(lyrics) {
    if (lyrics.refining || lyrics.aiTranslated) return;
    lyrics.refining = true;
    updateTranslateBadge();
    try {
        const res = await fetchRefinedTranslation(lyrics.map(l => l.text), lastTitle, lastArtist);
        // Gemini가 바빠서(503) 못 받았으면 1분 뒤 한 번 더 (그동안은 빠른 번역)
        if (res.error === 'busy' && !lyrics.refineRetried) {
            lyrics.refineRetried = true;
            setTimeout(() => { if (currentLyrics === lyrics && appConfig.showTranslation) refineTranslation(lyrics); }, 60000);
            return;
        }
        if (currentLyrics !== lyrics || !res.translations) return;
        res.translations.forEach((tr, i) => { if (!lyrics[i]) return; if (tr) lyrics[i].tr = tr; else delete lyrics[i].tr; });
        lyrics.aiTranslated = true;
        lyrics.translationDone = true;
        lastLyricIdx = -1;
    } catch (e) { /* 빠른 번역을 그대로 둠 */ }
    finally { lyrics.refining = false; updateTranslateBadge(); }
}

if (btnTranslate) {
    // 글자 번역 아이콘 (文 → 가). Gemini 번역(AI)으로 바뀌면 "가"의 ㅏ 아래쪽에 "AI"를 겹쳐 씀
    //   AI 글자 모양을 따라 둘레만큼 "가"의 획을 지워(마스크) AI가 가 앞에서 뒤를 가리는 것처럼 보이게 함
    btnTranslate.innerHTML = `<svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <defs><mask id="tr-ai-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
            <rect width="24" height="24" fill="#fff"/><text class="tr-ai-cut" x="16.2" y="22.2" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="6.4" font-weight="800" letter-spacing="-0.3" fill="#000" stroke="#000" stroke-width="1.8" stroke-linejoin="round">AI</text>
        </mask></defs>
        <path d="M3 5h8M7 3v2M9.5 5c-.7 3.2-2.8 5.9-5.5 7.5M5.5 8.5c1 1.7 2.6 3.1 4.5 4"/>
        <path mask="url(#tr-ai-mask)" d="M13 12.5h3.6c0 2.4-1 4.2-3.3 5.5M19.5 11.5v9M19.5 15.6h2"/>
        <text class="tr-ai-label" x="16.2" y="22.2" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="6.4" font-weight="800" letter-spacing="-0.3" fill="currentColor" stroke="none">AI</text>
    </svg>`;
    btnTranslate.addEventListener('click', () => {
        // 한국어 가사에서는 번역할 게 없으므로 설정을 바꾸지 않음 (켜 둔 번역은 다음 외국어 곡에서 다시 켜짐)
        if (currentLyrics.koreanLyrics) { showToast('한국어 가사라 번역하지 않아요', 1800); return; }
        appConfig.showTranslation = !appConfig.showTranslation;
        saveSettings();
        lastLyricIdx = -1; // 번역 줄을 붙이거나 떼고 다시 그림
        updateTranslateBadge();
        requestTranslation();
    });
}

// ─── 다음 곡 미리 준비: 지금 곡을 듣는 동안 대기열의 다음 곡 가사를 찾고, 번역을 켜 뒀으면 번역까지 해 둠 ───
// (서버가 가사·번역을 저장해 두므로 다음 곡이 시작되면 바로 표시됨)
const PREFETCH_AFTER_MS = 15000; // 곡을 넘기며 둘러보는 중에는 미리 찾지 않도록, 지금 곡을 15초 이상 들었을 때만
let prefetchedNextId = null;

async function prefetchNextTrack(next) {
    if (!next?.videoId || next.videoId === prefetchedNextId) return;
    prefetchedNextId = next.videoId;
    try {
        const params = new URLSearchParams({ title: next.title, artist: next.artist || '', album: '', videoId: next.videoId, prefetch: '1' });
        if (next.duration) params.set('duration', String(Math.round(next.duration / 1000)));
        const res = await fetch(`http://127.0.0.1:8888/lyrics?${params}`).then(r => r.json());
        if (!res?.lyrics || !appConfig.showTranslation) return;
        const parsed = parseLRC(res.lyrics);
        if (parsed.embeddedTranslation || parsed.koreanLyrics) return; // 가사에 번역이 들어 있거나 한국어 가사인 곡
        const lines = parsed.map(l => l.text);
        if (!lines.length) return;
        const tr = await fetchTranslation(lines, next.title, next.artist, true);
        // Gemini 키가 있으면 다음 곡의 Gemini 번역까지 미리 받아 둠 (곡이 시작되면 바로 Gemini 번역)
        if (tr?.refine) await fetchRefinedTranslation(lines, next.title, next.artist, true);
    } catch (e) { /* 미리 준비 실패는 무시 (곡이 시작되면 평소처럼 찾음) */ }
}

// 전체화면 가사 버튼: 가사 창 보이기/숨기기 (모서리가 둥근 사각형 말풍선 안에 가사 줄 모양 아이콘)
const btnLyrics = document.getElementById('btn-lyrics');
if (btnLyrics) {
    btnLyrics.innerHTML = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3h10a4 4 0 0 1 4 4v7a4 4 0 0 1-4 4h-6l-5 3.5V18a4 4 0 0 1-3-3.9V7a4 4 0 0 1 4-4z"/><path d="M8 8.5h8M8 12.5h5"/></svg>`;
    btnLyrics.addEventListener('click', () => {
        appConfig.showLyrics = !appConfig.showLyrics;
        saveSettings();
        lastLyricIdx = -1; // 다시 보일 때 현재 가사로 바로 갱신
    });
}

// ─── 전체화면 소리 조절 버튼: 마우스를 올리면 세로 슬라이더가 열리고, 클릭하면 음소거/해제 ───
// 아이콘 하나에 모든 부분(스피커, 음파 3개, 음소거 X)을 넣어 두고 볼륨에 따라 CSS로 부드럽게 보이기/숨기기
//   음파 3개는 볼륨 1~33 / 34~66 / 67~100 구간에서 각각 볼륨에 비례해 점점 나타남 (--w1~--w3 = 0~1)
const VOLUME_ICON = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M11 5 6 9H3v6h3l5 4V5z"/>
    <path class="vol-wave vol-wave1" d="M14.5 9.5a3.5 3.5 0 0 1 0 5"/>
    <path class="vol-wave vol-wave2" d="M17 7a7 7 0 0 1 0 10"/>
    <path class="vol-wave vol-wave3" d="M19.5 4.5a10.5 10.5 0 0 1 0 15"/>
    <path class="vol-mute" d="m16 9 5 6M21 9l-5 6"/>
</svg>`;
const VOLUME_WAVE_RANGES = [[0, 33], [33, 66], [66, 100]];
const btnVolume = document.getElementById('btn-volume');
const volumePopover = document.getElementById('volume-popover');
const volumeSlider = document.getElementById('volume-slider');
const volumeValue = document.getElementById('volume-value');
let ytVolume = 100;
let ytMuted = false;
let volumeChangedAt = 0;   // 위젯에서 바꾼 직후에는 유튜브 뮤직에서 온 (바꾸기 전) 값으로 되돌리지 않음
let volumeSendTimer = null;
let lastVolumeSentAt = 0;

function renderVolume() {
    const v = ytMuted ? 0 : ytVolume;
    if (btnVolume) {
        if (!btnVolume.querySelector('svg')) btnVolume.innerHTML = VOLUME_ICON;
        btnVolume.dataset.level = v === 0 ? 'mute' : 'on';
        VOLUME_WAVE_RANGES.forEach(([from, to], i) => {
            const amount = Math.max(0, Math.min(1, (v - from) / (to - from)));
            btnVolume.style.setProperty(`--w${i + 1}`, amount.toFixed(2));
        });
    }
    if (volumeSlider) {
        if (Number(volumeSlider.value) !== v) volumeSlider.value = v;
        volumeSlider.style.setProperty('--vol', `${v}%`); // 채워진 부분 표시
    }
    if (volumeValue) volumeValue.textContent = v;
}

// 드래그 중 너무 자주 보내지 않도록 최대 0.08초에 한 번 (마지막 값은 꼭 보냄)
function sendVolume(volume) {
    clearTimeout(volumeSendTimer);
    const post = () => {
        lastVolumeSentAt = Date.now();
        fetch('http://127.0.0.1:8888/volume', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ volume })
        }).catch(() => { });
    };
    const wait = 80 - (Date.now() - lastVolumeSentAt);
    if (wait <= 0) post(); else volumeSendTimer = setTimeout(post, wait);
}

function setVolumeFromWidget(volume) {
    ytVolume = Math.max(0, Math.min(100, Math.round(volume)));
    ytMuted = false;
    volumeChangedAt = Date.now();
    renderVolume();
    sendVolume(ytVolume);
}

// 유튜브 뮤직에서 바꾼 볼륨도 슬라이더에 반영 (syncWithServer에서 호출)
function applyRemoteVolume(track) {
    if (typeof track.volume !== 'number' || Date.now() - volumeChangedAt < 2000) return;
    ytVolume = Math.round(track.volume);
    ytMuted = !!track.muted;
    renderVolume();
}

// 음소거/해제 (해제하면 음소거 전 볼륨으로 돌아감)
function toggleMute() {
    ytMuted = !ytMuted;
    volumeChangedAt = Date.now();
    if (!ytMuted && ytVolume === 0) {
        setVolumeFromWidget(50); // 볼륨 0에서 해제하면 들리도록 50으로 (볼륨을 올리면 유튜브 뮤직도 음소거가 풀림)
        return;
    }
    renderVolume();
    fetch('http://127.0.0.1:8888/mute', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ muted: ytMuted })
    }).catch(() => { });
}

function setVolumePopover(open) {
    volumePopover?.classList.toggle('open', open);
}

if (btnVolume && volumePopover && volumeSlider) {
    renderVolume();
    btnVolume.addEventListener('click', toggleMute);
    // 버튼이나 슬라이더 위에 마우스가 있는 동안 열림 (버튼 → 슬라이더로 옮기는 사이에 닫히지 않게 잠깐 기다림)
    let popoverCloseTimer = null;
    [btnVolume, volumePopover].forEach(el => {
        el.addEventListener('mouseenter', () => { clearTimeout(popoverCloseTimer); setVolumePopover(true); });
        el.addEventListener('mouseleave', () => {
            clearTimeout(popoverCloseTimer);
            popoverCloseTimer = setTimeout(() => setVolumePopover(false), 300);
        });
    });
    volumeSlider.addEventListener('input', () => setVolumeFromWidget(Number(volumeSlider.value)));
    // 버튼이나 슬라이더 위에서 휠로도 조절 (한 칸에 5)
    [btnVolume, volumePopover].forEach(el => el.addEventListener('wheel', (e) => {
        e.preventDefault();
        setVolumeFromWidget((ytMuted ? 0 : ytVolume) + (e.deltaY < 0 ? 5 : -5));
    }, { passive: false }));
}

document.addEventListener('dblclick', (e) => {
    if (document.getElementById('settings-modal')?.classList.contains('show')) return;

    if (e.target.closest('.controls, .setting-item, #lyrics-container, #track-info, #btn-fullscreen, .fs-icon-btn, #volume-popover, #progress-bar')) return;
    toggleFullscreen();
});

// ─── 전체화면: 마우스를 한동안 움직이지 않으면 커서와 가사 버튼을 숨김 (움직이면 다시 표시) ───
const IDLE_HIDE_MS = 3000;
let idleTimer = null;
function wakeFromIdle() {
    document.body.classList.remove('idle');
    clearTimeout(idleTimer);
    // 설정 창을 보는 중에는 커서를 숨기지 않음
    if (isFullscreen) idleTimer = setTimeout(() => { if (!settingsShown()) document.body.classList.add('idle'); }, IDLE_HIDE_MS);
}
['mousemove', 'mousedown', 'wheel'].forEach(type => document.addEventListener(type, wakeFromIdle, { passive: true }));

function toggleFullscreen() {
    isFullscreen = !isFullscreen;
    // 바 모드에서 흘러가던 긴 가사 정리 (전체화면에서는 줄바꿈·글자 크기로 맞춤)
    const curLyricEl = document.getElementById('current-lyric');
    stopBarMarquee(curLyricEl);
    curLyricEl?.style.removeProperty('font-size');
    if (isFullscreen) {
        document.body.classList.add('fullscreen-mode');
        ipcRenderer.send('toggle-fullscreen', true);
    } else {
        document.body.classList.remove('fullscreen-mode');
        ipcRenderer.send('toggle-fullscreen', false);
    }
    wakeFromIdle(); // 전체화면이면 숨김 타이머 시작, 아니면 숨김 해제
    if (!isFullscreen) setVolumePopover(false);
    ArtVideo.update(); // 전체화면을 나가면 영상을 멈추고, 다시 들어오면 이어서 보여 줌
    lastLyricIdx = -1;
    fitTitle(); // 전체화면이면 제목을 한 줄에 맞추고, 아니면 원래 크기로 (창 크기가 바뀐 뒤에는 resize에서 한 번 더)
    refitLyricLines();
}

// 스페이스: 재생/일시정지, ← / →: 5초 이동 (소리를 부드럽게 줄였다가 동작하는 처리는 Tampermonkey 쪽에서)
const SEEK_STEP_MS = 5000;
const isTypingTarget = (target) => !!target.closest?.('input, textarea, select');

document.addEventListener('keydown', (e) => {
    // 설정 창이 열려 있으면 Esc는 설정 창만 닫음 (전체화면은 그대로)
    if (e.key === 'Escape' && settingsShown()) { closeSettingsModal(); return; }
    if (e.key === 'Escape' && isFullscreen) toggleFullscreen();

    if (e.code === 'Space' && !isTypingTarget(e.target)) {
        e.preventDefault(); // 포커스된 버튼이 스페이스로 한 번 더 눌리는 것 방지
        if (!e.repeat) sendControlRequest('play-pause');
        return;
    }

    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !isTypingTarget(e.target) && trackDuration > 0) {
        e.preventDefault();
        const current = isPlaying && lastSyncTime !== null ? localProgress + (performance.now() - lastSyncTime) : localProgress;
        const target = current + (e.key === 'ArrowRight' ? SEEK_STEP_MS : -SEEK_STEP_MS);
        seekTo(Math.max(0, Math.min(trackDuration - 1000, target)));
        return;
    }

    // ↑ / ↓: 가사 싱크 ±50ms (↑ = 가사를 더 일찍, ↓ = 더 늦게. 설정 창 싱크 값과 같은 값)
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.target.closest?.('input, textarea, select')) {
        e.preventDefault();
        appConfig.syncOffset += e.key === 'ArrowUp' ? 50 : -50;
        saveSettings();
        rememberSyncOffset();
        applyConfigToUI();
        showSyncToast();
    }
});

// 스페이스를 뗄 때 포커스된 버튼이 눌리는 것도 막음 (버튼은 스페이스를 뗄 때 클릭됨)
document.addEventListener('keyup', (e) => {
    if (e.code === 'Space' && !isTypingTarget(e.target)) e.preventDefault();
});

let syncToastTimer = null;
// 화면 가운데(전체화면은 아래쪽)에 잠깐 뜨는 안내 문구
function showToast(message, durationMs = 1200) {
    let toast = document.getElementById('sync-toast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'sync-toast';
        document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(syncToastTimer);
    syncToastTimer = setTimeout(() => toast.classList.remove('show'), durationMs);
}

function showSyncToast() {
    const ms = appConfig.syncOffset;
    showToast(`가사 싱크 ${ms > 0 ? '+' : ''}${ms}ms`);
}

// 🚨 곡 정보 상자 높이 실시간 추적 (버튼 겹침 완벽 방지)
function updateTrackHeight() {
    const tiEl = document.getElementById('track-info');
    if (tiEl) document.documentElement.style.setProperty('--ti-h', tiEl.offsetHeight + 'px');
}

const trackInfoObserver = new ResizeObserver(() => updateTrackHeight());
setTimeout(() => {
    const tiEl = document.getElementById('track-info');
    if (tiEl) trackInfoObserver.observe(tiEl);
    updateTrackHeight();
}, 500);

const bodyObserver = new MutationObserver(() => setTimeout(updateTrackHeight, 50));
bodyObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });

// ═════════════════════════════════════════════════════════════
//  🎬 전체화면 앨범 아트 ↔ 영상 전환
//    앨범 아트를 누르면 그 자리에 유튜브 뮤직과 연결된 영상(음원이면 짝 뮤직비디오)을 소리 없이 띄우고,
//    유튜브 뮤직 재생 위치에 맞춰 따라가게 함. 영상을 누르면 다시 앨범 아트
//    영상 페이지는 서버(/art-video)가 제공 (file:// 위젯 화면에서는 유튜브 임베드가 재생되지 않음)
// ═════════════════════════════════════════════════════════════
const ArtVideo = (() => {
    const FRAME_URL = 'http://127.0.0.1:8888/art-video';
    const SYNC_MS = 1000;
    const FADE_OUT_MS = 900;
    const BG_FADE_IN_MS = 950; // 영상 배경이 다 나타나는 시간 (style.css #art-video-bg 전환 0.9초 + 여유)   // 끌 때 영상·배경이 사라지는 시간 (style.css의 전환 시간과 같게). 그 뒤에 영상 페이지를 비움
    let wanted = false;        // 사용자가 영상 보기를 켰는지 (곡이 바뀌어도 유지)
    let linked = null;         // 지금 곡의 영상 정보 { videoId, segments }
    let shownVideoId = null;   // 지금 화면에 재생 중인 영상
    const readyFrames = new Set(); // 영상 페이지를 다 불러온 프레임
    let timer = null;
    let teardownTimer = null;
    let coverTimer = null;
    let pausedMs = null;       // 일시정지 중의 재생 위치 (일시정지 중에는 localProgress가 갱신되지 않음)
    let videoRatio = 16 / 9;   // 영상 원본 비율 (유튜브 프레임 안의 영상 크기로 받음)
    const blocked = new Set(); // 퍼가기 금지 등으로 재생할 수 없는 영상

    // 앨범 아트 자리 영상 (재생 시작·오류·크기를 알려 줌)
    const frame = () => document.getElementById('art-video-frame');
    // 설정 '영상 배경'이 블러일 때만 영상을 캡처해 흐린 배경을 그림 (앨범아트 색이면 물감 배경 그대로)
    const blurBackground = () => appConfig.videoBackground !== 'album';

    // ── 흐린 영상 배경: 재생 중인 영상을 캡처해 그림 ──
    //   같은 영상을 하나 더 재생해 흐리게 깔던 방식은 재생 중인 영상이 2개가 되어, 맥의 Chromium이 화면 갱신을 30fps로 묶었음
    //   (가사 애니메이션 끊김. CSS 흐림·코덱·Chromium 설정으로는 풀리지 않음)
    //   → 메인 프로세스가 화면에서 영상 부분만 캡처해 아주 작게 줄여 줌(main.js capture-art-video).
    //     1초에 약 10번 찍고, 매 프레임 직전 캡처에서 새 캡처로 서서히 섞어 작은 캔버스에 흐리게 그린 뒤 CSS로 늘림
    const CAPTURE_MS = 25;       // 캡처 간격 (찍는 데 걸린 시간을 빼고 다음 캡처를 예약)
    const BLEND_MS = 20;          // 새 캡처로 넘어가는 시간 (캡처 간격보다 조금 짧게 → 다음 캡처가 오기 전에 다 넘어가 튀지 않음)
    const CAPTURE_AFTER_MS = 650; // 영상이 나타난 뒤 첫 캡처까지 (영상이 나타나는 동안 찍으면 앨범 아트가 섞임, style.css 0.6초)
    const BG_CANVAS_W = 128;      // 배경 캔버스 폭 (높이는 창 비율대로). 클수록 덜 흐림 (main.js 캡처 크기와 같게)
    const BG_BLUR_PX = 2;         // 캔버스 안 흐림. 화면에서는 배율만큼 커짐 (128px 캔버스 → 약 12배, 2px ≈ 화면 24px)
    let capturing = false;        // 캡처 반복 중
    let captureTimer = null;
    let blendFrame = null;
    let shownAt = 0;
    let prevShot = null, nextShot = null, nextAt = 0; // 섞는 중인 두 캡처와 새 캡처가 도착한 시각
    const bgCanvas = () => document.getElementById('art-video-bg-canvas');

    function startCapture() {
        if (capturing || !blurBackground()) return;
        capturing = true;
        clearTimeout(captureTimer);
        captureTimer = setTimeout(captureFrame, Math.max(0, CAPTURE_AFTER_MS - (performance.now() - shownAt)));
    }
    function stopCapture() {
        capturing = false;
        clearTimeout(captureTimer);
        captureTimer = null;
        cancelAnimationFrame(blendFrame);
        blendFrame = null;
    }

    async function captureFrame() {
        if (!capturing) return;
        const started = performance.now();
        const body = document.body.classList;
        // 일시정지 중에는 화면이 그대로이므로 다시 찍지 않음 (첫 장은 찍음)
        const skip = body.contains('art-video-bg-ready') && pausedMs !== null;
        if (!skip && body.contains('art-video-on') && blurBackground()) {
            const r = frame().getBoundingClientRect();
            const inset = Math.min(r.width, r.height) * 0.04; // 둥근 모서리·가장자리 제외
            try {
                const url = await ipcRenderer.invoke('capture-art-video', { x: r.left + inset, y: r.top + inset, width: r.width - inset * 2, height: r.height - inset * 2 });
                if (url && capturing) {
                    const img = new Image();
                    img.src = url;
                    await img.decode();
                    if (capturing) addShot(img);
                }
            } catch (e) { }
        }
        if (capturing) captureTimer = setTimeout(captureFrame, Math.max(0, CAPTURE_MS - (performance.now() - started)));
    }

    function addShot(img) {
        prevShot = nextShot || img;
        nextShot = img;
        nextAt = performance.now();
        if (!blendFrame) blendFrame = requestAnimationFrame(drawBackground);
        if (!document.body.classList.contains('art-video-bg-ready')) {
            document.body.classList.add('art-video-bg-ready');
            scheduleCover();
        }
    }

    // 작은 캔버스에 직전 캡처 → 새 캡처를 섞어 흐리게 그림. 섞기가 끝나면 다음 캡처가 올 때까지 쉼
    function drawBackground() {
        blendFrame = null;
        const c = bgCanvas();
        if (!c || !nextShot) return;
        const w = BG_CANVAS_W, h = Math.max(1, Math.round(BG_CANVAS_W * innerHeight / innerWidth));
        if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
        const ctx = c.getContext('2d');
        const k = Math.min(1, (performance.now() - nextAt) / BLEND_MS);
        // 작은 캔버스 안에서 흐리게 → 화면 크기로 늘리면 크게 흐린 것처럼 보임. 글자가 흰색이므로 어둡게
        ctx.filter = `blur(${BG_BLUR_PX}px) saturate(1.3) brightness(0.6)`;
        ctx.globalAlpha = 1;
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, w, h);
        const draw = (img, alpha) => {
            // 화면을 덮도록(cover) + 흐린 가장자리가 캔버스 밖으로 나가게 조금 더 크게
            const scale = Math.max(w / img.width, h / img.height) * 1.25;
            const dw = img.width * scale, dh = img.height * scale;
            ctx.globalAlpha = alpha;
            ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
        };
        draw(prevShot, 1);
        if (k > 0) draw(nextShot, k);
        if (k < 1 && capturing) blendFrame = requestAnimationFrame(drawBackground);
    }

    // 흐린 배경을 비움
    function clearBackground() {
        stopCapture();
        prevShot = nextShot = null;
        document.body.classList.remove('art-video-bg-ready');
        const c = bgCanvas();
        c?.getContext('2d').clearRect(0, 0, c.width, c.height);
    }
    const active = () => wanted && isFullscreen && !!linked && !blocked.has(linked.videoId);

    // 곡 시간 → 영상 시간 (음원과 뮤직비디오는 전주·간주 길이가 달라 구간 대응표로 변환)
    function toVideoMs(ms) {
        const segs = linked?.segments || [];
        if (segs.length === 0) return ms;
        let seg = segs.find(([from, , len]) => ms >= from && ms < from + len);
        if (!seg) seg = [...segs].reverse().find(([from]) => ms >= from) || segs[0];
        return Math.max(0, seg[1] + (ms - seg[0]));
    }

    function currentMs() {
        if (pausedMs !== null) return pausedMs;
        if (isPlaying && lastSyncTime !== null) return localProgress + (performance.now() - lastSyncTime);
        return localProgress;
    }

    function send() {
        if (!active()) return;
        // 0.6초 넘게 어긋나면 0.1초 앞으로 맞춤 (맞춘 뒤 1.5초 동안은 다시 맞추지 않음)
        const msg = { type: 'sync', videoId: linked.videoId, time: toVideoMs(currentMs()) / 1000, playing: pausedMs === null && isPlaying, tolerance: 0.6, lead: 0.1, minSeekGap: 1.5 };
        if (readyFrames.has(frame())) frame().contentWindow?.postMessage(msg, '*');
    }

    // 영상 원본 비율 → 영상 상자(style.css --video-ratio)에 반영 (검은 띠 없이)
    function setRatio(width, height) {
        const ratio = width / height;
        if (!Number.isFinite(ratio) || ratio <= 0 || Math.abs(ratio - videoRatio) < 0.01) return;
        videoRatio = ratio;
        document.documentElement.style.setProperty('--video-ratio', ratio.toFixed(4));
    }

    // 영상 보이기/숨기기. 영상 배경이 다 나타나면 art-video-bg-covered 표시 → 그 아래 물감 배경(AmbientPaint)이 그리기를 멈춤
    //   (가려져서 보이지 않는 애니메이션에 쓰던 CPU·GPU를 아낌. 영상을 끄면 바로 표시를 지워 물감 배경이 다시 그려진 상태로 드러남)
    // 흐린 영상 배경이 화면을 다 덮었음을 표시 (블러 배경일 때만. 앨범아트 색 배경이면 물감 배경이 보이므로 계속 그림)
    //   영상이 보이고(art-video-on) 첫 캡처를 그린(art-video-bg-ready) 뒤, 배경이 다 나타나는 시간만큼 지나서
    function markCovered() {
        const body = document.body.classList;
        if (body.contains('art-video-on') && body.contains('art-video-bg-ready') && blurBackground()) body.add('art-video-bg-covered');
    }
    function scheduleCover() {
        clearTimeout(coverTimer);
        coverTimer = setTimeout(markCovered, BG_FADE_IN_MS);
    }

    function setShown(shown) {
        const body = document.body.classList;
        if (shown === body.contains('art-video-on')) return;
        body.toggle('art-video-on', shown);
        clearTimeout(coverTimer);
        if (shown) {
            shownAt = performance.now();
            scheduleCover();
            startCapture();
        } else {
            body.remove('art-video-bg-covered');
            stopCapture();
        }
    }

    // 영상 페이지를 비우고 영상 상자를 화면에서 뺌 (영상 다운로드 중지)
    function teardown() {
        clearTimeout(teardownTimer);
        teardownTimer = null;
        document.body.classList.remove('art-video-loading');
        const f = frame();
        if (f.src && f.src !== 'about:blank') { f.src = 'about:blank'; readyFrames.delete(f); }
        clearBackground();
        shownVideoId = null;
    }

    function update() {
        const on = active();
        if (!on || shownVideoId !== linked?.videoId) setShown(false);
        if (on) {
            // 사라지는 중에 다시 켜면 그대로 이어서 보여 줌 (영상 페이지가 남아 있고 같은 영상이면 바로 드러냄)
            clearTimeout(teardownTimer);
            teardownTimer = null;
            // 영상 상자를 먼저 보이게 한 뒤 영상 페이지를 불러옴 (숨긴 상태로 불러오면 유튜브 플레이어가 그려지지 않음)
            document.body.classList.add('art-video-loading');
            if (shownVideoId && shownVideoId === linked.videoId) setShown(true);
            // 영상 페이지는 처음 켤 때만 불러옴 (곡이 바뀌면 같은 페이지에서 영상만 바꿈)
            const f = frame();
            if (!f.src.startsWith(FRAME_URL)) { readyFrames.delete(f); f.src = FRAME_URL; }
            if (!timer) timer = setInterval(send, SYNC_MS);
            send();
        } else {
            clearInterval(timer);
            timer = null;
            // 전체화면을 나가면 바로 정리, 영상만 끄면 영상·배경이 서서히 사라진 뒤 정리
            if (!isFullscreen) teardown();
            else if (document.body.classList.contains('art-video-loading') && !teardownTimer) teardownTimer = setTimeout(teardown, FADE_OUT_MS);
        }
    }

    function init() {
        const f = frame();
        f.addEventListener('load', () => { if (f.src.startsWith(FRAME_URL)) readyFrames.add(f); else readyFrames.delete(f); send(); });
        document.getElementById('album-art').addEventListener('click', () => {
            if (!isFullscreen) return;
            if (!linked) return showToast('이 곡은 연결된 영상이 없어요', 1800);
            if (blocked.has(linked.videoId)) return showToast('이 영상은 앱에서 재생할 수 없어요', 2000);
            wanted = true;
            update();
        });
        document.getElementById('art-video-shield').addEventListener('click', () => { wanted = false; update(); });
        window.addEventListener('message', (e) => {
            if (!e.data?.artVideo || e.source !== frame().contentWindow) return;
            if (e.data.artVideo === 'size') return setRatio(e.data.width, e.data.height);
            if (e.data.artVideo === 'playing' && e.data.videoId === linked?.videoId && active()) {
                shownVideoId = e.data.videoId;
                setShown(true);
            } else if (e.data.artVideo === 'error' && e.data.videoId) {
                blocked.add(e.data.videoId);
                if (e.data.videoId === linked?.videoId) {
                    showToast('이 영상은 앱에서 재생할 수 없어요', 2000);
                    update();
                }
            }
        });
    }

    // 서버 폴링마다 지금 곡의 영상 정보를 받음
    function setTrack(track) {
        const next = track?.linkedVideo?.videoId ? track.linkedVideo : null;
        pausedMs = track?.playing ? null : (track?.progress || 0);
        const changed = next?.videoId !== linked?.videoId;
        linked = next;
        if (changed || wanted) update();
    }

    // 설정에서 '영상 배경'을 바꿨을 때: 영상을 보는 중이면 배경을 겹쳐 바꿈
    //   블러 → 앨범아트 색: 흐린 배경이 서서히 사라진 뒤 비움 (물감 배경은 바로 다시 그림)
    //   앨범아트 색 → 블러: 캡처를 시작해 서서히 나타냄 (다 덮은 뒤 물감 배경을 멈춤)
    function applyBackgroundSetting() {
        clearTimeout(coverTimer);
        if (!blurBackground()) {
            stopCapture();
            document.body.classList.remove('art-video-bg-covered');
            setTimeout(() => { if (!blurBackground()) clearBackground(); }, FADE_OUT_MS);
        } else {
            scheduleCover(); // 흐린 배경이 아직 남아 있으면(바로 되돌린 경우) 다시 덮음 표시
            if (document.body.classList.contains('art-video-on')) startCapture();
        }
        update();
    }

    return { init, setTrack, update, applyBackgroundSetting };
})();
ArtVideo.init();

// ═════════════════════════════════════════════════════════════
//  6. 🔄 서버 폴링 & 앨범 아트 추출 & 진행바
// ═════════════════════════════════════════════════════════════
async function syncWithServer() {
    try {
        const track = await fetch('http://127.0.0.1:8888/current-track').then(r => r.json());
        const fetchedAt = performance.now();
        applyRemoteVolume(track);
        // 다음 곡이 지금 곡과 같은 영상으로 잡힌 경우는 건너뜀 (같은 곡을 두 번 검색하지 않게)
        // 지금 곡 가사 찾기가 끝난 뒤에만 (지금 곡 번역보다 다음 곡이 먼저 서버에 들어가지 않게)
        if (track.next && track.next.videoId !== track.videoId && track.playing && track.progress > PREFETCH_AFTER_MS
            && sameSongTitle(lyricsSettledTitle, track.title)) prefetchNextTrack(track.next);

        // 진행 시간은 측정 시점 기준이므로, 그 뒤로 흐른 시간(전송·폴링 지연)만큼 보정
        if (track.playing && track.sampledAt) {
            const age = Date.now() - track.sampledAt;
            if (age > 0 && age < 5000) track.progress += age;
        }
        // 가사 클릭으로 이동한 직후, 이동 전에 측정된 위치가 오면 가사가 되돌아가므로 위젯이 계산한 위치를 유지
        if (track.sampledAt && track.sampledAt < lastSeekAt && lastSyncTime !== null) {
            track.progress = localProgress + (fetchedAt - lastSyncTime);
        }

        // 전체화면 앨범 아트 자리 영상: 지금 곡의 영상 정보 전달 (일시정지 중에도)
        ArtVideo.setTrack(track);

        // 1. 재생 상태 확인 및 이퀄라이저 제어
        if (!track.playing) {
            isPlaying = false;
            reportPlaybackState(false);
            lastSyncTime = null;
            stopEQ();
            document.getElementById('btn-play-pause').textContent = '▶';
            const lpPlayBtn = document.getElementById('lp-btn-play');
            if (lpPlayBtn) lpPlayBtn.textContent = '▶';
            document.getElementById('vinyl-record')?.classList.remove('playing');

            if (!isPausedDisplayed) {
                isPausedDisplayed = true;
                updateLyrics('', '⏸', '');
            }
            return;
        }

        // 🚨 이퀄라이저 생존 정밀 확인: 단순히 변수 유무가 아니라 실제 연결 상태(OPEN)까지 체크
        if (!wsClient || wsClient.readyState !== WebSocket.OPEN) startEQ();

        document.getElementById('btn-play-pause').textContent = '⏸';
        const lpPlayBtn = document.getElementById('lp-btn-play');
        if (lpPlayBtn) lpPlayBtn.textContent = '⏸';
        document.getElementById('vinyl-record')?.classList.add('playing');
        isPausedDisplayed = false;

        const isSongChanged = !sameSongTitle(track.title, lastTitle);
        const isArtistChanged = track.artist !== lastArtist;
        // 같은 곡인데 제목에 "(feat. ~)"가 늦게 붙은 경우: 가사는 그대로 두고 보이는 제목만 바꿈
        if (!isSongChanged && track.title && track.title !== shownTitle && sameSongTitle(shownTitle, track.title)) {
            shownTitle = track.title;
            setTitleText(displayTitle(track.title), track.artist, true); // 같은 곡: 원곡 가수 유지
            const lpTitleEl = document.getElementById('lp-widget-title');
            if (lpTitleEl) lpTitleEl.textContent = displayTitle(track.title);
        }

        // 2. 곡 변경 처리 및 UI 초기화
        if (track.title && track.title !== 'YouTube Music' && (isSongChanged || isArtistChanged)) {
            // 다이내믹 UI 컬러 초기화 (하얀색 튐 방지 및 기본 다크모드)
            document.documentElement.style.setProperty('--bg-color', '#1a1a1a');
            document.documentElement.style.setProperty('--theme-color', '#ffffff');
            document.documentElement.style.setProperty('--ui-primary', '#ffffff');
            document.documentElement.style.setProperty('--ui-secondary', 'rgba(255, 255, 255, 0.6)');
            document.documentElement.style.setProperty('--ui-lyric-dim', 'rgba(255, 255, 255, 0.25)');
            document.documentElement.style.setProperty('--ui-glow', 'rgba(255, 255, 255, 0.8)');
            document.documentElement.style.setProperty('--ui-glow-dim', 'rgba(255, 255, 255, 0.5)');
            document.documentElement.style.setProperty('--ui-bg', 'rgba(255, 255, 255, 0.15)');
            document.documentElement.style.setProperty('--ui-surface', 'rgba(36, 36, 36, 0.5)');
            document.documentElement.style.setProperty('--ui-surface-hover', 'rgba(255, 255, 255, 0.1)');
            document.documentElement.style.setProperty('--ui-surface-active', 'rgba(255, 255, 255, 0.18)');

            if (!isSongChanged && isArtistChanged && currentLyrics.length > 0) {
                lastArtist = track.artist;
                document.getElementById('artist').textContent = track.artist;
                const lpArtist = document.getElementById('lp-widget-artist');
                if (lpArtist) lpArtist.textContent = track.artist;
            } else {
                if (isSongChanged) localProgress = track.progress > 5000 ? 0 : track.progress;
                // 싱크 조절은 곡마다 다르므로 곡이 바뀌면 0으로 초기화 (그 곡에 저장해 둔 싱크가 있으면 가사를 받은 뒤 적용)
                if (isSongChanged && appConfig.syncOffset !== 0) {
                    appConfig.syncOffset = 0;
                    saveSettings();
                    applyConfigToUI();
                }
                lastTitle = track.title;
                lastArtist = track.artist;
                lastLyricIdx = -1;
                currentLyrics = [];

                const trackInfo = document.getElementById('track-info');
                const lyricsContainer = document.getElementById('lyrics-container');
                const lpTextInfo = document.querySelector('.lp-text-info');

                if (trackInfo && lyricsContainer) { trackInfo.classList.add('fade'); lyricsContainer.classList.add('fade'); }
                if (lpTextInfo) lpTextInfo.classList.add('fade');

                await new Promise(r => setTimeout(r, 400));

                shownTitle = track.title;
                setTitleText(displayTitle(track.title), track.artist, false, track.title);
                document.getElementById('artist').textContent = track.artist || 'Unknown Artist';
                const lpTitle = document.getElementById('lp-widget-title');
                const lpArtist = document.getElementById('lp-widget-artist');
                if (lpTitle) lpTitle.textContent = displayTitle(track.title);
                if (lpArtist) lpArtist.textContent = track.artist || 'Unknown Artist';

                if (trackInfo && lyricsContainer) { trackInfo.classList.remove('fade'); lyricsContainer.classList.remove('fade'); }
                if (lpTextInfo) lpTextInfo.classList.remove('fade');

                // 🚨 영상 ID 확보 (서버가 영어 제목/가수 조회에 사용)
                let vid = track.videoId || null;
                if (!vid && track.albumArt && track.albumArt.includes('i.ytimg.com')) {
                    vid = track.albumArt.match(/\/vi\/([^\/]+)\//)?.[1];
                }

                // 확보한 영상 ID를 함께 넘겨서 가사 요청
                fetchLyrics(track.title, track.artist, track.album, vid);
            }
        } else {
            if (track.progress < localProgress - 2000) lastLyricIdx = -1;
            localProgress = track.progress;
        }

        // 곡 전환 시 페이드(400ms) 대기 시간이 진행 시간에 누락되지 않도록 응답 받은 시점을 기준으로 사용
        lastSyncTime = fetchedAt;
        isPlaying = true;
        reportPlaybackState(true);
        trackDuration = track.duration;

        // 3. 앨범 아트 다중 화질 추적 및 타임아웃 최적화
        const albumArtEl = document.getElementById('album-art');
        const lpCover = document.getElementById('lp-widget-cover');
        let originalArt = track.albumArt;
        let tryUrls = [];

        if (originalArt) {
            if (originalArt.includes('i.ytimg.com')) {
                const vid = originalArt.match(/\/vi\/([^\/]+)\//)?.[1];
                if (vid) {
                    tryUrls.push(`https://i.ytimg.com/vi/${vid}/maxresdefault.jpg`);
                    tryUrls.push(`https://i.ytimg.com/vi/${vid}/sddefault.jpg`);
                }
            } else {
                tryUrls.push(originalArt.replace(/([=-])w\d+-h\d+/, '$1w1024-h1024'));
                tryUrls.push(originalArt.replace(/([=-])w\d+-h\d+/, '$1w544-h544'));
            }
            tryUrls.push(originalArt);
        }

        if (originalArt && albumArtEl) {
            if (albumArtEl.getAttribute('data-src') !== originalArt) {

                albumArtEl.setAttribute('data-src', originalArt);
                albumArtEl.classList.remove('visible');
                if (lpCover) lpCover.classList.add('fade');

                const loadNextImage = (index) => {
                    if (index >= tryUrls.length) return;
                    const tempImg = new Image();
                    tempImg.crossOrigin = 'Anonymous';

                    const timeoutId = setTimeout(() => {
                        tempImg.src = "";
                        loadNextImage(index + 1);
                    }, 2500);

                    tempImg.onload = () => {
                        clearTimeout(timeoutId);
                        // 고화질 썸네일(maxresdefault)이 없는 영상은 유튜브가 404와 함께 회색 "…" 대체 이미지(120×90)를 보내는데,
                        // 브라우저는 이것도 불러오기 성공으로 처리함 → 이 크기면 대체 이미지로 보고 다음 후보로 넘어감
                        if (tempImg.naturalWidth <= 120 && index < tryUrls.length - 1) {
                            loadNextImage(index + 1);
                            return;
                        }
                        // 유튜브 영상 썸네일(16:9)이 정사각형으로 잘리지 않도록 원본 비율 전달 (세로로 긴 이미지는 정사각형 처리)
                        const ratio = tempImg.naturalWidth / tempImg.naturalHeight;
                        albumArtEl.style.setProperty('--art-ratio', ratio > 1 ? ratio : 1);
                        albumArtEl.crossOrigin = 'Anonymous';
                        albumArtEl.src = tryUrls[index];
                        albumArtEl.classList.add('visible');

                        setTimeout(() => { try { applyGradient(albumArtEl); } catch (e) { } }, 50);

                        if (lpCover) {
                            lpCover.crossOrigin = 'Anonymous';
                            lpCover.src = tryUrls[index];
                            lpCover.classList.remove('fade');
                        }
                    };

                    tempImg.onerror = () => {
                        clearTimeout(timeoutId);
                        loadNextImage(index + 1);
                    };
                    tempImg.src = tryUrls[index];
                };
                loadNextImage(0);

            } else if (isSongChanged || isArtistChanged) {
                setTimeout(() => {
                    try { applyGradient(albumArtEl); } catch (e) { }
                }, 50);
            }
        }

        // 마지막으로 이퀄라이저 실행 재확인
        if (!wsClient || wsClient.readyState !== WebSocket.OPEN) startEQ();

    } catch (e) {
        console.error('동기화 실패:', e);
        // 에러 발생 시 세션 재연결 시도
        if (!wsClient || wsClient.readyState !== WebSocket.OPEN) startEQ();
    }
}

// 가사 전환 페이드(250ms)가 끝날 때 가사가 정확히 보이도록 살짝 앞당김
const LYRIC_LEAD_MS = 300;

// ─── 전체화면 가사 클릭 → 그 가사 위치로 이동 ───
// 줄 순서: [앞앞, 앞, 현재, 다음, 다음다음] → 현재 가사 기준 -2 ~ +2
let shownLyricIdx = -1;
let lastSeekAt = 0; // 이동 요청 시각 (이보다 먼저 측정된 재생 위치는 이동 전 값이므로 무시)
const LYRIC_SLOT_OFFSETS = { 'prev2-lyric': -2, 'prev-lyric': -1, 'current-lyric': 0, 'next-lyric': 1, 'next2-lyric': 2 };

function seekTo(ms) {
    ms = Math.max(0, Math.round(ms));
    lastSeekAt = Date.now();
    // 응답을 기다리지 않고 화면부터 바로 이동
    localProgress = ms;
    lastSyncTime = performance.now();
    setProgressFill(trackDuration ? ms / trackDuration : 0);
    // 일시정지 중에도 가사 표시가 바로 이동하도록 직접 갱신
    const { prev2, prev, current, next, next2, idx } = getLyricContext(ms + LYRIC_LEAD_MS + appConfig.syncOffset);
    lastLyricIdx = idx; shownLyricIdx = idx;
    updateLyrics(prev, current, next, prev2, next2);
    fetch('http://127.0.0.1:8888/seek', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ms })
    }).catch(() => { });
}

// ─── 진행 바 클릭/드래그 → 해당 시각으로 이동 ───
// 마우스를 올리면 이동할 시각(예: 1:23)을 말풍선으로 보여주고, 드래그 중에는 진행 바가 커서를 따라감 (놓을 때 이동)
let isScrubbing = false;

function formatTime(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function setProgressFill(ratio) {
    const percent = `${Math.max(0, Math.min(1, ratio)) * 100}%`;
    const fill = document.getElementById('progress-fill');
    const lpFill = document.getElementById('lp-progress-fill');
    if (fill) fill.style.width = percent;
    if (lpFill) lpFill.style.width = percent;
}

const seekTooltip = document.createElement('div');
seekTooltip.id = 'seek-tooltip';
document.body.appendChild(seekTooltip);

function attachProgressSeek(barEl) {
    if (!barEl) return;
    const ratioAt = (e) => {
        const rect = barEl.getBoundingClientRect();
        return rect.width ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0;
    };
    const showTooltip = (e, ratio) => {
        if (!trackDuration) return;
        seekTooltip.textContent = formatTime(ratio * trackDuration);
        seekTooltip.classList.add('show');
        const rect = barEl.getBoundingClientRect();
        const w = seekTooltip.offsetWidth, h = seekTooltip.offsetHeight;
        // 창 밖으로 잘리지 않게 위치 제한 (바 모드는 창 높이가 44px이라 막대 바로 위에 붙임)
        seekTooltip.style.left = `${Math.max(4, Math.min(window.innerWidth - w - 4, e.clientX - w / 2))}px`;
        seekTooltip.style.top = `${Math.max(2, rect.top - h - 8)}px`;
    };
    const hideTooltip = () => seekTooltip.classList.remove('show');

    barEl.addEventListener('pointerdown', (e) => {
        if (!trackDuration || e.button !== 0) return;
        e.preventDefault();
        isScrubbing = true;
        barEl.classList.add('scrubbing');
        barEl.setPointerCapture(e.pointerId);
        const ratio = ratioAt(e);
        setProgressFill(ratio);
        showTooltip(e, ratio);
    });
    barEl.addEventListener('pointermove', (e) => {
        const ratio = ratioAt(e);
        if (isScrubbing) setProgressFill(ratio);
        showTooltip(e, ratio);
    });
    const finish = (e, commit) => {
        if (!isScrubbing) return;
        isScrubbing = false;
        barEl.classList.remove('scrubbing');
        if (barEl.hasPointerCapture(e.pointerId)) barEl.releasePointerCapture(e.pointerId);
        if (commit) seekTo(ratioAt(e) * trackDuration);
        if (!barEl.matches(':hover')) hideTooltip();
    };
    barEl.addEventListener('pointerup', (e) => finish(e, true));
    barEl.addEventListener('pointercancel', (e) => finish(e, false));
    barEl.addEventListener('pointerleave', () => { if (!isScrubbing) hideTooltip(); });
}

attachProgressSeek(document.getElementById('progress-bar'));
attachProgressSeek(document.querySelector('.lp-progress-container'));

Object.entries(LYRIC_SLOT_OFFSETS).forEach(([id, offset]) => {
    document.getElementById(id)?.addEventListener('click', () => {
        if (!document.body.classList.contains('fullscreen-mode') || currentLyrics.length === 0) return;
        // 전주(♪) 표시 중에는 다음 줄이 첫 가사
        const base = shownLyricIdx === LYRIC_INTRO_IDX ? -1 : shownLyricIdx;
        const lyric = currentLyrics[base + offset];
        if (!lyric) return;
        // 가사가 현재 줄이 되는 시점(재생 위치 + 싱크 조절 ≥ 가사 시각)에 맞춰, 싱크 조절값만큼 보정한 위치로 이동
        seekTo(lyric.time - appConfig.syncOffset);
    });
});

function tickProgress() {
    if (!isPlaying || lastSyncTime === null || !trackDuration || trackDuration <= 0) {
        requestAnimationFrame(tickProgress); return;
    }
    const now = performance.now();
    const progress = Math.min(localProgress + (now - lastSyncTime), trackDuration);
    let percent = Math.max(0, Math.min(100, (progress / trackDuration) * 100));
    if (isNaN(percent) || !isFinite(percent)) percent = 0;

    if (!isScrubbing) setProgressFill(percent / 100);

    if (currentLyrics.length > 0 && (now - lastLyricCheckTime > 100)) {
        lastLyricCheckTime = now;
        const { prev2, prev, current, next, next2, idx } = getLyricContext(progress + LYRIC_LEAD_MS + appConfig.syncOffset);
        if (idx !== lastLyricIdx) { lastLyricIdx = idx; shownLyricIdx = idx; updateLyrics(prev, current, next, prev2, next2); }
    }
    requestAnimationFrame(tickProgress);
}

// ═════════════════════════════════════════════════════════════
//  7. 🎛️ 미디어 컨트롤 및 이퀄라이저 (스프링 물리)
// ═════════════════════════════════════════════════════════════
async function sendControlRequest(command) {
    if (command === 'play-pause') {
        const wasPlaying = isPlaying;
        isPlaying = !wasPlaying;
        document.getElementById('btn-play-pause').textContent = isPlaying ? '⏸' : '▶';
        await fetch('http://127.0.0.1:8888/play-pause', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ playing: wasPlaying })
        });
    } else {
        lastTitle = ''; shownTitle = ''; lastLyricIdx = -1; currentLyrics = []; updateLyrics('', '🎵', '');
        await fetch(`http://127.0.0.1:8888/${command}`, { method: 'POST' });
    }
    setTimeout(syncWithServer, 500);
}

document.getElementById('btn-play-pause')?.addEventListener('click', () => sendControlRequest('play-pause'));
document.getElementById('lp-btn-play')?.addEventListener('click', () => sendControlRequest('play-pause'));
document.getElementById('btn-prev')?.addEventListener('click', () => sendControlRequest('previous'));
document.getElementById('lp-btn-prev')?.addEventListener('click', () => sendControlRequest('previous'));
document.getElementById('btn-next')?.addEventListener('click', () => sendControlRequest('next'));
document.getElementById('lp-btn-next')?.addEventListener('click', () => sendControlRequest('next'));

let wsClient = null;
let visualizerMode = 'BARS';
let eqAnimationFrameId = null;

document.getElementById('equalizer')?.addEventListener('click', () => { visualizerMode = visualizerMode === 'BARS' ? 'WAVE' : 'BARS'; });

// 이퀄라이저 시작 함수 수정
function startEQ() {
    // 이미 연결이 열려있는 상태라면 중복 생성 방지
    if (wsClient && wsClient.readyState === WebSocket.OPEN) return;

    // 비정상적인 기존 연결이 남아있다면 정리
    if (wsClient) stopEQ();

    try {
        wsClient = new WebSocket('ws://127.0.0.1:8889'); //

        wsClient.onopen = () => {
            console.log("EQ 소켓 연결 성공");
            wsClient.send(JSON.stringify({ type: 'register_renderer' }));
        };

        const bars = document.querySelectorAll('#equalizer .bar');
        let currentValues = new Array(10).fill(0);
        let latestEqData = new Array(10).fill(0);
        // 받은 값의 분석 범위(dB). 스크립트 9.5부터 함께 보냄. 없으면 예전 범위(-85 ~ -15dB)
        let latestEqRange = [-85, -15];
        let currentRenderMode = '';
        let lastFrameTime = 0;

        // 🎵 iOS Dynamic Island 이퀄라이저 스타일: 목표 높이를 넘지 않고(출렁임 없이) 부드럽게 따라감.
        //    올라갈 때는 빠르게, 내려올 때는 천천히 (시간 상수 ms, 화면 주사율과 관계없이 같은 속도)
        const ATTACK_MS = 45;
        const RELEASE_MS = 110;
        // 막대 높이(px): 소리가 없을 때는 막대 폭만 한 둥근 점, 최대는 바 높이(44px) 안에 들어가도록
        const BAR_MIN_PX = 3.5;
        const BAR_BASE_PX = 16;
        // 막대 최대 높이 (기본 16px의 배수, 바 높이 44px 안에 들어가도록)
        const EQ_MAX_SCALE = 2.0;
        const BAR_MAX_PX = BAR_BASE_PX * EQ_MAX_SCALE;

        // 🎵 iPhone 다이나믹 아일랜드처럼 막대 10개를 모두 같은 방식으로 그림:
        //   곡마다, 그리고 주파수마다 소리 크기가 크게 달라서(저음은 늘 크고 하이햇은 작음) 크기 그대로 그리면 한쪽만 움직임
        //   → 막대마다 최근 평균과 흔들림 폭(표준편차)을 재고, 평균에서 튄 정도를 그 막대의 흔들림 폭 기준으로 보여 줌
        //     킥·하이햇처럼 칠 때만 튀고 사이에는 내려감. 저음과 고음이 똑같은 기준으로 움직임
        //   (예전에는 저음 4개만 이렇게 하고 고음 6개는 다른 계산이라 저음만 크게 움직였고, 고음은 1~4.5kHz만 봤음)
        //   실제 곡(Grand Escape, Thunder, Way Back Home)으로 맞춤: 막대마다 평균 높이 약 14px, 꼭대기에 붙는 시간 15% 이하
        const ADAPT_STAT_MS = 1500; // 평균·흔들림 폭을 재는 시간
        const ADAPT_REST = 0.25;    // 평균일 때의 높이 비율
        const ADAPT_Z_GAIN = 0.55;  // 흔들림 폭 1배만큼 튀면 높이 비율을 이만큼 올림
        const ADAPT_SD_FLOOR = 3;   // 흔들림이 거의 없을 때 작은 차이가 과하게 커지지 않게
        const ADAPT_QUIET = 40;     // 이보다 작은 소리는 낮게 (조용한 구간, 그 범위에 소리가 거의 없을 때)
        const adaptMean = new Array(10).fill(null);
        const adaptVar = new Array(10).fill(0);
        // 꼭대기 부드럽게 (1.4.2에서 막대가 꼭대기에 붙는 시간이 약 10%로 너무 잦았음):
        //   높이 비율이 이 값을 넘으면 꼭대기로 갈수록 점점 덜 올라감 (딱 잘리지 않고 천천히 다가감)
        const ADAPT_KNEE = 0.7;
        //   실제 곡 비교: 꼭대기에 붙는 시간 8~11% → 0.7~2.4% (움직임의 빠르기는 그대로)
        const softTop = x => x <= ADAPT_KNEE ? x : ADAPT_KNEE + (1 - ADAPT_KNEE) * (1 - Math.exp(-(x - ADAPT_KNEE) / (1 - ADAPT_KNEE)));
        function renderVisualizer() {
            if (!isPlaying) {
                latestEqData = new Array(10).fill(0);
            }

            let isAnimating = false;

            if (currentRenderMode !== visualizerMode) {
                currentRenderMode = visualizerMode;
                bars.forEach(bar => {
                    // 🚨 핵심: 자바스크립트 제어 시 CSS transition과의 충돌 방지
                    bar.style.transition = 'background 0.5s ease, box-shadow 0.5s ease';
                    if (visualizerMode === 'BARS') {
                        // 크기는 매 프레임 높이로 조절 (scaleY로 늘리면 둥근 끝도 같이 늘어나 찌그러짐)
                        bar.style.transform = 'none';
                        bar.style.borderRadius = '';
                    } else {
                        bar.style.height = '3.5px';
                        bar.style.borderRadius = '50%';
                    }
                });
            }

            const now = performance.now();
            const dt = lastFrameTime ? Math.min(now - lastFrameTime, 100) : 16;
            lastFrameTime = now;

            bars.forEach((bar, index) => {
                // Tampermonkey가 분석 범위를 15dB 올려 보내므로 그만큼 더해 원래 높이로 복원 (255를 넘는 값 = 예전엔 최대치에 붙던 큰 소리)
                // 받은 값(0~255)을 데시벨로 되돌린 뒤 원래 기준(-100 ~ -30dB)의 값으로 → 스크립트의 분석 범위가 달라도 같은 높이
                //   (예전 범위 -85 ~ -15dB에서는 raw + 15dB만큼(약 55)과 같음. 255를 넘는 값 = 큰 소리)
                const raw = latestEqData[index] || 0;
                const [minDb, maxDb] = latestEqRange;
                const db = minDb + (raw / 255) * (maxDb - minDb);
                let targetValue = (raw > 0 ? (db + 100) / 70 * 255 : 0) * 0.5;
                const diff = targetValue - currentValues[index];
                const tau = diff > 0 ? ATTACK_MS : RELEASE_MS;
                currentValues[index] += diff * (1 - Math.exp(-dt / tau));

                if (Math.abs(diff) < 0.1) {
                    currentValues[index] = targetValue;
                } else {
                    isAnimating = true;
                }

                const smoothed = Math.max(0, currentValues[index]);
                if (visualizerMode === 'BARS') {
                    const k = 1 - Math.exp(-dt / ADAPT_STAT_MS);
                    if (adaptMean[index] === null || smoothed === 0) { adaptMean[index] = smoothed; adaptVar[index] = 0; }
                    adaptMean[index] += (smoothed - adaptMean[index]) * k;
                    adaptVar[index] += ((smoothed - adaptMean[index]) ** 2 - adaptVar[index]) * k;
                    const z = (smoothed - adaptMean[index]) / Math.max(ADAPT_SD_FLOOR, Math.sqrt(adaptVar[index]));
                    const level = Math.min(1, softTop(Math.max(0, (ADAPT_REST + z * ADAPT_Z_GAIN) * Math.min(1, smoothed / ADAPT_QUIET))));
                    bar.style.height = `${(BAR_MIN_PX + level * (BAR_MAX_PX - BAR_MIN_PX)).toFixed(1)}px`;
                } else {
                    let totalVolume = currentValues.reduce((a, b) => a + b, 0);
                    bar.style.transform = `scaleY(1) translateY(${Math.sin((Date.now() / 150) + index) * ((totalVolume / 10 / 25) + 2)}px)`;
                }
            });

            if (isPlaying || isAnimating) {
                eqAnimationFrameId = requestAnimationFrame(renderVisualizer);
            } else {
                eqAnimationFrameId = null;
            }
        }

        wsClient.onmessage = (event) => {
            const msg = JSON.parse(event.data);
            if (msg.type === 'eq_data') {
                latestEqData = msg.data;
                if (Array.isArray(msg.db) && msg.db.length === 2) latestEqRange = msg.db;
                if (!eqAnimationFrameId) {
                    eqAnimationFrameId = requestAnimationFrame(renderVisualizer);
                }
            }
        };

        wsClient.onerror = () => stopEQ();
        wsClient.onclose = () => stopEQ();

    } catch (e) {
        console.error("EQ 시작 실패:", e);
        stopEQ();
    }
}

// 이퀄라이저 중단 함수 수정
function stopEQ() {
    if (wsClient) {
        wsClient.onopen = null;
        wsClient.onmessage = null;
        wsClient.onerror = null;
        wsClient.onclose = null;
        if (wsClient.readyState === WebSocket.OPEN) {
            wsClient.close();
        }
        wsClient = null;
    }
    if (eqAnimationFrameId) {
        cancelAnimationFrame(eqAnimationFrameId);
        eqAnimationFrameId = null;
    }

    document.querySelectorAll('#equalizer .bar').forEach(bar => {
        // 중단 시에만 다시 transition을 적용하여 부드럽게 복구
        bar.style.transition = 'height 0.12s ease, transform 0.12s ease, background 0.5s ease';
        bar.style.height = '3.5px';
        bar.style.transform = 'translateY(0) scaleY(1)';
    });
}

// ═════════════════════════════════════════════════════════════
//  8. ⚙️ UI 업데이트 및 설정 모달 이벤트 바인딩
// ═════════════════════════════════════════════════════════════
function applyConfigToUI() {

    const autoFadeToggle = document.getElementById('auto-fade-toggle');
    if (autoFadeToggle) autoFadeToggle.checked = appConfig.autoFade;
    if (appConfig.autoFade) enableAutoFade(); else disableAutoFade();

    const opacitySlider = document.getElementById('opacity-slider');
    if (opacitySlider) {
        opacitySlider.value = appConfig.opacity;
        document.getElementById('opacity-value').textContent = Math.round(appConfig.opacity * 100) + '%';
    }
    const alwaysOnTopToggle = document.getElementById('always-on-top-toggle');
    if (alwaysOnTopToggle) alwaysOnTopToggle.checked = appConfig.alwaysOnTop;
    const shortcutsToggle = document.getElementById('shortcuts-toggle');
    if (shortcutsToggle) shortcutsToggle.checked = appConfig.globalShortcut;
    const offsetDisplay = document.getElementById('offset-display');
    if (offsetDisplay) offsetDisplay.textContent = `${appConfig.syncOffset > 0 ? '+' : ''}${appConfig.syncOffset}ms`;

    document.querySelectorAll('.theme-pill[data-theme]').forEach(btn => btn.classList.toggle('active', btn.dataset.theme === appConfig.theme));
    document.querySelectorAll('.widget-style-pills .theme-pill').forEach(btn => btn.classList.toggle('active', btn.dataset.widget === appConfig.widgetStyle));
    document.querySelectorAll('.tray-icon-pills .theme-pill').forEach(btn => btn.classList.toggle('active', btn.dataset.icon === appConfig.trayIcon));
    document.querySelectorAll('.video-bg-pills .theme-pill').forEach(btn => btn.classList.toggle('active', btn.dataset.videoBg === (appConfig.videoBackground === 'album' ? 'album' : 'blur')));
}

function applyConfigToApp() {
    if (!appConfig.autoFade) {
        const barMode = document.getElementById('bar-mode');
        const lpMode = document.getElementById('lp-mode');
        if (barMode) barMode.style.opacity = appConfig.opacity;
        if (lpMode) lpMode.style.opacity = appConfig.opacity;
    }
    document.body.setAttribute('data-theme', appConfig.theme);
    document.body.classList.toggle('show-lyrics', !!appConfig.showLyrics);
    // 영상으로 볼 때 흐린 영상 배경 사용 여부 (style.css, ArtVideo)
    document.body.classList.toggle('art-video-blur', appConfig.videoBackground !== 'album');
    document.getElementById('btn-lyrics')?.setAttribute('aria-pressed', String(!!appConfig.showLyrics));
    document.getElementById('btn-lyrics')?.classList.toggle('active', !!appConfig.showLyrics);
    updateTranslateBadge();
    applyGradient(null);

    ipcRenderer.send('update-system-settings', {
        alwaysOnTop: appConfig.alwaysOnTop,
        globalShortcut: appConfig.globalShortcut,
        widgetStyle: appConfig.widgetStyle,
        trayIcon: appConfig.trayIcon
    });
}

function scheduleFade() {
    clearTimeout(fadeTimer);
    fadeTimer = setTimeout(() => {
        if (isFullscreen) return; // 전체화면에서는 흐리게 하지 않음
        const bar = document.getElementById('bar');
        if (bar) { bar.style.transition = 'background 1.5s ease, opacity 1.2s ease'; bar.style.opacity = '0.65'; }
    }, 3000);
}

function onMouseMove() {
    const bar = document.getElementById('bar');
    if (bar) { bar.style.transition = 'background 1.5s ease, opacity 0.15s ease'; bar.style.opacity = '1'; }
    scheduleFade();
}

function enableAutoFade() {
    document.addEventListener('mousemove', onMouseMove);
    scheduleFade();
    document.getElementById('opacity-section')?.classList.add('section-disabled');
}

function disableAutoFade() {
    clearTimeout(fadeTimer);
    document.removeEventListener('mousemove', onMouseMove);
    const bar = document.getElementById('bar');
    if (bar) { bar.style.transition = 'background 1.5s ease, opacity 0.15s ease'; bar.style.opacity = appConfig.opacity; }
    document.getElementById('opacity-section')?.classList.remove('section-disabled');
}


// 번역을 켜 둔 곡이면 새 엔진으로 바로 다시 번역
function retranslateCurrent() {
    const lyrics = currentLyrics;
    if (appConfig.showTranslation && lyrics.length && lyrics.translationDone && !lyrics.embeddedTranslation && !lyrics.koreanLyrics) {
        lyrics.forEach(l => { delete l.tr; });
        lyrics.translationDone = false;
        lastLyricIdx = -1;
        requestTranslation();
    }
}

// 설정 창: Gemini API 키 (가사 번역을 곡 전체를 이해한 번역으로 바꿔 끼움) — 메인 프로세스가 이 컴퓨터에만 암호화해 저장
function showGeminiKeyStatus(status) {
    const el = document.getElementById('gemini-key-status');
    if (!el) return;
    el.textContent = !status.set ? '미설정' : `${status.source === 'env' ? '환경 변수' : '사용 중'} · ${status.masked}`;
    el.classList.toggle('set', !!status.set);
}
ipcRenderer.invoke('get-gemini-key-status').then(showGeminiKeyStatus).catch(() => { });
async function refreshGeminiStatus(check = false) {
    const el = document.getElementById('gemini-usage');
    if (!el) return;
    let u;
    try { u = await fetch(`http://127.0.0.1:8888/gemini-status${check ? '?check=1' : ''}`).then(r => r.json()); } catch (e) { u = { set: false }; }
    el.hidden = !u.set;
    el.classList.toggle('warn', !!u.error);
    if (!u.set) return;
    const fmt = (n) => (n || 0).toLocaleString('ko-KR');
    const lines = [];
    if (u.error === 'auth') lines.push('키가 맞지 않아요 · 구글 번역만 쓰는 중');
    else if (u.error === 'quota') lines.push('오늘 무료 한도를 다 썼어요 · 내일(오후 4~5시)까지 구글 번역만 써요');
    else if (u.error) lines.push('Gemini에 연결하지 못했어요 · 구글 번역만 쓰는 중');
    // 오늘(태평양 시간 기준, 한국 시간 오후 4~5시에 초기화) 사용량. 남은 한도는 Google이 알려 주지 않아 AI Studio에서 확인
    lines.push(`오늘 번역한 곡 ${fmt(u.songs)}곡 · 토큰 입력 ${fmt(u.input)} / 출력 ${fmt(u.output)}`);
    lines.push('요청 수 ' + (u.models || []).map(m => `${m.id.replace('gemini-', '')} ${fmt(m.requests)}회${m.limited ? '(쉬는 중)' : ''}`).join(' · '));
    // 모델별 최근 오류 (성공하면 지워짐)
    for (const m of u.models || []) {
        if (m.lastError) lines.push(`${m.id.replace('gemini-', '')} 최근 오류: ${m.lastError.status} ${m.lastError.message}`.trim());
    }
    el.replaceChildren(...lines.map(t => { const d = document.createElement('div'); d.textContent = t; return d; }));
}
refreshGeminiStatus();
async function saveGeminiKey(key) {
    const input = document.getElementById('gemini-key-input');
    const status = await ipcRenderer.invoke('set-gemini-key', { key });
    showGeminiKeyStatus(status);
    if (status.error === 'format') return showToast('Gemini API 키를 그대로 붙여 넣어 주세요', 2200);
    if (status.error) return showToast('키를 저장하지 못했어요', 2200);
    if (input) input.value = ''; // 입력한 키는 화면에 남기지 않음
    showToast(key ? 'Gemini 번역 키를 저장했어요' : 'Gemini 번역 키를 삭제했어요', 1800);
    await refreshGeminiStatus(!!key); // 키 확인을 마친 뒤 다시 번역
    if (key) retranslateCurrent();
}
document.getElementById('gemini-key-save')?.addEventListener('click', () => {
    const value = document.getElementById('gemini-key-input')?.value.trim();
    if (value) saveGeminiKey(value);
    else showToast('키를 먼저 붙여 넣어 주세요', 1800);
});
document.getElementById('gemini-key-input')?.addEventListener('keydown', (e) => {
    const value = e.target.value.trim();
    if (e.key === 'Enter' && value) saveGeminiKey(value);
});
document.getElementById('gemini-key-clear')?.addEventListener('click', () => saveGeminiKey(''));

// ─── 설정 창: 업데이트 ─────────────────────────────────
// 앱 새 버전: main.js(update-check.js)가 GitHub 최신 릴리즈와 비교해 알려 줌
//   Windows 설치형은 백그라운드에서 받아 두고 끌 때 설치, 그 밖에는 다운로드 페이지를 엶
function renderUpdateStatus(u) {
    if (!u) return;
    const version = document.getElementById('update-version');
    const text = document.getElementById('update-app');
    const btn = document.getElementById('update-action');
    if (!version || !text || !btn) return;
    version.textContent = `지금 ${u.current}`;
    version.classList.toggle('set', !!u.latest && !u.available);
    let msg = '', label = '';
    if (u.available && u.downloaded) { msg = `새 버전(${u.latest})을 받아 뒀어요. 앱을 끄면 설치돼요.`; label = '지금 다시 시작해서 업데이트'; }
    else if (u.available && u.autoInstall) msg = `새 버전(${u.latest})을 받는 중이에요. 다 받으면 앱을 끌 때 설치돼요.`;
    else if (u.available) { msg = `새 버전(${u.latest})이 나왔어요.`; label = '다운로드 페이지 열기'; }
    else if (u.latest) msg = '최신 버전이에요.';
    text.textContent = msg;
    text.classList.toggle('warn', !!u.available);
    btn.textContent = label;
    btn.hidden = !label;
}
ipcRenderer.invoke('get-update-status').then(renderUpdateStatus).catch(() => { });
ipcRenderer.on('update-status', (event, u) => renderUpdateStatus(u));
document.getElementById('update-action')?.addEventListener('click', () => ipcRenderer.send('update-action'));

// 유튜브 뮤직 연결(Linea Connector 확장 프로그램·Tampermonkey 스크립트)이 오래됐는지 (Linea Player는 앱 안에 들어 있어 해당 없음)
//   확장 프로그램은 크롬이 자동으로 업데이트하지 않으므로 새 zip을 받아 덮어 풀어야 함. Tampermonkey는 9.7부터 스스로 업데이트
let scriptOutdatedNotified = false;
async function refreshClientStatus() {
    let c;
    try { c = await fetch('http://127.0.0.1:8888/client-status').then(r => r.json()); } catch (e) { return; }
    const text = document.getElementById('update-script');
    const help = document.getElementById('update-script-help');
    if (!text || !help) return;
    if (!c?.outdated) { text.hidden = true; help.hidden = true; return; }
    const now = c.version ? `지금 ${c.version}` : '지금 9.6 이하';
    text.textContent = c.host === 'tampermonkey'
        ? `Tampermonkey 스크립트가 오래됐어요 (${now}, ${c.required} 이상 필요). 새 tampermonkey.js로 바꿔 주세요. ${c.required}부터는 Tampermonkey가 알아서 업데이트해요.`
        : c.host === 'connector'
            ? `Linea Connector 확장 프로그램이 오래됐어요 (${now}, ${c.required} 이상 필요). 새 zip을 받아 같은 폴더에 덮어 풀고, 크롬 확장 프로그램 관리 화면에서 새로고침(↻)을 눌러 주세요.`
            : `유튜브 뮤직 연결이 오래됐어요 (${now}, ${c.required} 이상 필요). Linea Connector 확장 프로그램은 새 zip을 받아 같은 폴더에 덮어 풀고 새로고침(↻), Tampermonkey는 새 tampermonkey.js로 바꿔 주세요.`;
    text.hidden = false;
    help.hidden = false;
    if (!scriptOutdatedNotified) {
        scriptOutdatedNotified = true;
        ipcRenderer.send('script-outdated', { host: c.host, version: c.version, required: c.required });
    }
}
document.getElementById('update-script-help')?.addEventListener('click', () => {
    require('electron').shell.openExternal('https://github.com/Saynotrue/Linea#설치-방식-고르기');
});
setTimeout(refreshClientStatus, 15000); // 유튜브 뮤직 탭이 곡 정보를 보내기 시작한 뒤
setInterval(refreshClientStatus, 5 * 60 * 1000);

document.getElementById('opacity-slider')?.addEventListener('input', (e) => {
    appConfig.opacity = parseFloat(e.target.value);
    document.getElementById('opacity-value').textContent = Math.round(appConfig.opacity * 100) + '%';
    applyConfigToApp();
});
document.getElementById('opacity-slider')?.addEventListener('change', saveSettings);


document.getElementById('auto-fade-toggle')?.addEventListener('change', (e) => {
    appConfig.autoFade = e.target.checked;
    saveSettings();
    if (appConfig.autoFade) enableAutoFade(); else disableAutoFade();
});

['always-on-top-toggle', 'shortcuts-toggle'].forEach(id => {
    document.getElementById(id)?.addEventListener('change', (e) => {
        appConfig[id === 'always-on-top-toggle' ? 'alwaysOnTop' : 'globalShortcut'] = e.target.checked;
        saveSettings();
    });
});

document.getElementById('offset-minus')?.addEventListener('click', () => { appConfig.syncOffset -= 100; saveSettings(); rememberSyncOffset(); applyConfigToUI(); });
document.getElementById('offset-plus')?.addEventListener('click', () => { appConfig.syncOffset += 100; saveSettings(); rememberSyncOffset(); applyConfigToUI(); });

document.querySelectorAll('.theme-pill[data-theme]').forEach(btn => {
    btn.addEventListener('click', (e) => { appConfig.theme = e.currentTarget.dataset.theme; saveSettings(); applyConfigToUI(); applyConfigToApp(); });
});
document.querySelectorAll('.widget-style-pills .theme-pill').forEach(btn => {
    btn.addEventListener('click', (e) => { appConfig.widgetStyle = e.currentTarget.dataset.widget; saveSettings(); applyConfigToUI(); });
});
document.querySelectorAll('.tray-icon-pills .theme-pill').forEach(btn => {
    btn.addEventListener('click', (e) => { appConfig.trayIcon = e.currentTarget.dataset.icon; saveSettings(); applyConfigToUI(); });
});
document.querySelectorAll('.video-bg-pills .theme-pill').forEach(btn => {
    btn.addEventListener('click', (e) => {
        appConfig.videoBackground = e.currentTarget.dataset.videoBg;
        saveSettings();
        applyConfigToUI();
        ArtVideo.applyBackgroundSetting(); // 영상을 보는 중이면 배경을 바로 바꿈
    });
});

// ═════════════════════════════════════════════════════════════
//  9. 🪟 IPC 수신 (메인 프로세스와 통신)
// ═════════════════════════════════════════════════════════════
ipcRenderer.on('change-style', (event, style) => {
    const barMode = document.getElementById('bar-mode');
    const lpMode = document.getElementById('lp-mode');
    if (!barMode || !lpMode) return;
    if (style === 'lp') { barMode.classList.remove('mode-active'); lpMode.classList.add('mode-active'); }
    else { lpMode.classList.remove('mode-active'); barMode.classList.add('mode-active'); }
});

ipcRenderer.on('hide-widget-for-settings', () => document.body.classList.add('settings-open'));

function settingsShown() { return !!document.getElementById('settings-modal')?.classList.contains('show'); }

// 설정 창 열기
//   전체화면에서 열면(main.js가 overFullscreen 표시) 전체화면을 그대로 둔 채 위에 띄우고, 닫으면 전체화면 그대로
//   바·LP에서 열면 main.js가 창을 화면 크기로 키운 뒤 보냄 (닫으면 원래 바·LP로)
ipcRenderer.on('open-settings', (event, opts) => {
    const modal = document.getElementById('settings-modal');
    const overFullscreen = !!opts?.overFullscreen;
    if (!overFullscreen && isFullscreen) toggleFullscreen();
    modal.classList.toggle('over-fullscreen', overFullscreen);
    modal.classList.remove('closing');
    modal.classList.add('show');
    wakeFromIdle(); // 숨겨진 커서를 다시 보이게
    refreshGeminiStatus();
    refreshClientStatus();
    ipcRenderer.invoke('get-update-status').then(renderUpdateStatus).catch(() => { });
});

ipcRenderer.on('show-widget-after-settings', () => document.body.classList.remove('settings-open'));

document.getElementById('settings-close')?.addEventListener('click', closeSettingsModal);
// 설정 창 바깥(어두운 부분)을 누르면 닫힘
document.getElementById('settings-modal')?.addEventListener('mousedown', (e) => {
    if (e.target === e.currentTarget) closeSettingsModal();
});
function closeSettingsModal() {
    const modal = document.getElementById('settings-modal');
    if (!modal || !modal.classList.contains('show') || modal.classList.contains('closing')) return;
    modal.classList.add('closing');
    setTimeout(() => {
        modal.classList.remove('show', 'closing', 'over-fullscreen');
        ipcRenderer.send('close-settings');
    }, 350);
}

// ═════════════════════════════════════════════════════════════
//  10. 🚀 앱 부팅 및 메인 루프 실행
// ═════════════════════════════════════════════════════════════
initSettings();
tickProgress();
syncWithServer();
setInterval(syncWithServer, 3000);