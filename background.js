// Service Worker (MV3)：
// 1. chrome.alarms 定时在开抢前 3 分钟唤醒，自动打开或聚焦活动页
// 2. 使用 chrome.cookies + g_tk(skey) 只读校验登录态 & 单发试单（绝不加载页面清空失效 cookie）
// 3. 抢购窗口期间临时启用 declarativeNetRequest 拦截图片/媒体/字体，完成后立即移除
// 4. 维护持久化状态与日志供 Popup 随时查看与导出

import {
  ALARM_DRY_RUN,
  ALARM_WAKE,
  API_BASE,
  CODE_DESC,
  CODE_OK,
  DEFAULT_CONFIG,
  DNR_ALL_RULE_IDS,
  DO_GOODS_URL,
  DRY_RUN_COUNTDOWN_MS,
  DRY_RUN_LEAD_MS,
  QUERY_PRICE_PATH,
  TEST_GOODS,
  TEST_REAL_COST,
  VIP_URL,
  WAKE_LEAD_MS,
} from "./shared/constants.js";
import {
  buildBlockingRules,
  evaluateArmedTask,
  fmtPrice,
  formatCnHHMM,
  formatCnTime,
  gtkOf,
  loginState,
  resolveBlockState,
  resolveTargetMs,
} from "./shared/utils.js";

const STORAGE_KEYS = {
  config: "tc_config",
  task: "tc_task",
  dryRun: "tc_dryrun",
  logs: "tc_logs",
};

const MAX_LOGS = 400;

async function getConfig() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.config);
  return { ...DEFAULT_CONFIG, ...(res[STORAGE_KEYS.config] || {}) };
}

async function saveConfig(partial) {
  const next = { ...(await getConfig()), ...partial };
  await chrome.storage.local.set({ [STORAGE_KEYS.config]: next });
  return next;
}

async function getTask() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.task);
  return res[STORAGE_KEYS.task] || {
    status: "idle", // idle | armed | preparing | waiting | firing | success | failed
    targetMs: null,
    sessionKey: "",
    tabId: null,
    autoBlock: false,
    stats: null,
    lastResult: null,
  };
}

async function saveTask(partial) {
  const next = { ...(await getTask()), ...partial };
  await chrome.storage.local.set({ [STORAGE_KEYS.task]: next });
  return next;
}

async function getDryRun() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.dryRun);
  return res[STORAGE_KEYS.dryRun] || { active: false, stage: "idle", alarmAt: null, tabId: null };
}

async function saveDryRun(partial) {
  const next = { ...(await getDryRun()), ...partial };
  await chrome.storage.local.set({ [STORAGE_KEYS.dryRun]: next });
  return next;
}

async function getLogs() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.logs);
  return Array.isArray(res[STORAGE_KEYS.logs]) ? res[STORAGE_KEYS.logs] : [];
}

async function appendLog(line) {
  const text = line.startsWith("[") ? line : `[${formatCnTime(Date.now(), false)}] ${line}`;
  const logs = await getLogs();
  logs.push(text);
  while (logs.length > MAX_LOGS) logs.shift();
  await chrome.storage.local.set({ [STORAGE_KEYS.logs]: logs });
  return text;
}

let lastDnrError = null;

async function applyBlockingRules(enabled) {
  try {
    if (enabled) {
      const rules = buildBlockingRules();
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: DNR_ALL_RULE_IDS,
        addRules: rules,
      });
    } else {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: DNR_ALL_RULE_IDS,
      });
    }
    const active = await chrome.declarativeNetRequest.getSessionRules();
    lastDnrError = null;
    return { ok: true, ruleCount: active.length, ruleIds: active.map((r) => r.id) };
  } catch (e) {
    const errMsg = String((e && e.message) || e);
    lastDnrError = errMsg;
    await appendLog(`!! DNR 规则更新失败: ${errMsg}`);
    return { ok: false, error: errMsg, ruleCount: 0, ruleIds: [] };
  }
}

