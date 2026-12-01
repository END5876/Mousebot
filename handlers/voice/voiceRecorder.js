// handlers/voice/voiceRecorder.js
// 分軌錄音（給 voice-kit 訓練 RVC 變聲模型用）：Bot 在語音頻道常駐期間，錄頻道裡每個真人的聲音，
// 每人一個資料夾、Opus 原封不動存成 .ogg。設計給「掛一星期、大家進進出出」的情境。
// 檔案只存在 data/recordings/<場次>/<名字>/<場次>_<序號>.ogg，管理員自己到主機上拿（不私訊、不發公告）：
//
// - 不自己加入頻道：接上這個伺服器現有的語音連線（建議用 /autojoin 常駐）；連線換了（斷線重連、
//   重新部署）就每 10 秒巡檢一次重新接上，沒有連線時暫停
// - 有人開口（speaking start）就訂閱；離開頻道就關掉他目前的檔案，回來再開口開新檔
// - 逐格解碼計算「有效秒數」（20ms 一格，夠大聲且沒有爆音才算），滿 TARGET 分鐘就不再錄那個人
// - 邊錄邊去掉靜音：只有講話的封包（前後各留一點）才寫進檔案，不重新編碼
// - 進度存在 data/recordings/active.json，重啟後接著錄（最多掉最後一次存檔後的幾秒進度）
// - 和 STT 共用同一條 AudioReceiveStream（receiver.subscribe 對同一個人只會開一條）。
//   STT 退訂時會 destroy 串流，這裡在那個人下次開口時重新訂閱
//
// 事件（recorder.events）：
//   'userDone' (guildId, userId)：這個人錄滿了
//   'stopped'  (guildId, summary)

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { EndBehaviorType, VoiceConnectionStatus, getVoiceConnection } = require('@discordjs/voice');
const logger = require('../../utils/logger');
const { dataPath } = require('../../utils/dataDir');
const { readJson, writeJsonAtomic } = require('../../utils/jsonStore');
const { OggOpusWriter, opusPacketSamples } = require('./oggOpusWriter');

const num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};
const TARGET_SEC  = () => num(process.env.VOICE_RECORD_TARGET_MIN, 60) * 60;
// 每場可以在開始時指定目標（管理面板）；沒指定用 env 預設
const targetOf    = (c) => (Number(c?.targetSec) > 0 ? Number(c.targetSec) : TARGET_SEC());
// 結束後幾天自動刪除；沒設（或 0）就不刪，管理員自己清
const KEEP_DAYS   = () => num(process.env.VOICE_RECORD_KEEP_DAYS, 0);
// 一格 20ms 的 RMS 要大於這個 dBFS 才算有講話（Discord 只在講話時送封包，主要是濾掉尾端的靜音與底噪）
const VOICED_DB   = () => {
  const n = Number(process.env.VOICE_RECORD_VOICED_DB);
  return Number.isFinite(n) && n < 0 ? n : -45;
};
const CLIP_LEVEL  = Math.round(0.99 * 32767);
const PREROLL_PACKETS  = 6;  // 講話前保留 0.12 秒
const HANGOVER_PACKETS = 15; // 講完再多留 0.3 秒（停頓短於這個的句子會連在一起）
const WATCH_MS    = 10_000;

const recordingsRoot = () => dataPath('recordings');
const statePath = () => path.join(recordingsRoot(), 'active.json');

const events = new EventEmitter();

// guildId -> 錄音場次（持久化的部分）
// { id, guildId, textChannelId, starterId, startedAt,
//   users: { [userId]: { name, effectiveSec, totalSec, part, files: [相對路徑], done } } }
let campaigns = new Map();
// guildId -> 執行期狀態 { connection, onSpeaking, onState, tracks: Map<userId, track> }
const runtime = new Map();

let client = null;
let dirty = false;
let watchTimer = null;
let cleanupTimer = null;
let voiceStateBound = false;

// ── 持久化 ─────────────────────────────────────────────
function load() {
  const raw = readJson(statePath(), {});
  campaigns = new Map(Object.entries(raw && typeof raw === 'object' ? raw : {}));
}

function save() {
  dirty = false;
  try {
    fs.mkdirSync(recordingsRoot(), { recursive: true });
    writeJsonAtomic(statePath(), Object.fromEntries(campaigns));
  } catch (err) {
    logger.error('VoiceRecord', `儲存錄音進度失敗：${err.message}`);
  }
}

