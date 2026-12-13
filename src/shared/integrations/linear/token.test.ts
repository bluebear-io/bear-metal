import { describe, expect, it, vi } from "vitest";

import type { Logger } from "../../logger.js";
import { AppTokenProvider } from "./token.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function tokenResponse(accessToken: string, expiresIn = 30 * 24 * 60 * 60): Response {
  return new Response(JSON.stringify({ access_token: accessToken, token_type: "Bearer", expires_in: expiresIn }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function makeProvider(fetchFn: typeof fetch, now: () => number) {
  return new AppTokenProvider({
    clientId: "cid",
    clientSecret: "secret",
    scopes: "read,write",
    tokenEndpoint: "https://token.test/oauth/token",
    fetchFn,
    now,
  });
}

describe("AppTokenProvider", () => {
  it("keeps token caches independent across provider instances", async () => {
    const firstFetch = vi.fn(async () => new Response(JSON.stringify({ access_token: "first", expires_in: 3600 }), { status: 200 }));
    const secondFetch = vi.fn(async () => new Response(JSON.stringify({ access_token: "second", expires_in: 3600 }), { status: 200 }));
    const first = new AppTokenProvider({ clientId: "first", clientSecret: "secret", scopes: "read", fetchFn: firstFetch });
    const second = new AppTokenProvider({ clientId: "second", clientSecret: "secret", scopes: "read", fetchFn: secondFetch });
    await expect(Promise.all([first.getToken(), second.getToken()])).resolves.toEqual(["first", "second"]);
    expect(firstFetch).toHaveBeenCalledOnce(); expect(secondFetch).toHaveBeenCalledOnce();
  });
  it("mints a token on first call and posts client_credentials form fields", async () => {
    const fetchFn = vi.fn((_url: string | URL | Request, _init?: RequestInit) =>
      Promise.resolve(tokenResponse("tok-1")),
    );
    const provider = makeProvider(fetchFn as unknown as typeof fetch, () => 0);

    expect(await provider.getToken()).toBe("tok-1");
    expect(fetchFn).toHaveBeenCalledTimes(1);

    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://token.test/oauth/token");
    expect(init?.method).toBe("POST");
    const body = (init?.body as URLSearchParams).toString();
    expect(body).toContain("grant_type=client_credentials");
    expect(body).toContain("client_id=cid");
    expect(body).toContain("client_secret=secret");
    expect(body).toContain("scope=read%2Cwrite");
  });

  it("caches the token within its lifetime (no re-mint)", async () => {
    const fetchFn = vi.fn(async () => tokenResponse("tok-1"));
    let now = 0;
    const provider = makeProvider(fetchFn as unknown as typeof fetch, () => now);

    await provider.getToken();
    now = 5 * DAY; // well within 30d, outside the 24h refresh window
    expect(await provider.getToken()).toBe("tok-1");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("re-mints inside the 24h refresh window before expiry", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse("tok-1"))
      .mockResolvedValueOnce(tokenResponse("tok-2"));
    let now = 0;
    const provider = makeProvider(fetchFn as unknown as typeof fetch, () => now);

    expect(await provider.getToken()).toBe("tok-1"); // expiresAt = 30d
    now = 30 * DAY - 12 * HOUR; // inside the final 24h window
    expect(await provider.getToken()).toBe("tok-2");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("re-mints after invalidate()", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse("tok-1"))
      .mockResolvedValueOnce(tokenResponse("tok-2"));
    const provider = makeProvider(fetchFn as unknown as typeof fetch, () => 0);

    expect(await provider.getToken()).toBe("tok-1");
    provider.invalidate();
    expect(await provider.getToken()).toBe("tok-2");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("dedupes concurrent mints into a single request", async () => {
    const fetchFn = vi.fn(async () => tokenResponse("tok-1"));
    const provider = makeProvider(fetchFn as unknown as typeof fetch, () => 0);

    const [a, b] = await Promise.all([provider.getToken(), provider.getToken()]);
    expect(a).toBe("tok-1");
    expect(b).toBe("tok-1");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("throws on a non-2xx response", async () => {
    const fetchFn = vi.fn(async () => new Response("nope", { status: 401, statusText: "Unauthorized" }));
    const provider = makeProvider(fetchFn as unknown as typeof fetch, () => 0);

    await expect(provider.getToken()).rejects.toThrow(/401/);
  });

  it("throws on a malformed response missing access_token/expires_in", async () => {
    const fetchFn = vi.fn(
      async () => new Response(JSON.stringify({ token_type: "Bearer" }), { status: 200 }),
    );
    const provider = makeProvider(fetchFn as unknown as typeof fetch, () => 0);

    await expect(provider.getToken()).rejects.toThrow(/missing access_token or expires_in/);
  });

  it("falls back to the still-valid cached token when a proactive remint fails", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse("tok-1"))
      .mockResolvedValueOnce(new Response("boom", { status: 500, statusText: "Server Error" }));
    let now = 0;
    const provider = makeProvider(fetchFn as unknown as typeof fetch, () => now);

    expect(await provider.getToken()).toBe("tok-1"); // expiresAt = 30d
    now = 30 * DAY - 12 * HOUR; // inside refresh window but token still valid
    expect(await provider.getToken()).toBe("tok-1"); // remint 500s → keep using the valid token
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("warns when it falls back to the cached token after a failed remint", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse("tok-1"))
      .mockResolvedValueOnce(new Response("boom", { status: 500, statusText: "Server Error" }));
    let now = 0;
    const warn = vi.fn();
    const provider = new AppTokenProvider({
      clientId: "cid",
      clientSecret: "secret",
      scopes: "read,write",
      tokenEndpoint: "https://token.test/oauth/token",
      fetchFn: fetchFn as unknown as typeof fetch,
      now: () => now,
      logger: { warn } as unknown as Logger,
    });

    await provider.getToken();
    now = 30 * DAY - 12 * HOUR;
    expect(await provider.getToken()).toBe("tok-1");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("throws when a remint fails and the cached token has actually expired", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse("tok-1"))
      .mockResolvedValueOnce(new Response("boom", { status: 500, statusText: "Server Error" }));
    let now = 0;
    const provider = makeProvider(fetchFn as unknown as typeof fetch, () => now);

    await provider.getToken();
    now = 30 * DAY + HOUR; // past expiry
    await expect(provider.getToken()).rejects.toThrow(/500/);
  });
});

describe("AppTokenProvider with a short refresh window", () => {
  it("reuses a one-hour token across sequential calls", async () => {
    let now = 0;
    let mints = 0;
    const fetchFn = (async () => {
      mints += 1;
      return new Response(JSON.stringify({ access_token: `token-${mints}`, expires_in: 3600 }), { status: 200 });
    }) as typeof fetch;
    const provider = new AppTokenProvider({
      clientId: "client",
      clientSecret: "secret",
      scopes: "mcp:read",
      fetchFn,
      now: () => now,
      refreshWindowMs: 60_000,
    });

    expect(await provider.getToken()).toBe("token-1");
    now += 10 * 60_000;
    expect(await provider.getToken()).toBe("token-1");
    expect(mints).toBe(1);
  });
});
