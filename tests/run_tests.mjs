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
  SESSION_PROFILES,
} from "../shared/constants.js";
import {
  buildBlockingRules,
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
  assert.equal(SESSION_PROFILES["10:00"].attempts, 3);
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
  assert.equal(sessionProfile("15:00").timeout_ms, 10000);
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

test("演练只发一次 preview=1，页面无正式提交入口", async () => {
  const { api, fetchCalls } = loadMainWorld();
  await api.warmup({act_id:1,activity_id:1});
  assert.deepEqual(fetchCalls.map(c=>c.preview), [1]);
  assert.equal(api.startPurchase, undefined);
});

test("模拟页面从 T−180s 到静默交接，正式场无预览，演练无正式交接", async () => {
  for (const mode of ["auto","dry","manual","conflict","fallback"]) {
    const dryRun=mode==="dry";
    const targetMs=Date.parse("2026-12-22T10:00:00+08:00");
    let now=targetMs-180000, onPage, onTab;
    const events=[], commands=[];
    const el={addEventListener(){},classList:{toggle(){}},textContent:""};
    const shadow={getElementById:()=>el};
    const w={
      location:{origin:"https://cloud.tencent.com"},
      addEventListener:(_,fn)=>{onPage=fn},
      postMessage:msg=>{
        commands.push(msg.cmd);
        const replies={
          SYNC_TIME:{ok:mode!=="fallback"||msg.samples===4,offsetMs:mode==="conflict"&&msg.samples===3?850:697,spread:12,bestRtt:80},
          DISCOVER:{goods:{act_id:1,price:{real_cost:3800}},session:{start:"2026-12-22 10:00:00"}},
          CHECK_QUALIFY:{ok:true,user_available:1,idcard_available:1}, WARMUP:{code:1101001}
        };
        onPage({source:w,data:{source:"TC_SECKILL_MAIN",kind:"REPLY",id:msg.id,ok:true,data:replies[msg.cmd]}});
      }
    };
    const runtime={onMessage:{addListener:fn=>{onTab=fn}},sendMessage:async m=>{
      events.push({...m,at:now});
      return {ok:true,record:{status:"failed",attempts:[],reason:"模拟完成"},stats:{regions:{}}};
    }};
    vm.runInNewContext(fs.readFileSync(new URL("../content/overlay.js",import.meta.url),"utf8"),{
      window:w,document:{body:{appendChild(){}},createElement:()=>({attachShadow:()=>shadow}),addEventListener(){}},
      chrome:{runtime},Date:class extends Date{static now(){return now}},performance:{now:()=>now},
      setInterval(){},clearInterval(){},clearTimeout(){},setTimeout(fn,ms){
        if(ms<=2000 || ms===15000 && fn.length===1){now+=ms;queueMicrotask(fn)}
      }
    });
    onTab({type:"RUNNER_START",id:"mock",config:{regionId:8,rotate:true,product:{act_id:1},manualOnly:mode==="manual"},targetMs,sessionKey:"10:00",dryRun},{},()=>{});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(commands.filter(c=>c==="CHECK_QUALIFY").length,1);
    assert.equal(commands.filter(c=>c==="WARMUP").length,Number(dryRun));
    const calls=events.filter(e=>e.type==="RUN_OFFICIAL");
    assert.equal(commands.filter(c=>c==="SYNC_TIME").length,2);
    if(mode==="manual") assert.ok(events.some(e=>e.status==="manual"));
    assert.equal(calls.length,Number(mode==="auto"||mode==="fallback"),JSON.stringify(events.slice(-2)));
    if(calls.length){
      assert.equal(calls[0].start,targetMs);
      assert.ok(Math.abs(calls[0].at+697-targetMs+15000)<50);
    }
  }
});

test("校时仅采纳低延时组，拒绝离散或缺失样本",async()=>{
  const env=loadMainWorld({AbortSignal});
  env.nextResponses.push(...[1700,1720,1710,1705,1900,1700].map(data=>({code:0,data})));
  const first=await env.api.syncTime(4);
  assert.equal(first.ok,true);
  assert.equal(first.offsetMs,708);
  const second=await env.api.syncTime(3);
  assert.equal(second.ok,false);
  assert.equal(second.samples.length,3);
  assert.equal(second.samples[2].ok,false);
});
test("地域快照区分数值零、缺失和结构不完整",async()=>{
  const env=loadMainWorld();
  env.nextResponses.push({code:0,data:[{quota:{8:{a:{available:0}},4:{},1:{a:{available:1},b:{}}}}]});
  const q=await env.api.checkQualify({activity_id:1,act_id:1},[8,4,1]);
  assert.equal(q.quota[8],0);
  assert.equal(q.quota[4],null);
  assert.equal(q.quota[1],null);
});
