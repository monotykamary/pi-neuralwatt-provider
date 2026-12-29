import { createHash } from "node:crypto";
import { connect } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OAuthLoginCallbacks } from "@earendil-works/pi-ai/oauth";
import { makeProviderConfig } from "../index";
import { neuralwattOAuth } from "../login";

const realFetch = globalThis.fetch;

/** Stand in for the portal's token endpoint. Loopback requests still reach the callback server. */
function stubPortal(respond: () => Response = () => Response.json({ access_token: "sk-minted", token_type: "Bearer" })) {
  const requests: { url: string; form: Record<string, string> }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url).startsWith("http://127.0.0.1:")) return realFetch(url, init);
    requests.push({ url: String(url), form: Object.fromEntries(init!.body as URLSearchParams) });
    return respond();
  });
  return requests;
}

/** Start a login. `paste` answers the prompt; without it the prompt stays open, as in Pi's dialog. */
function startLogin(options: { paste?: (asked: Record<string, string>) => string; signal?: AbortSignal } = {}) {
  let opened!: (asked: { page: string; params: Record<string, string> }) => void;
  const authorize = new Promise<{ page: string; params: Record<string, string> }>((resolve) => { opened = resolve; });
  const result = neuralwattOAuth.login({
    onAuth: ({ url }) => {
      const { origin, pathname, searchParams } = new URL(url);
      opened({ page: origin + pathname, params: Object.fromEntries(searchParams) });
    },
    onManualCodeInput: async () => options.paste ? options.paste((await authorize).params) : new Promise<string>(() => {}),
    signal: options.signal,
  } as OAuthLoginCallbacks);
  result.catch(() => {});
  return { authorize, result };
}

const callbackUrl = (asked: Record<string, string>, params: Record<string, string>) =>
  `${asked.redirect_uri}?${new URLSearchParams(params)}`;

afterEach(() => { vi.unstubAllGlobals(); });

describe("browser sign-in", () => {
  it("is offered next to the API key, by the config every registration uses", () => {
    expect(makeProviderConfig([])).toMatchObject({ apiKey: "$NEURALWATT_API_KEY", oauth: neuralwattOAuth });
  });

  it("swaps the browser's one-time code for a non-expiring API key", async () => {
    const requests = stubPortal();
    const { authorize, result } = startLogin();
    const { page, params } = await authorize;
    expect(page).toBe("https://portal.neuralwatt.com/oauth/authorize");
    expect(params).toMatchObject({
      response_type: "code", client_id: "pi", scope: "apikey:create", code_challenge_method: "S256",
    });
    // The portal accepts only this address, on any port.
    expect(params.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/neuralwatt\/callback$/);

    const landed = await fetch(callbackUrl(params, { code: "one-time", state: params.state }));
    expect(landed.status).toBe(200);
    const credentials = await result;
    expect(credentials).toEqual({ access: "sk-minted", refresh: "", expires: Number.MAX_SAFE_INTEGER });
    expect(neuralwattOAuth.getApiKey(credentials)).toBe("sk-minted");

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://portal.neuralwatt.com/oauth/token");
    const { code_verifier, ...form } = requests[0].form;
    expect(form).toEqual({
      grant_type: "authorization_code", client_id: "pi", code: "one-time", redirect_uri: params.redirect_uri,
    });
    expect(createHash("sha256").update(code_verifier).digest("base64url")).toBe(params.code_challenge);
    await expect(fetch(params.redirect_uri)).rejects.toThrow(); // the callback server is closed
  });

  it.each([
    ["the callback address", (asked: Record<string, string>) => ` ${callbackUrl(asked, { code: "one-time", state: asked.state })}\n`],
    ["the code alone", () => "one-time"],
  ])("accepts %s pasted from another computer", async (_name, paste) => {
    const requests = stubPortal();
    expect((await startLogin({ paste }).result).access).toBe("sk-minted");
    expect(requests[0].form.code).toBe("one-time");
  });

  it("ignores a callback with another state and keeps waiting", async () => {
    const requests = stubPortal();
    const { authorize, result } = startLogin();
    const { params } = await authorize;
    expect((await fetch(callbackUrl(params, { code: "planted", state: "other" }))).status).toBe(400);
    expect((await fetch(new URL("/favicon.ico", params.redirect_uri).href)).status).toBe(404);
    expect(requests).toEqual([]);
    await fetch(callbackUrl(params, { code: "one-time", state: params.state }));
    await result;
    expect(requests.map(({ form }) => form.code)).toEqual(["one-time"]);
  });

  it("answers a malformed callback request and keeps waiting", async () => {
    stubPortal();
    const { authorize, result } = startLogin();
    const { params } = await authorize;
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(new URL(params.redirect_uri).port), "127.0.0.1");
      socket.once("data", (data) => { resolve(String(data)); socket.destroy(); });
      socket.once("error", reject);
      socket.write("GET // HTTP/1.1\r\nHost: localhost\r\n\r\n");
    });
    expect(answer).toMatch(/^HTTP\/1\.1 400 /);
    await fetch(callbackUrl(params, { code: "one-time", state: params.state }));
    expect((await result).access).toBe("sk-minted");
  });

  it("rejects a pasted address from another login", async () => {
    const requests = stubPortal();
    const { result } = startLogin({ paste: (asked) => callbackUrl(asked, { code: "planted", state: "other" }) });
    await expect(result).rejects.toThrow("different login");
    expect(requests).toEqual([]);
  });

  it("reports a refusal in the browser", async () => {
    stubPortal();
    const { authorize, result } = startLogin();
    const { params } = await authorize;
    await fetch(callbackUrl(params, { error: "access_denied", state: params.state }));
    await expect(result).rejects.toThrow("not approved");
  });

  it("reports why the portal refused the code", async () => {
    stubPortal(() => Response.json({ error: "invalid_grant", error_description: "The login code is expired." }, { status: 400 }));
    await expect(startLogin({ paste: () => "one-time" }).result).rejects.toThrow("The login code is expired.");
  });

  it("keeps the key when the login limit passes while the portal creates it", async () => {
    const limit = vi.spyOn(globalThis, "setTimeout");
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    let clearedBeforeExchange = false;
    stubPortal(() => {
      const timer = limit.mock.results[limit.mock.calls.findIndex(([, ms]) => ms === 5 * 60_000)].value;
      clearedBeforeExchange = cleared.mock.calls.some(([id]) => id === timer);
      return Response.json({ access_token: "sk-minted" });
    });
    await startLogin({ paste: () => "one-time" }).result;
    expect(clearedBeforeExchange).toBe(true);
  });

  it("does not open the browser for a login that is already cancelled", async () => {
    const onAuth = vi.fn();
    await expect(neuralwattOAuth.login({ onAuth, signal: AbortSignal.abort() } as unknown as OAuthLoginCallbacks))
      .rejects.toThrow("Login cancelled");
    expect(onAuth).not.toHaveBeenCalled();
  });

  it("stops when Pi cancels the login", async () => {
    stubPortal();
    const controller = new AbortController();
    const { authorize, result } = startLogin({ signal: controller.signal });
    const { params } = await authorize;
    controller.abort();
    await expect(result).rejects.toThrow("Login cancelled");
    await expect(fetch(params.redirect_uri)).rejects.toThrow();
  });
});
