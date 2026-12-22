import { DEFAULT_PROFILE as policy, DO_GOODS_URL, FLASH_SALE, CODE_DESC } from "./constants.js";

export function serialQueue() {
  let tail = Promise.resolve();
  return job => {
    const result = tail.then(job);
    tail = result.catch(() => {});
    return result;
  };
}

// 只保留已知公开提示，未知消息不持久化，避免混入账号及订单信息。
const publicMessages = new Set(["系统访问频率过快，请稍后再试", "当前系统繁忙，请稍后重试，感谢理解与支持！",
  "抱歉，秒杀尚未开始", "抱歉，当前商品已售罄，欢迎选择其他商品", "正在执行其他操作，请稍候再试"]);

export function parseWait(raw, now = Date.now()) {
  if (raw == null) return {waitState:"missing"};
  const value = raw.trim();
  const date = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d GMT$/.test(value);
  const ms = /^\d+$/.test(value) ? Number(value)*1000 : date ? Date.parse(value)-now : NaN;
  if (!Number.isSafeInteger(ms) || ms < 0) return {waitState:"invalid"};
  return {retryMs:ms, waitState:ms >= policy.windowMs ? "outside" : "valid"};
}

export function outcome({ http, code, hasOrder, error, waitState }, canSwitch, permission = null) {
  if (hasOrder && (error || code !== 0 || http < 200 || http >= 300))
    return ["verify","响应与订单标识冲突"];
  if ([1100110,1101411].includes(code)) return ["verify","订单处理中或待支付，请核验"];
  if (error) return ["verify",error];
  if (http === 429 || [408,1101408,1100205].includes(code)) {
    // 暂无官方许可映射。禁止从响应文本、页面消息或等待头推断许可。
    if (permission?.allowed === true && permission.noOrder === true && waitState === "valid")
      return ["limitedRetry","平台明确允许等待后重试"];
    return ["failed", code === 1100205 ? "系统繁忙，本场停止" : "平台限流，本场停止"];
  }
  if (http < 200 || http >= 300) return ["verify","HTTP 异常"];
  if (code === 0 && hasOrder) return ["success", "已建单，请核对订单"];
  if (code === 1101001) return ["retry", "尚未开始"];
  if (code === 1100136) return [canSwitch ? "switch" : "failed", "地域售罄"];

  if ([1100106,1100107,1100109,1100202,600026].includes(code)) return ["failed", CODE_DESC[code]];
  return ["verify",
    code === 0 ? "成功响应缺少订单标识" : "未知返回码"];
}

export async function submit(regionId, gtk, request = fetch) {
  const { activity_id, act_id, type, goods_param } = FLASH_SALE;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), policy.timeout_ms);
  const result = {};
  const start = performance.now();
  try {
    const response = await request(DO_GOODS_URL, {
      method: "POST", credentials: "include", redirect: "error", signal: controller.signal,
      headers: { "Content-Type": "application/json", "x-csrf-token": gtk },
      body: JSON.stringify({ activity_id, preview: 0,
        goods: [{ act_id, type, goods_param: { ...goods_param, regionId } }],
        agent_channel: { fromChannel: "", fromSales: "", fromUrl: "", isAgentClient: false } })
    });
    result.http = response.status;
    Object.assign(result, parseWait(response.headers.get("Retry-After")));
    result.headersMs = Math.round(performance.now() - start);
    const data = await response.json();
    result.code = Number.isSafeInteger(data?.code) ? data.code : null;
    if (data?.msg) result.message = publicMessages.has(data.msg) ? data.msg : "未收录提示，已隐藏";
    result.hasOrder = Array.isArray(data?.data?.deal_names) && Boolean(data.data.deal_names[0]);
  } catch {
    result.error = controller.signal.aborted ? "请求超时" : result.http ? "无法解析响应" : "网络异常";
  } finally { clearTimeout(timer); }
  return result;
}

// 只在明确未建单时重试。未完成的持久化意图在重启后按待核验处理。
export async function runOrders({ record, regions, now, save, send, stopped, sleep, permissionFor = () => null }) {
  const finish = async (status, reason) => {
    Object.assign(record, { status, reason });
    await save(record);
    return record;
  };
  let next = 0, index = 0, limited = false;
  while (record.attempts.length < policy.attempts) {
    while (!stopped() && now() < next) await sleep(Math.min(200, Math.max(1, next - now())));
    if (stopped()) return finish("failed", "已停止");
    if (now() >= policy.windowMs) return finish("failed", "已过提交窗口");
    const item = { region: regions[index], intentMs: Math.round(now()) };
    record.attempts.push(item);
    record.status = "pending";
    record.reason = "已记录提交意图，等待结果";
    await save(record);
    const start = now();
    if (stopped() || start >= policy.windowMs) {
      record.attempts.pop();
      return finish("failed", stopped() ? "已停止" : "已过提交窗口");
    }
    item.sentMs = Math.round(start);
    const result = await send(item.region);
    Object.assign(item, result, { elapsedMs: Math.round(now() - start) });
    const [action, reason] = outcome(result, index + 1 < regions.length, limited ? null : permissionFor(result));
    item.reason = reason;
    if (action === "limitedRetry") limited = true;
    if (!["retry", "switch","limitedRetry"].includes(action)) return finish(action, reason);
    if (result.waitState === "invalid") return finish("failed","等待时间无效，停止提交");
    if (action === "switch") index++;
    if (record.attempts.length >= policy.attempts) return finish("failed", reason + "，次数已用完");
    const wait = Math.max(policy.waits[record.attempts.length - 1], result.retryMs || 0);
    next = now() + wait;
    if (next >= policy.windowMs) return finish("failed", reason + "，等待将超出窗口");
    record.status = "waiting";
    record.reason = reason + "，等待 " + wait + "ms";
    await save(record);
  }
}
