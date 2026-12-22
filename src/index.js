const encoder = new TextEncoder();
const COOKIE_NAME = "guoman_session";
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const CLOCK_SKEW_SECONDS = 60;
const COOKIE_ATTRIBUTES = "HttpOnly; Secure; SameSite=Strict; Path=/";
const PRESENCE_PREFIX = "seen:";
const PRESENCE_WINDOW_MS = 60 * 60 * 1000;
const PRESENCE_WINDOW_SECONDS = PRESENCE_WINDOW_MS / 1000;
const PRESENCE_DELETE_BATCH = 128;
const MANUAL_PREFIX = "manual:";
const MANUAL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/u;
const MANUAL_VERSION_PATTERN = /^\d+\.\d+\.\d+$/u;
const MANUAL_MAX_BYTES = 96 * 1024;
const TOOL_PREFIX = "tool:";
const TOOL_CATEGORY_PREFIX = "category:";
const TOOL_MAX_BYTES = 100 * 1024;
const DEFAULT_TOOL_CATEGORY_ID = "default";
const MANUAL_SCOPE_CODES = new Set([
  "shot_duration",
  "total_duration",
  "shot_count",
  "shot_order",
  "action",
  "dialogue",
  "camera",
  "lighting",
  "sound",
  "props_character",
  "effect",
  "grouping",
]);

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

function compareVersions(left, right) {
  const a = String(left).split(".").map(Number);
  const b = String(right).split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) - (b[index] ?? 0);
  }
  return 0;
}

function cleanManual(input) {
  const id = String(input?.id ?? "").trim().toLowerCase();
  const name = String(input?.name ?? "").trim();
  const version = String(input?.version ?? "").trim();
  const category = String(input?.category ?? "").trim();
  const summary = String(input?.summary ?? "").trim();
  const content = String(input?.content ?? "").replaceAll("\r\n", "\n");
  if (!MANUAL_ID_PATTERN.test(id)) throw new Error("手册 id 只能使用小写字母、数字和连字符，长度 2 至 48。");
  if (!name || name.length > 80) throw new Error("手册名称长度应为 1 至 80 个字符。");
  if (!MANUAL_VERSION_PATTERN.test(version)) throw new Error("手册版本号应为 x.y.z。");
  if (category.length > 40) throw new Error("手册分类不能超过 40 个字符。");
  if (summary.length > 240) throw new Error("手册摘要不能超过 240 个字符。");
  if (!content.includes("# ") || !content.includes("## 5. 优化规则") || !content.includes("## 6. ")) {
    throw new Error("手册正文不符合统一格式，请使用手册模板编写。");
  }
  const header = content.match(/^---\n([\s\S]*?)\n---\n/u);
  if (!header) throw new Error("手册正文缺少 YAML 头信息。");
  const meta = {};
  for (const line of header[1].split("\n")) {
    const separator = line.indexOf(":");
    if (separator > 0) meta[line.slice(0, separator).trim()] = line.slice(separator + 1).trim().replace(/^["']|["']$/gu, "");
  }
  if (meta.id !== id || meta.name !== name || meta.version !== version) {
    throw new Error("手册正文头信息与提交的 id、name 或 version 不一致。");
  }
  const allowedScopes = [...new Set(String(meta.allowed_scopes ?? "").split(",").map((value) => value.trim()).filter(Boolean))];
  if (!allowedScopes.length || allowedScopes.includes("待确认")) {
    throw new Error("手册上架前必须在 allowed_scopes 中确认默认允许修改范围。");
  }
  const unknownScope = allowedScopes.find((value) => !MANUAL_SCOPE_CODES.has(value));
  if (unknownScope) throw new Error("未知的允许修改范围代码：" + unknownScope);
  if (allowedScopes.includes("dialogue") && meta.dialogue_override !== "confirmed") {
    throw new Error("台词相关范围默认不允许；如用户明确确认开启，请写 dialogue_override: confirmed。");
  }
  if (encoder.encode(content).length > MANUAL_MAX_BYTES) throw new Error("手册正文不能超过 96 KB。");
  return { id, name, version, category, summary, content, allowedScopes };
}

export class ManualLibrary {
  constructor(ctx) {
    this.ctx = ctx;
    this.queue = Promise.resolve();
  }

  async fetch(request) {
    const pathname = new URL(request.url).pathname;
    if (request.method === "GET" && pathname === "/list") {
      return json({ manuals: await this.list() });
    }
    if (request.method === "POST" && pathname === "/save") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "请求格式错误。" }, 400);
      }
      let manual;
      try {
        manual = cleanManual(body);
      } catch (error) {
        return json({ error: error.message }, 400);
      }
      const work = this.queue.then(() => this.save(manual));
      this.queue = work.catch(() => {});
      try {
        const saved = await work;
        return saved.conflict
          ? json({ error: "相同手册 id 和版本号已存在，请递增版本号。" }, 409)
          : json({ manual: saved.manual }, 201);
      } catch {
        return json({ error: "云端手册库暂不可用。" }, 503);
      }
    }
    return json({ error: "Not found" }, 404);
  }

  async list() {
    const records = await this.ctx.storage.list({ prefix: MANUAL_PREFIX });
    const latest = new Map();
    for (const record of records.values()) {
      if (!record || typeof record.id !== "string") continue;
      const current = latest.get(record.id);
      if (!current || compareVersions(record.version, current.version) > 0) latest.set(record.id, record);
    }
    return [...latest.values()].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  }

  async save(input) {
    const key = MANUAL_PREFIX + input.id + "@" + input.version;
    if (await this.ctx.storage.get(key)) return { conflict: true };
    const manual = { ...input, source: "cloud", updatedAt: new Date().toISOString() };
    await this.ctx.storage.put(key, manual);
    return { manual };
  }
}

