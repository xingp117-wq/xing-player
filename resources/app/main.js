const { app, BrowserWindow, Menu, dialog, ipcMain, screen, Tray, shell, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { TextDecoder } = require('util');
const { fileURLToPath, pathToFileURL } = require('url');
const { execFile, execFileSync } = require('child_process');
const crypto = require('crypto');
const zlib = require('zlib');

// 允许启动后无需点击即可自动放歌（设置里可关）
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// Win11 任务栏媒体控制条要归属到本程序（portable 免安装版尤其关键）
try { app.setAppUserModelId('com.xing.player'); } catch (e) {}

// 单实例锁：只允许开一个播放器。再双击 Xing.exe 时不新开窗口，而是把已有窗口唤到前台。
const gotSingleInstanceLock = app.requestSingleInstanceLock();
// 通过「打开方式」双击 mp3 传入的文件路径：先排队，等渲染层就绪后发给播放器自动播放
const OPEN_EXTS = new Set(['.mp3', '.m4a', '.m4b', '.aac', '.ogg', '.oga', '.opus', '.wav', '.flac', '.webm', '.weba',
  '.wma', '.ape', '.wv', '.tak', '.dsf', '.dff', '.mka', '.aif', '.aiff', '.amr', '.mpc', '.tta', '.lrc']);
let pendingOpenFiles = [];
let rendererReady = false;
function collectOpenFiles(argv){
  const out = [];
  for (const a of (argv || []).slice(1)) {
    if (!a || a.startsWith('-')) continue;
    let p = a;
    if (/^file:\/\//i.test(p)) { try { p = fileURLToPath(p); } catch (e) { continue; } }
    try { p = path.resolve(p); } catch (e) { continue; }
    if (!OPEN_EXTS.has(path.extname(p).toLowerCase())) continue;
    try { if (fs.statSync(p).isFile()) out.push(p); } catch (e) {}
  }
  return out;
}
function queueOpenFiles(paths){
  if (!paths || !paths.length) return;
  pendingOpenFiles.push(...paths);
  flushOpenFiles();
}
function flushOpenFiles(){
  if (!rendererReady || !win || win.isDestroyed() || !pendingOpenFiles.length) return;
  const batch = pendingOpenFiles.splice(0);
  try { win.webContents.send('open-files', batch); } catch (e) { pendingOpenFiles.unshift(...batch); }
}
if (!gotSingleInstanceLock) {
  app.quit(); // 已有实例在跑，本实例直接退出
} else {
  app.on('second-instance', (event, argv) => {
    queueOpenFiles(collectOpenFiles(argv));
    const target = (win && !win.isDestroyed()) ? win : BrowserWindow.getAllWindows()[0];
    if (target) {
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
    } else {
      createWindow();
    }
  });
}

// 任务栏媒体控制条封面：把本地封面读成 data URL（Windows 媒体会话不认 file://）
ipcMain.handle('cover-data-url', async (event, coverUrl) => {
  try {
    if (!coverUrl) return null;
    let p = String(coverUrl);
    if (p.startsWith('file:///')) p = decodeURIComponent(p.slice(8)).replace(/\//g, path.sep);
    if (!fs.existsSync(p)) return null;
    const ext = path.extname(p).toLowerCase().replace('.', '');
    const mime = ext === 'jpg' ? 'jpeg' : (ext === 'svg' ? 'svg+xml' : ext);
    return `data:image/${mime};base64,${fs.readFileSync(p).toString('base64')}`;
  } catch (e) { return null; }
});

// 响度扫描：把本地音频读成 ArrayBuffer 交给渲染进程解码算响度
ipcMain.handle('read-audio-file', async (event, src) => {
  try {
    if (!src) return null;
    let p = String(src);
    if (p.startsWith('file:///')) p = decodeURIComponent(p.slice(8)).replace(/\//g, path.sep);
    if (!fs.existsSync(p)) return null;
    const buf = fs.readFileSync(p);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  } catch (e) { return null; }
});

// ============ 封面扩展名（同名封面 / 歌手名封面通用） ============
const COVER_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif'];

// 在歌曲所在目录、曲库根、曲库「封面」目录里找一张封面图（先按 base 同名，返回 file:// URL）
function findCover(base, songDir){
  if(!base) return null;
  const dirs = [songDir, LIBRARY_DIR, path.join(LIBRARY_DIR, '封面')].filter(Boolean);
  for (const dir of dirs){
    for (const cext of COVER_EXTS){
      const cp = path.join(dir, base + cext);
      if (fs.existsSync(cp)) return 'file:///' + encodeURI(cp.replace(/\\/g, '/'));
    }
  }
  return null;
}

// 把「歌名 - 歌手」拆成标题与歌手后缀，方便歌词按纯歌名匹配、界面分开显示歌名/歌手
function splitSongStem(stem){
  const s = String(stem || '');
  const m = s.match(/^(.+?)\s*[-—]\s*([^-—]{2,24})$/);
  if (!m) return { title: s, suffix: '' };
  const suffix = m[2].trim();
  if (/^\d+$/.test(suffix)) return { title: s, suffix: '' };
  return { title: m[1].trim(), suffix };
}
// 歌词候选名：同时兼容「完整文件名.lrc」与「纯歌名.lrc」（改名为「歌名 - 歌手」后歌词照样认）
function lrcCandidates(stem, folderHint){
  const { title, suffix } = splitSongStem(stem);
  const out = [];
  const add = n => { if (n && !out.includes(n)) out.push(n); };
  if (folderHint) add(stem + '-' + folderHint + '.lrc');
  add(stem + '.lrc');
  if (folderHint) add(title + '-' + folderHint + '.lrc');
  if (suffix) add(title + '-' + suffix + '.lrc');
  if (title !== stem) add(title + '.lrc');
  return out;
}

// 通用歌手识别：映射表 → lrc 的 [ar:] → 文件名「-歌手」后缀 → 文件夹名
// 新歌没进映射表也能自动认出：放进「任贤齐」文件夹、或歌词带 [ar:任贤齐]、或文件名带 -任贤齐 都行
function guessArtist(stem, folderHint, lrc, suffix){
  const m = (lrc || '').match(/^\s*\[(?:ar|artist):([^\]]+)\]/im);
  if (m && m[1].trim() && !/^(群星|各种|未知|va|various artists?)$/i.test(m[1].trim())) return m[1].trim();
  // 从歌词正文的「歌手名 xxx」行识别（在线歌词常把歌手写成正文而非 [ar:] 标签）
  // 兼容两种写法：[00:03.00]歌手名 张信哲 / [00:00.00]歌曲名 xxx 歌手名 张韶涵
  const sm = (lrc || '').match(/^\s*\[[^\]]*\][^\[\]]*?歌手名[：:\s]+([^\s\[\]]+)/im);
  if (sm && sm[1].trim()) return sm[1].trim();
  // 歌词头部常见的「歌名 - 歌手」：宁夏 - 梁静茹 / 欧若拉 - 张韶涵 (Angela Zhang)
  // 只看前 8 行，避免正文里的破折号误判；括号里的英文名不取
  const head = (lrc || '').split(/\r?\n/).slice(0, 8);
  for (const line of head) {
    const dm = line.match(/^\s*\[\d{1,2}:\d{2}(?:\.\d+)?\]\s*[^\-\]\[]{1,40}\s*[-—]\s*([^\(\)\[\]]{2,24})/);
    if (!dm) continue;
    const a = dm[1].trim().replace(/\s*\([^)]*\)\s*$/, '').trim();
    if (a && !/^(作词|作曲|编曲|词|曲|演唱|歌手|歌曲名)/.test(a)) return a;
  }
  if (suffix && !/^(群星|各种|未知|其他歌手|va|various artists?)$/i.test(suffix)) return suffix;
  if (folderHint && folderHint !== '封面' && !folderHint.startsWith('_') && folderHint.length <= 10 && !/^\d+$/.test(folderHint)) return folderHint;
  const suf = stem.match(/[-—_]([^-—_]{2,12})$/);
  if (suf) return suf[1];
  return '';
}
// 一次拿到标题、歌手 + 封面（曲库扫描与「添加本地音频」共用）
function guessTrackMeta(stem, folderHint, lrc, songDir){
  const sp = splitSongStem(stem);
  const artist = guessArtist(sp.title, folderHint, lrc, sp.suffix);
  const cover = findCover(stem, songDir) || (sp.title !== stem ? findCover(sp.title, songDir) : null) || (artist ? findCover(artist, songDir) : null);
  return { title: sp.title, artist: artist, cover: cover };
}

const SINGER_MAP = {};
const ALBUM_MAP = {};

// ============ 便携模式探测（拷到U盘换电脑也能用） ============
// 播放器根目录下有「歌曲」文件夹 → 曲库跟着程序走；有「数据」文件夹 → 配置也跟着走。
// 两者都没有时默认使用系统「音乐」文件夹，配置在 AppData，不影响现有使用。
const APP_ROOT = path.join(__dirname, '..', '..');
const PORTABLE_LIB = path.join(APP_ROOT, '歌曲');
const PORTABLE_DATA = path.join(APP_ROOT, '数据');
const portableLib = fs.existsSync(PORTABLE_LIB);
if (fs.existsSync(PORTABLE_DATA)) {
  try { app.setPath('userData', PORTABLE_DATA); } catch (e) {}
}

let win;
let tray = null;
let isQuitting = false;
let lastMiniState = { name: 'Xing 离线音乐', artist: '', playing: false, color: ['#7c6cff', '#ff6ba8'] };

function createWindow() {
  rendererReady = false;
  const wc = readJson('wave-winctl.json', { alwaysOnTop: false });
  win = new BrowserWindow({
    width: 1040,
    height: 720,
    minWidth: 760,
    minHeight: 560,
    title: 'Xing · 离线音乐播放器',
    backgroundColor: '#0e1020',
    icon: path.join(__dirname, 'icon.ico'),
    frame: false, // 自绘标题栏：顶部栏由渲染层绘制，颜色可跟随皮肤
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: false,
      plugins: true, // 允许内置 PDF 查看器渲染小说里的 PDF
      preload: path.join(__dirname, 'preload.js')
    }
  });
  if (wc.alwaysOnTop === true) win.setAlwaysOnTop(true);

  win.loadFile(path.join(__dirname, 'src', 'player.html'));
  win.webContents.on('did-finish-load', () => { rendererReady = true; flushOpenFiles(); });
  win.setMenuBarVisibility(false);

  win.on('closed', () => { win = null; });
  // 关主窗口 = 收进托盘，音乐继续、迷你条继续（可在托盘菜单真正退出）
  win.on('close', (e) => {
    if (!isQuitting) { e.preventDefault(); win.hide(); }
  });
}

