import { describe, expect, it } from "vitest";
import { containsSecret, redactInPlace, safeClip } from "../src/shared/redact";

describe("shared redact engine", () => {
  it("detects and redacts PEM private keys, GitHub PATs, Google/AWS keys, OpenAI keys, JWTs, headers, and URL userinfo", () => {
    const samples = [
      ["pem", "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA123456\n-----END RSA PRIVATE KEY-----", "[私钥已隐藏]"],
      ["github_pat_classic", "token=ghp_1234567890abcdefghij1234567890", "[令牌已隐藏]"],
      ["github_pat_fine", "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz", "[令牌已隐藏]"],
      ["google_api_key", "key=AIzaSyDummyKeyValue1234567890123456789012", "[令牌已隐藏]"],
      ["google_oauth", "ya29.a0AfB_byDummyOAuthAccessToken1234567890", "[令牌已隐藏]"],
      ["aws_key", "AKIAIOSFODNN7EXAMPLE", "[令牌已隐藏]"],
      ["openai_key", "sk-proj-synthetic-1234567890", "[已隐藏]"],
      ["jwt", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTYifQ.signature_part_12345", "[已隐藏]"],
      ["bearer_inline", "Authorization: Bearer super-secret-bearer-token", "[认证已隐藏]"],
      ["basic_kv", "authorization=Basic dXNlcjpwYXNz", "[认证已隐藏]"],
      ["url_userinfo", "https://alice:s3cr3t@example.com/api", "https://example.com/api"],
    ] as const;

    for (const [name, raw, expectedFragment] of samples) {
      expect(containsSecret(raw), name).toBe(true);
      const res = redactInPlace(`prefix ${raw} suffix`);
      expect(res.redacted, name).toBe(true);
      expect(res.text, name).toContain("prefix ");
      expect(res.text, name).toContain(" suffix");
      expect(res.text, name).toContain(expectedFragment);
      expect(redactInPlace(res.text).text, `${name} idempotent`).toBe(res.text);
    }

    const headerLine = redactInPlace("prefix\nAuthorization: custom-secret-token\nnext_line");
    expect(headerLine.redacted).toBe(true);
    expect(headerLine.text).toBe("prefix\nAuthorization: [已隐藏]\nnext_line");
    expect(redactInPlace(headerLine.text).text).toBe(headerLine.text);

    const headerIndented = redactInPlace("prefix\nAuthorization: first-line\n  indented-secret\nnext_line");
    expect(headerIndented.text).toBe("prefix\nAuthorization: [已隐藏]\nnext_line");
  });

  it("avoids false positives on numeric counts, booleans, and JSON schemas", () => {
    const benignSamples = [
      '{"token": 500, "max_token": 4096}',
      '{\n  "token": {\n    "type": "string",\n    "description": "pagination cursor"\n  }\n}',
      '{"secret": false, "password": null, "api_key": ""}',
      "input_tokens: 1200\noutput_tokens: 300",
    ];
    for (const sample of benignSamples) {
      expect(containsSecret(sample), sample).toBe(false);
      expect(redactInPlace(sample).text, sample).toBe(sample);
    }
  });

  it("safeClip redacts secrets before truncating at boundary", () => {
    const boundary = "a".repeat(72) + " ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const clipped = safeClip(boundary, 80);
    expect(clipped.redacted).toBe(true);
    expect(clipped.text).not.toContain("ghp_");
    expect(clipped.text.length).toBeLessThanOrEqual(80);
    expect(clipped.chars).toBe(boundary.length);
  });
});