// ── 小工具 ─────────────────────────────────────────────
function pad(n) { return String(n).padStart(2, '0'); }
function sessionStamp(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** 資料夾名稱：去掉 Windows／Linux 不能用的字元；空的話用使用者 ID */
function safeName(name, userId) {
  const s = String(name ?? '')
    // eslint-disable-next-line no-control-regex -- 控制字元不能出現在檔名
    .replace(/[\\/:*?"<>|\x00-\x1F]/g, '')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 40);
  return s || String(userId);
}

function campaignDir(c) {
  return path.join(recordingsRoot(), c.id);
}

function getGuild(guildId) {
  return client?.guilds?.cache?.get(guildId) ?? null;
}

function memberOf(guildId, userId) {
  const guild = getGuild(guildId);
  return guild?.voiceStates?.cache?.get(userId)?.member ?? guild?.members?.cache?.get(userId) ?? null;
}

function isBotUser(guildId, userId) {
  if (client?.user?.id === userId) return true;
  const m = memberOf(guildId, userId);
  return !!(m?.user?.bot ?? client?.users?.cache?.get(userId)?.bot);
}

/**
 * 20ms 一格計算有效秒數：RMS 夠大、而且沒有爆音的格子才算
 * @param {Buffer} pcm 48kHz 雙聲道 int16
 */
function measurePcm(pcm, voicedDb = VOICED_DB()) {
  const FRAME = 960;
  const samples = Math.floor(pcm.length / 4);
  let voiced = 0;
  for (let start = 0; start < samples; start += FRAME) {
    const end = Math.min(samples, start + FRAME);
    let sum = 0;
    let clipped = false;
    for (let i = start; i < end; i++) {
      const l = pcm.readInt16LE(i * 4);
      const r = pcm.readInt16LE(i * 4 + 2);
      if (l >= CLIP_LEVEL || l <= -CLIP_LEVEL || r >= CLIP_LEVEL || r <= -CLIP_LEVEL) clipped = true;
      const m = (l + r) / 2;
      sum += m * m;
    }
    const rms = Math.sqrt(sum / (end - start)) / 32768;
    const db = 20 * Math.log10(rms + 1e-12);
    if (!clipped && db > voicedDb) voiced += end - start;
  }
  return { totalSec: samples / 48000, voicedSec: voiced / 48000 };
}

// 解碼器：正式環境用 @discordjs/opus；測試可以換成假的（CI 用 --ignore-scripts 安裝，沒有編譯原生模組）
const defaultDecoderFactory = () => {
  const { OpusEncoder } = require('@discordjs/opus');
  return new OpusEncoder(48000, 2);
};
let decoderFactory = defaultDecoderFactory;

function newDecoder() {
  try {
    return decoderFactory();
  } catch (err) {
    logger.warn('VoiceRecord', `無法建立 Opus 解碼器，不去靜音、有效秒數改用總秒數計算：${err.message}`);
    return null;
  }
}

// ── 每個人的音軌 ───────────────────────────────────────
function userEntry(c, userId) {
  let u = c.users[userId];
  if (u) return u;
  const m = memberOf(c.guildId, userId);
  let name = safeName(m?.displayName ?? m?.user?.username, userId);
  const used = new Set(Object.values(c.users).map(x => x.name));
  if (used.has(name)) name = `${name}_${String(userId).slice(-4)}`;
  // effectiveSec：有效聲音；totalSec：收到的全部；keptSec：去掉靜音後實際寫進檔案的長度
  u = { name, effectiveSec: 0, totalSec: 0, keptSec: 0, part: 0, files: [], done: false };
  c.users[userId] = u;
  dirty = true;
  return u;
}

function openPart(c, u, track) {
  const userDir = path.join(campaignDir(c), u.name);
  fs.mkdirSync(userDir, { recursive: true });
  // 檔名帶場次：多場的檔案丟進同一個 voice-kit raw\<名字>\ 也不會撞名。
  // 已經存在的檔名一律跳過：程式當掉時進度檔可能還沒記到最後一個序號，不能蓋掉已經錄好的檔案
  let rel;
  do {
    u.part++;
    rel = path.join(u.name, `${c.id}_${String(u.part).padStart(3, '0')}.ogg`);
  } while (fs.existsSync(path.join(campaignDir(c), rel)));
  // 開檔時就記進清單並立刻存進度（開檔不頻繁）：程式當掉時檔案沒有結尾頁，但 ffmpeg 一樣讀得到前面的內容
  u.files.push(rel);
  track.writer = new OggOpusWriter(path.join(campaignDir(c), rel));
  track.writerRel = rel;
  save();
}

function closePart(c, u, track) {
  const w = track.writer;
  if (!w) return Promise.all(track.closing);
  track.writer = null;
  const rel = track.writerRel;
  const hasAudio = w.packets > 0;
  if (!hasAudio) {
    u.files = u.files.filter(f => f !== rel);
    dirty = true;
  }
  const p = w.close().then(() => {
    if (!hasAudio) fs.rmSync(w.filePath, { force: true });
  });
  track.closing.push(p);
  return Promise.all(track.closing);
}

function detachStream(track) {
  const stream = track.stream;
  track.stream = null;
  if (!stream) return;
  if (track.onData) stream.off('data', track.onData);
  track.onData = null;
  // 沒有別人（STT）在用就一起關掉
  if (stream.listenerCount('data') === 0 && !stream.destroyed) {
    try { stream.destroy(); } catch {}
  }
}

function trackOf(rt, userId) {
  let t = rt.tracks.get(userId);
  if (!t) {
    t = { stream: null, onData: null, writer: null, writerRel: null, closing: [], decoder: null, preroll: [], hang: 0 };
    rt.tracks.set(userId, t);
  }
  return t;
}

/** 結束這個人目前的檔案（離開頻道、斷線、錄滿、結束錄音時） */
function finishTrack(c, userId) {
  const rt = runtime.get(c.guildId);
  const track = rt?.tracks.get(userId);
  if (!track) return Promise.resolve();
  detachStream(track);
  rt.tracks.delete(userId);
  const u = c.users[userId];
  return u ? closePart(c, u, track) : Promise.resolve();
}

function writeKept(c, u, track, packet) {
  if (!track.writer) openPart(c, u, track);
  const before = track.writer.seconds;
  track.writer.writePacket(packet);
  u.keptSec = (u.keptSec ?? 0) + (track.writer.seconds - before);
}

/**
 * 邊錄邊去掉靜音：只把「有講話」的封包寫進檔案，前面補 PREROLL、後面延 HANGOVER 個封包，
 * 免得切掉句首的子音和句尾的尾音（比照 voice-kit prep_dataset 的前後留 0.12 秒、間隔 0.35 秒內合併）。
 * 解碼器要吃到每一個封包才能維持狀態，所以量測一律做，只有寫檔有挑。
 */
function gateAndWrite(c, u, track, packet, voiced) {
  if (voiced) {
    for (const p of track.preroll) writeKept(c, u, track, p);
    track.preroll = [];
    writeKept(c, u, track, packet);
    track.hang = HANGOVER_PACKETS;
  } else if (track.hang > 0) {
    writeKept(c, u, track, packet);
    track.hang--;
  } else {
    track.preroll.push(packet);
    if (track.preroll.length > PREROLL_PACKETS) track.preroll.shift();
  }
}

function onPacket(c, userId, track, packet) {
  const u = c.users[userId];
  if (!u || u.done) return;

  let measured = null;
  if (track.decoder) {
    try { measured = measurePcm(track.decoder.decode(packet)); } catch { /* 壞掉的封包不計 */ }
  }
  if (measured) {
    u.totalSec += measured.totalSec;
    u.effectiveSec += measured.voicedSec;
  } else if (!track.decoder) {
    // 沒有解碼器：量不到音量，收到多少就算多少
    const sec = opusPacketSamples(packet) / 48000;
    u.totalSec += sec;
    u.effectiveSec += sec;
  }
  // 沒有解碼器（量不到音量）時全部照寫，交給 prep_dataset 處理
  gateAndWrite(c, u, track, packet, measured ? measured.voicedSec > 0 : !track.decoder);
  dirty = true;

  if (u.effectiveSec >= targetOf(c)) {
    u.done = true;
    logger.info('VoiceRecord', `${u.name} 已錄滿 ${(u.effectiveSec / 60).toFixed(1)} 分鐘有效聲音`);
    finishTrack(c, userId).then(() => {
      save();
      events.emit('userDone', c.guildId, userId);
    }).catch(err => logger.warn('VoiceRecord', `關檔失敗：${err.message}`));
    return;
  }
}

function ensureSubscribed(c, userId) {
  const rt = runtime.get(c.guildId);
  if (!rt) return;
  if (isBotUser(c.guildId, userId)) return;
  if (c.users[userId]?.done) return;
  const track = trackOf(rt, userId);
  if (track.stream && !track.stream.destroyed) return;

  userEntry(c, userId);
  let stream;
  try {
    stream = rt.connection.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.Manual } });
  } catch (err) {
    logger.warn('VoiceRecord', `訂閱失敗 [${userId}]：${err.message}`);
    return;
  }
  if (!track.decoder) track.decoder = newDecoder();
  track.onData = (packet) => onPacket(c, userId, track, packet);
  stream.on('data', track.onData);
  stream.once('close', () => { if (track.stream === stream) track.stream = null; });
  stream.on('error', () => {}); // close 會接著觸發
  track.stream = stream;
}