// ================= 通用：用户数据目录下的小配置 =================
function cfgFile(name){ return path.join(app.getPath('userData'), name); }
function readJson(name, fallback){
  try { const p = cfgFile(name); if (!fs.existsSync(p)) return fallback; const o = JSON.parse(fs.readFileSync(p,'utf8')); return o && typeof o === 'object' ? o : fallback; }
  catch (e) { return fallback; }
}
function writeJson(name, o){
  try { fs.writeFileSync(cfgFile(name), JSON.stringify(o, null, 2), 'utf8'); return true; }
  catch (e) { return false; }
}
// ---- 文件对话框记住上次目录（列表选歌 / 菜单打开 / 添加文件夹 / 小说导入共用） ----
function lastDialogDir(){
  try {
    const d = readJson('wave-dialog-dir.json', {}).dir;
    if (typeof d === 'string' && d) {
      const nd = path.normalize(d); // Windows 对话框需要标准反斜杠路径
      if (fs.existsSync(nd)) return nd;
    }
  } catch (e) {}
  const lib = LIBRARY_DIR; // 首次没有记录时默认打开曲库目录
  return fs.existsSync(lib) ? lib : undefined;
}
function rememberDialogDir(filePaths){
  try {
    const p = Array.isArray(filePaths) && filePaths[0] ? path.dirname(filePaths[0]) : '';
    if (p && fs.existsSync(p)) writeJson('wave-dialog-dir.json', { dir: p });
  } catch (e) {}
}

