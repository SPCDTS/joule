import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { buildRruleFromPreset, formatRelativeTime, formatRruleZh, formatUtcToBeijingInput, parseBeijingInputToUtc, parseRruleToPreset } from "../browser/ops-format";
import { buildPairingPayload } from "../src/cua/pairing";
import { BASH_OUTPUT_MAX_BYTES, classifyContainerExit, formatBashOutput, workspaceInstanceFor } from "../src/sandbox/client";
import { classifyError } from "../src/shared/diagnostics";
import { renderQrPng } from "../src/shared/qrcode-png";
import { containsSecret, redactInPlace, safeClip } from "../src/shared/redact";

describe("shared redact engine", () => {
  it("detects and redacts PEM keys, tokens, JWTs, headers, URL userinfo, and numeric secrets without false positives", () => {
    const samples = [
      ["pem", "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA123456\n-----END RSA PRIVATE KEY-----", "[私钥已隐藏]"],
      ["github_pat", "token=ghp_1234567890abcdefghij1234567890", "[令牌已隐藏]"],
      ["github_fine", "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz", "[令牌已隐藏]"],
      ["google_api", "key=AIzaSyDummyKeyValue1234567890123456789012", "[令牌已隐藏]"],
      ["google_oauth", "ya29.a0AfB_byDummyOAuthAccessToken1234567890", "[令牌已隐藏]"],
      ["aws_key", "AKIAIOSFODNN7EXAMPLE", "[令牌已隐藏]"],
      ["openai_key", "sk-proj-synthetic-1234567890", "[已隐藏]"],
      ["jwt", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTYifQ.signature_part_12345", "[已隐藏]"],
      ["bearer", "Authorization: Bearer super-secret-bearer-token", "[认证已隐藏]"],
      ["basic_kv", "authorization=Basic dXNlcjpwYXNz", "[认证已隐藏]"],
      ["url_userinfo", "https://alice:s3cr3t@example.com/api", "https://example.com/api"],
    ] as const;
    for (const [name, raw, expected] of samples) {
      expect(containsSecret(raw), name).toBe(true);
      const res = redactInPlace(`prefix ${raw} suffix`);
      expect(res.redacted, name).toBe(true);
      expect(res.text, name).toContain(expected);
      expect(redactInPlace(res.text).text, `${name} idempotent`).toBe(res.text);
    }
    expect(redactInPlace("prefix\nAuthorization: first-line\n  indented-secret\nnext_line").text).toBe("prefix\nAuthorization: [已隐藏]\nnext_line");

    for (const sample of ["password=12345678", '{"passwd": "88888888"}', '{"token": "1234567890"}', "api_key=12345678"]) {
      expect(containsSecret(sample), sample).toBe(true);
      expect(redactInPlace(sample).text, sample).toContain("[已隐藏]");
    }
    for (const benign of ['{"token": 500, "max_token": 4096}', '{"secret": false, "password": null, "api_key": ""}', "input_tokens: 1200\noutput_tokens: 300"]) {
      expect(containsSecret(benign), benign).toBe(false);
      expect(redactInPlace(benign).text, benign).toBe(benign);
    }
    const clipped = safeClip("a".repeat(72) + " ghp_1234567890abcdefghijklmnopqrstuvwxyz", 80);
    expect(clipped.redacted).toBe(true);
    expect(clipped.text).not.toContain("ghp_");
    expect(clipped.text.length).toBeLessThanOrEqual(80);
  });
});

describe("qrcode-png & pairing", () => {
  it("renders valid 8-bit grayscale PNG with quiet zone and builds mac/windows pairing commands", () => {
    const ticket = `${crypto.randomUUID()}.${Date.now() + 600_000}.${"a".repeat(64)}.${"b".repeat(64)}`;
    const bytes = renderQrPng(JSON.stringify({ v: 1, origin: "https://agent.example.test", ticket }));
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 8, width = 0, height = 0, bitDepth = 0, colorType = 0;
    const idatParts: Uint8Array[] = [];
    while (offset < bytes.length) {
      const length = view.getUint32(offset, false), type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
      const data = bytes.subarray(offset + 8, offset + 8 + length);
      if (type === "IHDR") {
        const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
        width = dv.getUint32(0, false); height = dv.getUint32(4, false); bitDepth = data[8]!; colorType = data[9]!;
      } else if (type === "IDAT") idatParts.push(data);
      else if (type === "IEND") break;
      offset += 12 + length;
    }
    const idat = new Uint8Array(idatParts.reduce((s, p) => s + p.length, 0));
    let pos = 0; for (const part of idatParts) { idat.set(part, pos); pos += part.length; }
    const pixels = inflateSync(idat);
    assert.equal(width, height); assert.equal(bitDepth, 8); assert.equal(colorType, 0);
    assert.equal(pixels.length, (width + 1) * height); assert.equal(pixels[0], 0);
    for (let x = 1; x <= width; x++) assert.equal(pixels[x], 0xff);

    const issued = { ticket, expires: Date.now() + 600_000, origin: "https://agent.example.test" };
    expect(buildPairingPayload("mac", issued).command).toContain("/cua/join/mac.sh");
    expect(buildPairingPayload("windows", issued).command).toContain("/cua/join/windows.ps1");
  });
});

describe("ops-format helpers", () => {
  it("translates RRULE strings, formats relative times, parses Beijing datetimes, and roundtrips presets", () => {
    expect(formatRruleZh("FREQ=DAILY;BYHOUR=8;BYMINUTE=0")).toBe("每天 08:00");
    expect(formatRruleZh("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=30")).toBe("每个工作日 09:30");
    expect(formatRruleZh("FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=20;BYMINUTE=0")).toBe("每月 最后 1 天 20:00");
    expect(formatRruleZh("FREQ=MINUTELY;INTERVAL=15;COUNT=4")).toBe("每 15 分钟（共 4 次）");
    expect(formatRruleZh("FREQ=DAILY;BYSETPOS=-1")).toBe("FREQ=DAILY;BYSETPOS=-1");

    const now = 1_700_000_000_000;
    expect(formatRelativeTime(null, now)).toBe("");
    expect(formatRelativeTime(now + 30_000, now)).toBe("1 分钟内");
    expect(formatRelativeTime(now + 2 * 3600_000 + 15 * 60_000, now)).toBe("2 小时 15 分后");

    const utc = parseBeijingInputToUtc("2026-12-01T08:30");
    expect(utc).toBe(Date.UTC(2026, 11, 1, 0, 30));
    expect(formatUtcToBeijingInput(utc!)).toBe("2026-12-01T08:30");
    expect(parseBeijingInputToUtc("2026-02-30T08:00")).toBeNull();

    const daily = buildRruleFromPreset({ mode: "daily", time: "08:15", days: ["MO"], monthDay: 1, intervalMinutes: 30, custom: "" });
    expect(parseRruleToPreset(daily!)).toEqual({ mode: "daily", time: "08:15" });
    const weekly = buildRruleFromPreset({ mode: "weekly", time: "09:30", days: ["FR", "MO"], monthDay: 1, intervalMinutes: 30, custom: "" });
    expect(parseRruleToPreset(weekly!)).toEqual({ mode: "weekly", days: ["MO", "FR"], time: "09:30" });
    expect(buildRruleFromPreset({ mode: "interval", time: "08:00", days: [], monthDay: 1, intervalMinutes: 3, custom: "" })).toBeNull();
    expect(parseRruleToPreset("FREQ=HOURLY;INTERVAL=2")).toEqual({ mode: "interval", intervalMinutes: 120 });
  });
});

describe("diagnostics error classification", () => {
  it("classifies SQLite constraint, schema, and lock messages without SQLITE_* prefixes", () => {
    expect(classifyError(new Error("NOT NULL constraint failed: workspace_ops.revision"))).toEqual({
      errorName: "Error",
      code: "sqlite_constraint",
    });
    expect(classifyError(new Error("SQLITE_CONSTRAINT_UNIQUE: UNIQUE constraint failed: t.c"))).toEqual({
      errorName: "Error",
      code: "sqlite_constraint",
    });
    expect(classifyError(new Error("SQLITE_ERROR: no such column: revision"))).toEqual({
      errorName: "Error",
      code: "sqlite_schema",
    });
    expect(classifyError(new Error("no such table: workspace_ops"))).toEqual({
      errorName: "Error",
      code: "sqlite_schema",
    });
    expect(classifyError(new Error("database is locked"))).toEqual({
      errorName: "Error",
      code: "sqlite_busy",
    });
  });

  it("仅在明确配置 basic 时提升 scratch 规格，LayerFS 始终使用 basic", () => {
    for (const setting of [undefined, "lite", "invalid", "basic"]) {
      expect(workspaceInstanceFor("scratch", setting)).toBe(setting === "basic" ? "basic" : "lite");
      expect(workspaceInstanceFor("layerfs", setting)).toBe("basic");
    }
  });

  it("classifies Cloudflare Container monitor() exits, signals, expected idle stops, and redacts secrets", () => {
    const sigTermIdle = classifyContainerExit(new Error("runtime signalled the container to exit: 143"), { active: false });
    expect(sigTermIdle).toMatchObject({
      code: "runtime_signal_143",
      reason: "runtime_signalled",
      expected: true,
      exitCode: 143,
      signal: "SIGTERM",
      summary: "runtime_signal_143 (SIGTERM)",
    });

    const sigTermActive = classifyContainerExit(new Error("runtime signalled the container to exit: 143"), { active: true });
    expect(sigTermActive).toMatchObject({ code: "runtime_signal_143", reason: "runtime_signalled", expected: false, signal: "SIGTERM" });

    const sigKillIdle = classifyContainerExit(new Error("runtime signalled the container to exit: 137"), { active: false });
    expect(sigKillIdle).toMatchObject({ code: "runtime_signal_137", reason: "runtime_signalled", expected: true, exitCode: 137, signal: "SIGKILL" });

    const unexpectedOom = classifyContainerExit(new Error("container exited with unexpected exit code: 137"));
    expect(unexpectedOom).toMatchObject({
      code: "exit_137",
      reason: "unexpected_exit",
      expected: false,
      exitCode: 137,
      signal: "SIGKILL",
      summary: "exit_137 (SIGKILL/疑似 OOM)",
    });

    expect(classifyContainerExit(new Error("container exited with unexpected exit code: 1"))).toMatchObject({
      code: "exit_1",
      reason: "unexpected_exit",
      expected: false,
      exitCode: 1,
      signal: null,
      summary: "exit_1",
    });

    expect(classifyContainerExit(new Error("there is no container instance that can be provided to this durable object"))).toMatchObject({
      code: "no_container_instance",
      reason: "no_container_instance",
      expected: false,
    });

    expect(classifyContainerExit(new Error("you are requesting too many containers per second"))).toMatchObject({
      code: "container_rate_limited",
      reason: "container_rate_limited",
      expected: false,
    });

    expect(classifyContainerExit(new Error("Container stopped due to inactivity"), { active: false })).toMatchObject({
      code: "inactivity_timeout",
      reason: "inactivity_timeout",
      expected: true,
    });

    const secretExit = classifyContainerExit(new Error("Bearer sk-proj-1234567890abcdefghij"));
    expect(secretExit.message).toBe("[redacted]");
    expect(JSON.stringify(secretExit)).not.toContain("sk-proj-");
  });

  it("formats dual-stream bash output within 48 KiB budget while preserving both tails and UTF-8 boundaries", () => {
    const bigOut = "OUT_HEAD_" + "a".repeat(60 * 1024) + "_OUT_TAIL";
    const bigErr = "ERR_HEAD_" + "e".repeat(60 * 1024) + "_ERR_TAIL";
    const exported = "[exported outputs]\n- report.txt (12 B) -> r2://.tmp/report.txt";
    const status = "Command exited with code 2";
    const combined = formatBashOutput({ stdout: bigOut, stderr: bigErr, exported, status });
    expect(Buffer.byteLength(combined, "utf8")).toBeLessThanOrEqual(BASH_OUTPUT_MAX_BYTES);
    expect(combined).toContain("[stdout 前 ");
    expect(combined).toContain("_OUT_TAIL\n[stderr]\n[stderr 前 ");
    expect(combined).toContain("_ERR_TAIL");
    expect(combined).toContain(exported);
    expect(combined).toContain(status);

    // Asymmetric: short stdout stays intact while large stderr takes remaining budget (and vice versa)
    const shortOutLongErr = formatBashOutput({ stdout: "short-out", stderr: "ERR_" + "z".repeat(60 * 1024) + "_END", status });
    expect(Buffer.byteLength(shortOutLongErr, "utf8")).toBeLessThanOrEqual(BASH_OUTPUT_MAX_BYTES);
    expect(shortOutLongErr).toContain("short-out\n[stderr]\n[stderr 前 ");
    expect(shortOutLongErr).toContain("_END");

    const longOutShortErr = formatBashOutput({ stdout: "OUT_" + "x".repeat(60 * 1024) + "_END", stderr: "short-err", status });
    expect(Buffer.byteLength(longOutShortErr, "utf8")).toBeLessThanOrEqual(BASH_OUTPUT_MAX_BYTES);
    expect(longOutShortErr).toContain("[stdout 前 ");
    expect(longOutShortErr).toContain("_END\n[stderr]\nshort-err");

    // Multi-byte UTF-8 boundary check: zero U+FFFD replacement chars across CJK + 4-byte emoji
    const utf8Out = "中文🚀".repeat(12_000) + "OUT_END";
    const utf8Err = "报错⚠️".repeat(12_000) + "ERR_END";
    const utf8Combined = formatBashOutput({ stdout: utf8Out, stderr: utf8Err, status }, 2048);
    expect(Buffer.byteLength(utf8Combined, "utf8")).toBeLessThanOrEqual(2048);
    expect(utf8Combined).not.toContain("\uFFFD");
    expect(utf8Combined).toContain("OUT_END");
    expect(utf8Combined).toContain("ERR_END");
  });
});
