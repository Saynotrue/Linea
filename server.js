const express = require('express');
const axios = require('axios');
const WebSocket = require('ws');

// ─── 로그 파일: 앱으로 실행하면 콘솔 로그가 보이지 않으므로 앱 데이터 폴더의 linea.log에도 남김 ───
//   2MB를 넘으면 linea.old.log로 옮기고 새로 시작 (최대 약 4MB)
{
    const fsLog = require('fs');
    const pathLog = require('path');
    const logDir = process.env.LINEA_DATA_DIR || pathLog.join(require('os').homedir(), '.linea');
    const logFile = pathLog.join(logDir, 'linea.log');
    const LOG_MAX = 2 * 1024 * 1024;
    let logSize = 0;
    try { logSize = fsLog.statSync(logFile).size; } catch (e) { }
    const origLog = console.log.bind(console);
    console.log = (...args) => {
        origLog(...args);
        try {
            const d = new Date();
            const ts = `${d.toLocaleDateString('sv-SE')} ${d.toLocaleTimeString('en-GB')}`;
            const line = `${ts} ${args.map(a => typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch (e) { return String(a); } })()).join(' ')}\n`;
            if (logSize > LOG_MAX) {
                fsLog.renameSync(logFile, pathLog.join(logDir, 'linea.old.log'));
                logSize = 0;
            }
            fsLog.mkdirSync(logDir, { recursive: true });
            fsLog.appendFileSync(logFile, line);
            logSize += Buffer.byteLength(line);
        } catch (e) { }
    };
}

const app = express();
const PORT = process.env.PORT || 8888;
const WS_PORT = 8889;

let playerState = { playing: false };
const commandClients = new Set();
// 이퀄라이저 데이터를 받을 위젯들 (여러 개가 연결돼도 모두에게 보냄. 하나만 기억하면 나중에 연결한 쪽이 자리를 가져가
//   먼저 연결된 위젯은 다시 연결할 때까지 이퀄라이저가 멈춤)
const rendererSockets = new Set();

app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept");
    next();
});
app.use(express.json());

// ─── 미디어 제어 및 상태 동기화 ───────────────────────────
app.get('/command-stream', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
    res.write(': connected\n\n');
    commandClients.add(res);
    req.on('close', () => { commandClients.delete(res); });
});

function sendCommand(command) {
    for (const client of commandClients) client.write(`data: ${command}\n\n`);
}

app.post('/play-pause', (req, res) => {
    sendCommand('play-pause');
    res.json({ ok: true });
});

app.post('/previous', (req, res) => {
    sendCommand('previous');
    res.json({ ok: true });
});

app.post('/next', (req, res) => {
    sendCommand('next');
    res.json({ ok: true });
});

// 전체화면 소리 조절 (0~100)
app.post('/volume', (req, res) => {
    const volume = Number(req.body?.volume);
    if (Number.isFinite(volume)) sendCommand(`volume:${Math.max(0, Math.min(100, Math.round(volume)))}`);
    res.json({ ok: true });
});

// 전체화면 소리 버튼 클릭 → 음소거/해제
app.post('/mute', (req, res) => {
    sendCommand(`mute:${req.body?.muted ? 1 : 0}`);
    res.json({ ok: true });
});

// 전체화면 가사 클릭 → 해당 가사 위치로 이동 (ms)
app.post('/seek', (req, res) => {
    const ms = Number(req.body?.ms);
    if (Number.isFinite(ms) && ms >= 0) sendCommand(`seek:${Math.round(ms)}`);
    res.json({ ok: true });
});

// 위젯 앨범 아트 자리에 띄우는 영상 (소리 없이, 유튜브 뮤직 재생 위치에 맞춰 따라감)
//   위젯 화면은 file:// 주소라 유튜브 임베드가 재생을 거부하므로(오류 153) 이 서버 주소의 페이지 안에서 플레이어를 띄움
//   위젯 → postMessage { type: 'sync', videoId, time(초), playing, tolerance, lead, minSeekGap }
//     tolerance: 이만큼(초) 어긋나면 위치를 맞춤 / lead: 맞출 때 이만큼 앞으로 (이동 후 다시 재생되기까지 걸리는 시간만큼 늦어지므로)
//     minSeekGap: 위치를 맞춘 뒤 이 시간(초) 동안은 다시 맞추지 않음 (계속 이동하면 버퍼링이 반복돼 끊김)
//   페이지 → 위젯 { artVideo: 'playing' | 'error' | 'time' | 'size', ... }
//     time: 실제 재생 위치(0.25초마다. 위젯이 배경 영상을 앨범 아트 자리 영상에 맞추는 데 사용)
//     size: 영상 원본 크기 (유튜브 프레임 안의 영상 크기는 메인 프로세스가 넣은 스크립트가 알려 줌 → 그대로 위젯에 전달)
const ART_VIDEO_PAGE = `<!DOCTYPE html>
<html><head><meta charset="UTF-8">
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}#p{position:absolute;inset:0;width:100%;height:100%}</style>
</head><body><div id="p"></div>
<script>
let player = null, ready = false, want = null, wantAt = 0, loadedId = null, lastSeekAt = 0, aligned = false;
const tell = (msg) => parent.postMessage({ artVideo: msg.state, ...msg }, '*');
// 자막은 항상 끔 (올린 사람이 기본으로 켜 둔 자막도. 영상이 바뀌거나 다시 재생될 때 다시 켜지므로 재생될 때마다)
function hideCaptions() {
    for (const name of ['captions', 'cc']) { try { player.unloadModule(name); } catch (e) { } }
    try { player.setOption('captions', 'track', {}); } catch (e) { }
}
// 받은 시점 이후 흐른 시간까지 더한 지금의 목표 위치
function wantTime() {
    return want.time + (want.playing ? (performance.now() - wantAt) / 1000 : 0);
}
// 처음 불러온 영상이 목표 위치 근처에서 재생 중인지 (유튜브가 시작 위치를 무시하고 0초부터 틀 때가 있어,
// 맞춰지기 전에는 'playing'을 알리지 않음 → 위젯이 영상 첫 장면을 잠깐 보여 주지 않음)
function checkAligned() {
    if (aligned || !ready || !want) return;
    // 재생 중이거나, 멈춘 곡이면 멈춘 상태(2)·준비된 상태(5)에서 판단
    const state = player.getPlayerState();
    if (!(state === 1 || (!want.playing && (state === 2 || state === 5)))) return;
    const duration = player.getDuration() || 0;
    const target = duration ? Math.min(wantTime(), duration - 0.2) : wantTime();
    if (Math.abs(player.getCurrentTime() - target) <= 1) {
        aligned = true;
        tell({ state: 'playing', videoId: loadedId });
    } else if (Date.now() - lastSeekAt > 800) {
        lastSeekAt = Date.now();
        player.seekTo(duration ? Math.min(target + 0.3, duration - 0.2) : target + 0.3, true);
    }
}
function apply() {
    if (!ready || !want) return;
    if (want.videoId !== loadedId) {
        loadedId = want.videoId;
        aligned = false;
        lastSeekAt = Date.now();
        player.loadVideoById({ videoId: want.videoId, startSeconds: wantTime() + 0.3 });
        if (!want.playing) setTimeout(() => player.pauseVideo(), 300);
        return;
    }
    if (!aligned) {
        const st = player.getPlayerState();
        if (want.playing && st !== 1 && st !== 3) player.playVideo();
        return checkAligned();
    }
    const state = player.getPlayerState();
    // 영상이 끝났거나(0) 짝 영상이 곡보다 짧으면 그대로 둠
    const duration = player.getDuration() || 0;
    const target = duration ? Math.min(want.time, duration - 0.2) : want.time;
    const lead = want.playing ? (want.lead ?? 0.1) : 0;
    if (Math.abs(player.getCurrentTime() - target) > (want.tolerance || 0.6) && Date.now() - lastSeekAt > (want.minSeekGap || 0) * 1000) {
        lastSeekAt = Date.now();
        player.seekTo(duration ? Math.min(target + lead, duration - 0.2) : target + lead, true);
    }
    if (want.playing && state !== 1 && state !== 3) player.playVideo();
    if (!want.playing && state === 1) player.pauseVideo();
}
window.addEventListener('message', (e) => {
    if (e.data?.artVideoSize) return tell({ state: 'size', videoId: loadedId, ...e.data.artVideoSize });
    if (e.data?.type !== 'sync') return;
    want = e.data;
    wantAt = performance.now();
    apply();
});
setInterval(() => {
    checkAligned();
    if (ready && loadedId && aligned) tell({ state: 'time', videoId: loadedId, time: player.getCurrentTime(), playing: player.getPlayerState() === 1 });
}, 250);
window.onYouTubeIframeAPIReady = () => {
    player = new YT.Player('p', {
        width: '100%', height: '100%',
        playerVars: { autoplay: 1, mute: 1, controls: 0, cc_load_policy: 0, disablekb: 1, fs: 0, rel: 0, iv_load_policy: 3, playsinline: 1, modestbranding: 1, origin: location.origin },
        events: {
            onReady: () => { ready = true; player.mute(); apply(); },
            onStateChange: (e) => {
                if (e.data !== 1) return;
                hideCaptions();
                if (aligned) tell({ state: 'playing', videoId: loadedId });
                else checkAligned();
            },
            // 101·150: 퍼가기 금지 영상, 100: 없는 영상, 153: 재생 주소 문제
            onError: (e) => tell({ state: 'error', code: e.data, videoId: loadedId }),
        },
    });
};
</script>
<script src="https://www.youtube.com/iframe_api"></script>
</body></html>`;
app.get('/art-video', (req, res) => res.type('html').send(ART_VIDEO_PAGE));

app.post('/update-state', (req, res) => {
    playerState = req.body;
    lastStateAt = Date.now();
    res.json({ ok: true });
});

// ─── 유튜브 뮤직 연결(Linea Connector 확장 프로그램·Tampermonkey 스크립트) 버전 ───
// 9.7부터 곡 정보와 함께 스크립트 버전(script.version)과 종류(script.host: connector | tampermonkey)를 보냄
//   보내지 않으면 9.6 이하 → 위젯이 설정 창·시스템 알림으로 업데이트를 안내
// 이 앱과 함께 나온 스크립트 버전. 스크립트를 고쳐 앱과 함께 꼭 바꿔야 할 때 올림
const REQUIRED_SCRIPT_VERSION = '9.7';
let lastStateAt = 0;
const versionLess = (a, b) => {
    const x = String(a).split('.').map(n => parseInt(n, 10) || 0), y = String(b).split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
    return false;
};
app.get('/client-status', (req, res) => {
    // Linea Player는 스크립트가 앱 안에 들어 있어 항상 맞는 버전
    if (process.env.LINEA_BUNDLED_SCRIPT) return res.json({ bundled: true, connected: true, outdated: false, required: REQUIRED_SCRIPT_VERSION });
    const connected = Date.now() - lastStateAt < 10000; // 유튜브 뮤직 탭이 열려 있음 (1초마다 곡 정보를 보냄)
    const script = playerState?.script || null;
    res.json({
        connected,
        version: script?.version || null,
        host: script?.host || null,
        required: REQUIRED_SCRIPT_VERSION,
        outdated: connected && (!script?.version || versionLess(script.version, REQUIRED_SCRIPT_VERSION)),
    });
});

// 최근 조회 결과 캐시 (오래된 항목부터 삭제)
const CACHE_MAX = 50;

function cacheSet(map, key, value) {
    map.delete(key);
    map.set(key, value);
    if (map.size > CACHE_MAX) map.delete(map.keys().next().value);
}

// ─── 유튜브 자막 (lrclib에 가사가 없을 때만 사용) ──────────
// 서버가 유튜브에 직접 요청하지 않고, Tampermonkey에 요청 → 페이지의 플레이어가 자막을 불러오면 그 응답을 LRC로 변환해 보내줌
const pageCaptions = new Map();       // videoId → LRC | null(자막 없음)
const captionWaiters = new Map();     // videoId → [resolve, ...]
const CAPTION_WAIT_MS = 30000; // 재생 중인 영상 → 뮤직비디오 후보(최대 2개)를 차례로 시도하는 시간

function requestPageCaptions(videoId, langs, candidates) {
    if (pageCaptions.has(videoId)) return Promise.resolve(pageCaptions.get(videoId));
    if (commandClients.size === 0) return Promise.resolve(null); // 유튜브 뮤직 페이지가 연결되어 있지 않음
    return new Promise(resolve => {
        const waiting = captionWaiters.get(videoId);
        if (waiting) { waiting.push(resolve); return; } // 이미 요청 중이면 같은 결과를 기다림
        captionWaiters.set(videoId, [resolve]);
        sendCommand(`captions:${JSON.stringify({ videoId, langs, candidates })}`);
        setTimeout(() => resolveCaptionWaiters(videoId, null), CAPTION_WAIT_MS); // 응답이 없어도 '자막 없음'으로 확정하지 않음
    });
}

function resolveCaptionWaiters(videoId, lyrics) {
    const waiting = captionWaiters.get(videoId);
    if (!waiting) return;
    captionWaiters.delete(videoId);
    waiting.forEach(resolve => resolve(lyrics));
}

app.post('/yt-captions', (req, res) => {
    const { videoId, lyrics, lang, from } = req.body || {};
    if (videoId) {
        cacheSet(pageCaptions, videoId, lyrics || null);
        console.log(lyrics ? `[가사 검색] 🎈 유튜브 자막 추출 성공 (Video ID: ${videoId}${from ? ` → 뮤직비디오 ${from}` : ''}, 자막: ${lang})` : `[가사 검색] 🎈 유튜브 자막 없음 (Video ID: ${videoId})`);
        resolveCaptionWaiters(videoId, lyrics || null);
    }
    res.json({ ok: true });
});

app.get('/current-track', (req, res) => {
    res.json(playerState);
});

// 텍스트에서 가장 많이 쓰인 문자 체계로 언어 추정 (영문은 글자 단위라 음절 문자와 비슷한 비중이 되도록 보정)
function detectTextLang(text) {
    const count = (re) => (text.match(re) || []).length;
    const kana = count(/[ぁ-ゟァ-ヿ]/g), kanji = count(/[一-龥]/g);
    const scores = {
        ko: count(/[가-힣]/g),
        // 가나 없이 한자만 있으면 중국어 (일본어 가사에는 거의 항상 가나가 섞임. 예: 중국어 가사를 일본어로 잘못 판단하던 문제)
        ja: kana > 0 ? kana + kanji * 0.5 : 0,
        zh: kana > 0 ? 0 : kanji,
        en: count(/[a-zA-Z]/g) / 4,
    };
    const [lang, score] = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
    return score > 0 ? lang : null;
}

// 가사가 기대하는 언어인지 확인. 한국어는 영어가 많이 섞여도(K-pop) 한글이 가나보다 많으면 한국어로 봄
//   (detectTextLang은 영어 비중이 큰 한국어 가사를 'en'으로 판단할 수 있음)
function lyricsLangIs(text, lang) {
    if (lang !== 'ko') return detectTextLang(text) === lang;
    const hangul = (text.match(/[가-힣]/g) || []).length;
    return hangul > 0 && hangul > (text.match(/[ぁ-ゟァ-ヿ]/g) || []).length;
}

