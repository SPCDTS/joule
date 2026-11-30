import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { it } from "vitest";
import { buildPairingPayload } from "../src/cua/pairing";
import { renderQrPng } from "../src/shared/qrcode-png";

function parsePng(bytes: Uint8Array) {
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatParts: Uint8Array[] = [];

  while (offset < bytes.length) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0, false);
      height = dv.getUint32(4, false);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (type === "IDAT") {
      idatParts.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }

  const idat = new Uint8Array(idatParts.reduce((s, p) => s + p.length, 0));
  let pos = 0;
  for (const part of idatParts) {
    idat.set(part, pos);
    pos += part.length;
  }
  const pixels = inflateSync(idat);
  return { width, height, bitDepth, colorType, pixels };
}

it("renderQrPng 生成合法 8-bit 灰度二维码 PNG（含四周白边与黑白模块）", () => {
  const sample = JSON.stringify({
    v: 1,
    origin: "https://agent.example.test",
    claimUrl: "https://agent.example.test/cua/join/android/claim",
    ticket: `${crypto.randomUUID()}.${Date.now() + 600_000}.${"a".repeat(64)}.${"b".repeat(64)}`,
    expires: Date.now() + 600_000,
  });
  const png = renderQrPng(sample);
  const parsed = parsePng(png);
  assert.equal(parsed.width, parsed.height);
  assert.ok(parsed.width >= 240 && parsed.width <= 1024);
  assert.equal(parsed.bitDepth, 8);
  assert.equal(parsed.colorType, 0);
  assert.equal(parsed.pixels.length, (parsed.width + 1) * parsed.height);

  // 首行和末行属于静默区，必须全白（0xFF，仅首字节滤波标记为 0）
  assert.equal(parsed.pixels[0], 0);
  for (let x = 1; x <= parsed.width; x++) {
    assert.equal(parsed.pixels[x], 0xff);
  }
  let black = 0;
  let white = 0;
  for (let y = 0; y < parsed.height; y++) {
    const rowStart = y * (parsed.width + 1);
    assert.equal(parsed.pixels[rowStart], 0);
    for (let x = 1; x <= parsed.width; x++) {
      if (parsed.pixels[rowStart + x] === 0x00) black++;
      else if (parsed.pixels[rowStart + x] === 0xff) white++;
    }
  }
  assert.ok(black > 0 && white > 0);
  assert.equal(black + white, parsed.width * parsed.height);
});

it("buildPairingPayload 区分 android JSON 与 mac/windows 接入命令", () => {
  const issued = {
    ticket: `${crypto.randomUUID()}.${Date.now() + 600_000}.${"a".repeat(64)}.${"b".repeat(64)}`,
    expires: Date.now() + 600_000,
    origin: "https://agent.example.test",
  };

  const android = buildPairingPayload("android", issued);
  assert.equal(android.qrFormat, "json");
  assert.equal(android.command, undefined);
  assert.deepEqual(JSON.parse(android.qrText), {
    v: 1,
    origin: issued.origin,
    claimUrl: "https://agent.example.test/cua/join/android/claim",
    ticket: issued.ticket,
    expires: issued.expires,
  });

  const mac = buildPairingPayload("mac", issued);
  assert.equal(mac.qrFormat, "command");
  assert.ok(mac.command?.includes("/cua/join/mac.sh"));
  assert.ok(mac.command?.includes(issued.ticket));

  const win = buildPairingPayload("windows", issued);
  assert.equal(win.qrFormat, "command");
  assert.ok(win.command?.includes("/cua/join/windows.ps1"));
  assert.ok(win.command?.includes(issued.ticket));
});
