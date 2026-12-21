const encoder = new TextEncoder();
const COOKIE_NAME = "guoman_session";
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const CLOCK_SKEW_SECONDS = 60;
const COOKIE_ATTRIBUTES = "HttpOnly; Secure; SameSite=Strict; Path=/";
const PRESENCE_PREFIX = "seen:";
const PRESENCE_WINDOW_MS = 60 * 60 * 1000;
const PRESENCE_WINDOW_SECONDS = PRESENCE_WINDOW_MS / 1000;
const PRESENCE_DELETE_BATCH = 128;

function expiredCookie() {
  return `${COOKIE_NAME}=; ${COOKIE_ATTRIBUTES}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function fromBase64Url(value) {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(normalized + "=".repeat((4 - (normalized.length % 4)) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function signature(payload, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
}

function constantTimeEqual(left, right) {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

function cookieValue(request, name) {
  const header = request.headers.get("Cookie") ?? "";
  for (const item of header.split(";")) {
    const separator = item.indexOf("=");
    if (separator < 0) continue;
    if (item.slice(0, separator).trim() === name) return item.slice(separator + 1).trim();
  }
  return "";
}

async function readSession(request, secret) {
  const token = cookieValue(request, COOKIE_NAME);
  const separator = token.lastIndexOf(".");
  if (!token || separator < 1) return null;

  const payload = token.slice(0, separator);
  const suppliedSignature = token.slice(separator + 1);
  try {
    const expectedSignature = base64Url(await signature(payload, secret));
    if (!constantTimeEqual(suppliedSignature, expectedSignature)) return null;
    const session = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(session.exp) || session.exp <= now) return null;
    if (Number.isFinite(session.iat)) {
      if (session.iat > now + CLOCK_SKEW_SECONDS) return null;
      if (session.exp > session.iat + SESSION_SECONDS) return null;
    } else if (session.exp > now + SESSION_SECONDS) {
      return null;
    }
    return { iat: Number.isFinite(session.iat) ? session.iat : null, exp: session.exp };
  } catch {
    return null;
  }
}

async function createSession(secret) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + SESSION_SECONDS;
  const payload = base64Url(encoder.encode(JSON.stringify({ iat: issuedAt, exp: expiresAt })));
  return {
    token: `${payload}.${base64Url(await signature(payload, secret))}`,
    issuedAt,
    expiresAt,
  };
}

function clientIp(request) {
  const direct = (request.headers.get("CF-Connecting-IP") ?? "").trim();
  const forwarded = direct || (request.headers.get("X-Forwarded-For") ?? "").split(",")[0].trim();
  return (forwarded || "direct").toLowerCase().replace(/^::ffff:/u, "");
}

async function fingerprintIp(ip) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(ip));
  return base64Url(new Uint8Array(digest));
}

async function touchPresence(request, env) {
  if (!env.ONLINE_PRESENCE) return null;
  try {
    const key = await fingerprintIp(clientIp(request));
    const id = env.ONLINE_PRESENCE.idFromName("global");
    const response = await env.ONLINE_PRESENCE.get(id).fetch("https://presence.internal/touch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, now: Date.now() }),
    });
    if (!response.ok) return null;
    const result = await response.json();
    return Number.isFinite(result.count) ? result.count : null;
  } catch {
    return null;
  }
}

export class OnlinePresence {
  constructor(ctx) {
    this.ctx = ctx;
    this.queue = Promise.resolve();
  }

  async fetch(request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/touch") {
      return json({ error: "Not found" }, 404);
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }
    const key = String(body?.key ?? "");
    const now = Number(body?.now);
    if (!/^[A-Za-z0-9_-]{20,128}$/u.test(key) || !Number.isFinite(now) || now <= 0) {
      return json({ error: "Invalid presence record" }, 400);
    }
    const work = this.queue.then(() => this.update(key, Math.floor(now)));
    this.queue = work.catch(() => {});
    try {
      return json(await work);
    } catch {
      return json({ error: "Presence storage unavailable" }, 503);
    }
  }

  async update(key, now) {
    const active = new Set();
    const expired = [];
    let startAfter;
    while (true) {
      const options = { prefix: PRESENCE_PREFIX, limit: 1000 };
      if (startAfter) options.startAfter = startAfter;
      const page = await this.ctx.storage.list(options);
      if (!page || page.size === 0) break;
      let lastKey = "";
      for (const [storageKey, lastSeen] of page) {
        lastKey = storageKey;
        const seenAt = Number(lastSeen);
        if (Number.isFinite(seenAt) && now - seenAt < PRESENCE_WINDOW_MS) active.add(storageKey);
        else expired.push(storageKey);
      }
      if (page.size < 1000 || !lastKey) break;
      startAfter = lastKey;
    }
    for (let index = 0; index < expired.length; index += PRESENCE_DELETE_BATCH) {
      await this.ctx.storage.delete(expired.slice(index, index + PRESENCE_DELETE_BATCH));
    }
    const currentKey = PRESENCE_PREFIX + key;
    if (!active.has(currentKey)) active.add(currentKey);
    await this.ctx.storage.put(currentKey, now);
    return { count: active.size, windowSeconds: PRESENCE_WINDOW_SECONDS, serverNow: Math.floor(now / 1000) };
  }
}

function withNoStore(response) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function serveAsset(request, env, pathname) {
  const url = new URL(request.url);
  url.pathname = pathname;
  const asset = await env.ASSETS.fetch(new Request(url, request));
  if (!asset.ok || request.method === "HEAD" || !env.DEPLOYMENT?.id) return withNoStore(asset);
  const id = env.DEPLOYMENT.id;
  const page = new HTMLRewriter().on("[data-version]", {
    element(el) {
      el.setAttribute("title", "Cloudflare " + id);
      el.append(" · " + id.slice(0, 8));
    }
  }).transform(asset);
  return withNoStore(page);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const secretsReady = Boolean(env.LOGIN_EMAIL && env.LOGIN_PASSWORD && env.SESSION_SECRET);
    const tracksPresence =
      (request.method === "POST" && (url.pathname === "/api/login" || url.pathname === "/api/logout")) ||
      ((request.method === "GET" || request.method === "HEAD") &&
        (url.pathname === "/" ||
          url.pathname === "/workbench.html" ||
          url.pathname === "/api/session" ||
          url.pathname === "/api/presence"));
    const onlineCount = tracksPresence ? await touchPresence(request, env) : null;

    if (request.method === "POST" && url.pathname === "/api/login") {
      if (!secretsReady) return json({ error: "登录服务尚未完成配置，请联系管理员。" }, 503);
      let submitted;
      try {
        submitted = await request.json();
      } catch {
        return json({ error: "请求格式错误。" }, 400);
      }
      const emailMatches = constantTimeEqual(String(submitted?.email ?? "").trim().toLowerCase(), env.LOGIN_EMAIL.trim().toLowerCase());
      const passwordMatches = constantTimeEqual(String(submitted?.password ?? ""), env.LOGIN_PASSWORD);
      if (!emailMatches || !passwordMatches) return json({ error: "账号或密码错误。" }, 401);

      const session = await createSession(env.SESSION_SECRET);
      const expires = new Date(session.expiresAt * 1000).toUTCString();
      return json({ ok: true, expiresAt: session.expiresAt, serverNow: session.issuedAt, onlineCount }, 200, {
        "Set-Cookie": `${COOKIE_NAME}=${session.token}; ${COOKIE_ATTRIBUTES}; Max-Age=${SESSION_SECONDS}; Expires=${expires}`,
      });
    }

    if (request.method === "POST" && url.pathname === "/api/logout") {
      return json({ ok: true }, 200, {
        "Set-Cookie": expiredCookie(),
      });
    }

    if (request.method === "GET" && url.pathname === "/api/session") {
      if (!secretsReady) return json({ authenticated: false, error: "登录服务尚未完成配置，请联系管理员。" }, 503);
      const session = await readSession(request, env.SESSION_SECRET);
      if (!session) {
        return json({ authenticated: false, error: "登录已过期，请重新输入账号和密码。" }, 401, {
          "Set-Cookie": expiredCookie(),
        });
      }
      return json({
        authenticated: true,
        expiresAt: session.exp,
        serverNow: Math.floor(Date.now() / 1000),
        onlineCount,
      });
    }

    if (request.method === "GET" && url.pathname === "/api/presence") {
      if (!secretsReady) return json({ ok: false, error: "登录服务尚未完成配置，请联系管理员。" }, 503);
      const session = await readSession(request, env.SESSION_SECRET);
      if (!session) {
        return json({ ok: false, error: "登录已过期，请重新输入账号和密码。" }, 401, {
          "Set-Cookie": expiredCookie(),
        });
      }
      if (onlineCount === null) return json({ ok: false, error: "在线人数暂不可用。" }, 503);
      return json({
        ok: true,
        count: onlineCount,
        windowSeconds: PRESENCE_WINDOW_SECONDS,
        serverNow: Math.floor(Date.now() / 1000),
      });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD, POST" } });
    }

    if (url.pathname === "/" && url.searchParams.get("expired") === "1") {
      return serveAsset(request, env, "/index.html");
    }

    if (secretsReady && await readSession(request, env.SESSION_SECRET)) {
      const protectedPath = url.pathname === "/" ? "/workbench.html" : url.pathname;
      return serveAsset(request, env, protectedPath);
    }

    if (url.pathname === "/") return serveAsset(request, env, "/index.html");
    return Response.redirect(new URL("/", request.url), 302);
  },
};
