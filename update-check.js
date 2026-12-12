// ─── 새 버전 확인 (Linea, Linea Player 공용) ─────────────────
// 켤 때와 6시간마다 GitHub의 최신 릴리즈 버전을 이 앱 버전과 비교
//   - Windows 설치형: electron-updater로 새 버전을 백그라운드에서 받아 두고, 앱을 끌 때(또는 "다시 시작해서 업데이트") 설치
//   - macOS, Windows 설치 없이 실행(포터블): 자동 설치가 안 됨 (macOS는 Apple 개발자 서명이 있어야 함)
//     → 설정 창·트레이 메뉴에 "새 버전 받기"를 보여 주고 누르면 릴리즈 페이지를 엶
// 새 버전을 처음 찾으면 시스템 알림을 한 번 띄움 (버전마다 한 번만)
const { app, shell, Notification } = require('electron');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const REPO = 'Saynotrue/Linea';
const RELEASE_PAGE = `https://github.com/${REPO}/releases/latest`;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

const state = {
    current: app.getVersion(),
    latest: null,
    available: false,
    autoInstall: false, // Windows 설치형: 받아 두었다가 자동 설치
    downloading: false,
    downloaded: false,
    error: null,
};
const listeners = new Set();
const emit = () => listeners.forEach(fn => { try { fn({ ...state }); } catch (e) { } });

// "1.4.10" > "1.4.9"처럼 숫자로 비교
function isNewer(latest, current) {
    const a = String(latest).split('.').map(n => parseInt(n, 10) || 0);
    const b = String(current).split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
    }
    return false;
}

const canAutoInstall = () => process.platform === 'win32' && app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR;

let autoUpdater = null;
function startAutoDownload() {
    if (autoUpdater || !canAutoInstall()) return;
    try {
        ({ autoUpdater } = require('electron-updater'));
    } catch (e) { return; }
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = { info: (m) => console.log(`[업데이트] ${m}`), warn: (m) => console.log(`[업데이트] ${m}`), error: (m) => console.log(`[업데이트] 오류: ${m}`), debug: () => { } };
    autoUpdater.on('download-progress', () => { if (!state.downloading) { state.downloading = true; emit(); } });
    autoUpdater.on('update-downloaded', (info) => {
        state.downloading = false;
        state.downloaded = true;
        state.latest = info?.version || state.latest;
        console.log(`[업데이트] ${state.latest} 받아 둠 → 앱을 끄면 설치`);
        emit();
    });
    autoUpdater.on('error', (e) => {
        // 자동 설치가 안 되면 다운로드 링크로 안내 (릴리즈 페이지)
        console.log(`[업데이트] 자동으로 받지 못함: ${e?.message || e}`);
        state.downloading = false;
        state.autoInstall = false;
        emit();
    });
    state.autoInstall = true;
    autoUpdater.checkForUpdates().catch(() => { });
}

// 새 버전 알림은 버전마다 한 번만 (껐다 켤 때마다 뜨지 않게)
const notifiedFile = () => path.join(app.getPath('userData'), 'update-notified.json');
function notifyOnce(key, title, body, onClick) {
    let seen = [];
    try { seen = JSON.parse(fs.readFileSync(notifiedFile(), 'utf8')); } catch (e) { }
    if (seen.includes(key) || !Notification.isSupported()) return;
    try {
        const n = new Notification({ title, body, silent: true });
        if (onClick) n.on('click', onClick);
        n.show();
        fs.writeFileSync(notifiedFile(), JSON.stringify([...seen, key].slice(-20)));
    } catch (e) { }
}

async function check() {
    try {
        const { data } = await axios.get(`https://api.github.com/repos/${REPO}/releases/latest`, {
            headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Linea-update-check' },
            timeout: 10000,
        });
        const latest = String(data?.tag_name || '').replace(/^v/i, '');
        if (!latest) return;
        state.latest = state.downloaded ? state.latest : latest;
        state.available = isNewer(latest, state.current);
        state.error = null;
        if (state.available) {
            console.log(`[업데이트] 새 버전 ${latest} (지금 ${state.current})`);
            startAutoDownload();
            notifyOnce(`app:${latest}`, `${app.getName()} 새 버전(${latest})이 나왔어요`,
                canAutoInstall() ? '백그라운드에서 받아 두고, 앱을 끌 때 설치해요.' : '트레이 아이콘 → "새 버전 받기"를 눌러 받을 수 있어요.',
                canAutoInstall() ? null : openDownload);
        }
    } catch (e) {
        state.error = e.response?.status ? `HTTP ${e.response.status}` : (e.code || e.message);
    }
    emit();
}

function openDownload() {
    shell.openExternal(RELEASE_PAGE);
}

// 받은 업데이트를 바로 설치 (Windows 설치형). 받지 않았으면 릴리즈 페이지
function installOrOpen() {
    if (state.downloaded && autoUpdater) {
        app.isQuiting = true;
        autoUpdater.quitAndInstall();
        return;
    }
    openDownload();
}

function startUpdateCheck() {
    if (!app.isPackaged) return; // 개발 중(npm start)에는 확인하지 않음
    setTimeout(check, 5000); // 앱이 다 켜진 뒤
    setInterval(check, CHECK_EVERY_MS);
}

module.exports = {
    startUpdateCheck,
    getUpdateState: () => ({ ...state }),
    onUpdateState: (fn) => listeners.add(fn),
    installOrOpen,
    openDownload,
    notifyOnce,
    RELEASE_PAGE,
};