// ---- "从列表移除"用的隐藏名单：只改名单，绝不改动/删除磁盘上的实际音频文件 ----
function hiddenFile(){ return cfgFile('wave-hidden-tracks.json'); }
function readHidden(){
  try {
    const p = hiddenFile();
    if (!fs.existsSync(p)) return [];
    const arr = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}
function writeHidden(arr){
  try { fs.writeFileSync(hiddenFile(), JSON.stringify(arr, null, 2), 'utf8'); return true; }
  catch (e) { return false; }
}

// ---- 曲库目录：便携模式读程序旁的「歌曲」文件夹；否则可在配置目录放 library-root.txt 指定曲库根目录；再否则读系统「音乐」文件夹（本地文件，不联网） ----
function resolveLibraryDir(){
  if (portableLib) return PORTABLE_LIB;
  try {
    const p = cfgFile('library-root.txt');
    if (fs.existsSync(p)) {
      const d = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').trim();
      if (d && fs.existsSync(d)) return d;
    }
  } catch (e) {}
  return path.join(os.homedir(), 'Music');
}
const LIBRARY_DIR = resolveLibraryDir();
// 浏览器内核原生支持的音频格式
const BASE_AUDIO_EXTS = ['.mp3', '.m4a', '.m4b', '.aac', '.ogg', '.oga', '.opus', '.wav', '.flac', '.webm', '.weba'];
// 需要 ffmpeg 解码的格式：程序旁（或 PATH 里）放了 ffmpeg.exe 即可播放，首次播放会转码为无损 FLAC 缓存
const FFMPEG_EXTS = ['.wma', '.ape', '.wv', '.tak', '.dsf', '.dff', '.mka', '.aif', '.aiff', '.amr', '.mpc', '.tta'];
const AUDIO_EXTS = BASE_AUDIO_EXTS.concat(FFMPEG_EXTS);
// 集中歌词文件夹：以下划线开头，扫描歌曲时自动跳过；仅在读取同名 .lrc 时作为来源之一
const LYRICS_DIR = path.join(LIBRARY_DIR, '_歌词');
const PALETTE = [
  ['#7c6cff', '#ff6ba8'], ['#38bdf8', '#818cf8'], ['#fb7185', '#f59e0b'],
  ['#34d399', '#22d3ee'], ['#a78bfa', '#f472b6'], ['#f59e0b', '#ef4444']
];

// ---- 曲库索引：只记录用户显式添加的文件/文件夹，启动时绝不主动全盘扫歌 ----
const LIB_INDEX_FILE = () => cfgFile('wave-library-index.json');
function loadIndex(){
  try {
    const p = LIB_INDEX_FILE();
    if (fs.existsSync(p)) {
      const o = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (o && typeof o === 'object' && o.tracks && typeof o.tracks === 'object')
        return { v: 1, roots: Array.isArray(o.roots) ? o.roots : [], tracks: o.tracks };
    }
  } catch (e) {}
  return { v: 1, roots: [], tracks: {} };
}
function saveIndex(idx){
  try { fs.writeFileSync(LIB_INDEX_FILE(), JSON.stringify(idx, null, 2), 'utf8'); return true; }
  catch (e) { return false; }
}
function colorForKey(key){
  let h = 0; for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
  return PALETTE[Math.abs(h) % PALETTE.length];
}
function keyForPath(abs){
  const rel = path.relative(path.resolve(LIBRARY_DIR), path.resolve(abs)).split(path.sep).join('/');
  if (!!rel && !rel.startsWith('..') && !/^[A-Za-z]:/.test(rel)) return rel;
  return 'abs:' + path.resolve(abs);
}
// 曲目 key → 绝对路径：'abs:' 开头是曲库外文件（绝对路径），其余是相对曲库目录的路径
function keyToAbs(key){
  const k = String(key || '');
  if (k.startsWith('abs:')) return k.slice(4);
  return path.join(LIBRARY_DIR, k);
}
// 允许曲库内相对 key 与 'abs:' 绝对 key；只拦截临时曲目、目录穿越和 Windows 非法字符
function keyAllowed(k){
  if (!k || k.startsWith('session:') || k.includes('..')) return false;
  if (k.startsWith('abs:')) {
    const p = k.slice(4);
    return path.isAbsolute(p) && !/[*?"<>|]/.test(p);
  }
  return !/[:*?"<>|\\]/.test(k);
}
// ============ 可选增强：本地 Python 桥接（补全标签 / 智能歌单） ============
// 「补全标签 + 封面图」要联网查元数据、把标签与封面写回音频文件；「智能歌单」要做音频特征分析（BPM/能量/情绪）。
// 这两件事纯 JS 不稳，交给随程序附带的 Python 脚本（tools/ 目录）；运行时按「环境变量 → 配置 → 程序目录 → 常见位置 → PATH」探测，
// 缺依赖时功能只提示一句原因，不影响播放、歌词、小说这些核心功能。
const TOOLS_DIR = path.join(__dirname, 'tools');
const TAG_SKILL_SCRIPTS = path.join(TOOLS_DIR, 'tagskill');
function pythonCandidates(){
  const out = [];
  if (process.env.XING_PYTHON) out.push([process.env.XING_PYTHON, []]);
  if (process.env.SONG_LYRICS_ASR_HOME) {
    out.push([path.join(process.env.SONG_LYRICS_ASR_HOME, 'venv', 'Scripts', 'python.exe'), []]);
    out.push([process.env.SONG_LYRICS_ASR_HOME, []]);
  }
  try {
    const p = cfgFile('python-path.txt');
    if (fs.existsSync(p)) {
      const d = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').trim();
      if (d) out.push([d, []]);
    }
  } catch (e) {}
  out.push([path.join(APP_ROOT, 'runtime', 'python.exe'), []]);
  out.push([path.join(APP_ROOT, 'ASR', 'venv', 'Scripts', 'python.exe'), []]);
  out.push(['D:/Wave-Offline-ASR/venv/Scripts/python.exe', []]);
  out.push(['E:/WorkBuddy/asr/venv/Scripts/python.exe', []]);
  out.push(['python', []]);
  out.push(['py', ['-3']]);
  return out;
}
// 探测结果按「需要的模块组合」缓存：避免每次点击都重试一串不存在的解释器
const pyProbeCache = new Map();
function pickPython(mods){
  const key = (mods || []).join(',');
  if (pyProbeCache.has(key)) return pyProbeCache.get(key);
  let found = null;
  for (const [exe, prefix] of pythonCandidates()) {
    try {
      if (/[\\/]/.test(exe) && !fs.existsSync(exe)) continue;
      execFileSync(exe, prefix.concat(['-c', 'import ' + mods.join(',')]), { stdio: 'ignore', windowsHide: true, timeout: 8000 });
      found = [exe, prefix];
      break;
    } catch (e) {}
  }
  pyProbeCache.set(key, found);
  return found;
}
function runPythonScript(script, args, mods, timeoutMs){
  return new Promise((resolve, reject) => {
    const py = pickPython(mods);
    if (!py) { reject(new Error('未找到可用的 Python 运行时（需要 ' + (mods || []).join(' / ') + '）')); return; }
    execFile(py[0], py[1].concat([script], args), {
      cwd: path.dirname(script),
      // 双击启动时没有 PYTHONIOENCODING，Windows Python 默认按 GBK 输出，这里固定 UTF-8 与下面的解码一致
      env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }),
      encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs || 60000
    }, (err, stdout, stderr) => {
      if (err) { reject(new Error(String((stderr && stderr.trim()) || (err && err.message) || '分析进程失败').slice(0, 400))); return; }
      resolve(String(stdout || ''));
    });
  });
}

// ---- 音频特征（BPM / 能量 / 情绪 / 调性）与智能歌单（晨间 / 深夜 / 跑步）----
const FEATURES_FILE = () => cfgFile('wave-audio-features.json');
let analyzingAudio = false;
ipcMain.handle('get-audio-features', async () => {
  try {
    const p = FEATURES_FILE();
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) { return null; }
});
ipcMain.handle('analyze-audio', async () => {
  if (analyzingAudio) return { ok:false, reason:'正在分析中，请稍候' };
  const script = path.join(TOOLS_DIR, 'wave_audio_features.py');
  if (!fs.existsSync(script)) return { ok:false, reason:'缺少音频分析脚本（tools/wave_audio_features.py）' };
  if (!pickPython(['av', 'numpy'])) return { ok:false, reason:'未找到装好 numpy / av 的 Python 运行时，无法做音频特征分析' };
  analyzingAudio = true;
  runPythonScript(script, [LIBRARY_DIR, LIB_INDEX_FILE(), FEATURES_FILE()], ['av', 'numpy'], 1800000)
    .then(() => { if (win && !win.isDestroyed()) win.webContents.send('features-ready', {}); })
    .catch(e => { if (win && !win.isDestroyed()) win.webContents.send('features-ready', { error:String(e && e.message || e) }); })
    .finally(() => { analyzingAudio = false; });
  return { ok:true, reason:'已开始后台分析（约 2–4 分钟，完成后自动刷新智能歌单）' };
});

// ---- 单曲标签补全：联网补全专辑 / 年份 / 流派 / 曲目号 + 封面图，只填空不覆盖，写前自动快照 ----
ipcMain.handle('fill-tags', async (event, key) => {
  const k = String(key || '');
  if (!keyAllowed(k)) return { ok:false, reason:'该曲目暂不支持补全标签' };
  const abs = keyToAbs(k);
  if (!fs.existsSync(abs)) return { ok:false, reason:'找不到音频文件' };
  const bridge = path.join(TOOLS_DIR, 'wave_tag_fill.py');
  if (!fs.existsSync(bridge)) return { ok:false, reason:'缺少标签补全脚本（tools/wave_tag_fill.py）' };
  if (!fs.existsSync(path.join(TAG_SKILL_SCRIPTS, 'scan_tags.py'))) return { ok:false, reason:'缺少标签读写组件（tools/tagskill）' };
  if (!pickPython(['mutagen'])) return { ok:false, reason:'未找到装好 mutagen 的 Python 运行时，无法补全标签' };
  const cacheDir = path.join(app.getPath('userData'), 'tag-cache');
  try { fs.mkdirSync(cacheDir, { recursive:true }); } catch (e) {}
  try {
    const stdout = await runPythonScript(bridge, [abs, TAG_SKILL_SCRIPTS, cacheDir, LIBRARY_DIR, LIB_INDEX_FILE()], ['mutagen'], 240000);
    const info = JSON.parse(String(stdout).trim().split('\n').slice(-1)[0]);
    if (!info || info.ok === false) return { ok:false, reason:(info && info.reason) || '标签补全失败' };
    // 把补全到的专辑 / 封面同步回曲库索引，界面立刻显示新专辑与新封面
    if ((info.tags && info.tags['专辑']) || (info.cover_file && fs.existsSync(info.cover_file))) {
      const idx = loadIndex();
      if (idx.tracks && idx.tracks[k]) {
        if (info.tags && info.tags['专辑']) idx.tracks[k].album = info.tags['专辑'];
        if (info.cover_file && fs.existsSync(info.cover_file))
          idx.tracks[k].cover = 'file:///' + encodeURI(String(info.cover_file).replace(/\\/g, '/'));
        saveIndex(idx);
      }
    }
    if (win && !win.isDestroyed()) win.webContents.send('library-changed', { key: k });
    return info;
  } catch (e) {
    return { ok:false, reason:'标签补全失败：' + String(e && e.message || e) };
  }
});

// ---- 歌词文本解码：自动识别 UTF-8 / GB18030 / UTF-16，并修复常见的「双重 UTF-8 乱码」 ----
// 典型现象：文件里是 UTF-8 编码的 æ­Œæ›²å...，其实是「歌曲名」的 UTF-8 字节被 Windows-1252
// 误读后再用 UTF-8 存了一遍。按 Windows-1252 回编字节、再按 UTF-8 解即可无损还原。
const WIN1252_EXTRA = {
  '\u20AC':0x80,'\u201A':0x82,'\u0192':0x83,'\u201E':0x84,'\u2026':0x85,'\u2020':0x86,'\u2021':0x87,
  '\u02C6':0x88,'\u2030':0x89,'\u0160':0x8A,'\u2039':0x8B,'\u0152':0x8C,'\u017D':0x8E,'\u2018':0x91,
  '\u2019':0x92,'\u201C':0x93,'\u201D':0x94,'\u2022':0x95,'\u2013':0x96,'\u2014':0x97,'\u02DC':0x98,
  '\u2122':0x99,'\u0161':0x9A,'\u203A':0x9B,'\u0153':0x9C,'\u017E':0x9E,'\u0178':0x9F
};
function decodeScore(s){
  if (!s) return -1e9;
  const cjk = (s.match(/[\u3400-\u9FFF]/g) || []).length;
  const bad = (s.match(/\uFFFD/g) || []).length;
  const moji = (s.match(/[ÃÂæåâðÐÑ]/g) || []).length;
  return cjk * 10 - bad * 50 - moji * 6;
}
function win1252ToBytes(str){
  const out = [];
  for (const ch of str) {
    const extra = WIN1252_EXTRA[ch];
    if (extra !== undefined) out.push(extra);
    else {
      const c = ch.charCodeAt(0);
      if (c > 255) return null; // 已经含真正的中文等字符，不是双重编码
      out.push(c);
    }
  }
  return Buffer.from(out);
}
function fixDoubleUtf8(text){
  if (!text || /[\u3400-\u9FFF]/.test(text)) return null;
  const buf = win1252ToBytes(text);
  if (!buf) return null;
  try {
    const fixed = stripBom(new TextDecoder('utf-8', { fatal: true }).decode(buf));
    return decodeScore(fixed) > decodeScore(text) ? fixed : null;
  } catch (e) { return null; }
}
function decodeLrcBody(buf){
  // UTF-8 严格解码通过就可信（GBK 中文字节几乎不可能构成完整合法 UTF-8），
  // 不再与 GB18030 打分竞争，避免把正确 UTF-8 误判成 GBK 伪汉字。
  let utf8 = null;
  try { utf8 = stripBom(new TextDecoder('utf-8', { fatal: true }).decode(buf)); } catch (e) {}
  if (utf8 !== null) return fixDoubleUtf8(utf8) || utf8;
  try { return stripBom(new TextDecoder('gb18030').decode(buf)); } catch (e) {}
  return buf.toString('utf8');
}
function decodeLrc(buf){
  if (!buf || !buf.length) return '';
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return decodeLrcBody(buf.slice(3));
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) return stripBom(new TextDecoder('utf-16le').decode(buf));
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) return stripBom(new TextDecoder('utf-16be').decode(buf));
  return decodeLrcBody(buf);
}
function lyricDirsFor(abs){
  const out = [];
  const add = d => { if (d && !out.includes(d)) out.push(d); };
  let d = path.dirname(abs);
  add(d);
  for (let i = 0; i < 4; i++) {
    const up = path.dirname(d);
    if (up === d) break;
    add(path.join(up, '_歌词'));
    d = up;
  }
  add(LYRICS_DIR);
  add(LIBRARY_DIR);
  return out;
}
function findLrcFile(abs, stem, folderHint){
  for (const d of lyricDirsFor(abs)) {
    for (const ln of lrcCandidates(stem, folderHint)) {
      const p = path.join(d, ln);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}
function readLrcFor(abs, stem, folderHint){
  const p = findLrcFile(abs, stem, folderHint);
  if (!p) return null;
  try { return decodeLrc(fs.readFileSync(p)); } catch (e) { return null; }
}
// 索引瘦身：歌词全文不再存入曲库索引 JSON，改为播放/编辑时按需读 .lrc；旧索引启动时一次性剥离
function stripLrcFromIndex(idx){
  let changed = false;
  for (const t of Object.values(idx.tracks || {})) {
    if (t && Object.prototype.hasOwnProperty.call(t, 'lrc')) { delete t.lrc; changed = true; }
  }
  if (changed) saveIndex(idx);
}
function makeTrack(abs, existing){
  try {
    abs = path.resolve(abs);
    const st = fs.statSync(abs);
    const name = path.basename(abs), ext = path.extname(name).toLowerCase();
    if (!AUDIO_EXTS.includes(ext)) return null;
    const stem = path.basename(name, ext), dir = path.dirname(abs);
    const rel = path.relative(path.resolve(LIBRARY_DIR), abs).split(path.sep).join('/');
    const inLib = !!rel && !rel.startsWith('..') && !/^[A-Za-z]:/.test(rel);
    const folderHint = inLib && rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')).split('/').pop() : '';
    const lrc = readLrcFor(abs, stem, folderHint); // 仅用于识别歌手，不写入索引
    const meta = guessTrackMeta(stem, folderHint, lrc, dir);
    const key = keyForPath(abs);
    return {
      key, path: abs, name: meta.title || stem, artist: meta.artist || '',
      album: ALBUM_MAP[stem] || '', src: 'file:///' + encodeURI(abs.replace(/\\/g, '/')),
      cover: meta.cover, color: (existing && existing.color) || colorForKey(key),
      needsTranscode: FFMPEG_EXTS.includes(ext),
      size: st.size, mtime: st.mtimeMs, missing: false
    };
  } catch (e) { return null; }
}
function scanLibraryDir(rootDir){
  const tracks = [], hidden = readHidden(), root = path.resolve(rootDir), seen = new Set();
  const scanDir = (dir, relPrefix) => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return; }
    names.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
    for (const name of names) {
      const full = path.join(dir, name);
      let stat;
      try { stat = fs.statSync(full); } catch (e) { continue; }
      if (stat.isDirectory()) {
        if (name === '封面' || name.startsWith('_')) continue;
        scanDir(full, relPrefix ? relPrefix + name + '/' : name + '/');
        continue;
      }
      if (!stat.isFile() || !AUDIO_EXTS.includes(path.extname(name).toLowerCase())) continue;
      if (hidden.includes(name) || hidden.includes(relPrefix + name)) continue;
      const key = keyForPath(full);
      if (seen.has(key)) continue;
      seen.add(key);
      const t = makeTrack(full);
      if (t) tracks.push(t);
    }
  };
  scanDir(root, '');
  return tracks;
}
function notifyLibraryChanged(){
  try { if (win && !win.isDestroyed()) win.webContents.send('library-changed'); } catch (e) {}
}
// 只监听用户显式添加的文件夹：增量处理新增/删除/移动，不扫其它目录
const rootWatchers = new Map();
function startWatch(root, initialSync){
  root = path.resolve(root);
  try { if (!fs.statSync(root).isDirectory()) return; } catch (e) { return; }
  if (rootWatchers.has(root)) { if (initialSync) rootWatchers.get(root).sync(); return; }
  let timer = null;
  const sync = () => {
    const idx = loadIndex();
    const found = new Map();
    for (const t of scanLibraryDir(root)) found.set(t.key, t);
    let changed = false;
    for (const [k, t] of found) {
      const old = idx.tracks[k];
      if (!old || old.size !== t.size || old.mtime !== t.mtime || old.missing) {
        idx.tracks[k] = Object.assign({}, t, { color: old ? old.color : t.color });
        changed = true;
      }
    }
    const prefix = root.toLowerCase() + path.sep;
    for (const [k, t] of Object.entries(idx.tracks)) {
      if (!t.path) continue;
      if (path.resolve(t.path).toLowerCase().startsWith(prefix) && !found.has(k) && !t.missing) {
        idx.tracks[k] = Object.assign({}, t, { missing: true });
        changed = true;
      }
    }
    if (changed) { saveIndex(idx); notifyLibraryChanged(); }
  };
  try {
    const w = fs.watch(root, { recursive: true }, () => { clearTimeout(timer); timer = setTimeout(sync, 800); });
    w.sync = sync;
    rootWatchers.set(root, w);
    if (initialSync) sync();
  } catch (e) {}
}
function stopWatch(root){
  root = path.resolve(root);
  const w = rootWatchers.get(root);
  if (w) { try { w.close(); } catch (e) {} rootWatchers.delete(root); }
}