// ── 接上／離開語音連線 ─────────────────────────────────
function attach(c, connection) {
  const rt = { connection, tracks: new Map() };
  rt.onSpeaking = (userId) => ensureSubscribed(c, userId);
  rt.onState = (_old, next) => {
    if (next.status === VoiceConnectionStatus.Destroyed) detach(c.guildId);
  };
  connection.receiver.speaking.on('start', rt.onSpeaking);
  connection.on('stateChange', rt.onState);
  runtime.set(c.guildId, rt);
  logger.info('VoiceRecord', `錄音接上語音連線（${c.id}）`);
}

function detach(guildId) {
  const rt = runtime.get(guildId);
  if (!rt) return Promise.resolve();
  runtime.delete(guildId);
  try { rt.connection.receiver.speaking.off('start', rt.onSpeaking); } catch {}
  try { rt.connection.off('stateChange', rt.onState); } catch {}
  const c = campaigns.get(guildId);
  const jobs = [];
  for (const [userId, track] of rt.tracks) {
    detachStream(track);
    const u = c?.users[userId];
    if (u) jobs.push(closePart(c, u, track));
  }
  dirty = true;
  return Promise.all(jobs);
}

/** 巡檢：連線換了就重新接上，順便存檔 */
function watch() {
  for (const c of campaigns.values()) {
    const conn = getVoiceConnection(c.guildId);
    const rt = runtime.get(c.guildId);
    if (rt && rt.connection !== conn) detach(c.guildId);
    if (conn && !runtime.has(c.guildId) && conn.state.status !== VoiceConnectionStatus.Destroyed) {
      attach(c, conn);
    }
  }
  if (dirty) save();
}

