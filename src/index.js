const encoder = new TextEncoder();
const COOKIE_NAME = "guoman_session";
const SESSION_SECONDS = 8 * 60 * 60;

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

async function hasSession(request, secret) {
  const token = cookieValue(request, COOKIE_NAME);
  const separator = token.lastIndexOf(".");
  if (!token || separator < 1) return false;

  const payload = token.slice(0, separator);
  const suppliedSignature = token.slice(separator + 1);
  try {
    const expectedSignature = base64Url(await signature(payload, secret));
    if (!constantTimeEqual(suppliedSignature, expectedSignature)) return false;
    const session = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
    return Number.isFinite(session.exp) && session.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

async function createSession(secret) {
  const payload = base64Url(encoder.encode(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS })));
  return `${payload}.${base64Url(await signature(payload, secret))}`;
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

      const token = await createSession(env.SESSION_SECRET);
      return json({ ok: true }, 200, {
        "Set-Cookie": `${COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_SECONDS}`,
      });
    }

    if (request.method === "POST" && url.pathname === "/api/logout") {
      return json({ ok: true }, 200, {
        "Set-Cookie": `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`,
      });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD, POST" } });
    }

    if (secretsReady && await hasSession(request, env.SESSION_SECRET)) {
      const protectedPath = url.pathname === "/" ? "/workbench.html" : url.pathname;
      return serveAsset(request, env, protectedPath);
    }

    if (url.pathname === "/") return serveAsset(request, env, "/index.html");
    return Response.redirect(new URL("/", request.url), 302);
  },
};
