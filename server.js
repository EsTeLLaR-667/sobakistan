const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const net = require("net");
const tls = require("tls");

const DEFAULTS = {
  host: process.env.HOST || "127.0.0.1",
  port: Number(process.env.PORT || 3000),
  ttlMs: Number(process.env.TTL_MS || 3 * 60 * 60 * 1000),
  maxTextBytes: Number(process.env.MAX_TEXT_BYTES || 100 * 1024),
  createLimit: Number(process.env.CREATE_LIMIT || 30),
  readLimit: Number(process.env.READ_LIMIT || 120),
  tokenBytes: Number(process.env.TOKEN_BYTES || 8),
  redisUrl: process.env.REDIS_URL || "",
  redisPrefix: process.env.REDIS_PREFIX || "sobakistan",
  metricsToken: process.env.METRICS_TOKEN || ""
};

const staticDir = path.join(__dirname, "static");

function setSecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'"
  );
}

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unknown";
}

function json(res, code, payload) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(payload));
}

function sanitizeToken(token) {
  if (!/^[A-Za-z0-9_-]{8,24}$/.test(token)) {
    return null;
  }
  return token;
}

function createToken(tokenBytes) {
  return crypto.randomBytes(tokenBytes).toString("base64url");
}

class RateLimiter {
  constructor() {
    this.buckets = new Map();
  }

  check(ip, bucket, limit, windowMs = 60_000) {
    const key = `${bucket}:${ip}`;
    const now = Date.now();
    const current = this.buckets.get(key);

    if (!current || now > current.resetAt) {
      this.buckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }

    if (current.count >= limit) {
      return false;
    }

    current.count += 1;
    return true;
  }

  cleanup() {
    const now = Date.now();
    for (const [key, value] of this.buckets) {
      if (value.resetAt < now) {
        this.buckets.delete(key);
      }
    }
  }
}

class Analytics {
  constructor(retentionMs = 24 * 60 * 60 * 1000) {
    this.retentionMs = retentionMs;
    this.totals = Object.create(null);
    this.recent = [];
    this.head = 0;
  }

  record(event) {
    const now = Date.now();
    this.totals[event] = (this.totals[event] || 0) + 1;
    this.recent.push({ event, ts: now });
    this.prune(now);
  }

  prune(now = Date.now()) {
    const cutoff = now - this.retentionMs;
    while (this.head < this.recent.length && this.recent[this.head].ts < cutoff) {
      this.head += 1;
    }
    if (this.head > 1024 && this.head * 2 >= this.recent.length) {
      this.recent = this.recent.slice(this.head);
      this.head = 0;
    }
  }

  snapshot() {
    this.prune();
    const last24h = Object.create(null);
    for (let i = this.head; i < this.recent.length; i += 1) {
      const item = this.recent[i];
      last24h[item.event] = (last24h[item.event] || 0) + 1;
    }
    return {
      totals: { ...this.totals },
      last24h
    };
  }
}

class MemoryShareStore {
  constructor({ tokenBytes }) {
    this.tokenBytes = tokenBytes;
    this.items = new Map();
  }

  async init() {}

  async createShare(text, ttlMs) {
    const now = Date.now();
    const expiresAt = now + ttlMs;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const token = createToken(this.tokenBytes);
      if (!this.items.has(token)) {
        this.items.set(token, { text, createdAt: now, expiresAt });
        return { token, expiresAt };
      }
    }

    throw new Error("TOKEN_GENERATION_FAILED");
  }

  async readShare(token) {
    const item = this.items.get(token);
    if (!item) {
      return null;
    }

    if (item.expiresAt <= Date.now()) {
      this.items.delete(token);
      return null;
    }

    return item;
  }

  async cleanupExpired() {
    const now = Date.now();
    for (const [token, item] of this.items) {
      if (item.expiresAt <= now) {
        this.items.delete(token);
      }
    }
  }

  async countActive() {
    return this.items.size;
  }

  async close() {}

  mode() {
    return "memory";
  }
}

class RedisRespClient {
  constructor(redisUrl) {
    this.redisUrl = redisUrl;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.pending = [];
    this.connected = false;
    this.connectingPromise = null;
  }