function onVoiceStateUpdate(oldState, newState) {
  const c = campaigns.get(oldState.guild?.id ?? newState.guild?.id);
  const rt = c && runtime.get(c.guildId);
  if (!rt) return;
  const channelId = rt.connection.joinConfig?.channelId;
  const userId = newState.id ?? oldState.id;
  if (oldState.channelId === channelId && newState.channelId !== channelId) {
    finishTrack(c, userId).catch(() => {});
  }
}

// ── 對外 API ───────────────────────────────────────────
/** 關閉前（重新部署、重啟）：把每個人正在寫的檔案收尾、存進度；場次保留，重啟後接著錄 */
async function flushAll() {
  const jobs = [...runtime.keys()].map(guildId => detach(guildId));
  await Promise.all(jobs);
  save();
}

let shutdownBound = false;

/** setup 時呼叫一次：載入進度、開始巡檢與清理 */
function init(discordClient) {
  client = discordClient;
  load();
  if (!shutdownBound) {
    shutdownBound = true;
    require('../../utils/processGuards').onShutdown(() => {
      if (!campaigns.size) return undefined;
      logger.info('VoiceRecord', '關閉前存好錄音檔與進度');
      return flushAll();
    });
  }
  if (!voiceStateBound && client?.on) {
    voiceStateBound = true;
    client.on('voiceStateUpdate', onVoiceStateUpdate);
  }
  if (!watchTimer) {
    watchTimer = setInterval(watch, WATCH_MS);
    watchTimer.unref?.();
  }
  if (!cleanupTimer) {
    cleanupOld();
    cleanupTimer = setInterval(() => cleanupOld(), 6 * 60 * 60 * 1000);
    cleanupTimer.unref?.();
  }
  if (campaigns.size) logger.info('VoiceRecord', `接續 ${campaigns.size} 場錄音`);
}

function getCampaign(guildId) {
  return campaigns.get(guildId) ?? null;
}

function isAttached(guildId) {
  return runtime.has(guildId);
}