ipcMain.handle('get-library-index', async () => {
  const p = LIB_INDEX_FILE();
  if (!fs.existsSync(p)) {
    // 一次性升级迁移：仅把旧版已存在的播放列表曲目转成显式索引，之后不再主动扫歌
    const idx = { v: 1, roots: [], tracks: {} };
    try {
      const cfgPath = cfgFile('wave-playlists.json');
      if (fs.existsSync(cfgPath) && fs.existsSync(LIBRARY_DIR)) {
        const oldCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if ((oldCfg.lists || []).some(l => (l.keys || []).length)) {
          for (const t of scanLibraryDir(LIBRARY_DIR)) idx.tracks[t.key] = t;
          idx.roots.push(path.resolve(LIBRARY_DIR));
        }
      }
    } catch (e) {}
    saveIndex(idx);
    for (const r of idx.roots) startWatch(r, false);
    return idx;
  }
  const idx = loadIndex();
  stripLrcFromIndex(idx); // 歌词改为按需读，旧索引一次性剥离，不主动扫盘
  for (const r of idx.roots) startWatch(r, false);
  return idx;
});

ipcMain.handle('library-add-paths', async (event, paths) => {
  const idx = loadIndex(), added = [];
  for (const p of (Array.isArray(paths) ? paths : [])) {
    const t = makeTrack(p, idx.tracks[keyForPath(p)]);
    if (t) { idx.tracks[t.key] = t; added.push(t); }
  }
  if (added.length) { saveIndex(idx); notifyLibraryChanged(); }
  return added;
});
ipcMain.handle('pick-folders', async () => {
  const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'multiSelections'], defaultPath: lastDialogDir() });
  if (!res.canceled && res.filePaths.length) rememberDialogDir(res.filePaths);
  return res.canceled ? [] : res.filePaths;
});
ipcMain.handle('library-add-folder', async (event, folderPath) => {
  const root = path.resolve(String(folderPath || ''));
  try { if (!fs.statSync(root).isDirectory()) return []; } catch (e) { return []; }
  const idx = loadIndex(), found = scanLibraryDir(root);
  for (const t of found) idx.tracks[t.key] = Object.assign({}, t, { color: idx.tracks[t.key] ? idx.tracks[t.key].color : t.color });
  if (!idx.roots.includes(root)) idx.roots.push(root);
  saveIndex(idx);
  startWatch(root, false);
  notifyLibraryChanged();
  return found;
});
ipcMain.handle('library-check-files', async () => {
  const idx = loadIndex(), missingKeys = [], changedKeys = [];
  for (const [k, t] of Object.entries(idx.tracks)) {
    let st = null;
    try { st = t.path ? fs.statSync(t.path) : null; } catch (e) {}
    if (!st || !st.isFile()) {
      if (!t.missing) { idx.tracks[k] = Object.assign({}, t, { missing: true }); missingKeys.push(k); }
      else missingKeys.push(k);
    } else {
      if (t.missing || t.size !== st.size || t.mtime !== st.mtimeMs) {
        // 文件恢复或内容有变时顺带刷新歌词/歌手/封面，避免只改大小时间导致信息陈旧
        const fresh = makeTrack(t.path, t);
        idx.tracks[k] = fresh
          ? Object.assign({}, fresh, { color: t.color || fresh.color })
          : Object.assign({}, t, { missing: false, size: st.size, mtime: st.mtimeMs });
        changedKeys.push(k);
      }
    }
  }
  saveIndex(idx);
  notifyLibraryChanged();
  return { missingKeys, changedKeys, tracks: Object.values(idx.tracks) };
});
ipcMain.handle('library-relink', async (event, newFolder) => {
  const base = path.resolve(String(newFolder || ''));
  try { if (!fs.statSync(base).isDirectory()) return { relinked: 0, keyMap: {}, stillMissing: 0, tracks: Object.values(loadIndex().tracks) }; }
  catch (e) { return { relinked: 0, keyMap: {}, stillMissing: 0, tracks: Object.values(loadIndex().tracks) }; }
  const idx = loadIndex(), oldRoots = idx.roots.filter(r => path.resolve(r).toLowerCase() !== base.toLowerCase());
  const keyMap = {};
  for (const t of Object.values(idx.tracks).filter(x => x.missing)) {
    let candidate = null;
    for (const root of oldRoots) {
      const rel = path.relative(path.resolve(root), path.resolve(t.path || ''));
      if (rel && !rel.startsWith('..') && !/^[A-Za-z]:/.test(rel)) {
        const p = path.join(base, rel);
        if (fs.existsSync(p) && AUDIO_EXTS.includes(path.extname(p).toLowerCase())) { candidate = p; break; }
      }
    }
    if (!candidate) {
      const p = path.join(base, path.basename(t.path || ''));
      if (fs.existsSync(p) && AUDIO_EXTS.includes(path.extname(p).toLowerCase())) candidate = p;
    }
    if (candidate) {
      const updated = makeTrack(candidate, t);
      if (updated) {
        delete idx.tracks[t.key];
        idx.tracks[updated.key] = updated;
        keyMap[t.key] = updated.key;
      }
    }
  }
  // 只移除已经不存在的旧根目录（通常是被整体移动的那个），其它已添加目录必须保留
  const goneRoots = oldRoots.filter(r => { try { return !fs.statSync(r).isDirectory(); } catch (e) { return true; } });
  idx.roots = Array.from(new Set([...idx.roots.filter(r => !goneRoots.includes(r)), base]));
  saveIndex(idx);
  for (const r of goneRoots) stopWatch(r);
  for (const r of idx.roots) startWatch(r, false);
  notifyLibraryChanged();
  return { relinked: Object.keys(keyMap).length, keyMap, stillMissing: Object.values(idx.tracks).filter(t => t.missing).length, tracks: Object.values(idx.tracks) };
});
ipcMain.handle('library-remove-keys', async (event, keys) => {
  const idx = loadIndex();
  for (const k of (Array.isArray(keys) ? keys : [])) delete idx.tracks[k];
  saveIndex(idx);
  notifyLibraryChanged();
  return true;
});

// ---- 新加曲目自动识别歌手/封面（供「添加本地音频」加入的曲目共用曲库规则） ----
ipcMain.handle('guess-meta', async (event, name, lrc) => {
  try {
    const stem = path.basename(String(name || ''), path.extname(String(name || '')));
    return guessTrackMeta(stem, '', lrc, null);
  } catch (e) { return { artist: '', cover: null }; }
});