async function syncResourceBlocking() {
  const [config, task, dry] = await Promise.all([getConfig(), getTask(), getDryRun()]);
  const effectiveTask = dry && dry.active && dry.stage === "running"
    ? { ...task, autoBlock: true }
    : task;
  const blockState = resolveBlockState(config, effectiveTask);
  const dnr = await applyBlockingRules(blockState.enabled);
  return { ...blockState, dnr };
}

async function getAllAlarmsInfo() {
  try {
    const alarms = await chrome.alarms.getAll();
    return alarms.map((a) => ({
      name: a.name,
      scheduledTime: a.scheduledTime,
      scheduledTimeCn: formatCnTime(a.scheduledTime),
    }));
  } catch (e) {
    return [{ error: String((e && e.message) || e) }];
  }
}

async function reconcileArmedTask() {
  const task = await getTask();
  if (task.status !== "armed" || !task.targetMs) return { action: "ignore" };
  let alarm = null;
  try {
    alarm = await chrome.alarms.get(ALARM_WAKE);
  } catch (_) {}
  const check = evaluateArmedTask(task, alarm, Date.now(), WAKE_LEAD_MS);
  if (check.action === "expired") {
    await chrome.alarms.clear(ALARM_WAKE);
    await saveTask({ status: "failed", autoBlock: false });
    await syncResourceBlocking();
    await appendLog(`!! 已预约场次 ${formatCnTime(task.targetMs)} 已过期，已重置任务状态`);
  } else if (check.action === "launch_now") {
    await chrome.alarms.clear(ALARM_WAKE);
    await appendLog(`检测到已进入开抢窗口（${formatCnTime(task.targetMs)}），立即补拉起活动页`);
    const config = await getConfig();
    await launchTabRunner(config, task.targetMs, task.sessionKey);
  } else if (check.action === "rearm") {
    await chrome.alarms.create(ALARM_WAKE, { when: check.expectedWakeMs });
    await appendLog(
      `检测到唤醒闹钟${check.reason === "missing" ? "丢失" : "时间偏差"}，已自动补建：${formatCnTime(check.expectedWakeMs)}`
    );
  }
  return check;
}

async function buildDiagnosticExport() {
  const [config, task, dry, logs, alarms] = await Promise.all([
    getConfig(),
    getTask(),
    getDryRun(),
    getLogs(),
    getAllAlarmsInfo(),
  ]);
  const effectiveTask = dry && dry.active && dry.stage === "running"
    ? { ...task, autoBlock: true }
    : task;
  const block = resolveBlockState(config, effectiveTask);
  let sessionRules = [];
  let rulesError = null;
  try {
    sessionRules = await chrome.declarativeNetRequest.getSessionRules();
  } catch (e) {
    rulesError = String((e && e.message) || e);
  }
  const manifest = chrome.runtime.getManifest();
  const header = [
    "=== 腾讯云抢购助手 诊断日志 ===",
    `导出时间 (UTC+8): ${formatCnTime(Date.now())}`,
    `扩展版本: ${manifest.version}`,
    `配置: ${JSON.stringify(config)}`,
    `任务: ${JSON.stringify({ status: task.status, autoBlock: task.autoBlock, targetMs: task.targetMs, sessionKey: task.sessionKey, tabId: task.tabId })}`,
    `演练: ${JSON.stringify(dry)}`,
    `闹钟列表: ${JSON.stringify(alarms)}`,
    `屏蔽判定: ${JSON.stringify(block)}`,
    `DNR 生效规则数: ${sessionRules.length}${rulesError ? ` (读取失败: ${rulesError})` : ""}`,
    `DNR 规则详情: ${JSON.stringify(sessionRules)}`,
    `最近 DNR 错误: ${lastDnrError || "无"}`,
    "=== 运行日志 ===",
  ];
  return `${header.join("\n")}\n${logs.join("\n")}\n`;
}

async function getAuthCookies() {
  const cookies = await chrome.cookies.getAll({ url: "https://cloud.tencent.com" });
  let skey = null;
  let uin = null;
  for (const ck of cookies) {
    if ((ck.name === "skey" || ck.name === "p_skey") && ck.value && !skey) {
      skey = ck.value;
    }
    if (ck.name === "uin" && ck.value) uin = ck.value;
  }
  return { count: cookies.length, skey, uin, gtk: skey ? gtkOf(skey) : null };
}