/** 正在頻道裡被錄的人（有訂閱中的串流） */
function activeUserIds(guildId) {
  const rt = runtime.get(guildId);
  if (!rt) return [];
  return [...rt.tracks.entries()].filter(([, t]) => t.stream && !t.stream.destroyed).map(([id]) => id);
}

/** 開始錄音；同一個伺服器已經在錄就丟出 Error('already') */
function startRecording({ guildId, textChannelId = null, starterId, targetMin = null }) {
  if (campaigns.has(guildId)) throw new Error('already');
  const base = sessionStamp();
  let id = base;
  const taken = new Set([...campaigns.values()].map(c => c.id));
  for (let n = 2; taken.has(id) || fs.existsSync(path.join(recordingsRoot(), id)); n++) id = `${base}-${n}`;
  fs.mkdirSync(path.join(recordingsRoot(), id), { recursive: true });

  const c = {
    id, guildId, textChannelId, starterId, startedAt: Date.now(), users: {},
    ...(Number(targetMin) > 0 ? { targetSec: Math.round(Number(targetMin) * 60) } : {}),
  };
  campaigns.set(guildId, c);
  save();
  const conn = getVoiceConnection(guildId);
  if (conn && conn.state.status !== VoiceConnectionStatus.Destroyed) attach(c, conn);
  logger.info('VoiceRecord', `開始錄音 ${id}`);
  return c;
}

/**
 * 結束錄音
 * @returns {Promise<object|null>} 結束時的場次資料（含 dir）；沒有在錄時回傳 null
 */
async function stopRecording(guildId) {
  const c = campaigns.get(guildId);
  if (!c) return null;
  campaigns.delete(guildId);
  await detach(guildId);
  save();

  const dir = campaignDir(c);
  // 沒錄到東西的人和空場次直接刪掉
  for (const [userId, u] of Object.entries(c.users)) {
    if (!u.files.length) {
      fs.rmSync(path.join(dir, u.name), { recursive: true, force: true });
      delete c.users[userId];
    }
  }
  if (!Object.keys(c.users).length) {
    fs.rmSync(dir, { recursive: true, force: true });
  } else {
    // 保留天數從結束時起算
    const now = new Date();
    try { fs.utimesSync(dir, now, now); } catch {}
  }
  logger.info('VoiceRecord', `結束錄音 ${c.id}：${Object.keys(c.users).length} 人`);
  const summary = { ...c, dir };
  events.emit('stopped', guildId, summary);
  return summary;
}

/** 這個人錄到的檔案（絕對路徑）；用來送檔 */
function userFiles(c, userId) {
  const u = c.users[userId];
  if (!u) return [];
  return u.files.map(f => path.join(campaignDir(c), f)).filter(f => fs.existsSync(f));
}

/** 刪掉結束超過 KEEP_DAYS 天的場次資料夾；KEEP_DAYS 沒設就不刪 */
function cleanupOld(now = Date.now()) {
  if (!KEEP_DAYS()) return 0;
  const root = recordingsRoot();
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return 0; }
  const active = new Set([...campaigns.values()].map(c => c.id));
  const limit = KEEP_DAYS() * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const e of entries) {
    if (!e.isDirectory() || active.has(e.name)) continue;
    const full = path.join(root, e.name);
    try {
      if (now - fs.statSync(full).mtimeMs > limit) {
        fs.rmSync(full, { recursive: true, force: true });
        removed++;
      }
    } catch {}
  }
  if (removed) logger.info('VoiceRecord', `已刪除 ${removed} 個超過 ${KEEP_DAYS()} 天的錄音`);
  return removed;
}

function _reset() {
  for (const guildId of [...runtime.keys()]) detach(guildId);
  campaigns = new Map();
  clearInterval(watchTimer); watchTimer = null;
  clearInterval(cleanupTimer); cleanupTimer = null;
  client = null;
  voiceStateBound = false;
}

module.exports = {
  events,
  init,
  startRecording,
  stopRecording,
  getCampaign,
  isAttached,
  activeUserIds,
  userFiles,
  cleanupOld,
  safeName,
  measurePcm,
  TARGET_SEC,
  targetOf,
  KEEP_DAYS,
  _watch: watch,
  _flushAll: flushAll,
  _save: save,
  _load: load,
  _onVoiceStateUpdate: onVoiceStateUpdate,
  _reset,
  /** 測試用：換掉 Opus 解碼器（傳 null 還原） */
  _setDecoderFactory: (fn) => { decoderFactory = fn ?? defaultDecoderFactory; },
};