const normalize = (s) => (s || '').toLowerCase().replace(/[\s'"`‘’“”「」『』【】\[\]()（）|·・\-_:~!?.,、。！？〜～…★☆♪♡]/g, '');

// ─── 가나 곡명 ↔ 영문 곡명이 같은 말인지 (예: ライラック ↔ Lilac, アイドル ↔ Idol) ─────────
// 가나를 로마자로 바꾼 뒤 둘 다 자음 뼈대만 남겨 비교 (일본어 외래어는 모음이 붙고 l/r 구분이 없으므로)
//   예: ダンスホール(dnshl) ↔ A Posteriori(pstr)는 다름 → 같은 가수·비슷한 길이의 다른 곡을 막음
const KANA_ROMAJI = (() => {
    const base = {
        ア: 'a', イ: 'i', ウ: 'u', エ: 'e', オ: 'o', カ: 'ka', キ: 'ki', ク: 'ku', ケ: 'ke', コ: 'ko', ガ: 'ga', ギ: 'gi', グ: 'gu', ゲ: 'ge', ゴ: 'go',
        サ: 'sa', シ: 'shi', ス: 'su', セ: 'se', ソ: 'so', ザ: 'za', ジ: 'ji', ズ: 'zu', ゼ: 'ze', ゾ: 'zo', タ: 'ta', チ: 'chi', ツ: 'tsu', テ: 'te', ト: 'to',
        ダ: 'da', ヂ: 'ji', ヅ: 'zu', デ: 'de', ド: 'do', ナ: 'na', ニ: 'ni', ヌ: 'nu', ネ: 'ne', ノ: 'no', ハ: 'ha', ヒ: 'hi', フ: 'fu', ヘ: 'he', ホ: 'ho',
        バ: 'ba', ビ: 'bi', ブ: 'bu', ベ: 'be', ボ: 'bo', パ: 'pa', ピ: 'pi', プ: 'pu', ペ: 'pe', ポ: 'po', マ: 'ma', ミ: 'mi', ム: 'mu', メ: 'me', モ: 'mo',
        ヤ: 'ya', ユ: 'yu', ヨ: 'yo', ラ: 'ra', リ: 'ri', ル: 'ru', レ: 're', ロ: 'ro', ワ: 'wa', ヲ: 'o', ン: 'n', ヴ: 'vu',
        ァ: 'a', ィ: 'i', ゥ: 'u', ェ: 'e', ォ: 'o', ャ: 'ya', ュ: 'yu', ョ: 'yo',
    };
    return base;
})();
const KANA_ONLY = /^[ぁ-ゟァ-ヿー・\s!?！？.,、。&＆-]+$/;
function kanaToRomaji(text) {
    const kata = text.replace(/[ぁ-ゖ]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60));
    return [...kata].map(c => KANA_ROMAJI[c] ?? (/[a-z]/i.test(c) ? c : '')).join('');
}
function consonantSkeleton(latin) {
    return latin.toLowerCase()
        .replace(/ph/g, 'f').replace(/th/g, 's').replace(/ck/g, 'k').replace(/c(?=[eiy])/g, 's')
        .replace(/[cq]/g, 'k').replace(/x/g, 'ks').replace(/v/g, 'b').replace(/l/g, 'r').replace(/[zj]/g, 's')
        .replace(/(sh|ch|ts)/g, 's')
        .replace(/[^a-z]/g, '').replace(/[aeiouy]/g, '').replace(/(.)\1+/g, '$1');
}
function editDistance(a, b) {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[a.length][b.length];
}
// kanaTitle이 가나로만 된 곡명이면 latinTitles 중 하나와 발음이 비슷해야 같은 곡. 가나만이 아니면(한자·한글 등) 판단하지 않음(true)
// 한글 → 로마자 (발음 비교용으로 대략만). 예: 콧치노 켄토 → kotchinoketo
const HANGUL_INITIAL = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'];
const HANGUL_VOWEL = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'];
const HANGUL_FINAL = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'l', 'l', 'l', 'p', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't'];
function hangulToLatin(text) {
    return [...text].map(c => {
        const code = c.charCodeAt(0) - 0xAC00;
        if (code < 0 || code > 11171) return /[a-z]/i.test(c) ? c : '';
        return HANGUL_INITIAL[Math.floor(code / 588)] + HANGUL_VOWEL[Math.floor((code % 588) / 28)] + HANGUL_FINAL[code % 28];
    }).join('');
}
// 한글 표기와 일본어 가나가 같은 이름을 적은 것인지 (예: 콧치노 켄토 ↔ こっちのけんと)
function hangulSoundsLikeKana(hangul, kana) {
    if (!/[가-힣]/.test(hangul) || !KANA_ONLY.test(kana)) return false;
    const a = consonantSkeleton(hangulToLatin(hangul)), b = consonantSkeleton(kanaToRomaji(kana));
    if (!a || !b) return false;
    return 1 - editDistance(a, b) / Math.max(a.length, b.length) >= 0.6;
}

function kanaTitleSoundsLike(kanaTitle, latinTitles) {
    if (!KANA_ONLY.test(kanaTitle)) return true;
    const k = consonantSkeleton(kanaToRomaji(kanaTitle));
    return latinTitles.some(t => {
        if (!/[a-zA-Z]/.test(t)) return false;
        const l = consonantSkeleton(t);
        if (!k || !l) return false;
        return 1 - editDistance(k, l) / Math.max(k.length, l.length) >= 0.6;
    });
}

// 같은 곡의 뮤직비디오 찾기 (유튜브 검색 결과 중 곡명이 들어간 영상, 아티스트 공식 채널 우선)
const MV_EXCLUDE_KEYWORDS = /노래방|karaoke|커버|cover|inst\b|instrumental|reaction|리액션|piano|guitar|bass|drum|vietsub|싱크룸|직캠|fancam|teaser|티저|1시간|1hour|playlist|shorts/i;
async function findMusicVideoIds(title, artist, excludeId) {
    try {
        const { data } = await axios.post('https://www.youtube.com/youtubei/v1/search?prettyPrint=false',
            { context: { client: { clientName: 'WEB', clientVersion: '2.20260901.00.00', hl: 'ko', gl: 'KR' } }, query: `${title} ${artist}`.trim() },
            { headers: { 'Content-Type': 'application/json' }, timeout: 5000 });

        const videos = [];
        (function walk(o) {
            if (!o || typeof o !== 'object') return;
            if (o.videoRenderer) {
                const v = o.videoRenderer;
                videos.push({ id: v.videoId, title: v.title?.runs?.map(r => r.text).join('') || '', owner: v.ownerText?.runs?.map(r => r.text).join('') || '' });
                return;
            }
            for (const k in o) walk(o[k]);
        })(data);

        const nTitle = normalize(title);
        const nArtist = normalize(artist);
        const picked = videos
            .slice(0, 8)
            .filter(v => v.id !== excludeId && normalize(v.title).includes(nTitle))
            // 원곡 제목에 없는 커버/노래방/연주/티저 등의 키워드가 붙은 영상은 제외
            .filter(v => !MV_EXCLUDE_KEYWORDS.test(v.title) || MV_EXCLUDE_KEYWORDS.test(title))
            .sort((a, b) => Number(normalize(b.owner + b.title).includes(nArtist)) - Number(normalize(a.owner + a.title).includes(nArtist)))
            .slice(0, 2);
        const ids = picked.map(v => v.id);
        // 영어 곡명인데 뮤직비디오 제목에 한국어 곡명이 함께 적혀 있으면(예: "OSUN - 선율, THE MELODY (Official Video)")
        //   한국어로 부르는 곡일 가능성이 큼 → 자막도 한국어부터 (영어 자막은 해외 팬용 번역인 경우가 많음)
        //   "아이유 - Love wins all"처럼 " - " 앞의 가수 이름과 괄호 안(가수 한글 표기 등)은 보지 않음
        const hangulOutsideArtist = (t) => /[가-힣]/.test(t.replace(/^[^-–]*\s[-–]\s/, ' ').replace(/[\[(（【][^\])）】]*[\])）】]/g, ' ')
            .replace(new RegExp(String(artist).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ')
            .replace(/가사|자막|공식|뮤직비디오|라이브|교차편집|무대/g, ' '));
        ids.koreanTitle = !/[가-힣]/.test(title) && !!picked[0] && hangulOutsideArtist(picked[0].title);
        return ids;
    } catch (err) {
        console.error('[가사 검색] 뮤직비디오 검색 오류:', err.message);
        return [];
    }
}

// ─── 원곡 정보 추출 (커버 영상 제목 → 원곡 가수 / 원제) ─────────
const JP_CHARS = /[ぁ-ゟァ-ヿ一-龥]/;
const JP_SEGMENTS = /[ぁ-ゟァ-ヿ一-龥々〆ー・·]+/g;
// 작품 이름 + OST (예: "[날씨의 아이 OST]", "(요네즈 켄시ㅣ그대들은 어떻게 살 것인가 OST)")
const OST_WORDS = /\bost\b|o\.s\.t|사운드\s*트랙|주제가|삽입곡/i;
const NON_SONG_GROUP = /cover|커버|ver\.?|version|official|m\/?v|live|라이브|full|short|가사|lyrics|자막|\bedit\b|\bmovie\b|remix|acoustic|tv\s*size|remaster|^\s*(4k|8k|hd|fhd|uhd|hq|1080p|4k\s*60fps)\s*$/i;

// 예) "물떼새[ヨルシカ - 千鳥] | 아라하시 타비 cover"        → 후보: 千鳥 / ヨルシカ
//     "푸름과 여름 (Mrs. GREEN APPLE) / 텐코 시부키 cover"     → 가수: Mrs. GREEN APPLE (원제는 검색으로 확인)
//     "아이네 클라이네 (アイネクライネ : 요네즈 켄시) / ..."     → 후보: アイネクライネ / 요네즈 켄시
//     "아 프리오리 (Mrs. GREEN APPLE「ア·プリオリ」) / ..."   → 후보: ア·プリオリ / Mrs. GREEN APPLE
// 곡 정보와 커버 가수 사이의 구분선: " / ", " | ", "｜", "ㅣ", "┃" (ㅣ·┃는 앞뒤 공백 없이 쓰이기도 함)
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

// 따옴표로 감싼 곡명 (앞뒤가 공백/구분선이어야 함 → "Don't"의 ' 같은 문자는 제외)
const QUOTED_TITLE = /(?:^|[\s|ㅣ｜/])[‘'"“]([^’'"”]{1,60})[’'"”](?=$|[\s|ㅣ｜/,])/;
const NON_SONG_WORDS = /\b(music video|official|m\/?v|lyric video|live)\b/gi;

