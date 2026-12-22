// Service Worker (MV3)：
// 1. chrome.alarms 定时在开抢前 3 分钟唤醒，自动打开或聚焦活动页
// 2. 使用 chrome.cookies + g_tk(skey) 只读校验登录态 & 单发试单（绝不加载页面清空失效 cookie）
// 3. 抢购窗口期间临时启用 declarativeNetRequest 拦截图片/媒体/字体，完成后立即移除
// 4. 维护持久化状态与日志供 Popup 随时查看与导出

import {
  FLASH_SALE, DEFAULT_REGIONS, EXPECT_REAL_COST,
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

import { serialQueue, runOrders, submit } from "./shared/orders.js";

const queueLog = serialQueue();
const queueLaunch = serialQueue();
let running = null;
const stoppedIds = new Set();
const frozen = config => ({...config, manualOnly:config.manualOnly === true, product:FLASH_SALE, ceiling:EXPECT_REAL_COST});
async function signalStatus(status, message) {
  const text = {idle:"",verify:"查单",success:"成功",manual:"手动",failed:"停止",armed:"预约"}[status];
  if (text === undefined) return;
  try {
    await chrome.action.setBadgeText({text});
    if (text && status !== "armed" && await chrome.permissions.contains({permissions:["notifications"]}))
      await chrome.notifications.create({type:"basic",iconUrl:"icons/icon128.png",title:"腾讯云预约助手 · "+text,message});
  } catch { /* 前台提示独立保留 */ }
}
async function stopForUser(msg, sender) {
  const task = await getTask();
  if (!task.id || task.id !== msg.taskId || task.targetMs !== msg.targetMs || task.tabId !== sender.tab?.id)
    throw Error("任务已变更");
  stoppedIds.add(task.id);
  if (running) running.stopped = true;
  await chrome.storage.local.set({handoffTarget:task.targetMs});
  const record = (await history())[0];
  const busy = running || unresolved(record) || (record?.targetMs === task.targetMs && record.status === "success");
  if (!running) {
    await saveTask({status:busy ? record.status === "success" ? "success" : "verify" : "manual",autoBlock:false});
    await syncResourceBlocking();
  }
  return {ok:true,busy:Boolean(busy),reason:busy ? "停止后续提交，请等待结果并核对订单" : "已停止，可手动操作"};
}
const history = async () => (await chrome.storage.local.get("orderHistory")).orderHistory || [];
const unresolved = r => r && !r.checked && ["pending", "verify"].includes(r.status);

function orderStats(record) {
  const regions = {};
  let done = 0;
  for (const a of record.attempts) {
    const r = regions[a.region] ??= {sent:0,done:0};
    r.sent++;
    if (a.elapsedMs != null) { r.done++; done++; }
    if (a.code === 1100136) r.sold = true;
  }
  const fired = record.attempts.length;
  return {fired,done,inflight:fired-done,cap:1,regions,rtt:record.attempts.at(-1)?.elapsedMs};
}

async function runOfficial(msg, sender) {
  if (running) throw Error("已有提交任务");
  const run = running = { stopped: false, tabId: sender.tab?.id };
  try {
    const task = await getTask();
    const records = await history();
    if (!task.id || task.id !== msg.taskId || !task.snapshot || task.snapshot.manualOnly ||
        stoppedIds.has(task.id) || (await chrome.storage.local.get("handoffTarget")).handoffTarget === task.targetMs)
      throw Error("本场禁止自动提交");
    if (!run.tabId || task.tabId !== run.tabId || task.targetMs !== msg.targetMs ||
        !["waiting","preparing","firing"].includes(task.status) ||
        records.some(r => unresolved(r) || r.targetMs === task.targetMs)) throw Error("任务已失效、重复或待核验");
    const g = msg.goods;
    if (g?.act_id !== FLASH_SALE.act_id || g.activity_id !== FLASH_SALE.activity_id ||
        g.type !== FLASH_SALE.type || g.price?.real_cost !== task.snapshot.ceiling || g.price.real_cost !== EXPECT_REAL_COST ||
        msg.start !== task.targetMs || !Number.isFinite(msg.offset)) throw Error("商品、价格或场次不符");
    const auth = await getAuthCookies();
    if (!auth.gtk) throw Error("未确认登录");
    const config = task.snapshot;
    const first = Number(config.regionId);
    if (!DEFAULT_REGIONS.includes(first) || first !== msg.primary) throw Error("地域配置已变化");
    const regions = config.rotate ? [first, ...DEFAULT_REGIONS.filter(x => x !== first && msg.verified?.includes(x))] : [first];
    const tab = await chrome.tabs.get(run.tabId);
    const win = await chrome.windows.get(tab.windowId);
    const record = { groups:msg.groups, visibility:msg.visibility, handoffMs:Date.now() + msg.offset - task.targetMs, active:tab.active,
      focused:win.focused, windowState:win.state, autoDiscardable:tab.autoDiscardable,
      quotaSnapshot:msg.quota, syncMethod:msg.method, precheckMs:msg.precheckMs, targetMs: task.targetMs, session: task.sessionKey, offsetMs: msg.offset,
      spreadMs: msg.spread, rttMs: msg.rtt, visible: msg.visible, qualified: true,
      status: "waiting", attempts: [], reason: "等待开窗" };
    const save = async () => {
      await chrome.storage.local.set({ orderHistory: [record, ...records.slice(0, 29)] });
      if (record.attempts.length && chrome.tabs.sendMessage) {
        chrome.tabs.sendMessage(run.tabId,{type:"ORDER_PROGRESS",targetMs:task.targetMs,
          stats:orderStats(record)}).catch(()=>{});
      }
    };
    const current = await getTask();
    if (run.stopped || stoppedIds.has(task.id) || current.id !== task.id || current.targetMs !== task.targetMs)
      throw Error("已停止");
    await save();
    await saveTask({status:"firing", stats:null});
    const anchor = Date.now()-performance.now();
    const origin = task.targetMs - anchor - msg.offset;
    const now = () => performance.now() - origin;
    if (now() < -16000) throw Error("提交调度时间异常");
    await runOrders({ record, regions, now, save, stopped: () => run.stopped || stoppedIds.has(task.id) || Math.abs(Date.now()-performance.now()-anchor)>100,
      send: id => submit(id, auth.gtk), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) });
    const count = record.attempts.length;
    await signalStatus(record.status,record.reason);
    await saveTask({status:record.status, stats:orderStats(record), autoBlock:false});
    await syncResourceBlocking();
    for (const a of record.attempts) {
      await appendLog(`正式 #${record.attempts.indexOf(a)+1} T+${a.sentMs}ms 地域 ${a.region} HTTP ${a.http ?? "-"} 业务码 ${a.code ?? "-"} 耗时 ${a.elapsedMs}ms ${a.reason}`);
    }
    await appendLog("正式场次 " + record.session + "，提交 " + count + " 次，" + record.reason);

    return {ok:true, record, stats:orderStats(record)};
  } finally { running = null; }
}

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

