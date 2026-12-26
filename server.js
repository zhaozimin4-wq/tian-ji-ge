"use strict";
/**
 * 天机阁 · 独立部署服务端（Node 18+，零依赖，`npm start` 即跑）
 *
 * - 静态托管 public/（完整前端：流体特效 / 塔罗 / 六爻 / 八字 / 星座）
 * - POST /actions        前端接口（divine / listReadings / getReading /
 *                         deleteReading / getAiKeyStatus）
 * - POST /api/divine     同 divine，参数直接放请求体（方便 curl 调试）
 * - GET  /healthz        健康检查（不含密钥）
 *
 * 批语由智谱 GLM 直连生成，密钥只读环境变量 ZHIPU_API_KEY，
 * 不写死在代码里、永不下发前端。每人每天默认 10 次（IP + 浏览器标识
 * 共同计数），超限或智谱故障只友好提示、不生成批语、无本地模板兜底，
 * 故障不扣次数。历史记录与限流计数存 DATA_DIR/state.json。
 */
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { buildChart, glmPrompt, normalizeGlm, callGlm } = require("./lib/divination");

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const ZHIPU_API_KEY = (process.env.ZHIPU_API_KEY || "").trim();
const ZHIPU_MODEL = (process.env.ZHIPU_MODEL || "glm-4-flash").trim();
const ZHIPU_BASE_URL = (
  process.env.ZHIPU_BASE_URL || "https://open.bigmodel.cn/api/paas/v4"
).trim();
const DAILY_LIMIT = Math.max(1, Number(process.env.DAILY_LIMIT || 10) || 10);
const GLOBAL_DAILY_LIMIT = Math.max(
  1,
  Number(process.env.GLOBAL_DAILY_LIMIT || 1000) || 1000,
);
const TRUST_PROXY = /^(1|true|yes)$/i.test(process.env.TRUST_PROXY || "");
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT, "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");

/* ---------------- 状态存储（限流计数 + 历史记录） ---------------- */

let state = { usage: {}, readings: [], nextId: 1 };
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(STATE_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (parsed && typeof parsed === "object") {
      state = {
        usage: parsed.usage && typeof parsed.usage === "object" ? parsed.usage : {},
        readings: Array.isArray(parsed.readings) ? parsed.readings : [],
        nextId: Number(parsed.nextId) || 1,
      };
    }
  }
} catch (e) {
  console.error(`[tian-ji-ge] 状态文件读取失败，将以空状态启动：${e.message}`);
}

