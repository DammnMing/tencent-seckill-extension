import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  CODE_ALREADY_BOUGHT,
  CODE_NO_PERMISSION,
  DEFAULT_REGIONS,
  RATE_LIMIT,
  RATE_MS,
  SESSION_PROFILES,
} from "../shared/constants.js";
import {
  buildBlockingRules,
  calcCap,
  calcPreFire,
  cnToEpochMs,
  evaluateArmedTask,
  findNearestTimeMs,
  fmtPrice,
  formatCnTime,
  gtkOf,
  loginState,
  median,
  qualifyBlocked,
  regionName,
  resolveBlockState,
  resolveTargetMs,
  sessionProfile,
} from "../shared/utils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, "..");

function loadMainWorld(overrides = {}) {
  const code = fs.readFileSync(path.join(EXT_DIR, "page/main_world.js"), "utf8");
  let fakeNow = 1000;
  const fetchCalls = [];
  const nextResponses = [];
  const listeners = [];

  const sandbox = {
    console,
    Date: Object.assign(function (...args) {
      return args.length ? new Date(...args) : new Date(fakeNow);
    }, Date, { now: () => fakeNow }),
    performance: { now: () => fakeNow },
    setTimeout,
    clearTimeout,
    AbortController: class {
      constructor() {
        this.signal = { aborted: false };
      }
      abort() {
        this.signal.aborted = true;
      }
    },
    fetch: (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : {};
      fetchCalls.push({
        url,
        headers: opts.headers,
        preview: body.preview,
        regionId: body.goods && body.goods[0] && body.goods[0].goods_param && body.goods[0].goods_param.regionId,
        at: fakeNow,
      });
      const next = nextResponses.length ? nextResponses.shift() : { code: 1100205, msg: "busy" };
      if (next && next.__reject) return Promise.reject(next.__reject);
      return Promise.resolve({
        headers: { get: () => null },
        json: () => Promise.resolve(next),
      });
    },
    document: { cookie: "skey=@test123; uin=o100", documentElement: { innerHTML: "" } },
    location: { origin: "https://cloud.tencent.com", href: "https://cloud.tencent.com/act/pro/double11-202611" },
    XMLHttpRequest: class {
      setRequestHeader() {}
    },
    addEventListener: (type, fn) => {
      if (type === "message") listeners.push(fn);
    },
    postMessage: () => {},
    ...overrides,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox, { filename: "main_world.js" });
  return {
    api: sandbox.__tcSeckill,
    sandbox,
    fetchCalls,
    nextResponses,
    advance: (ms) => {
      fakeNow += ms;
    },
    getNow: () => fakeNow,
  };
}

const flush = () => new Promise((r) => setImmediate(r));

test("manifest.json references valid files", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(fs.existsSync(path.join(EXT_DIR, manifest.background.service_worker)));
  assert.ok(fs.existsSync(path.join(EXT_DIR, manifest.action.default_popup)));
  for (const iconPath of Object.values(manifest.icons)) {
    assert.ok(fs.existsSync(path.join(EXT_DIR, iconPath)), `missing icon ${iconPath}`);
  }
  for (const cs of manifest.content_scripts) {
    for (const js of cs.js) {
      assert.ok(fs.existsSync(path.join(EXT_DIR, js)), `missing content script ${js}`);
    }
  }
});

test("constants sanity matches core strategy", () => {
  assert.deepEqual(DEFAULT_REGIONS, [4, 8, 1]);
  assert.equal(RATE_LIMIT, 40);
  assert.equal(RATE_MS, 25);
  assert.equal(SESSION_PROFILES["10:00"].cap_start, 35);
  assert.equal(SESSION_PROFILES["15:00"].cap_start, 55);
  assert.equal(SESSION_PROFILES["15:00"].burst, 5);
});

