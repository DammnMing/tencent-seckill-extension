// 注入到活动页 MAIN world (document_start)：
// 1. 第一时间 hook fetch / XHR 捕获动态 x-csrf-token
// 2. 提供与 seckill.py 对齐的纯浏览器抢购内核（对时、场次发现、预检、连续令牌桶发车）
// 3. 通过 window.postMessage 与 ISOLATED world (content/overlay.js) 通信

(() => {
  "use strict";
  if (typeof window === "undefined") return;
  if (window.__tcSeckillInstalled) return;
  window.__tcSeckillInstalled = true;

  const ISO_SRC = "TC_SECKILL_ISO";
  const MAIN_SRC = "TC_SECKILL_MAIN";
  const API_BASE = "https://act-api.cloud.tencent.com";
  const DO_GOODS_URL = `${API_BASE}/dianshi/do-goods`;
  const CHECK_AVAILABLE_PATH = "/dianshi/check-available";
  const QUERY_SECKILL_PATH = "/dianshi/query-seckill-by-date";
  const QUERY_PRICE_PATH = "/dianshi/query-price";
  const GET_NOW_PATH = "/dianshi/get-now";
  const FACE_VERIFY_URL = "https://cloud.tencent.com/act/pro/face_authentication";
  const REGION_NAMES = { 4: "上海", 8: "北京", 1: "广州", 9: "新加坡", 999: "非法" };
  const CANDIDATE_ACTIVITY_IDS = [166111704417621, 164461404341040];
  const EXPECT_REAL_COST = 3800;

  const GOODS_PARAM = {
    BlueprintId: "LINUX_UNIX",
    area: 1,
    ddocUnionConnect: 0,
    goodsNum: 1,
    imageId: "lhbp-eqora508",
    scenario: "0",
    timeSpanUnit: "12m",
    zone: "",
    regionId: 8,
    type: "bundle_budget_mc_lg4_01",
  };

  const FLASH_SALE = {
    act_id: 1996855673581677,
    activity_id: 166111704417621,
    type: "lighthouse_v5",
    name: "轻量4核4G3M (38元/年)",
    goods_param: { ...GOODS_PARAM },
  };

  const CODE_OK = 0;
  const CODE_NOT_STARTED = 1101001;
  const CODE_ALREADY_BOUGHT = 1100106;
  const CODE_NO_QUALIFY = 1100107;
  const CODE_BAD_PARAM = 1100109;
  const CODE_RATE_LIMIT = 408;
  const CODE_BUSY = 1100205;
  const CODE_RATE_LIMIT_API = 1101408;
  const CODE_CONCURRENT = 1100110;
  const CODE_SOLD_OUT = 1100136;
  const CODE_FACE_VERIFY = 1100202;
  const CODE_NO_PERMISSION = 600026;
  const CODE_NOT_PAID = 1101411;

  const NO_RETRY_CODES = [
    CODE_ALREADY_BOUGHT,
    CODE_NO_QUALIFY,
    CODE_BAD_PARAM,
    CODE_SOLD_OUT,
    CODE_FACE_VERIFY,
    CODE_NO_PERMISSION,
  ];
  const QUEUE_CODES = new Set([
    CODE_NOT_STARTED,
    CODE_RATE_LIMIT,
    CODE_BUSY,
    CODE_CONCURRENT,
    CODE_RATE_LIMIT_API,
  ]);
  const CODE_DESC = {
    [CODE_OK]: "下单成功（已建单）",
    [CODE_NOT_STARTED]: "秒杀尚未开始（未到时间或本场已结束）",
    [CODE_ALREADY_BOUGHT]: "相同实名主体已产生付费，不满足新用户条件（换账号才行）",
    [CODE_NO_QUALIFY]: "账号不满足本活动参与条件",
    [CODE_BAD_PARAM]: "商品参数不对（商品的规格约束变了）",
    [CODE_RATE_LIMIT]: "访问频率限制（开抢瞬间大家都在抢），继续",
    [CODE_BUSY]: "系统繁忙（开抢瞬间排队），继续",
    [CODE_CONCURRENT]: "同账号有订单正在处理，继续",
    [CODE_SOLD_OUT]: "商品已售罄（本场名额已经没了）",
    [CODE_FACE_VERIFY]: "账号需要人脸核身校验，先去认证才能下单",
    [CODE_NO_PERMISSION]: "账号没有创建实例的权限（子账号未授权 / 未实名 / 欠费）",
    [CODE_NOT_PAID]: "有同款未支付订单占着限购配额，先去控制台看订单",
    [-1]: "请求没发出去（网络断了或页面上下文异常）",
    [-2]: "请求超时被主动放弃（释放槽位后继续发）",
    [CODE_RATE_LIMIT_API]: "接口层限流（原话同 1100205），继续",
  };

  // ---------- 1. CSRF Hook（兼容 Headers / 数组 / 普通对象）----------
  window.__latestCsrf = window.__latestCsrf || null;
  window.__csrfHits = window.__csrfHits || 0;

  function pickCsrfHeader(h) {
    if (!h) return null;
    try {
      if (typeof h.get === "function") {
        const v = h.get("x-csrf-token");
        if (v) return String(v);
      }
    } catch (_) {}
    try {
      if (Array.isArray(h)) {
        for (let i = 0; i < h.length; i++) {
          const kv = h[i];
          if (kv && String(kv[0]).toLowerCase() === "x-csrf-token" && kv[1]) {
            return String(kv[1]);
          }
        }
        return null;
      }
      if (typeof h === "object") {
        for (const k in h) {
          if (String(k).toLowerCase() === "x-csrf-token" && h[k]) {
            return String(h[k]);
          }
        }
      }
    } catch (_) {}
    return null;
  }

  function installCsrfHooks() {
    if (typeof window.fetch === "function" && !window.__tcFetchHooked) {
      window.__tcFetchHooked = true;
      const origFetch = window.fetch;
      window.fetch = function () {
        try {
          const init = arguments[1];
          const v = pickCsrfHeader(init && init.headers);
          if (v) {
            window.__latestCsrf = v;
            window.__csrfHits++;
          }
        } catch (_) {}
        return origFetch.apply(this, arguments);
      };
    }
    if (typeof XMLHttpRequest !== "undefined" && !window.__tcXhrHooked) {
      window.__tcXhrHooked = true;
      const origSet = XMLHttpRequest.prototype.setRequestHeader;
      XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
        try {
          if (String(k).toLowerCase() === "x-csrf-token" && v) {
            window.__latestCsrf = String(v);
            window.__csrfHits++;
          }
        } catch (_) {}
        return origSet.apply(this, arguments);
      };
    }
  }
  installCsrfHooks();

  function csrfFromCookie() {
    try {
      const cs = (document.cookie || "").split(";");
      let skey = null;
      for (const part of cs) {
        const idx = part.indexOf("=");
        if (idx < 0) continue;
        const k = part.slice(0, idx).trim();
        if (k === "skey" || k === "p_skey") {
          skey = part.slice(idx + 1).trim();
          if (skey) break;
        }
      }
      if (!skey) return null;
      let e = 5381;
      for (let i = 0; i < skey.length; i++) e += (e << 5) + skey.charCodeAt(i);
      return String(2147483647 & e);
    } catch (_) {
      return null;
    }
  }

  function ensureCsrf(force = false) {
    if (force) {
      const calc = csrfFromCookie();
      if (calc) {
        window.__latestCsrf = calc;
        return calc;
      }
      return window.__latestCsrf || null;
    }
    if (window.__latestCsrf) return window.__latestCsrf;
    const calc = csrfFromCookie();
    if (calc) {
      window.__latestCsrf = calc;
      return calc;
    }
    return null;
  }

  // ---------- 2. 辅助工具 ----------
  const perfNow = () =>
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();

  const sleep = (ms) => new Promise((res) => setTimeout(res, Math.max(0, ms)));

  function median(xs) {
    const vals = (xs || [])
      .filter((x) => x !== null && x !== undefined && !Number.isNaN(Number(x)))
      .map(Number)
      .sort((a, b) => a - b);
    if (!vals.length) return null;
    const mid = Math.floor(vals.length / 2);
    return vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
  }

  function calcPreFire(rttMs) {
    const oneWay = !rttMs ? 250 : Number(rttMs) / 2;
    return Math.min(900, Math.max(100, oneWay * 2.0));
  }

  function calcCap(capNow, rttMed, prev, capMax, capSafe) {
    const floor = 8;
    const maxC = Math.trunc(capMax);
    const cur = Math.max(floor, Math.min(maxC, Math.trunc(capNow)));
    if (!rttMed) return [cur, "keep"];
    if (!prev) {
      if (cur >= maxC) return [cur, "hold"];
      return [Math.min(maxC, Math.max(cur + 1, Math.trunc(cur * 1.5))), "probe"];
    }
    const prevCap = Math.max(1, Number(prev[0]));
    const prevRtt = Math.max(1, Number(prev[1] || rttMed));
    const curRtt = Math.max(1, Number(rttMed));
    if (prevCap >= cur) return [cur, "hold"];
    const gain = (cur / curRtt) / (prevCap / prevRtt);
    if (gain >= 1.1) {
      if (cur >= maxC) return [maxC, "hold"];
      return [Math.min(maxC, Math.max(cur + 1, Math.trunc(cur * 1.5))), "up"];
    }
    const safe = capSafe ? Math.max(floor, Math.min(maxC, Math.trunc(capSafe))) : floor;
    return [Math.max(floor, Math.min(Math.trunc(prevCap), safe)), "saturated"];
  }

  function regionName(rid) {
    const n = Number(rid);
    return REGION_NAMES[n] || String(rid);
  }

  function qualifyBlocked(v) {
    if (v === null || v === undefined) return false;
    if (typeof v === "boolean") return !v;
    const n = Number(v);
    return !Number.isNaN(n) && Math.trunc(n) === 0;
  }

  function emit(kind, payload) {
    try {
      window.postMessage({ source: MAIN_SRC, kind, ...payload }, window.location.origin || "*");
    } catch (_) {}
  }

  async function apiPost(path, body) {
    ensureCsrf(false);
    const doOnce = async () => {
      try {
        const r = await fetch(API_BASE + path, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-csrf-token": window.__latestCsrf || "",
          },
          credentials: "include",
          body: JSON.stringify(body),
        });
        return await r.json();
      } catch (e) {
        return { code: -1, msg: String((e && e.message) || e) };
      }
    };
    const r1 = await doOnce();
    if (r1 && String(r1.code || "").toUpperCase().includes("CSRF")) {
      await sleep(300);
      ensureCsrf(true);
      const r2 = await doOnce();
      if (!String((r2 && r2.code) || "").toUpperCase().includes("CSRF")) return r2;
    }
    return r1;
  }

  // ---------- 3. 对时、发现、预检 ----------
  async function syncTime(samplesCount = 7) {
    ensureCsrf(false);
    const samples = [];
    for (let i = 0; i < samplesCount; i++) {
      const p0 = perfNow();
      const t0 = Date.now();
      try {
        const r = await fetch(API_BASE + GET_NOW_PATH, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-csrf-token": window.__latestCsrf || "",
          },
          credentials: "include",
          body: "{}",
        });
        const d = await r.json();
        const rtt = perfNow() - p0;
        if (d && d.code === 0 && typeof d.data === "number" && d.data > 0) {
          samples.push([rtt, d.data - (t0 + rtt / 2)]);
        }
      } catch (_) {}
      if (i < samplesCount - 1) await sleep(50);
    }
    if (samples.length) {
      const bestRtt = Math.min(...samples.map((s) => s[0]));
      const near = samples.filter((s) => s[0] <= bestRtt + 20).map((s) => s[1]).sort((a, b) => a - b);
      const offsetMs = Math.trunc(near[Math.floor(near.length / 2)]);
      const allOff = samples.map((s) => s[1]);
      const spread = Math.trunc(Math.max(...allOff) - Math.min(...allOff));
      return { ok: true, offsetMs, bestRtt: Math.round(bestRtt), count: samples.length, spread, method: "get-now" };
    }
    // 兜底：响应头 Date（秒精度）
    try {
      const r = await fetch(`${API_BASE}/user/get-vip-info`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-csrf-token": window.__latestCsrf || "" },
        credentials: "include",
        body: "{}",
      });
      const dateStr = r.headers.get("date");
      if (dateStr) {
        const srv = Date.parse(dateStr);
        if (!Number.isNaN(srv)) {
          return { ok: true, offsetMs: srv - Date.now(), bestRtt: null, count: 1, spread: 0, method: "date-header" };
        }
      }
    } catch (_) {}
    return { ok: false, offsetMs: 0, bestRtt: null, count: 0, spread: 0, method: "fallback-0" };
  }

  function discoverActivityIdFromDom() {
    try {
      const html = document.documentElement ? document.documentElement.innerHTML : "";
      let m = html.match(/"big_activity_id"\s*:\s*"?(\d{12,20})"?/);
      if (m) return Number(m[1]);
      m = html.match(/"activity_id"\s*:\s*(\d{12,20})/);
      return m ? Number(m[1]) : 0;
    } catch (_) {
      return 0;
    }
  }

  async function fetchPrice(activityId, actId, type, regionId) {
    const r = await apiPost(QUERY_PRICE_PATH, {
      activity_id: Number(activityId),
      goods: [
        {
          act_id: Number(actId),
          type: type || "lighthouse_v5",
          goods_param: { ...GOODS_PARAM, regionId: Number(regionId || 8) },
        },
      ],
      preview: 0,
    });
    if (!r || r.code !== CODE_OK) return null;
    for (const item of r.data || []) {
      if (Number(item.act_id || 0) === Number(actId)) return item;
    }
    return null;
  }

  function rankCandidate(sale, price) {
    const byType = (sale.product_name || "") === "lighthouse_v5";
    const byName = String(sale.goods_name || "").includes("轻量");
    const byPrice = Boolean(price) && price.real_cost === EXPECT_REAL_COST;
    if (byType && byPrice) return 0;
    if (byType) return 1;
    if (byPrice && byName) return 2;
    if (byPrice) return 3;
    if (byName) return 4;
    return 9;
  }

  async function discoverFlashSale(regionId = 8) {
    const candidates = [];
    const domAid = discoverActivityIdFromDom();
    if (domAid) candidates.push(domAid);
    for (const a of CANDIDATE_ACTIVITY_IDS) {
      if (!candidates.includes(a)) candidates.push(a);
    }
    const nowSec = Date.now() / 1000;
    for (const act of candidates) {
      const r = await apiPost(QUERY_SECKILL_PATH, {
        activity_id: act,
        preview: 0,
        seckill_type: "block",
        goods_type: "goods",
        days: 7,
      });
      if (!r || r.code !== CODE_OK) continue;
      const flashResult = (r.data && r.data.flashResult) || {};
      const upcoming = [];
      const past = [];
      for (const [dateStr, dayList] of Object.entries(flashResult)) {
        for (const s of dayList || []) {
          const startTs = Date.parse(`${dateStr}T${s.start_time}+08:00`) / 1000;
          if (Number.isNaN(startTs)) continue;
          (startTs > nowSec ? upcoming : past).push({ dateStr, s, startTs });
        }
      }
      upcoming.sort((a, b) => a.startTs - b.startTs);
      past.sort((a, b) => a.startTs - b.startTs);
      const picked = upcoming.slice(0, 1).length ? upcoming.slice(0, 1) : past.slice(-1);
      for (const { dateStr, s, startTs } of picked) {
        const sales = (s.sales || []).filter((x) => x && x.act_id !== null && x.act_id !== undefined);
        if (!sales.length) continue;
        const lh = sales.filter((x) => (x.product_name || "") === "lighthouse_v5");
        const targets = lh.length ? lh : sales;
        const cands = await Promise.all(
          targets.map(async (sale) => {
            const typ = sale.product_name || "lighthouse_v5";
            const goods = {
              act_id: Number(sale.act_id),
              activity_id: Number(act),
              type: typ,
              name: "轻量4核4G3M (38元/年)",
              goods_param: { ...GOODS_PARAM, regionId: Number(regionId || 8) },
            };
            const price = await fetchPrice(act, goods.act_id, goods.type, regionId);
            return { rank: rankCandidate(sale, price), goods, price };
          })
        );
        cands.sort((a, b) => a.rank - b.rank);
        const best = cands[0];
        best.goods.price = best.price;
        best.goods.rank = best.rank;
        return {
          goods: best.goods,
          session: {
            id: s.id,
            start: `${dateStr} ${s.start_time}`,
            end: `${dateStr} ${s.end_time}`,
            started: startTs <= nowSec,
          },
          fallback: false,
        };
      }
    }
    const fallback = {
      ...FLASH_SALE,
      goods_param: { ...FLASH_SALE.goods_param, regionId: Number(regionId || 8) },
    };
    fallback.price = await fetchPrice(fallback.activity_id, fallback.act_id, fallback.type, regionId);
    return { goods: fallback, session: null, fallback: true };
  }

  async function checkQualify(goods, regions) {
    const rids = (regions && regions.length ? regions : [goods.goods_param.regionId || 8]).map(Number);
    const r = await apiPost(CHECK_AVAILABLE_PATH, {
      activity_id: Number(goods.activity_id),
      goods: [{ act_id: Number(goods.act_id), region_id: rids }],
      preview: 0,
    });
    if (!r || typeof r !== "object") return { ok: false, error: "返回不是 JSON" };
    if (String(r.code || "").toUpperCase().includes("CSRF")) return { ok: false, error: "CSRF 未对齐" };
    if (r.code !== 0 && r.code !== CODE_OK && r.code !== null && r.code !== undefined) {
      return { ok: false, error: `code=${r.code} ${String(r.msg || "").slice(0, 60)}` };
    }
    const g = Array.isArray(r.data) ? r.data[0] : null;
    if (!g || typeof g !== "object") return { ok: false, error: "data 不是预期结构" };
    const quota = {};
    if (g.quota && typeof g.quota === "object") {
      for (const [rid, skus] of Object.entries(g.quota)) {
        let n = 0;
        if (skus && typeof skus === "object") {
          for (const info of Object.values(skus)) {
            if (info && typeof info === "object" && "available" in info) {
              const v = Number(info.available);
              if (!Number.isNaN(v)) n += v;
            }
          }
        }
        quota[rid] = n;
      }
    }
    return {
      ok: true,
      user_available: g.user_available,
      idcard_available: g.idcard_available,
      total_num: g.total_num,
      quota,
      blocked: qualifyBlocked(g.user_available) || qualifyBlocked(g.idcard_available),
    };
  }

  async function warmup(goods) {
    ensureCsrf(false);
    try {
      const r = await fetch(DO_GOODS_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": window.__latestCsrf || "",
        },
        credentials: "include",
        body: JSON.stringify({
          activity_id: Number(goods.activity_id),
          goods: [{ act_id: Number(goods.act_id), type: goods.type, goods_param: goods.goods_param || {} }],
          agent_channel: { fromChannel: "", fromSales: "", fromUrl: "", isAgentClient: false },
          preview: 1,
        }),
      });
      return await r.json();
    } catch (e) {
      return { code: -1, msg: String((e && e.message) || e) };
    }
  }

  function createSafeTicker() {
    let worker = null;
    let cbMap = new Map();
    let seq = 0;
    try {
      if (typeof Worker === "function" && typeof Blob === "function" && typeof URL !== "undefined" && URL.createObjectURL) {
        const src = `
          const timers = new Map();
          self.onmessage = (e) => {
            const { cmd, id, ms } = e.data || {};
            if (cmd === 'set') {
              const t = setTimeout(() => { timers.delete(id); self.postMessage({ id }); }, Math.max(0, ms || 0));
              timers.set(id, t);
            } else if (cmd === 'clear') {
              const t = timers.get(id);
              if (t !== undefined) { clearTimeout(t); timers.delete(id); }
            }
          };
        `;
        const blobUrl = URL.createObjectURL(new Blob([src], { type: "application/javascript" }));
        worker = new Worker(blobUrl);
        worker.onmessage = (e) => {
          const id = e.data && e.data.id;
          const fn = cbMap.get(id);
          if (fn) {
            cbMap.delete(id);
            fn();
          }
        };
        worker.onerror = () => {
          worker = null;
        };
      }
    } catch (_) {
      worker = null;
    }

    return {
      isWorker: () => Boolean(worker),
      after(fn, ms) {
        if (worker) {
          const id = ++seq;
          cbMap.set(id, fn);
          worker.postMessage({ cmd: "set", id, ms });
          return { w: true, id };
        }
        return { w: false, id: setTimeout(fn, Math.max(0, ms || 0)) };
      },
      clear(handle) {
        if (!handle) return;
        if (handle.w && worker) {
          cbMap.delete(handle.id);
          try {
            worker.postMessage({ cmd: "clear", id: handle.id });
          } catch (_) {}
        } else if (!handle.w) {
          clearTimeout(handle.id);
        }
      },
      dispose() {
        cbMap.clear();
        if (worker) {
          try {
            worker.terminate();
          } catch (_) {}
          worker = null;
        }
      },
    };
  }

  // ---------- 4. 核心抢购引擎（连续浮点令牌桶 + Web Worker 防降频发车 + 地域防抖）----------
  function createFireEngine() {
    let st = null;
    let pumpTimer = null;
    let monitorTimer = null;
    let ticker = null;
    let activeRun = false;

    function ensureTicker() {
      if (!ticker) ticker = createSafeTicker();
      return ticker;
    }

    function makeRegion() {
      return { sent: 0, done: 0, last: null, sold: false, sold_hits: 0, sold_at: null, codes: {} };
    }

    function stopTimers() {
      if (ticker) {
        if (pumpTimer !== null) {
          ticker.clear(pumpTimer);
          pumpTimer = null;
        }
        if (monitorTimer !== null) {
          ticker.clear(monitorTimer);
          monitorTimer = null;
        }
        ticker.dispose();
        ticker = null;
      } else {
        if (pumpTimer !== null) {
          clearTimeout(pumpTimer);
          pumpTimer = null;
        }
        if (monitorTimer !== null) {
          clearTimeout(monitorTimer);
          monitorTimer = null;
        }
      }
    }

    function newState(rids) {
      const regions = {};
      for (const rid of rids) regions[rid] = makeRegion();
      return {
        inflight: 0,
        fired: 0,
        done: 0,
        codes: {},
        msgs: {},
        hit: null,
        fatal: null,
        stopped: false,
        last: null,
        rtt: null,
        regions,
        ptr: 0,
        dts: [],
        probeDts: [],
        tokens: 0,
        lastRefill: null,
        wasRamped: false,
        cfg: null,
      };
    }

    function refillTokens(nowMs, rateMs, maxBurst) {
      if (!(rateMs > 0)) {
        st.tokens = 1e9;
        st.lastRefill = nowMs;
        return;
      }
      if (st.lastRefill === null) {
        st.lastRefill = nowMs;
        st.tokens = maxBurst;
        return;
      }
      const elapsed = Math.max(0, nowMs - st.lastRefill);
      if (elapsed > 0) {
        st.tokens = Math.min(maxBurst, st.tokens + elapsed / rateMs);
        st.lastRefill = nowMs;
      }
    }

    function pickRegion(rids) {
      const alive = rids.filter((rid) => st.regions[rid] && !st.regions[rid].sold);
      if (!alive.length) return null;
      const rid = alive[st.ptr % alive.length];
      st.ptr++;
      return rid;
    }

    function step(params) {
      const rids = params.regions && params.regions.length
        ? params.regions.slice()
        : [params.goods_param.regionId];
      if (!st || params.reset) {
        stopTimers();
        st = newState(rids);
      } else {
        for (const rid of rids) {
          if (!st.regions[rid]) st.regions[rid] = makeRegion();
        }
      }
      if (params.stop) {
        st.stopped = true;
        if (pumpTimer !== null) {
          if (ticker) ticker.clear(pumpTimer);
          else clearTimeout(pumpTimer);
          pumpTimer = null;
        }
      }
      if (params.reset_rtt) st.dts = [];

      st.cfg = Object.assign({}, params, { regions: rids });
      const isRamped = params.ramped !== false;
      const rateMs = Number(params.rate_ms || 0);
      const maxBurst = Math.max(1, Number(params.burst || 1));
      const nowMs = perfNow();

      if (isRamped && !st.wasRamped) {
        st.wasRamped = true;
        st.lastRefill = nowMs;
        st.tokens = rateMs > 0 ? maxBurst : 1e9;
      } else if (!isRamped) {
        st.wasRamped = false;
      }

      if (!params.poll_only && !params.stop) {
        dispatchBatch(st.cfg, Number(params.batch || params.cap || 1));
      }
      return snapshot(rids);
    }

    function dispatchBatch(cfg, limitBatch) {
      if (!st || st.stopped || st.hit || st.fatal) return;
      const curRateMs = Number(cfg.rate_ms || 0);
      const curBurst = Math.max(1, Number(cfg.burst || 1));
      const curCap = Number(cfg.cap || 1);
      const soldConfirm = Math.max(1, Number(cfg.sold_confirm || 3));
      const noretry = cfg.noretry || [];
      refillTokens(perfNow(), curRateMs, curBurst);

      let n = 0;
      const batchMax = limitBatch !== undefined ? limitBatch : Number(cfg.batch || curCap);
      while (
        n < batchMax &&
        st.tokens >= 1 &&
        st.inflight < curCap &&
        !st.stopped &&
        !st.hit &&
        !st.fatal
      ) {
        const rid = pickRegion(cfg.regions);
        if (rid === null) {
          if (st.inflight === 0 && !st.fatal) st.fatal = cfg.sold_code;
          break;
        }
        const gp = Object.assign({}, cfg.goods_param, { regionId: rid });
        const previewVal = cfg.dryRun ? 1 : cfg.preview;
        const isProbe = cfg.dryRun ? false : (previewVal === 1);
        const body = JSON.stringify({
          activity_id: cfg.activity_id,
          goods: [{ act_id: cfg.act_id, type: cfg.type, goods_param: gp }],
          agent_channel: { fromChannel: "", fromSales: "", fromUrl: "", isAgentClient: false },
          preview: previewVal,
        });

        st.inflight++;
        st.fired++;
        n++;
        if (curRateMs > 0) st.tokens -= 1;
        st.regions[rid].sent++;
        const t0 = perfNow();
        const ctl = new AbortController();
        const tmo = setTimeout(() => {
          try {
            ctl.abort();
          } catch (_) {}
        }, cfg.timeout_ms || 2000);

        fetch(cfg.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-csrf-token": window.__latestCsrf || "",
          },
          credentials: "include",
          body,
          signal: ctl.signal,
        })
          .then((r) => r.json())
          .then((d) => {
            clearTimeout(tmo);
            st.inflight--;
            st.done++;
            const dt = Math.max(0, perfNow() - t0);
            const c = d && d.code !== undefined && d.code !== null ? d.code : -1;
            const isFastErr = c === 408 || c === 1101408 || c === -1 || c === -2;

            if (!isFastErr && (st.rtt === null || dt < st.rtt)) st.rtt = dt;
            if (isProbe && !isFastErr) {
              st.probeDts.push(dt);
              if (st.probeDts.length > 20) st.probeDts.shift();
            }
            if (!isProbe) {
              st.dts.push(dt);
              if (st.dts.length > (cfg.rtt_n || 20)) st.dts.shift();
            }

            st.last = c;
            st.codes[c] = (st.codes[c] || 0) + 1;
            if (d && d.msg) st.msgs[c] = String(d.msg).slice(0, 400);

            const rs = st.regions[rid];
            if (rs) {
              rs.done++;
              rs.last = c;
              rs.codes[c] = (rs.codes[c] || 0) + 1;
              if (!isProbe) {
                if (c === cfg.sold_code) {
                  rs.sold_hits = (rs.sold_hits || 0) + 1;
                  if (!rs.sold_at) rs.sold_at = Date.now();
                  if (rs.sold_hits >= soldConfirm) rs.sold = true;
                } else if (!isFastErr) {
                  rs.sold_hits = 0;
                }
              }
            }

            if (!isProbe && !cfg.dryRun && c === cfg.ok && !st.hit) st.hit = d;
            if (!isProbe && !cfg.dryRun && noretry.indexOf(c) >= 0 && !st.fatal) st.fatal = c;
            if (isProbe && noretry.indexOf(c) >= 0 && !st.fatal && c !== cfg.sold_code) {
              st.fatal = c;
            }
            if (!isProbe && !cfg.dryRun && !st.hit && !st.fatal && st.inflight === 0 && pickRegion(cfg.regions) === null) {
              st.fatal = cfg.sold_code;
            }
          })
          .catch((e) => {
            clearTimeout(tmo);
            st.inflight--;
            st.done++;
            const aborted = !!(
              e && (e.name === "AbortError" || String(e).toLowerCase().includes("abort"))
            );
            const code = aborted ? -2 : -1;
            st.last = code;
            st.codes[code] = (st.codes[code] || 0) + 1;
            if (!st.msgs[code]) {
              st.msgs[code] = aborted
                ? "请求超时被放弃（释放槽位后继续发）"
                : String((e && e.message) || e).slice(0, 60);
            }
            const rs = st.regions[rid];
            if (rs) {
              rs.done++;
              rs.last = code;
              rs.codes[code] = (rs.codes[code] || 0) + 1;
            }
          });
      }

      if (!st.hit && !st.fatal && st.inflight === 0 && pickRegion(cfg.regions) === null) {
        st.fatal = cfg.sold_code;
      }
    }

    function snapshot(rids) {
      if (!st) return null;
      const regionsCopy = {};
      for (const [k, v] of Object.entries(st.regions)) {
        regionsCopy[k] = {
          sent: v.sent,
          done: v.done,
          last: v.last,
          sold: v.sold,
          sold_hits: v.sold_hits,
          sold_at: v.sold_at,
          codes: { ...v.codes },
        };
      }
      return {
        fired: st.fired,
        inflight: st.inflight,
        done: st.done,
        codes: { ...st.codes },
        msgs: { ...st.msgs },
        hit: st.hit,
        fatal: st.fatal,
        last: st.last,
        rtt: st.rtt,
        dts: st.dts.slice(),
        probe_dts: st.probeDts.slice(),
        regions: regionsCopy,
        region_count: rids.length,
        sold_count: rids.filter((r) => st.regions[r] && st.regions[r].sold).length,
      };
    }

    function startPump() {
      if (pumpTimer !== null || !st || st.stopped || st.hit || st.fatal) return;
      const tk = ensureTicker();
      const tick = () => {
        pumpTimer = null;
        if (!st || !st.cfg || st.stopped || st.hit || st.fatal) return;
        dispatchBatch(st.cfg, Number(st.cfg.batch || st.cfg.cap || 1));
        if (st.stopped || st.hit || st.fatal) return;
        const rMs = Number(st.cfg.rate_ms || 0);
        let delay = 5;
        if (rMs > 0 && st.tokens < 1) {
          delay = Math.max(1, Math.ceil((1 - st.tokens) * rMs));
        }
        pumpTimer = tk.after(tick, delay);
      };
      pumpTimer = tk.after(tick, 1);
    }

    function stopRun() {
      activeRun = false;
      stopTimers();
      if (st) st.stopped = true;
    }

    async function runPurchase(opts) {
      stopRun();
      activeRun = true;

      const {
        goods,
        regions,
        profile,
        openInSec,
        netRttMs = null,
        dryRun = false,
        onLog = (m) => emit("LOG", { msg: m }),
        onProgress = (p) => emit("PROGRESS", p),
        onDone = (res) => emit("DONE", res),
      } = opts;

      const prof = profile || {};
      const pollMs = Number(prof.poll_ms || 25);
      const timeoutMs = Number(prof.timeout_ms || 2000);
      const rateMs = dryRun ? 200 : Number(prof.rate_ms || 25);
      const burst = dryRun ? 1 : Math.max(1, Number(prof.burst || 3));
      const durationMs = (dryRun ? 2 : Number(prof.duration || 10)) * 1000;
      const capMax = dryRun ? 5 : Math.max(8, Math.min(64, Number(prof.cap_max || 64)));
      let capBase = dryRun ? 5 : Math.max(8, Math.min(capMax, Number(prof.cap_start || 30)));
      let capNow = capBase;
      const capUsedStart = capBase;
      let capPeak = capBase;
      const useRegions = regions && regions.length ? regions.slice() : [goods.goods_param.regionId || 8];

      if (!ensureCsrf(false)) {
        onLog("!! 未捕获到 CSRF token，请求可能被判 CSRF-ERROR");
      }

      const startPerf = perfNow();
      const openAt = openInSec === null || openInSec === undefined ? null : startPerf + openInSec * 1000;
      let ramped = openAt === null || openInSec <= 0;
      let preFire = 900;
      let rampAt = openAt === null ? null : openAt - preFire;
      let runEnd = ramped ? Math.max(startPerf, openAt || startPerf) + durationMs : null;

      let rttBase = null;
      let adaptPrev = null;
      let adaptSaturated = false;
      let adaptGap = 250;
      let adaptAt = startPerf + adaptGap;
      let adaptTsPrev = null;
      let doneAdaptPrev = 0;
      let lastAdaptLog = null;
      let slowWarned = false;
      let nextProgressLog = startPerf + 2000;
      let lastDone = 0;
      let lastRl = 0;
      let rlLogAt = 0;
      const seenCodes = new Set();

      const params = {
        url: DO_GOODS_URL,
        activity_id: Number(goods.activity_id),
        act_id: Number(goods.act_id),
        type: goods.type,
        goods_param: goods.goods_param || {},
        regions: useRegions,
        sold_code: CODE_SOLD_OUT,
        sold_confirm: 3,
        ok: CODE_OK,
        rtt_n: 20,
        reset_rtt: false,
        noretry: NO_RETRY_CODES.filter((c) => c !== CODE_SOLD_OUT),
        timeout_ms: timeoutMs,
        rate_ms: ramped ? rateMs : 0,
        burst,
        dryRun: Boolean(dryRun),
        preview: dryRun ? 1 : (ramped ? 0 : 1),
        ramped,
        cap: ramped ? capNow : Math.min(5, capNow),
        batch: ramped ? capNow : 1,
        poll_only: false,
        reset: true,
        stop: false,
      };

      const hasNetRtt = typeof netRttMs === "number" && Number.isFinite(netRttMs) && netRttMs > 0;
      if (hasNetRtt && netRttMs > 400) {
        slowWarned = true;
        onLog(`!! 对表实测网络往返 ${Math.round(netRttMs)}ms 偏慢，建议排查代理/线路`);
      }

      const tk = ensureTicker();
      const isHidden = typeof document !== "undefined" && Boolean(document.hidden);
      onLog(
        `计时器模式：${tk.isWorker() ? "独立后台线程(防降频)" : "普通定时器"} · 页面${isHidden ? "在后台(建议切到前台)" : "在前台"}`
      );
      if (!ramped) {
        onLog(
          `距开窗 ${openInSec.toFixed(1)}s，先每 200ms 一条只读探针（preview=1）保持连接` +
            (hasNetRtt ? `（提前量按对表网络往返 ${Math.round(netRttMs)}ms 计算）` : "")
        );
      }
      onLog(
        `${dryRun ? "【演练】" : ""}开始抢购：${useRegions.length > 1 ? `轮动 ${useRegions.map(regionName).join("/")}` : regionName(useRegions[0])}，` +
          `在途 ${capBase}→${capMax}，限速 ${Math.floor(1000 / rateMs)} 条/秒（首发 ${burst}），持续 ${durationMs / 1000}s` +
          `${dryRun ? "（强制 preview=1，不下单）" : ""}`
      );

      let snap = step(params);
      params.reset = false;
      if (ramped) {
        params.poll_only = true;
        startPump();
      }

      let success = false;
      let lastCode = null;

      await new Promise((resolve) => {
        const loop = () => {
          if (!activeRun || !st) return resolve();
          const now = perfNow();

          const tk = ensureTicker();
      const isHidden = typeof document !== "undefined" && Boolean(document.hidden);
      onLog(
        `计时器模式：${tk.isWorker() ? "独立后台线程(防降频)" : "普通定时器"} · 页面${isHidden ? "在后台(建议切到前台)" : "在前台"}`
      );
      if (!ramped) {
            const pDts = snap.probe_dts || [];
            const probeRtt = pDts.length ? median(pDts) : snap.rtt;
            const rttForTiming = hasNetRtt ? netRttMs : probeRtt;
            if (rttForTiming) rttBase = rttForTiming;
            preFire = calcPreFire(rttForTiming);
            rampAt = openAt - preFire;
            if (!hasNetRtt && probeRtt && probeRtt > 400 && !slowWarned) {
              slowWarned = true;
              onLog(`!! 实测往返 ${Math.round(probeRtt)}ms 偏慢，建议排查代理/线路`);
            }
            if (now >= rampAt) {
              ramped = true;
              runEnd = Math.max(now, openAt || now) + durationMs;
              adaptTsPrev = now;
              adaptAt = now + adaptGap;
              Object.assign(params, {
                ramped: true,
                preview: dryRun ? 1 : 0,
                rate_ms: rateMs,
                burst,
                cap: capNow,
                batch: capNow,
                poll_only: false,
              });
              snap = step(params);
              params.poll_only = true;
              startPump();
              const left = Math.round(openAt - now);
              const rttSrc = hasNetRtt ? "网络往返" : "探针往返";
              onLog(
                `开窗前 ${Math.round(preFire)}ms 铺开（限速 ${Math.floor(1000 / rateMs)}/s，首发 ${burst}，` +
                  `${rttSrc} ${rttForTiming ? Math.round(rttForTiming) + "ms" : "未知"}，距开窗 ${left}ms）`
              );
            } else {
              Object.assign(params, {
                ramped: false,
                preview: 1,
                rate_ms: 0,
                cap: Math.min(5, capNow),
                batch: 1,
                poll_only: false,
              });
              snap = step(params);
            }
          } else {
            params.poll_only = true;
            snap = step(params);
            params.reset_rtt = false;
          }

          // 新增返回码日志
          let badStringCode = null;
          for (const key of Object.keys(snap.codes || {})) {
            const num = Number(key);
            const code = Number.isNaN(num) || key === "" ? key : num;
            if (code === CODE_OK || seenCodes.has(code)) continue;
            seenCodes.add(code);
            if (typeof code === "string" && code !== "undefined" && code !== "null") {
              badStringCode = code;
              onLog(`返回 ${code}: 登录态可能失效 | ${(snap.msgs && snap.msgs[key]) || ""}`);
            } else {
              onLog(
                `返回 ${code}: ${CODE_DESC[code] || "未识别返回码"} | ${(snap.msgs && snap.msgs[key]) || ""}`
              );
            }
          }
          if (snap.last !== null && snap.last !== undefined) lastCode = snap.last;

          if (snap.hit) {
            success = true;
            const deal = (snap.hit.data && typeof snap.hit.data === "object") ? snap.hit.data : {};
            onLog(`下单成功！订单号: ${(deal.deal_names && deal.deal_names[0]) || "?"}`);
            return resolve();
          }

          if (snap.fatal !== null && snap.fatal !== undefined) {
            lastCode = snap.fatal;
            if (snap.fatal === CODE_SOLD_OUT) {
              const deltaMs = openAt ? Math.round(now - openAt) : null;
              onLog(
                `所有地域已售罄（${snap.sold_count}/${snap.region_count}），停止` +
                  (deltaMs !== null ? `（距开窗 ${deltaMs >= 0 ? "+" : ""}${deltaMs}ms）` : "")
              );
            } else if (snap.fatal === CODE_FACE_VERIFY) {
              onLog(`★ 账号需要人脸核身校验，请前往: ${FACE_VERIFY_URL}`);
            } else {
              onLog(`命中致命码 ${snap.fatal}: ${CODE_DESC[snap.fatal] || "停止本场"}`);
            }
            return resolve();
          }

          if (badStringCode) {
            lastCode = badStringCode;
            onLog("检测到登录态异常码，本场停止，请重新登录。");
            return resolve();
          }

          if (now >= nextProgressLog) {
            nextProgressLog = now + 2000;
            const elapsedSec = Math.max(0.001, (now - startPerf) / 1000);
            onLog(
              `已发 ${snap.fired} 条（${Math.round(snap.fired / elapsedSec)}/s），在途上限 ${capNow}，等待 ${snap.inflight}`
            );
          }

          // 自适应并发（仅在 cap 实际受限时触发）
          if (ramped && now >= adaptAt) {
            const rttMed = median(snap.dts || []);
            if (!rttBase && snap.dts && snap.dts.length) rttBase = Math.min(...snap.dts);
            if (rttMed || rttBase) {
              adaptGap = Math.max(250, Number(rttMed || rttBase) * 1.5);
            }
            const enough = Math.min(20, Math.max(3, Math.floor(capNow / 2)));
            if ((snap.dts || []).length < enough) {
              adaptAt = now + 100;
            } else {
              adaptAt = now + adaptGap;
              const realRate = adaptTsPrev && now > adaptTsPrev
                ? ((snap.done - doneAdaptPrev) / (now - adaptTsPrev)) * 1000
                : null;
              doneAdaptPrev = snap.done;
              adaptTsPrev = now;
              const capBinding = snap.inflight >= Math.max(1, Math.floor(capNow * 0.8));
              if (!adaptSaturated && capBinding) {
                const [newCap, action] = calcCap(capBase, rttMed, adaptPrev, capMax, capUsedStart);
                if (action === "probe" || action === "up") {
                  adaptPrev = [capBase, rttMed];
                  capBase = newCap;
                  capPeak = Math.max(capPeak, capBase);
                  capNow = capBase;
                  params.cap = capNow;
                  params.batch = capNow;
                  params.reset_rtt = true;
                  if (action !== lastAdaptLog) {
                    lastAdaptLog = action;
                    onLog(
                      `在途加到 ${capNow}（往返 ${Math.round(rttMed)}ms` +
                        (realRate !== null ? `，完成 ${Math.round(realRate)}/s` : "") + "）"
                    );
                  }
                } else if (action === "saturated") {
                  adaptSaturated = true;
                  if (snap.inflight <= newCap) {
                    capBase = newCap;
                    capNow = capBase;
                    params.cap = capNow;
                    params.batch = capNow;
                    params.reset_rtt = true;
                    onLog(`在途退回 ${capNow}（往返 ${Math.round(rttMed)}ms，已饱和）`);
                  } else {
                    onLog(`在途暂不退回 ${newCap}（当前仍有 ${snap.inflight} 在飞）`);
                  }
                }
              }
            }
          }

          // 408 占比提示（不缩量）
          const rlNow = Number((snap.codes && snap.codes[CODE_RATE_LIMIT]) || 0);
          const roundDone = snap.done - lastDone;
          const roundRl = rlNow - lastRl;
          lastDone = snap.done;
          lastRl = rlNow;
          if (roundDone >= 6 && roundRl / roundDone >= 0.85 && now - rlLogAt >= 3000) {
            rlLogAt = now;
            onLog(`408 占 ${Math.round((roundRl / roundDone) * 100)}%（按比例丢弃，继续发）`);
          }

          const remMs = runEnd !== null ? runEnd - now : 1e9;
          onProgress({
            phase: ramped ? "firing" : "probing",
            fired: snap.fired,
            done: snap.done,
            inflight: snap.inflight,
            cap: capNow,
            rtt: rttBase ? Math.round(rttBase) : null,
            remainingMs: runEnd !== null ? Math.max(0, Math.round(remMs)) : Math.round((openAt - now)),
            regions: snap.regions,
          });

          if (runEnd !== null && now >= runEnd) return resolve();
          const waitNext = ramped ? pollMs : Math.min(200, Math.max(5, rampAt - perfNow()));
          monitorTimer = ensureTicker().after(loop, waitNext);
        };
        monitorTimer = ensureTicker().after(loop, ramped ? pollMs : 5);
      });

      // 收尾：停发并等待在途回包（对齐 timeoutMs）
      if (st) {
        params.stop = true;
        params.poll_only = true;
        if (pumpTimer !== null) {
          if (ticker) ticker.clear(pumpTimer);
          else clearTimeout(pumpTimer);
          pumpTimer = null;
        }
        const drainEnd = perfNow() + Math.max(2500, timeoutMs);
        while (true) {
          snap = step(params);
          if (snap.hit && !success) {
            success = true;
            const deal = (snap.hit.data && typeof snap.hit.data === "object") ? snap.hit.data : {};
            onLog(`下单成功！订单号: ${(deal.deal_names && deal.deal_names[0]) || "?"}`);
            break;
          }
          if (success || !snap.inflight || perfNow() >= drainEnd) break;
          await sleep(100);
        }
      }

      const elapsedSec = Math.max(0.001, (perfNow() - startPerf) / 1000);
      const tally = (snap && snap.codes) || {};
      const msgs = (snap && snap.msgs) || {};
      const codeSummary = Object.entries(tally)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => {
          const lbl = k === "0" ? "成功" : k === "-1" ? "没发出去" : k === "-2" ? "超时放弃" : k;
          return `${lbl}×${v}${msgs[k] ? `（${String(msgs[k]).slice(0, 40)}）` : ""}`;
        })
        .join(", ");
      onLog(
        `抢购结束：${snap ? snap.fired : 0} 次请求，${elapsedSec.toFixed(1)}s，${success ? "成功" : "未抢到"}` +
          `（在途 ${capUsedStart}→${capPeak}）`
      );
      if (codeSummary) onLog(`各码次数：${codeSummary}`);

      // 分地域战况 + 库存结构偏向
      const regEntries = Object.entries((snap && snap.regions) || {});
      if (regEntries.length > 1) {
        const bits = regEntries
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([rid, s]) => `${regionName(rid)} 发${s.sent}回${s.done}(${s.sold ? "已售罄" : "仍在打"})`);
        onLog(`各地域：${bits.join(" | ")}`);

        const soldAt = [];
        const alive = [];
        for (const [rid, s] of regEntries) {
          if (s.sold_at) soldAt.push([regionName(rid), s.sold_at]);
          else if (!s.sold && s.sent > 0) alive.push(regionName(rid));
        }
        if (soldAt.length && alive.length) {
          onLog(`库存判定：${soldAt.map((x) => x[0]).join("、")}已售罄，${alive.join("、")}仍在打 → 偏向独立库存`);
        } else if (soldAt.length >= 2) {
          soldAt.sort((a, b) => a[1] - b[1]);
          const spread = Math.round(soldAt[soldAt.length - 1][1] - soldAt[0][1]);
          onLog(
            `库存判定：${soldAt.map((x) => x[0]).join("、")} 售罄相差 ${spread}ms → ` +
              (spread <= 300 ? "偏向总池" : "偏向独立库存")
          );
        }
      }

      if (Number(tally[-2] || 0) > 0 && !success) {
        onLog(`!! 本场有 ${tally[-2]} 条请求超时放弃，建议去控制台核对是否有未支付幽灵订单`);
      }

      activeRun = false;
      const result = {
        success,
        lastCode,
        fired: snap ? snap.fired : 0,
        done: snap ? snap.done : 0,
        codes: tally,
        regions: (snap && snap.regions) || {},
        hit: snap ? snap.hit : null,
      };
      onDone(result);
      return result;
    }

    return { step, runPurchase, stopRun };
  }

  const engine = createFireEngine();

  // 暴露给调试与单元测试
  window.__tcSeckill = {
    pickCsrfHeader,
    ensureCsrf,
    csrfFromCookie,
    syncTime,
    discoverFlashSale,
    checkQualify,
    warmup,
    createFireEngine,
    stepFire: (p) => engine.step(p),
    startPurchase: (opts) => engine.runPurchase(opts),
    stopPurchase: () => engine.stopRun(),
    calcPreFire,
    calcCap,
    median,
    qualifyBlocked,
    FACE_VERIFY_URL,
  };

  // ---------- 5. 与 ISOLATED world (overlay.js) 的消息桥 ----------
  window.addEventListener("message", async (ev) => {
    if (ev.source !== window) return;
    const msg = ev.data;
    if (!msg || msg.source !== ISO_SRC || !msg.cmd) return;
    const reply = (payload) => emit("REPLY", { id: msg.id, ...payload });
    try {
      switch (msg.cmd) {
        case "PING":
          return reply({ ok: true, hasCsrf: Boolean(ensureCsrf(false)), url: window.location.href });
        case "ENSURE_CSRF": {
          const tok = ensureCsrf(Boolean(msg.force));
          return reply({ ok: Boolean(tok), hasCsrf: Boolean(tok), len: tok ? tok.length : 0 });
        }
        case "SYNC_TIME":
          return reply({ ok: true, data: await syncTime(msg.samples || 7) });
        case "DISCOVER":
          return reply({ ok: true, data: await discoverFlashSale(msg.regionId || 8) });
        case "CHECK_QUALIFY":
          return reply({ ok: true, data: await checkQualify(msg.goods, msg.regions) });
        case "WARMUP":
          return reply({ ok: true, data: await warmup(msg.goods) });
        case "START_PURCHASE":
          engine.runPurchase({
            goods: msg.goods,
            regions: msg.regions,
            profile: msg.profile,
            openInSec: msg.openInSec,
            netRttMs: typeof msg.netRttMs === "number" ? msg.netRttMs : null,
            dryRun: Boolean(msg.dryRun),
          });
          return reply({ ok: true });
        case "STOP_PURCHASE":
          engine.stopRun();
          return reply({ ok: true });
        default:
          return reply({ ok: false, error: `未知命令: ${msg.cmd}` });
      }
    } catch (e) {
      return reply({ ok: false, error: String((e && e.message) || e) });
    }
  });
})();
