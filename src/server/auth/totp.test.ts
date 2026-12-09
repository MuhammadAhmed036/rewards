import { describe, it, expect } from "vitest";
import {
  base32Decode,
  base32Encode,
  generateRecoveryCode,
  generateTotpSecret,
  hashRecoveryCode,
  hotp,
  matchTotp,
  normaliseRecoveryCode,
  otpauthUri,
  totpCode,
  totpCounter,
} from "./totp";

// RFC 6238 appendix B: the secret is the ASCII string "12345678901234567890" (SHA-1)
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));

describe("TOTP (RFC 6238 / RFC 4226)", () => {
  it("base32 round-trips", () => {
    const bytes = Buffer.from("hello world, this is 20b");
    expect(base32Decode(base32Encode(bytes)).equals(bytes)).toBe(true);
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
  });

  it("matches the RFC 4226 HOTP test values", () => {
    const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
    expected.forEach((code, counter) => expect(hotp(RFC_SECRET, counter)).toBe(code));
  });

  it("matches the RFC 6238 SHA-1 test times (last 6 digits)", () => {
    expect(totpCode(RFC_SECRET, 59_000)).toBe("287082");
    expect(totpCode(RFC_SECRET, 1_111_111_109_000)).toBe("081804");
    expect(totpCode(RFC_SECRET, 1_111_111_111_000)).toBe("050471");
    expect(totpCode(RFC_SECRET, 1_234_567_890_000)).toBe("005924");
    expect(totpCode(RFC_SECRET, 2_000_000_000_000)).toBe("279037");
  });

  it("accepts the current code and one step of clock drift, but not two", () => {
    const at = 1_700_000_000_000;
    const now = totpCounter(at);
    expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, now), at)).toBe(now);
    expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, now - 1), at)).toBe(now - 1);
    expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, now + 1), at)).toBe(now + 1);
    expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, now - 2), at)).toBeNull();
    expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, now + 2), at)).toBeNull();
  });

  it("refuses a code that was already used, or an older one", () => {
    const at = 1_700_000_000_000;
    const now = totpCounter(at);
    const code = hotp(RFC_SECRET, now);
    expect(matchTotp(RFC_SECRET, code, at, now)).toBeNull(); // same step again: replay
    expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, now - 1), at, now)).toBeNull(); // older than the last one used
    expect(matchTotp(RFC_SECRET, hotp(RFC_SECRET, now + 1), at, now)).toBe(now + 1); // a newer one is fine
  });

  it("rejects anything that isn't six digits", () => {
    const at = 1_700_000_000_000;
    for (const bad of ["", "12345", "1234567", "abcdef", "12 456", "١٢٣٤٥٦"]) {
      expect(matchTotp(RFC_SECRET, bad, at)).toBeNull();
    }
  });

  it("makes a fresh 160-bit secret and a scannable otpauth link", () => {
    const a = generateTotpSecret();
    expect(a).toMatch(/^[A-Z2-7]{32}$/);
    expect(generateTotpSecret()).not.toBe(a);
    const uri = otpauthUri({ secret: a, account: "me@shop.com", issuer: "Rappio Rewards" });
    expect(uri.startsWith("otpauth://totp/Rappio%20Rewards:me%40shop.com?")).toBe(true);
    const q = new URL(uri).searchParams;
    expect(q.get("secret")).toBe(a);
    expect(q.get("issuer")).toBe("Rappio Rewards");
    expect(q.get("digits")).toBe("6");
    expect(q.get("period")).toBe("30");
  });
});

describe("Recovery codes", () => {
  it("look like XXXXX-XXXXX with no confusing characters, and are different every time", () => {
    const codes = Array.from({ length: 50 }, generateRecoveryCode);
    for (const c of codes) expect(c).toMatch(/^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
    expect(new Set(codes).size).toBe(50);
  });

  it("ignore case, dashes and spaces when typed, and are bound to the person", () => {
    expect(normaliseRecoveryCode(" k7qh2-9xmdp ")).toBe("K7QH29XMDP");
    expect(hashRecoveryCode("user-1", "k7qh2-9xmdp")).toBe(hashRecoveryCode("user-1", "K7QH2 9XMDP"));
    expect(hashRecoveryCode("user-1", "K7QH2-9XMDP")).not.toBe(hashRecoveryCode("user-2", "K7QH2-9XMDP"));
    expect(hashRecoveryCode("user-1", "K7QH2-9XMDP")).not.toContain("K7QH2");
  });
});