// 가수 이름의 표기별 조각 (예: "아오쿠모 린 AOKUMO RIN" → 아오쿠모린 / aokumorin)
function nameVariants(name) {
    const n = (t) => (t || '').toLowerCase().replace(/[\s.]+/g, '');
    const src = (name || '').replace(/\s+-\s+Topic$/i, '');
    return [...new Set([src, ...(src.match(/[a-zA-Z][a-zA-Z0-9 .'&_-]*|[가-힣][가-힣 ]*|[ぁ-ゟァ-ヿ一-龥][ぁ-ゟァ-ヿ一-龥ー・ ]*/g) || [])].map(n))].filter(v => v.length >= 2);
}

// performer: 유튜브 뮤직 가수 (커버 가수). 제목에서 이 가수 이름이 든 부분은 곡명·원곡 가수 후보에서 뺌
function parseOriginalSong(title, performer = '') {
    const tracks = [], artists = [], titles = [];
    const artistOnly = new Set(); // 가수 이름으로 확정된 값 (곡명 후보에서 제외)
    const add = (list, v) => { v = (v || '').trim(); if (v && !list.includes(v)) list.push(v); };
    const performerVariants = nameVariants(performer);
    const hasPerformer = (t) => { const n = (t || '').toLowerCase().replace(/[\s.]+/g, ''); return performerVariants.some(v => n.includes(v)); };

    // "가수 | '곡명'" 형태 (예: "네네코 마시로(Neneko Mashiro) | ‘봄꿈’", "TAEYEON (태연) 'To. X' / … Cover")
    //   → 따옴표 안이 곡명, 같은 부분의 나머지(괄호 안 포함)는 가수 후보 (원곡 가수이거나 본인)
    const quotedTitle = title.match(QUOTED_TITLE);
    if (quotedTitle) {
        const part = splitTitleParts(title).find(p => p.includes(quotedTitle[0])) || title;
        const rest = part.replace(quotedTitle[0], ' ').replace(NON_SONG_WORDS, ' ');
        for (const name of rest.split(/[\[(（【\])）】]|\s+[xX×]\s+/)) {
            const n = name.replace(/\s+/g, ' ').trim();
            if (n.length >= 2 && !/^(cover|커버)$/i.test(n)) add(artists, n);
        }
    }

    // "곡 정보 / 커버 가수" 형태이므로 커버 가수 부분(/, | 뒤)은 제외
    // "ㅣ"(한글 모음)를 구분선으로 쓰는 경우도 있음 (예: "orion - [米津玄師] ㅣ아카네 리제 【COVER】")
    const titleParts = splitTitleParts(title);
    let songPart = quotedTitle ? quotedTitle[1].trim() : titleParts[0];
    // "원곡 가수 / 곡명 (原題) ┃ 커버 가수" 형태 (예: "Vaundy / 날아오를 때 (飛ぶ時)┃Cover by Hebi")
    //   → 괄호 없는 첫 부분은 원곡 가수, "곡명 (일본어 원제)" 모양의 두 번째 부분이 곡 정보
    const ARTIST_FIRST_SONG = /^[^\[(（【]+[\[(（【][^\])）】]*[ぁ-ゟァ-ヿ一-龥][^\])）】]*[\])）】]\s*$/;
    if (!quotedTitle && titleParts.length >= 2 && !/[\[(（【]/.test(titleParts[0]) && !JP_CHARS.test(titleParts[0])
        && ARTIST_FIRST_SONG.test(titleParts[1].trim()) && !/cover|커버|歌ってみた/i.test(titleParts[1])) {
        const originalArtist = titleParts[0].trim();
        add(artists, originalArtist);
        artistOnly.add(originalArtist);
        songPart = titleParts[1];
    }
    // 제목 바로 뒤에 띄어쓰기 없이 붙은 다른 언어 괄호는 제목 번역 (가수는 보통 띄어 씀. 예: "BOW AND ARROW (요네즈 켄시)")
    //   - 일본어 제목 + 한글만 있는 괄호: "さよーならまたいつか！(안녕, 또 언젠가!)", "とんとんまーえ！(쿵쿵 앞-으로!)"
    //   - 한글 제목 + 영어만 있는 대괄호: "행운을 빌어 줘[A journey] - 원필(DAY6)", "청록[Blue Rock] - it's"
    const groups = [...songPart.matchAll(/[\[(（【]([^\])）】]+)[\])）】]/g)].map(m => {
        const before = songPart.slice(0, m.index), g = m[1].trim();
        const attached = before && !/\s$/.test(before) && !/[\[(（【\])）】]/.test(before);
        const hangulOnly = /[가-힣]/.test(g) && !/[a-zA-Zぁ-ゟァ-ヿ一-龥]/.test(g);
        const latinOnly = /[a-zA-Z]/.test(g) && !/[가-힣ぁ-ゟァ-ヿ一-龥]/.test(g);
        if (attached && ((JP_CHARS.test(before) && !/[가-힣]/.test(before) && hangulOnly)
            || (m[0][0] === '[' && /[가-힣]/.test(before) && !/[a-zA-Zぁ-ゟァ-ヿ一-龥]/.test(before) && latinOnly
                && !/\b(cover|ver|version|live|mv|m\/v|official|prod|feat|ft|remix|lyrics?)\b/i.test(g)))) {
            return null; // 가수 후보에서 뺌 (곡명 후보로도 쓰지 않음: "死神(사신)"의 사신이 대표 곡명이 되면 한국어 가사를 찾게 됨)
        }
        return g;
    }).filter(Boolean);
    for (let g of groups) {
        // 괄호 안의 OST 표기는 가수 이름이 아님 → 그 조각만 빼고 나머지(원곡 가수 등)는 사용
        //   예: "요네즈 켄시ㅣ그대들은 어떻게 살 것인가 OST" → 요네즈 켄시, "강철의 연금술사 OST 鋼の錬金術師, SID" → SID
        if (OST_WORDS.test(g)) {
            g = g.split(/\s*[ㅣ|｜\/／,、]\s*|\s+[-–]\s+/).map(p => p.trim()).filter(p => p && !OST_WORDS.test(p)).join(' / ');
            if (!g) continue;
        }
        // "[BTS Cover]"처럼 괄호 안의 "가수 Cover"는 원곡 가수 (커버 가수 본인 이름이면 제외. "Cover by X"는 커버 가수)
        const coverOf = g.match(/^(.+?)\s*(?:cover|커버)$/i);
        if (coverOf && !/\bby\b/i.test(coverOf[1]) && !NON_SONG_GROUP.test(coverOf[1]) && !hasPerformer(coverOf[1])) {
            add(artists, coverOf[1]);
            artistOnly.add(coverOf[1].trim());
            continue;
        }
        if (NON_SONG_GROUP.test(g) && !JP_CHARS.test(g)) continue;

        const quoted = g.match(/[「『"](.+?)[」』"]/);
        if (quoted) {
            add(tracks, quoted[1]);
            add(artists, g.replace(quoted[0], ''));
            continue;
        }
        // "[米津玄師 / 요네즈 켄시]"처럼 같은 가수를 표기만 달리해 나열한 경우 → 가수만
        const names = g.split(/\s+[\/／]\s+/).map(s => s.trim()).filter(Boolean);
        //   두 이름이 같은 문자(예: 둘 다 일본어)면 다른 표기가 아니라 "곡명 / 가수" (예: "[はいよろこんで / こっちのけんと]")
        const scriptKey = (t) => [/[가-힣]/, /[ぁ-ゟァ-ヿ一-龥]/, /[a-zA-Z]/].map(re => Number(re.test(t))).join('');
        const sameScript = names.length === 2 && scriptKey(names[0]) === scriptKey(names[1]);
        if (sameScript && !/\s[-–]\s|[:：]/.test(g)) {
            //   보통 앞이 곡명, 뒤가 가수 (예: "[革命道中 / アイナ・ジ・エンド]", "[ノンブレス・オブリージュ / ピノキオピー]")
            add(tracks, names[0]);
            add(artists, names[1]);
            artistOnly.add(names[1]);
            continue;
        }
        if (names.length >= 2 && !/\s[-–]\s|[:：]/.test(g)) {
            names.forEach(n => { add(artists, n); artistOnly.add(n); });
            continue;
        }
        // "가수 - 곡명" / "곡명 : 가수" 등 순서가 제각각이므로 양쪽 모두 후보로 사용
        //   "[第六感 l Reol]"처럼 세로줄 대신 소문자 l·|·ㅣ를 쓴 경우도 구분선
        const parts = g.split(/\s+[-–lㅣ|｜]\s+|\s*[:：]\s*/).map(s => s.trim()).filter(Boolean);
        if (parts.length === 2) {
            parts.forEach(p => { add(tracks, p); add(artists, p); });
        } else {
            // 일본어가 들어간 괄호는 원제일 가능성이 높으므로 통째로 원제 후보에도 넣음 (예: "앨리스 인 냉동고 (Alice in 冷凍庫)")
            if (JP_CHARS.test(g)) add(tracks, g);
            add(artists, g);
        }
    }

    // 괄호 밖의 "곡명 - 가수" (예: "라일락[ライラック] - Mrs. GREEN APPLE")
    const outside = songPart.replace(/[\[(（【][^\])）】]*[\])）】]/g, ' ').replace(/\s+/g, ' ')
        .replace(/^[\s\-–~:]+|[\s\-–~:]+$/g, '').trim(); // 괄호를 빼고 남은 "orion -"의 "-" 제거
    let outsideParts = outside.split(/\s+[-–]\s+/).map(s => s.trim()).filter(Boolean);
    // "네리사 레이븐크로프트 x 아오쿠모 린 - Dynamite"처럼 한쪽이 커버 가수(들)이면 나머지 쪽이 곡명
    if (outsideParts.length === 2 && outsideParts.filter(hasPerformer).length === 1) outsideParts = outsideParts.filter(p => !hasPerformer(p));
    if (outsideParts.length === 2) outsideParts.forEach(p => add(artists, p));
    // 괄호를 뺀 곡명 후보 (예: "W/X/Y", "Henceforth - Orangestar" → Henceforth / Orangestar, "푸름과 여름")
    // 한글/일본어가 들어간 쪽을 대표 곡명으로 우선 (예: "Mrs. GREEN APPLE - 춘수" → 춘수)
    outsideParts.length === 2
        ? [...outsideParts].sort((a, b) => Number(/[가-힣ぁ-ゟァ-ヿ一-龥]/.test(b)) - Number(/[가-힣ぁ-ゟァ-ヿ一-龥]/.test(a))).forEach(p => add(titles, p))
        : add(titles, outsideParts.length === 1 ? outsideParts[0] : outside);

    // 괄호 밖에 있는 일본어 원제도 후보로 추가
    for (const seg of songPart.match(JP_SEGMENTS) || []) add(tracks, seg);

    // 다른 후보에 포함된 조각은 뺌 (예: "Alice in 冷凍庫"가 있으면 "冷凍庫"는 제외)
    const finalTracks = tracks.filter(t => JP_CHARS.test(t) && !artistOnly.has(t) && !tracks.some(o => o !== t && o.includes(t)));
    return { tracks: finalTracks, artists, titles: titles.filter(t => !finalTracks.includes(t)), dashParts: outsideParts.length === 2 ? outsideParts : [] };
}

// 제목에 원제가 없을 때(예: "푸름과 여름"): 유튜브 검색 결과 제목들에 함께 적힌 일본어 원제 중 가장 많이 나온 것을 사용
async function resolveJapaneseTitle(koreanTitle, originalArtist) {
    try {
        const { data } = await axios.post('https://www.youtube.com/youtubei/v1/search?prettyPrint=false',
            { context: { client: { clientName: 'WEB', clientVersion: '2.20260901.00.00', hl: 'ko', gl: 'KR' } }, query: `${originalArtist || ''} ${koreanTitle}`.trim() },
            { headers: { 'Content-Type': 'application/json' }, timeout: 5000 });

        const titles = [];
        (function walk(o) {
            if (!o || typeof o !== 'object') return;
            if (o.videoRenderer) { titles.push(o.videoRenderer.title?.runs?.map(r => r.text).join('') || ''); return; }
            for (const k in o) walk(o[k]);
        })(data);

        const nKo = normalize(koreanTitle);
        const nArtist = normalize(originalArtist);
        const counts = new Map();
        const koPattern = [...koreanTitle.replace(/\s+/g, '')].map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*');
        const besideKo = new RegExp(`${koPattern}\\s*[\\[(（【「『]\\s*([^\\])）】」』]+?)\\s*[\\])）】」』]`);
        for (const t of titles.slice(0, 10)) {
            if (!normalize(t).includes(nKo)) continue; // 한국어 제목이 함께 적힌 영상만 사용
            // "푸름과 여름(青と夏)"처럼 한국어 제목 바로 뒤 괄호 안의 일본어가 원제일 가능성이 가장 높음
            // 괄호 안에 원곡 가수가 함께 적힌 경우는 원제 부분만 (예: "가짜 얼굴(偽顔 ; yama)" → 偽顔)
            const beside = (t.match(besideKo)?.[1] || '').split(/\s*[;／/|｜:：,、]\s*|\s+[-–]\s+/).find(p => JP_CHARS.test(p))?.trim();
            if (beside && JP_CHARS.test(beside)) counts.set(beside, (counts.get(beside) || 0) + 3);
            for (const seg of new Set(t.match(JP_SEGMENTS) || [])) {
                if (nArtist && normalize(seg) === nArtist) continue;
                counts.set(seg, (counts.get(seg) || 0) + 1);
            }
        }
        const best = [...counts].sort((a, b) => b[1] - a[1])[0];
        if (best) console.log(`[가사 검색] 🈶 원제 확인: ${koreanTitle} → ${best[0]}`);
        return best ? best[0] : null;
    } catch (err) {
        console.error('[가사 검색] 원제 검색 오류:', err.message);
        return null;
    }
}

// 커버곡인데 제목에 원곡 가수가 없을 때 (예: "팝핀 캔디☆피버! [Poppin' Candy☆Fever!] l 아야츠노 유니 x 사키하네 후야 Cover")
//   원제·영어 제목으로 lrclib을 검색해, 곡명이 같은 결과에 가장 많이 나온 첫 번째 가수를 원곡 가수로 봄
//   (부가 정보 표시용. 커버는 다른 언어로 부르는 경우도 있어 가사 선택에는 쓰지 않음)
const originalArtistCache = new Map();
async function lookupOriginalArtist(names, koreanTitle, isPerformer, playingSec = 0, hints = []) {
    const key = [...names, koreanTitle].join('|');
    if (originalArtistCache.has(key)) return originalArtistCache.get(key);
    const queries = [...names];
    if (koreanTitle && !queries.some(n => JP_CHARS.test(n))) {
        const jp = await resolveJapaneseTitle(koreanTitle, '');
        if (jp) queries.push(jp);
    }
    // 커버 가수 이름에 우연히 들어 있는 짧은 이름은 커버 가수로 보지 않음 (예: "스텔라이브 STELLIVE"의 ive ↔ IVE)
    const performer = (a) => normalize(a).length >= 4 && isPerformer(a);
    const counts = new Map(), display = new Map();
    // 같은 가수의 가나/로마자 표기는 하나로 셈 (예: キノシタ ↔ kinoshita)
    const keyOf = (name) => normalize(KANA_ONLY.test(name) ? kanaToRomaji(name) : name);
    let failed = false;
    const foundBy = new Map(); // 길이와 관계없이 결과에 나온 가수 → 그 가수가 나온 검색어들 (제목에 적힌 이름과 맞춰 볼 때 사용)
    await Promise.all([...new Set(queries)].slice(0, 4).map(async (q) => {
        const nq = normalize(q);
        if (nq.length < 2) return;
        const all = await searchLrclib({ track_name: q }).catch(() => { failed = true; return []; });
        // 싱크 가사가 있는 결과를 우선 (게임 유닛 등의 커버 음원은 가사 없이 등록된 경우가 많음. 예: MORE MORE JUMP!)
        const synced = all.filter(r => r.syncedLyrics);
        for (const r of synced.length ? synced : all) {
            const nt = normalize(r.trackName);
            if (!nt || !(nt.includes(nq) || nq.includes(nt))) continue;
            const artistNames = String(r.artistName || '').split(/\s*[\/&,、;×]\s*|\s+(?:x|feat\.?|ft\.?|with)\s+|[()（）]/i).map(a => a.trim()).filter(Boolean);
            for (const a of artistNames) {
                const k = keyOf(a);
                if (!display.has(k)) display.set(k, a);
                if (!foundBy.has(k)) foundBy.set(k, new Set());
                foundBy.get(k).add(keyOf(q));
            }
            // 영어 곡명은 동명곡이 많으므로 길이가 크게 다른 결과는 셈하지 않음 (커버는 보통 원곡과 길이가 비슷함)
            //   (예: "Sabotage (緑黄色社会)" 커버에 Beastie Boys, "PLAY (Giga)"에 J Hus, "RAIN (SID)"에 Roxy Music이 뽑히던 문제)
            //   가나가 들어간 일본어 원제는 동명곡이 드물고 짧게 부른 커버도 많아 길이를 보지 않음 (예: クリスマスソング 257초 커버 ↔ 원곡 약 5분)
            //   한자만 있는 제목은 같은 제목의 중국 노래가 있어 길이를 봄 (예: 鏡花水月 → 梅艷芳)
            if (!/[ぁ-ゟァ-ヿ]/.test(q) && playingSec && r.duration && Math.abs(r.duration - playingSec) > 25) continue;
            const first = artistNames[0] || '';
            const n = keyOf(first);
            if (!n || performer(first)) continue;
            counts.set(n, (counts.get(n) || 0) + 1);
        }
    }));
    // 제목에 적힌 이름이 검색 결과의 가수로도 나오면 그 이름 (예: "BLACKHOLE - IVE" → 다른 가수가 더 많아도 IVE)
    //   그 이름 자체로 검색한 결과에만 나온 경우는 제외: 곡명을 가수 칸에 잘못 적은 항목일 수 있음
    //   (예: "サクラキミワタシ" 검색 결과의 가수 "SAKURA KIMI WATASHI", "一二三"의 가수 "一二三")
    const hinted = hints.map(keyOf).find(k => k && [...(foundBy.get(k) || [])].some(src => src !== k) && !performer(display.get(k)));
    // 그 외에는 2건 이상이고 다른 가수보다 확실히 많을 때만
    // "B小町 ルビー(CV:…)"처럼 그룹명 뒤에 멤버가 띄어쓰기로 붙은 표기는 그룹명("B小町")과 같은 가수로 합침
    for (const [k, c] of [...counts]) {
        const d = display.get(k);
        const base = [...counts.keys()].find(s => s !== k && d.startsWith(display.get(s) + ' '));
        if (base) { counts.set(base, counts.get(base) + c); counts.delete(k); }
    }
    const [top, second] = [...counts].sort((a, b) => b[1] - a[1]);
    // 검색이 하나라도 실패(과부하)했으면 남은 결과만으로 세지 않음 (예: BLACKHOLE 검색이 429로 실패 → IVE 검색 결과만 남아 Rebekka Bakken)
    const result = hinted ? display.get(hinted) : !failed && top && top[1] >= 2 && (!second || top[1] > second[1]) ? display.get(top[0]) : null;
    if (result) console.log(`[가사 검색] 🎤 원곡 가수 확인: ${[...new Set(queries)].join(' / ')} → ${result}`);
    if (result || !failed) cacheSet(originalArtistCache, key, result); // lrclib이 바빠서 못 찾은 경우는 다음에 다시 시도
    return result;
}

// 유튜브 뮤직의 영어 표기 곡 정보 (예: 멸종위기사랑 / 이찬혁 → Endangered Love / LEE CHANHYUK)
// lrclib은 Spotify/Apple Music 영어 표기 기준으로 등록된 곡이 많아 한국어 제목으로는 검색되지 않는 경우가 많음
const englishMetaCache = new Map();
async function fetchEnglishMetadata(videoId) {
    if (!videoId) return null;
    if (englishMetaCache.has(videoId)) return englishMetaCache.get(videoId);
    try {
        const { data } = await axios.post('https://music.youtube.com/youtubei/v1/next?prettyPrint=false',
            { context: { client: { clientName: 'WEB_REMIX', clientVersion: '1.20260901.01.00', hl: 'en', gl: 'US' } }, videoId },
            { headers: { 'Content-Type': 'application/json', Origin: 'https://music.youtube.com' }, timeout: 4000 });

        let renderer = null;
        (function walk(o) {
            if (renderer || !o || typeof o !== 'object') return;
            if (o.playlistPanelVideoRenderer?.videoId === videoId) { renderer = o.playlistPanelVideoRenderer; return; }
            for (const k in o) walk(o[k]);
        })(data);

        const title = renderer?.title?.runs?.map(r => r.text).join('').trim();
        // longBylineText: "LEE CHANHYUK • EROS • 2025" → 첫 항목이 가수
        const artist = (renderer?.longBylineText?.runs?.map(r => r.text).join('') || '').split(' • ')[0].trim();
        const result = title ? { title, artist } : null;
        cacheSet(englishMetaCache, videoId, result);
        return result;
    } catch (err) {
        console.error('[가사 검색] 영어 곡 정보 조회 오류:', err.message);
        return null; // 실패는 캐시하지 않음
    }
}

// lrclib에 같은 곡 이름으로 대량 등록된 엉터리 가사 (예: YOASOBI「アイドル」 영어판을 일본어로 받아 적은 가사가 20개 이상 등록되어 정상 가사가 검색 결과에서 밀려남)
// 해당 가사의 특징적인 줄로 걸러냄
const VANDALIZED_LYRIC_LINES = [
    '課す 冥土 よこす 実に上の上',
    '万事休す ウィットに富む あれマジで',
];
const isVandalizedLyrics = (lyrics) => !!lyrics && VANDALIZED_LYRIC_LINES.some(line => lyrics.includes(line));

// 싱크 가사의 마지막 줄 시각(초). 시각이 없으면 0
function lastLyricSec(lyrics) {
    let last = 0;
    for (const m of (lyrics || '').matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]\s*\S/g)) last = Math.max(last, Number(m[1]) * 60 + Number(m[2]));
    return last;
}

