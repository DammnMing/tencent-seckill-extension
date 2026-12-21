import { formatCnTime } from "../shared/utils.js";

const STATUS_LABELS = {
  idle: "空闲",
  armed: "已预约",
  preparing: "准备中",
  waiting: "等待开抢",
  firing: "抢购中",
  success: "抢购成功",
  failed: "未抢到",
};

const $ = (id) => document.getElementById(id);

let currentConfig = null;
let currentBlock = null;
let pollTimer = null;
const popupDiag = [];

function recordPopupDiag(msg) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const line = `[${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}] [POPUP] ${msg}`;
  popupDiag.push(line);
  if (popupDiag.length > 50) popupDiag.shift();
  const box = $("logBox");
  if (box) {
    box.textContent = (box.textContent && box.textContent !== "暂无日志" ? `${box.textContent}\n` : "") + line;
    box.scrollTop = box.scrollHeight;
  }
}

async function send(msg) {
  return await chrome.runtime.sendMessage(msg);
}

function renderBlockButton(block) {
  currentBlock = block || { enabled: false, mode: "off" };
  const mode = currentBlock.mode || "off";
  const btn = $("btnBlockToggle");
  const dot = $("blockDot");
  const txt = $("blockState");
  btn.className = `btn sm block-btn ${mode}`;
  dot.className = `dot ${mode}`;
  if (mode === "manual") {
    txt.textContent = "已开";
  } else if (mode === "auto") {
    txt.textContent = "自动开";
  } else {
    txt.textContent = "未启用";
  }
}

function renderState({ config, task, dryRun, alarms, block, logs }) {
  if (config) {
    currentConfig = config;
    const regionVal = config.rotate ? "rotate" : String(config.regionId || 8);
    if (document.activeElement !== $("regionSelect")) $("regionSelect").value = regionVal;
    if (document.activeElement !== $("sessionSelect")) $("sessionSelect").value = config.sessionMode || "auto";
    if (document.activeElement !== $("activityUrl")) $("activityUrl").value = config.activityUrl || "";
  }
  renderBlockButton(block);

  const st = (task && task.status) || "idle";
  const badge = $("statusBadge");
  badge.textContent = STATUS_LABELS[st] || st;
  badge.className = `badge ${st}`;

  const active = st === "armed" || st === "preparing" || st === "waiting" || st === "firing";
  $("btnArm").classList.toggle("hidden", active);
  $("btnCancel").classList.toggle("hidden", !active);

  const wakeAlarm = Array.isArray(alarms) ? alarms.find((a) => a.name === "tc_seckill_wake") : null;
  const dryAlarm = Array.isArray(alarms) ? alarms.find((a) => a.name === "tc_seckill_dryrun") : null;
  const dryBtn = $("btnDryRun");
  if (dryRun && dryRun.active) {
    if (dryRun.stage === "armed" && (dryAlarm || dryRun.alarmAt)) {
      const t = dryAlarm ? dryAlarm.scheduledTime : dryRun.alarmAt;
      const left = Math.max(0, Math.ceil((t - Date.now()) / 1000));
      dryBtn.textContent = `演练闹钟等待中（剩 ${left}s 唤醒）`;
    } else {
      dryBtn.textContent = "演练进行中（活动页右下角查看进度）";
    }
    dryBtn.disabled = true;
  } else {
    dryBtn.textContent = "演练全流程（不下单 · 不影响正式预约）";
    dryBtn.disabled = false;
  }

  if (task && task.targetMs && active) {
    const leftSec = Math.max(0, Math.ceil((task.targetMs - Date.now()) / 1000));
    const hh = Math.floor(leftSec / 3600);
    const mm = Math.floor((leftSec % 3600) / 60);
    const ss = leftSec % 60;
    const pad = (n) => String(n).padStart(2, "0");
    const alarmTxt = wakeAlarm
      ? `闹钟正常 ${formatCnTime(wakeAlarm.scheduledTime, false)}`
      : (st === "armed" ? "闹钟待重建" : "运行中");
    $("targetInfo").textContent =
      `目标 ${formatCnTime(task.targetMs, false)} · 剩 ${pad(hh)}:${pad(mm)}:${pad(ss)} · ${alarmTxt}`;
  } else {
    $("targetInfo").textContent = "限速 40 条/秒 · 开抢前 3 分钟自动打开/聚焦活动页";
  }

  if (task && task.stats && (task.stats.fired || task.stats.inflight)) {
    $("statsMini").textContent = `发 ${task.stats.fired} / 回 ${task.stats.done} / 在途 ${task.stats.inflight}`;
  } else {
    $("statsMini").textContent = "";
  }

  if (Array.isArray(logs) && logs.length) {
    const box = $("logBox");
    const merged = popupDiag.length ? [...logs.slice(-18), ...popupDiag.slice(-6)] : logs.slice(-20);
    box.textContent = merged.join("\n");
    box.scrollTop = box.scrollHeight;
  } else if (popupDiag.length) {
    const box = $("logBox");
    box.textContent = popupDiag.slice(-10).join("\n");
    box.scrollTop = box.scrollHeight;
  }
}

async function refreshState() {
  const res = await send({ type: "GET_STATE" });
  if (res && res.ok) renderState(res);
}

async function checkLogin() {
  const el = $("loginText");
  el.textContent = "检测中...";
  el.className = "login-text";
  const res = await send({ type: "CHECK_LOGIN" });
  const info = res && res.login;
  if (!info) {
    el.textContent = "检测失败";
    el.className = "login-text warn";
    return;
  }
  if (info.state === "ok") {
    el.textContent = `已登录（${info.cookieCount} 条 cookie）`;
    el.className = "login-text ok";
  } else if (info.state === "missing") {
    el.textContent = `未登录（${info.detail}）`;
    el.className = "login-text bad";
  } else if (info.state === "not-logged") {
    el.textContent = "登录已过期，请点右侧「活动页」重新登录";
    el.className = "login-text bad";
  } else {
    el.textContent = `无法确认（${info.state}: ${info.detail}）`;
    el.className = "login-text warn";
  }
}

