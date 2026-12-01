// 分軌錄音：Ogg Opus 封裝格式正確（ffmpeg 解得開、長度對）、錄所有真人（不錄 Bot）、
// 有效秒數只算有聲音沒爆音的部分、錄滿就停、離開頻道關檔、重啟接著錄、斷線重連接回、結束與清理
//
// CI 用 npm ci --ignore-scripts 安裝，@discordjs/opus 原生模組沒有編譯：
// 錄音流程一律用假的編解碼（封包第 2 個位元組代表音量），需要真的 Opus＋ffmpeg 的測試在沒有時略過。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-voicerec-'));
process.env.MOUSEBOT_DATA_DIR = TMP;

const { joinVoiceChannel } = require('@discordjs/voice');
const { OggOpusWriter, opusPacketSamples, oggCrc } = require('../handlers/voice/oggOpusWriter');
const recorder = require('../handlers/voice/voiceRecorder');

test.after(() => {
  recorder._reset();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ── 測試素材 ──
const HAS_OPUS = (() => {
  try { new (require('@discordjs/opus').OpusEncoder)(48000, 2); return true; } catch { return false; }
})();
function pcmFrame(k, amp) {
  const pcm = Buffer.alloc(960 * 4);
  for (let i = 0; i < 960; i++) {
    const v = Math.max(-32768, Math.min(32767, Math.round(Math.sin(2 * Math.PI * 440 * (k * 960 + i) / 48000) * amp)));
    pcm.writeInt16LE(v, i * 4);
    pcm.writeInt16LE(v, i * 4 + 2);
  }
  return pcm;
}
// 真的 Opus：n 個 20ms 雙聲道封包（和 Discord 送來的一樣）
function opusPackets(n, amp = 8000) {
  const enc = new (require('@discordjs/opus').OpusEncoder)(48000, 2);
  return Array.from({ length: n }, (_, k) => enc.encode(pcmFrame(k, amp)));
}

// 假的 Opus：TOC 0xF8（CELT 20ms，960 個取樣）＋音量等級（0 靜音、1 講話、2 削頂）＋序號
const LEVEL_AMP = [0, 8000, 40000];
function packets(n, level = 1) {
  return Array.from({ length: n }, (_, k) => Buffer.from([0xF8, level, k & 0xFF]));
}
const fakeDecoder = () => ({ decode: (p) => pcmFrame(p[2], LEVEL_AMP[p[1]]) });
recorder._setDecoderFactory(fakeDecoder);

const ffmpeg = (() => {
  for (const bin of ['ffmpeg', (() => { try { return require('ffmpeg-static'); } catch { return null; } })()]) {
    if (bin && spawnSync(bin, ['-version']).status === 0) return bin;
  }
  return null;
})();

// ── Ogg 封裝 ──
test('opusPacketSamples：依 TOC 算出取樣數', () => {
  assert.equal(opusPacketSamples(Buffer.from([0xF8, 0xFF, 0xFE])), 960); // Discord 的靜音封包（CELT 20ms）
  assert.equal(opusPacketSamples(Buffer.from([0x78])), 960);             // hybrid 20ms
  assert.equal(opusPacketSamples(Buffer.from([0x08 | 0x01])), 2 * 960);  // SILK 20ms ×2
  assert.equal(opusPacketSamples(Buffer.from([0xF8 | 0x03, 3])), 3 * 960);
  assert.equal(opusPacketSamples(Buffer.alloc(0)), 0);
});

test('oggCrc：已知值', () => {
  assert.equal(oggCrc(Buffer.from('123456789')), 0x89A1897F);
});

const REAL = { skip: (!HAS_OPUS && '沒有編譯 @discordjs/opus') || (!ffmpeg && '沒有 ffmpeg') };

test('OggOpusWriter：ffmpeg 解得開，長度正確', REAL, async () => {
  const file = path.join(TMP, 'w.ogg');
  const w = new OggOpusWriter(file);
  for (const p of opusPackets(250)) w.writePacket(p); // 5 秒
  assert.equal(w.seconds, 5);
  assert.equal(await w.close(), true);
  const r = spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-f', 's16le', '-ac', '1', '-ar', '48000', '-'], { maxBuffer: 1 << 24 });
  assert.equal(r.status, 0, r.stderr.toString());
  assert.equal(r.stderr.toString().trim(), '');
  const seconds = r.stdout.length / 2 / 48000;
  assert.ok(Math.abs(seconds - 5) < 0.05, `解出 ${seconds} 秒`);
});

test('OggOpusWriter：沒有音訊時回報 false', async () => {
  const w = new OggOpusWriter(path.join(TMP, 'empty.ogg'));
  assert.equal(await w.close(), false);
});

// ── 有效秒數 ──
test('measurePcm：靜音不算、有聲音算、爆音不算', () => {
  assert.equal(recorder.measurePcm(pcmFrame(0, 0)).voicedSec, 0);
  assert.equal(recorder.measurePcm(pcmFrame(0, 8000)).voicedSec, 0.02);
  assert.equal(recorder.measurePcm(pcmFrame(0, 60)).voicedSec, 0);     // 約 -57 dBFS 的底噪
  assert.equal(recorder.measurePcm(pcmFrame(0, 40000)).voicedSec, 0);  // 削頂
  assert.equal(recorder.measurePcm(Buffer.concat([pcmFrame(0, 8000), pcmFrame(1, 0)])).totalSec, 0.04);
});

// ── 錄音流程 ──
const GUILD = 'g1';
const VC = 'vc1';
const PEOPLE = { u1: '阿明', u2: '阿華', u3: 'a/b:c', b1: '音樂機器人' };
function fakeClient() {
  const voiceStates = new Map(Object.entries(PEOPLE).map(([id, name]) => [id, {
    member: { displayName: name, user: { id, bot: id.startsWith('b') } },
  }]));
  return {
    user: { id: 'self' },
    guilds: { cache: new Map([[GUILD, { id: GUILD, voiceStates: { cache: voiceStates }, members: { cache: new Map() } }]]) },
    users: { cache: new Map() },
    on() {},
  };
}
const tick = () => new Promise(r => setImmediate(r));
const speak = (conn, userId, packets) => {
  conn.receiver.speaking.emit('start', userId);
  const s = conn.receiver.subscriptions.get(userId);
  for (const p of packets) s?.push(p);
  return tick();
};
const leave = (userId) => recorder._onVoiceStateUpdate(
  { guild: { id: GUILD }, channelId: VC, id: userId },
  { guild: { id: GUILD }, channelId: null, id: userId },
);

test('錄音：錄所有真人、不錄 Bot；有效秒數不含靜音；離開頻道關檔、回來開新檔；重啟接著錄；錄滿就停', async (t) => {
  process.env.VOICE_RECORD_TARGET_MIN = String(3 / 60); // 3 秒就算錄滿
  t.after(() => { delete process.env.VOICE_RECORD_TARGET_MIN; });

  // joinVoiceChannel 只在預設 group 才會被 getVoiceConnection(guildId) 找到
  const conn = joinVoiceChannel({ channelId: VC, guildId: GUILD, adapterCreator: () => ({ sendPayload: () => true, destroy() {} }) });
  t.after(() => { try { conn.destroy(); } catch {} });

  recorder.init(fakeClient());
  const c = recorder.startRecording({ guildId: GUILD, textChannelId: 'tc', starterId: 'u1' });
  assert.equal(recorder.isAttached(GUILD), true);
  const dir = path.join(TMP, 'recordings', c.id);

  await speak(conn, 'b1', packets(10));
  assert.equal(conn.receiver.subscriptions.has('b1'), false, '不錄 Bot');

  await speak(conn, 'u1', packets(50));           // 1 秒有聲音
  await speak(conn, 'u2', packets(50, 0));        // 1 秒靜音
  assert.deepEqual(recorder.activeUserIds(GUILD).sort(), ['u1', 'u2']);
  assert.ok(Math.abs(c.users.u1.effectiveSec - 1) < 0.05, `u1 有效 ${c.users.u1.effectiveSec}`);
  assert.equal(c.users.u2.effectiveSec, 0);
  assert.ok(Math.abs(c.users.u2.totalSec - 1) < 0.05);

  // 離開頻道：關檔、退訂；回來開口：開新檔
  leave('u1');
  await tick();
  assert.equal(conn.receiver.subscriptions.has('u1'), false);
  await speak(conn, 'u1', packets(25));
  assert.deepEqual(c.users.u1.files, [path.join('阿明', `${c.id}_001.ogg`), path.join('阿明', `${c.id}_002.ogg`)]);

  // 重啟：存檔 → 清掉記憶體 → 重新 init，巡檢時接回連線，檔案序號接下去
  leave('u1');
  await tick();
  recorder._save();
  recorder._reset();
  assert.equal(recorder.getCampaign(GUILD), null);
  recorder.init(fakeClient());
  assert.equal(recorder.isAttached(GUILD), false);
  recorder._watch();
  assert.equal(recorder.isAttached(GUILD), true);
  const c2 = recorder.getCampaign(GUILD);
  assert.ok(Math.abs(c2.users.u1.effectiveSec - 1.5) < 0.05);

  // 錄滿（3 秒）：送出 userDone、退訂、之後開口也不再錄
  const done = new Promise(r => recorder.events.once('userDone', (g, u) => r(u)));
  await speak(conn, 'u1', packets(100));
  assert.equal(await done, 'u1');
  assert.equal(c2.users.u1.done, true);
  assert.equal(c2.users.u1.files.at(-1), path.join('阿明', `${c.id}_003.ogg`));
  await speak(conn, 'u1', packets(10));
  assert.equal(conn.receiver.subscriptions.has('u1'), false);
  assert.equal(recorder.userFiles(c2, 'u1').length, 3);

  // 結束：沒有檔案的人刪掉（u2 只有靜音，沒寫任何檔），進度檔不再有這一場
  assert.deepEqual(c2.users.u2.files, []);
  const result = await recorder.stopRecording(GUILD);
  assert.deepEqual(Object.keys(result.users), ['u1']);
  assert.ok(fs.existsSync(dir));
  assert.equal(recorder.getCampaign(GUILD), null);
  const saved = JSON.parse(fs.readFileSync(path.join(TMP, 'recordings', 'active.json'), 'utf8'));
  assert.deepEqual(saved, {});
  recorder._reset();
});

test('錄音：邊錄邊去掉靜音，講話前後各留一點', async (t) => {
  const conn = joinVoiceChannel({ channelId: VC, guildId: GUILD, adapterCreator: () => ({ sendPayload: () => true, destroy() {} }) });
  t.after(() => { try { conn.destroy(); } catch {} });
  recorder.init(fakeClient());
  const c = recorder.startRecording({ guildId: GUILD, textChannelId: 'tc', starterId: 'u1' });

  // 1 秒講話 → 2 秒靜音 → 1 秒講話：寫進檔案的是 1 + 0.3（尾音）+ 0.12（句首）+ 1 = 2.42 秒
  await speak(conn, 'u1', [...packets(50), ...packets(100, 0), ...packets(50)]);
  // 爆音：算收到、不算有效，但照樣寫進檔案（交給 prep_dataset 整段丟掉）
  await speak(conn, 'u1', packets(10, 2));
  const u = c.users.u1;
  assert.ok(Math.abs(u.totalSec - 4.2) < 0.001, `收到 ${u.totalSec}`);
  assert.ok(Math.abs(u.effectiveSec - 2) < 0.001, `有效 ${u.effectiveSec}`);
  assert.ok(Math.abs(u.keptSec - 2.62) < 0.001, `寫入 ${u.keptSec}`);
  await recorder.stopRecording(GUILD);
  recorder._reset();
});

test('錄音：沒有 Opus 解碼器時全部照寫，收到多少算多少', async (t) => {
  recorder._setDecoderFactory(() => { throw new Error('no opus'); });
  t.after(() => recorder._setDecoderFactory(fakeDecoder));
  const conn = joinVoiceChannel({ channelId: VC, guildId: GUILD, adapterCreator: () => ({ sendPayload: () => true, destroy() {} }) });
  t.after(() => { try { conn.destroy(); } catch {} });
  recorder.init(fakeClient());
  const c = recorder.startRecording({ guildId: GUILD, starterId: null });
  await speak(conn, 'u1', [...packets(50), ...packets(50, 0)]);
  assert.ok(Math.abs(c.users.u1.effectiveSec - 2) < 0.001);
  assert.ok(Math.abs(c.users.u1.keptSec - 2) < 0.001);
  await recorder.stopRecording(GUILD);
  recorder._reset();
});

test('錄音（真的 Opus）：去掉靜音後的檔案 ffmpeg 解得開，長度等於寫入的秒數', REAL, async (t) => {
  recorder._setDecoderFactory(null);
  t.after(() => recorder._setDecoderFactory(fakeDecoder));
  const conn = joinVoiceChannel({ channelId: VC, guildId: GUILD, adapterCreator: () => ({ sendPayload: () => true, destroy() {} }) });
  t.after(() => { try { conn.destroy(); } catch {} });
  recorder.init(fakeClient());
  const c = recorder.startRecording({ guildId: GUILD, starterId: null });

  await speak(conn, 'u1', [...opusPackets(50), ...opusPackets(100, 0), ...opusPackets(50)]);
  const u = c.users.u1;
  assert.ok(Math.abs(u.keptSec - 2.42) < 0.1, `寫入 ${u.keptSec}`);
  leave('u1');
  await tick();
  await new Promise(r => setTimeout(r, 50));
  const [file] = recorder.userFiles(c, 'u1');
  const r = spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-f', 's16le', '-ac', '1', '-ar', '48000', '-'], { maxBuffer: 1 << 24 });
  assert.equal(r.status, 0, r.stderr.toString());
  const seconds = r.stdout.length / 2 / 48000;
  assert.ok(Math.abs(seconds - u.keptSec) < 0.05, `檔案長 ${seconds} 秒，寫入 ${u.keptSec} 秒`);
  await recorder.stopRecording(GUILD);
  recorder._reset();
});

test('錄音：關閉前把檔案收尾、存進度，場次保留；重啟後接著錄', async (t) => {
  const conn = joinVoiceChannel({ channelId: VC, guildId: GUILD, adapterCreator: () => ({ sendPayload: () => true, destroy() {} }) });
  t.after(() => { try { conn.destroy(); } catch {} });
  recorder.init(fakeClient());
  const c = recorder.startRecording({ guildId: GUILD, starterId: null });
  await speak(conn, 'u1', packets(20)); // 0.4 秒：還在 Ogg 的緩衝裡、沒寫成頁
  const file = path.join(TMP, 'recordings', c.id, c.users.u1.files[0]);

  await recorder._flushAll();
  // 收尾後最後一頁是結尾頁（header_type 有 EOS 旗標 0x04），緩衝的封包都寫進去了
  const buf = fs.readFileSync(file);
  const last = buf.lastIndexOf(Buffer.from('OggS'));
  assert.equal(buf[last + 5] & 0x04, 0x04, '最後一頁要是結尾頁');
  assert.equal(Number(buf.readBigUInt64LE(last + 6)), 20 * 960, '20 個封包都寫進去');
  assert.equal(recorder.isAttached(GUILD), false);
  const saved = JSON.parse(fs.readFileSync(path.join(TMP, 'recordings', 'active.json'), 'utf8'));
  assert.ok(saved[GUILD], '場次還在進度檔裡');
  assert.ok(Math.abs(saved[GUILD].users.u1.effectiveSec - 0.4) < 0.001);

  // 重啟
  recorder._reset();
  recorder.init(fakeClient());
  recorder._watch();
  assert.equal(recorder.isAttached(GUILD), true);
  await speak(conn, 'u1', packets(10));
  assert.equal(recorder.getCampaign(GUILD).users.u1.files.length, 2);
  await recorder.stopRecording(GUILD);
  recorder._reset();
});

test('錄音：進度檔沒記到最後一個檔案（當掉）時，重啟後不會蓋掉已經錄好的檔案', async (t) => {
  const conn = joinVoiceChannel({ channelId: VC, guildId: GUILD, adapterCreator: () => ({ sendPayload: () => true, destroy() {} }) });
  t.after(() => { try { conn.destroy(); } catch {} });
  recorder.init(fakeClient());
  const c = recorder.startRecording({ guildId: GUILD, starterId: null });
  const stateFile = path.join(TMP, 'recordings', 'active.json');
  const before = fs.readFileSync(stateFile, 'utf8'); // u1 還沒開口時的進度
  await speak(conn, 'u1', packets(60));
  const first = path.join(TMP, 'recordings', c.id, c.users.u1.files[0]);
  await recorder._flushAll();
  const size = fs.statSync(first).size;

  // 當掉：進度檔停在 u1 開口之前
  fs.writeFileSync(stateFile, before);
  recorder._reset();
  recorder.init(fakeClient());
  recorder._watch();
  await speak(conn, 'u1', packets(10));
  const c2 = recorder.getCampaign(GUILD);
  assert.match(c2.users.u1.files[0], /_002\.ogg$/, '跳過已經存在的 001');
  assert.equal(fs.statSync(first).size, size, '001 沒有被蓋掉');
  await recorder.stopRecording(GUILD);
  recorder._reset();
});

test('錄音：連線斷掉就暫停，新連線出現後接回', async (t) => {
  const conn = joinVoiceChannel({ channelId: VC, guildId: GUILD, adapterCreator: () => ({ sendPayload: () => true, destroy() {} }) });
  recorder.init(fakeClient());
  const c = recorder.startRecording({ guildId: GUILD, textChannelId: 'tc', starterId: 'u1' });
  await speak(conn, 'u3', packets(10));
  assert.equal(c.users.u3.name, 'abc'); // 不能當檔名的字元去掉

  conn.destroy();
  await tick();
  assert.equal(recorder.isAttached(GUILD), false);
  recorder._watch();
  assert.equal(recorder.isAttached(GUILD), false, '沒有連線時維持暫停');

  const conn2 = joinVoiceChannel({ channelId: VC, guildId: GUILD, adapterCreator: () => ({ sendPayload: () => true, destroy() {} }) });
  t.after(() => { try { conn2.destroy(); } catch {} });
  recorder._watch();
  assert.equal(recorder.isAttached(GUILD), true);
  await speak(conn2, 'u3', packets(10));
  assert.equal(c.users.u3.files.length, 2);

  assert.throws(() => recorder.startRecording({ guildId: GUILD, textChannelId: 'tc', starterId: 'u1' }), /already/);
  await recorder.stopRecording(GUILD);
  recorder._reset();
});

test('錄音：沒錄到任何人的場次結束時整個刪掉', async () => {
  recorder.init(fakeClient());
  const c = recorder.startRecording({ guildId: 'g-empty', textChannelId: 'tc', starterId: 'u1' });
  const dir = path.join(TMP, 'recordings', c.id);
  assert.ok(fs.existsSync(dir));
  const result = await recorder.stopRecording('g-empty');
  assert.deepEqual(result.users, {});
  assert.equal(fs.existsSync(dir), false);
  recorder._reset();
});

test('cleanupOld：沒設 VOICE_RECORD_KEEP_DAYS 不刪；有設就刪超過天數的場次，進行中的不刪', (t) => {
  recorder.init(fakeClient());
  const active = recorder.startRecording({ guildId: 'g-old', textChannelId: 'tc', starterId: 'u1' });
  const root = path.join(TMP, 'recordings');
  const old = path.join(root, '20200101-000000');
  fs.mkdirSync(old, { recursive: true });
  const past = new Date(Date.now() - 30 * 86400000);
  fs.utimesSync(old, past, past);
  fs.utimesSync(path.join(root, active.id), past, past);
  assert.equal(recorder.cleanupOld(), 0, '預設不自動刪除');
  assert.ok(fs.existsSync(old));
  process.env.VOICE_RECORD_KEEP_DAYS = '7';
  t.after(() => { delete process.env.VOICE_RECORD_KEEP_DAYS; });
  assert.equal(recorder.cleanupOld(), 1);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(path.join(root, active.id)), true);
  return recorder.stopRecording('g-old').then(() => recorder._reset());
});

test('safeName：去掉不能當檔名的字元', () => {
  assert.equal(recorder.safeName('a/b:c*?', '1'), 'abc');
  assert.equal(recorder.safeName('  ..  ', '123'), '123');
  assert.equal(recorder.safeName(undefined, '9'), '9');
});
