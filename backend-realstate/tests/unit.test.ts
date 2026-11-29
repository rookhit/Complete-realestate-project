// Unit tests for the rules that protect accounts, money figures and the site's pages. No database or
// network: run with `npm test` (Node's built-in test runner through tsx, nothing extra to install).
import { describe, test } from "node:test";
import assert from "node:assert/strict";

// jwt.ts refuses to load without a long secret; a throwaway one for the tests.
process.env.JWT_ACCESS_SECRET ??= "test-secret-test-secret-test-secret-0123456789";

describe("prices", async () => {
  const { formatPrice, unitSuffix } = await import("@/lib/content/format");

  test("sale prices read as Cr / Lakh, rent adds /mo", () => {
    assert.equal(formatPrice(69_900_000, "For Sale"), "NPR 6.99 Cr");
    assert.equal(formatPrice(3_500_000, "For Sale"), "NPR 35 Lakh");
    assert.equal(formatPrice(120_000, "For Rent"), "NPR 1.2 L/mo");
    assert.equal(formatPrice(85_000, "For Rent"), "NPR 85,000/mo");
    assert.equal(formatPrice(null, "For Sale"), "Negotiable");
  });

  test("price units: per Aana, per year, none", () => {
    assert.equal(formatPrice(3_000_000, "For Sale", "per Aana"), "NPR 30 Lakh/Aana");
    assert.equal(unitSuffix("per year", "For Rent"), "/yr");
    assert.equal(unitSuffix(null, "For Rent"), "/mo");
    assert.equal(unitSuffix("", "For Sale"), "");
  });
});

describe("Google Maps short links (SSRF guard)", async () => {
  const { resolveMapLink, isGoogleMapsHost } = await import("@/lib/content/geo");

  test("only Google's own hosts are followed", () => {
    for (const ok of ["maps.app.goo.gl", "goo.gl", "www.google.com", "maps.google.com", "google.com", "www.google.com.np", "consent.google.com"]) {
      assert.equal(isGoogleMapsHost(ok), true, ok);
    }
    // "google.x.io" passed the old pattern: its owner could point it at internal addresses.
    for (const bad of ["google.x.io", "google.ab.cd", "evilgoogle.com", "google.com.evil.io", "maps.app.goo.gl.evil.io", "127.0.0.1", "metadata.google.internal"]) {
      assert.equal(isGoogleMapsHost(bad), false, bad);
    }
  });

  test("a pin in a long link is read without any request", async () => {
    const r = await resolveMapLink("https://www.google.com/maps/place/x/@27.7172,85.3240,17z");
    assert.deepEqual(r.point, { lat: 27.7172, lng: 85.324 });
  });

  test("look-alike hosts are never fetched", async () => {
    // These return at once with a warning: the host check comes before any fetch.
    for (const url of [
      "https://google.x.io/maps.app.goo.gl/abc",
      "https://maps.app.goo.gl.evil.io/abc",
      "http://maps.app.goo.gl/abc",
    ]) {
      const r = await resolveMapLink(url);
      assert.equal(r.point, null, url);
    }
  });
});

describe("media file names", async () => {
  const { cardKeyOf } = await import("@/lib/storage/r2");

  test("an uploaded photo has an 800 px copy beside it", () => {
    const key = "properties/photos/2026-11/0093677d-8ad3-42b4-a00b-5dab20a000c2.jpg";
    assert.equal(cardKeyOf(key), "properties/photos/2026-11/0093677d-8ad3-42b4-a00b-5dab20a000c2.w800.jpg");
  });

  test("anything else has none (videos, odd names, path tricks)", () => {
    assert.equal(cardKeyOf("properties/videos/2026-11/0093677d-8ad3-42b4-a00b-5dab20a000c2.mp4"), null);
    assert.equal(cardKeyOf("properties/photos/2026-11/../../secret.jpg"), null);
  });
});

