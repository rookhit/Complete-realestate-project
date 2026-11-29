// Checks a running site from the outside, as a visitor or an attacker would: run after every deploy.
//   npm run test:smoke                                  → the live site
//   SMOKE_URL=https://<preview>.vercel.app npm run test:smoke  → a preview deployment
// Read-only: no account is created, nothing is saved (the one POST is refused by design).
import { describe, test } from "node:test";
import assert from "node:assert/strict";

const SITE = (process.env.SMOKE_URL || "https://www.nepalbhoomi.com").replace(/\/+$/, "");
const API = `${SITE}/api/v1`;
const STRANGER = "https://evil.example";
const get = (path: string, init?: RequestInit) => fetch(path.startsWith("http") ? path : `${SITE}${path}`, { redirect: "manual", ...init });

describe(`website ${SITE}`, () => {
  test("plain http is sent to https", { skip: !SITE.startsWith("https://") }, async () => {
    const res = await get(SITE.replace("https://", "http://") + "/");
    assert.ok([301, 308].includes(res.status), `status ${res.status}`);
    assert.match(res.headers.get("location") ?? "", /^https:\/\//);
  });

  test("home page loads with its security headers and Content-Security-Policy", async () => {
    const res = await get("/");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.ok(res.headers.get("x-frame-options"), "X-Frame-Options missing");
    assert.ok(res.headers.get("referrer-policy"), "Referrer-Policy missing");
    const html = await res.text();
    assert.match(html, /http-equiv="Content-Security-Policy"[^>]+script-src &#39;self&#39;|http-equiv="Content-Security-Policy"[^>]+script-src 'self'/);
  });

  test("private files are not served", async () => {
    for (const path of ["/.env", "/.env.local", "/.git/config", "/package.json"]) {
      const body = await (await get(path)).text();
      assert.ok(!/DATABASE_URL|JWT_|\[core\]|"dependencies"/.test(body), `${path} leaks content`);
    }
  });
});

describe(`API ${API}`, () => {
  test("public data answers", async () => {
    const version = await get(`${API}/site/version`);
    assert.equal(version.status, 200);
    const list = await get(`${API}/properties?view=card&limit=1`);
    assert.equal(list.status, 200);
    assert.ok(Array.isArray((await list.json()).data));
  });

  test("admin endpoints refuse a visitor (401)", async () => {
    for (const path of ["admin/users", "admin/properties", "admin/messages", "admin/listings", "admin/site/notifications", "admin/uploads"]) {
      const res = await get(`${API}/${path}`);
      assert.ok([401, 405].includes(res.status), `${path} answered ${res.status}`);
    }
  });

  test("a form sent from another website is refused (CSRF)", async () => {
    const res = await get(`${API}/auth/login`, {
      method: "POST", headers: { Origin: STRANGER, "Content-Type": "application/json" },
      body: JSON.stringify({ email: "nobody@example.com", password: "not-a-real-password" }),
    });
    assert.equal(res.status, 403);
  });

  test("another website can't read the API (CORS)", async () => {
    const res = await get(`${API}/properties?limit=1`, { headers: { Origin: STRANGER } });
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  });

  test("errors carry no internals", async () => {
    const res = await get(`${API}/properties/999999999`);
    assert.equal(res.status, 404);
    const body = await res.text();
    assert.ok(!/at .*\.(js|ts):\d+|prisma|stack/i.test(body), "error body shows internals");
  });

  test("the cleanup job can't be run by a visitor", async () => {
    const res = await get(`${SITE}/api/cron/cleanup-tokens`);
    assert.ok([401, 404].includes(res.status), `status ${res.status}`);
  });
});

describe("link previews", () => {
  test("a property's preview picture is small enough for WhatsApp (< 600 KB)", async () => {
    const list = (await (await get(`${API}/properties?view=card&limit=1`)).json()).data as { id: number }[];
    assert.ok(list.length > 0, "no live property to check");
    const html = await (await get(`/property/${list[0].id}`, { headers: { "User-Agent": "WhatsApp/2.23.20.0 A" } })).text();
    const image = html.match(/<meta property="og:image" content="([^"]+)"/)?.[1];
    assert.ok(image, "no og:image");
    const head = await fetch(image!, { method: "HEAD" });
    assert.equal(head.status, 200, `og:image answers ${head.status}`);
    const kb = Number(head.headers.get("content-length")) / 1024;
    assert.ok(kb < 600, `og:image is ${Math.round(kb)} KB`);
  });
});
