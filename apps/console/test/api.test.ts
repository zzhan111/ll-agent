import { afterEach, describe, expect, it, vi } from "vitest";
import {
  api,
  assertAllowedGatewayOrigin,
  clearToken,
  getToken,
  setToken,
  DEFAULT_ALLOWED_GATEWAY_ORIGINS,
  GATEWAY_URL,
  parseAllowedGatewayOrigins,
} from "../src/api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("console gateway boundary (U3)", () => {
  it("accepts default loopback and configured intranet gateway origins", () => {
    expect(DEFAULT_ALLOWED_GATEWAY_ORIGINS).toEqual(["http://127.0.0.1:4000", "http://localhost:4000"]);
    expect(assertAllowedGatewayOrigin("http://127.0.0.1:4000/")).toBe("http://127.0.0.1:4000");
    expect(assertAllowedGatewayOrigin("http://localhost:4000")).toBe("http://localhost:4000");

    const intranet = parseAllowedGatewayOrigins("http://10.0.0.10:4000, https://agent-gw.internal:8443/path");
    expect(intranet).toEqual(["http://10.0.0.10:4000", "https://agent-gw.internal:8443"]);
    expect(assertAllowedGatewayOrigin("http://10.0.0.10:4000/", intranet)).toBe("http://10.0.0.10:4000");
  });

  it("rejects untrusted origins, direct proxy/host URLs, and non-http protocols", () => {
    expect(() => assertAllowedGatewayOrigin("https://evil.example")).toThrow(/not in allowlist/);
    expect(() => assertAllowedGatewayOrigin("http://127.0.0.1:4101")).toThrow(/not in allowlist/);
    expect(() => assertAllowedGatewayOrigin("http://127.0.0.1:4201")).toThrow(/not in allowlist/);
    expect(() => assertAllowedGatewayOrigin("javascript:alert(1)")).toThrow(/protocol not allowed/);
    expect(() => assertAllowedGatewayOrigin("http://user:pass@127.0.0.1:4000")).toThrow(/credentials/);
  });

  it("runtime api calls only fetch GATEWAY_URL /api/* endpoints", async () => {
    const fetchedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (url.endsWith("/api/overview")) {
        return new Response(JSON.stringify({ tasks: [], approvals: { pending: 0 }, clock: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/world/tech")) {
        return new Response(JSON.stringify({ domain: "tech", effects: [], calls: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await api.overview();
    await api.decide("ob-1", { action: "approve" });
    await api.world("tech");

    expect(fetchedUrls).toHaveLength(3);
    for (const u of fetchedUrls) {
      expect(u.startsWith(`${GATEWAY_URL}/api/`)).toBe(true);
    }
  });

  it("sends the operator's signed-in token (sessionStorage), not a bundled one (R2-B5)", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("sessionStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
    const auths: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: unknown, init?: RequestInit) => {
      auths.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Response(JSON.stringify({ ok: true, operator: "alice" }), { status: 200 });
    }));
    setToken("  alice-token-0123456789abcdef  ");
    expect(await api.session()).toEqual({ ok: true, operator: "alice" });
    expect(auths).toEqual(["Bearer alice-token-0123456789abcdef"]);
    clearToken();
    expect(getToken()).not.toBe("alice-token-0123456789abcdef");
  });
});
