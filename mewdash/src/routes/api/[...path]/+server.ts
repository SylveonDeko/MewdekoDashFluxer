import { env } from "$env/dynamic/private";
import { json } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import JSONbig from "json-bigint";
import { logger } from "$lib/logger";
import { getSession, verifyAccessToken } from "$lib/server/mobileJwt";
import {
  defaultInstanceURL,
  resolveInstanceURL,
  resolveInstanceURLByPort,
} from "$lib/server/instances";
import { canMintBackendToken, mintBackendToken } from "$lib/server/backendJwt";
import type { FluxerUser } from "$lib/types/fluxer";
import { userGuildIds } from "$lib/server/userGuilds";

/**
 * Resolved backend target plus the dashboard user behind the request. `user`
 * is `null` only for the public routes listed in `PUBLIC_ROUTES`; every other
 * unauthenticated call is refused before this is built.
 */
interface ResolvedBackend {
  backend: string;
  user: FluxerUser | null;
}

const PUBLIC_ROUTES: ReadonlyArray<{ method: string; pattern: RegExp }> = [
  { method: "GET", pattern: /^reviews$/ },
  { method: "GET", pattern: /^forms\/status\/[a-z0-9_-]{8,128}$/ },
];

function isPublicRoute(method: string, path: string): boolean {
  const normalised = normalisePath(path);
  if (normalised === null || /[?#]|\.\./.test(normalised)) return false;
  const lowered = normalised.toLowerCase();
  return PUBLIC_ROUTES.some((route) => route.method === method && route.pattern.test(lowered));
}

/**
 * Builds the outbound headers for a proxied bot API call. Always sends the
 * server-only `X-API-Key`; additionally sends a short-lived `Authorization:
 * Bearer` backend JWT when the user is known, so the bot can identify the
 * caller and attribute the request in the dashboard audit log.
 */
function botHeaders(user: FluxerUser | null, includeContentType = false): HeadersInit {
  const headers: Record<string, string> = { "X-API-Key": env.MEWDEKO_API_KEY };
  if (includeContentType) headers["Content-Type"] = "application/json";
  const backendToken = user ? mintBackendToken(user) : null;
  if (backendToken) headers["Authorization"] = `Bearer ${backendToken}`;
  return headers;
}

async function makeRequest(
  url: string,
  method: string,
  headers: HeadersInit,
  body?: BodyInit,
) {
  const response = await fetch(url, {
    method,
    headers,
    body,
  });

  try {
    const text = await response.text();
    if (!text || text.length < 1) return json(null);

    try {
      const data = JSONbig.parse(text);

      if (!response.ok) {
        if (data.errors || data.title || data.status) {
          return json(
            {
              error: {
                message: data.title || "API error",
                status: data.status,
                errors: data.errors,
                type: data.type,
              },
            },
            { status: response.status },
          );
        }
        return json(
          { error: "API error", details: data },
          { status: response.status },
        );
      }

      return json(data);
    } catch (jsonError) {
      if (!response.ok) {
        return json({ error: text }, { status: response.status });
      }
      return json({ data: text });
    }
  } catch (error) {
    logger.error(`Error processing response from ${url}:`, error);
    return json({ error: "Failed to process response" }, { status: 500 });
  }
}

/**
 * Resolves which bot instance the proxy should forward to for the current
 * request, and which dashboard user is behind it.
 *
 * Mobile clients (Bearer access JWT) supply an `X-Mobile-Instance` header
 * carrying a `botId`; browser clients (cookie session) supply an
 * `X-Instance-Port` header carrying the selected instance's port. Either way
 * the server resolves the identifier against the primary bot's instance list
 * and builds the URL itself from the host that instance registered, so a
 * tampered header cannot point this proxy (which attaches the bot API key) at
 * an arbitrary internal host. When no header is present, the singleton
 * instance is used; if multiple instances exist a mobile request is rejected
 * so the iOS app can prompt the user to pick one. Mobile users are loaded from
 * the server-only session referenced by the token's `sid`; browser users come
 * from `locals.user`, populated by the auth hook.
 */
/**
 * Resolves the backend target and dashboard user for a mobile (Bearer JWT)
 * request, given the already-extracted token value.
 */
async function resolveMobileBackend(
  bearer: string,
  request: Request,
): Promise<ResolvedBackend | Response> {
  const claims = verifyAccessToken(bearer);
  if (!claims) {
    return json({ error: "invalid_token" }, { status: 401 });
  }

  const session = await getSession(claims.sid);
  if (!session) {
    return json({ error: "session_revoked" }, { status: 401 });
  }

  const user = session.user;
  const instanceId = request.headers.get("x-mobile-instance");

  try {
    if (instanceId) {
      const resolved = await resolveInstanceURL(instanceId);
      if (!resolved) {
        return json({ error: "unknown_instance" }, { status: 404 });
      }
      return { backend: resolved, user };
    }
    const fallback = await defaultInstanceURL();
    if (!fallback) {
      return json(
        {
          error: "select_instance_required",
          message: "Multiple bot instances are configured; specify X-Mobile-Instance.",
        },
        { status: 409 },
      );
    }
    return { backend: fallback, user };
  } catch (err) {
    logger.error("Mobile instance resolution failed", err);
    return json(
      { error: err instanceof Error ? err.message : "instance_resolution_failed" },
      { status: 503 },
    );
  }
}

async function resolveBackend(
  request: Request,
  locals: App.Locals,
  path: string,
): Promise<ResolvedBackend | Response> {
  const authHeader = request.headers.get("authorization");
  if (authHeader?.toLowerCase().startsWith("bearer ")) {
    return resolveMobileBackend(
      authHeader.slice("bearer ".length).trim(),
      request,
    );
  }

  const user = locals.user ?? null;
  if (!user && !isPublicRoute(request.method, path)) {
    return json({ error: "unauthorized" }, { status: 401 });
  }

  if (user && !canMintBackendToken()) {
    logger.error("BOT_JWT_SECRET is missing or too short; refusing to proxy without a user token");
    return json({ error: "backend_auth_unavailable" }, { status: 503 });
  }

  const portHeader = request.headers.get("x-instance-port");

  if (!portHeader) {
    const fallback = await defaultInstanceURL();
    if (!fallback) {
      return json(
        {
          error: "no_instance_available",
          message: "No bot instance is registered; check the bot's IsMasterInstance setting.",
        },
        { status: 503 },
      );
    }
    return { backend: fallback, user };
  }

  const port = Number.parseInt(portHeader, 10);
  if (!Number.isInteger(port)) {
    return json({ error: "invalid_instance_port" }, { status: 400 });
  }

  const backend = await resolveInstanceURLByPort(port);
  if (!backend) {
    return json(
      {
        error: "unknown_instance",
        message: "Mewdeko isn't reachable right now. Try again in a moment.",
      },
      { status: 404 },
    );
  }

  return { backend, user };
}

/**
 * Migration calls that take a Discord identity or the confirming user are made by the
 * `/api/discord-link` endpoints from the server-held Discord sign in, never from the browser.
 * Only the read-only preview and status calls pass through, after the path is normalised the way
 * the bot's router would read it.
 */
const BROWSER_MIGRATION_PATH = /^migration\/\d{1,20}\/(preview|status|apply-status)$/i;

const normalisePath = (path: string): string | null => {
  try {
    return decodeURIComponent(path).replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/|\/$/g, "");
  } catch {
    return null;
  }
};

const blockedPath = (path: string | undefined) => {
  if (!path) return null;
  const normalised = normalisePath(path);
  if (normalised === null) return json({ error: "forbidden" }, { status: 403 });
  return /^migration(\/|$)/i.test(normalised) && !BROWSER_MIGRATION_PATH.test(normalised)
    ? json({ error: "forbidden" }, { status: 403 })
    : null;
};

const MUTUAL_GUILDS_PATH = /^ClientOperations\/mutualguilds\/(\d{1,20})$/i;

export const GET: RequestHandler = async (event) => {
  const { url, params, request, locals } = event;
  const blocked = blockedPath(params.path);
  if (blocked) return blocked;

  const resolved = await resolveBackend(request, locals, params.path ?? "");
  if (resolved instanceof Response) return resolved;

  const search = new URLSearchParams(url.search);
  search.delete("candidates");
  const mutual = MUTUAL_GUILDS_PATH.exec(normalisePath(params.path ?? "") ?? "");
  if (mutual && resolved.user && String(resolved.user.id) === mutual[1]) {
    const ids = await userGuildIds(event, String(resolved.user.id));
    if (ids?.length) search.set("candidates", ids.join(","));
  }

  const query = search.toString();
  const finalUrl = `${resolved.backend}/${params.path}${query ? `?${query}` : ""}`;

  return makeRequest(finalUrl, "GET", botHeaders(resolved.user));
};

export const POST: RequestHandler = async ({ request, params, locals }) => {
  const blocked = blockedPath(params.path);
  if (blocked) return blocked;

  const resolved = await resolveBackend(request, locals, params.path ?? "");
  if (resolved instanceof Response) return resolved;
  const url = new URL(request.url);

  let body;
  try {
    const text = await request.text();

    if (text) {
      if (text === "true" || text === "false") {
        body = JSON.parse(text);
      } else {
        body = JSONbig.parse(text);
      }
    } else {
      body = {};
    }
  } catch (error) {
    logger.error("Error parsing request body:", error);
    body = {};
  }

  const jsonBody = typeof body === "boolean"
    ? JSON.stringify(body)
    : JSONbig.stringify(body);

  const finalUrl = `${resolved.backend}/${params.path}${url.search || ""}`;

  return makeRequest(
    finalUrl,
    "POST",
    botHeaders(resolved.user, true),
    jsonBody,
  );
};

export const PUT: RequestHandler = async ({ request, params, locals }) => {
  const blocked = blockedPath(params.path);
  if (blocked) return blocked;

  const resolved = await resolveBackend(request, locals, params.path ?? "");
  if (resolved instanceof Response) return resolved;
  const url = new URL(request.url);

  let body;
  try {
    const text = await request.text();
    if (text) {
      body = JSONbig.parse(text);
    } else {
      body = {};
    }
  } catch (error) {
    logger.error("Error parsing request body:", error);
    body = {};
  }

  const jsonBody = JSONbig.stringify(body);

  const finalUrl = `${resolved.backend}/${params.path}${url.search || ""}`;

  return makeRequest(
    finalUrl,
    "PUT",
    botHeaders(resolved.user, true),
    jsonBody,
  );
};

export const PATCH: RequestHandler = async ({ request, params, locals }) => {
  const blocked = blockedPath(params.path);
  if (blocked) return blocked;

  const resolved = await resolveBackend(request, locals, params.path ?? "");
  if (resolved instanceof Response) return resolved;
  const url = new URL(request.url);

  let body;
  try {
    body = await request.json();
  } catch {}

  const finalUrl = `${resolved.backend}/${params.path}${url.search || ""}`;

  return makeRequest(
    finalUrl,
    "PATCH",
    botHeaders(resolved.user, true),
    body === undefined || body === null ? undefined : JSONbig.stringify(body),
  );
};

export const DELETE: RequestHandler = async ({ request, params, locals }) => {
  const blocked = blockedPath(params.path);
  if (blocked) return blocked;

  const resolved = await resolveBackend(request, locals, params.path ?? "");
  if (resolved instanceof Response) return resolved;
  const url = new URL(request.url);

  let body;
  try {
    body = await request.json();
  } catch {}

  const finalUrl = `${resolved.backend}/${params.path}${url.search || ""}`;

  return makeRequest(
    finalUrl,
    "DELETE",
    botHeaders(resolved.user, true),
    body === undefined || body === null ? undefined : JSONbig.stringify(body),
  );
};