let saveTimer = null;
function saveState() {
  // 合并短时间内的多次写入，原子落盘（先写临时文件再改名）
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = `${STATE_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, STATE_FILE);
    } catch (e) {
      console.error(`[tian-ji-ge] 状态保存失败：${e.message}`);
    }
  }, 150);
}

function shanghaiDay() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function pruneUsage(today) {
  for (const day of Object.keys(state.usage)) {
    if (day < today) delete state.usage[day];
  }
}

function usageKey(req, visitorId) {
  const ip = clientIp(req);
  const raw = visitorId ? `${ip}|${visitorId}` : ip;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 32);
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) return xff.split(",")[0].trim();
  }
  return (req.socket.remoteAddress || "unknown").replace(/^::ffff:/, "");
}

function todayCounts(key) {
  const day = shanghaiDay();
  pruneUsage(day);
  const bucket = state.usage[day] || {};
  return { day, mine: bucket[key] || 0, global: bucket.__global__ || 0 };
}

/** 占用一次今日额度；超限返回 null。 */
function claimQuota(key) {
  const { day, mine, global } = todayCounts(key);
  if (mine >= DAILY_LIMIT || global >= GLOBAL_DAILY_LIMIT) return null;
  const bucket = (state.usage[day] = state.usage[day] || {});
  bucket[key] = mine + 1;
  bucket.__global__ = global + 1;
  saveState();
  return { day, remaining: DAILY_LIMIT - (mine + 1) };
}

/** 智谱故障时退还本次额度，失败不扣次数。 */
function refundQuota(key, day) {
  const bucket = state.usage[day];
  if (!bucket) return;
  bucket[key] = Math.max((bucket[key] || 0) - 1, 0);
  bucket.__global__ = Math.max((bucket.__global__ || 0) - 1, 0);
  saveState();
}

/* ---------------- 参数校验 ---------------- */

const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
const VISITOR_RE = /^[A-Za-z0-9-]{8,64}$/;

function sanitizeDivine(args) {
  const a = args && typeof args === "object" ? args : {};
  const gender = ["女", "男", "不便透露"].includes(a.gender) ? a.gender : "不便透露";
  const mode = ["综合占卜", "塔罗", "八卦", "命盘"].includes(a.mode)
    ? a.mode
    : null;
  const birthDate = str(a.birthDate, 10);
  const birthTime = /^\d{2}:\d{2}$/.test(a.birthTime || "") ? a.birthTime : "12:00";
  if (!mode || !/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) return null;
  const [y, m, d] = birthDate.split("-").map(Number);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (
    y < 1900 || y > 2100 ||
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() !== m - 1 ||
    probe.getUTCDate() !== d
  ) {
    return null;
  }
  const tarot = (Array.isArray(a.tarot) ? a.tarot.slice(0, 3) : []).map((c) => ({
    name: str(c?.name, 30),
    en: str(c?.en, 60),
    symbol: str(c?.symbol, 4),
    position: str(c?.position, 10),
    reversed: c?.reversed === true,
    keywords: str(c?.keywords, 120),
  }));
  let hexagram = null;
  if (a.hexagram && typeof a.hexagram === "object") {
    const h = a.hexagram;
    const lines = (Array.isArray(h.lines) ? h.lines : [])
      .slice(0, 6)
      .map((n) => ([6, 7, 8, 9].includes(n) ? n : 8));
    if (lines.length === 6) {
      hexagram = {
        name: str(h.name, 10),
        full: str(h.full, 40),
        lines,
        gist: str(h.gist, 120),
        changedName: str(h.changedName, 10),
        changedFull: str(h.changedFull, 40),
        changedGist: str(h.changedGist, 120),
      };
    }
  }
  return {
    name: str(a.name, 30).trim(),
    gender,
    birthDate,
    birthTime,
    birthPlace: str(a.birthPlace, 40).trim(),
    topic: str(a.topic, 20) || "整体运势",
    question: str(a.question, 200).trim(),
    mode,
    tarot,
    hexagram,
    visitorId: VISITOR_RE.test(a.visitorId || "") ? a.visitorId : "",
  };
}

/* ---------------- 占卜 ---------------- */

const GLM_ERROR_NOTICE =
  "智谱 GLM 暂时未应答，阁主批语未成——本次不扣次数，请稍后再试一次。";

async function divine(req, args) {
  const input = sanitizeDivine(args);
  if (!input) {
    return {
      httpStatus: 400,
      data: null,
      error: "占卜参数不完整：请填写出生日期并选择占卜方式。",
    };
  }
  const key = usageKey(req, input.visitorId);
  const base = { ...input, chart: buildChart(input.birthDate, input.birthTime) };
  delete base.visitorId;

  if (!ZHIPU_API_KEY) {
    const { mine } = todayCounts(key);
    return {
      data: {
        id: 0,
        reading: null,
        status: "error",
        notice:
          "服务端尚未配置智谱 API 密钥（环境变量 ZHIPU_API_KEY），阁主批语暂不可用。" +
          "站长请按部署包 README 设置 ZHIPU_API_KEY 后重启服务；本次不扣次数。",
        remainingToday: Math.max(DAILY_LIMIT - mine, 0),
      },
    };
  }

  const claim = claimQuota(key);
  if (!claim) {
    return {
      data: {
        id: 0,
        reading: null,
        status: "limit",
        notice: `今日 ${DAILY_LIMIT} 次 AI 批语已用完，阁主今日闭门谢客——明日再来，次数自动恢复。`,
        remainingToday: 0,
      },
    };
  }

  const { system, prompt } = glmPrompt(base);
  let interpretation = null;
  let lastError = "";
  for (let attempt = 0; attempt < 2 && !interpretation; attempt++) {
    try {
      const content = await callGlm({
        apiKey: ZHIPU_API_KEY,
        model: ZHIPU_MODEL,
        baseUrl: ZHIPU_BASE_URL,
        system,
        prompt,
      });
      interpretation = normalizeGlm(content);
      if (!interpretation) lastError = "glm-bad-format";
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }
  if (!interpretation) {
    refundQuota(key, claim.day);
    const code = lastError.split(":")[0].slice(0, 60);
    const keyHint = code === "zhipu-http-401"
      ? "站长提示：环境变量 ZHIPU_API_KEY 似乎无效，请核对智谱开放平台的密钥后重启服务。"
      : "";
    console.error(`[tian-ji-ge] 智谱调用失败（已退还次数）：${lastError.slice(0, 160)}`);
    return {
      data: {
        id: 0,
        reading: null,
        status: "error",
        notice: [GLM_ERROR_NOTICE, keyHint, code ? `（${code}）` : ""]
          .filter(Boolean)
          .join(" "),
        remainingToday: claim.remaining + 1,
      },
    };
  }

  const reading = {
    ...base,
    interpretation,
    source: "glm",
    notice: "",
    remainingToday: claim.remaining,
  };
  let id = 0;
  if (input.visitorId) {
    id = state.nextId++;
    state.readings.unshift({
      id,
      visitorId: input.visitorId,
      name: input.name || "有缘人",
      topic: input.topic,
      question: input.question,
      mode: input.mode,
      headline: interpretation.headline,
      payload: reading,
      createdAt: new Date().toISOString(),
    });
    // 每位访客最多保留 100 条，全站最多 5000 条，避免状态文件无限膨胀
    const mine = state.readings.filter((r) => r.visitorId === input.visitorId);
    if (mine.length > 100) {
      const drop = new Set(mine.slice(100).map((r) => r.id));
      state.readings = state.readings.filter((r) => !drop.has(r.id));
    }
    if (state.readings.length > 5000) state.readings.length = 5000;
    saveState();
  }
  return {
    data: { id, reading, status: "glm", notice: "", remainingToday: claim.remaining },
  };
}

/* ---------------- 接口分发 ---------------- */

async function handleAction(req, action, args) {
  const a = args && typeof args === "object" ? args : {};
  const visitorId = VISITOR_RE.test(a.visitorId || "") ? a.visitorId : "";
  switch (action) {
    case "divine":
      return divine(req, a);
    case "listReadings": {
      const limit = Math.min(Math.max(Number(a.limit) || 30, 1), 50);
      const readings = visitorId
        ? state.readings
            .filter((r) => r.visitorId === visitorId)
            .slice(0, limit)
            .map(({ id, name, topic, question, mode, headline, createdAt }) => ({
              id, name, topic, question, mode, headline, createdAt,
            }))
        : [];
      return { data: { readings } };
    }
    case "getReading": {
      const row = visitorId
        ? state.readings.find((r) => r.id === Number(a.id) && r.visitorId === visitorId)
        : null;
      return { data: { reading: row ? row.payload : null } };
    }
    case "deleteReading": {
      if (visitorId) {
        state.readings = state.readings.filter(
          (r) => !(r.id === Number(a.id) && r.visitorId === visitorId),
        );
        saveState();
      }
      return { data: { ok: Boolean(visitorId) } };
    }
    case "getAiKeyStatus":
      // 独立部署版密钥只走环境变量，网页不提供填密钥入口
      return { data: { isOwner: false, configured: Boolean(ZHIPU_API_KEY) } };
    case "setAiKey":
      return {
        data: {
          ok: false,
          error: "独立部署版请通过服务器环境变量 ZHIPU_API_KEY 配置密钥，见 README。",
        },
      };
    case "clearAiKey":
      return { data: { ok: false } };
    default:
      return { httpStatus: 404, data: null, error: `未知接口：${String(action).slice(0, 40)}` };
  }
}

/* ---------------- HTTP 服务 ---------------- */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error("body-too-large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { error: "禁止访问" });
    return;
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      // 单页应用兜底：未知路径回首页
      return serveFile(req, res, path.join(PUBLIC_DIR, "index.html"), true);
    }
    serveFile(req, res, filePath, rel === "index.html");
  });
}

function serveFile(req, res, filePath, isIndex) {
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      sendJson(res, 404, { error: "页面不存在" });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      "content-type": MIME[ext] || "application/octet-stream",
      "cache-control": isIndex
        ? "no-cache"
        : "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
    };
    const compressible = [".html", ".js", ".css", ".json", ".svg"].includes(ext);
    if (compressible && /\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
      zlib.gzip(buf, (gzErr, gz) => {
        if (gzErr) {
          res.writeHead(200, headers);
          res.end(buf);
          return;
        }
        res.writeHead(200, { ...headers, "content-encoding": "gzip", vary: "accept-encoding" });
        res.end(gz);
      });
      return;
    }
    res.writeHead(200, headers);
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const url = new URL(req.url || "/", "http://localhost");
  const pathname = decodeURIComponent(url.pathname);
  res.on("finish", () => {
    console.log(
      `[tian-ji-ge] ${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`,
    );
  });
  try {
    if (pathname === "/healthz" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        service: "tian-ji-ge",
        glmConfigured: Boolean(ZHIPU_API_KEY),
        model: ZHIPU_MODEL,
        dailyLimit: DAILY_LIMIT,
      });
      return;
    }
    if ((pathname === "/actions" || pathname === "/api/divine") && req.method === "POST") {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        sendJson(res, 400, { error: "请求格式不正确" });
        return;
      }
      const action = pathname === "/api/divine" ? "divine" : body?.action;
      const args = pathname === "/api/divine" ? body : body?.args;
      const result = await handleAction(req, action, args);
      if (result.error) {
        sendJson(res, result.httpStatus || 400, { error: result.error });
      } else {
        sendJson(res, 200, { data: result.data });
      }
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      serveStatic(req, res, pathname);
      return;
    }
    sendJson(res, 405, { error: "方法不允许" });
  } catch (e) {
    console.error(`[tian-ji-ge] 请求处理失败：${e instanceof Error ? e.stack : e}`);
    if (!res.headersSent) sendJson(res, 500, { error: "服务端开小差了，请稍后再试" });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[tian-ji-ge] 天机阁已启动：http://${HOST}:${PORT}`);
  console.log(
    ZHIPU_API_KEY
      ? `[tian-ji-ge] 智谱 GLM 已配置（模型 ${ZHIPU_MODEL}），每人每天 ${DAILY_LIMIT} 次`
      : "[tian-ji-ge] 警告：未设置 ZHIPU_API_KEY，页面可打开但批语不可用（见 README）",
  );
});