// 한국어 가사를 로마자로 적은 버전인지 (한글 없이 "Naega neorang iraedo doelkka"처럼. 예: Angel Bite / TOMORROW X TOGETHER)
//   국어 로마자 표기에 흔하고 영어에는 드문 단어 모양(eo·eu, 된소리, 조사·어미로 끝남)의 비율로 판단
//   실제 가사로 잰 값: 로마자 한국어 약 0.29, 영어·스페인어·프랑스어 가사 0.04 이하
function isRomanizedKorean(lyrics) {
    const text = (lyrics || '').replace(/\[[^\]]*\]/g, ' ');
    if (/[가-힣ぁ-ゟァ-ヿ一-龥]/.test(text)) return false;
    const words = (text.toLowerCase().match(/[a-z']+/g) || []).filter(w => w.length >= 2);
    if (words.length < 20) return false;
    const RR = /eo|eu|kk|tt(?![aeiouy]*$)|pp(?=[aeiou])|jj|^(nae|neo|geu|jeo|uri|mwo|eotteo|wae|naega|neoui|naneun|nan)$|(neun|eun|reul|eul|ege|eseo|hae|haeyo|jiman|ndeyo|seumnida|haji|hago|ige|geol|nikka|kka|deul)$/;
    return words.filter(w => RR.test(w)).length / words.length >= 0.15;
}

// 한 줄에 원문과 영어 번역을 함께 적은 가사인지 (예: "グレーな気持ちが 宙ぶらりん^My gray mood is left hanging in limbo")
//   한국어·일본어·중국어 원문 뒤에 ^, ｜, " / " 같은 구분자와 영어가 이어지는 줄이 3분의 1 이상이면 번역이 섞인 가사
function hasInlineTranslation(lyrics) {
    const lines = (lyrics || '').split('\n').map(l => l.replace(/^\s*(\[[^\]]*\]\s*)+/, '').trim()).filter(l => /[가-힣ぁ-ゟァ-ヿ一-龥]/.test(l));
    if (lines.length < 6) return false;
    const MIXED = /[가-힣ぁ-ゟァ-ヿ一-龥][^\^｜]*?(?:\s*[\^｜]\s*|\s+\/\s+)[^가-힣ぁ-ゟァ-ヿ一-龥]*[a-zA-Z]{2,}[^가-힣ぁ-ゟァ-ヿ一-龥]*$/;
    return lines.filter(l => MIXED.test(l)).length / lines.length >= 0.34;
}

// lrclib은 과부하(503 ServerOverloaded)나 요청 제한(429)이 수시로 발생하므로 간격을 늘려가며 최대 3번 재시도
const LRCLIB_RETRY_DELAYS = [1000, 2000, 4000];
// lrclib에 다른 곡 가사가 잘못 등록된 항목 (검색 결과에서 빼서 다음 제공처의 가사를 쓰게 함)
//   42486418: 먼치킨 (feat. 그냥노창, jvcki wai) / 래원 — 다른 곡("Anarchy" 후렴) 가사. NetEase에는 맞는 가사가 있음
const LRCLIB_BAD_IDS = new Set([42486418]);
async function searchLrclib(params) {
    for (let attempt = 0; ; attempt++) {
        try {
            const { data } = await axios.get('https://lrclib.net/api/search', { params, timeout: 5000 });
            // 훼손된 가사, 한국어를 로마자로 적은 가사, 원문 옆에 영어 번역을 붙인 가사는 후보에서 뺌
            return (data || []).filter(r => !LRCLIB_BAD_IDS.has(r.id) && !isVandalizedLyrics(r.syncedLyrics) && !isRomanizedKorean(r.syncedLyrics) && !hasInlineTranslation(r.syncedLyrics));
        } catch (e) {
            const status = e.response?.status;
            if (attempt < LRCLIB_RETRY_DELAYS.length && (status === 503 || status === 429)) {
                await new Promise(r => setTimeout(r, LRCLIB_RETRY_DELAYS[attempt]));
                continue;
            }
            throw e;
        }
    }
}

// ─── 추가 가사 제공처 (lrclib에 가사가 없을 때) ──────────────
// Syncanto(MIT, vendor/syncanto)의 제공처 코드 사용. 원본의 getLyrics()는 첫 검색 결과를 그대로 쓰므로,
// search() 결과를 lrclib과 같은 기준(가수/곡명/길이)으로 검증한 뒤 getById()로 가사를 가져옴
const { MusixmatchProvider } = require('./vendor/syncanto/providers/musixmatch');
const { AppleMusicProvider } = require('./vendor/syncanto/providers/applemusic');
const { NetEaseProvider } = require('./vendor/syncanto/providers/netease');
const { QQMusicProvider } = require('./vendor/syncanto/providers/qqmusic');
const { KugouProvider } = require('./vendor/syncanto/providers/kugou');
require('./vendor/syncanto/utils/http').log = () => { }; // 라이브러리 내부 디버그 로그 끔

// 우선순위 순서. Spotify 가사는 Musixmatch가 제공하므로 Spotify 자리에는 Musixmatch를 사용
// (YouTube Music 가사는 싱크 없는 일반 가사이고 로그인이 필요해 제외)
const EXTRA_PROVIDERS = [
    { label: 'Spotify(Musixmatch)', provider: new MusixmatchProvider() },
    { label: 'Apple Music', provider: new AppleMusicProvider() },
    { label: 'NetEase', provider: new NetEaseProvider() },
    { label: 'QQ Music', provider: new QQMusicProvider() },
    { label: 'KuGou', provider: new KugouProvider() },
];
const EXTRA_REQUEST_TIMEOUT_MS = 8000;    // 요청 1번
const EXTRA_PROVIDER_BUDGET_MS = 15000;   // 제공처 하나 전체 (모든 제공처를 동시에 검색하므로 최대 대기 시간도 이 정도)

const withTimeout = (promise, ms) => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve(null), ms))]);

const LRC_TIMED_LINE = /^\s*\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]\s*\S/;
// 가사 앞에 붙는 제작 정보 줄 (예: NetEase "作词 : 大森元貴", "作曲 : …")
const CREDIT_LINE = /^(作词|作詞|作曲|编曲|編曲|制作人|製作|制作团队|监制|混音|混缩|母带|和声|录音|吉他|贝斯|鼓|弦乐|出品|出品人|发行|演唱|原唱|翻唱|策划|后期|曲绘|词|曲|vocals?|lyrics?|lyricist|composer|composed by|arranged by|arranger|producer|written by)\s*(by)?\s*[:：]/i;

// 한자로 된 짧은 항목명 + 콜론 (예: "混音/母带：LL", "和声编写：…") — 일본어 가사는 가나가 섞이므로 해당 없음
const CREDIT_LINE_ZH = /^[一-龥\s/&·、]{1,10}[:：]/;

