import "dotenv/config";
import crypto from "crypto";
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { users } from "../db/schema";
import { POST as loginRoute } from "@/app/api/v1/auth/login/route";
import { POST as verifyRoute } from "@/app/api/v1/auth/login/verify/route";
import { POST as reauthRoute } from "@/app/api/v1/auth/reauth/route";
import { POST as totpRoute, GET as totpStatus } from "@/app/api/v1/auth/totp/route";
import { registerOwnerAndTenant } from "../services/tenant";
import { openSecret } from "@/lib/secret-box";
import { hotp, totpCounter } from "./totp";

// The password step allows 5 sign-ins a minute per email; these tests sign in more often than that on purpose.
// Everything else in the limiter (including the authenticator-code limit under test) stays real.
vi.mock("../security/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../security/rate-limit")>()),
  checkLoginRateLimit: async () => undefined,
}));

// Only the clock is faked (timers stay real), so the authenticator step can be moved forward between sign-ins.
beforeAll(() => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() }));
afterAll(() => vi.useRealTimers());

const PASSWORD = "Password123!";
const BASE = "http://localhost:3000";

let ip = 1;
const headers = (cookie?: string) => ({
  "Content-Type": "application/json",
  "x-forwarded-for": `10.9.${Math.floor(ip / 250)}.${ip++ % 250}`,
  ...(cookie ? { cookie } : {}),
});
const post = (path: string, body: unknown, cookie?: string) =>
  new NextRequest(`${BASE}${path}`, { method: "POST", headers: headers(cookie), body: JSON.stringify(body) });
const get = (path: string, cookie?: string) => new NextRequest(`${BASE}${path}`, { headers: headers(cookie) });
const cookieOf = (res: Response) => {
  const raw = res.headers.getSetCookie().find((c) => c.includes("loyalty_session="));
  return raw ? raw.split(";")[0] : undefined;
};

/** One business owner with their own authenticator, so each describe block is independent. */
function newOwner(label: string) {
  const stamp = `${Date.now()}${Math.floor(Math.random() * 100000)}`;
  const email = `owner-${label}-${stamp}@totp.test`;
  const owner = { email, userId: "", secret: "", recoveryCodes: [] as string[], lastStep: 0 };

  /**
   * A code for a step not used before. Only 3 different codes are valid at any real moment (the current
   * 30-second step and one either side), so each call moves the test clock on by one step.
   */
  const freshCode = () => {
    vi.setSystemTime(new Date(Date.now() + 30_000));
    const step = totpCounter(Date.now());
    owner.lastStep = step;
    return hotp(owner.secret, step);
  };
  const passwordLogin = () => loginRoute(post("/api/v1/auth/login", { email, password: PASSWORD }));
  const row = async () => (await db.select().from(users).where(eq(users.id, owner.userId)).limit(1))[0];

  /** Registers, confirms the password, sets up and switches on the authenticator. Returns a signed-in cookie. */
  const enrol = async () => {
    await registerOwnerAndTenant({ email, password: PASSWORD, name: "Totp Owner", businessName: `Totp ${label}`, slug: `totp-${label}-${stamp}`, emailVerified: true });
    owner.userId = (await db.select().from(users).where(eq(users.email, email)).limit(1))[0].id;
    const cookie = cookieOf(await passwordLogin())!;
    await reauthRoute(post("/api/v1/auth/reauth", { password: PASSWORD }, cookie));
    owner.secret = (await (await totpRoute(post("/api/v1/auth/totp", { action: "setup" }, cookie))).json()).data.secret;
    const enable = await totpRoute(post("/api/v1/auth/totp", { action: "enable", code: freshCode() }, cookie));
    owner.recoveryCodes = (await enable.json()).data.recoveryCodes;
    return cookie;
  };
  return { ...owner, owner, freshCode, passwordLogin, row, enrol };
}