export class ToolLibrary {
  constructor(ctx) {
    this.ctx = ctx;
    this.queue = Promise.resolve();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const method = request.method;
    const work = this.queue.then(async () => {
      if (method === "GET" && parts.join("/") === "tools") return this.state();
      if (method === "POST" && parts.join("/") === "tools") return this.createTool(await request.json());
      if (method === "PUT" && parts[0] === "tools" && parts[1]) return this.updateTool(parts[1], await request.json());
      if (method === "DELETE" && parts[0] === "tools" && parts[1]) return this.deleteTool(parts[1]);
      if (method === "POST" && parts.join("/") === "tools/reorder") return this.reorder(await request.json());
      if (method === "POST" && parts.join("/") === "tool-categories") return this.createCategory(await request.json());
      if (method === "PUT" && parts[0] === "tool-categories" && parts[1]) return this.renameCategory(parts[1], await request.json());
      if (method === "DELETE" && parts[0] === "tool-categories" && parts[1]) return this.deleteCategory(parts[1]);
      return null;
    });
    this.queue = work.catch(() => {});
    try {
      const result = await work;
      return result === null ? json({ error: "Not found" }, 404) : json(result);
    } catch (error) {
      return json({ error: error.message || "云端工具库暂不可用。" }, 503);
    }
  }

  async readAll(prefix) {
    return [...(await this.ctx.storage.list({ prefix })).values()];
  }

  async ensureDefault() {
    const categories = await this.readAll(TOOL_CATEGORY_PREFIX);
    if (categories.some((category) => category.id === DEFAULT_TOOL_CATEGORY_ID)) return;
    await this.ctx.storage.put(TOOL_CATEGORY_PREFIX + DEFAULT_TOOL_CATEGORY_ID, {
      id: DEFAULT_TOOL_CATEGORY_ID,
      name: "未分类",
      order: 0,
      builtin: true,
      createdAt: new Date().toISOString(),
    });
  }

  async state() {
    await this.ensureDefault();
    const categories = (await this.readAll(TOOL_CATEGORY_PREFIX)).sort((a, b) => a.order - b.order);
    const tools = (await this.readAll(TOOL_PREFIX)).sort((a, b) => a.order - b.order);
    return { categories, tools };
  }