// ---- 按真实文件路径解析曲库 key：同名不同版本不再误映射到旧曲目 ----
// 返回 inLib/key/stem/src/lrc：key 与曲库扫描一致，新放进曲库的文件当场可用且重启不丢
ipcMain.handle('resolve-audio-file', async (event, filePath) => {
  try {
    const abs = path.resolve(String(filePath || ''));
    const lib = path.resolve(LIBRARY_DIR);
    const rel = path.relative(lib, abs).split(path.sep).join('/');
    const inLib = !!rel && !rel.startsWith('..') && !/^[A-Za-z]:/.test(rel);
    const name = path.basename(abs);
    const stem = path.basename(name, path.extname(name));
    if (!inLib) return { inLib: false, key: '', name, stem, src: '', lrc: null };
    const dir = path.dirname(abs);
    const folderHint = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')).split('/').pop() : '';
    const lrc = readLrcFor(abs, stem, folderHint);
    return { inLib: true, key: rel, name, stem, title: splitSongStem(stem).title,
      src: 'file:///' + encodeURI(abs.replace(/\\/g, '/')), lrc,
      needsTranscode: FFMPEG_EXTS.includes(path.extname(abs).toLowerCase()) };
  } catch (e) { return { inLib: false, key: '', name: '', stem: '', src: '', lrc: null }; }
});