describe("Setting up an authenticator app (FR-008)", () => {
  const t = newOwner("setup");

  it("needs a recent password confirmation to start setup", async () => {
    await registerOwnerAndTenant({ email: t.email, password: PASSWORD, name: "Totp Owner", businessName: "Totp setup", slug: `totp-setup-${Date.now()}`, emailVerified: true });
    t.owner.userId = (await db.select().from(users).where(eq(users.email, t.email)).limit(1))[0].id;
    const cookie = cookieOf(await t.passwordLogin())!;
    const res = await totpRoute(post("/api/v1/auth/totp", { action: "setup" }, cookie));
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("REAUTH_REQUIRED");
    expect((await reauthRoute(post("/api/v1/auth/reauth", { password: PASSWORD }, cookie))).status).toBe(200);

    const setup = await totpRoute(post("/api/v1/auth/totp", { action: "setup" }, cookie));
    expect(setup.status).toBe(200);
    const data = (await setup.json()).data;
    t.owner.secret = data.secret;
    expect(data.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(data.qrDataUrl.startsWith("data:image/png;base64,")).toBe(true);

    // Stored encrypted, and not active yet
    const stored = await t.row();
    expect(stored.totpSecret).toBeTruthy();
    expect(stored.totpSecret).not.toContain(data.secret);
    expect(openSecret(stored.totpSecret!)).toBe(data.secret);
    expect(stored.totpEnabledAt).toBeNull();
    expect((await (await t.passwordLogin()).json()).data.mfaRequired).toBeUndefined();

    // A wrong code does not switch it on; a real one does
    expect((await totpRoute(post("/api/v1/auth/totp", { action: "enable", code: "000000" }, cookie))).status).toBe(400);
    expect((await (await totpStatus(get("/api/v1/auth/totp", cookie))).json()).data.enabled).toBe(false);

    const enable = await totpRoute(post("/api/v1/auth/totp", { action: "enable", code: t.freshCode() }, cookie));
    expect(enable.status).toBe(200);
    const codes: string[] = (await enable.json()).data.recoveryCodes;
    expect(codes).toHaveLength(8);

    const after = await t.row();
    expect(after.totpEnabledAt).not.toBeNull();
    expect(after.totpRecoveryHashes).toHaveLength(8);
    // Only hashes are kept, never the codes themselves
    expect(JSON.stringify(after.totpRecoveryHashes)).not.toContain(codes[0].replace("-", ""));
  });
});

describe("Signing in with an authenticator app (FR-008)", () => {
  const t = newOwner("login");

  it("asks for a code after the password, signs in with a correct one, and uses up the challenge", async () => {
    await t.enrol();
    const login = await (await t.passwordLogin()).json();
    expect(login.data.mfaRequired).toBe(true);
    expect(login.data.method).toBe("totp");
    expect(login.data.emailHint).toBeUndefined();

    expect((await verifyRoute(post("/api/v1/auth/login/verify", { challenge: login.data.challenge, code: "000000" }))).status).toBe(401);
    const ok = await verifyRoute(post("/api/v1/auth/login/verify", { challenge: login.data.challenge, code: t.freshCode() }));
    expect(ok.status).toBe(200);
    expect(cookieOf(ok)).toBeDefined();

    const again = await verifyRoute(post("/api/v1/auth/login/verify", { challenge: login.data.challenge, code: t.freshCode() }));
    expect(again.status).toBe(401);
  });

  it("refuses a code that was already used, even on a brand new sign-in", async () => {
    const first = await (await t.passwordLogin()).json();
    const code = t.freshCode();
    expect((await verifyRoute(post("/api/v1/auth/login/verify", { challenge: first.data.challenge, code }))).status).toBe(200);

    const second = await (await t.passwordLogin()).json();
    expect((await verifyRoute(post("/api/v1/auth/login/verify", { challenge: second.data.challenge, code }))).status).toBe(401);
  });

  it("cannot skip the password: a made-up challenge with a valid code gets no session", async () => {
    const stranger = `${t.owner.userId}.${crypto.randomUUID()}`;
    const res = await verifyRoute(post("/api/v1/auth/login/verify", { challenge: stranger, code: t.freshCode() }));
    expect(res.status).toBe(401);
    expect(cookieOf(res)).toBeUndefined();
  });

  it("accepts a recovery code once, in any spelling, and never again", async () => {
    const first = await (await t.passwordLogin()).json();
    const typed = t.owner.recoveryCodes[0].toLowerCase().replace("-", " ");
    const ok = await verifyRoute(post("/api/v1/auth/login/verify", { challenge: first.data.challenge, code: typed }));
    expect(ok.status).toBe(200);
    expect(cookieOf(ok)).toBeDefined();

    const second = await (await t.passwordLogin()).json();
    const reuse = await verifyRoute(post("/api/v1/auth/login/verify", { challenge: second.data.challenge, code: t.owner.recoveryCodes[0] }));
    expect(reuse.status).toBe(401);
    expect((await t.row()).totpRecoveryHashes).toHaveLength(7);
  });

  it("needs a recent confirmation to turn off, then goes back to a plain password sign-in", async () => {
    const login = await (await t.passwordLogin()).json();
    const signedIn = await verifyRoute(post("/api/v1/auth/login/verify", { challenge: login.data.challenge, code: t.freshCode() }));
    const cookie = cookieOf(signedIn)!;

    expect((await totpRoute(post("/api/v1/auth/totp", { action: "disable" }, cookie))).status).toBe(403);
    expect((await reauthRoute(post("/api/v1/auth/reauth", { password: PASSWORD }, cookie))).status).toBe(200);
    expect((await totpRoute(post("/api/v1/auth/totp", { action: "disable" }, cookie))).status).toBe(200);

    const plain = await t.passwordLogin();
    expect((await plain.json()).data.mfaRequired).toBeUndefined();
    expect(cookieOf(plain)).toBeDefined();
    const stored = await t.row();
    expect(stored.totpSecret).toBeNull();
    expect(stored.totpRecoveryHashes).toHaveLength(0);
  });
});

describe("Guessing codes", () => {
  const t = newOwner("guess");

  it("is cut off after 8 wrong tries on the account, even across fresh sign-ins", async () => {
    await t.enrol();
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) {
      const body = await (await t.passwordLogin()).json();
      statuses.push((await verifyRoute(post("/api/v1/auth/login/verify", { challenge: body.data.challenge, code: "111111" }))).status);
    }
    expect(statuses.slice(0, 8).every((s) => s === 401)).toBe(true);
    expect(statuses[8]).toBe(429);

    // While locked out, even the right code is refused
    const body = await (await t.passwordLogin()).json();
    const res = await verifyRoute(post("/api/v1/auth/login/verify", { challenge: body.data.challenge, code: t.freshCode() }));
    expect(res.status).toBe(429);
    expect(cookieOf(res)).toBeUndefined();
  });
});