test("shared utils: gtk, loginState, qualifyBlocked, math, timezone", () => {
  assert.equal(gtkOf(""), null);
  assert.match(gtkOf("@abcDEF123"), /^\d+$/);
  assert.equal(loginState({ code: 0 }), "ok");
  assert.equal(loginState({ code: "CSRF-ERROR" }), "csrf");
  assert.equal(loginState({ code: "NOT-LOGINED" }), "not-logged");
  assert.equal(loginState({ code: 200 }), "unknown");
  assert.equal(loginState({ code: true }), "unknown");
  assert.equal(qualifyBlocked(0), true);
  assert.equal(qualifyBlocked(1), false);
  assert.equal(qualifyBlocked(null), false);
  assert.equal(median([30, null, 10, 20]), 20);
  assert.equal(median([40, 10, 20, 30]), 25);
  assert.equal(calcPreFire(null), 500);
  assert.equal(calcPreFire(20), 100);
  assert.equal(calcPreFire(64), 100); // 真实网络往返 64ms -> 提前量收紧到 100ms
  assert.equal(calcPreFire(5000), 900);
  assert.deepEqual(calcCap(35, 100, null, 64, 8, 35), [52, "probe"]);
  assert.deepEqual(calcCap(64, 500, [45, 200], 64, 8, 35), [35, "saturated"]);
  assert.deepEqual(calcCap(64, 500, [64, 500], 64, 8, 35), [64, "hold"]);
  assert.equal(sessionProfile("15:00").timeout_ms, 3000);
  assert.equal(regionName("4"), "上海");
  assert.equal(fmtPrice({ real_cost: 3800, total_cost: 78000 }), "活动价 38.00 元 / 日常价 780.00 元");
  assert.ok(CODE_ALREADY_BOUGHT === 1100106 && CODE_NO_PERMISSION === 600026);

  // 2026-11-11 10:30:00 UTC+8
  const nowMs = cnToEpochMs(2026, 10, 11, 10, 30, 0);
  assert.equal(formatCnTime(findNearestTimeMs(0, nowMs)), "2026-11-11 15:00:00");
  assert.equal(formatCnTime(resolveTargetMs("10:00", 0, nowMs)), "2026-11-12 10:00:00");
  assert.equal(formatCnTime(resolveTargetMs("15:00", 0, nowMs)), "2026-11-11 15:00:00");
});

test("main_world: pickCsrfHeader supports Headers, array, plain object", () => {
  const { api } = loadMainWorld();
  assert.equal(api.pickCsrfHeader({ get: (k) => (k === "x-csrf-token" ? "h1" : null) }), "h1");
  assert.equal(api.pickCsrfHeader([["X-CSRF-Token", "h2"]]), "h2");
  assert.equal(api.pickCsrfHeader({ "X-Csrf-Token": "h3" }), "h3");
  assert.equal(api.pickCsrfHeader({ authorization: "none" }), null);
  assert.equal(api.ensureCsrf(true), gtkOf("@test123"));
});

test("main_world: continuous token bucket preserves remainder under jitter", async () => {
  const { api, fetchCalls, advance } = loadMainWorld();
  const engine = api.createFireEngine();
  const base = {
    url: "https://act-api.cloud.tencent.com/dianshi/do-goods",
    activity_id: 1,
    act_id: 2,
    type: "lighthouse_v5",
    goods_param: { regionId: 8 },
    regions: [4, 8, 1],
    sold_code: 1100136,
    sold_confirm: 3,
    ok: 0,
    noretry: [1100106],
    preview: 0,
    ramped: true,
    cap: 55,
    batch: 55,
    rate_ms: 25,
    burst: 5,
    timeout_ms: 2000,
    reset: true,
    stop: false,
  };
  engine.step(base);
  assert.equal(fetchCalls.length, 5);
  await flush();

  const deltas = [17, 33, 21, 19, 35, 20, 30, 25, 18, 32, 22, 28, 20, 30, 25, 25]; // sum=400ms => +16
  for (const d of deltas) {
    advance(d);
    engine.step({ ...base, reset: false });
    await flush();
  }
  assert.equal(fetchCalls.length, 21);
});

test("main_world: probe->ramped burst switch, sold-out debounce, catch accounting, reset", async () => {
  const { api, fetchCalls, nextResponses, advance } = loadMainWorld();
  const engine = api.createFireEngine();
  const probe = {
    url: "https://act-api.cloud.tencent.com/dianshi/do-goods",
    activity_id: 1,
    act_id: 2,
    type: "lighthouse_v5",
    goods_param: { regionId: 8 },
    regions: [4],
    sold_code: 1100136,
    sold_confirm: 3,
    ok: 0,
    noretry: [1100106],
    preview: 1,
    ramped: false,
    cap: 5,
    batch: 1,
    rate_ms: 0,
    burst: 3,
    timeout_ms: 2000,
    reset: true,
    stop: false,
  };
  engine.step(probe);
  await flush();
  advance(200);
  engine.step({ ...probe, reset: false, ramped: true, preview: 0, cap: 35, batch: 35, rate_ms: 25, burst: 3 });
  await flush();
  assert.deepEqual(fetchCalls.map((c) => c.preview), [1, 0, 0, 0]);

  // Reset and test sold-out debounce + catch accounting
  const base = { ...probe, ramped: true, preview: 0, cap: 10, batch: 1, rate_ms: 0, burst: 1 };
  nextResponses.push({ code: 1100136, msg: "sold1" });
  let r = engine.step({ ...base, reset: true });
  await flush();
  r = engine.step({ ...base, reset: false, poll_only: true });
  assert.equal(r.regions[4].sold, false);
  const firstAt = r.regions[4].sold_at;

  nextResponses.push({ code: 1100205, msg: "busy" });
  r = engine.step({ ...base, reset: false });
  await flush();
  r = engine.step({ ...base, reset: false, poll_only: true });
  assert.equal(r.regions[4].sold_hits, 0);

  nextResponses.push({ code: 1100136, msg: "sold2" });
  engine.step({ ...base, reset: false });
  await flush();
  const abortErr = new Error("aborted");
  abortErr.name = "AbortError";
  nextResponses.push({ __reject: abortErr });
  engine.step({ ...base, reset: false });
  await flush();
  nextResponses.push({ code: 1100136, msg: "sold3" });
  engine.step({ ...base, reset: false });
  await flush();
  nextResponses.push({ code: 1100136, msg: "sold4" });
  engine.step({ ...base, reset: false });
  await flush();
  r = engine.step({ ...base, reset: false, poll_only: true });
  assert.equal(r.regions[4].sold, true);
  assert.equal(r.regions[4].sold_at, firstAt);
  assert.equal(r.regions[4].sent, r.regions[4].done);
  assert.equal(r.regions[4].codes[-2], 1);
  assert.equal(r.fatal, 1100136);
});

