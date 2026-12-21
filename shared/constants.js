// 共享常量配置（与根目录 seckill.py 对齐）

export const DEFAULT_ACTIVITY_URL = "https://cloud.tencent.com/act/pro/double11-202611";
export const API_BASE = "https://act-api.cloud.tencent.com";
export const DO_GOODS_URL = `${API_BASE}/dianshi/do-goods`;
export const VIP_URL = `${API_BASE}/user/get-vip-info`;
export const CHECK_AVAILABLE_PATH = "/dianshi/check-available";
export const QUERY_SECKILL_PATH = "/dianshi/query-seckill-by-date";
export const QUERY_PRICE_PATH = "/dianshi/query-price";
export const GET_NOW_PATH = "/dianshi/get-now";
export const FACE_VERIFY_URL = "https://cloud.tencent.com/act/pro/face_authentication";

export const REGION_NAMES = {
  4: "上海",
  8: "北京",
  1: "广州",
};
export const DEFAULT_REGIONS = [4, 8, 1];
export const CANDIDATE_ACTIVITY_IDS = [166111704417621, 164461404341040];

export const GOODS_PARAM = {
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

export const FLASH_SALE = {
  act_id: 1996855673581677,
  activity_id: 166111704417621,
  type: "lighthouse_v5",
  name: "轻量4核4G3M (38元/年)",
  goods_param: { ...GOODS_PARAM },
};

export const TEST_GOODS = {
  act_id: 1978929380263448,
  activity_id: 166111704417621,
  type: "lighthouse_v5",
  name: "轻量4核4G3M (109元/年·专区)",
  goods_param: { ...GOODS_PARAM },
};

export const EXPECT_REAL_COST = 3800;
export const TEST_REAL_COST = 10900;

export const SECKILL_TIMES = ["10:00", "15:00"];

export const RATE_LIMIT = 40;
export const RATE_MS = Math.floor(1000 / RATE_LIMIT);
export const INITIAL_BURST = 3;

export const ADAPT_UP = 1.5;
export const ADAPT_GAIN_MIN = 1.1;
export const ADAPT_MIN_MS = 250;
export const RTT_SAMPLES = 20;
export const CAP_FLOOR = 8;
export const CAP_CEIL = 64;

export const PRE_FIRE_MULT = 2.0;
export const PRE_FIRE_MIN_MS = 100;
export const PRE_FIRE_MAX_MS = 900;
export const ONE_WAY_FALLBACK_MS = 250;
export const SLOW_RTT_WARN_MS = 400;
export const PROBE_CAP = 5;
export const PROBE_MS = 200;
export const ADVANCE_MS = -2000;
export const WARMUP_SECONDS = 20;
export const QUIET_SECONDS = 15;
export const WAKE_LEAD_MS = 180_000; // 开抢前 3 分钟唤醒/切到前台
export const SOLD_OUT_CONFIRM = 3;

export const SESSION_PROFILES = {
  "10:00": {
    poll_ms: 25,
    duration: 10,
    cap_start: 35,
    cap_max: CAP_CEIL,
    timeout_ms: 2000,
    rate_ms: RATE_MS,
    burst: INITIAL_BURST,
  },
  "15:00": {
    poll_ms: 25,
    duration: 12,
    cap_start: 55,
    cap_max: 55,
    timeout_ms: 3000,
    rate_ms: RATE_MS,
    burst: 5,
  },
};

export const DEFAULT_PROFILE = {
  poll_ms: 25,
  duration: 10,
  cap_start: 30,
  cap_max: CAP_CEIL,
  timeout_ms: 2000,
  rate_ms: RATE_MS,
  burst: INITIAL_BURST,
};

export const CODE_OK = 0;
export const CODE_NOT_STARTED = 1101001;
export const CODE_ALREADY_BOUGHT = 1100106;
export const CODE_NO_QUALIFY = 1100107;
export const CODE_BAD_PARAM = 1100109;
export const CODE_RATE_LIMIT = 408;
export const CODE_BUSY = 1100205;
export const CODE_RATE_LIMIT_API = 1101408;
export const CODE_CONCURRENT = 1100110;
export const CODE_SOLD_OUT = 1100136;
export const CODE_FACE_VERIFY = 1100202;
export const CODE_NO_PERMISSION = 600026;
export const CODE_NOT_PAID = 1101411;

export const NO_RETRY_CODES = [
  CODE_ALREADY_BOUGHT,
  CODE_NO_QUALIFY,
  CODE_BAD_PARAM,
  CODE_SOLD_OUT,
  CODE_FACE_VERIFY,
  CODE_NO_PERMISSION,
];

export const CODE_DESC = {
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
  1100105: "商品ID不存在（act_id 写错或活动已换）",
  600003: "regionId 不是合法地域值",
  401: "参数输入错误（必填项的值不合法）",
  400: "请求参数结构不对（缺字段/字段类型错）",
  500: "服务端内部异常",
  [CODE_RATE_LIMIT_API]: "接口层限流（原话同 1100205），继续",
};

export const ALARM_WAKE = "tc_seckill_wake";
export const ALARM_DRY_RUN = "tc_seckill_dryrun";
export const DRY_RUN_LEAD_MS = 10_000;
export const DRY_RUN_COUNTDOWN_MS = 22_000;
export const DNR_RULE_ID = 9001;
export const DNR_TRACKER_RULE_ID = 9002;
export const DNR_ALL_RULE_IDS = [DNR_RULE_ID, DNR_TRACKER_RULE_ID];
export const BLOCKED_RESOURCE_TYPES = ["image", "media", "font"];
export const BLOCKED_TRACKER_DOMAINS = [
  "google-analytics.com",
  "googletagmanager.com",
  "beacon.qq.com",
  "pingjs.qq.com",
  "report.url.cn",
  "oth.eve.mdt.qq.com",
  "tam.cdn-go.cn",
  "aegis.qq.com",
  "rumt-zh.com",
];
export const DEFAULT_CONFIG = {
  rotate: true,
  regionId: 8,
  sessionMode: "auto", // "auto" | "10:00" | "15:00"
  activityUrl: DEFAULT_ACTIVITY_URL,
  manualBlock: false,
};