  async requireCategory(id) {
    const category = await this.ctx.storage.get(TOOL_CATEGORY_PREFIX + id);
    if (!category) throw new Error("工具所属分类不存在。");
    return category;
  }

  cleanTool(input) {
    const title = String(input?.title ?? "").trim();
    const category = String(input?.category ?? "").trim();
    const content = String(input?.content ?? "").replaceAll("\r\n", "\n");
    if (!title || title.length > 80) throw new Error("工具标题长度应为 1 至 80 个字符。");
    if (!category) throw new Error("请选择或创建工具分类。");
    if (!content.trim()) throw new Error("工具正文不能为空。");
    if (encoder.encode(content).length > TOOL_MAX_BYTES) throw new Error("工具正文不能超过 100 KB。");
    return { title, category, content, hidden: Boolean(input?.hidden) };
  }

  async createTool(input) {
    await this.ensureDefault();
    const clean = this.cleanTool(input);
    await this.requireCategory(clean.category);
    const tools = (await this.readAll(TOOL_PREFIX)).sort((a, b) => a.order - b.order);
    const now = new Date().toISOString();
    const tool = {
      id: crypto.randomUUID(),
      ...clean,
      order: (tools.at(-1)?.order ?? -1) + 1,
      createdAt: now,
      updatedAt: now,
    };
    await this.ctx.storage.put(TOOL_PREFIX + tool.id, tool);
    return { tool };
  }

  async updateTool(id, input) {
    const existing = await this.ctx.storage.get(TOOL_PREFIX + id);
    if (!existing) throw new Error("工具不存在。");
    const clean = this.cleanTool(input);
    await this.requireCategory(clean.category);
    const tool = { ...existing, ...clean, updatedAt: new Date().toISOString() };
    await this.ctx.storage.put(TOOL_PREFIX + id, tool);
    return { tool };
  }

  async deleteTool(id) {
    if (!(await this.ctx.storage.get(TOOL_PREFIX + id))) throw new Error("工具不存在。");
    await this.ctx.storage.delete(TOOL_PREFIX + id);
    return { ok: true };
  }

  async reorder(input) {
    const ids = Array.isArray(input?.ids) ? input.ids.map(String) : [];
    const tools = await this.readAll(TOOL_PREFIX);
    const map = new Map(tools.map((tool) => [tool.id, tool]));
    if (ids.length !== tools.length || ids.some((id) => !map.has(id))) throw new Error("排序清单与云端工具不一致，请刷新后重试。");
    for (let index = 0; index < ids.length; index += 1) {
      const tool = map.get(ids[index]);
      tool.order = index;
      tool.updatedAt = new Date().toISOString();
      await this.ctx.storage.put(TOOL_PREFIX + tool.id, tool);
    }
    return { ok: true };
  }

  async categoryNameExists(name, exceptId) {
    const categories = await this.readAll(TOOL_CATEGORY_PREFIX);
    return categories.some((category) => category.id !== exceptId && category.name.trim().toLowerCase() === name.trim().toLowerCase());
  }

  async createCategory(input) {
    await this.ensureDefault();
    const name = String(input?.name ?? "").trim();
    if (!name || name.length > 30) throw new Error("分类名称长度应为 1 至 30 个字符。");
    if (await this.categoryNameExists(name)) throw new Error("分类名称已存在。");
    const categories = (await this.readAll(TOOL_CATEGORY_PREFIX)).sort((a, b) => a.order - b.order);
    const category = {
      id: "cat_" + crypto.randomUUID().replaceAll("-", ""),
      name,
      order: (categories.at(-1)?.order ?? -1) + 1,
      builtin: false,
      createdAt: new Date().toISOString(),
    };
    await this.ctx.storage.put(TOOL_CATEGORY_PREFIX + category.id, category);
    return { category };
  }

