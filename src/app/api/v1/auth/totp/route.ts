import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import { users } from "@/server/db/schema";
import { guardApiRequest } from "@/server/auth/route-guard";
import { requireRecentAuth } from "@/server/auth/reauth";
import { CodeError } from "@/server/services/email-codes";
import {
  beginTotpSetup,
  disableTotp,
  enableTotp,
  getTotpStatus,
  regenerateRecoveryCodes,
} from "@/server/services/totp";
import { logAuditEvent } from "@/server/services/audit";
import { RateLimitError, rateLimitResponse } from "@/server/security/rate-limit";
import type { UserRole } from "@/server/security/permissions";

// Same people as the emailed sign-in code: anyone who works for a business, and platform admins
const ROLES: UserRole[] = ["owner", "manager", "staff", "marketing", "platform_admin"];

const noStore = { "Cache-Control": "no-store" };

/** Whether an authenticator app is set up, and how many recovery codes are left. */
export async function GET(request: NextRequest) {
  const guard = await guardApiRequest(request, { allowedRoles: ROLES });
  if ("response" in guard) return guard.response;
  return NextResponse.json({ data: await getTotpStatus(guard.ctx.userId) }, { headers: noStore });
}

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("setup") }),
  z.object({ action: z.literal("enable"), code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code from your app.") }),
  z.object({ action: z.literal("regenerate") }),
  z.object({ action: z.literal("disable") }),
]);

/**
 * Setup, turning off and new recovery codes all need a recent password (or emailed code) confirmation, so
 * someone borrowing an unlocked screen can't enrol their own phone or switch protection off.
 * Switching on also needs a real code from the app, so a typo can't lock the person out.
 */
export async function POST(request: NextRequest) {
  const guard = await guardApiRequest(request, { allowedRoles: ROLES });
  if ("response" in guard) return guard.response;
  const { ctx } = guard;

  try {
    const body = bodySchema.parse(await request.json().catch(() => ({})));
    const [user] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, ctx.userId)).limit(1);
    if (!user) return NextResponse.json({ error: { code: "UNAUTHORIZED", message: "Sign in again." } }, { status: 401 });

    if (body.action === "enable") {
      const { recoveryCodes } = await enableTotp(user.id, body.code);
      await logAuditEvent(ctx, { action: "auth.totp_enabled", targetType: "user", targetId: user.id });
      return NextResponse.json({ data: { enabled: true, recoveryCodes } }, { headers: noStore });
    }

    const denied = await requireRecentAuth(request);
    if (denied) return denied;

    if (body.action === "setup") {
      return NextResponse.json({ data: await beginTotpSetup(user.id, user.email) }, { headers: noStore });
    }
    if (body.action === "regenerate") {
      const { recoveryCodes } = await regenerateRecoveryCodes(user.id);
      await logAuditEvent(ctx, { action: "auth.totp_recovery_codes_regenerated", targetType: "user", targetId: user.id });
      return NextResponse.json({ data: { recoveryCodes } }, { headers: noStore });
    }
    await disableTotp(user.id);
    await logAuditEvent(ctx, { action: "auth.totp_disabled", targetType: "user", targetId: user.id });
    return NextResponse.json({ data: { enabled: false } }, { headers: noStore });
  } catch (err) {
    if (err instanceof RateLimitError) return rateLimitResponse(err);
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: { code: "BAD_REQUEST", message: err.errors[0]?.message || "Check what you entered." } }, { status: 400 });
    }
    if (err instanceof CodeError) {
      return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: 400 });
    }
    console.error("Authenticator setting failed:", err);
    return NextResponse.json({ error: { code: "INTERNAL_ERROR", message: "Something went wrong. Please try again." } }, { status: 500 });
  }
}
