import { deflateSync } from "node:zlib";
import { encode, type QrCodeGenerateOptions } from "uqr";

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)), false);
  return chunk;
}

export interface QrPngOptions {
  targetPx?: number;
  border?: number;
  ecc?: QrCodeGenerateOptions["ecc"];
}

/** 将任意文本编码为标准 8-bit 灰度 QR Code PNG（自带白边，适配微信/QQ 发送与各类扫码器识别）。 */
export function renderQrPng(text: string, options: QrPngOptions = {}): Uint8Array {
  if (!text) throw new Error("empty_qr_text");
  const qr = encode(text, { ecc: options.ecc ?? "M", border: options.border ?? 4 });
  const modules = qr.size;
  const maxDim = 1024;
  const scale = Math.max(4, Math.min(Math.floor(maxDim / modules), Math.floor((options.targetPx ?? 480) / modules)));
  const width = modules * scale;
  const raw = new Uint8Array((width + 1) * width);

  for (let my = 0; my < modules; my++) {
    const row = qr.data[my]!;
    const baseRow = new Uint8Array(width + 1);
    baseRow[0] = 0; // PNG filter type: None
    baseRow.fill(0xff, 1);
    for (let mx = 0; mx < modules; mx++) {
      if (row[mx]) baseRow.fill(0x00, 1 + mx * scale, 1 + (mx + 1) * scale);
    }
    for (let sy = 0; sy < scale; sy++) {
      raw.set(baseRow, (my * scale + sy) * (width + 1));
    }
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, width, false);
  ihdr[8] = 8; // 8-bit grayscale
  ihdr[9] = 0; // color type: grayscale

  const idat = new Uint8Array(deflateSync(raw));
  const chunks = [PNG_SIGNATURE, makeChunk("IHDR", ihdr), makeChunk("IDAT", idat), makeChunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(chunks.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of chunks) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