// 가사 앞에 몰려 있는 영문 제작 정보 "역할：이름" (예: QQ의 K-pop 곡 "Produced by：…", "Recording Engineer：…", "Mix Engineer：…")
//   가사 중간의 "Chorus:" 같은 줄과 구분하려고, 가사가 시작되기 전 앞부분에서만 뺌
const CREDIT_LINE_EN = /^[A-Za-z][A-Za-z .&'\/-]{1,40}[:：]/;

// 제작 정보 줄과 맨 앞의 "곡명 - 가수" 줄(예: QQ "[00:00.23]ライラック - Mrs. GREEN APPLE")을 빼고 정리
function cleanProviderLyrics(lrc, trackName, artistName) {
    const nTitle = normalize(trackName), nArtist = normalize(artistName);
    let beforeLyrics = true; // 아직 가사 첫 줄이 나오기 전 (앞부분의 제작 정보 구간)
    let prevCredit = false;
    return lrc.split('\n').filter(line => {
        const text = line.replace(/\[[^\]]*\]/g, '').trim();
        if (!text) return true;
        if (CREDIT_LINE.test(text) || CREDIT_LINE_ZH.test(text)) { prevCredit = true; return false; }
        if (beforeLyrics) {
            // 앞부분의 영문 "역할：이름" 줄과, 바로 앞 제작 정보 줄에서 이어지는 "(이름/이름/…)" 줄
            if (CREDIT_LINE_EN.test(text) || (prevCredit && /^[(（].*\//.test(text))) { prevCredit = true; return false; }
        }
        prevCredit = false;
        const n = normalize(text);
        if (nTitle && nArtist && n.includes(nTitle) && n.includes(nArtist)) return false;
        // 맨 앞의 "곡명 - 원작자" 줄 (예: "サクラキミワタシ - tuki.")
        if (nTitle && n.startsWith(nTitle) && /\s[-–]\s/.test(text)) return false;
        beforeLyrics = false;
        return true;
    }).join('\n');
}

// 제공처 하나에서 검색 → 검증(accept) 통과한 결과 중 길이가 가까운 순으로 싱크 가사를 찾음
async function searchExtraProvider({ provider }, queries, accept, byDuration, expectLang, verifyLyrics) {
    for (const query of queries) {
        const results = (await withTimeout(provider.search(query).catch(() => []), EXTRA_REQUEST_TIMEOUT_MS)) || [];
        const candidates = results
            // 제공처마다 길이 단위가 다름 (NetEase는 ms, 나머지는 초)
            .map(r => ({ ...r, trackName: r.name, artistName: r.artist, duration: r.duration > 10000 ? r.duration / 1000 : r.duration }))
            .filter(accept)
            .sort(byDuration)
            .slice(0, 2);
        for (const c of candidates) {
            const track = await withTimeout(provider.getById(c.trackId).catch(() => null), EXTRA_REQUEST_TIMEOUT_MS);
            if (!track?.synced) continue;
            const lyrics = cleanProviderLyrics(track.synced, c.name, c.artist);
            if (lyrics.split('\n').filter(l => LRC_TIMED_LINE.test(l)).length < 3) continue; // 싱크 줄이 거의 없으면 제외
            if (isVandalizedLyrics(lyrics) || isRomanizedKorean(lyrics) || hasInlineTranslation(lyrics)) continue;
            if (expectLang && !lyricsLangIs(lyrics, expectLang)) continue;
            if (verifyLyrics && !verifyLyrics(c, lyrics)) continue;
            return { lyrics, match: c };
        }
    }
    return null;
}

// ─── 🚨 가사 Fetch (스마트 필터 및 커버 지원) ─────────────────
// 찾은 가사를 영상별로 잠시 보관 (다음 곡을 미리 찾아 두면 곡이 바뀌었을 때 바로 돌려줌)
const lyricsResultCache = new Map();

// 제목만 보고 바로 판단한 커버곡 정보 (가사 검색은 몇 초 걸리므로, 그 전에도 전체화면 제목을 바르게 나누려고 사용)
//   가사를 찾으면 /lyrics 응답의 originalArtist / titleArtistPart가 이 값을 대신함
app.get('/title-info', (req, res) => {
    const title = String(req.query.title || ''), artist = String(req.query.artist || '');
    if (!/cover|커버|歌ってみた|불러\s*(?:보았|봤)/i.test(title)) return res.json({});
    const original = parseOriginalSong(title, artist);
    const performer = nameVariants(artist);
    const isPerformer = (a) => { const n = normalize(a); return !!n && performer.some(p => p.includes(n) || n.includes(p)); };
    const candidates = original.artists.filter(a => !original.tracks.includes(a) && !original.titles.includes(a) && !isPerformer(a));
    // 후보가 여럿이면(예: "(全方向美少女 / noa)"는 곡명과 가수가 섞임) 가사 검색 결과를 기다림
    const originalArtist = candidates.length === 1 ? candidates[0] : null;
    const titleArtistPart = originalArtist
        ? original.dashParts.find(p => normalize(p) === normalize(originalArtist) || hangulSoundsLikeKana(p, originalArtist)) || null
        : null;
    res.json({ originalArtist, titleArtistPart });
});

app.get('/lyrics', async (req, res) => {
    const { title = '', artist, album, videoId } = req.query;
    // 저장 기준은 영상 + 제목: 곡이 넘어가는 순간 유튜브 뮤직이 새 곡의 videoId와 이전 곡의 제목을 같이 보내는 경우가 있어,
    // videoId만으로 저장하면 이전 곡 가사가 새 곡에 저장돼 계속 나옴 (예: I Love Rock 'N Roll에 이전 곡 Overdose 가사)
    const lyricsCacheKey = videoId ? `${videoId}|${title}` : '';
    if (lyricsCacheKey && lyricsResultCache.has(lyricsCacheKey)) return res.json(lyricsResultCache.get(lyricsCacheKey));
    if (req.query.prefetch) console.log(`[가사 검색] ⏭️ 다음 곡 미리 찾기: ${title} (${videoId})`);
    // 가사를 찾은 응답만 보관 (못 찾은 경우는 다음에 다시 시도: 재생 중일 때는 유튜브 자막 단계가 추가로 있음)
    const sendJson = res.json.bind(res);
    // 커버 영상이면 원곡 가수도 함께 알려 줌 (위젯이 전체화면 제목 아래에 "원곡 가수 · Cover"로 표시)
    //   가사를 찾은 원곡의 가수가 있으면 그 이름, 없으면 제목에서 찾은 원곡 가수
    let originalArtistForDisplay = null;
    let originalArtistLookup = null; // 제목에 원곡 가수가 없는 커버곡: lrclib에서 찾는 중인 원곡 가수
    res.json = (body) => {
        // "잠시 뒤 다시 시도" 응답에는 붙이지 않음 (다시 찾으면 가사를 찾은 원곡의 가수로 정확히 알 수 있음)
        if (body && !body.retry && !originalArtistForDisplay && originalArtistLookup) {
            const lookup = originalArtistLookup;
            originalArtistLookup = null;
            return lookup.then(name => { if (name) originalArtistForDisplay = name; }, () => { }).then(() => res.json(body));
        }
        // originalArtist가 있으면 커버곡 (위젯은 제목에 커버 표시가 없어도 "원곡 가수 · Cover"로 표시)
        if (body && originalArtistForDisplay && body.originalArtist === undefined) {
            body = { ...body, originalArtist: originalArtistForDisplay };
            // "콧치노 켄토 - 네, 기꺼이"처럼 " - " 한쪽이 원곡 가수의 한국어 표기면 알려 줌 (위젯이 다른 쪽을 곡명으로 표시)
            const part = original.dashParts.find(p => normalize(p) === normalize(originalArtistForDisplay) || hangulSoundsLikeKana(p, originalArtistForDisplay));
            if (part) body.titleArtistPart = part;
        }
        if (lyricsCacheKey && body?.lyrics) cacheSet(lyricsResultCache, lyricsCacheKey, body);
        return sendJson(body);
    };

    // 🚨 1. 가수 이름 정제: " 및 ", " & ", " feat." 등을 잘라내고 메인 가수 1명만 추출!
    let cleanArtist = artist || '';
    if (cleanArtist) {
        // 예: "지코 및 Lilas" -> "지코"
        // 자동 생성 아티스트 채널의 " - Topic" 제거 (예: "K/DA - Topic" → "K/DA")
        cleanArtist = cleanArtist.replace(/\s+-\s+Topic$/i, '');
        cleanArtist = cleanArtist.split(/ 및 | & |, | feat\.? | ft\.? /i)[0].trim();
    }

    // 2. 노래 제목 정제
    // ("/"나 "-"로 무작정 자르면 "W/X/Y" → "W"처럼 곡명이 망가지므로 커버 가수 부분과 괄호만 제거)
    const original = parseOriginalSong(title, artist);
    let cleanTitle = original.titles[0] || original.tracks[0] || title.split(/[\[\(\-\/\|]/)[0].trim();
    if (!cleanTitle) cleanTitle = title.trim();

    // 원곡 정보: 제목 괄호 안의 원곡 가수/원제, 없으면 유튜브 검색으로 일본어 원제 확인
    // 제목이 한국어 번역 제목일 때만 원제 검색 (예: "BOW AND ARROW"처럼 이미 원제인 경우는 검색하지 않음)
    if (original.tracks.length === 0 && /[가-힣]/.test(cleanTitle) && original.artists.length > 0) {
        const resolved = await resolveJapaneseTitle(cleanTitle, original.artists[0]);
        if (resolved) original.tracks.push(resolved);
    }

    // expectLang: 이 검색으로 기대하는 가사 언어 (다른 언어 가사는 번역/다른 곡일 가능성이 높아 버림)
    // lrclib 검색은 느슨하게 일치하는 다른 곡도 돌려주므로, 곡명이 검색어와 실제로 일치하는 결과만 채택
    const titleMatches = (r, query) => {
        const a = normalize(r.trackName), b = normalize(query);
        return !!a && !!b && (a.includes(b) || b.includes(a));
    };

    const findBestLyrics = (data, expectLang, query) => {
        if (!data || data.length === 0) return null;
        const syncedResults = data.filter(r => r.syncedLyrics && titleMatches(r, query));
        if (syncedResults.length === 0) return null;

        if (expectLang) return syncedResults.find(r => lyricsLangIs(r.syncedLyrics, expectLang)) || null;

        // 다른 언어로 다시 부른 버전(예: Fantastic Baby의 "ALIVE [Japanese Version]")은 듣는 곡도 그 버전일 때만 사용
        //   후보는 곡 길이가 가까운 순이라, 길이가 1초 더 가까운 일본어 버전이 한국어 원곡보다 먼저 뽑히던 문제
        const LANG_VERSION = /(japanese|english|chinese|korean)\s*(ver(sion)?\b|ver\.)|日本語\s*(ver|バージョン)|일본어\s*버전|영어\s*버전/i;
        const versionOk = (r) => !LANG_VERSION.test(`${r.trackName} ${r.albumName}`) || LANG_VERSION.test(title);
        const cjkResults = syncedResults.filter(r => /[가-힣ぁ-んァ-ン一-龥]/.test(r.syncedLyrics) && versionOk(r));
        // 듣는 곡이 다른 언어 버전이면(예: "Fantastic Baby (Japanese Ver.)") 그 버전 가사를 먼저
        if (LANG_VERSION.test(title)) {
            const sameVersion = cjkResults.find(r => LANG_VERSION.test(`${r.trackName} ${r.albumName}`));
            if (sameVersion) return sameVersion;
        }
        // 후보 가사의 언어가 섞여 있으면 가장 많은 후보가 쓰는 언어(대개 원곡 언어)를 고름. 같으면 길이가 가까운 쪽
        const langCount = {};
        cjkResults.forEach(r => { const l = detectTextLang(r.syncedLyrics); langCount[l] = (langCount[l] || 0) + 1; });
        const mainLang = Object.keys(langCount).sort((a, b) => langCount[b] - langCount[a])[0];
        const originalLangMatch = cjkResults.find(r => detectTextLang(r.syncedLyrics) === mainLang);
        const cleanMatch = syncedResults.find(r =>
            !/romaji|romanized|transliteration/i.test(r.trackName) &&
            !/romaji|romanized|transliteration/i.test(r.albumName)
        );
        return originalLangMatch || cleanMatch || syncedResults[0];
    };

    // 검색 순서: 커버 가수 버전 → 원제(+원곡 가수) → 원제 단독 → 유튜브 뮤직 제목(+가수) → 제목 단독
    const queries = [];

    // 유튜브 뮤직 가수 이름은 "hebi. 헤비", "아오쿠모 린 AOKUMO RIN"처럼 표기가 섞여 있어 lrclib에서 검색되지 않으므로 표기별로 분리
    // 제목의 커버 가수 부분 (예: "アスノヨゾラ哨戒班 / Hebi. cover" → "Hebi", "… | 아라하시 타비 ARAHASHI TABI cover")
    // 유튜브 뮤직 가수 이름은 한글만 있는 경우(예: "헤비")가 있어 lrclib의 영문 표기와 맞추려면 제목 쪽 이름이 필요
    // 따옴표 곡명은 커버 가수 이름이 아님 (예: "아카네 리제(Akane Lize)ㅣ'Stranger'"의 Stranger)
    const titleCoverArtist = (splitTitleParts(title.replace(QUOTED_TITLE, ' ')).slice(1).join(' ') || '')
        .replace(/[\[(（【][^\])）】]*[\])）】]/g, ' ')
        .replace(/\b(covered\s+by|cover(ed)?|歌ってみた|official|mv|m\/v|live|ver\.?|version)\b|커버|불러보았다/gi, ' ')
        .replace(/\s+/g, ' ').trim();

    // 표기별로 분리 (lrclib은 "hebi. 헤비"처럼 섞인 이름으로는 검색되지 않음). 제목 쪽 이름을 우선
    const scriptCount = (t) => [/[가-힣]/, /[ぁ-ゟァ-ヿ一-龥]/, /[a-zA-Z]/].filter(re => re.test(t)).length;
    const coverArtists = [];
    for (const source of [titleCoverArtist, cleanArtist]) {
        for (const v of [
            source,
            (source.match(/[a-zA-Z][a-zA-Z0-9 .'&_-]*/g) || []).join(' '),
            (source.match(/[가-힣][가-힣 ]*/g) || []).join(' '),
            (source.match(/[ぁ-ゟァ-ヿ一-龥][ぁ-ゟァ-ヿ一-龥ー・ ]*/g) || []).join(' '),
        ]) {
            const name = v.replace(/[\s.]+$/, '').trim();
            if (name.length < 2 || scriptCount(name) > 1 || coverArtists.includes(name)) continue;
            coverArtists.push(name);
        }
    }
    // 한국어/일본어 표기 곡은 영어 표기(예: Endangered Love / LEE CHANHYUK)로도 검색
    const englishMeta = /[가-힣ぁ-ゟァ-ヿ一-龥]/.test(`${title} ${artist}`) ? await fetchEnglishMetadata(videoId) : null;
    // 제목이 같아도 가수만 영어 표기가 다른 경우가 있음 (예: Festa! / 아카네 리제 → Festa! / Akane Lize)
    const englishTitle = englishMeta && (normalize(englishMeta.title) !== normalize(title) || normalize(englishMeta.artist) !== normalize(artist))
        ? (parseOriginalSong(englishMeta.title, englishMeta.artist).titles[0] || englishMeta.title) : null;
    const englishExpect = /[ぁ-ゟァ-ヿ]/.test(cleanTitle) ? 'ja' : null;
    // 곡명에 가나가 있으면 일본어 가사만 채택 (로마자 표기 가사 제외. 예: 怪獣の花唄 → "Omoidasu no wa kimi no uta")
    // 유튜브 뮤직 제목에 한글이 있는 한국 곡이면 한국어 가사만 채택 (예: "LOVE SCENARIO (사랑을 했다)"
    //   → lrclib의 "LOVE SCENARIO / iKON" 결과 대부분이 곡명 표시 없는 일본어 버전 가사라 그쪽이 뽑히던 문제)
    //   커버곡·일본어 원제가 있는 곡(한국어 번역 제목의 일본 노래)은 제외
    // "불러보았다"(歌ってみた의 한국어)도 커버 (예: "브레인 롯 (도쿄 마나카) | 불러보았다 (나나 드라이브)")
    const isCover = /cover|커버|歌ってみた|불러\s*(?:보았|봤)/i.test(title);
    const koreanTitle = /[가-힣]/.test(title) && !/[ぁ-ゟァ-ヿ]/.test(title) && original.tracks.length === 0 && !isCover;
    const titleExpect = englishExpect || (koreanTitle ? 'ko' : null);
    if (englishTitle) {
        console.log(`[가사 검색] 🔤 영어 표기: ${englishTitle} / ${englishMeta.artist}`);
        // 영어 제목으로 찾으면 영어판 가사(예: アイドル → Idol)가 걸리므로, 원제가 일본어면 일본어 가사만 채택
        if (englishMeta.artist) queries.push([{ track_name: englishTitle, artist_name: englishMeta.artist }, titleExpect]);
    }

    // 커버 가수 본인 버전이 lrclib에 있으면 지금 재생 중인 음원과 타이밍이 정확히 일치하므로 최우선
    // (곡명만으로 검색하면 결과가 20개로 잘려 커버 버전이 빠지는 경우가 많음)
    for (const t of [...new Set([...original.tracks, ...original.titles, cleanTitle])].slice(0, 2)) {
        for (const a of coverArtists.slice(0, 3)) queries.push([{ track_name: t, artist_name: a }, titleExpect]);
    }
    // "가수 - 곡명"의 순서를 알 수 없으므로 (원제+원곡 가수) 조합을 모두 먼저 시도한 뒤 원제 단독 검색
    for (const track of original.tracks) {
        for (const a of original.artists) if (a !== track) queries.push([{ track_name: track, artist_name: a }, 'ja']);
    }
    // 제목에 원곡 가수가 적힌 경우 (예: "W/X/Y (Tani Yuuki)", "Henceforth - Orangestar")
    for (const t of original.titles) {
        for (const a of original.artists) if (a !== t) queries.push([{ track_name: t, artist_name: a }, titleExpect]);
    }
    for (const track of original.tracks) queries.push([{ track_name: track }, 'ja']);
    queries.push([{ track_name: cleanTitle, artist_name: cleanArtist }, titleExpect]);
    // 괄호 안의 한국어 제목 (예: "LOVE SCENARIO (사랑을 했다)" → 사랑을 했다 / iKON)
    if (koreanTitle && cleanArtist) {
        for (const m of title.matchAll(/[\[(（【]([^\])）】]*[가-힣][^\])）】]*)[\])）】]/g)) {
            const alt = m[1].trim();
            if (!NON_SONG_GROUP.test(alt) && normalize(alt) !== normalize(cleanArtist)) queries.push([{ track_name: alt, artist_name: cleanArtist }, 'ko']);
        }
    }
    for (const t of original.titles) queries.push([{ track_name: t }, titleExpect]);
    queries.push([{ track_name: cleanTitle }, titleExpect]);
    if (englishTitle) queries.push([{ track_name: englishTitle }, titleExpect]);

    // 같은 곡명의 다른 가수 곡(예: ライラック / 美波)을 피하기 위해, 제목에서 알아낸 원곡 가수와 일치하는 결과를 우선
    const knownArtists = [...original.artists, ...coverArtists, englishMeta?.artist || ''].map(normalize).filter(a => a.length >= 2);
    // 가수 이름 비교: 완전히 같거나, 결과 가수 칸의 이름 하나(예: "Orangestar feat.IA"의 Orangestar)와 같으면 같은 가수.
    //   한쪽이 다른 쪽에 포함되는 경우는 짧은 쪽이 4자 이상일 때만 인정
    //   (예: "B.I"(bi)가 "Hebi"(hebi) 안에 들어 있어 Hebi의 Be I에 B.I의 BE I 가사가 붙던 문제)
    const ARTIST_SPLIT = /\s*[\/&,、×]\s*|\s+(?:x|feat\.?|ft\.?|with|and)\s+|[()（）\[\]]/i;
    const artistMatches = (r) => {
        const a = normalize(r.artistName);
        if (!a) return false;
        const parts = new Set([a, ...String(r.artistName).split(ARTIST_SPLIT).map(normalize).filter(Boolean)]);
        return knownArtists.some(k => {
            if (!k) return false;
            if (parts.has(k)) return true;
            const [shorter, longer] = k.length <= a.length ? [k, a] : [a, k];
            return shorter.length >= 4 && longer.includes(shorter);
        });
    };

    // 가수 미확인 결과 허용 조건: 곡명이 정확히 같고, 가수 이름이 우리가 아는 가수와 다른 문자로 표기된 경우만
    // (예: 요네즈 켄시 ↔ 米津玄師, 스텔라이브 ↔ STELLIVE). 같은 문자인데 이름이 다르면 다른 가수(예: 스텔라이브 ↔ EXO는 곡명도 다름)
    const scriptsOf = (text) => {
        const set = new Set();
        if (/[가-힣]/.test(text)) set.add('ko');
        if (/[ぁ-ゟァ-ヿ一-龥]/.test(text)) set.add('ja');
        if (/[a-zA-Z]/.test(text)) set.add('latin');
        return set;
    };
    const queryTitles = new Set([...original.tracks, ...original.titles, cleanTitle, englishTitle || ''].map(normalize));
    // 커버곡: 유튜브 뮤직 가수는 커버 가수라 원곡 가수와 다른 게 당연함 (예: Beyond the way / 하나코 나나 cover → 원곡 Giga).
    //   제목에 원곡 가수도 없으면 가수 대신 곡 길이로 확인 (커버는 보통 원곡과 길이가 비슷함)
    // 곡 길이: 재생 중인 곡이면 플레이어 정보, 다음 곡을 미리 찾을 때는 위젯이 알려준 길이(초)
    const playingSec = playerState.videoId === videoId && playerState.duration ? playerState.duration / 1000 : (Number(req.query.duration) || 0);
    // 가사 마지막 줄이 곡 길이를 넘으면 다른 버전의 가사 (예: Grand Escape (Movie Edit) 188초에
    //   정규 버전(5분 39초) 가사가 곡 길이만 188초로 잘못 등록돼 붙던 문제. 마지막 줄이 5:14)
    const lyricsFitPlaying = (lyrics) => !playingSec || !lyrics || lastLyricSec(lyrics) <= playingSec + 5;
    const durationClose = (r) => (!playingSec || !r.duration || Math.abs(r.duration - playingSec) <= 15) && lyricsFitPlaying(r.syncedLyrics);
    // 표기 문자 비교에 쓸 가수: 곡명으로 쓰인 후보(예: "(星座になれたら : 결속 밴드)"의 星座になれたら)는 제외하고,
    //   커버곡이면 커버 가수(유튜브 뮤직 가수)도 제외 → 원곡 가수만 남김
    // 영문 곡명 옆의 한글은 곡명의 한국어 표기일 가능성이 큼 (예: "phony [포니 / ツミキ]"의 포니 → 원곡 가수는 ツミキ)
    //   곡명에 한글이 없고 일본어 표기 가수 후보가 따로 있으면, 한글만으로 된 후보는 가수에서 뺌
    const hangulOnly = (a) => /[가-힣]/.test(a) && !/[a-zA-Zぁ-ゟァ-ヿ一-龥]/.test(a);
    const looksLikeKoreanTitle = (a) => hangulOnly(a) && !/[가-힣]/.test(cleanTitle)
        && original.artists.some(o => /[ぁ-ゟァ-ヿ一-龥]/.test(o));
    const realOriginalArtists = original.artists.filter(a => !original.tracks.includes(a) && !original.titles.includes(a) && !looksLikeKoreanTitle(a));
    // 커버가 아니면 유튜브 뮤직 가수와 그 영어 표기(예: 아카네 리제 / Akane Lize)도 비교 → 다른 가수의 동명곡(예: Festa / Alex Britti) 차단
    const compareArtists = isCover ? realOriginalArtists : [...realOriginalArtists, cleanArtist, englishMeta?.artist].filter(Boolean);
    const compareScripts = new Set(compareArtists.flatMap(a => [...scriptsOf(a || '')]));
    // 제목 앞 【아야츠노 유니】처럼 괄호 안에 커버 가수 본인 이름이 적힌 경우는 원곡 가수가 아니므로 제외
    const performerNames = [cleanArtist, artist || '', ...coverArtists].map(normalize).filter(n => n.length >= 2);
    const isPerformer = (a) => { const n = normalize(a); return !!n && performerNames.some(p => p.includes(n) || n.includes(p)); };
    if (isCover) originalArtistForDisplay = realOriginalArtists.find(a => !isPerformer(a)) || null;
    if (isCover && !originalArtistForDisplay) {
        // 원제(일본어)·괄호 안 영어 제목(예: "[Poppin' Candy☆Fever!]")·한글 없는 곡명(예: Grand Escape)·유튜브 뮤직 영어 제목으로 원곡 가수를 찾음
        const songPart = splitTitleParts(title)[0] || '';
        const latinGroups = [...songPart.matchAll(/[\[(（【]([^\])）】]+)[\])）】]/g)].map(m => m[1].trim())
            .filter(g => /[a-zA-Z]{2}/.test(g) && !/[가-힣]/.test(g) && !isPerformer(g)
                && !/\b(cover|ver|version|official|m\/?v|live|prod|feat|ft|remix|edit|lyrics?|full|short|tv\s*size)\b/i.test(g));
        originalArtistLookup = lookupOriginalArtist([...original.tracks, ...latinGroups, ...original.titles.filter(t => !/[가-힣]/.test(t)), englishTitle || ''].filter(Boolean),
            /[가-힣]/.test(cleanTitle) ? cleanTitle : '', isPerformer, playingSec, [...original.dashParts, ...original.artists]);
        originalArtistLookup.catch(() => { });
    }
    const originalArtistScripts = [...new Set(realOriginalArtists.filter(a => !isPerformer(a)).flatMap(a => [...scriptsOf(a)]))].filter(sc => sc !== 'latin');
    // 가사가 원곡 가수 이름의 문자(한글/일본어)로 '주로' 쓰였는지 (몇 글자 섞인 것만으로는 인정하지 않음)
    //   예: phony / ツミキ 커버에 Will Stetson의 영어 커버 가사가 붙던 문제 (영어 가사에 "パラッダ" 몇 글자가 있어 통과)
    //   영어가 섞인 가사(J-pop, K-pop)도 통과하도록 해당 문자 비중이 25% 이상이면 인정
    const scriptShare = (lyrics, sc) => {
        const text = lyrics.replace(/\[[^\]]*\]/g, '');
        const count = (re) => (text.match(re) || []).length;
        const ko = count(/[가-힣]/g), ja = count(/[ぁ-ゟァ-ヿ]/g) + count(/[一-龥]/g) * 0.5, en = count(/[a-zA-Z]/g) / 4;
        const total = ko + ja + en;
        return total ? ({ ko, ja }[sc] || 0) / total : 0;
    };
    const lyricsMatchOriginalArtistScript = (lyrics) =>
        originalArtistScripts.length === 0 || originalArtistScripts.some(sc => scriptShare(lyrics, sc) >= 0.25);
    const isSafeFallback = (r) => {
        if (!queryTitles.has(normalize(r.trackName))) return false;
        if (!durationClose(r)) return false;
        // 비교할 원곡 가수가 없으면 곡명 + 길이로만 판단
        if (compareArtists.length === 0) return true;
        // 같은 가수를 다른 문자로 표기한 경우만 허용 (예: 결속 밴드 ↔ 結束バンド / Kessoku Band)
        const resultArtistScripts = [...scriptsOf(r.artistName || '')];
        // 한글/일본어/영문이 아닌 문자로만 된 가수(예: 러시아어 "ЛСП")는 표기만 다른 같은 가수로 볼 근거가 없음
        //   (예: Pit / NANAOAKARI ↔ "PiT / ЛСП" 러시아 노래가 통과하던 문제)
        if (resultArtistScripts.length === 0) return false;
        if (resultArtistScripts.some(sc => compareScripts.has(sc))) return false;
        // 제목에 적힌 원곡 가수 이름이 한글/일본어면 가사에도 그 문자가 있어야 같은 곡으로 봄
        //   (예: BE SOMEBODY (육성재) cover ↔ "Be Somebody / slimdan"은 가수 이름 문자만 달라 통과했지만 가사가 전부 영어)
        //   유튜브 뮤직 가수(커버 가수일 수 있음)는 기준에서 제외 (예: 怪獣の花唄 / 아이리 칸나 → 일본어 원곡 가사가 맞음)
        //   단, 결과 가수 이름이 한글/일본어이고 가사도 그 문자면 통과: 원곡 가수를 한글로 옮겨 적은 경우
        //   (예: "BOW AND ARROW (요네즈 켄시)" ↔ "BOW AND ARROW / 米津玄師"의 일본어 가사)
        const resultNativeScripts = resultArtistScripts.filter(sc => sc !== 'latin');
        if (r.syncedLyrics && !lyricsMatchOriginalArtistScript(r.syncedLyrics)
            && !resultNativeScripts.some(sc => scriptShare(r.syncedLyrics, sc) >= 0.25)) return false;
        return true;
    };

    const MAX_LRCLIB_REQUESTS = 14;
    const tried = new Set();
    let fallbackMatch = null; // 가수가 확인되지 않은 결과 (가수 일치 결과가 끝내 없을 때만 사용)
    let searchFailed = false; // lrclib 과부하(503) 등으로 검색 하나라도 실패했는지
    let otherLangMatch = null; // 한국어 제목인데 다른 언어인 가사 (한국어 가사를 끝내 못 찾았을 때만 사용)
    let lengthMismatch = null; // 가수는 맞지만 길이가 크게 다른 결과 (예: 티저/짧은 버전. 끝내 다른 결과가 없을 때만 사용)
    // 후보가 여럿이면 재생 중인 곡과 길이가 가장 가까운 것 우선 (같은 곡의 다른 버전/커버/티저 구분)
    const exactTitlePool = [];
    const byDuration = (a, b) => playingSec ? Math.abs((a.duration || 1e9) - playingSec) - Math.abs((b.duration || 1e9) - playingSec) : 0;
    for (const [params, expectLang] of queries) {
        const key = JSON.stringify(params);
        if (tried.has(key)) continue;
        // 곡명 후보가 부른 사람 이름의 일부면 곡명이 아님 (예: "마시로 - 웃는남자 방구석 뮤지컬"의 마시로 = 네네코 마시로
        //   → "마시로"로 검색해 곡명에 이름이 들어간 "Pale (MIMI) / 네네코 마시로 Cover" 가사가 붙던 문제)
        const nTrack = normalize(params.track_name);
        if (nTrack && performerNames.some(p => p.includes(nTrack))) continue;
        if (tried.size >= MAX_LRCLIB_REQUESTS) break;
        tried.add(key);
        try {
            const results = await searchLrclib(params);
            // 원제 단독 검색 결과는 '원곡 가수 다수결' 마지막 수단용으로 모아 둠
            if (!params.artist_name && original.tracks.includes(params.track_name)) exactTitlePool.push(...results);
            const candidates = (knownArtists.length > 0 ? results.filter(artistMatches) : results).sort(byDuration);
            const bestMatch = findBestLyrics(candidates.filter(durationClose), expectLang, params.track_name);
            if (bestMatch) {
                console.log(`[가사 검색] 📜 lrclib 가사 사용 (${bestMatch.trackName} / ${bestMatch.artistName})`);
                // 커버 가수 이름으로 올라간 가사(예: Surges / 아카네 리제 AKANE LIZE)면 원곡 가수가 아니므로 제목에서 찾은 원곡 가수 그대로
                if (isCover && bestMatch.artistName && !isPerformer(bestMatch.artistName)) originalArtistForDisplay = bestMatch.artistName;
                // 제목에 커버 표시가 없어도, 찾은 가사의 가수가 제목에 적힌 다른 가수(채널 가수가 아님)면 커버로 봄
                //   예: "곡명 (원곡 가수) / 채널 가수"인데 lrclib 가사가 원곡 가수 이름으로 등록된 경우
                else if (!isCover && bestMatch.artistName && !isPerformer(bestMatch.artistName)
                    && realOriginalArtists.some(a => { const n = normalize(a), m = normalize(bestMatch.artistName); return n.length >= 2 && (n === m || String(bestMatch.artistName).split(ARTIST_SPLIT).map(normalize).includes(n)); })) {
                    originalArtistForDisplay = bestMatch.artistName;
                }
                return res.json({ lyrics: bestMatch.syncedLyrics, source: 'lrclib' });
            }
            // 길이가 다른 결과도 가사가 곡 안에 들어와야 함 (가사가 곡보다 길면 다른 버전)
            if (!lengthMismatch) lengthMismatch = findBestLyrics(candidates.filter(r => lyricsFitPlaying(r.syncedLyrics)), expectLang, params.track_name);
            if (!otherLangMatch && expectLang === 'ko') otherLangMatch = findBestLyrics(candidates.filter(durationClose), null, params.track_name);
            if (!fallbackMatch) fallbackMatch = findBestLyrics(results.filter(isSafeFallback).sort(byDuration), expectLang, params.track_name);
        } catch (e) {
            searchFailed = true;
            console.error("가사 검색 실패:", e.message);
        }
    }

    // [2순위] 추가 가사 제공처: Spotify(Musixmatch) → Apple Music → NetEase → QQ Music → KuGou
    //   모두 동시에 검색하고, 찾은 것 중 우선순위가 가장 높은 제공처의 가사를 사용
    {
        // 제목의 버전 표시 (예: "Grand Escape (Movie Edit)"의 Movie Edit). 같은 곡의 다른 버전은 길이·가사가 달라 그 버전 가사가 필요
        const VERSION_TAG = /\b(movie\s*edit|radio\s*edit|edit|tv\s*size|remix|acoustic|remaster(ed)?)\b/i;
        const bracketGroups = (t) => [...String(t).matchAll(/[\[(（【]([^\])）】]+)[\])）】]/g)].map(m => m[1].trim());
        const versionTag = bracketGroups(title).find(g => VERSION_TAG.test(g)) || '';
        const extraQueries = [...new Set([
            versionTag ? `${cleanTitle} ${versionTag} ${cleanArtist}`.trim() : null, // 버전 표시까지 넣어 검색
            original.tracks[0] ? `${original.tracks[0]} ${realOriginalArtists[0] || ''}`.trim() : null, // 커버곡: 일본어 원제 + 원곡 가수
            // 제목 괄호 안의 원곡 가수 (예: "BE SOMEBODY (육성재) / 아라하시 타비 Cover" → "BE SOMEBODY 육성재")
            realOriginalArtists[0] ? `${cleanTitle} ${realOriginalArtists[0]}` : null,
            // "곡명 - 원곡 가수" 형태는 어느 쪽이 가수인지 몰라 둘 다 곡명 후보로 남으므로 두 조각을 그대로 (예: "청록[Blue Rock] - it's" → "청록 it's")
            original.dashParts.length === 2 ? original.dashParts.join(' ') : null,
            `${cleanTitle} ${cleanArtist}`.trim(),
            englishTitle && englishMeta?.artist ? `${englishTitle} ${englishMeta.artist}` : null,
        ].filter(Boolean))].slice(0, 2);
        const queryTitleScripts = new Set([cleanTitle, ...original.tracks, ...original.titles, englishTitle || ''].flatMap(t => [...scriptsOf(t)]));
        // 반주/노래방/짧은 버전/라이브 버전 (라이브는 가사 타이밍이 음원과 다름)
        const VERSION_WORDS = /instrumental|\binst\b|karaoke|カラオケ|off vocal|伴奏|剪辑|anime size|\blive\b|라이브|现场/i;
        const extraAccept = (r) => {
            const nName = normalize(r.trackName);
            if (!nName) return false;
            // 반주/노래방/짧은 버전은 지금 듣는 곡도 그 버전일 때만
            if (VERSION_WORDS.test(r.trackName) && !VERSION_WORDS.test(title)) return false;
            if (!durationClose(r)) return false;
            const titleOk = [...queryTitles].some(q => q && (nName.includes(q) || q.includes(nName)));
            // 곡명이 언어만 다른 경우(예: ライラック ↔ Lilac): 가수가 같고 길이가 3초 이내로 거의 같으며,
            // 곡명이 검색한 어떤 제목과도 다른 문자(한글/일본어/영문)로 쓰였을 때만 같은 곡으로 봄
            // (같은 문자인데 곡명이 다르면 같은 가수의 다른 곡. 예: 맨드라미 ↔ 한참 외로워 하던 사람은 결국 고양이가 되어서)
            const sameLength = playingSec && r.duration && Math.abs(r.duration - playingSec) <= 3;
            // 한자만으로 된 제목은 중국어 제목일 수 있어 제외 (예: To. X ↔ 噩梦 같은 가수의 다른 곡)
            const otherScript = /[ぁ-ゟァ-ヿ가-힣a-zA-Z]/.test(r.trackName) && ![...scriptsOf(r.trackName)].some(sc => queryTitleScripts.has(sc));
            // 가나 곡명이면 영문 곡명과 발음까지 비슷해야 함 (예: A Posteriori에 같은 가수·비슷한 길이의 ダンスホール 가사가 붙던 문제)
            const soundsSame = kanaTitleSoundsLike(r.trackName, [cleanTitle, ...original.titles, englishTitle || '']);
            if (artistMatches(r) && (titleOk || (sameLength && otherScript && soundsSame))) return true;
            // 버전 곡(예: グランドエスケープ (Movie edit) / 三浦透子): 가수 칸이 피처링 가수라 가수가 맞지 않아도,
            //   버전 표시가 같고 길이가 거의 같으며 곡명이 같은 말(가나면 발음 비교)이면 같은 곡으로 봄
            if (versionTag && sameLength && bracketGroups(r.trackName).some(g => normalize(g).replace(/\.$/, '') === normalize(versionTag))) {
                const base = r.trackName.replace(/[\[(（【][^\])）】]*[\])）】]/g, '').trim();
                const baseOk = [cleanTitle, englishTitle || ''].some(t => t && normalize(t) === normalize(base))
                    || (KANA_ONLY.test(base) && kanaTitleSoundsLike(base, [cleanTitle, englishTitle || '']));
                if (baseOk) { r.unverifiedArtist = true; return true; }
            }
            // 가수를 확인하지 못한 결과는 곡 길이로라도 확인돼야 함 (QQ Music 등은 길이 정보가 없어
            // 길이 검사가 그냥 통과됨 → 같은 제목의 다른 사람 커버가 붙음. 예: Alice in 冷凍庫 / めありー)
            if (!r.duration || !isSafeFallback(r)) return false;
            r.unverifiedArtist = true; // 가사를 받은 뒤 가사 문자로 한 번 더 확인 (searchExtraProvider)
            return true;
        };
        // 가수를 확인하지 못한 결과: 원곡 가수 이름이 한글/일본어면 가사에도 그 문자가 있어야 함 (isSafeFallback과 같은 기준)
        const verifyExtraLyrics = (c, lyrics) => {
            if (!lyricsFitPlaying(lyrics)) return false;
            return !c.unverifiedArtist || lyricsMatchOriginalArtistScript(lyrics);
        };
        const extraExpect = (original.tracks.length > 0 || /[ぁ-ゟァ-ヿ]/.test(cleanTitle)) ? 'ja' : (koreanTitle ? 'ko' : null);
        const found = await Promise.all(EXTRA_PROVIDERS.map(p =>
            withTimeout(searchExtraProvider(p, extraQueries, extraAccept, byDuration, extraExpect, verifyExtraLyrics).catch(() => null), EXTRA_PROVIDER_BUDGET_MS)));
        const bestIdx = found.findIndex(Boolean);
        if (bestIdx >= 0) {
            const { lyrics, match } = found[bestIdx];
            console.log(`[가사 검색] 🧩 ${EXTRA_PROVIDERS[bestIdx].label} 가사 사용 (${match.name} / ${match.artist})`);
            return res.json({ lyrics, source: EXTRA_PROVIDERS[bestIdx].label });
        }
        console.log(`[가사 검색] 🧩 추가 제공처에도 가사 없음 (검색어: ${extraQueries.join(' | ')})`);
    }

    // 원곡 가수를 확인하지 못했지만 곡명이 일치하는 가사 (예: 가수 표기가 한국어/일본어로 달라 매칭 실패)
    // lrclib 검색이 하나라도 실패(과부하 503 등)했으면 정확한 결과를 놓쳤을 수 있으므로, 불확실한 결과(가수 미확인/길이 다름)나
    // 자막으로 확정하거나 "가사 없음"으로 끝내지 않고 위젯이 잠시 뒤 다시 요청하게 함
    //   (예: "orion / 米津玄師" 검색이 503 → 같은 이름의 다른 가수 곡 "Orion / Glenn Hughes"가 선택됨,
    //        "死神(사신) / 아라하시 타비 Cover" 검색이 모두 503 → 가사가 있는데도 "가사 없음")
    //   위젯의 마지막 시도(final)에서는 더 미루지 않고 남은 방법까지 씀
    if (searchFailed && !req.query.final) {
        console.log(`[가사 검색] ⏳ lrclib 검색 일부 실패(서버 과부하) → 결과를 미루고 잠시 뒤 다시 시도 (${title})`);
        return res.json({ lyrics: null, source: null, retry: true });
    }

    if (fallbackMatch) {
        console.log(`[가사 검색] 📜 lrclib 가사 사용 - 가수 미확인 (${fallbackMatch.trackName} / ${fallbackMatch.artistName})`);
        return res.json({ lyrics: fallbackMatch.syncedLyrics, source: 'lrclib' });
    }
    if (lengthMismatch) {
        console.log(`[가사 검색] 📜 lrclib 가사 사용 - 곡 길이 다름 (${lengthMismatch.trackName} / ${lengthMismatch.artistName}, ${lengthMismatch.duration}s)`);
        return res.json({ lyrics: lengthMismatch.syncedLyrics, source: 'lrclib' });
    }
    if (otherLangMatch) {
        console.log(`[가사 검색] 📜 lrclib 가사 사용 - 한국어 가사 없음, 다른 언어 가사 (${otherLangMatch.trackName} / ${otherLangMatch.artistName})`);
        return res.json({ lyrics: otherLangMatch.syncedLyrics, source: 'lrclib' });
    }

    console.log(`[가사 검색] ❌ lrclib에서 가사를 찾지 못함 (검색어: ${[...tried].map(k => Object.values(JSON.parse(k)).join(' / ')).join(' | ')})`);

    // [마지막] 유튜브 자막: 지금 재생 중인 영상만 가능 (페이지의 플레이어가 자막을 불러와야 하므로)
    //   자막 언어는 제목 → 가수 이름의 언어 순으로 우선 (예: 제목이 일본어면 일본어 자막)
    //   단 커버 영상은 원곡 언어를 먼저: 원곡 정보(원제·원곡 가수)에 일본어가 있으면 일본어 자막부터
    //   (예: "가짜 얼굴(yama) /하나코 나나 COVER"는 일본어로 부르고 일본어 자막(원래 가사)과 한국어 자막(번역)이 같이 있는데,
    //    제목이 한국어라 한국어 번역 자막을 가사로 썼음. 제목에 "한국어 커버"처럼 적힌 곡은 한국어 자막부터)
    if (videoId && playerState.videoId === videoId) {
        const koreanCover = /한국어|korean|韓国語/i.test(title);
        const originalLang = isCover && !koreanCover && [...original.tracks, ...original.artists].some(t => JP_CHARS.test(t)) ? 'ja' : null;
        // 공식 음원(자동 생성 음원 영상)은 자막이 없는 경우가 많으므로 같은 곡의 뮤직비디오도 후보로 전달
        const candidates = pageCaptions.has(videoId) ? [] : await findMusicVideoIds(cleanTitle, cleanArtist, videoId);
        const langs = [...new Set([koreanCover || candidates.koreanTitle ? 'ko' : originalLang, detectTextLang(title), detectTextLang(cleanArtist)].filter(Boolean))];
        const lyrics = await requestPageCaptions(videoId, langs, candidates);
        if (lyrics) return res.json({ lyrics, source: 'youtube' });
    }

    // [최후] 원곡 가수 다수결: 제목에 원곡 가수가 없고 커버라서 길이도 다른 경우 (예: "Alice in 冷凍庫" 라이브 커버 273초 ↔ 원곡 342초)
    //   원제로만 검색한 결과 중 곡명이 정확히 같은 싱크 가사가 2개 이상이고, 그 절반 이상이 같은 가수면 그 가수의 원곡으로 봄
    //   (커버는 전주 길이 등이 달라 싱크가 어긋날 수 있음 → ↑/↓ 키로 조절)
    {
        const sameTitle = exactTitlePool.filter(r => r.syncedLyrics && original.tracks.some(t => normalize(t) === normalize(r.trackName))
            && (!titleExpect || lyricsLangIs(r.syncedLyrics, titleExpect))); // 일본어 제목이면 일본어 가사만 (로마자 표기 제외)
        // 가수 칸의 이름들 (예: "めありー/Orangestar", "Orangestar feat.IA" → 각각의 이름)
        const artistNames = (r) => [...new Set((r.artistName || '').split(/\s*[\/&,、]\s*|\s*\b(?:feat|ft)\.?\s*/i).map(normalize).filter(Boolean))];
        // 결과마다 등장한 이름을 세어 가장 많이 나온 이름을 원곡 가수로 봄
        const counts = new Map();
        for (const r of sameTitle) for (const n of artistNames(r)) counts.set(n, (counts.get(n) || 0) + 1);
        const [topArtist, topCount] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] || [];
        if (topArtist && sameTitle.length >= 2 && topCount * 2 >= sameTitle.length) {
            // 그 가수가 첫 번째 이름인 결과(원곡) 우선, 그다음 재생 중인 곡과 길이가 가까운 순
            const pick = sameTitle.filter(r => artistNames(r).includes(topArtist))
                .sort((a, b) => (artistNames(b)[0] === topArtist) - (artistNames(a)[0] === topArtist) || byDuration(a, b))[0];
            console.log(`[가사 검색] 📜 lrclib 가사 사용 - 원곡 가수 추정(${topCount}/${sameTitle.length}건) (${pick.trackName} / ${pick.artistName}, ${pick.duration}s)`);
            return res.json({ lyrics: pick.syncedLyrics, source: 'lrclib' });
        }
    }

    res.json({ lyrics: null, source: null });
});

