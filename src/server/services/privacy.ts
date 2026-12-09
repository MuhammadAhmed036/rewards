import { db } from "../db";
import { emitEvent } from "./events";
import { leaveAllHouseholds, purgeLapsedInvites } from "./household";
import { NOTE_RETENTION_MONTHS } from "./member-notes";
import { memberNotes, domainEvents, emailOutbox, householdMembers } from "../db/schema";
import { inArray } from "drizzle-orm";
import {
  users,
  memberships,
  tenants,
  membershipBalances,
  consentRecords,
  ledgerEntries,
  linkClickEvents,
  feedbackMessages,
  auditEvents,
} from "../db/schema";
import { invalidateUserSessions, purgeExpiredSessions } from "../auth";
import { logAuditEvent } from "./audit";
import { logoRefSql, resolveLogoUrl } from "./business-logo";
import { and, eq, desc, lt } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import crypto from "crypto";

export async function getCustomerPrivacyData(userId: string) {
  const [user] = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      createdAt: users.createdAt,
      birthMonth: users.birthMonth,
      birthDay: users.birthDay,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!user) {
    throw new Error("User not found");
  }

  // Fetch all memberships across all businesses
  const membershipRows = await db
    .select({
      id: memberships.id,
      tenantId: memberships.tenantId,
      memberNumber: memberships.memberNumber,
      status: memberships.status,
      marketingOptIn: memberships.marketingOptIn,
      emailNotifications: memberships.emailNotifications,
      joinedAt: memberships.joinedAt,
      tenantName: tenants.name,
      tenantSlug: tenants.slug,
      brandPrimaryHex: tenants.brandPrimaryHex,
      logoRef: logoRefSql,
      balance: membershipBalances.balance,
      lifetimeEarned: membershipBalances.lifetimeEarned,
      lifetimeRedeemed: membershipBalances.lifetimeRedeemed,
    })
    .from(memberships)
    .innerJoin(tenants, eq(memberships.tenantId, tenants.id))
    .leftJoin(membershipBalances, eq(memberships.id, membershipBalances.membershipId))
    .where(eq(memberships.userId, userId))
    .orderBy(desc(memberships.joinedAt));

  // Fetch consent records for all these memberships
  const membershipIds = membershipRows.map((m) => m.id);
  const consents = [];

  for (const mId of membershipIds) {
    const cRows = await db
      .select()
      .from(consentRecords)
      .where(eq(consentRecords.membershipId, mId))
      .orderBy(desc(consentRecords.createdAt));
    consents.push(...cRows);
  }

  // Google sign-ups have no password yet; the account page offers to set one
  const [pw] = await db.select({ hash: users.passwordHash }).from(users).where(eq(users.id, userId)).limit(1);

  // Cards this person shares with a friend or family member (they belong to the person who invited them)
  const owner = alias(users, "card_owner");
  const sharedRows = await db
    .select({
      id: memberships.id,
      tenantId: memberships.tenantId,
      memberNumber: memberships.memberNumber,
      status: memberships.status,
      tenantName: tenants.name,
      tenantSlug: tenants.slug,
      brandPrimaryHex: tenants.brandPrimaryHex,
      logoRef: logoRefSql,
      balance: membershipBalances.balance,
      lifetimeEarned: membershipBalances.lifetimeEarned,
      lifetimeRedeemed: membershipBalances.lifetimeRedeemed,
      sharedBy: owner.name,
    })
    .from(householdMembers)
    .innerJoin(memberships, eq(memberships.id, householdMembers.membershipId))
    .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
    .innerJoin(owner, eq(owner.id, memberships.userId))
    .leftJoin(membershipBalances, eq(membershipBalances.membershipId, memberships.id))
    .where(and(eq(householdMembers.userId, userId), eq(householdMembers.status, "active")));

  return {
    user: { ...user, hasPassword: Boolean(pw?.hash) },
    sharedCards: sharedRows.map(({ logoRef, ...c }) => ({ ...c, logoUrl: resolveLogoUrl(c.tenantId, logoRef) })),
    memberships: membershipRows.map(({ logoRef, ...m }) => ({
      ...m,
      logoUrl: resolveLogoUrl(m.tenantId, logoRef),
    })),
    consents,
  };
}