  async connect() {
    if (this.connected) {
      return;
    }

    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = new Promise((resolve, reject) => {
      const parsed = new URL(this.redisUrl);
      const isTls = parsed.protocol === "rediss:";
      const port = parsed.port ? Number(parsed.port) : 6379;
      const host = parsed.hostname;

      const onConnect = async () => {
        try {
          if (parsed.username || parsed.password) {
            if (parsed.username) {
              await this.sendRawCommand(["AUTH", decodeURIComponent(parsed.username), decodeURIComponent(parsed.password || "")]);
            } else {
              await this.sendRawCommand(["AUTH", decodeURIComponent(parsed.password || "")]);
            }
          }

          const dbStr = parsed.pathname.replace("/", "").trim();
          if (dbStr) {
            await this.sendRawCommand(["SELECT", dbStr]);
          }

          await this.sendRawCommand(["PING"]);
          this.connected = true;
          resolve();
        } catch (error) {
          reject(error);
        } finally {
          this.connectingPromise = null;
        }
      };

      const socket = isTls
        ? tls.connect({ host, port, rejectUnauthorized: parsed.searchParams.get("rejectUnauthorized") !== "false" })
        : net.createConnection({ host, port });

      this.socket = socket;

      socket.on("data", (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        this.flushResponses();
      });

      socket.on("error", (error) => {
        this.failPending(error);
      });

      socket.on("close", () => {
        this.connected = false;
        this.failPending(new Error("Redis connection closed"));
      });

      socket.once("connect", onConnect);
      socket.once("error", (error) => {
        reject(error);
        this.connectingPromise = null;
      });
    });

    return this.connectingPromise;
  }

  failPending(error) {
    while (this.pending.length > 0) {
      const item = this.pending.shift();
      item.reject(error);
    }
  }

  encodeCommand(args) {
    const segments = [Buffer.from(`*${args.length}\r\n`)];
    for (const arg of args) {
      const str = String(arg);
      const byteLength = Buffer.byteLength(str);
      segments.push(Buffer.from(`$${byteLength}\r\n${str}\r\n`));
    }
    return Buffer.concat(segments);
  }

  parseResp(buffer, offset = 0) {
    if (offset >= buffer.length) {
      return null;
    }

    const marker = String.fromCharCode(buffer[offset]);

    const findLineEnd = () => buffer.indexOf("\r\n", offset);

    if (marker === "+" || marker === "-" || marker === ":") {
      const lineEnd = findLineEnd();
      if (lineEnd === -1) return null;
      const line = buffer.toString("utf8", offset + 1, lineEnd);

      if (marker === "+") return [{ type: "simple", value: line }, lineEnd + 2];
      if (marker === "-") return [{ type: "error", value: line }, lineEnd + 2];
      return [{ type: "integer", value: Number(line) }, lineEnd + 2];
    }

    if (marker === "$") {
      const lineEnd = findLineEnd();
      if (lineEnd === -1) return null;
      const len = Number(buffer.toString("utf8", offset + 1, lineEnd));
      const start = lineEnd + 2;

      if (len === -1) return [{ type: "bulk", value: null }, start];

      const end = start + len;
      if (buffer.length < end + 2) return null;

      const value = buffer.toString("utf8", start, end);
      return [{ type: "bulk", value }, end + 2];
    }

    if (marker === "*") {
      const lineEnd = findLineEnd();
      if (lineEnd === -1) return null;
      const count = Number(buffer.toString("utf8", offset + 1, lineEnd));
      if (count === -1) return [{ type: "array", value: null }, lineEnd + 2];

      const values = [];
      let cursor = lineEnd + 2;

      for (let i = 0; i < count; i += 1) {
        const parsed = this.parseResp(buffer, cursor);
        if (!parsed) return null;
        values.push(this.unwrap(parsed[0]));
        cursor = parsed[1];
      }

      return [{ type: "array", value: values }, cursor];
    }

    throw new Error("Unsupported RESP marker");
  }

  unwrap(parsed) {
    if (parsed.type === "simple" || parsed.type === "bulk" || parsed.type === "integer" || parsed.type === "array") {
      return parsed.value;
    }
    if (parsed.type === "error") {
      return new Error(parsed.value);
    }
    return null;
  }

  flushResponses() {
    while (this.pending.length > 0) {
      const parsed = this.parseResp(this.buffer, 0);
      if (!parsed) {
        break;
      }

      const [message, nextOffset] = parsed;
      this.buffer = this.buffer.subarray(nextOffset);

      const item = this.pending.shift();
      if (message.type === "error") {
        item.reject(new Error(message.value));
      } else {
        item.resolve(this.unwrap(message));
      }
    }
  }

  async command(args) {
    await this.connect();

    return this.sendRawCommand(args);
  }