// ─── 가사 번역 (외국어 가사 → 한국어, 구글 번역) ─────────────
// 키가 필요 없는 구글 번역 주소 사용. 줄마다 따로 넣어 보내면 줄 순서대로 [번역, 감지 언어]를 돌려줌
const GOOGLE_TRANSLATE_URL = 'https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=ko';
const TRANSLATE_CHUNK_LINES = 100; // 한 번에 보내는 줄 수 (요청이 너무 커지지 않게)
const translationCache = new Map(); // 가사 전체 → 결과 (다음 곡 미리 번역 / 다시 켜기)

const HAS_LETTER = /\p{L}/u;
// 글자가 있는 줄 중 30% 이상에 한글이 있으면 한국어 가사로 보고 번역하지 않음 (renderer/app.js의 isKoreanLyrics와 같은 기준)
//   글자 수로 세면 영어가 많이 섞인 K-pop(예: Fantastic Baby)은 한글 비율이 낮게 나와 번역 대상이 되던 문제
const isKoreanLyrics = (lines) => {
    const withLetters = lines.filter(l => HAS_LETTER.test(l));
    return withLetters.length > 0 && withLetters.filter(l => /[가-힣]/.test(l)).length / withLetters.length >= 0.3;
};

// 1순위: 구글 번역 gtx 주소. 여러 줄을 줄바꿈으로 이어 한 번에 보내고, 돌아온 번역을 다시 줄바꿈으로 나눔
//   (2026-11 기준 아래 clients5 주소가 대부분의 줄에 빈 번역("")을 돌려주게 됨)
const GOOGLE_GTX_URL = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=ko&dt=t';
const GTX_CHUNK_CHARS = 1800; // 한 요청에 보내는 글자 수 (너무 길면 거절될 수 있어 나눔)
const HANGUL_ONLY = (line) => /[가-힣]/.test(line) && !/[ぁ-ゟァ-ヿ一-龥]/.test(line);

