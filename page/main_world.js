// 注入到活动页 MAIN world (document_start)：
// 1. 第一时间 hook fetch / XHR 捕获动态 x-csrf-token
// 2. 负责对时、场次发现、预检与只读演练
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
  async function syncTime(samplesCount = 4, budget = 12000) {
    ensureCsrf(false);
    const samples = [];
    const deadline = perfNow() + Math.min(12000,budget);
    for (let i = 0; i < samplesCount; i++) {
      const p0 = perfNow();
      if (deadline <= p0) break;
      const sample = {ok:false};
      samples.push(sample);
      const t0 = Date.now();
      try {
        const r = await fetch(API_BASE + GET_NOW_PATH, {
          signal: AbortSignal.timeout(Math.max(1,Math.floor(Math.min(2800,deadline-p0)))),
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
          Object.assign(sample,{ok:true,rtt:Math.round(rtt),offset:Math.round(d.data - (t0 + rtt/2))});
        }
      } catch (_) {}
      if (i < samplesCount - 1) await sleep(50);
    }
    const valid = samples.filter(x => x.ok);
    const bestRtt = valid.length ? Math.min(...valid.map(x=>x.rtt)) : null;
    const near = valid.filter(x=>x.rtt <= bestRtt+20).map(x=>x.offset);
    const range = xs => xs.length ? Math.max(...xs)-Math.min(...xs) : null;
    return {ok:near.length >= 2 && range(near)<=100, offsetMs:Math.round(median(near) || 0),
      spread:range(valid.map(x=>x.offset)), selectedSpread:range(near), bestRtt, samples, method:"get-now"};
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

  async function discoverFlashSale(regionId = 8, targetMs) {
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
      const picked = targetMs ? [...upcoming, ...past].filter(x => x.startTs * 1000 === targetMs)
        : upcoming.length ? upcoming.slice(0,1) : past.slice(-1);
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
        const values = Object.values(skus || {}).map(x=>x?.available);
        const n = values.length && values.every(v=>Number.isSafeInteger(v) && v>=0)
          ? values.reduce((a,b)=>a+b,0) : null;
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

  // 暴露给调试与单元测试
  window.__tcSeckill = {
    pickCsrfHeader,
    ensureCsrf,
    csrfFromCookie,
    syncTime,
    discoverFlashSale,
    checkQualify,
    warmup,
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
          return reply({ ok: true, data: await syncTime(msg.samples, msg.budget) });
        case "DISCOVER":
          return reply({ ok: true, data: await discoverFlashSale(msg.regionId || 8, msg.targetMs) });
        case "CHECK_REGION_PRICE":
          return reply({ok:true, data:await fetchPrice(msg.goods.activity_id,msg.goods.act_id,msg.goods.type,msg.regionId)});
        case "CHECK_QUALIFY":
          return reply({ ok: true, data: await checkQualify(msg.goods, msg.regions) });
        case "WARMUP":
          return reply({ ok: true, data: await warmup(msg.goods) });
        default:
          return reply({ ok: false, error: `未知命令: ${msg.cmd}` });
      }
    } catch (e) {
      return reply({ ok: false, error: String((e && e.message) || e) });
    }
  });
})();