/** A customer switches service emails about one card on or off from their account (FR-055). */
export async function updateCardEmails(userId: string, membershipId: string, on: boolean) {
  const [updated] = await db
    .update(memberships)
    .set({ emailNotifications: on })
    .where(and(eq(memberships.id, membershipId), eq(memberships.userId, userId)))
    .returning();
  if (!updated) throw new Error("Membership not found or unauthorized");
  return updated;
}

export async function updateMarketingConsent(
  userId: string,
  input: {
    membershipId: string;
    granted: boolean;
    source?: string;
  }
) {
  const result = await db.transaction(async (tx) => {
    const [membership] = await tx
      .select()
      .from(memberships)
      .where(eq(memberships.id, input.membershipId))
      .limit(1);

    if (!membership || membership.userId !== userId) {
      throw new Error("Membership not found or unauthorized");
    }

    // 1. Update membership marketingOptIn flag
    const [updated] = await tx
      .update(memberships)
      .set({
        marketingOptIn: input.granted,
      })
      .where(eq(memberships.id, input.membershipId))
      .returning();

    // 2. Insert new consent record recording grant or withdrawal
    await tx.insert(consentRecords).values({
      tenantId: membership.tenantId,
      membershipId: membership.id,
      purpose: "marketing_email",
      granted: input.granted,
      textVersion: "1.0",
      source: input.source || "me_privacy_centre",
      createdAt: new Date(),
    });

    return updated;
  });
  await emitEvent(result.tenantId, input.granted ? "consent.granted" : "consent.withdrawn", {
    membershipId: result.id,
    purpose: "marketing_email",
    source: input.source || "me_privacy_centre",
  });
  return result;
}

export async function exportUserDataJson(userId: string) {
  const [user] = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!user) throw new Error("User not found");

  const membershipRows = await db
    .select({
      id: memberships.id,
      memberNumber: memberships.memberNumber,
      status: memberships.status,
      joinedAt: memberships.joinedAt,
      marketingOptIn: memberships.marketingOptIn,
      tenantName: tenants.name,
      tenantSlug: tenants.slug,
      balance: membershipBalances.balance,
      lifetimeEarned: membershipBalances.lifetimeEarned,
      lifetimeRedeemed: membershipBalances.lifetimeRedeemed,
    })
    .from(memberships)
    .innerJoin(tenants, eq(memberships.tenantId, tenants.id))
    .leftJoin(membershipBalances, eq(memberships.id, membershipBalances.membershipId))
    .where(eq(memberships.userId, userId));

  const exportData: Record<string, unknown> = {
    exportDate: new Date().toISOString(),
    regulations: "UK GDPR Article 15 / Data Protection Act 2018",
    profile: user,
    memberships: [],
  };

  for (const m of membershipRows) {
    const history = await db
      .select({
        id: ledgerEntries.id,
        occurredAt: ledgerEntries.occurredAt,
        type: ledgerEntries.type,
        pointsDelta: ledgerEntries.pointsDelta,
        basisAmountMinor: ledgerEntries.basisAmountMinor,
        reasonCode: ledgerEntries.reasonCode,
      })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.membershipId, m.id))
      .orderBy(desc(ledgerEntries.occurredAt));

    const consents = await db
      .select()
      .from(consentRecords)
      .where(eq(consentRecords.membershipId, m.id))
      .orderBy(desc(consentRecords.createdAt));

    // Private notes a shop wrote about this person are personal data too (right of access)
    const notes = await db
      .select({ body: memberNotes.body, writtenAt: memberNotes.createdAt })
      .from(memberNotes)
      .where(eq(memberNotes.membershipId, m.id))
      .orderBy(desc(memberNotes.createdAt));

    (exportData.memberships as Array<unknown>).push({
      ...m,
      transactionHistory: history,
      consentRecords: consents,
      notesKeptByShop: notes,
    });
  }

  const tenantIds = await db.select({ id: memberships.tenantId }).from(memberships).where(eq(memberships.userId, userId));
  for (const t of new Set(tenantIds.map((r) => r.id))) await emitEvent(t, "data_export.created", { scope: "customer_access_request" });

  return exportData;
}