// ---- ffmpeg 转码：WMA / APE / WV / TAK / DSD / MKA / AIFF / AMR 等格式按需转成无损 FLAC 缓存 ----
// ffmpeg 为可选组件：把 ffmpeg.exe 放到程序目录（或 bin 子目录 / 系统 PATH）即可启用这些格式。
function resolveFfmpeg(){
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const local = [path.join(APP_ROOT, 'ffmpeg.exe'), path.join(APP_ROOT, 'bin', 'ffmpeg.exe'),
                 path.join(APP_ROOT, 'tools', 'ffmpeg.exe'), path.join(APP_ROOT, exeName)];
  for (const p of local) { try { if (fs.existsSync(p)) return p; } catch (e) {} }
  const dirs = String(process.env.PATH || '').split(path.delimiter);
  for (const d of dirs) {
    const clean = d.replace(/^"|"$/g, '');
    if (!clean) continue;
    try { const p = path.join(clean, exeName); if (fs.existsSync(p)) return p; } catch (e) {}
  }
  return null;
}
const TRANSCODE_DIR = () => path.join(app.getPath('userData'), 'transcode-cache');
function urlToLocalPath(src){
  let p = String(src || '');
  if (/^file:\/\//i.test(p)) { try { p = decodeURIComponent(p.replace(/^file:\/\/\//i, '')); } catch (e) {} }
  return p.replace(/\//g, path.sep);
}
function localPathToUrl(abs){ return 'file:///' + encodeURI(String(abs).replace(/\\/g, '/')); }
ipcMain.handle('resolve-playable', async (event, filePath, srcUrl) => {
  try {
    let abs = filePath ? path.resolve(String(filePath)) : urlToLocalPath(srcUrl);
    if (!abs) return { ok: false, reason: '缺少音频路径' };
    const ext = path.extname(abs).toLowerCase();
    if (!FFMPEG_EXTS.includes(ext)) return { ok: true, url: srcUrl || localPathToUrl(abs) };
    const ff = resolveFfmpeg();
    if (!ff) return { ok: false, reason: '该格式（' + ext.slice(1).toUpperCase() + '）需要 ffmpeg 解码：把 ffmpeg.exe 放到程序目录后重启即可播放' };
    let st; try { st = fs.statSync(abs); } catch (e) { return { ok: false, reason: '音频文件不存在或已被移动' }; }
    const dir = TRANSCODE_DIR();
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
    const sig = crypto.createHash('md5').update(abs + '|' + st.size + '|' + st.mtimeMs).digest('hex');
    const out = path.join(dir, sig + '.flac');
    let cached = false;
    try { cached = fs.existsSync(out) && fs.statSync(out).size > 1024; } catch (e) {}
    if (cached) return { ok: true, url: localPathToUrl(out), cached: true };
    const tmp = out + '.part';
    await new Promise((resolve, reject) => {
      execFile(ff, ['-y', '-hide_banner', '-loglevel', 'error', '-i', abs, '-vn', '-map', '0:a:0',
        '-c:a', 'flac', '-compression_level', '0', '-f', 'flac', tmp],
        { windowsHide: true, timeout: 15 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            const raw = String((stderr && stderr.trim()) || '').replace(/\s+/g, ' ');
            reject(new Error(raw ? raw.slice(-240) : ('ffmpeg 退出码 ' + (err.code || 1))));
          } else resolve();
        });
    });
    try { fs.renameSync(tmp, out); } catch (e) { try { fs.unlinkSync(tmp); } catch (e2) {} return { ok: false, reason: '转码缓存写入失败' }; }
    return { ok: true, url: localPathToUrl(out), cached: false };
  } catch (e) {
    return { ok: false, reason: '解码失败：' + String((e && e.message) || e).slice(0, 240) };
  }
});
// 可选：告诉界面是否已具备 ffmpeg（用于提示与设置展示）
ipcMain.handle('get-decode-support', async () => ({ ffmpeg: !!resolveFfmpeg(), extraExts: FFMPEG_EXTS.map(x => x.slice(1)) }));

// ---- 隐藏名单接口 ----
// ---- 播放列表配置 ----
// 结构：{ lists:[{id,name,default?,keys:[]}], activeId, mode:'order'|'shuffle'|'single' }
// 第一行固定是默认列表「默认列表」，默认空，用于收纳未归类歌曲
function ensureDefaultList(lists){
  let d = lists.find(l => l.default);
  if (!d) { d = { id: 'default', name: '默认列表', default: true, keys: [] }; lists.unshift(d); }
  else {
    if (d.name === '未分类') d.name = '默认列表'; // 旧名称一次性迁移
    if (lists[0] !== d) { lists.splice(lists.indexOf(d), 1); lists.unshift(d); }
  }
  return lists;
}
function defaultPlaylists(){
  return { lists: [{ id: 'default', name: '默认列表', default: true, keys: [] }], activeId: 'default', mode: 'order' };
}
function readPlaylists(){
  try {
    const o = readJson('wave-playlists.json', null);
    if (!o || !Array.isArray(o.lists) || !o.lists.length) return defaultPlaylists();
    // 不再有内置的「全部歌曲」，所有列表都由用户自建自管；旧配置里的内置项移除（曲目仍在曲库索引里）
    o.lists = o.lists.filter(l => !(l.id === 'all' && l.name === '全部歌曲'));
    if (!o.lists.length) return defaultPlaylists();
    o.lists.forEach(l => { delete l.builtin; });
    ensureDefaultList(o.lists);
    if (!o.lists.some(l => l.id === o.activeId)) o.activeId = o.lists[0].id;
    if (!['order','shuffle','single'].includes(o.mode)) o.mode = 'order';
    return o;
  } catch (e) { return defaultPlaylists(); }
}
ipcMain.handle('get-playlists', async () => readPlaylists());
ipcMain.handle('save-playlists', async (event, cfg) => { if (cfg) writeJson('wave-playlists.json', cfg); return true; });

// ---- 皮肤配置 ----
ipcMain.handle('get-skin', async () => readJson('wave-skin.json', { skin: 'auto', color: null }));
ipcMain.handle('save-skin', async (event, cfg) => { if (cfg) writeJson('wave-skin.json', cfg); return true; });

// ---- 开机自启（Windows 登录项，指向主程序 exe；绿色版换路径后首次开关会重写） ----
ipcMain.handle('get-auto-launch', async () => {
  try { return !!app.getLoginItemSettings().openAtLogin; } catch (e) { return false; }
});
ipcMain.handle('set-auto-launch', async (event, on) => {
  try {
    app.setLoginItemSettings({ openAtLogin: !!on, args: [] });
    return !!app.getLoginItemSettings().openAtLogin;
  } catch (e) { return false; }
});

// ---- 自绘标题栏：窗口控制 ----
function mainWin(){ return (win && !win.isDestroyed()) ? win : null; }
function readWinCtl(){ return readJson('wave-winctl.json', { alwaysOnTop: false }); }
ipcMain.handle('win-minimize', async () => { const w=mainWin(); if(w) w.minimize(); return true; });
ipcMain.handle('win-maximize', async () => { const w=mainWin(); if(w){ w.isMaximized()?w.unmaximize():w.maximize(); } return true; });
ipcMain.handle('win-close', async () => { const w=mainWin(); if(w) w.close(); return true; });
ipcMain.handle('win-is-maximized', async () => { const w=mainWin(); return w?w.isMaximized():false; });
ipcMain.handle('win-get-always-on-top', async () => readWinCtl().alwaysOnTop === true);
ipcMain.handle('win-set-always-on-top', async (event, on) => {
  const w=mainWin(); if(w) w.setAlwaysOnTop(!!on);
  const c=readWinCtl(); c.alwaysOnTop=!!on; writeJson('wave-winctl.json', c);
  return !!on;
});
let winDrag=null;
ipcMain.on('win-drag-start', (e, sx, sy) => {
  const w=mainWin(); if(!w) return;
  const b=w.getBounds(); const scale=screen.getPrimaryDisplay().scaleFactor||1;
  winDrag={ sx, sy, wx:b.x, wy:b.y, scale, maximized:w.isMaximized() };
});
ipcMain.on('win-drag-move', (e, sx, sy) => {
  const w=mainWin(); if(!w||!winDrag||winDrag.maximized) return;
  const d=screen.getPrimaryDisplay().workArea;
  const nx=winDrag.wx+Math.round((sx-winDrag.sx)*winDrag.scale);
  const ny=winDrag.wy+Math.round((sy-winDrag.sy)*winDrag.scale);
  w.setPosition(Math.max(d.x, Math.min(nx, d.x+d.width-160)), Math.max(d.y, Math.min(ny, d.y+d.height-60)));
});
ipcMain.on('win-drag-end', () => { winDrag=null; });

// ---- 用户粘贴的 LRC 歌词：直接写曲库同名 .lrc，与扫描读取同一套，重启不丢 ----
ipcMain.handle('get-loudness', async () => readJson('wave-loudness.json', {}));
ipcMain.handle('save-loudness', async (event, map) => { if (map && typeof map === 'object') writeJson('wave-loudness.json', map); return true; });
ipcMain.handle('get-lyrics', async () => readJson('wave-lyrics.json', {}));
// 按 key 定位曲库 .lrc：同名多首放各自歌曲目录，否则集中 _歌词
function lyricPathFor(key){
  const k = String(key || '');
  const abs = keyToAbs(k);
  const stem = path.basename(abs, path.extname(abs));
  if (!stem) return null;
  if (k.startsWith('abs:')) {
    // 曲库外文件：优先沿用歌曲目录或上层已存在的「_歌词」文件夹，其次写到歌曲同目录
    const dir = path.dirname(abs);
    let home = '';
    let d = dir;
    for (let i = 0; i < 5; i++) {
      const cand = path.join(d, '_歌词');
      try { if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) { home = cand; break; } } catch (e) {}
      const up = path.dirname(d);
      if (up === d) break;
      d = up;
    }
    return path.join(home || dir, stem + '.lrc');
  }
  const relDir = path.dirname(k);
  let count = 0;
  const walk = (d) => {
    let ns = []; try { ns = fs.readdirSync(d); } catch (e) { return; }
    for (const n of ns) {
      const f = path.join(d, n);
      let st; try { st = fs.statSync(f); } catch (e) { continue; }
      if (st.isDirectory()) { if (n === '封面' || n.startsWith('_')) continue; walk(f); }
      else if (st.isFile() && AUDIO_EXTS.includes(path.extname(n).toLowerCase()) && path.basename(n, path.extname(n)) === stem) count++;
    }
  };
  walk(LIBRARY_DIR);
  if (count > 1 && relDir && relDir !== '.') return path.join(LIBRARY_DIR, relDir, stem + '.lrc');
  return path.join(LYRICS_DIR, stem + '.lrc');
}
function karaokePathFor(key){
  const p = lyricPathFor(key);
  return p ? p.replace(/\.lrc$/i, '.karaoke.json') : null;
}
ipcMain.handle('set-lyric', async (event, key, text, keepKaraoke) => {
  if (!key) return { ok:false, reason:'无曲目 key' };
  // 曲库 key 是相对路径（"/" 分隔目录，属于合法路径）；只有会话临时曲目或 Windows 非法文件名字符才拦截
  const k = String(key);
  if (!keyAllowed(k)) return { ok:false, reason:'临时曲目不支持保存歌词，请先把歌曲加入曲库后再粘贴' };
  const dest = lyricPathFor(k);
  if (!dest) return { ok:false, reason:'无法确定歌词保存路径' };
  try {
    if (text && String(text).trim()) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, String(text), 'utf8');
      // 读回校验：确认真的落盘，避免"界面在、重启就没"
      const back = fs.readFileSync(dest, 'utf8');
      if (back !== String(text)) return { ok:false, reason:'歌词写入后校验失败，请重试' };
      if (!keepKaraoke) {
        const kp = karaokePathFor(k); // 手动改词后旧逐字时间轴会错位，清除避免错配
        if (kp && fs.existsSync(kp)) fs.unlinkSync(kp);
      }
    } else {
      if (fs.existsSync(dest)) fs.unlinkSync(dest); // 清空 = 删除同名 .lrc，恢复无歌词
      const kp = karaokePathFor(k);
      if (kp && fs.existsSync(kp)) fs.unlinkSync(kp);
    }
    lrcReadCache.delete(k); // 编辑后立即可读回新内容
    return { ok:true, path:dest };
  } catch (e) { return { ok:false, reason:'写入失败：'+(e && e.message ? e.message : String(e)) }; }
});
// 手动指定编码重读本地 .lrc（弹窗里的「换编码重读」），用于自动识别仍不满意时兜底
ipcMain.handle('lrc-read-enc', async (event, key, enc) => {
  if (!key) return { ok:false, reason:'无曲目 key' };
  try {
    const abs = keyToAbs(String(key));
    const stem = path.basename(abs, path.extname(abs));
    const relDir = path.dirname(String(key));
    const folderHint = relDir && relDir !== '.' ? path.basename(relDir) : '';
    const p = findLrcFile(abs, stem, folderHint) || lyricPathFor(key);
    if (!p || !fs.existsSync(p)) return { ok:false, reason:'未找到对应的本地歌词文件' };
    const buf = fs.readFileSync(p);
    let text;
    if (enc === 'gb18030') text = stripBom(new TextDecoder('gb18030').decode(buf));
    else if (enc === 'utf16le') text = stripBom(new TextDecoder('utf-16le').decode(buf));
    else if (enc === 'repair') text = fixDoubleUtf8(decodeLrc(buf)) || decodeLrc(buf);
    else text = decodeLrc(buf);
    return { ok:true, text, path:p };
  } catch (e) { return { ok:false, reason:'读取失败：'+(e && e.message ? e.message : String(e)) }; }
});
// ---- 歌词按需读：索引不存全文，按曲目 key 从 .lrc 读取，按文件 mtime/size 缓存 ----
const lrcReadCache = new Map(); // key -> { path, mtimeMs, size, text }；path:'' 表示已确认无歌词
function lrcTextForKey(key){
  const k = String(key || '');
  if (!keyAllowed(k)) return null;
  const hit = lrcReadCache.get(k);
  if (hit && !hit.path) return null;
  const abs = keyToAbs(k);
  const stem = path.basename(abs, path.extname(abs));
  const relDir = path.dirname(k);
  const folderHint = relDir && relDir !== '.' ? path.basename(relDir) : '';
  const p = findLrcFile(abs, stem, folderHint) || lyricPathFor(k);
  if (!p || !fs.existsSync(p)) { lrcReadCache.set(k, { path:'', mtimeMs:0, size:0, text:null }); return null; }
  const st = fs.statSync(p);
  if (hit && hit.path === p && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.text;
  const text = decodeLrc(fs.readFileSync(p));
  lrcReadCache.set(k, { path:p, mtimeMs:st.mtimeMs, size:st.size, text });
  return text;
}
ipcMain.handle('lrc-get', async (event, key) => {
  try { return lrcTextForKey(key); } catch (e) { return null; }
});
ipcMain.handle('lrc-get-all', async () => {
  const out = {};
  try {
    const idx = loadIndex();
    for (const k of Object.keys(idx.tracks || {})) {
      const text = lrcTextForKey(k);
      if (text) out[k] = text;
    }
  } catch (e) {}
  return out;
});
// 逐字卡拉 OK 时间轴（可选侧车，与同名 .lrc 放一起，不影响普通 LRC 兼容）
ipcMain.handle('karaoke-get', async (event, key) => {
  try {
    const p = karaokePathFor(key);
    if (!p || !fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) { return null; }
});
ipcMain.handle('karaoke-set', async (event, key, data) => {
  try {
    const p = karaokePathFor(key);
    if (!p) return { ok:false, reason:'无法确定逐字时间轴保存路径' };
    if (!data || !Array.isArray(data.lines) || !data.lines.length) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
      return { ok:true, path:p };
    }
    fs.mkdirSync(path.dirname(p), { recursive:true });
    fs.writeFileSync(p, JSON.stringify(data), 'utf8');
    return { ok:true, path:p };
  } catch (e) { return { ok:false, reason:'逐字时间轴保存失败：' + String(e && e.message || e) }; }
});

// ---- 歌词时间微调（按曲目 key 存整体平移秒数，不改动本地 .lrc 文件） ----
ipcMain.handle('get-lyric-shifts', async () => readJson('wave-lyric-shifts.json', {}));
ipcMain.handle('set-lyric-shift', async (event, key, sec) => {
  if (!key) return false;
  const map = readJson('wave-lyric-shifts.json', {});
  if (typeof sec === 'number' && isFinite(sec) && sec !== 0) map[key] = sec;
  else delete map[key]; // 归零 = 移除微调
  return writeJson('wave-lyric-shifts.json', map);
});

// ================= 本地小说阅读器（纯离线，只读用户本地 TXT / EPUB / PDF） =================
// 小说目录：默认放在程序旁的「小说」文件夹（便携、不写 C 盘；按书名关联进度）。
const NOVEL_DIR = path.join(APP_ROOT, '小说');
const NOVEL_STATE = 'wave-novel.json';
try { if (!fs.existsSync(NOVEL_DIR)) fs.mkdirSync(NOVEL_DIR, { recursive: true }); } catch (e) {}
function stripBom(s){ return s && s.charCodeAt(0) === 0xFEFF ? s.slice(1) : (s || ''); }

// 中文 TXT 常见 UTF-8 / GBK(GB18030)，自动识别，避免乱码
function decodeNovel(buf){
  try {
    if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return stripBom(buf.slice(3).toString('utf8'));
    const u = buf.toString('utf8');
    let bad = 0;
    for (let i = 0; i < u.length; i++) if (u.charCodeAt(i) === 0xFFFD) bad++;
    if (bad <= Math.max(2, Math.floor(u.length * 0.0005))) return stripBom(u);
    return stripBom(new TextDecoder('gb18030').decode(buf));
  } catch (e) { return stripBom(buf.toString('utf8')); }
}
// ===== 电子书格式：TXT / TEXT 纯文本、EPUB（ZIP+OPF/XHTML 离线解析）、PDF（内置查看器只读预览） =====
const NOVEL_EXTS = ['txt', 'text', 'epub', 'pdf'];

// 极简 ZIP 读取：解析中央目录，支持 stored(0) / deflate(8)，EPUB 够用
function readZipEntries(buf) {
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 EPUB（缺少 ZIP 目录）');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const map = new Map();
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nlen = buf.readUInt16LE(off + 28);
    const elen = buf.readUInt16LE(off + 30);
    const clen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nlen).toString('utf8');
    map.set(name, { method, csize, lho });
    off += 46 + nlen + elen + clen;
  }
  return {
    names: () => Array.from(map.keys()),
    read(name) {
      const e = map.get(name);
      if (!e) return null;
      if (e.lho + 30 > buf.length) return null;
      const nl = buf.readUInt16LE(e.lho + 26);
      const el = buf.readUInt16LE(e.lho + 28);
      const start = e.lho + 30 + nl + el;
      const data = buf.slice(start, start + e.csize);
      try {
        if (e.method === 0) return data;
        if (e.method === 8) return zlib.inflateRawSync(data);
      } catch (err) { return null; }
      return null;
    }
  };
}
function zipDir(p){ const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }
function zipJoin(base, href){
  let h = String(href || '').split('#')[0];
  try { h = decodeURIComponent(h); } catch (e) {}
  const parts = (base ? base.split('/') : []).concat(h.split('/'));
  const out = [];
  for (const p of parts) { if (!p || p === '.') continue; if (p === '..') out.pop(); else out.push(p); }
  return out.join('/');
}
function xmlUnescape(s){
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|nbsp|amp|lt|gt|quot|apos);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k === 'amp') return '&';
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    if (k === 'nbsp') return ' ';
    if (k[0] === '#') {
      const code = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
      return isFinite(code) && code > 0 ? String.fromCodePoint(code) : m;
    }
    return m;
  });
}
function epubHtmlToLines(html){
  let s = String(html || '')
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (m, n, t) => '\n' + t.replace(/<[^>]+>/g, '') + '\n');
  s = s.replace(/<(?:br|\/p|\/div|\/li|\/tr|\/section|\/article|\/blockquote)[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = xmlUnescape(s);
  return s.replace(/\r\n?/g, '\n').split('\n')
    .map(x => x.replace(/[ \t\u00a0\u3000]+/g, ' ').trim())
    .filter(Boolean);
}
const EPUB_HEAD_TITLE_RE = /^(?:第[零一二三四五六七八九十百千万两0-9]+[章节卷部篇回集]|[一二三四五六七八九十百零〇两]+\s*[、．.]|[0-9]{1,3}\s*[、．.]|自序|序言|前言|后记|尾声|番外|楔子|引子|结语|后序|序章|Prologue|Epilogue)/i;
const epubTextCache = new Map(); // abs -> { mtime, size, text }
function epubToText(abs){
  let st; try { st = fs.statSync(abs); } catch (e) { throw new Error('文件不存在'); }
  const hit = epubTextCache.get(abs);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.text;
  const zip = readZipEntries(fs.readFileSync(abs));
  // 1) META-INF/container.xml → OPF 路径
  let opfPath = '';
  const container = zip.read('META-INF/container.xml');
  if (container) {
    const m = /full-path\s*=\s*["']([^"']+)["']/i.exec(container.toString('utf8'));
    if (m) opfPath = m[1];
  }
  if (!opfPath) opfPath = zip.names().find(n => /\.opf$/i.test(n)) || '';
  const opfBuf = opfPath ? zip.read(opfPath) : null;
  if (!opfBuf) throw new Error('EPUB 缺少 OPF 清单文件');
  const opf = opfBuf.toString('utf8');
  const baseDir = zipDir(opfPath);
  // 2) manifest
  const items = {};
  let m;
  const itemRe = /<item\b[^>]*>/gi;
  while ((m = itemRe.exec(opf))) {
    const tag = m[0];
    const id = (/\bid\s*=\s*["']([^"']*)["']/i.exec(tag) || [])[1];
    const href = (/\bhref\s*=\s*["']([^"']*)["']/i.exec(tag) || [])[1];
    const mt = (/\bmedia-type\s*=\s*["']([^"']*)["']/i.exec(tag) || [])[1] || '';
    if (id && href) items[id] = { href, mt };
  }
  // 3) spine 顺序
  const order = [];
  const refRe = /<itemref\b[^>]*>/gi;
  while ((m = refRe.exec(opf))) {
    const idref = (/\bidref\s*=\s*["']([^"']*)["']/i.exec(m[0]) || [])[1];
    if (idref && items[idref]) order.push(items[idref]);
  }
  // 4) 逐节抽取纯文本
  const sections = [];
  for (const it of order) {
    if (!/\.x?html?$/i.test(it.href) && !/html|xml/i.test(it.mt)) continue;
    const buf = zip.read(zipJoin(baseDir, it.href));
    if (!buf) continue;
    const lines = epubHtmlToLines(decodeNovel(buf));
    if (lines.length) sections.push(lines);
  }
  if (!sections.length) throw new Error('EPUB 中没有可读正文');
  // 5) 拼成阅读器能按章切分的纯文本：每节保证有一行章节标题
  const out = [];
  sections.forEach((lines, i) => {
    let start = 0;
    const first = lines[0] || '';
    if (first.length <= 34 && EPUB_HEAD_TITLE_RE.test(first)) {
      out.push(first);
      start = 1;
    } else {
      let title = '';
      if (first.length <= 22 && !/[。！？.!?]/.test(first)) { title = first; start = 1; }
      out.push('第' + (i + 1) + '章' + (title ? ' ' + title : ''));
    }
    for (let k = start; k < lines.length; k++) out.push(lines[k]);
    out.push('');
  });
  const text = out.join('\n');
  epubTextCache.set(abs, { mtime: st.mtimeMs, size: st.size, text });
  if (epubTextCache.size > 6) { const k = epubTextCache.keys().next().value; epubTextCache.delete(k); }
  return text;
}

function novelFiles(){
  try {
    if (!fs.existsSync(NOVEL_DIR)) return [];
    return fs.readdirSync(NOVEL_DIR)
      .filter(n => /\.(txt|text|epub|pdf)$/i.test(n))
      .map(n => {
        const full = path.join(NOVEL_DIR, n);
        let stat; try { stat = fs.statSync(full); } catch (e) { return null; }
        if (!stat || !stat.isFile()) return null;
        return { key: n, name: path.basename(n, path.extname(n)), ext: path.extname(n).slice(1).toLowerCase(),
                 size: stat.size, mtime: stat.mtimeMs };
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);
  } catch (e) { return []; }
}
ipcMain.handle('novel-scan', async () => novelFiles());
ipcMain.handle('novel-read', async (event, key) => {
  const k = String(key || '');
  if (!k || path.basename(k) !== k) return ''; // 只允许目录内的文件名，防目录穿越
  const abs = path.join(NOVEL_DIR, k);
  const ext = path.extname(k).toLowerCase();
  try {
    if (ext === '.pdf') return 'PDF:' + pathToFileURL(abs).href; // 交给内置 PDF 查看器只读预览
    if (ext === '.epub') {
      try { return epubToText(abs); }
      catch (e) { return '__ERR__' + String(e && e.message || e); }
    }
    return decodeNovel(fs.readFileSync(abs));
  } catch (e) { return ''; }
});
ipcMain.handle('novel-import', async () => {
  try {
    const res = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '电子书（TXT / EPUB / PDF）', extensions: NOVEL_EXTS }],
      defaultPath: lastDialogDir()
    });
    if (res.canceled || !res.filePaths.length) return [];
    rememberDialogDir(res.filePaths);
    const added = [];
    for (const src of res.filePaths) {
      const name = path.basename(src);
      let dest = path.join(NOVEL_DIR, name);
      let i = 1;
      while (fs.existsSync(dest)) {
        dest = path.join(NOVEL_DIR, path.basename(name, path.extname(name)) + '(' + (i++) + ')' + path.extname(name));
      }
      fs.copyFileSync(src, dest);
      added.push(path.basename(dest));
    }
    return added;
  } catch (e) { return []; }
});
// 删除小说：移到系统回收站（可恢复），绝不硬删；只允许「小说」目录内的文件名，防目录穿越
ipcMain.handle('novel-delete', async (event, key) => {
  const k = String(key || '');
  if (!k || path.basename(k) !== k || !/\.(txt|text|epub|pdf)$/i.test(k)) return { ok:false, msg:'非法文件名' };
  const full = path.join(NOVEL_DIR, k);
  try {
    if (!fs.existsSync(full)) return { ok:false, msg:'文件已不存在' };
    await shell.trashItem(full);
    return { ok:true };
  } catch (e) { return { ok:false, msg:String(e && e.message || e) }; }
});
ipcMain.handle('novel-get-state', async () => readJson(NOVEL_STATE, {}));
ipcMain.handle('novel-save-state', async (event, st) => {
  if (st && typeof st === 'object') writeJson(NOVEL_STATE, st);
  return true;
});
// 读书笔记与章节摘要：纯本地存储，与阅读进度分开，删书不误删笔记（笔记可按书名回看）
const NOTES_FILE = 'wave-notes.json';
ipcMain.handle('novel-get-notes', async () => readJson(NOTES_FILE, { items: [], summaries: {} }));
ipcMain.handle('novel-save-notes', async (event, data) => {
  if (data && typeof data === 'object' && Array.isArray(data.items)) writeJson(NOTES_FILE, data);
  return true;
});

