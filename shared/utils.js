// 纯工具函数（无浏览器 DOM 依赖，可直接在 Node 中单元测试）

import {
  ADAPT_GAIN_MIN,
  ADAPT_UP,
  BLOCKED_RESOURCE_TYPES,
  BLOCKED_TRACKER_DOMAINS,
  CAP_FLOOR,
  DEFAULT_PROFILE,
  DNR_RULE_ID,
  DNR_TRACKER_RULE_ID,
  ONE_WAY_FALLBACK_MS,
  PRE_FIRE_MAX_MS,
  PRE_FIRE_MIN_MS,
  PRE_FIRE_MULT,
  REGION_NAMES,
  SECKILL_TIMES,
  SESSION_PROFILES,
} from "./constants.js";

const NOT_LOGGED_CODES = new Set([
  "NOT-LOGINED",
  "NOT_LOGINED",
  "NOTLOGINED",
  "ERROR",
  "FAIL",
  "UNAUTHORIZED",
]);
const OK_CODES = new Set(["OK", "SUCCESS", "SUCC"]);

/** 按腾讯前端 g_tk 算法从 skey/p_skey 计算 x-csrf-token。 */
export function gtkOf(skey) {
  if (!skey) return null;
  let e = 5381;
  for (let i = 0; i < skey.length; i++) {
    e += (e << 5) + skey.charCodeAt(i);
  }
  return String(2147483647 & e);
}

/** 判定 get-vip-info 返回状态：'ok' | 'not-logged' | 'csrf' | 'unknown'。 */
export function loginState(r) {
  if (!r || typeof r !== "object" || !("code" in r)) return "unknown";
  const code = r.code;
  if (code === null || code === undefined || typeof code === "boolean") {
    return "unknown";
  }
  if (typeof code === "number") {
    if (code === 0) return "ok";
    return code < 0 ? "not-logged" : "unknown";
  }
  const text = String(code).trim().toUpperCase();
  if (!text) return "unknown";
  if (text.includes("CSRF")) return "csrf";
  if (NOT_LOGGED_CODES.has(text)) return "not-logged";
  if (OK_CODES.has(text) || text === "0") return "ok";
  return "unknown";
}

export function qualifyBlocked(v) {
  if (v === null || v === undefined) return false;
  if (typeof v === "boolean") return !v;
  const n = Number(v);
  if (Number.isNaN(n)) return false;
  return Math.trunc(n) === 0;
}

export function median(xs) {
  const vals = (xs || [])
    .filter((x) => x !== null && x !== undefined && !Number.isNaN(Number(x)))
    .map(Number)
    .sort((a, b) => a - b);
  if (!vals.length) return null;
  const mid = Math.floor(vals.length / 2);
  return vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
}

export function calcPreFire(rttMs) {
  const oneWay = !rttMs ? ONE_WAY_FALLBACK_MS : Number(rttMs) / 2;
  return Math.min(PRE_FIRE_MAX_MS, Math.max(PRE_FIRE_MIN_MS, oneWay * PRE_FIRE_MULT));
}

export function calcCap(capNow, rttMed, prev, capMax, capFloor = CAP_FLOOR, capSafe = null) {
  const floor = Math.trunc(capFloor);
  let maxC = Math.trunc(capMax);
  let cur = Math.trunc(capNow);
  if (Number.isNaN(cur) || Number.isNaN(maxC)) return [floor, "keep"];
  cur = Math.max(floor, Math.min(maxC, cur));
  if (!rttMed) return [cur, "keep"];

  if (!prev) {
    if (cur >= maxC) return [cur, "hold"];
    return [Math.min(maxC, Math.max(cur + 1, Math.trunc(cur * ADAPT_UP))), "probe"];
  }

  const prevCap = Math.max(1, Number(prev[0]));
  const prevRtt = Math.max(1, Number(prev[1] || rttMed));
  const curRtt = Math.max(1, Number(rttMed));
  if (prevCap >= cur) return [cur, "hold"];

  const gain = (cur / curRtt) / (prevCap / prevRtt);
  if (gain >= ADAPT_GAIN_MIN) {
    if (cur >= maxC) return [maxC, "hold"];
    return [Math.min(maxC, Math.max(cur + 1, Math.trunc(cur * ADAPT_UP))), "up"];
  }
  const safe = capSafe === null || capSafe === undefined
    ? floor
    : Math.max(floor, Math.min(maxC, Math.trunc(capSafe)));
  return [Math.max(floor, Math.min(Math.trunc(prevCap), safe)), "saturated"];
}

export function sessionProfile(targetTime) {
  if (targetTime && SESSION_PROFILES[targetTime]) {
    return { ...SESSION_PROFILES[targetTime] };
  }
  return { ...DEFAULT_PROFILE };
}