async function gtxTranslateChunk(lines) {
    const body = new URLSearchParams({ q: lines.join('\n') });
    const { data } = await axios.post(GOOGLE_GTX_URL, body.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        timeout: 10000,
    });
    // data[0] = [[번역, 원문, ...], ...] (문장 단위로 나뉘어 오므로 이어 붙인 뒤 줄바꿈으로 다시 나눔), data[2] = 감지한 언어
    const text = (Array.isArray(data?.[0]) ? data[0] : []).map(seg => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : '')).join('');
    const parts = text.split('\n');
    if (parts.length !== lines.length) throw new Error(`gtx line mismatch ${parts.length}/${lines.length}`);
    const lang = typeof data?.[2] === 'string' ? data[2] : '';
    // 한 덩어리의 언어만 알려 주므로, 한글만 있는 줄은 한국어 줄로 봄 (번역 줄을 붙이지 않게)
    return parts.map((tr, i) => ({ tr: tr.trim(), lang: HANGUL_ONLY(lines[i]) ? 'ko' : lang }));
}

// 2순위: 예전 주소 (q를 줄마다 따로 보냄)
async function clients5TranslateChunk(lines) {
    const body = new URLSearchParams();
    lines.forEach(line => body.append('q', line));
    const { data } = await axios.post(GOOGLE_TRANSLATE_URL, body.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        timeout: 10000,
    });
    // 한 줄만 보내면 [번역, 언어] 하나만 올 수 있어 배열로 맞춤
    const items = typeof data?.[0] === 'string' ? [data] : data;
    return lines.map((_, i) => {
        const item = items?.[i];
        return Array.isArray(item) ? { tr: item[0] || '', lang: item[1] || '' } : { tr: String(item || ''), lang: '' };
    });
}

const googleTranslateChunk = (lines) => gtxTranslateChunk(lines).catch(e => {
    console.log(`[가사 번역] gtx 실패 → 예전 주소로: ${e.response?.status || e.message}`);
    return clients5TranslateChunk(lines);
});

// 줄을 글자 수 기준으로 나눔 (줄바꿈으로 이어 보내므로)
function chunkLines(items, lengthOf = (line) => line.length) {
    const chunks = [];
    let cur = [], size = 0;
    for (const line of items) {
        if (cur.length && (size + lengthOf(line) + 1 > GTX_CHUNK_CHARS || cur.length >= TRANSLATE_CHUNK_LINES)) { chunks.push(cur); cur = []; size = 0; }
        cur.push(line);
        size += lengthOf(line) + 1;
    }
    if (cur.length) chunks.push(cur);
    return chunks;
}

// 구글이 가끔 오류 대신 빈 번역("")을 돌려줌 → 빈 줄만 모아 잠시 뒤 다시 요청 (최대 2번).
//   그래도 빈 줄은 missing으로 알려 결과를 저장하지 않게 함
const GOOGLE_RETRY_DELAYS_MS = [400, 1200];
async function googleTranslateLines(lines) {
    // 줄바꿈으로 이어 보내므로 줄 안의 줄바꿈은 공백으로
    lines = lines.map(l => l.replace(/\s*\n\s*/g, ' '));
    const out = [];
    for (const chunk of chunkLines(lines)) out.push(...await googleTranslateChunk(chunk));
    for (const delay of GOOGLE_RETRY_DELAYS_MS) {
        const empty = out.map((r, i) => (r.tr.trim() ? -1 : i)).filter(i => i >= 0);
        if (empty.length === 0) break;
        await new Promise(r => setTimeout(r, delay));
        for (const chunk of chunkLines(empty, (i) => lines[i].length)) {
            const again = await googleTranslateChunk(chunk.map(i => lines[i])).catch(() => null);
            again?.forEach((r, k) => { if (r.tr.trim()) out[chunk[k]] = r; });
        }
    }
    out.missing = out.filter(r => !r.tr.trim()).length;
    return out;
}