  async sendRawCommand(args) {
    if (!this.socket) {
      throw new Error("Redis socket unavailable");
    }

    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.socket.write(this.encodeCommand(args));
    });
  }

  async close() {
    if (!this.socket) return;

    try {
      await this.command(["QUIT"]);
    } catch (_) {
      // ignore on shutdown
    }

    this.socket.destroy();
    this.socket = null;
    this.connected = false;
  }
}

class RedisShareStore {
  constructor({ redisUrl, prefix, tokenBytes }) {
    this.client = new RedisRespClient(redisUrl);
    this.prefix = prefix;
    this.tokenBytes = tokenBytes;
  }

  key(token) {
    return `${this.prefix}:share:${token}`;
  }

  async init() {
    await this.client.connect();
  }

  async createShare(text, ttlMs) {
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const payload = JSON.stringify({ text, createdAt: now, expiresAt });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const token = createToken(this.tokenBytes);
      const response = await this.client.command(["SET", this.key(token), payload, "PX", String(ttlMs), "NX"]);
      if (response === "OK") {
        return { token, expiresAt };
      }
    }

    throw new Error("TOKEN_GENERATION_FAILED");
  }

  async readShare(token) {
    const key = this.key(token);
    const raw = await this.client.command(["GET", key]);

    if (raw === null) {
      return null;
    }

    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.text !== "string") {
        return null;
      }
      if (typeof parsed.expiresAt === "number" && parsed.expiresAt <= Date.now()) {
        return null;
      }
      return parsed;
    } catch (_) {
      return null;
    }
  }

  async cleanupExpired() {}

  async countActive() {
    return null;
  }

  async close() {
    await this.client.close();
  }

  mode() {
    return "redis";
  }
}

const STATIC_FILES = [
  { urlPath: "/index.html", filePath: path.join(staticDir, "index.html"), type: "text/html; charset=utf-8" },
  { urlPath: "/styles.css", filePath: path.join(staticDir, "styles.css"), type: "text/css; charset=utf-8" },
  { urlPath: "/app.js", filePath: path.join(staticDir, "app.js"), type: "text/javascript; charset=utf-8" },
  { urlPath: "/image/logo.png", filePath: path.join(__dirname, "image", "logo.png"), type: "image/png" }
];

async function loadStaticAssets() {
  const cache = new Map();
  for (const { urlPath, filePath, type } of STATIC_FILES) {
    const content = await fs.promises.readFile(filePath);
    cache.set(urlPath, { content, type });
  }
  return cache;
}