/** 只打 get-vip-info 校验登录态，不打开页面，防止失效 cookie 被清空。 */
async function checkLoginReadOnly() {
  const auth = await getAuthCookies();
  if (!auth.skey) {
    return {
      state: "missing",
      cookieCount: auth.count,
      hasSkey: false,
      hasUin: Boolean(auth.uin),
      detail: `共 ${auth.count} 条 cookie，缺 skey`,
    };
  }
  try {
    const resp = await fetch(VIP_URL, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "x-csrf-token": auth.gtk || "",
      },
      body: "{}",
    });
    const r = await resp.json();
    const st = loginState(r);
    return {
      state: st,
      cookieCount: auth.count,
      hasSkey: true,
      hasUin: Boolean(auth.uin),
      code: r && r.code,
      detail: r && (r.msg || r.code) !== undefined ? String(r.msg || r.code).slice(0, 60) : "",
    };
  } catch (e) {
    return {
      state: "unknown",
      cookieCount: auth.count,
      hasSkey: true,
      hasUin: Boolean(auth.uin),
      detail: String((e && e.message) || e).slice(0, 80),
    };
  }
}

/** 单发 1 条 109 元专区试单（绝不跑并发，防止触发风控）。 */
async function testOnceOrder(regionId) {
  const auth = await getAuthCookies();
  if (!auth.gtk) {
    return { ok: false, error: "当前浏览器未找到有效 skey，请先登录腾讯云" };
  }
  const goods = {
    ...TEST_GOODS,
    goods_param: { ...TEST_GOODS.goods_param, regionId: Number(regionId || 8) },
  };
  let priceText = "价格未知";
  let priceMismatch = false;
  try {
    const pr = await fetch(`${API_BASE}${QUERY_PRICE_PATH}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", "x-csrf-token": auth.gtk },
      body: JSON.stringify({
        activity_id: Number(goods.activity_id),
        goods: [{ act_id: Number(goods.act_id), type: goods.type, goods_param: goods.goods_param }],
        preview: 0,
      }),
    });
    const pj = await pr.json();
    const items = Array.isArray(pj && pj.data) ? pj.data : [];
    const hit = items.find((x) => Number(x.act_id || 0) === Number(goods.act_id));
    priceText = fmtPrice(hit);
    if (hit && hit.real_cost !== TEST_REAL_COST) priceMismatch = true;
  } catch (_) {}

  try {
    const resp = await fetch(DO_GOODS_URL, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", "x-csrf-token": auth.gtk },
      body: JSON.stringify({
        activity_id: Number(goods.activity_id),
        goods: [{ act_id: Number(goods.act_id), type: goods.type, goods_param: goods.goods_param }],
        agent_channel: { fromChannel: "", fromSales: "", fromUrl: "", isAgentClient: false },
        preview: 0,
      }),
    });
    const r = await resp.json();
    const code = r ? r.code : null;
    const msg = r && r.msg ? String(r.msg) : "";
    const orderNo = r && r.data && Array.isArray(r.data.deal_names) ? r.data.deal_names[0] : null;
    const desc = code === CODE_OK ? "下单成功（请立即去控制台取消订单，不要付款）" : (CODE_DESC[code] || "未识别返回码");
    await appendLog(`试单（单发 1 条）: code=${code} ${desc}${orderNo ? ` 订单号=${orderNo}` : ""}${msg ? ` | ${msg}` : ""}`);
    return { ok: true, code, desc, msg, orderNo, priceText, priceMismatch };
  } catch (e) {
    return { ok: false, error: `请求失败: ${String((e && e.message) || e).slice(0, 100)}` };
  }
}

async function waitTabComplete(tabId, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab && tab.status === "complete") return tab;
    } catch (_) {
      return null;
    }
    await new Promise((res) => setTimeout(res, 250));
  }
  return null;
}

async function findOrOpenActivityTab(activityUrl, shouldReload = false) {
  const tabs = await chrome.tabs.query({ url: "https://cloud.tencent.com/act/pro/*" });
  let tab = tabs[0] || null;
  if (!tab) {
    tab = await chrome.tabs.create({ url: activityUrl, active: true });
    await waitTabComplete(tab.id, 25000);
  } else {
    try {
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch (_) {}
    await chrome.tabs.update(tab.id, { active: true });
    if (shouldReload) {
      await chrome.tabs.reload(tab.id);
      await waitTabComplete(tab.id, 25000);
    }
  }
  return tab;
}

async function sendToTabWithRetry(tabId, msg, retries = 10) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, msg);
      if (res) return res;
    } catch (_) {}
    await new Promise((res) => setTimeout(res, 300));
  }
  return null;
}

async function launchTabRunner(config, targetMs, sessionKey) {
  await saveTask({ status: "preparing", targetMs, sessionKey, autoBlock: true });
  await syncResourceBlocking();
  await appendLog(`唤醒活动页，自动开启屏蔽并准备执行 ${sessionKey} 场（目标 ${formatCnTime(targetMs)} UTC+8）`);
  const tab = await findOrOpenActivityTab(config.activityUrl, true);
  if (!tab || !tab.id) {
    await saveTask({ status: "failed", autoBlock: false });
    await syncResourceBlocking();
    await appendLog("!! 打开活动页失败");
    return false;
  }
  await saveTask({ status: "preparing", tabId: tab.id, targetMs, sessionKey, autoBlock: true });
  const ack = await sendToTabWithRetry(tab.id, {
    type: "RUNNER_START",
    config,
    targetMs,
    sessionKey,
  });
  if (!ack || !ack.ok) {
    await saveTask({ status: "failed", autoBlock: false });
    await syncResourceBlocking();
    await appendLog("!! 无法连接活动页脚本，请确认页面地址匹配 /act/pro/*");
    return false;
  }
  return true;
}

async function armTask() {
  await chrome.alarms.clear(ALARM_WAKE);
  const config = await getConfig();
  const targetMs = resolveTargetMs(config.sessionMode, 0, Date.now());
  const sessionKey = formatCnHHMM(targetMs);
  const wakeMs = targetMs - WAKE_LEAD_MS;
  await saveTask({ status: "armed", targetMs, sessionKey, stats: null, lastResult: null });
  await appendLog(`已预约 ${formatCnTime(targetMs)} (UTC+8) 场次`);

  if (Date.now() >= wakeMs) {
    await launchTabRunner(config, targetMs, sessionKey);
  } else {
    chrome.alarms.create(ALARM_WAKE, { when: wakeMs });
    await appendLog(`将于 ${formatCnTime(wakeMs)} (开抢前 3 分钟) 自动打开/切到活动页`);
  }
  return await getTask();
}

async function launchDryRunRunner() {
  const config = await getConfig();
  const targetMs = Date.now() + DRY_RUN_COUNTDOWN_MS;
  await saveDryRun({ active: true, stage: "running", targetMs });
  await syncResourceBlocking();
  await appendLog(`【演练】闹钟已唤醒，自动开启屏蔽并拉起活动页（全程 preview=1，绝不下单）`);
  const tab = await findOrOpenActivityTab(config.activityUrl, true);
  if (!tab || !tab.id) {
    await saveDryRun({ active: false, stage: "idle", alarmAt: null, tabId: null });
    await syncResourceBlocking();
    await appendLog("!! 【演练】打开活动页失败");
    return false;
  }
  await saveDryRun({ active: true, stage: "running", tabId: tab.id, targetMs });
  const ack = await sendToTabWithRetry(tab.id, {
    type: "RUNNER_START",
    config,
    targetMs,
    sessionKey: "演练",
    dryRun: true,
  });
  if (!ack || !ack.ok) {
    await saveDryRun({ active: false, stage: "idle", alarmAt: null, tabId: null });
    await syncResourceBlocking();
    await appendLog("!! 【演练】无法连接活动页脚本，请确认页面匹配 /act/pro/*");
    return false;
  }
  return true;
}

async function startDryRun() {
  await chrome.alarms.clear(ALARM_DRY_RUN);
  const when = Date.now() + DRY_RUN_LEAD_MS;
  await saveDryRun({ active: true, stage: "armed", alarmAt: when, targetMs: null, tabId: null });
  chrome.alarms.create(ALARM_DRY_RUN, { when });
  const realAlarm = await chrome.alarms.get(ALARM_DRY_RUN);
  const realAt = realAlarm && realAlarm.scheduledTime ? realAlarm.scheduledTime : when;
  await saveDryRun({ alarmAt: realAt });
  await appendLog(
    `【演练】已创建独立闹钟，将于 ${formatCnTime(realAt)} 自动唤醒并跑完全流程（不下单、不影响正式预约）`
  );
  return await getDryRun();
}

async function cancelTask() {
  await chrome.alarms.clear(ALARM_WAKE);
  await chrome.alarms.clear(ALARM_DRY_RUN);
  const [task, dry] = await Promise.all([getTask(), getDryRun()]);
  const tabIds = new Set([task.tabId, dry.tabId].filter(Boolean));
  for (const tid of tabIds) {
    try {
      await chrome.tabs.sendMessage(tid, { type: "RUNNER_STOP" });
    } catch (_) {}
  }
  await saveTask({ status: "idle", targetMs: null, tabId: null, autoBlock: false });
  await saveDryRun({ active: false, stage: "idle", alarmAt: null, targetMs: null, tabId: null });
  await syncResourceBlocking();
  await appendLog("已取消预约/停止任务");
  return await getTask();
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const [task, dry] = await Promise.all([getTask(), getDryRun()]);
  let changed = false;
  if (task.tabId === tabId && (task.status === "preparing" || task.status === "waiting" || task.status === "firing")) {
    await saveTask({ status: "failed", tabId: null, autoBlock: false });
    await appendLog("!! 运行中的活动页标签已被关闭，任务已停止");
    changed = true;
  }
  if (dry.active && dry.tabId === tabId) {
    await saveDryRun({ active: false, stage: "idle", alarmAt: null, tabId: null });
    await appendLog("!! 【演练】活动页标签已被关闭，演练已停止");
    changed = true;
  }
  if (changed) await syncResourceBlocking();
});

chrome.runtime.onInstalled.addListener(async () => {
  await syncResourceBlocking();
  await reconcileArmedTask();
});

chrome.runtime.onStartup.addListener(async () => {
  await syncResourceBlocking();
  await reconcileArmedTask();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (!alarm) return;
  if (alarm.name === ALARM_DRY_RUN) {
    const dry = await getDryRun();
    if (!dry.active) return;
    await launchDryRunRunner();
    return;
  }
  if (alarm.name !== ALARM_WAKE) return;
  const task = await getTask();
  if (task.status !== "armed" || !task.targetMs) return;
  const config = await getConfig();
  await launchTabRunner(config, task.targetMs, task.sessionKey);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;
  (async () => {
    switch (msg.type) {
      case "GET_STATE": {
        await reconcileArmedTask();
        const [config, task, dryRun, logs, alarms] = await Promise.all([
          getConfig(),
          getTask(),
          getDryRun(),
          getLogs(),
          getAllAlarmsInfo(),
        ]);
        const effectiveTask = dryRun && dryRun.active && dryRun.stage === "running"
          ? { ...task, autoBlock: true }
          : task;
        sendResponse({
          ok: true,
          config,
          task,
          dryRun,
          alarms,
          block: resolveBlockState(config, effectiveTask),
          logs: logs.slice(-80),
        });
        break;
      }
      case "START_DRY_RUN": {
        const dryRun = await startDryRun();
        sendResponse({ ok: true, dryRun, alarms: await getAllAlarmsInfo() });
        break;
      }
      case "TOGGLE_BLOCK": {
        const [config, task] = await Promise.all([getConfig(), getTask()]);
        const cur = resolveBlockState(config, task);
        let nextConfig = config;
        let nextTask = task;
        if (cur.enabled) {
          nextConfig = await saveConfig({ manualBlock: false });
          if (task.autoBlock) {
            nextTask = await saveTask({ autoBlock: false });
          }
        } else {
          nextConfig = await saveConfig({ manualBlock: true });
        }
        const block = await syncResourceBlocking();
        if (block.dnr && block.dnr.ok) {
          if (block.enabled) {
            await appendLog(`已手动开启资源屏蔽（DNR 生效 ${block.dnr.ruleCount} 条规则: [${block.dnr.ruleIds.join(",")}]）`);
          } else {
            await appendLog(`已手动关闭资源屏蔽（DNR 剩余 ${block.dnr.ruleCount} 条规则）`);
          }
        } else {
          await appendLog(`!! 资源屏蔽切换异常: ${(block.dnr && block.dnr.error) || "未知"}`);
        }
        sendResponse({ ok: true, config: nextConfig, task: nextTask, block });
        break;
      }
      case "APPEND_LOG": {
        if (msg.line) await appendLog(String(msg.line).slice(0, 400));
        sendResponse({ ok: true });
        break;
      }
      case "SAVE_CONFIG": {
        const nextConfig = await saveConfig(msg.config || {});
        const block = await syncResourceBlocking();
        sendResponse({ ok: true, config: nextConfig, block });
        break;
      }
      case "CHECK_LOGIN":
        sendResponse({ ok: true, login: await checkLoginReadOnly() });
        break;
      case "TEST_ONCE":
        sendResponse(await testOnceOrder(msg.regionId));
        break;
      case "ARM_TASK":
        sendResponse({ ok: true, task: await armTask() });
        break;
      case "CANCEL_TASK":
        sendResponse({ ok: true, task: await cancelTask() });
        break;
      case "OPEN_ACTIVITY": {
        const cfg = await getConfig();
        await findOrOpenActivityTab(cfg.activityUrl, false);
        sendResponse({ ok: true });
        break;
      }
      case "ENSURE_FOREGROUND": {
        if (sender && sender.tab && sender.tab.id) {
          try {
            await chrome.windows.update(sender.tab.windowId, { focused: true });
          } catch (_) {}
          try {
            await chrome.tabs.update(sender.tab.id, { active: true });
          } catch (_) {}
        }
        sendResponse({ ok: true });
        break;
      }
      case "EXPORT_LOGS":
        sendResponse({ ok: true, text: await buildDiagnosticExport() });
        break;
      case "RUNNER_EVENT": {
        if (msg.kind === "LOG" && msg.line) {
          await appendLog(msg.line);
        } else if (msg.dryRun) {
          // 演练事件只更新 tc_dryrun，绝不覆盖正式预约的 tc_task
          if (msg.kind === "STATUS") {
            const done = msg.status === "success" || msg.status === "failed" || msg.status === "idle";
            await saveDryRun({
              active: !done,
              stage: done ? "idle" : "running",
              alarmAt: done ? null : (await getDryRun()).alarmAt,
              tabId: done ? null : ((sender && sender.tab && sender.tab.id) || (await getDryRun()).tabId),
            });
            if (done) await syncResourceBlocking();
          }
        } else if (msg.kind === "PROGRESS") {
          await saveTask({ stats: msg.stats || null, status: msg.status || "firing" });
        } else if (msg.kind === "STATUS") {
          const patch = {
            status: msg.status,
            stats: msg.stats || null,
          };
          if (sender && sender.tab && sender.tab.id) patch.tabId = sender.tab.id;
          if (msg.result) patch.lastResult = msg.result;
          if (msg.status === "success" || msg.status === "failed" || msg.status === "idle") {
            patch.autoBlock = false;
          }
          await saveTask(patch);
          if (msg.status === "success" || msg.status === "failed" || msg.status === "idle") {
            await syncResourceBlocking();
          }
        }
        sendResponse({ ok: true });
        break;
      }
      default:
        sendResponse({ ok: false, error: `未知消息: ${msg.type}` });
    }
  })().catch((e) => {
    sendResponse({ ok: false, error: String((e && e.message) || e) });
  });
  return true;
});
