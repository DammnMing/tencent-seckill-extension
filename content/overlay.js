// 运行在活动页 ISOLATED world：
// 1. 负责活动页内的倒计时调度（T-20s 预检预热、T-15s 静默等待、T-2s 调用 MAIN world 发车）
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
  const ADVANCE_MS = -2000;
  const WARMUP_MS = 20_000;
  const QUIET_MS = 15_000;
  const NO_RETRY_CODES = new Set([1100106, 1100107, 1100109, 1100136, 1100202, 600026]);
  const SESSION_PROFILES = {
    "10:00": { poll_ms: 25, duration: 10, cap_start: 35, cap_max: 64, timeout_ms: 2000, rate_ms: 25, burst: 3 },
    "15:00": { poll_ms: 25, duration: 12, cap_start: 55, cap_max: 55, timeout_ms: 3000, rate_ms: 25, burst: 5 },
  };
  const DEFAULT_PROFILE = { poll_ms: 25, duration: 10, cap_start: 30, cap_max: 64, timeout_ms: 2000, rate_ms: 25, burst: 3 };

  let rpcSeq = 0;
  const pendingRpc = new Map();
  let runActive = false;
  let runAbort = false;
  let runDry = false;
  let uiExpanded = false;
  let uiStatus = "idle"; // idle | preparing | waiting | firing | success | failed
  let uiTargetMs = null;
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
        targetMs: uiTargetMs,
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
    if (msg.kind === "LOG" && msg.msg) {
      pushLog(msg.msg);
      return;
    }
    if (msg.kind === "PROGRESS") {
      uiStats = {
        fired: msg.fired || 0,
        done: msg.done || 0,
        inflight: msg.inflight || 0,
        cap: msg.cap || 0,
        rtt: msg.rtt || null,
        regions: msg.regions || {},
      };
      renderOverlay();
      try {
        chrome.runtime.sendMessage({
          type: "RUNNER_EVENT",
          kind: "PROGRESS",
          dryRun: runDry,
          status: uiStatus,
          stats: uiStats,
        });
      } catch (_) {}
      return;
    }
    if (msg.kind === "DONE") {
      runActive = false;
      const ok = Boolean(msg.success);
      if (runDry) {
        reportStatus("idle", { result: msg });
        pushLog(`【演练完成】全程只读预检（preview=1），共发 ${msg.fired || 0} 条，正式预约不受影响！`);
      } else {
        reportStatus(ok ? "success" : "failed", { result: msg });
        if (ok) {
          const ord = msg.hit && msg.hit.data && msg.hit.data.deal_names ? msg.hit.data.deal_names[0] : "?";
          pushLog(`🎉 抢购成功！订单号 ${ord}，请 1 小时内前往控制台付款。`);
        } else {
          pushLog(`本场未抢到（共发出 ${msg.fired || 0} 条）。`);
        }
      }
      runDry = false;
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
  $("btnStop").addEventListener("click", () => {
    stopRunner("用户手动停止");
    try {
      chrome.runtime.sendMessage({ type: "CANCEL_TASK" });
    } catch (_) {}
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
    failed: "未抢到",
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
      ? formatRemain(uiTargetMs - Date.now())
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
    try {
      await callMain("STOP_PURCHASE", {}, 3000);
    } catch (_) {}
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
    if (document.hidden) {
      pushLog("!! 警告：活动页被切到后台或浏览器被最小化（已启用防降频保护，但仍建议保持可见）");
    } else {
      pushLog("活动页已回到前台");
    }
  });

  async function runFlow({ config, targetMs, sessionKey, dryRun = false }) {
    if (runActive) {
      await stopRunner("收到新任务，停止上一任务");
    }
    runActive = true;
    runAbort = false;
    runDry = Boolean(dryRun);
    uiExpanded = true;
    uiTargetMs = targetMs;
    uiSessionKey = sessionKey || "";
    uiStats = { fired: 0, done: 0, inflight: 0, cap: 0, rtt: null, regions: {} };
    startCountdownUiTimer();
    reportStatus("preparing");

    const regions = config.rotate ? DEFAULT_REGIONS.slice() : [Number(config.regionId || 8)];
    const primaryRegion = regions[0];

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
        pushLog("!! 未捕获到 CSRF token，请确认已登录腾讯云活动页");
      }

      pushLog("正在对时（/dianshi/get-now ×7）...");
      const syncRes = await callMain("SYNC_TIME", { samples: 7 }, 15000);
      let lastSyncAt = Date.now();
      let offsetMs = (syncRes.data && syncRes.data.offsetMs) || 0;
      let netRttMs = (syncRes.data && typeof syncRes.data.bestRtt === "number")
        ? syncRes.data.bestRtt
        : null;
      pushLog(
        `对时完成：偏移 ${offsetMs >= 0 ? "+" : ""}${offsetMs}ms（${(syncRes.data && syncRes.data.method) || "?"}` +
          (netRttMs !== null ? `，最快往返 ${netRttMs}ms` : "") + "）"
      );
      if (runAbort) return;

      pushLog("正在查询当前场次与商品 id...");
      const discRes = await callMain("DISCOVER", { regionId: primaryRegion }, 20000);
      const disc = discRes.data;
      let goods = disc.goods;
      if (disc.session) {
        pushLog(`活动 ${goods.activity_id} | 场次 ${disc.session.start} ~ ${disc.session.end}`);
      } else {
        pushLog("!! 自动发现失败，使用兜底商品 id（可能已过期）");
      }
      pushLog(
        `商品 act_id=${goods.act_id}，价格=${goods.price && goods.price.real_cost != null ? (goods.price.real_cost / 100).toFixed(2) + "元" : "未知"}`
      );
      if (runAbort) return;

      reportStatus("waiting");
      let warmedUp = false;
      let resynced = false;
      let refocused = false;

      while (!runAbort) {
        const srvNow = Date.now() + offsetMs;
        const remaining = targetMs - srvNow;
        if (remaining <= QUIET_MS) {
          pushLog(`最后 ${(remaining / 1000).toFixed(1)}s，进入静默等待`);
          const fireLocalMs = targetMs + ADVANCE_MS - offsetMs;
          const gap = fireLocalMs - Date.now();
          if (gap > 0) await sleep(gap);
          break;
        }
        if (remaining <= 180_000 && remaining > WARMUP_MS && !resynced) {
          resynced = true;
          if (Date.now() - lastSyncAt > 60_000) {
            pushLog("剩余不足 3 分钟，重新对时并刷新场次...");
            const s2 = await callMain("SYNC_TIME", { samples: 7 }, 15000);
            if (s2 && s2.data) {
              lastSyncAt = Date.now();
              offsetMs = s2.data.offsetMs || offsetMs;
              if (typeof s2.data.bestRtt === "number") netRttMs = s2.data.bestRtt;
            }
            const d2 = await callMain("DISCOVER", { regionId: primaryRegion }, 20000);
            if (d2 && d2.data && d2.data.goods) goods = d2.data.goods;
          } else {
            pushLog("刚对过表（1 分钟内），跳过重复对表");
          }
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
          pushLog("开抢前 20s，执行资格预检与连接预热...");
          const qRes = await callMain("CHECK_QUALIFY", { goods, regions }, 10000);
          const q = qRes && qRes.data;
          if (q && q.ok) {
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
          const wRes = await callMain("WARMUP", { goods }, 10000);
          const probe = wRes && wRes.data;
          if (probe && NO_RETRY_CODES.has(probe.code) && !runDry) {
            pushLog(`预热命中不可重试码 code=${probe.code}（${probe.msg || ""}），本场中止。`);
            runActive = false;
            reportStatus("failed");
            return;
          }
          pushLog(`预热完成（code=${probe ? probe.code : "?"}${probe && probe.msg ? ` | ${probe.msg}` : ""}）`);
          continue;
        }
        await sleep(Math.min(1000, Math.max(50, remaining - QUIET_MS)));
      }
      if (runAbort) return;

      const openInSec = (targetMs - (Date.now() + offsetMs)) / 1000;
      const profile = SESSION_PROFILES[sessionKey] || DEFAULT_PROFILE;
      reportStatus("firing");
      pushLog(
        runDry
          ? "【演练】进入模拟发车（全程 preview=1，5 条/秒，2 秒，绝不下单）"
          : `本场档位（${sessionKey || "默认"}）：在途 ${profile.cap_start}→${profile.cap_max} / 首发 ${profile.burst} / 持续 ${profile.duration}s`
      );
      await callMain("START_PURCHASE", { goods, regions, profile, openInSec, netRttMs, dryRun: runDry }, 10000);
    } catch (e) {
      pushLog(`运行出错：${String((e && e.message) || e)}`);
      runActive = false;
      reportStatus("failed");
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;
    if (msg.type === "RUNNER_START") {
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
        targetMs: uiTargetMs,
        stats: uiStats,
        logs: uiLogs.slice(-50),
      });
      return true;
    }
  });

  renderOverlay();
})();
