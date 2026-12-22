// 运行在活动页 ISOLATED world：
// 1. 负责活动页内的倒计时调度（T-20s 预检、T-15s 静默等待、静默期开始时交给后台调度）
// 2. 右下角 Shadow DOM 悬浮状态条（不污染页面样式）
// 3. 与 background.js 双向同步状态与日志

(() => {
  "use strict";
  if (window.__tcOverlayInstalled) return;
  window.__tcOverlayInstalled = true;

  const ISO_SRC = "TC_SECKILL_ISO";
  const MAIN_SRC = "TC_SECKILL_MAIN";
  const REGION_NAMES = { 4: "上海", 8: "北京", 1: "广州" };
  const DEFAULT_REGIONS = [4, 8, 1];
  const WARMUP_MS = 20_000;
  const QUIET_MS = 15_000;
  let rpcSeq = 0;
  const pendingRpc = new Map();
  let runActive = false;
  let runAbort = false;
  let runDry = false;
  let uiExpanded = false;
  let uiStatus = "idle"; // idle | preparing | waiting | firing | success | failed
  let taskId, visibility, startClock;
  let uiTargetMs = null, uiOffset = 0;
  let uiSessionKey = "";
  let uiStats = { fired: 0, done: 0, inflight: 0, cap: 0, rtt: null, regions: {} };
  const uiLogs = [];
  let countdownTimer = null;

  function pad(n) {
    return String(n).padStart(2, "0");
  }

  function nowTs() {
    const d = new Date();
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}`;
  }

  function pushLog(msg) {
    const line = `[${nowTs()}] ${msg}`;
    uiLogs.push(line);
    if (uiLogs.length > 200) uiLogs.shift();
    renderOverlay();
    try {
      chrome.runtime.sendMessage({ type: "RUNNER_EVENT", kind: "LOG", line, status: uiStatus, dryRun: runDry });
    } catch (_) {}
  }

  function reportStatus(status, extra = {}) {
    uiStatus = status;
    renderOverlay();
    try {
      chrome.runtime.sendMessage({
        type: "RUNNER_EVENT",
        kind: "STATUS",
        status,
        dryRun: runDry,
        stats: uiStats,
        targetMs: uiTargetMs, taskId,
        sessionKey: uiSessionKey,
        ...extra,
      });
    } catch (_) {}
  }

  function callMain(cmd, payload = {}, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const id = ++rpcSeq;
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new Error(`MAIN world 响应超时: ${cmd}`));
      }, timeoutMs);
      pendingRpc.set(id, { resolve, reject, timer });
      window.postMessage({ source: ISO_SRC, cmd, id, ...payload }, window.location.origin || "*");
    });
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const msg = ev.data;
    if (!msg || msg.source !== MAIN_SRC) return;
    if (msg.kind === "REPLY" && msg.id !== undefined) {
      const item = pendingRpc.get(msg.id);
      if (item) {
        clearTimeout(item.timer);
        pendingRpc.delete(msg.id);
        item.resolve(msg);
      }
      return;
    }
  });

  // ---------- Shadow DOM 悬浮状态条 ----------
  const host = document.createElement("div");
  host.id = "tc-seckill-overlay-host";
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      .wrap {
        position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
        color: #e5e7eb; font-size: 12px; line-height: 1.4;
      }
      .pill {
        display: flex; align-items: center; gap: 8px;
        background: rgba(15, 23, 42, 0.92); border: 1px solid rgba(56, 189, 248, 0.45);
        border-radius: 999px; padding: 7px 14px; cursor: pointer;
        box-shadow: 0 8px 24px rgba(0,0,0,0.35); backdrop-filter: blur(8px);
        user-select: none;
      }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: #64748b; }
      .dot.waiting { background: #38bdf8; box-shadow: 0 0 8px #38bdf8; }
      .dot.preparing, .dot.firing { background: #f59e0b; box-shadow: 0 0 8px #f59e0b; }
      .dot.success { background: #22c55e; box-shadow: 0 0 8px #22c55e; }
      .dot.failed { background: #ef4444; }
      .panel {
        width: 340px; max-width: calc(100vw - 32px);
        background: rgba(15, 23, 42, 0.95); border: 1px solid rgba(148, 163, 184, 0.25);
        border-radius: 12px; box-shadow: 0 12px 36px rgba(0,0,0,0.45);
        backdrop-filter: blur(10px); overflow: hidden;
      }
      .head {
        display: flex; align-items: center; justify-content: space-between;
        padding: 9px 12px; border-bottom: 1px solid rgba(148,163,184,0.16);
        font-weight: 600;
      }
      .head-left { display: flex; align-items: center; gap: 7px; }
      .btns { display: flex; gap: 6px; }
      button {
        border: 1px solid rgba(148,163,184,0.3); background: rgba(30,41,59,0.9);
        color: #e5e7eb; border-radius: 6px; padding: 3px 8px; cursor: pointer; font-size: 11px;
      }
      button:hover { background: rgba(51,65,85,0.95); }
      button.danger { border-color: rgba(239,68,68,0.55); color: #fca5a5; }
      .body { padding: 10px 12px; }
      .grid {
        display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-bottom: 8px;
      }
      .stat {
        background: rgba(30,41,59,0.65); border-radius: 8px; padding: 6px 8px; text-align: center;
      }
      .stat .k { font-size: 10px; color: #94a3b8; }
      .stat .v { font-size: 13px; font-weight: 600; color: #f8fafc; }
      .regions { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 8px; }
      .tag {
        font-size: 11px; padding: 2px 7px; border-radius: 999px;
        background: rgba(30,41,59,0.85); border: 1px solid rgba(148,163,184,0.25);
      }
      .tag.sold { border-color: rgba(239,68,68,0.5); color: #fca5a5; text-decoration: line-through; }
      .logs {
        background: rgba(2,6,23,0.72); border: 1px solid rgba(148,163,184,0.12);
        border-radius: 8px; padding: 6px 8px; max-height: 150px; overflow-y: auto;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 10.5px;
        white-space: pre-wrap; word-break: break-all; color: #cbd5e1;
      }
      .hidden { display: none !important; }
      .cd { font-variant-numeric: tabular-nums; color: #38bdf8; }
    </style>
    <div class="wrap">
      <div class="pill" id="pill">
        <span class="dot" id="pillDot"></span>
        <span id="pillText">抢购助手</span>
      </div>
      <div class="panel hidden" id="panel">
        <div class="head">
          <div class="head-left">
            <span class="dot" id="panelDot"></span>
            <span id="panelTitle">腾讯云抢购助手</span>
            <span class="cd" id="countdown"></span>
          </div>
          <div class="btns">
            <button class="danger hidden" id="btnStop">停止</button>
            <button id="btnExport">导出</button>
            <button id="btnMin">收起</button>
          </div>
        </div>
        <div class="body">
          <div id="notice" role="status" style="color:#fde68a;line-height:1.6;margin-bottom:6px"></div>
          <a id="orders" hidden style="color:#7dd3fc" target="_blank" rel="noopener" href="https://console.cloud.tencent.com/expense/order">核对全部订单及待支付订单</a>
          <button id="locate">定位活动商品</button>
          <div class="grid">
            <div class="stat"><div class="k">已发 / 完成</div><div class="v" id="stFired">0 / 0</div></div>
            <div class="stat"><div class="k">在途 / 上限</div><div class="v" id="stInflight">0 / 0</div></div>
            <div class="stat"><div class="k">基线往返</div><div class="v" id="stRtt">-</div></div>
          </div>
          <div class="regions" id="regions"></div>
          <div class="logs" id="logs"></div>
        </div>
      </div>
    </div>
  `;

  (document.body || document.documentElement).appendChild(host);

  const $ = (id) => shadow.getElementById(id);
  $("pill").addEventListener("click", () => {
    uiExpanded = true;
    renderOverlay();
  });
  $("btnMin").addEventListener("click", () => {
    uiExpanded = false;
    renderOverlay();
  });
  function notice(text, orders = false) {
    $("notice").textContent = text;
    $("orders").hidden = !orders;
    uiExpanded = true;
    renderOverlay();
  }
  $("locate").addEventListener("click", () => {
    const card = [...document.querySelectorAll("section,article,div")].reverse().find(el=>{
      const text = el.innerText || "";
      return text.length < 700 && /4核.*4G/.test(text) && /38\s*元/.test(text);
    });
    if (card) card.scrollIntoView({block:"center"});
    else notice("请在本页「限时秒杀」区域核对 38 元商品", !$("orders").hidden);
  });
  $("btnStop").addEventListener("click", async () => {
    if (!runActive) return;
    const dry = runDry;
    runAbort = true;
    notice("正在确认停止状态，请勿重复提交");
    const res = await chrome.runtime.sendMessage({type:dry ? "STOP_PRACTICE" : "TAKE_OVER",
      taskId, targetMs:uiTargetMs}).catch(()=>null);
    if (!res?.ok) return notice("未确认停止，请先检查扩展与订单",true);
    if (!res.busy) { runActive = false; uiStatus = dry ? "idle" : "manual"; }
    notice(res.reason, Boolean(res.busy));
  });
  $("btnExport").addEventListener("click", async () => {
    let text = uiLogs.join("\n") + "\n";
    try {
      const res = await chrome.runtime.sendMessage({ type: "EXPORT_LOGS" });
      if (res && res.ok && typeof res.text === "string") text = res.text;
    } catch (_) {}
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `tc-seckill-${Date.now()}.log`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  const STATUS_LABEL = {
    idle: "空闲",
    preparing: "准备中",
    waiting: "等待开抢",
    firing: "抢购中",
    success: "抢购成功",
    manual: "手动购买", failed: "已结束", verify: "待核验",
  };

  function formatRemain(ms) {
    if (ms === null || ms === undefined) return "";
    if (ms <= 0) return "00:00";
    const s = Math.ceil(ms / 1000);
    const hh = Math.floor(s / 3600);
    const mm = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    return hh > 0 ? `${pad(hh)}:${pad(mm)}:${pad(ss)}` : `${pad(mm)}:${pad(ss)}`;
  }

  function renderOverlay() {
    const pill = $("pill");
    const panel = $("panel");
    pill.classList.toggle("hidden", uiExpanded);
    panel.classList.toggle("hidden", !uiExpanded);
    $("pillDot").className = `dot ${uiStatus}`;
    $("panelDot").className = `dot ${uiStatus}`;

    const rem = uiTargetMs && (uiStatus === "waiting" || uiStatus === "preparing")
      ? formatRemain(uiTargetMs - Date.now() - uiOffset)
      : "";
    $("pillText").textContent = rem
      ? `${runDry ? "演练" : STATUS_LABEL[uiStatus]} · ${rem}`
      : `抢购助手 · ${runDry ? "演练中" : STATUS_LABEL[uiStatus]}`;
    $("panelTitle").textContent = runDry ? "演练中（不下单）" : (STATUS_LABEL[uiStatus] || "抢购助手");
    $("countdown").textContent = rem ? `(${rem})` : "";
    $("btnStop").classList.toggle("hidden", !runActive);

    $("stFired").textContent = `${uiStats.fired} / ${uiStats.done}`;
    $("stInflight").textContent = `${uiStats.inflight} / ${uiStats.cap || "-"}`;
    $("stRtt").textContent = uiStats.rtt ? `${uiStats.rtt}ms` : "-";

    const regEl = $("regions");
    const entries = Object.entries(uiStats.regions || {});
    regEl.innerHTML = entries
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([rid, s]) => {
        const name = REGION_NAMES[Number(rid)] || rid;
        return `<span class="tag ${s.sold ? "sold" : ""}">${name} ${s.sent}/${s.done}</span>`;
      })
      .join("");

    const logsEl = $("logs");
    const tail = uiLogs.slice(-80).join("\n") || "暂无日志";
    const stick = logsEl.scrollHeight - logsEl.scrollTop - logsEl.clientHeight < 30;
    logsEl.textContent = tail;
    if (stick) logsEl.scrollTop = logsEl.scrollHeight;
  }

  function startCountdownUiTimer() {
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = setInterval(() => {
      if (!runActive) {
        clearInterval(countdownTimer);
        countdownTimer = null;
      }
      renderOverlay();
    }, 500);
  }

  const sleep = (ms) => new Promise((res) => setTimeout(res, Math.max(0, ms)));

  async function stopRunner(reason) {
    runAbort = true;
    runActive = false;
    if (reason) pushLog(reason);
    if (uiStatus === "preparing" || uiStatus === "waiting" || uiStatus === "firing") {
      reportStatus("idle");
    }
  }

  async function waitForCsrfReady() {
    for (let i = 0; i < 40; i++) {
      try {
        const r = await callMain("ENSURE_CSRF", { force: false }, 3000);
        if (r && r.ok) return r;
      } catch (_) {}
      await sleep(250);
    }
    return { ok: false };
  }

  document.addEventListener("visibilitychange", () => {
    if (!runActive) return;
    visibility.push({at:Date.now(),visible:!document.hidden});
    if (visibility.length > 30) visibility.shift();
    if (document.hidden) {
      pushLog("!! 警告：活动页被切到后台或浏览器被最小化（可能影响调度，建议保持可见）");
    } else {
      pushLog("活动页已回到前台");
    }
  });

  async function runFlow({ config, targetMs, sessionKey, dryRun = false, id }) {
    if (runActive) return;
    taskId = id;
    visibility = [{at:Date.now(),visible:!document.hidden}];
    startClock = Date.now()-performance.now();
    runActive = true;
    runAbort = false;
    runDry = Boolean(dryRun);
    uiExpanded = true;
    uiTargetMs = targetMs;
    uiOffset = 0;
    uiSessionKey = sessionKey || "";
    uiStats = { fired: 0, done: 0, inflight: 0, cap: 0, rtt: null, regions: {} };
    startCountdownUiTimer();
    reportStatus("preparing");

    const regions = [...new Set([Number(config.regionId || 8), ...(config.rotate ? DEFAULT_REGIONS : [])])];
    const primaryRegion = regions[0];
    $("btnStop").textContent = dryRun ? "停止演练" : "停止并接管";
    notice(dryRun ? "只读演练" : config.manualOnly ? "仅提醒 · 请在官网手动购买" : "自动预约 · 正在准备");

    try {
      // 确认 MAIN world 就绪
      for (let i = 0; i < 20; i++) {
        try {
          const ping = await callMain("PING", {}, 2000);
          if (ping && ping.ok) break;
        } catch (_) {}
        await sleep(250);
      }

      const csrf = await waitForCsrfReady();
      if (csrf.ok) {
        pushLog(`CSRF token 已就绪（${csrf.len} 位）`);
      } else {
        throw Error("未确认登录，请检查腾讯云活动页");
      }

      const groups = [];
      async function sample(n,budget) {
        const reply = await callMain("SYNC_TIME",{samples:n,budget},budget+100).catch(()=>null);
        const g = reply?.data || {ok:false,samples:[]};
        groups.push(g);
        pushLog("校时第" + groups.length + "轮 " + (g.ok ? g.offsetMs+"ms" : "不稳定") +
          " 样本 " + JSON.stringify(g.samples || []));
        return g;
      }
      let clock = await sample(4,12000);
      if (runAbort) return;
      let offsetMs = clock.ok ? clock.offsetMs : 0;
      uiOffset = offsetMs;
      let precheckMs, quota;
      const verified = [primaryRegion];
      pushLog("正在查询当前场次与商品 id...");
      const discRes = await callMain("DISCOVER", { regionId: primaryRegion, targetMs: dryRun ? null : targetMs }, 20000);
      const disc = discRes.data;
      let goods = disc.goods;
      let session = disc.session;
      if (!dryRun && (!disc.session || disc.fallback)) throw Error("未查到目标场次，禁止使用兜底商品");
      if (disc.session) {
        pushLog(`活动 ${goods.activity_id} | 场次 ${disc.session.start} ~ ${disc.session.end}`);
      } else {
        pushLog("!! 自动发现失败，使用兜底商品 id（可能已过期）");
      }
      pushLog(
        `商品 act_id=${goods.act_id}，价格=${goods.price && goods.price.real_cost != null ? (goods.price.real_cost / 100).toFixed(2) + "元" : "未知"}`
      );
      if (runAbort) return;
      if (!dryRun && (goods.price?.real_cost !== 3800 || goods.act_id !== config.product?.act_id ||
          goods.activity_id !== config.product?.activity_id || goods.type !== config.product?.type))
        throw Error("商品或价格变化，请在官网核实");
      if (!dryRun && !config.manualOnly && targetMs-Date.now()-offsetMs > 55000) {
        await Promise.all(regions.slice(1).map(async regionId=>{
          const r = await callMain("CHECK_REGION_PRICE",{goods,regionId},4000).catch(()=>null);
          if (r?.data?.real_cost === 3800) verified.push(regionId);
        }));
      }
      if (runAbort) return;
      notice((dryRun ? "演练" : config.manualOnly ? "仅提醒" : "自动提交") + " · 4核4G 38元 · " + REGION_NAMES[primaryRegion]);
      reportStatus("waiting");
      let warmedUp = false;
      let resynced = false;
      let refocused = false;

      while (!runAbort) {
        const srvNow = Date.now() + offsetMs;
        const remaining = targetMs - srvNow;
        if (remaining <= QUIET_MS && warmedUp) {
          pushLog(`最后 ${(remaining / 1000).toFixed(1)}s，进入静默等待`);
          if (!dryRun) break;
          const fireLocalMs = targetMs - offsetMs;
          const gap = fireLocalMs - Date.now();
          if (gap > 0) await sleep(gap);
          break;
        }
        if (!resynced && remaining <= 45000 && remaining > 30500) {
          resynced = true;
          const next = await sample(3,Math.min(12000,remaining-30200));
          if (runAbort) return;
          if (next.ok && targetMs-Date.now()-offsetMs >= 30000) {
            if (clock.ok && Math.abs(next.offsetMs-clock.offsetMs)>100) clock = {...clock,ok:false};
            else { clock = next; offsetMs = uiOffset = next.offsetMs; }
          } else pushLog("复校不可用，保留首轮判断");
          continue;
        }
        if (remaining <= 25_000 && !refocused) {
          refocused = true;
          try {
            await chrome.runtime.sendMessage({ type: "ENSURE_FOREGROUND" });
          } catch (_) {}
        }
        if (remaining <= WARMUP_MS && !warmedUp) {
          warmedUp = true;
          pushLog("执行资格预检...");
          const before = performance.now();
          const qRes = await callMain("CHECK_QUALIFY", { goods, regions }, 10000);
          precheckMs = Math.round(performance.now() - before);
          const q = qRes && qRes.data;
          if (runAbort) return;
          if (!dryRun && (!q?.ok || Number(q.user_available) !== 1 || Number(q.idcard_available) !== 1))
            throw Error("资格未确认，停止提交");
          if (q && q.ok) {
            quota = Object.fromEntries(regions.map(id=>[id,q.quota?.[id] ?? null]));
            pushLog(`资格预检：账号可买=${q.user_available} 实名可买=${q.idcard_available} 限购=${q.total_num}`);
            if (q.blocked && !runDry) {
              pushLog("★ 资格预检不通过，本场中止。");
              runActive = false;
              reportStatus("failed");
              return;
            }
            if (q.blocked && runDry) {
              pushLog("【演练提示】资格预检未通过，继续走完演练流程。");
            }
          } else {
            pushLog(`资格预检跳过（${(q && q.error) || "未知"}）`);
          }
          continue;
        }
        await sleep(Math.min(1000, Math.max(50, remaining - QUIET_MS)));
      }
      if (runAbort) return;

      if (dryRun) {
        pushLog("【演练】校时判断 " + (clock.ok ? "可用" : "不稳定，正式场将停止"));
        const preview = await callMain("WARMUP", {goods}, 10000);
        if (runAbort) return;
        pushLog("【演练】只读预览 1 次，返回码 " + (preview.data?.code ?? "未知"));
        runActive = false;
        notice("演练结束 · 只读预览 " + (preview.data?.code ?? "未知") + (clock.ok ? " · 校时可用" : " · 请检查校时"));
        reportStatus("idle");
        runDry = false;
        return;
      }
      if (!clock.ok || Math.abs(Date.now()-performance.now()-startClock)>100)
        throw Error("校时不稳定，已停止自动提交，请查看官网");
      if (config.manualOnly) {
        notice("仅提醒 · 准备在本页手动购买");
        while (!runAbort && Date.now()+offsetMs < targetMs)
          await sleep(Math.min(250,targetMs-Date.now()-offsetMs));
        if (runAbort) return;
        runActive = false;
        notice("已到开场时间，请在官网手动购买");
        reportStatus("manual");
        return;
      }
      const {spread,method,bestRtt:netRttMs} = clock;
      uiOffset = offsetMs;
      uiStatus = "waiting";
      renderOverlay();
      pushLog("转入后台等待开窗，页面" + (document.hidden ? "在后台" : "在前台") + "，对时离散度 " + spread + "ms");
      const start = Date.parse(session?.start?.replace(" ", "T") + "+08:00");
      const res = await chrome.runtime.sendMessage({type:"RUN_OFFICIAL", targetMs, start,
        goods, taskId, verified, groups, visibility, method, precheckMs, quota, primary:primaryRegion, offset:offsetMs, spread, rtt:netRttMs, visible:!document.hidden});
      if (!res?.ok) throw Error(res?.error || "后台无响应，请核验订单");
      runActive = false;
      uiStatus = res.record.status;
      const attempts = res.record.attempts;
      uiStats = res.stats;
      for (const item of attempts) {
        pushLog(`T+${item.sentMs}ms ${REGION_NAMES[item.region]} HTTP ${item.http ?? "-"} 业务码 ${item.code ?? "-"} 耗时 ${item.elapsedMs}ms`);
      }
      notice(res.record.reason + (uiStatus==="success" ? "，请在 60 分钟内核对并支付" :
        uiStatus==="verify" ? "，核验前请勿重复提交" : "，请查看本页提示"), ["verify","success"].includes(uiStatus));
      pushLog(res.record.reason);
    } catch (e) {
      if (runAbort) { runActive=false; renderOverlay(); return; }
      notice(e.message || "执行异常，请核对订单",true);
      pushLog(`运行出错：${String((e && e.message) || e)}`);
      runActive = false;
      reportStatus("failed");
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;
    if (msg.type === "ORDER_PROGRESS" && runActive && msg.targetMs === uiTargetMs) {
      uiStatus = "firing";
      uiStats = msg.stats;
      renderOverlay();
      sendResponse({ok:true});
      return true;
    }
    if (msg.type === "RUNNER_START") {
      if (runActive) { sendResponse({ok:false}); return true; }
      runFlow(msg);
      sendResponse({ ok: true });
      return true;
    }
    if (msg.type === "RUNNER_STOP") {
      stopRunner("已从控制台停止任务");
      sendResponse({ ok: true });
      return true;
    }
    if (msg.type === "GET_TAB_STATE") {
      sendResponse({
        ok: true,
        status: uiStatus,
        runActive,
        targetMs: uiTargetMs, taskId,
        stats: uiStats,
        logs: uiLogs.slice(-50),
      });
      return true;
    }
  });

  renderOverlay();
})();