function appendLog(line) {
  return queueLog(() => writeLog(line));
}

async function writeLog(line) {
  const text = line.startsWith("[") ? line : `[${formatCnTime(Date.now(), false)}] ${line}`;
  const logs = await getLogs();
  if (text.includes("计时器模式") && logs.at(-1)?.slice(15) === text.slice(15)) return text;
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
  if (!task.autoBlock) {
    const { protectedTab } = await chrome.storage.session.get("protectedTab");
    if (protectedTab) {
      await chrome.tabs.update(protectedTab, {autoDiscardable:true}).catch(() => {});
      await chrome.storage.session.remove("protectedTab");
    }
  }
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
  if (task.status === "armed" && (!task.id || !task.snapshot)) {
    // 旧版预约一律继承原自动模式，不改变时间和地域。
    const snapshot = frozen({...await getConfig(),manualOnly:false});
    await saveTask({id:crypto.randomUUID(),snapshot});
  }
  // 后台中断后仅恢复显示状态，绝不重放提交。
  if (!running && task.status === "firing") {
    const r = (await history())[0];
    if (!running && r?.targetMs === task.targetMs) {
      const status = unresolved(r) ? "verify" : r.status === "success" || r.checked === "建单" ? "success" : "failed";
      await saveTask({status, autoBlock:false, stats:orderStats(r)});
      await syncResourceBlocking();
    }
  }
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
  await queueLog(() => {});
  const records = await history();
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
    `配置: ${JSON.stringify({...config,activityUrl:config.activityUrl?.split(/[?#]/)[0]})}`,
    `任务: ${JSON.stringify({ status: task.status, autoBlock: task.autoBlock, targetMs: task.targetMs, sessionKey: task.sessionKey, tabId: task.tabId })}`,
    ...records.map(r => `正式场次 ${formatCnTime(r.targetMs)}: ${JSON.stringify(r)}`),
    `演练: ${JSON.stringify(dry)}`,
    `闹钟列表: ${JSON.stringify(alarms)}`,
    `屏蔽判定: ${JSON.stringify(block)}`,
    `DNR 生效规则数: ${sessionRules.length}${rulesError ? ` (读取失败: ${rulesError})` : ""}`,
    `DNR 规则详情: ${JSON.stringify(sessionRules)}`,
    `最近 DNR 错误: ${lastDnrError || "无"}`,
    "=== 运行日志 ===",
  ];
  const safeLogs = logs.map(line => line.replace(/订单号[=：: ]*[^，| ]+/g,"订单号[隐藏]"));
  return `${header.join("\n")}\n${safeLogs.join("\n")}\n`;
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
    await appendLog(`试单返回码 ${code}`);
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
  const tabs = await chrome.tabs.query({ url: activityUrl.split("?")[0] + "*" });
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