describe("page head (XSS)", async () => {
  const { headHtml, propertyMeta } = await import("@/lib/seo/meta");
  const contact = { address: "Kathmandu", phone: "+977 9800000000", email: "a@b.c", hours: "" };
  const evil = `</title><script>alert(1)</script>"`;
  const html = headHtml("https://www.nepalbhoomi.com", propertyMeta("https://www.nepalbhoomi.com", {
    id: 1, title: evil, tagline: "", description: evil, listing: "For Sale", type: "Land", price: "NPR 1 Cr", priceNum: 10_000_000,
    location: "Kathmandu", district: "Kathmandu", hero: "", gallery: [], beds: 0, baths: 0, landArea: "—", builtArea: "—", nbId: "NBS001",
  } as never), contact);

  test("a title with HTML can't open a <script>", () => {
    assert.ok(!html.includes("<script>alert(1)"), "raw script tag found in the head");
    assert.ok(html.includes("&lt;script&gt;") || html.includes("\\u003cscript"), "title not escaped");
  });
});

describe("passwords and sign-in tokens", async () => {
  const { hashPassword, verifyPassword } = await import("@/lib/auth/password");
  const { signAccessToken, verifyAccessToken, signMfaToken } = await import("@/lib/auth/jwt");

  test("passwords are hashed with bcrypt and checked", async () => {
    const hash = await hashPassword("correct horse battery");
    assert.match(hash, /^\$2[aby]\$12\$/, "bcrypt with cost 12");
    assert.equal(await verifyPassword("correct horse battery", hash), true);
    assert.equal(await verifyPassword("wrong", hash), false);
  });

  test("a signed token is accepted; a changed one is not", async () => {
    const token = await signAccessToken({ sub: "user-1", role: "USER" });
    assert.equal((await verifyAccessToken(token)).sub, "user-1");
    const [h, p, s] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, "base64url").toString()), role: "ADMIN" })).toString("base64url");
    await assert.rejects(verifyAccessToken(`${h}.${forged}.${s}`));
  });

  test("an unsigned token (alg none) is refused", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify({ sub: "x", role: "ADMIN", iss: "realstate-api", aud: "realstate-api", exp: 9_999_999_999 })).toString("base64url");
    await assert.rejects(verifyAccessToken(`${header}.${body}.`));
  });

  test("the 2FA step token can't be used as a sign-in token", async () => {
    await assert.rejects(verifyAccessToken(await signMfaToken("user-1")));
  });
});

describe("session limits", async () => {
  const { SESSION_LIMITS } = await import("@/lib/auth/refresh-token");
  const DAY = 24 * 60 * 60 * 1000;

  test("admin: 1 day idle, 3 days at most; members: 7 and 30", () => {
    assert.deepEqual(SESSION_LIMITS.ADMIN, { idleMs: DAY, absoluteMs: 3 * DAY });
    assert.deepEqual(SESSION_LIMITS.USER, { idleMs: 7 * DAY, absoluteMs: 30 * DAY });
  });
});

describe("input rules", async () => {
  const { registerSchema } = await import("@/lib/validation/auth");
  const { propertyPatchSchema } = await import("@/lib/validation/property");
  const good = { email: "A@Example.com", password: "long enough pw", confirmPassword: "long enough pw", name: "Ram", phone: "9812345678" };

  test("sign-up: a role can't be sent along, and weak input is refused", () => {
    const parsed = registerSchema.parse({ ...good, role: "ADMIN" });
    assert.equal("role" in parsed, false, "unknown fields are dropped");
    assert.equal(parsed.email, "a@example.com");
    assert.equal(registerSchema.safeParse({ ...good, password: "short", confirmPassword: "short" }).success, false);
    assert.equal(registerSchema.safeParse({ ...good, confirmPassword: "different" }).success, false);
    assert.equal(registerSchema.safeParse({ ...good, phone: "12345" }).success, false);
  });

  test("video links: https only, at most 10", () => {
    assert.equal(propertyPatchSchema.safeParse({ videoLinks: ["https://www.youtube.com/shorts/x"] }).success, true);
    assert.equal(propertyPatchSchema.safeParse({ videoLinks: ["http://youtube.com/x"] }).success, false);
    assert.equal(propertyPatchSchema.safeParse({ videoLinks: ["javascript:alert(1)"] }).success, false);
    assert.equal(propertyPatchSchema.safeParse({ videoLinks: Array(11).fill("https://x.com/a") }).success, false);
  });
});
