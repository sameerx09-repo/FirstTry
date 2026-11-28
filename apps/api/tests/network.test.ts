import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { createApp } from "../src/app.js";
import { makeZip, validateBundle } from "../src/bundles.js";
import { localPassword } from "../src/seeds.js";
import { cspFor, manifestSchema } from "@firsttry/shared";

let system: Awaited<ReturnType<typeof createApp>>,
  free = "",
  premium = "";

async function call(
  url: string,
  method: any = "GET",
  body?: any,
  cookie = "",
  bearer = "",
) {
  const r = await system.app.inject({
    url: "/api/v1" + url,
    method,
    headers: {
      "x-firsttry-request": "1",
      ...(cookie ? { cookie } : {}),
      ...(bearer ? { authorization: "Bearer " + bearer } : {}),
    },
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

const manifest = (slug: string, domains: string[], version = "1.0.0") => ({
  id: slug,
  name: slug,
  description: "A network test",
  version,
  runtime: "webview-v1",
  entry: "index.html",
  category: "utility",
  estimatedDurationSeconds: 30,
  ageRating: "general",
  capabilities: [],
  network: { allowedDomains: domains },
  assets: {},
});
const bundle = (
  slug: string,
  domains: string[],
  js: string,
  version = "1.0.0",
) =>
  makeZip({
    "manifest.json": JSON.stringify(manifest(slug, domains, version)),
    "index.html": '<!doctype html><title>T</title><script src="a.js"></script>',
    "a.js": js,
  });
const b64 = (z: Uint8Array) => Buffer.from(z).toString("base64");

beforeAll(async () => {
  system = await createApp({ memory: true });
  free = await login("other@firsttry.local");
  premium = await login("developer@firsttry.local");
});
afterAll(async () => system.app.close());

describe("manifest domains", () => {
  const parse = (domains: string[]) =>
    manifestSchema.safeParse(manifest("net-test", domains)).success;
  it("accepts plain lowercase hostnames", () => {
    expect(parse([])).toBe(true);
    expect(parse(["api.example.com", "abc123.supabase.co"])).toBe(true);
  });
  it.each([
    ["wildcard", "*.example.com"],
    ["scheme", "https://api.example.com"],
    ["path", "api.example.com/v1"],
    ["port", "api.example.com:8443"],
    ["uppercase", "API.example.com"],
    ["ip address", "203.0.113.7"],
    ["no dot", "localhost"],
    ["internal", "db.internal"],
    ["our runtime origin", "app-1.mini.firsttry.invalid"],
    ["userinfo", "a@b.example.com"],
  ])("rejects %s", (_name, d) => {
    expect(parse([d])).toBe(false);
  });
  it("rejects duplicates and more than five", () => {
    expect(parse(["a.example.com", "a.example.com"])).toBe(false);
    expect(
      parse(["a", "b", "c", "d", "e", "f"].map((x) => x + ".example.com")),
    ).toBe(false);
  });
});

describe("bundle scan with declared domains", () => {
  const ok = (domains: string[], js: string) =>
    validateBundle(bundle("net-test", domains, js));
  const api = ["api.example.com"];
  it("allows fetch and WebSocket only to declared https/wss hosts", () => {
    expect(() =>
      ok(api, 'fetch("https://api.example.com/items");'),
    ).not.toThrow();
    expect(() =>
      ok(api, 'new WebSocket("wss://api.example.com/live");'),
    ).not.toThrow();
  });
  it("still bans fetch and URLs when nothing is declared", () => {
    expect(() => ok([], 'fetch("/x");')).toThrow(/Disallowed/);
    expect(() => ok([], 'var u="https://api.example.com/";')).toThrow(
      /Disallowed/,
    );
  });
  it.each([
    ["another host", 'fetch("https://evil.example.org/");'],
    ["a look-alike subdomain", 'fetch("https://api.example.com.evil.net/");'],
    ["userinfo redirection", 'fetch("https://api.example.com@evil.net/");'],
    ["plain http", 'fetch("http://api.example.com/");'],
    ["plain ws", 'new WebSocket("ws://api.example.com/");'],
  ])("rejects %s", (_name, js) => {
    expect(() => ok(api, js)).toThrow(/Disallowed/);
  });
  it("keeps every other ban in force", () => {
    for (const js of [
      'eval("1")',
      'new Worker("w.js")',
      'var x=new XMLHttpRequest();x.open("GET","https://api.example.com/")',
      'import("https://api.example.com/m.js")',
    ])
      expect(() => ok(api, js)).toThrow(/Disallowed/);
  });
});

describe("content security policy", () => {
  it("is closed without domains and lists only declared hosts with them", () => {
    expect(cspFor([])).toContain("connect-src 'none'");
    const csp = cspFor(["api.example.com"]);
    expect(csp).toContain(
      "connect-src https://api.example.com wss://api.example.com;",
    );
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-src 'none'");
  });
});

describe("plans and network", () => {
  const upload = (
    cookie: string,
    appId: string,
    zip: Uint8Array,
    dev = false,
  ) =>
    call(
      `/developer/apps/${appId}/upload`,
      "POST",
      { zipBase64: b64(zip), dev },
      cookie,
    );
  const create = async (cookie: string, slug: string) =>
    (
      await call(
        "/developer/apps",
        "POST",
        {
          slug,
          title: slug,
          summary: "Network plan test",
          category: "utility",
        },
        cookie,
      )
    ).data.id as string;

  it("refuses declared domains on the free plan", async () => {
    const id = await create(free, "net-free");
    const r = await upload(
      free,
      id,
      bundle(
        "net-free",
        ["api.example.com"],
        'fetch("https://api.example.com/");',
      ),
    );
    expect(r.status).toBe(403);
    expect(r.data).toMatchObject({
      code: "plan_feature",
      feature: "network",
      plan: "free",
    });
    // The same bundle without the domain is still just an offline mini-app.
    expect(
      (await upload(free, id, bundle("net-free", [], "var a=1;"))).status,
    ).toBe(200);
  });

  it("limits premium to its domain count", async () => {
    const id = await create(premium, "net-premium");
    const four = ["a", "b", "c", "d"].map((x) => x + ".example.com");
    const r = await upload(
      premium,
      id,
      bundle("net-premium", four, "var a=1;"),
    );
    expect(r.status).toBe(403);
    expect(r.data).toMatchObject({
      code: "quota_exceeded",
      limit: "network",
      max: 3,
    });
    expect(
      (
        await upload(
          premium,
          id,
          bundle("net-premium", four.slice(0, 3), "var a=1;"),
        )
      ).status,
    ).toBe(200);
  });

  it("puts the domains in the signed grant and revokes them if the plan lapses", async () => {
    const id = await create(premium, "net-grant");
    const up = await upload(
      premium,
      id,
      bundle(
        "net-grant",
        ["api.example.com"],
        'fetch("https://api.example.com/");',
      ),
      true,
    );
    expect(up.status).toBe(200);
    const open = () =>
      call(
        "/sessions",
        "POST",
        { appId: id, versionId: "dev", preview: true },
        premium,
      );
    const s = await open();
    expect(s.status).toBe(200);
    expect(s.data.allowedDomains).toEqual(["api.example.com"]);
    const token = s.data.payload + "." + s.data.signature;
    const claim = JSON.parse(
      Buffer.from(s.data.payload, "base64url").toString(),
    );
    expect(claim.allowedDomains).toEqual(["api.example.com"]);
    const renewed = await call(
      `/sessions/${s.data.sessionId}/renew`,
      "POST",
      {},
      "",
      token,
    );
    expect(renewed.status).toBe(200);
    expect(renewed.data.allowedDomains).toEqual(["api.example.com"]);

    await system.db.query("UPDATE users SET plan='free' WHERE id='dev-a'");
    try {
      const again = await call(
        `/sessions/${s.data.sessionId}/renew`,
        "POST",
        {},
        "",
        token,
      );
      expect(again.status).toBe(403);
      expect(again.data).toMatchObject({
        code: "plan_feature",
        feature: "network",
      });
      expect((await open()).status).toBe(403);
    } finally {
      await system.db.query("UPDATE users SET plan='premium' WHERE id='dev-a'");
    }
    expect((await open()).status).toBe(200);
  });

  it("gives offline apps an empty list", async () => {
    const id = await create(premium, "net-offline");
    await upload(premium, id, bundle("net-offline", [], "var a=1;"), true);
    const s = await call(
      "/sessions",
      "POST",
      { appId: id, versionId: "dev", preview: true },
      premium,
    );
    expect(s.data.allowedDomains).toEqual([]);
  });
});