function launchTabRunner(config, targetMs, sessionKey) {
  return queueLaunch(async () => {
    const task = await getTask();
    if (task.status !== "armed" || task.targetMs !== targetMs) return false;
    try {
      const snapshot = task.snapshot || frozen(config);
      const id = task.id || crypto.randomUUID();
      await saveTask({snapshot,id});
      return await prepareTab(snapshot, targetMs, sessionKey, id);
    } catch {
      await saveTask({status:"failed",autoBlock:false});
      await syncResourceBlocking();
      await signalStatus("failed","活动页准备失败，请查看官网");
      await appendLog("活动页准备失败，已停止本场");
      return false;
    }
  });
}

async function prepareTab(config, targetMs, sessionKey, id) {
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
  if ((await getTask()).targetMs !== targetMs) return false;
  await saveTask({ status: "preparing", tabId: tab.id, targetMs, sessionKey, autoBlock: true });
  const win = await chrome.windows.get(tab.windowId);
  if (tab.autoDiscardable) {
    await chrome.storage.session.set({protectedTab:tab.id});
    await chrome.tabs.update(tab.id, {autoDiscardable:false});
  }
  if (win.state === "minimized") await chrome.windows.update(win.id, {state:"normal"});
  await chrome.windows.update(tab.windowId, {focused:true});
  await appendLog("活动页就绪，窗口原状态 " + win.state + "，标签已丢弃 " + Boolean(tab.discarded));
  const ack = await sendToTabWithRetry(tab.id, {
    type: "RUNNER_START", id,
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
  if (["armed","preparing","waiting","firing"].includes((await getTask()).status)) throw Error("已有预约");
  const config = await getConfig();
  const targetMs = resolveTargetMs(config.sessionMode, 0, Date.now());
  if ((await chrome.storage.local.get("handoffTarget")).handoffTarget === targetMs) throw Error("本场已接管");
  if ((await history()).some(r => r.targetMs === targetMs)) throw Error("本场已有提交记录，禁止重复预约");
  await chrome.alarms.clear(ALARM_WAKE);
  const sessionKey = formatCnHHMM(targetMs);
  const wakeMs = targetMs - WAKE_LEAD_MS;
  await signalStatus("armed","已预约");
  await saveTask({ id:crypto.randomUUID(), snapshot:frozen(config), status: "armed", targetMs, sessionKey, stats: null, lastResult: null });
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
  if (running) running.stopped = true;
  await chrome.alarms.clear(ALARM_WAKE);
  await chrome.alarms.clear(ALARM_DRY_RUN);
  const [task, dry] = await Promise.all([getTask(), getDryRun()]);
  if (task.id) stoppedIds.add(task.id);
  if (running) running.stopped=true;
  const tabIds = new Set([task.tabId, dry.tabId].filter(Boolean));
  for (const tid of tabIds) {
    try {
      await chrome.tabs.sendMessage(tid, { type: "RUNNER_STOP" });
    } catch (_) {}
  }
  await saveTask({ status: "idle", targetMs: null, tabId: null, autoBlock: false });
  await saveDryRun({ active: false, stage: "idle", alarmAt: null, targetMs: null, tabId: null });
  await syncResourceBlocking();
  await signalStatus("idle","");
  await appendLog("已取消预约/停止任务");
  return await getTask();
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (running?.tabId === tabId) running.stopped = true;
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
    if (["ARM_TASK","TEST_ONCE","START_DRY_RUN"].includes(msg.type) &&
        (running || (await history()).some(unresolved))) throw Error("请先完成订单核验");
    if (msg.type === "START_DRY_RUN" || msg.type === "TEST_ONCE") {
      const task = await getTask();
      if (["preparing","waiting","firing"].includes(task.status) ||
          (task.status === "armed" && task.targetMs - Date.now() < WAKE_LEAD_MS + 90000))
        throw Error("正式场次即将开始，暂不可演练或试单");
    }
    switch (msg.type) {
      case "TAKE_OVER":
        sendResponse(await stopForUser(msg,sender));
        break;
      case "STOP_PRACTICE": {
        const dry = await getDryRun();
        if (!dry.active || dry.tabId !== sender.tab?.id) throw Error("演练已结束");
        await saveDryRun({active:false,stage:"idle",tabId:null,alarmAt:null});
        await syncResourceBlocking();
        sendResponse({ok:true,reason:"演练已停止"});
        break;
      }
      case "RUN_OFFICIAL":
        sendResponse(await runOfficial(msg, sender));
        break;
      case "CHECKED": {
        const records = await history();
        const r = records[0];
        if (sender.tab || running || !unresolved(r) || r.targetMs !== msg.targetMs ||
            !["建单","无订单"].includes(msg.result)) throw Error("核验状态已变化");
        r.checked = msg.result;
        r.checkedAt = Date.now();
        await chrome.storage.local.set({ orderHistory: records });
        await saveTask({status:msg.result === "建单" ? "success" : "failed", autoBlock:false});
        await syncResourceBlocking();
        sendResponse({ok:true});
        break;
      }
      case "GET_STATE": {
        await reconcileArmedTask();
        const [config, task, dryRun, logs, alarms] = await Promise.all([
          getConfig(),
          getTask(),
          getDryRun(),
          getLogs(),
          getAllAlarmsInfo(),
        ]);
        const record = (await history())[0];
        if (running && record?.targetMs === task.targetMs) task.stats = orderStats(record);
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
          record, running: Boolean(running),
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
            const done = msg.status === "success" || msg.status === "failed" || msg.status === "manual" || msg.status === "idle";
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
          const current = await getTask();
          if (current.id !== msg.taskId || stoppedIds.has(current.id) || current.tabId !== sender.tab?.id || current.targetMs !== msg.targetMs || running) {
            sendResponse({ok:false});
            break;
          }
          const patch = {
            status: msg.status,
            stats: msg.stats || null,
          };
          if (sender && sender.tab && sender.tab.id) patch.tabId = sender.tab.id;
          if (msg.result) patch.lastResult = msg.result;
          if (msg.status === "success" || msg.status === "failed" || msg.status === "manual" || msg.status === "idle") {
            patch.autoBlock = false;
          }
          await saveTask(patch);
          await signalStatus(msg.status,msg.status==="manual" ? "已到开场时间，请查看活动页" : "自动流程停止，请查看活动页");
          if (msg.status === "success" || msg.status === "failed" || msg.status === "manual" || msg.status === "idle") {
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