// ================= 播放状态同步（主窗口 <-> 任务栏播放条） =================
// 旧浮动迷你窗口已由任务栏播放条取代，这里只保留仍在使用的状态与控制转发
ipcMain.on('push-mini-state', (event, state) => {
  if (!state) return;
  lastMiniState = state;
  if (dockWin && !dockWin.isDestroyed()) dockWin.webContents.send('mini-state', state);
});
ipcMain.on('mini-command', (event, cmd) => {
  if (cmd === 'open-main') {
    if (win && !win.isDestroyed()) { win.show(); win.focus(); }
    else createWindow();
    return;
  }
  if (win && !win.isDestroyed()) win.webContents.send('mini-control', cmd);
});

// ============ 任务栏贴片条（像汽水那样停在任务栏里，透明背景融入系统）============
let dockWin = null;
let dockAliveTimer = null;
const DOCK_W = 480;
function isDockEnabled(){ return readJson('wave-dock.json', { enabled: true }).enabled !== false; }
function setDockEnabled(on){ const c = readJson('wave-dock.json', {}); c.enabled = !!on; writeJson('wave-dock.json', c); }
// 贴片位置：left / center / right（默认靠左，贴在天气组件右侧空档）
function getDockPos(){ const p = readJson('wave-dock.json', {}).pos; return (p === 'left' || p === 'center' || p === 'right') ? p : 'left'; }
function setDockPos(p){
  const c = readJson('wave-dock.json', {});
  c.pos = p; delete c.x; // 切换档位时清掉旧的自定义坐标
  writeJson('wave-dock.json', c);
  repositionTaskDock(); syncTray();
}
function repositionTaskDock(){
  if (dockWin && !dockWin.isDestroyed()) dockWin.setBounds(dockBounds());
}
// Win11 任务栏明暗：跟随系统（深色任务栏用浅色字，浅色任务栏用深色字），不写死底色
function taskbarIsDark(){
  try {
    if (typeof nativeTheme.shouldUseDarkColorsForSystemIntegratedUI === 'boolean') return nativeTheme.shouldUseDarkColorsForSystemIntegratedUI;
    return nativeTheme.shouldUseDarkColors === true;
  } catch (e) { return false; }
}
// 系统切换深浅色 / 主题时，任务栏贴片实时反色
try {
  nativeTheme.on('updated', () => {
    if (dockWin && !dockWin.isDestroyed()) dockWin.webContents.send('dock-theme', taskbarIsDark());
  });
} catch (e) {}
function dockBounds(){
  const disp = screen.getPrimaryDisplay();
  const b = disp.bounds, wa = disp.workArea;
  let top = wa.y + wa.height;                 // 任务栏上沿
  let h = b.y + b.height - top;               // 任务栏高度
  if (!(h >= 32 && h <= 90)) { h = 48; top = b.y + b.height - 48; }
  h = Math.round(h);
  const cfg = readJson('wave-dock.json', {});
  let x;
  if (typeof cfg.x === 'number') {
    x = cfg.x; // 手动精调坐标优先
  } else {
    const pos = getDockPos();
    const sf = disp.scaleFactor || 1;
    const trayReserve = Math.round(232 * sf); // 右下角系统托盘预留
    // 靠左：贴在天气组件右侧空档（约 180 逻辑px），避开最左天气；开始按钮在 ~346 逻辑px 处居中
    const leftGap = Math.round(180 * sf);
    if (pos === 'left') x = b.x + leftGap;
    else if (pos === 'center') x = b.x + Math.round((b.width - DOCK_W) / 2);
    else x = b.x + b.width - DOCK_W - trayReserve;
  }
  x = Math.max(b.x, Math.min(x, b.x + b.width - DOCK_W));
  return { x, y: top, width: DOCK_W, height: h };
}
function createTaskDock(){
  if (dockWin && !dockWin.isDestroyed()) { dockWin.show(); return; }
  const bb = dockBounds();
  dockWin = new BrowserWindow({
    ...bb, frame: false, transparent: true, resizable: false, movable: false,
    alwaysOnTop: true, skipTaskbar: true, focusable: false,
    backgroundColor: '#00000000',
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: { nodeIntegration: false, contextIsolation: true, webSecurity: false, preload: path.join(__dirname, 'preload.js') }
  });
  dockWin.setAlwaysOnTop(true, 'screen-saver'); // 盖在任务栏之上
  dockWin.loadFile(path.join(__dirname, 'src', 'taskdock.html'));
  dockWin.webContents.on('did-finish-load', () => {
    dockWin.webContents.send('mini-state', lastMiniState);
    dockWin.webContents.send('dock-theme', taskbarIsDark());
  });
  dockWin.on('closed', () => { dockWin = null; });
  // 保活：某些截图/录屏工具的全屏遮罩会把置顶窗压到下层甚至临时隐藏；
  // 定时确保窗口仍在显示且置顶，遮罩一撤就能立刻恢复，不会"截图后消失"。
  if (!dockAliveTimer) {
    dockAliveTimer = setInterval(() => {
      try {
        if (isDockEnabled() && dockWin && !dockWin.isDestroyed()) {
          if (!dockWin.isVisible()) dockWin.showInactive();
          dockWin.setAlwaysOnTop(true, 'screen-saver');
        }
      } catch (e) { /* 保活失败不影响播放 */ }
    }, 1500);
  }
}
function hideTaskDock(){ if (dockWin && !dockWin.isDestroyed()) dockWin.hide(); }
function notifyPlayerDock(on){ if (win && !win.isDestroyed()) win.webContents.send('dock-visible', on); }
function toggleDock(){ const on = !isDockEnabled(); setDockEnabled(on); if (on) createTaskDock(); else hideTaskDock(); syncTray(); notifyPlayerDock(on); }
ipcMain.handle('toggle-taskdock', async () => { toggleDock(); return isDockEnabled(); });
ipcMain.handle('get-taskdock-enabled', async () => isDockEnabled());
// 渲染进程请求原生文件对话框（隐藏 input[type=file] 用脚本 click 在 Electron 里不可靠）
ipcMain.handle('pick-audio-files', async () => {
  const res = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '音频与歌词', extensions: ['mp3', 'm4a', 'm4b', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'webm', 'weba', 'wma', 'ape', 'wv', 'tak', 'dsf', 'dff', 'mka', 'aif', 'aiff', 'amr', 'mpc', 'tta', 'lrc'] }],
    defaultPath: lastDialogDir()
  });
  if (res.canceled) return [];
  rememberDialogDir(res.filePaths);
  return res.filePaths;
});