/** 获取北京时间（UTC+8）对应的年月日时分秒，不依赖系统时区。 */
export function cnParts(epochMs) {
  const d = new Date(epochMs + 8 * 3600 * 1000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(),
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
}

/** 把北京时间 (UTC+8) 的年月日时分秒转成 UTC 毫秒时间戳。 */
export function cnToEpochMs(year, month, day, hour, minute, second = 0) {
  return Date.UTC(year, month, day, hour - 8, minute, second, 0);
}

/** 格式化 UTC+8 时间戳。 */
export function formatCnTime(epochMs, withDate = true) {
  const p = cnParts(epochMs);
  const pad = (n) => String(n).padStart(2, "0");
  const t = `${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
  if (!withDate) return t;
  return `${p.year}-${pad(p.month + 1)}-${pad(p.day)} ${t}`;
}

export function formatCnHHMM(epochMs) {
  const p = cnParts(epochMs);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** 计算最近的抢购场次（UTC+8 毫秒时间戳）。 */
export function findNearestTimeMs(offsetMs = 0, nowMs = Date.now()) {
  const srvNow = nowMs + offsetMs;
  const p = cnParts(srvNow);
  for (const t of SECKILL_TIMES) {
    const [hh, mm] = t.split(":").map(Number);
    const cand = cnToEpochMs(p.year, p.month, p.day, hh, mm, 0);
    if (cand > srvNow + 5000) return cand;
  }
  const [hh, mm] = SECKILL_TIMES[0].split(":").map(Number);
  return cnToEpochMs(p.year, p.month, p.day + 1, hh, mm, 0);
}

/** 解析目标抢购场次：'auto' 或 'HH:MM'，当天已过点自动顺延至次日（UTC+8）。 */
export function resolveTargetMs(sessionMode = "auto", offsetMs = 0, nowMs = Date.now()) {
  if (!sessionMode || sessionMode === "auto") {
    return findNearestTimeMs(offsetMs, nowMs);
  }
  const srvNow = nowMs + offsetMs;
  const p = cnParts(srvNow);
  const [hh, mm] = sessionMode.trim().split(":").map(Number);
  let cand = cnToEpochMs(p.year, p.month, p.day, hh, mm, 0);
  if (cand <= srvNow + 5000) {
    cand = cnToEpochMs(p.year, p.month, p.day + 1, hh, mm, 0);
  }
  return cand;
}

export function regionName(rid) {
  const n = Number(rid);
  return REGION_NAMES[n] || ({ 9: "新加坡", 999: "非法" }[n] ?? String(rid));
}

export function fmtPrice(price) {
  if (!price || price.real_cost === null || price.real_cost === undefined) {
    return "价格未知";
  }
  let txt = `活动价 ${(Number(price.real_cost) / 100).toFixed(2)} 元`;
  if (price.total_cost) {
    txt += ` / 日常价 ${(Number(price.total_cost) / 100).toFixed(2)} 元`;
  }
  return txt;
}

/** 计算当前资源屏蔽状态：手动优先，抢单窗口自动兜底开启。 */
export function resolveBlockState(config = {}, task = {}) {
  const manual = Boolean(config.manualBlock);
  const auto = Boolean(task.autoBlock);
  if (manual) return { enabled: true, mode: "manual" };
  if (auto) return { enabled: true, mode: "auto" };
  return { enabled: false, mode: "off" };
}

/** 评估已预约任务与实际闹钟的一致性：防止 SW 重启或休眠后丢失唤醒。 */
export function evaluateArmedTask(task, alarm, nowMs = Date.now(), wakeLeadMs = 180_000) {
  if (!task || task.status !== "armed" || !task.targetMs) {
    return { action: "ignore" };
  }
  const targetMs = Number(task.targetMs);
  if (nowMs > targetMs + 60_000) {
    return { action: "expired", targetMs };
  }
  const expectedWakeMs = targetMs - wakeLeadMs;
  if (nowMs >= expectedWakeMs) {
    return { action: "launch_now", targetMs, expectedWakeMs };
  }
  if (!alarm || !alarm.scheduledTime) {
    return { action: "rearm", reason: "missing", expectedWakeMs };
  }
  if (Math.abs(Number(alarm.scheduledTime) - expectedWakeMs) > 10_000) {
    return { action: "rearm", reason: "drifted", expectedWakeMs };
  }
  return { action: "ok", expectedWakeMs, scheduledTime: Number(alarm.scheduledTime) };
}

/** 构造 MV3 declarativeNetRequest 屏蔽规则（方案一：image/media/font + 埋点域名）。 */
export function buildBlockingRules() {
  return [
    {
      id: DNR_RULE_ID,
      priority: 1,
      action: { type: "block" },
      condition: {
        initiatorDomains: ["cloud.tencent.com"],
        resourceTypes: [...BLOCKED_RESOURCE_TYPES],
      },
    },
    {
      id: DNR_TRACKER_RULE_ID,
      priority: 1,
      action: { type: "block" },
      condition: {
        initiatorDomains: ["cloud.tencent.com"],
        requestDomains: [...BLOCKED_TRACKER_DOMAINS],
      },
    },
  ];
}