export async function deleteAndAnonymiseAccount(userId: string) {
  return await db.transaction(async (tx) => {
    const [user] = await tx
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!user) throw new Error("User not found");

    const anonymisedId = crypto.randomUUID().slice(0, 8);
    const anonymisedEmail = `deleted-${anonymisedId}@anonymised.local`;

    // Anonymise personal fields
    await tx
      .update(users)
      .set({
        name: "Anonymised Customer",
        email: anonymisedEmail,
        passwordHash: null,
        totpSecret: null,
        totpEnabledAt: null,
        totpLastStep: null,
        totpRecoveryHashes: [],
        image: null,
        birthMonth: null,
        birthDay: null,
        deletedAt: new Date(),
      })
      .where(eq(users.id, userId));

    // Private notes shops wrote about them go too
    const theirCards = await tx.select({ id: memberships.id }).from(memberships).where(eq(memberships.userId, userId));
    if (theirCards.length > 0) {
      await tx.delete(memberNotes).where(inArray(memberNotes.membershipId, theirCards.map((c) => c.id)));
    }

    // Update memberships to deleted and revoke marketing opt-in
    await tx
      .update(memberships)
      .set({
        status: "deleted",
        marketingOptIn: false,
      })
      .where(eq(memberships.userId, userId));

    // They leave any card they share, and the ones they own stop being shared
    await leaveAllHouseholds(userId, tx);

    // Invalidate sessions immediately
    await invalidateUserSessions(userId);

    await logAuditEvent(
      { userId, role: "customer", requestId: crypto.randomUUID() },
      {
        action: "privacy.account_anonymised",
        targetType: "user",
        targetId: userId,
        reason: "Right to erasure / Account deletion request",
      },
      tx
    );

    return { success: true, message: "Account data anonymised and sessions invalidated" };
  });
}

export async function runRetentionCleanup() {
  const now = Date.now();
  const thirteenMonthsAgo = new Date(now - 13 * 30 * 24 * 60 * 60 * 1000);
  const twentyFourMonthsAgo = new Date(now - 24 * 30 * 24 * 60 * 60 * 1000);

  // 1. Retention: link click events older than 13 months
  const deletedClicks = await db
    .delete(linkClickEvents)
    .where(lt(linkClickEvents.clickedAt, thirteenMonthsAgo))
    .returning({ id: linkClickEvents.id });

  // 2. Retention: feedback messages older than 24 months
  const deletedFeedback = await db
    .delete(feedbackMessages)
    .where(lt(feedbackMessages.createdAt, twentyFourMonthsAgo))
    .returning({ id: feedbackMessages.id });

  // 3. Retention: audit events older than 24 months
  const deletedAudit = await db
    .delete(auditEvents)
    .where(lt(auditEvents.createdAt, twentyFourMonthsAgo))
    .returning({ id: auditEvents.id });

  // 3b. Retention: private customer notes older than the retention period
  const deletedNotes = await db
    .delete(memberNotes)
    .where(lt(memberNotes.createdAt, new Date(now - NOTE_RETENTION_MONTHS * 30 * 24 * 60 * 60 * 1000)))
    .returning({ id: memberNotes.id });

  // 3c. Retention: event history and delivered emails are only needed for a short while. Keeping them forever
  // fills the database (and email bodies hold personal details); the ledger and audit log are the lasting record.
  const ninetyDaysAgo = new Date(now - 90 * 24 * 60 * 60 * 1000);
  const sixtyDaysAgo = new Date(now - 60 * 24 * 60 * 60 * 1000);
  const deletedEvents = await db.delete(domainEvents).where(lt(domainEvents.createdAt, ninetyDaysAgo)).returning({ id: domainEvents.id });
  const deletedEmails = await db
    .delete(emailOutbox)
    .where(and(lt(emailOutbox.createdAt, sixtyDaysAgo), inArray(emailOutbox.status, ["sent", "dead"])))
    .returning({ id: emailOutbox.id });

  // 3d. Household invitations nobody opened
  const deletedInvites = await purgeLapsedInvites();

  // 4. Expired sign-in sessions (idle timeout passed, or staff/admin absolute limit reached)
  const deletedSessionsCount = await purgeExpiredSessions();

  return {
    deletedClicksCount: deletedClicks.length,
    deletedFeedbackCount: deletedFeedback.length,
    deletedAuditCount: deletedAudit.length,
    deletedNotesCount: deletedNotes.length,
    deletedEventsCount: deletedEvents.length,
    deletedEmailsCount: deletedEmails.length,
    deletedInvitesCount: deletedInvites,
    deletedSessionsCount,
  };
}
