// handlers/voice/oggOpusWriter.js
// 把 Discord 收到的 Opus 封包直接包成 .ogg 檔（不重新編碼）。
// prism-media 1.3 只有 Ogg 解封裝，沒有封裝，所以自己寫；格式依 RFC 3533（Ogg）＋ RFC 7845（Ogg Opus）。
// 沒講話的時段 Discord 不送封包，檔案裡自然只有講話的部分。

const fs = require('fs');

// Ogg 的 CRC32：多項式 0x04C11DB7、不反轉、初值 0
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04C11DB7) : (r << 1);
    t[i] = r >>> 0;
  }
  return t;
})();

function oggCrc(buf) {
  let crc = 0;
  for (let i = 0; i < buf.length; i++) {
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ buf[i]) & 0xFF]) >>> 0;
  }
  return crc;
}

// 一個 Opus 封包有幾個 48kHz 取樣（RFC 6716 §3.1 的 TOC 位元組）
function opusPacketSamples(packet) {
  if (!packet || packet.length < 1) return 0;
  const toc = packet[0];
  const config = toc >> 3;
  let frame; // 單位：48kHz 取樣數
  if (config < 12) frame = [480, 960, 1920, 2880][config & 3];        // SILK 10/20/40/60ms
  else if (config < 16) frame = [480, 960][config & 1];               // Hybrid 10/20ms
  else frame = [120, 240, 480, 960][config & 3];                      // CELT 2.5/5/10/20ms
  const code = toc & 3;
  let count;
  if (code === 0) count = 1;
  else if (code === 3) count = packet.length >= 2 ? (packet[1] & 0x3F) : 0;
  else count = 2;
  return frame * count;
}

const FLAG_BOS = 0x02;
const FLAG_EOS = 0x04;
const PAGE_MAX_PACKETS = 50;   // 20ms 封包 → 約 1 秒一頁
const PAGE_MAX_SEGMENTS = 255;

class OggOpusWriter {
  /**
   * @param {string} filePath
   * @param {{ channels?: number, vendor?: string }} [opts] Discord 送的是雙聲道 Opus
   */
  constructor(filePath, { channels = 2, vendor = 'MouseBot' } = {}) {
    this.filePath = filePath;
    this.serial = (Math.random() * 0xFFFFFFFF) >>> 0;
    this.seq = 0;
    this.granule = 0;     // 已寫入的取樣數（48kHz）
    this.bytes = 0;       // 已寫入檔案的位元組數
    this.packets = 0;
    this.pending = [];    // 還沒寫成頁的封包
    this.closed = false;
    this.out = fs.createWriteStream(filePath);
    this.out.on('error', (err) => { this.error = err; });

    const head = Buffer.alloc(19);
    head.write('OpusHead', 0, 'ascii');
    head[8] = 1;                       // version
    head[9] = channels;
    head.writeUInt16LE(312, 10);       // pre-skip（libopus 預設值）
    head.writeUInt32LE(48000, 12);     // 原始取樣率（僅供參考）
    head.writeInt16LE(0, 16);          // output gain
    head[18] = 0;                      // channel mapping family
    this._writePage([head], 0, FLAG_BOS);

    const vendorBuf = Buffer.from(vendor, 'utf8');
    const tags = Buffer.alloc(8 + 4 + vendorBuf.length + 4);
    tags.write('OpusTags', 0, 'ascii');
    tags.writeUInt32LE(vendorBuf.length, 8);
    vendorBuf.copy(tags, 12);
    tags.writeUInt32LE(0, 12 + vendorBuf.length); // 沒有其他標籤
    this._writePage([tags], 0, 0);
  }

  /** 秒數（已寫入＋待寫入的封包） */
  get seconds() {
    return this.granule / 48000;
  }

  writePacket(packet) {
    if (this.closed || !packet?.length) return;
    this.pending.push(packet);
    this.granule += opusPacketSamples(packet);
    this.packets++;
    const segs = this.pending.reduce((n, p) => n + Math.floor(p.length / 255) + 1, 0);
    if (this.pending.length >= PAGE_MAX_PACKETS || segs > PAGE_MAX_SEGMENTS - 10) {
      this._flush(0);
    }
  }

  _flush(flags) {
    if (!this.pending.length && !(flags & FLAG_EOS)) return;
    this._writePage(this.pending, this.granule, flags);
    this.pending = [];
  }

  _writePage(packets, granule, flags) {
    const lacing = [];
    for (const p of packets) {
      let n = p.length;
      while (n >= 255) { lacing.push(255); n -= 255; }
      lacing.push(n);
    }
    const header = Buffer.alloc(27 + lacing.length);
    header.write('OggS', 0, 'ascii');
    header[4] = 0;
    header[5] = flags;
    header.writeBigUInt64LE(BigInt(granule), 6);
    header.writeUInt32LE(this.serial, 14);
    header.writeUInt32LE(this.seq++, 18);
    header.writeUInt32LE(0, 22);
    header[26] = lacing.length;
    for (let i = 0; i < lacing.length; i++) header[27 + i] = lacing[i];
    const page = Buffer.concat([header, ...packets]);
    page.writeUInt32LE(oggCrc(page), 22);
    this.out.write(page);
    this.bytes += page.length;
  }

  /** 寫入結尾頁並關檔；回傳是否有任何音訊 */
  close() {
    if (this.closed) return Promise.resolve(this.packets > 0);
    this.closed = true;
    this._flush(FLAG_EOS);
    return new Promise((resolve) => {
      this.out.end(() => resolve(this.packets > 0));
    });
  }
}

module.exports = { OggOpusWriter, opusPacketSamples, oggCrc };
