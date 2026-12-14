import { createClient } from "npm:@supabase/supabase-js@2";

type Json = Record<string, unknown>;

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const allowedOrigins = (Deno.env.get("ALLOWED_ORIGINS") ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const publicRead = (Deno.env.get("PUBLIC_READ_ENABLED") ?? "false").toLowerCase() === "true";
const adminPasswordSha256 = Deno.env.get("ADMIN_PASSWORD_SHA256") ?? "";
const edgeAdminPassword = Deno.env.get("EDGE_ADMIN_PASSWORD") ?? "";
const tradingMode = Deno.env.get("TRADING_MODE") ?? "paper";
const liveExecutionAvailable =
  (Deno.env.get("LIVE_TRADING_ENABLED") ?? "false").toLowerCase() === "true";

const supabase = createClient(supabaseUrl, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function json(body: unknown, status = 200, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

function corsHeaders(request: Request): Headers {
  const origin = request.headers.get("origin") ?? "";
  const headers = new Headers();
  if (!origin || allowedOrigins.includes(origin)) {
    if (origin) headers.set("access-control-allow-origin", origin);
    headers.set("access-control-allow-credentials", "true");
  }
  headers.set("access-control-allow-methods", "GET,POST,PUT,OPTIONS");
  headers.set("access-control-allow-headers", "content-type,x-csrf-token,authorization");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  return headers;
}

function originAllowed(request: Request): boolean {
  const origin = request.headers.get("origin");
  return !origin || allowedOrigins.includes(origin);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function cookieValue(request: Request, name: string): string {
  const cookie = request.headers.get("cookie") ?? "";
  const match = cookie.split(";").map((value) => value.trim()).find((value) => value.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : "";
}

async function passwordValid(password: string): Promise<boolean> {
  if (adminPasswordSha256) {
    return (await sha256(password)).toLowerCase() === adminPasswordSha256.toLowerCase();
  }
  if (edgeAdminPassword) {
    return (await sha256(password)) === (await sha256(edgeAdminPassword));
  }
  return false;
}

async function sessionIdentity(request: Request): Promise<Json | null> {
  const token = cookieValue(request, "arb_session");
  if (!token) return null;
  const tokenId = await sha256(token);
  const { data, error } = await supabase
    .from("admin_sessions")
    .select("payload,expires_epoch")
    .eq("id", tokenId)
    .single();
  if (error || !data) return null;
  if (Number(data.expires_epoch) <= Math.floor(Date.now() / 1000)) return null;
  return data.payload as Json;
}

async requireReader(request: Request): Promise<boolean> {
  if (publicRead) return true;
  return (await sessionIdentity(request)) !== null;
}

async function requireAdmin(request: Request): Promise<Json | null> {
  const identity = await sessionIdentity(request);
  if (!identity) return null;
  if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS") {
    const csrf = request.headers.get("x-csrf-token") ?? "";
    if (!csrf || csrf !== identity.csrf) return null;
  }
  return identity;
}

async function page(table: string, request: Request, source = "public") {
  const url = new URL(request.url);
  const limit = Math.min(Number(url.searchParams.get("limit") ?? "50"), 200);
  const offset = Math.max(Number(url.searchParams.get("offset") ?? "0"), 0);
  let query = supabase.from(table).select("id,payload,created_at", { count: "exact" }).eq("source", source);
  for (const field of ["league", "venue", "state", "status", "severity"]) {
    const value = url.searchParams.get(field);
    if (value) query = query.eq(field, value);
  }
  const { data, count, error } = await query
    .order("created_at", { ascending: false })
    .range(offset, offset + Math.max(limit - 1, 0));
  if (error) throw error;
  return {
    items: (data ?? []).map((row) => ({ id: row.id, ...(row.payload as Json) })),
    total: count ?? 0,
    limit,
    offset,
  };
}

function sourceFromRequest(request: Request): string {
  return (Deno.env.get("DATA_MODE") ?? "public").toLowerCase() === "demo" ? "demo" : "public";
}

async function handle(request: Request): Promise<Response> {
  const cors = corsHeaders(request);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (!originAllowed(request)) return json({ detail: "ORIGIN_NOT_ALLOWED" }, 403, cors);

  const url = new URL(request.url);
  let path = url.pathname;
  const marker = "/api/v1";
  const markerIndex = path.indexOf(marker);
  if (markerIndex >= 0) path = path.slice(markerIndex + marker.length);
  if (!path.startsWith("/")) path = `/${path}`;

  if (path === "/auth/login" && request.method === "POST") {
    const body = await request.json() as Json;
    const password = typeof body.password === "string" ? body.password : "";
    if (!password || !(await passwordValid(password))) {
      return json({ detail: "INVALID_CREDENTIALS" }, 401, cors);
    }
    const token = crypto.randomUUID() + crypto.randomUUID();
    const csrf = crypto.randomUUID() + crypto.randomUUID();
    const tokenId = await sha256(token);
    const expires = Math.floor(Date.now() / 1000) + 8 * 60 * 60;
    const { error } = await supabase.from("admin_sessions").upsert({
      id: tokenId,
      source: sourceFromRequest(request),
      expires_epoch: expires,
      payload: { actor: "admin", csrf, expires_epoch: expires },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    if (error) return json({ detail: "SESSION_STORE_UNAVAILABLE" }, 503, cors);
    const headers = new Headers(cors);
    headers.append(
      "set-cookie",
      `arb_session=${encodeURIComponent(token)}; Max-Age=${8 * 60 * 60}; Path=/; HttpOnly; Secure; SameSite=None`,
    );
    return json({ authenticated: true, csrf, actor: "admin" }, 200, headers);
  }

  if (path === "/auth/session" && request.method === "GET") {
    const identity = await sessionIdentity(request);
    return json({
      authenticated: Boolean(identity),
      ...(identity ? { csrf: identity.csrf, actor: identity.actor, expires_epoch: identity.expires_epoch } : {}),
    }, 200, cors);
  }

  if (path === "/auth/logout" && request.method === "POST") {
    if (!(await requireAdmin(request))) return json({ detail: "AUTHENTICATION_REQUIRED" }, 401, cors);
    const token = cookieValue(request, "arb_session");
    if (token) await supabase.from("admin_sessions").delete().eq("id", await sha256(token));
    const headers = new Headers(cors);
    headers.append("set-cookie", "arb_session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=None");
    return json({ authenticated: false }, 200, headers);
  }

  if (!(await requireReader(request))) {
    return json({ detail: "AUTHENTICATION_REQUIRED" }, 401, cors);
  }

  try {
    if (path === "/health/live" || path === "/health/ready" || path === "/health/dependencies") {
      const { error } = await supabase.from("risk_settings").select("id").limit(1);
      const ready = !error;
      let revision = "unavailable";
      if (ready) {
        const migration = await supabase.from("alembic_version").select("version_num").limit(1).maybeSingle();
        if (!migration.error && migration.data) revision = String(migration.data.version_num);
      }
      return json({
        database: ready ? "healthy" : "unavailable",
        schema: revision,
        ready,
        redis: "not_configured",
        trading_mode: tradingMode,
        live_execution_available: liveExecutionAvailable,
        status: "alive",
        source: sourceFromRequest(request),
      }, ready ? 200 : 503, cors);
    }

    if (path === "/system/health") {
      const { data: workers } = await supabase.from("worker_heartbeats").select("*");
      const { data: venues } = await supabase.from("venue_health").select("*");
      return json({
        dependencies: { ready: true },
        workers: (workers ?? []).map((row) => ({ role: row.role, ...(row.payload as Json), healthy: Number(row.expires_epoch) > Date.now() / 1000 })),
        venues: (venues ?? []).map((row) => ({ venue: row.venue, ...(row.payload as Json) })),
      }, 200, cors);
    }

    if (path === "/system/configuration") {
      return json({
        trading_mode: tradingMode,
        live_execution_available: liveExecutionAvailable,
        data_mode: sourceFromRequest(request),
        build_version: Deno.env.get("BUILD_VERSION") ?? "serverless",
      }, 200, cors);
    }

    if (path === "/system/workers") {
      const workers = await page("worker_heartbeats", request, sourceFromRequest(request));
      return json(workers, 200, cors);
    }
    if (path === "/system/venues") {
      const venues = await page("venue_health", request, sourceFromRequest(request));
      return json(venues, 200, cors);
    }
    if (path === "/markets") return json(await page("venue_markets", request, sourceFromRequest(request)), 200, cors);
    if (path === "/events") return json(await page("canonical_sports_events", request, sourceFromRequest(request)), 200, cors);
    if (path === "/matches") return json(await page("market_matches", request, sourceFromRequest(request)), 200, cors);
    if (path === "/opportunities") return json(await page("arbitrage_opportunities", request, sourceFromRequest(request)), 200, cors);
    if (path === "/opportunities/live") return json(await page("arbitrage_opportunities", request, sourceFromRequest(request)), 200, cors);
    if (path === "/paper-trades") return json(await page("paper_trades", request, sourceFromRequest(request)), 200, cors);
    if (path === "/alerts") return json(await page("alerts", request, sourceFromRequest(request)), 200, cors);
    if (path === "/audit") return json(await page("audit_events", request, sourceFromRequest(request)), 200, cors);
    if (path === "/settings/risk" && request.method === "GET") {
      const { data, error } = await supabase
        .from("risk_settings")
        .select("revision,payload")
        .eq("id", sourceFromRequest(request))
        .single();
      if (error) return json({ detail: "RISK_SETTINGS_NOT_INITIALIZED" }, 503, cors);
      return json({ revision: data.revision, settings: data.payload }, 200, cors);
    }

    if (path === "/settings/risk" && request.method === "PUT") {
      const identity = await requireAdmin(request);
      if (!identity) return json({ detail: "AUTHENTICATION_REQUIRED" }, 401, cors);
      const body = await request.json() as Json;
      if (tradingMode !== "paper" || liveExecutionAvailable) {
        return json({ detail: "LIVE_EXECUTION_NOT_IMPLEMENTED" }, 403, cors);
      }
      const { error } = await supabase
        .from("risk_settings")
        .update({ revision: Number(body.revision), payload: body.settings, updated_at: new Date().toISOString() })
        .eq("id", sourceFromRequest(request));
      if (error) return json({ detail: "DATABASE_UNAVAILABLE" }, 503, cors);
      return json(body, 200, cors);
    }

    if (path.startsWith("/settings/kill-switch/") && request.method === "POST") {
      const identity = await requireAdmin(request);
      if (!identity) return json({ detail: "AUTHENTICATION_REQUIRED" }, 401, cors);
      if (tradingMode !== "paper" || liveExecutionAvailable) {
        return json({ detail: "LIVE_EXECUTION_NOT_IMPLEMENTED" }, 403, cors);
      }
      const activate = path.endsWith("/activate");
      const source = sourceFromRequest(request);
      const { data, error } = await supabase
        .from("risk_settings")
        .select("revision,payload")
        .eq("id", source)
        .single();
      if (error) return json({ detail: "RISK_SETTINGS_NOT_INITIALIZED" }, 503, cors);
      const payload = { ...(data.payload as Json), kill_switch: activate };
      const revision = Number(data.revision) + 1;
      const update = await supabase
        .from("risk_settings")
        .update({ revision, payload, updated_at: new Date().toISOString() })
        .eq("id", source);
      if (update.error) return json({ detail: "DATABASE_UNAVAILABLE" }, 503, cors);
      return json({ revision, settings: payload }, 200, cors);
    }

    if (path === "/settings/aliases" && request.method === "PUT") {
      const identity = await requireAdmin(request);
      if (!identity) return json({ detail: "AUTHENTICATION_REQUIRED" }, 401, cors);
      const body = await request.json() as Json;
      const league = String(body.league ?? "").toUpperCase();
      const original = String(body.original ?? "").trim();
      const canonical = String(body.canonical ?? "").trim();
      if (!league || !original || !canonical) {
        return json({ detail: "INVALID_ALIAS" }, 422, cors);
      }
      const id = await sha256(`${league}:${original.toLowerCase()}:${sourceFromRequest(request)}`);
      const { error } = await supabase.from("team_aliases").upsert({
        id,
        source: sourceFromRequest(request),
        league,
        original: original.toLowerCase(),
        payload: { alias: { league, original, canonical } },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      if (error) return json({ detail: "DATABASE_UNAVAILABLE" }, 503, cors);
      return json({ saved: true }, 200, cors);
    }

    if (path === "/validation/summary") {
      const { count } = await supabase
        .from("candidate_validations")
        .select("id", { count: "exact", head: true })
        .eq("source", sourceFromRequest(request));
      return json({ candidate_count: count ?? 0 }, 200, cors);
    }

    if (path.startsWith("/validation/")) {
      const tableByPath: Record<string, string> = {
        "/validation/focused": "validation_rule_families",
        "/validation/candidates": "candidate_validations",
        "/validation/episodes": "validation_episodes",
        "/validation/shadow-trials": "shadow_trials",
        "/validation/configuration": "validation_configuration",
        "/validation/eligibility": "validation_eligibility",
      };
      const table = tableByPath[path];
      if (table) return json(await page(table, request, sourceFromRequest(request)), 200, cors);
    }

    if (path === "/stream" && request.method === "GET") {
      const event = `event: update\ndata: ${JSON.stringify({ at: new Date().toISOString(), source: sourceFromRequest(request) })}\n\n`;
      return new Response(event, {
        status: 200,
        headers: { ...Object.fromEntries(cors), "content-type": "text/plain", "cache-control": "no-store" },
      });
    }

    return json({ detail: "NOT_IMPLEMENTED_IN_FREE_SERVERLESS_API" }, 501, cors);
  } catch (error) {
    console.error("free_serverless_api_error", error);
    return json({ detail: "DATABASE_UNAVAILABLE" }, 503, cors);
  }
}

Deno.serve(handle);
