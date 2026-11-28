import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { createApp } from "../src/app.js";
import { makeZip } from "../src/bundles.js";
import { localPassword } from "../src/seeds.js";
import { entitlementsByPlan } from "@firsttry/shared/plans";

let system: Awaited<ReturnType<typeof createApp>>,
  free = "", // other@firsttry.local: free plan
  premium = ""; // developer@firsttry.local: premium plan

async function call(url: string, method: any = "GET", body?: any, cookie = "") {
  const r = await system.app.inject({
    url: "/api/v1" + url,
    method,
    headers: { "x-firsttry-request": "1", ...(cookie ? { cookie } : {}) },
    ...(body !== undefined ? { payload: body } : {}),
  });
  return {
    status: r.statusCode,
    data: r.headers["content-type"]?.includes("json") ? r.json() : r.rawPayload,
    cookie: r.cookies.map((c) => c.name + "=" + c.value).join("; "),
  };
}
const login = async (email: string) =>
  (await call("/auth/login", "POST", { email, password: localPassword }))
    .cookie;
const zip = (slug: string, version: string) =>
  Buffer.from(
    makeZip({
      "manifest.json": JSON.stringify({
        id: slug,
        name: slug,
        description: "A plan limits test",
        version,
        runtime: "webview-v1",
        entry: "index.html",
        category: "utility",
        estimatedDurationSeconds: 30,
        ageRating: "general",
        capabilities: [],
        network: { allowedDomains: [] },
        assets: {},
      }),
      "index.html":
        '<!doctype html><title>T</title><script src="a.js"></script>',
      "a.js": `document.body.textContent=${JSON.stringify(version)};`,
    }),
  ).toString("base64");
const create = (slug: string, cookie: string) =>
  call(
    "/developer/apps",
    "POST",
    { slug, title: slug, summary: "Plan test app", category: "utility" },
    cookie,
  );

beforeAll(async () => {
  system = await createApp({ memory: true });
  free = await login("other@firsttry.local");
  premium = await login("developer@firsttry.local");
});
afterAll(async () => system.app.close());

describe("developer plans", () => {
  it("reports the plan, its limits and usage", async () => {
    const f = (await call("/developer/plan", "GET", undefined, free)).data;
    expect(f.plan).toBe("free");
    expect(f.entitlements).toEqual(entitlementsByPlan.free);
    expect(f.usage.apps).toBe(0);
    const p = (await call("/developer/plan", "GET", undefined, premium)).data;
    expect(p.plan).toBe("premium");
    expect(p.entitlements).toEqual(entitlementsByPlan.premium);
    expect(p.usage.apps).toBeGreaterThan(entitlementsByPlan.free.maxApps);
    expect((await call("/developer/plan")).status).toBe(401);
  });

  it("stops a free developer at the app cap with a typed error", async () => {
    for (let i = 0; i < entitlementsByPlan.free.maxApps; i++)
      expect((await create("free-app-" + i, free)).status).toBe(200);
    const over = await create("free-app-over", free);
    expect(over.status).toBe(403);
    expect(over.data).toMatchObject({
      code: "quota_exceeded",
      limit: "maxApps",
      max: entitlementsByPlan.free.maxApps,
      plan: "free",
    });
    expect(over.data.error).toContain("Plan limit reached");
    expect(
      (await call("/developer/plan", "GET", undefined, free)).data.usage.apps,
    ).toBe(entitlementsByPlan.free.maxApps);
  });

  it("does not apply the free cap to a premium developer", async () => {
    expect((await create("premium-extra", premium)).status).toBe(200);
  });

  it("keeps only the newest dev builds a free plan allows", async () => {
    const apps = (await call("/developer/apps", "GET", undefined, free)).data;
    const a = apps.find((x: any) => x.slug === "free-app-0");
    for (let i = 0; i < entitlementsByPlan.free.devBuildsKept + 4; i++)
      expect(
        (
          await call(
            `/developer/apps/${a.id}/upload`,
            "POST",
            { zipBase64: zip("free-app-0", "1.0." + i), dev: true },
            free,
          )
        ).status,
      ).toBe(200);
    const n = Number(
      (
        await system.db.query(
          "SELECT count(*) n FROM versions WHERE app_id=$1 AND dev=true",
          [a.id],
        )
      )[0].n,
    );
    expect(n).toBe(entitlementsByPlan.free.devBuildsKept);
  });

  it("blocks a new version once the free version cap is reached", async () => {
    const apps = (await call("/developer/apps", "GET", undefined, free)).data;
    const a = apps.find((x: any) => x.slug === "free-app-1");
    for (let i = 0; i < entitlementsByPlan.free.versionsKept; i++)
      expect(
        (
          await call(
            `/developer/apps/${a.id}/upload`,
            "POST",
            { zipBase64: zip("free-app-1", "1.0." + i) },
            free,
          )
        ).status,
      ).toBe(200);
    const over = await call(
      `/developer/apps/${a.id}/upload`,
      "POST",
      { zipBase64: zip("free-app-1", "2.0.0") },
      free,
    );
    expect(over.status).toBe(403);
    expect(over.data).toMatchObject({
      code: "quota_exceeded",
      limit: "versionsKept",
    });
    // Dev builds are not versions and stay available.
    expect(
      (
        await call(
          `/developer/apps/${a.id}/upload`,
          "POST",
          { zipBase64: zip("free-app-1", "9.0.0"), dev: true },
          free,
        )
      ).status,
    ).toBe(200);
  });
});
