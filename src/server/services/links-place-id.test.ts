import "dotenv/config";
import { describe, it, expect } from "vitest";
import { updateBusinessLinks, getAllTenantLinks, getVisibleLinks } from "./links";
import { registerOwnerAndTenant } from "./tenant";
import { RequestContext } from "../security/permissions";

const ID = "ChIJZzKktu2n3zgRUkWn3sBNOg8";
const FULL = `https://search.google.com/local/writereview?placeid=${ID}`;

async function newBusiness() {
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const b = await registerOwnerAndTenant({
    email: `placeid-${stamp}@test.com`,
    password: "Password123!",
    name: "Place Owner",
    businessName: "Place Cafe",
    slug: `place-${stamp}`,
    emailVerified: true,
  });
  const ctx: RequestContext = { userId: b.user.id, tenantId: b.tenant.id, role: "owner", requestId: "req-place" };
  return { b, ctx };
}

const google = (url: string, enabled = true) => ({ type: "google_review" as const, label: "Leave a Google review", url, enabled, sortOrder: 1 });

describe("Google review button from a Place ID", () => {
  it("saves only a Place ID as the full review link, and customers are sent there", async () => {
    const { b, ctx } = await newBusiness();
    await updateBusinessLinks(ctx, [google(ID)]);

    const stored = (await getAllTenantLinks(b.tenant.id)).find((l) => l.type === "google_review")!;
    expect(stored.url).toBe(FULL);
    const visible = (await getVisibleLinks(b.tenant.id)).find((l) => l.type === "google_review")!;
    expect(visible.url).toBe(FULL);
  });

  it("still accepts a g.page link, and replaces the old link when a Place ID is given later", async () => {
    const { b, ctx } = await newBusiness();
    await updateBusinessLinks(ctx, [google("https://g.page/r/abc123/review")]);
    expect((await getAllTenantLinks(b.tenant.id))[0].url).toBe("https://g.page/r/abc123/review");

    await updateBusinessLinks(ctx, [google(`  ${ID} `)]);
    const after = await getAllTenantLinks(b.tenant.id);
    expect(after).toHaveLength(1);
    expect(after[0].url).toBe(FULL);
  });

  it("refuses text that is neither a Place ID nor a Google link, with a helpful message", async () => {
    const { ctx } = await newBusiness();
    await expect(updateBusinessLinks(ctx, [google("my cafe")])).rejects.toThrow(/Place ID/);
    await expect(updateBusinessLinks(ctx, [google("ChIJshort")])).rejects.toThrow(/Place ID/);
    await expect(updateBusinessLinks(ctx, [google("https://evil.example/review")])).rejects.toThrow(/google\.com|goo\.gl/);
    // A switched-off button doesn't need a link yet
    await expect(updateBusinessLinks(ctx, [google("", false)])).resolves.toBeDefined();
  });
});