// ================= 托盘 =================
function trayMenu(){
  const pos = getDockPos();
  const posItem = (label, val) => ({ label, type: 'radio', checked: pos === val, click: () => setDockPos(val) });
  return Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => { if (win && !win.isDestroyed()) { win.show(); win.focus(); } else createWindow(); } },
    { label: isDockEnabled() ? '隐藏任务栏播放条' : '显示任务栏播放条', click: () => toggleDock(),
      submenu: [
        { label: '播放条位置', type: 'radio', checked: false, enabled: false },
        posItem('靠左（推荐，天气旁）', 'left'),
        posItem('居中', 'center'),
        posItem('靠右', 'right')
      ]
    },
    { type: 'separator' },
    { label: '退出 Xing', click: () => { isQuitting = true; app.quit(); } }
  ]);
}
function syncTray(){ if (tray && !tray.isDestroyed()) tray.setContextMenu(trayMenu()); }
function createTray(){
  try {
    tray = new Tray(path.join(__dirname, 'icon.ico'));
    tray.setToolTip('Xing · 离线音乐播放器');
    syncTray();
    tray.on('click', () => { if (win && !win.isDestroyed()) { win.isVisible() ? win.hide() : (win.show(), win.focus()); } else createWindow(); });
  } catch (e) { tray = null; }
}

// 原生菜单：文件 -> 打开音频 / 退出
const template = [
  {
    label: '文件',
    submenu: [
      {
        label: '打开音频文件…',
        accelerator: 'CmdOrCtrl+O',
        click: async () => {
          const res = await dialog.showOpenDialog(win, {
            properties: ['openFile', 'multiSelections'],
            filters: [{ name: '音频与歌词', extensions: ['mp3', 'm4a', 'm4b', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'webm', 'weba', 'wma', 'ape', 'wv', 'tak', 'dsf', 'dff', 'mka', 'aif', 'aiff', 'amr', 'mpc', 'tta', 'lrc'] }],
            defaultPath: lastDialogDir()
          });
          if (!res.canceled && res.filePaths.length) rememberDialogDir(res.filePaths);
          if (!res.canceled && win) win.webContents.send('open-files', res.filePaths);
        }
      },
      { type: 'separator' },
      { label: '退出', accelerator: 'CmdOrCtrl+Q', click: () => { isQuitting = true; app.quit(); } }
    ]
  },
  {
    label: '视图',
    submenu: [
      { label: '重新加载', accelerator: 'CmdOrCtrl+R', click: () => win && win.reload() },
      { role: 'togglefullscreen', label: '全屏' },
      { role: 'toggleDevTools', label: '开发者工具' }
    ]
  },
  { label: '关于', click: () => {
      dialog.showMessageBox(win, { type: 'info', title: '关于', message: 'Xing · 离线音乐播放器', detail: '内置曲目与歌词为原创示例。所有音频均在本地播放，不上传网络。' });
    } }
];
Menu.setApplicationMenu(Menu.buildFromTemplate(template));

app.on('before-quit', () => { isQuitting = true; });
app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return; // 多开实例不建窗口
  createWindow();
  queueOpenFiles(collectOpenFiles(process.argv)); // 双击 mp3 选择 Xing 打开时自动播放
  createTray();
  if (isDockEnabled()) setTimeout(createTaskDock, 300); // 等任务栏就绪后再贴上去
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (gotSingleInstanceLock && BrowserWindow.getAllWindows().length === 0) createWindow(); });
