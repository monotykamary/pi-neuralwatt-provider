/**
 * Browser sign-in for `/login neuralwatt`.
 *
 * The OAuth authorization code flow with PKCE for native apps (RFC 8252). The
 * portal returns a normal, non-expiring Neuralwatt API key rather than an
 * access/refresh token pair, so there is nothing to refresh. The loopback
 * callback is raced against a paste prompt for when the browser runs on
 * another machine, such as over SSH.
 */

import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai/oauth";

const PORTAL_URL = "https://portal.neuralwatt.com";
const CLIENT_ID = "pi";
const SCOPE = "apikey:create";
// The portal accepts only this host and path, on any port.
const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_PATH = "/oauth/neuralwatt/callback";
// The same limit as Pi's OpenRouter login.
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const TOKEN_TIMEOUT_MS = 30_000;

/** The code in the callback's parameters. Throws on a foreign state or a refusal. */
function codeFromCallback(params: URLSearchParams, state: string): string {
  if (params.get("state") !== state) throw new Error("The callback is from a different login. Start the login again.");
  const error = params.get("error");
  if (error === "access_denied") throw new Error("Neuralwatt sign-in was not approved");
  if (error) throw new Error(`Neuralwatt sign-in failed: ${params.get("error_description") ?? error}`);
  const code = params.get("code");
  if (!code) throw new Error("The callback has no authorization code");
  return code;
}

/** The code in what the user pasted: the callback address the portal shows, or the code alone. */
function codeFromPaste(input: string, state: string): string {
  const value = input.trim();
  if (!value) throw new Error("Missing authorization code");
  return URL.canParse(value) ? codeFromCallback(new URL(value).searchParams, state) : value;
}

/** Listen for the browser's redirect on a free port. `code` settles at the first callback for this login. */
async function startCallbackServer(state: string) {
  let resolve!: (code: string) => void;
  let reject!: (error: unknown) => void;
  const code = new Promise<string>((onCode, onError) => { resolve = onCode; reject = onError; });
  // Never observed when a pasted code wins or the server fails to start.
  code.catch(() => {});
  const server = createServer((request, response) => {
    const reply = (status: number, text: string) => {
      response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      response.end(text);
    };
    const target = request.url ?? "/";
    if (!URL.canParse(target, "http://localhost")) return reply(400, "Bad request.");
    const url = new URL(target, "http://localhost");
    if (request.method !== "GET" || url.pathname !== CALLBACK_PATH) return reply(404, "Not found.");
    // A stray request must not end the login.
    if (url.searchParams.get("state") !== state) return reply(400, "This is from a different login.");
    try {
      resolve(codeFromCallback(url.searchParams, state));
      reply(200, "Approved. Close this page and return to Pi to finish signing in.");
    } catch (error) {
      reject(error);
      reply(400, "Neuralwatt sign-in failed. Close this page and return to Pi.");
    }
  });
  await new Promise<void>((listening, failed) => {
    server.once("error", failed);
    server.listen(0, CALLBACK_HOST, listening);
  });
  return {
    code,
    redirectUri: `http://${CALLBACK_HOST}:${(server.address() as AddressInfo).port}${CALLBACK_PATH}`,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

async function exchangeCode(code: string, verifier: string, redirectUri: string, signal?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(TOKEN_TIMEOUT_MS);
  const response = await fetch(`${PORTAL_URL}/oauth/token`, {
    method: "POST",
    headers: { Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const body = await response.json().catch(() => undefined) as
    | { access_token?: unknown; error?: unknown; error_description?: unknown }
    | undefined;
  if (!response.ok) {
    throw new Error(`Neuralwatt sign-in failed: ${body?.error_description ?? body?.error ?? `HTTP ${response.status}`}`);
  }
  if (typeof body?.access_token !== "string" || !body.access_token) {
    throw new Error("Neuralwatt sign-in returned no API key");
  }
  return body.access_token;
}

async function login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
  const { signal } = callbacks;
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const callback = await startCallbackServer(state);
  let stop!: (error: Error) => void;
  const stopped = new Promise<never>((_resolve, reject) => { stop = reject; });
  stopped.catch(() => {});
  const onAbort = () => stop(new Error("Login cancelled"));
  const timer = setTimeout(() => stop(new Error("Neuralwatt sign-in timed out")), LOGIN_TIMEOUT_MS);
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    if (signal?.aborted) throw new Error("Login cancelled");
    callbacks.onAuth({
      url: `${PORTAL_URL}/oauth/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: CLIENT_ID,
        redirect_uri: callback.redirectUri,
        scope: SCOPE,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        state,
      })}`,
      instructions:
        'Approve in the browser. If Pi is on another computer, such as over SSH, choose "Approve and show a code" and paste it here.',
    });
    const pasted = callbacks.onManualCodeInput?.().then((input) => codeFromPaste(input, state));
    const code = await Promise.race([callback.code, stopped, ...(pasted ? [pasted] : [])]);
    // From here the portal may create the key: only the exchange's timeout and Pi's cancel may stop it.
    clearTimeout(timer);
    callbacks.onProgress?.("Creating your API key...");
    const access = await Promise.race([exchangeCode(code, verifier, callback.redirectUri, signal), stopped]);
    return { access, refresh: "", expires: Number.MAX_SAFE_INTEGER };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    callback.close();
  }
}

export const neuralwattOAuth = {
  name: "Neuralwatt",
  login,
  refreshToken: async (credentials: OAuthCredentials) => credentials,
  getApiKey: (credentials: OAuthCredentials) => credentials.access,
};