async function persistConfigFromUI() {
  const rv = $("regionSelect").value;
  const patch = {
    rotate: rv === "rotate",
    regionId: rv === "rotate" ? (currentConfig ? currentConfig.regionId : 8) : Number(rv),
    sessionMode: $("sessionSelect").value,
  };
  const urlVal = $("activityUrl").value.trim();
  if (urlVal.startsWith("https://cloud.tencent.com/act/pro/")) {
    patch.activityUrl = urlVal;
  }
  const res = await send({ type: "SAVE_CONFIG", config: patch });
  if (res && res.ok) currentConfig = res.config;
}

$("regionSelect").addEventListener("change", persistConfigFromUI);
$("sessionSelect").addEventListener("change", persistConfigFromUI);
$("activityUrl").addEventListener("change", persistConfigFromUI);

$("btnCheckLogin").addEventListener("click", checkLogin);
$("btnOpenPage").addEventListener("click", () => send({ type: "OPEN_ACTIVITY" }));

$("btnArm").addEventListener("click", async () => {
  await persistConfigFromUI();
  $("btnArm").disabled = true;
  try {
    const res = await send({ type: "ARM_TASK" });
    if (res && res.ok) await refreshState();
  } finally {
    $("btnArm").disabled = false;
  }
});

$("btnCancel").addEventListener("click", async () => {
  await send({ type: "CANCEL_TASK" });
  await refreshState();
});

$("btnExport").addEventListener("click", async () => {
  let body = "";
  try {
    const res = await send({ type: "EXPORT_LOGS" });
    if (res && res.ok && typeof res.text === "string") {
      body = res.text;
    } else {
      body = `EXPORT_LOGS 返回异常: ${JSON.stringify(res)}\n`;
    }
  } catch (e) {
    body = `EXPORT_LOGS 调用异常: ${String((e && e.message) || e)}\n`;
  }
  const popupHeader = [
    "=== POPUP 快照 ===",
    `扩展版本: ${chrome.runtime.getManifest ? chrome.runtime.getManifest().version : "unknown"}`,
    `UI 屏蔽状态: ${JSON.stringify(currentBlock)}`,
    `UI 配置: ${JSON.stringify(currentConfig)}`,
    ...(popupDiag.length ? ["=== POPUP 事件 ===", ...popupDiag] : []),
    "",
  ].join("\n");
  const blob = new Blob([popupHeader + body], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `tc-seckill-${Date.now()}.log`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$("btnBlockToggle").addEventListener("click", async () => {
  $("btnBlockToggle").disabled = true;
  try {
    const res = await send({ type: "TOGGLE_BLOCK" });
    if (res && res.ok) {
      currentConfig = res.config || currentConfig;
      renderBlockButton(res.block);
      if (res.block && res.block.dnr && !res.block.dnr.ok) {
        recordPopupDiag(`DNR 规则异常: ${res.block.dnr.error}`);
      }
      await refreshState();
    } else {
      const errText = (res && res.error) || JSON.stringify(res);
      if (String(errText).includes("TOGGLE_BLOCK")) {
        recordPopupDiag(`后台仍是旧版本（${errText}），请到 chrome://extensions 点击刷新按钮`);
      } else {
        recordPopupDiag(`屏蔽切换失败: ${errText}`);
      }
    }
  } catch (e) {
    recordPopupDiag(`屏蔽切换异常: ${String((e && e.message) || e)}`);
  } finally {
    $("btnBlockToggle").disabled = false;
  }
});

$("btnDryRun").addEventListener("click", async () => {
  $("btnDryRun").disabled = true;
  try {
    const res = await send({ type: "START_DRY_RUN" });
    if (res && res.ok) {
      await refreshState();
    } else {
      const errText = (res && res.error) || JSON.stringify(res);
      recordPopupDiag(`演练启动失败: ${errText}`);
      $("btnDryRun").disabled = false;
    }
  } catch (e) {
    recordPopupDiag(`演练启动异常: ${String((e && e.message) || e)}`);
    $("btnDryRun").disabled = false;
  }
});

$("btnTestToggle").addEventListener("click", () => {
  $("testBox").classList.toggle("hidden");
});

$("btnTestSend").addEventListener("click", async () => {
  const ans = $("testConfirmInput").value.trim().toUpperCase();
  const out = $("testResult");
  if (ans !== "YES") {
    out.textContent = "请输入 YES 确认后再发送。";
    return;
  }
  $("btnTestSend").disabled = true;
  out.textContent = "正在发送 1 条试单请求...";
  try {
    const regionId = currentConfig && !currentConfig.rotate ? currentConfig.regionId : 8;
    const res = await send({ type: "TEST_ONCE", regionId });
    if (!res || !res.ok) {
      out.textContent = `失败：${(res && res.error) || "未知错误"}`;
    } else {
      out.textContent =
        `[${res.priceText}] code=${res.code}：${res.desc}` +
        (res.orderNo ? ` | 订单号: ${res.orderNo}` : "") +
        (res.msg ? ` | 原话: ${res.msg}` : "");
    }
    await refreshState();
  } finally {
    $("btnTestSend").disabled = false;
  }
});

(async () => {
  await refreshState();
  await checkLogin();
  pollTimer = setInterval(refreshState, 1000);
})();

window.addEventListener("unload", () => {
  if (pollTimer) clearInterval(pollTimer);
});