  async renameCategory(id, input) {
    const category = await this.ctx.storage.get(TOOL_CATEGORY_PREFIX + id);
    if (!category) throw new Error("分类不存在。");
    if (category.builtin) throw new Error("默认分类不能重命名。");
    const name = String(input?.name ?? "").trim();
    if (!name || name.length > 30) throw new Error("分类名称长度应为 1 至 30 个字符。");
    if (await this.categoryNameExists(name, id)) throw new Error("分类名称已存在。");
    const updated = { ...category, name, updatedAt: new Date().toISOString() };
    await this.ctx.storage.put(TOOL_CATEGORY_PREFIX + id, updated);
    return { category: updated };
  }

  async deleteCategory(id) {
    const category = await this.ctx.storage.get(TOOL_CATEGORY_PREFIX + id);
    if (!category) throw new Error("分类不存在。");
    if (category.builtin) throw new Error("默认分类不能删除。");
    const tools = await this.readAll(TOOL_PREFIX);
    if (tools.some((tool) => tool.category === id)) throw new Error("该分类下仍有工具，请先移动或删除工具。");
    await this.ctx.storage.delete(TOOL_CATEGORY_PREFIX + id);
    return { ok: true };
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
    const toolApi = url.pathname === "/api/tools" || url.pathname.startsWith("/api/tools/") || url.pathname === "/api/tool-categories" || url.pathname.startsWith("/api/tool-categories/");
    const tracksPresence =
      (request.method === "POST" &&
        (url.pathname === "/api/login" || url.pathname === "/api/logout" || url.pathname === "/api/manuals" || toolApi)) ||
      (["PUT", "DELETE"].includes(request.method) && toolApi) ||
      ((request.method === "GET" || request.method === "HEAD") &&
        (url.pathname === "/" ||
          url.pathname === "/workbench.html" ||
          url.pathname === "/api/session" ||
          url.pathname === "/api/presence" ||
          url.pathname === "/api/manuals" ||
          toolApi));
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

    if (url.pathname === "/api/manuals" && (request.method === "GET" || request.method === "POST")) {
      if (!secretsReady) return json({ error: "登录服务尚未完成配置，请联系管理员。" }, 503);
      const session = await readSession(request, env.SESSION_SECRET);
      if (!session) {
        return json({ error: "登录已过期，请重新输入账号和密码。" }, 401, {
          "Set-Cookie": expiredCookie(),
        });
      }
      if (!env.MANUAL_LIBRARY) return json({ error: "云端手册库尚未配置。" }, 503);
      const stub = env.MANUAL_LIBRARY.get(env.MANUAL_LIBRARY.idFromName("global"));
      const body = request.method === "POST" ? await request.text() : undefined;
      const response = await stub.fetch("https://manuals.internal/" + (request.method === "GET" ? "list" : "save"), {
        method: request.method,
        headers: request.method === "POST" ? { "Content-Type": "application/json" } : undefined,
        body,
      });
      return new Response(response.body, {
        status: response.status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if (toolApi && ["GET", "POST", "PUT", "DELETE"].includes(request.method)) {
      if (!secretsReady) return json({ error: "登录服务尚未完成配置，请联系管理员。" }, 503);
      const session = await readSession(request, env.SESSION_SECRET);
      if (!session) {
        return json({ error: "登录已过期，请重新输入账号和密码。" }, 401, {
          "Set-Cookie": expiredCookie(),
        });
      }
      if (!env.TOOL_LIBRARY) return json({ error: "云端工具库尚未配置。" }, 503);
      const stub = env.TOOL_LIBRARY.get(env.TOOL_LIBRARY.idFromName("global"));
      const body = request.method === "GET" ? undefined : await request.text();
      const internalPath = url.pathname.replace(/^\/api/u, "");
      const response = await stub.fetch("https://tools.internal" + internalPath, {
        method: request.method,
        headers: request.method === "GET" ? undefined : { "Content-Type": "application/json" },
        body,
      });
      return new Response(response.body, {
        status: response.status,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
      });
    }

    if (!["GET", "HEAD", "POST", "PUT", "DELETE"].includes(request.method)) {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD, POST, PUT, DELETE" } });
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