test("resource blocking rules and manual/auto state resolution", () => {
  assert.deepEqual(resolveBlockState({ manualBlock: false }, { autoBlock: false }), {
    enabled: false,
    mode: "off",
  });
  assert.deepEqual(resolveBlockState({ manualBlock: false }, { autoBlock: true }), {
    enabled: true,
    mode: "auto",
  });
  assert.deepEqual(resolveBlockState({ manualBlock: true }, { autoBlock: false }), {
    enabled: true,
    mode: "manual",
  });
  assert.deepEqual(resolveBlockState({ manualBlock: true }, { autoBlock: true }), {
    enabled: true,
    mode: "manual",
  });

  const rules = buildBlockingRules();
  assert.equal(rules.length, 2);
  const typeRule = rules[0];
  assert.deepEqual(typeRule.condition.initiatorDomains, ["cloud.tencent.com"]);
  assert.deepEqual(typeRule.condition.resourceTypes, ["image", "media", "font"]);
  for (const critical of ["script", "document", "stylesheet", "xmlhttprequest"]) {
    assert.ok(!typeRule.condition.resourceTypes.includes(critical));
  }
  const trackerRule = rules[1];
  assert.ok(trackerRule.condition.requestDomains.includes("aegis.qq.com"));
  assert.ok(trackerRule.condition.requestDomains.includes("beacon.qq.com"));
  assert.ok(!trackerRule.condition.requestDomains.includes("act-api.cloud.tencent.com"));
});

test("evaluateArmedTask detects missing, drifted, late, expired, and healthy alarms", () => {
  const targetMs = 1_000_000;
  const wakeLead = 180_000;
  const wakeMs = targetMs - wakeLead;

  assert.equal(evaluateArmedTask({ status: "idle" }, null, 0, wakeLead).action, "ignore");
  assert.equal(
    evaluateArmedTask({ status: "armed", targetMs }, { scheduledTime: wakeMs }, wakeMs - 10_000, wakeLead).action,
    "ok"
  );
  assert.equal(
    evaluateArmedTask({ status: "armed", targetMs }, null, wakeMs - 10_000, wakeLead).action,
    "rearm"
  );
  assert.equal(
    evaluateArmedTask({ status: "armed", targetMs }, { scheduledTime: wakeMs + 30_000 }, wakeMs - 10_000, wakeLead).reason,
    "drifted"
  );
  assert.equal(
    evaluateArmedTask({ status: "armed", targetMs }, null, wakeMs + 5_000, wakeLead).action,
    "launch_now"
  );
  assert.equal(
    evaluateArmedTask({ status: "armed", targetMs }, null, targetMs + 61_000, wakeLead).action,
    "expired"
  );
});

test("main_world: dryRun hard-locks preview=1 even when caller passes preview=0", async () => {
  const { api, fetchCalls } = loadMainWorld();
  const engine = api.createFireEngine();
  engine.step({
    url: "https://act-api.cloud.tencent.com/dianshi/do-goods",
    activity_id: 1,
    act_id: 2,
    type: "lighthouse_v5",
    goods_param: { regionId: 8 },
    regions: [4, 8, 1],
    sold_code: 1100136,
    sold_confirm: 3,
    ok: 0,
    noretry: [1100106],
    dryRun: true,
    preview: 0,
    ramped: true,
    cap: 5,
    batch: 5,
    rate_ms: 0,
    burst: 5,
    timeout_ms: 2000,
    reset: true,
    stop: false,
  });
  await flush();
  assert.ok(fetchCalls.length >= 1);
  assert.ok(fetchCalls.every((c) => c.preview === 1));
});