// ─── 번역한 곡 저장 (앱을 다시 켜도 그대로) ─────────────────
// Gemini로 번역한 곡은 이 컴퓨터의 앱 데이터 폴더(translations.json)에 저장해 두고, 같은 가사면 다시 번역하지 않고 바로 씀
//   (Gemini 무료 한도를 아끼고 기다림이 없음). 가사 내용이 같으면 같은 곡으로 봄
//   구글 번역은 저장하지 않음 (금방 다시 받을 수 있으므로 앱이 켜져 있는 동안만 메모리에 둠)
//   최대 TRANSLATION_STORE_MAX곡. 넘치면 가장 오래 안 쓴 곡부터 지움
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const TRANSLATION_STORE_MAX = 3000;
const translationStoreFile = path.join(process.env.LINEA_DATA_DIR || path.join(require('os').homedir(), '.linea'), 'translations.json');
const translationStore = new Map(); // `${engine}:${가사 해시}` → { translations, title, artist, usedAt }
try {
    const saved = JSON.parse(fs.readFileSync(translationStoreFile, 'utf8'));
    // Gemini 번역만 저장함. 예전 버전이 저장한 구글·Azure 번역은 불러올 때 버림
    let dropped = 0;
    for (const [k, v] of saved.items || []) {
        if (k.startsWith('gemini:')) translationStore.set(k, v); else dropped++;
    }
    console.log(`[가사 번역] 저장된 Gemini 번역 ${translationStore.size}곡 불러옴${dropped ? ` (예전 구글·Azure 번역 ${dropped}곡 지움)` : ''}`);
    if (dropped) setTimeout(() => writeTranslationStore(), 0);
} catch (e) { /* 처음 실행이면 파일이 없음 */ }
let translationStoreTimer = null;
function saveTranslationStore() {
    clearTimeout(translationStoreTimer);
    translationStoreTimer = setTimeout(writeTranslationStore, 1000);
}
// 저장을 기다리는 중에 앱이 꺼지면 바로 씀
process.on('exit', () => { if (translationStoreTimer) writeTranslationStore(); });
function writeTranslationStore() {
    translationStoreTimer = null;
    try {
        if (translationStore.size > TRANSLATION_STORE_MAX) {
            const oldest = [...translationStore.entries()].sort((x, y) => (x[1].usedAt || 0) - (y[1].usedAt || 0));
            for (const [k] of oldest.slice(0, translationStore.size - TRANSLATION_STORE_MAX)) translationStore.delete(k);
        }
        fs.mkdirSync(path.dirname(translationStoreFile), { recursive: true });
        const tmp = `${translationStoreFile}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, items: [...translationStore.entries()] }));
        fs.renameSync(tmp, translationStoreFile); // 쓰는 도중 앱이 꺼져도 이전 파일이 깨지지 않게
    } catch (e) { console.log(`[가사 번역] 번역 저장 실패: ${e.message}`); }
}
const lyricsHash = (text) => crypto.createHash('sha1').update(text).digest('hex');
function storeTranslation(text, engine, translations, title, artist) {
    translationStore.set(`${engine}:${lyricsHash(text)}`, { translations, title: title || '', artist: artist || '', usedAt: Date.now() });
    saveTranslationStore();
}

const { execFile } = require('child_process');

// ─── Gemini 번역 (무료 등급 키가 있으면, 구글 번역을 먼저 보여 준 뒤 곡 전체 문맥을 이해한 번역으로 바꿔 끼움) ───
// 기계번역(구글 등)은 「せーの」(하나 둘 셋 하는 구령)를 "세노", キャッチボール를 "캡처"로 옮기는 등 가사 속 구령·비유를 자주 틀림
//   LLM은 곡 전체를 읽고 뜻을 옮기므로 이런 오류가 적음. 대신 몇 초 걸리므로 화면에는 빠른 번역을 먼저 붙이고,
//   renderer가 /translate-refine으로 다시 요청해 Gemini 번역이 오면 바꿔 끼우고 저장 (다음부터는 바로 Gemini 번역)
//   무료 등급: 분당·하루 요청 수 제한이 있음 (한도는 Google AI Studio에서 확인). 넘으면(429) 가벼운 모델로, 그것도 막히면 잠시 쉼
//   키: 설정 창에 저장한 키 > 실행 시 환경 변수 > 셸 설정(~/.zshrc)의 GEMINI_API_KEY
const GEMINI_ENDPOINT = (model) => `https://generativelanguage.googleapis.com/v1beta/models/${model}`;
const GEMINI_MODELS = [
    { id: 'gemini-3.8-flash', thinking: 'LOW' },       // 무료 등급 Flash 중 가장 똑똑한 모델 (thinking은 낮게: 번역이라 깊게 생각할 필요 없고 빨라짐)
    { id: 'gemini-3.5-flash-lite', thinking: 'MINIMAL' }, // 위 모델 한도를 다 쓰면 (무료, 더 가볍고 빠름)
];
// 3.8 Flash는 무료 등급 요청이 몰리면 503(high demand)을 내거나, 답이 수십 초(최대 1분 넘게) 늦어짐
//   → 뒤에 쓸 수 있는 모델이 있으면 이 시간까지만 기다리고 다음 모델(Lite)로 넘어감
//   지금 듣는 곡은 짧게, 다음 곡 미리 번역은 여유 있게. 마지막 모델은 넘어갈 곳이 없으니 끝까지 기다림
const GEMINI_WAIT_MS = { now: 15000, prefetch: 60000, last: 90000 };
const GEMINI_KEY_RE = /^[0-9A-Za-z_\-.]{20,300}$/; // 새 키(인증 키)는 AQ.로, 예전 키는 AIza로 시작
let geminiShellPromise = null;
function getGeminiKey() {
    const key = process.env.GEMINI_API_KEY || '';
    if (key) return Promise.resolve(key);
    if (!geminiShellPromise) {
        geminiShellPromise = new Promise(resolve => {
            if (process.platform === 'win32') return resolve('');
            execFile(process.env.SHELL || '/bin/zsh', ['-ic', 'printf "%s\\n" "$GEMINI_API_KEY"'], { timeout: 5000 }, (err, stdout) => {
                const k = String(stdout || '').trim().split('\n').pop()?.trim() || '';
                resolve(GEMINI_KEY_RE.test(k) ? k : '');
            });
        });
    }
    return geminiShellPromise;
}
const geminiCooldownUntil = new Map(); // 모델 → 이 시각까지 요청하지 않음 (429, 연속 실패)
const geminiModelError = new Map(); // 모델 → 최근 오류 { status, message, at } (설정 창에 표시)
const geminiFailStreak = new Map(); // 모델 → 연속 실패 횟수 (한도 초과 제외)
const GEMINI_FAIL_STREAK_MAX = 2;   // 이만큼 연달아 실패하면 그 모델은 잠시 건너뜀 (곡마다 실패를 기다리지 않게)
const GEMINI_FAIL_PAUSE_MS = 30 * 60 * 1000;
let geminiLastError = null; // 'auth' | 'quota' | null — 설정 창 안내용
let geminiBadKey = ''; // 맞지 않는 것으로 확인된 키 (키를 바꾸기 전까지 다시 보내지 않음)
// 사용량 (설정 창): Gemini는 키로 남은 한도를 알려 주지 않아 이 앱이 보낸 요청을 셈 (Google 기준 하루 = 태평양 시간)
//   requests: 모델별 요청 수 (실패한 요청도 한도에 들어가므로 셈), songs: 번역한 곡 수, input/output: 토큰
const geminiUsageFile = path.join(path.dirname(translationStoreFile), 'gemini-usage.json');
const geminiDay = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
let geminiUsage = { day: geminiDay(), requests: {}, songs: 0, input: 0, output: 0 };
try { geminiUsage = { ...geminiUsage, ...JSON.parse(fs.readFileSync(geminiUsageFile, 'utf8')) }; } catch (e) { }
function currentGeminiUsage() {
    if (geminiUsage.day !== geminiDay()) geminiUsage = { day: geminiDay(), requests: {}, songs: 0, input: 0, output: 0 };
    return geminiUsage;
}
function addGeminiUsage({ model, input = 0, output = 0, song = false }) {
    const u = currentGeminiUsage();
    if (model) u.requests[model] = (u.requests[model] || 0) + 1;
    u.input += input; u.output += output;
    if (song) u.songs++;
    try { fs.mkdirSync(path.dirname(geminiUsageFile), { recursive: true }); fs.writeFileSync(geminiUsageFile, JSON.stringify(u)); } catch (e) { }
}
const geminiAvailable = () => GEMINI_MODELS.some(m => (geminiCooldownUntil.get(m.id) || 0) <= Date.now());
// 하루 한도는 태평양 시간 자정에 초기화 → 넉넉하게 다음 날 08:00 UTC까지 쉼
function nextGeminiDayReset() {
    const d = new Date(); d.setUTCHours(8, 0, 0, 0);
    if (d.getTime() <= Date.now()) d.setUTCDate(d.getUTCDate() + 1);
    return d.getTime();
}
const GEMINI_PROMPT = [
    'You translate song lyrics into natural Korean for on-screen subtitles shown under each original line.',
    'You receive the song title, the artist and a JSON array of lyric lines from one song. Return a JSON array with exactly the same number of items: item i is the Korean translation of line i.',
    'Read the whole song first and translate with its context, story, tone and imagery in mind. Keep consistent pronouns through the song.',
    'Sentence endings (종결어미) must be unified across the whole song. Pick ONE speech level for the song and use it on every line: casual 반말 (해체, e.g. -어/-아, -야, -지, -네, -거야, -자) by default, as song lyrics usually are; use polite 해요체 (-요) only if the original song is clearly polite throughout. Never mix 반말 with -요 or -습니다 endings, and never use the plain written style (-다, -는다, -았다) for sentence endings. Lines that are not full sentences (noun phrases, fragments) may stay as they are without adding an ending.',
    'Translate meaning, not sound. Interjections, count-ins, calls and onomatopoeia get their natural Korean equivalent (for example the Japanese count-in 「せーの」 means "하나 둘 셋"). Loanwords written in katakana get the Korean word for what they mean. Metaphors and idioms keep their sense in natural Korean.',
    'Never merge, split, reorder or skip lines, even when a sentence continues across lines: translate each line so it reads naturally on its own while following the sentence.',
    'Write only the translation: no notes, no romanization, no quotation of the original. Keep brackets and quotation marks that the original line has.',
    'Every line that contains words in a language other than Korean must be translated, even in a song that is partly Korean (K-pop songs often have English lines: translate those English lines too) and even when the line ends with a vocalization such as "ay" or "ooh" (keep the vocalization, translate the rest). Lines in parentheses (background vocals) are translated too. For a line that mixes Korean and another language, translate the non-Korean part and keep the Korean part.',
    'Return a line unchanged only when it is entirely Korean already, or consists only of vocalizations with no meaning (such as "la la la", "oh", "ooh", "ay", "yeah") or a name.',
].join('\n');
// 프롬프트를 바꾸면 올림: 이전 프롬프트로 저장한 Gemini 번역은 키가 있으면 다시 번역 (그동안은 빠른 번역으로 씀)
//   2: 곡 전체 종결어미 통일 (반말 기본)
//   3: 한국어가 섞인 곡의 영어 줄, "ay"로 끝나는 줄, 괄호 줄도 빠짐없이 번역 (+ 빠진 줄은 구글 번역으로 채움)
const GEMINI_PROMPT_VERSION = 3;

// 번역이 있어야 하는 줄: 한글이 없고, 외국어 단어가 있으며, 뜻 없는 소리("ooh", "ay", "la la")만으로 된 줄이 아님
const VOCAL_WORD = /^(o+h+|o+|a+h+|a+y+|e+y+|ye+a+h+|yeah|hey+|la+|na+|da+|woo+|wo+ah|whoa|uh+|mm+|hm+|ha+|eh+|yo+|huh|ooh|uh-huh|baby)$/i;
function lineNeedsTranslation(line) {
    if (/[\uAC00-\uD7A3]/.test(line)) return false;
    const words = (line.match(/[\p{L}]+/gu) || []).filter(w => w.length >= 2 || /[\u3040-\u30FF\u4E00-\u9FFF]/.test(w));
    return words.some(w => !VOCAL_WORD.test(w));
}

async function geminiRequest(key, model, lines, title, artist, timeout = GEMINI_WAIT_MS.last) {
    const body = {
        systemInstruction: { parts: [{ text: GEMINI_PROMPT }] },
        contents: [{ role: 'user', parts: [{ text: `Title: ${title || ''}\nArtist: ${artist || ''}\nLines (${lines.length}):\n${JSON.stringify(lines)}` }] }],
        generationConfig: {
            responseMimeType: 'application/json',
            // 줄 수 제한(minItems/maxItems)은 줄마다 규칙이 늘어나 긴 곡에서 요청이 거절될 수 있어 넣지 않고, 받은 뒤 줄 수를 확인
            responseJsonSchema: { type: 'array', items: { type: 'string' } },
            thinkingConfig: { thinkingLevel: model.thinking },
        },
    };
    let data;
    try {
        ({ data } = await axios.post(`${GEMINI_ENDPOINT(model.id)}:generateContent`, body, {
            headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, timeout,
        }));
    } catch (e) {
        if (e.response) addGeminiUsage({ model: model.id });
        throw e;
    }
    const meta = data?.usageMetadata || {};
    addGeminiUsage({ model: model.id, input: meta.promptTokenCount || 0, output: (meta.candidatesTokenCount || 0) + (meta.thoughtsTokenCount || 0) });
    const text = (data?.candidates?.[0]?.content?.parts || []).filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('');
    let arr;
    try { arr = JSON.parse(text); } catch (e) { throw new Error('gemini: JSON이 아닌 답'); }
    if (!Array.isArray(arr) || arr.length !== lines.length) throw new Error(`gemini: 줄 수가 다름 (${Array.isArray(arr) ? arr.length : '-'}/${lines.length})`);
    return arr.map(t => String(t ?? '').trim());
}

// 줄 목록 → 번역 목록. 모델마다 시도하고, 모두 실패하면 throw
async function geminiTranslateLines(key, lines, title, artist, prefetch = false) {
    let lastErr = null;
    for (const [i, model] of GEMINI_MODELS.entries()) {
        if ((geminiCooldownUntil.get(model.id) || 0) > Date.now()) continue;
        const hasNext = GEMINI_MODELS.slice(i + 1).some(m => (geminiCooldownUntil.get(m.id) || 0) <= Date.now());
        const wait = !hasNext ? GEMINI_WAIT_MS.last : prefetch ? GEMINI_WAIT_MS.prefetch : GEMINI_WAIT_MS.now;
        try {
            const t0 = Date.now();
            const out = await geminiRequest(key, model, lines, title, artist, wait);
            geminiLastError = null;
            geminiFailStreak.set(model.id, 0);
            geminiModelError.delete(model.id);
            console.log(`[가사 번역] Gemini ${model.id} 응답 ${Date.now() - t0}ms`);
            return { results: out, model: model.id };
        } catch (e) {
            lastErr = e;
            const status = e.response?.status;
            const err = e.response?.data?.error;
            if (status === 400 && /API key/i.test(err?.message || '') || status === 401 || status === 403) {
                geminiLastError = 'auth';
                geminiBadKey = key;
                throw e; // 키 문제: 다른 모델도 같음
            }
            if (status === 429) {
                const detail = JSON.stringify(err?.details || []);
                const perDay = /PerDay/i.test(detail);
                const retry = Number((detail.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/) || [])[1]);
                geminiCooldownUntil.set(model.id, perDay ? nextGeminiDayReset() : Date.now() + Math.max(30, Math.min(retry || 60, 600)) * 1000);
                console.log(`[가사 번역] Gemini ${model.id} ${perDay ? '오늘 무료 한도 초과' : '요청이 많음'} → ${perDay ? '내일' : '잠시 뒤'}까지 다음 모델로`);
                if (!geminiAvailable()) geminiLastError = perDay ? 'quota' : null;
                continue;
            }
            const timedOut = !e.response && (e.code === 'ECONNABORTED' || e.code === 'ETIMEDOUT');
            const message = timedOut ? `${wait / 1000}초 안에 답이 없음 (Gemini 서버가 바쁨)` : String(err?.message || e.message || '').slice(0, 200);
            geminiModelError.set(model.id, { status: status || e.code || '', message, at: Date.now() });
            const streak = (geminiFailStreak.get(model.id) || 0) + 1;
            geminiFailStreak.set(model.id, streak);
            console.log(`[가사 번역] Gemini ${model.id} 실패 (${status || e.code || ''}${message ? `: ${message}` : ''})${streak >= GEMINI_FAIL_STREAK_MAX ? ` → ${streak}번 연속 실패, 30분 동안 다음 모델로` : ''}`);
            if (streak >= GEMINI_FAIL_STREAK_MAX && GEMINI_MODELS.some(m => m.id !== model.id && (geminiCooldownUntil.get(m.id) || 0) <= Date.now())) {
                geminiCooldownUntil.set(model.id, Date.now() + GEMINI_FAIL_PAUSE_MS);
                geminiFailStreak.set(model.id, 0);
            }
        }
    }
    throw lastErr || new Error('gemini: 쓸 수 있는 모델 없음 (한도)');
}
// 503(모델 과부하)·500·시간 초과는 잠깐 뒤 다시 하면 대개 됨 → 두 모델을 차례로, 간격을 늘려 가며 최대 3번
const GEMINI_RETRY_DELAYS = [0, 4000, 12000];
const geminiTransient = (e) => [500, 502, 503, 504].includes(e.response?.status) || e.code === 'ECONNABORTED' || e.code === 'ETIMEDOUT' || e.code === 'ECONNRESET';
async function geminiTranslateWithRetry(key, lines, title, artist, prefetch = false) {
    let lastErr;
    for (const wait of GEMINI_RETRY_DELAYS) {
        if (wait) {
            console.log(`[가사 번역] Gemini가 바쁨 → ${wait / 1000}초 뒤 다시`);
            await new Promise(r => setTimeout(r, wait));
        }
        try { return await geminiTranslateLines(key, lines, title, artist, prefetch); }
        catch (e) { lastErr = e; if (!geminiTransient(e)) throw e; }
    }
    lastErr.busy = true;
    throw lastErr;
}

const geminiInflight = new Map(); // 같은 곡을 동시에 두 번 보내지 않게 (다음 곡 미리 번역 + 곡 시작)
// stale: 이전 프롬프트로 번역한 것 (다시 번역할 대상)
function getStoredGemini(text) {
    const item = translationStore.get(`gemini:${lyricsHash(text)}`);
    if (!item) return null;
    item.usedAt = Date.now(); saveTranslationStore();
    return { translations: item.translations, stale: (item.pv || 1) < GEMINI_PROMPT_VERSION };
}

app.post('/translate-refine', async (req, res) => {
    const lines = Array.isArray(req.body?.lines) ? req.body.lines.map(l => String(l ?? '')) : [];
    if (lines.length === 0 || isKoreanLyrics(lines)) return res.json({ skip: true });
    const text = lines.join('\n');
    const stored = getStoredGemini(text);
    if (stored && !stored.stale) return res.json({ translations: stored.translations });
    const key = await getGeminiKey();
    if (!key) return res.json({ error: 'no_key' });
    if (key === geminiBadKey) return res.json({ error: 'auth' });
    if (!geminiAvailable()) return res.json({ error: 'quota' });
    const h = lyricsHash(text);
    if (!geminiInflight.has(h)) {
        geminiInflight.set(h, (async () => {
            const unique = [...new Set(lines.filter(l => HAS_LETTER.test(l)))];
            const t0 = Date.now();
            const { results, model } = await geminiTranslateWithRetry(key, unique, req.body.title, req.body.artist, !!req.body.prefetch);
            const byLine = new Map(unique.map((line, i) => [line, results[i]]));
            // Gemini가 빠뜨린 줄(빈 번역, 원문 그대로)인데 번역이 있어야 하는 줄은 구글 번역으로 채움
            const missed = unique.filter(l => { const tr = (byLine.get(l) || '').trim(); return (!tr || tr === l.trim()) && lineNeedsTranslation(l); });
            if (missed.length) {
                try {
                    const g = await googleTranslateLines(missed);
                    missed.forEach((l, i) => { const r = g[i]; if (r && r.lang !== 'ko' && r.tr.trim() && r.tr.trim() !== l.trim()) byLine.set(l, r.tr.trim()); });
                    console.log(`[가사 번역] Gemini가 빠뜨린 ${missed.length}줄은 구글 번역으로 채움: ${req.body.title || ''}`);
                } catch (e) { /* 채우지 못하면 빈 채로 */ }
            }
            // 번역해도 그대로인 줄(이름·감탄사 등)은 번역 줄을 붙이지 않음
            const translations = lines.map(line => { const tr = byLine.get(line) || ''; return tr && tr !== line.trim() ? tr : ''; });
            const missing = unique.filter(l => !byLine.get(l)).length;
            if (missing > unique.length / 2) throw new Error(`gemini: 빈 번역 ${missing}/${unique.length}줄`);
            storeTranslation(text, 'gemini', translations, req.body.title, req.body.artist);
            translationStore.get(`gemini:${lyricsHash(text)}`).pv = GEMINI_PROMPT_VERSION;
            addGeminiUsage({ song: true });
            console.log(`[가사 번역] ✨ Gemini(${model}) ${req.body.prefetch ? '⏭️ 다음 곡 ' : ''}${req.body.title || ''} ${unique.length}줄 ${Date.now() - t0}ms`);
            return translations;
        })().finally(() => geminiInflight.delete(h)));
    }
    try {
        res.json({ translations: await geminiInflight.get(h) });
    } catch (e) {
        res.json({ error: geminiLastError || (e.busy ? 'busy' : 'failed') });
    }
});

// Gemini 키 상태 (설정 창). ?check=1: 키가 맞는지 확인 (모델 정보만 읽음, 번역 한도를 쓰지 않음)
app.get('/gemini-status', async (req, res) => {
    const key = await getGeminiKey();
    if (!key) return res.json({ set: false });
    if (req.query.check) {
        try {
            await axios.get(GEMINI_ENDPOINT(GEMINI_MODELS[0].id), { headers: { 'x-goog-api-key': key }, timeout: 10000 });
            geminiLastError = null;
            geminiBadKey = '';
        } catch (e) {
            const status = e.response?.status;
            geminiLastError = status === 400 || status === 401 || status === 403 ? 'auth' : 'failed';
            if (geminiLastError === 'auth') geminiBadKey = key;
        }
    }
    const u = currentGeminiUsage();
    res.json({
        set: true,
        error: key === geminiBadKey ? 'auth' : geminiLastError === 'auth' ? null : geminiLastError || (geminiAvailable() ? null : 'quota'),
        songs: u.songs, input: u.input, output: u.output,
        // 모델별 오늘 요청 수, 오늘 한도를 넘어 쉬는 중인지
        models: GEMINI_MODELS.map(m => ({ id: m.id, requests: u.requests[m.id] || 0, limited: (geminiCooldownUntil.get(m.id) || 0) > Date.now(), lastError: geminiModelError.get(m.id) || null })),
        logFile: path.join(path.dirname(translationStoreFile), 'linea.log'),
    });
});

app.post('/translate', async (req, res) => {
    const lines = Array.isArray(req.body?.lines) ? req.body.lines.map(l => String(l ?? '')) : [];
    if (lines.length === 0) return res.json({ translations: [] });
    const cacheKey = lines.join('\n');
    if (isKoreanLyrics(lines)) return res.json({ skip: true });
    // Gemini로 번역해 둔 곡이면 그대로 (가장 정확한 번역)
    const storedGemini = getStoredGemini(cacheKey);
    // Gemini 키가 있으면 빠른 번역을 보여 준 뒤 renderer가 /translate-refine으로 다시 요청 (refine)
    const geminiKey = await getGeminiKey();
    const refine = !!geminiKey && geminiKey !== geminiBadKey && geminiAvailable();
    // 이전 프롬프트로 번역한 것이면, 다시 번역할 수 있을 때는 빠른 번역처럼 먼저 보여 주고 새로 번역
    if (storedGemini && (!storedGemini.stale || !refine)) {
        console.log(`[가사 번역] 💾 저장된 Gemini 번역 사용: ${req.body.title || ''}`);
        return res.json({ translations: storedGemini.translations, engine: 'gemini' });
    }
    if (storedGemini) return res.json({ translations: storedGemini.translations, refine });
    if (translationCache.has(cacheKey)) return res.json({ ...translationCache.get(cacheKey), refine });

    // 글자가 있는 줄만, 같은 줄은 한 번만 번역 (♪, 빈 줄, 반복되는 후렴 등)
    const unique = [...new Set(lines.filter(l => HAS_LETTER.test(l)))];
    try {
        const t0 = Date.now();
        const results = await googleTranslateLines(unique);
        const byLine = new Map(unique.map((line, i) => [line, results[i]]));
        const translations = lines.map(line => {
            const r = byLine.get(line);
            // 한국어 줄이거나 번역해도 그대로인 줄(고유명사 등)은 번역 줄을 붙이지 않음
            return r && r.lang !== 'ko' && r.tr.trim() && r.tr.trim() !== line.trim() ? r.tr.trim() : '';
        });
        // 다시 요청해도 절반 넘게 비면 실패로 알림 (위젯이 "잠시 후 다시" 안내). 일부만 비면 있는 만큼 보여 주되 저장하지 않음 (다음에 다시 받게)
        if (results.missing > unique.length / 2) {
            console.log(`[가사 번역] 실패: 구글이 빈 번역을 돌려줌 (${results.missing}/${unique.length}줄)`);
            // 구글이 막혀도 Gemini 키가 있으면 Gemini 번역은 받아 볼 수 있게
            return res.json({ error: 'failed', refine });
        }
        const body = { translations };
        // 구글 번역은 파일에 저장하지 않고, 앱이 켜져 있는 동안만 메모리에 둠
        if (results.missing === 0) cacheSet(translationCache, cacheKey, body);
        console.log(`[가사 번역] ✅ ${req.body.prefetch ? '⏭️ 다음 곡 ' : ''}${req.body.title || ''} ${unique.length}줄 ${Date.now() - t0}ms${results.missing ? ` (빈 번역 ${results.missing}줄)` : ''}`);
        res.json({ ...body, refine });
    } catch (e) {
        console.log(`[가사 번역] 실패: ${e.response?.status || e.message}`);
        res.json({ error: e.response?.status === 429 ? 'rate_limited' : 'failed', refine });
    }
});

// ─── 오디오 비주얼라이저 릴레이 ───────────────────────────
const wss = new WebSocket.Server({ port: WS_PORT, host: '127.0.0.1' }); // 이 컴퓨터 안에서만 접속 (브라우저 → 위젯)

wss.on('connection', (ws) => {
    ws.on('message', (message) => {
        try {
            const data = JSON.parse(message);
            if (data.type === 'register_renderer') {
                rendererSockets.add(ws);
            } else if (data.type === 'eq_data') {
                const text = JSON.stringify(data);
                for (const socket of rendererSockets) if (socket.readyState === WebSocket.OPEN) socket.send(text);
            }
        } catch (e) { }
    });
    ws.on('close', () => rendererSockets.delete(ws));
});

app.listen(PORT, '127.0.0.1', () => {
    console.log(`[HTTP] 통합 서버 실행 중: http://127.0.0.1:${PORT}`);
    console.log(`[ WS ] WebSocket 실행 중: ws://127.0.0.1:${WS_PORT}`);
});