function serveStatic(res, cache, key) {
  const file = cache.get(key);
  if (!file) {
    json(res, 404, { error: "Not found" });
    return;
  }
  res.writeHead(200, {
    "Content-Type": file.type,
    "Content-Length": file.content.length,
    "Cache-Control": "no-store"
  });
  res.end(file.content);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function getOrigin(req, fallbackPort) {
  const proto = req.headers["x-forwarded-proto"] || "http";
  const host = req.headers.host || `localhost:${fallbackPort}`;
  return `${proto}://${host}`;
}

async function createShareStore(config) {
  if (config.redisUrl) {
    const redisStore = new RedisShareStore({
      redisUrl: config.redisUrl,
      prefix: config.redisPrefix,
      tokenBytes: config.tokenBytes
    });

    try {
      await redisStore.init();
      return redisStore;
    } catch (error) {
      console.error(`[sobakistan] Redis unavailable, fallback to memory store: ${error.message}`);
      await redisStore.close().catch(() => {});
    }
  }

  const memoryStore = new MemoryShareStore({ tokenBytes: config.tokenBytes });
  await memoryStore.init();
  return memoryStore;
}

function canReadMetrics(req, metricsToken) {
  if (!metricsToken) return true;
  return req.headers["x-metrics-token"] === metricsToken;
}

function createHttpServer({ config, shareStore, analytics, limiter, startedAt, staticCache }) {
  return http.createServer(async (req, res) => {
    setSecurityHeaders(res);

    if (!req.url) {
      analytics.record("invalid_request");
      json(res, 400, { error: "Invalid request" });
      return;
    }

    const qIndex = req.url.indexOf("?");
    const pathname = qIndex === -1 ? req.url : req.url.slice(0, qIndex);
    const ip = getClientIp(req);

    if (req.method === "GET" && pathname === "/health") {
      json(res, 200, {
        ok: true,
        now: Date.now(),
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        storage: shareStore.mode()
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/metrics") {
      if (!canReadMetrics(req, config.metricsToken)) {
        json(res, 401, { error: "Unauthorized" });
        return;
      }

      const snapshot = analytics.snapshot();
      const activeShares = await shareStore.countActive();

      json(res, 200, {
        now: Date.now(),
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        storage: shareStore.mode(),
        activeShares,
        events: snapshot
      });
      return;
    }

    if (req.method === "GET") {
      if (pathname === "/" || pathname.startsWith("/s/") || pathname.startsWith("/x/")) {
        serveStatic(res, staticCache, "/index.html");
        return;
      }
      if (staticCache.has(pathname)) {
        serveStatic(res, staticCache, pathname);
        return;
      }
    }

    if (req.method === "POST" && pathname === "/api/share") {
      if (!limiter.check(ip, "create", config.createLimit)) {
        analytics.record("rate_limited");
        json(res, 429, { error: "Too many requests. Try again in a minute." });
        return;
      }

      try {
        const body = await readBody(req, config.maxTextBytes + 2048);
        const payload = JSON.parse(body);
        const text = typeof payload.text === "string" ? payload.text : "";
        const byteLength = Buffer.byteLength(text, "utf8");

        if (!text.trim()) {
          analytics.record("invalid_request");
          json(res, 400, { error: "Text is required." });
          return;
        }

        if (byteLength > config.maxTextBytes) {
          analytics.record("invalid_request");
          json(res, 413, { error: "Text is too large. Maximum is 100 KB." });
          return;
        }

        const created = await shareStore.createShare(text, config.ttlMs);
        analytics.record("create_link");

        json(res, 201, {
          url: `${getOrigin(req, config.port)}/x/${created.token}`,
          expiresAt: created.expiresAt
        });
      } catch (err) {
        if (err && err.message === "BODY_TOO_LARGE") {
          analytics.record("invalid_request");
          json(res, 413, { error: "Request is too large." });
          return;
        }

        if (err && err.message === "TOKEN_GENERATION_FAILED") {
          json(res, 500, { error: "Failed to create share token." });
          return;
        }

        analytics.record("invalid_request");
        json(res, 400, { error: "Invalid JSON body." });
      }
      return;
    }

    if (req.method === "GET" && pathname.startsWith("/api/share/")) {
      if (!limiter.check(ip, "read", config.readLimit)) {
        analytics.record("rate_limited");
        json(res, 429, { error: "Too many requests. Try again in a minute." });
        return;
      }

      const rawToken = pathname.replace("/api/share/", "");
      const token = sanitizeToken(rawToken);

      if (!token) {
        analytics.record("expired");
        json(res, 404, { error: "Link not found or expired." });
        return;
      }

      const item = await shareStore.readShare(token);
      if (!item) {
        analytics.record("expired");
        json(res, 404, { error: "Link not found or expired." });
        return;
      }

      analytics.record("open_link");
      json(res, 200, {
        text: item.text,
        expiresAt: item.expiresAt
      });
      return;
    }

    json(res, 404, { error: "Not found" });
  });
}

async function startServer(overrides = {}) {
  const config = { ...DEFAULTS, ...overrides };
  const limiter = new RateLimiter();
  const analytics = new Analytics();
  const [shareStore, staticCache] = await Promise.all([
    createShareStore(config),
    loadStaticAssets()
  ]);
  const startedAt = Date.now();

  const server = createHttpServer({ config, shareStore, analytics, limiter, startedAt, staticCache });

  const interval = setInterval(async () => {
    limiter.cleanup();
    analytics.prune();
    await shareStore.cleanupExpired();
  }, 60_000);
  interval.unref();

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, resolve);
  });

  async function close() {
    clearInterval(interval);
    await new Promise((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    await shareStore.close();
  }

  return { server, config, analytics, shareStore, close };
}

if (require.main === module) {
  startServer()
    .then((app) => {
      console.log(`Собакистан running on http://${app.config.host}:${app.config.port} (${app.shareStore.mode()})`);

      const shutdown = async (signal) => {
        console.log(`[sobakistan] Received ${signal}, shutting down...`);
        try {
          await app.close();
          process.exit(0);
        } catch (error) {
          console.error(`[sobakistan] Error during shutdown: ${error.message}`);
          process.exit(1);
        }
      };

      process.once("SIGINT", () => shutdown("SIGINT"));
      process.once("SIGTERM", () => shutdown("SIGTERM"));
    })
    .catch((error) => {
      console.error(`[sobakistan] Failed to start server: ${error.message}`);
      process.exit(1);
    });
}

module.exports = {
  startServer,
  sanitizeToken,
  MemoryShareStore,
  RedisShareStore,
  Analytics,
  RateLimiter
};
