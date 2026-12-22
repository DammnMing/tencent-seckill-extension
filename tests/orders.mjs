import test from "node:test";
import assert from "node:assert/strict";
import { runOrders, outcome, submit, parseWait } from "../shared/orders.js";
import { FLASH_SALE } from "../shared/constants.js";

async function scenario(codes, options = {}) {
  let time = options.time ?? -15000;
  const record = { attempts:[] };
  let saved, stopped = false;
  await runOrders({record, regions:options.regions || [8,4,1], now:()=>time,
    stopped:()=>stopped, sleep:async ms=>{ time += ms; },
    save:async r=>{
      saved = structuredClone(r);
      if (options.cancel && r.status === options.cancel) stopped = true;
      if (options.fail) throw Error("write failed");
    },
    send:async region=>{
      assert.equal(saved.status,"pending");
      assert.equal(saved.attempts.at(-1).region,region);
      assert.ok(time >= 0 && time < 10000);
      time += options.delay || 0;
      const code = codes.shift();
      assert.notEqual(code,undefined);
      return {http:200, code, hasOrder:code === 0, retryMs:options.retryMs};
    }});
  return saved;
}

test("两场相同策略，准点首发，慢成功跨过截止仍保留",async()=>{
  for (const delay of [10,9999]) {
    const r = await scenario([0],{time:delay===10 ? -15000 : 500,delay});
    assert.equal(r.status,"success");
    assert.equal(r.attempts[0].sentMs,delay===10 ? 0 : 500);
  }
});
test("按响应退避、售罄后才切区，共用三次预算",async()=>{
  const r = await scenario([1101001,1100136,1101001],{delay:40});
  assert.deepEqual(r.attempts.map(a=>[a.region,a.sentMs]),[[8,0],[8,1040],[4,3080]]);
  assert.equal((await scenario([1100136],{regions:[8]})).attempts.length,1);
  assert.equal((await scenario([1101001],{retryMs:15000})).attempts.length,1);
});
test("停止、迟醒、写入失败均不会额外提交",async()=>{
  assert.equal((await scenario([],{time:10000})).attempts.length,0);
  assert.equal((await scenario([],{cancel:"pending"})).attempts.length,0);
  assert.equal((await scenario([1101001],{cancel:"waiting"})).attempts.length,1);
  await assert.rejects(scenario([],{fail:true}),/write failed/);
});
test("拒绝、限流、处理中、结果未知均不重发",async()=>{
  for (const code of [408,1101408,1100205,1100106,1100107,1100109,1100202,600026])
    assert.equal((await scenario([code])).status,"failed");
  for (const code of [1100110,1101411,999,null])
    assert.equal((await scenario([code])).status,"verify");
  for (const r of [{http:200,code:0},{error:"请求超时"},{http:500,code:1101001}])
    assert.equal(outcome(r)[0],"verify");
  assert.equal(outcome({http:429,error:"解析失败"})[0],"verify");
});
test("响应脱敏与异常分类",async()=>{
  const r = await submit(8,"mock",async (_,init)=>{
    assert.equal(JSON.parse(init.body).preview,0);
    return new Response(JSON.stringify({code:0,data:{deal_names:["private"]}}),{headers:{"Retry-After":"5"}});
  });
  assert.ok(r.headersMs>=0);
  assert.deepEqual(r,{code:0,hasOrder:true,http:200,retryMs:5000,headersMs:r.headersMs,waitState:"valid"});
  assert.equal((await submit(1,"mock",async()=>new Response("bad"))).error,"无法解析响应");
  assert.equal((await submit(1,"mock",async()=>{throw Error()})).error,"网络异常");
});

test("模拟 MV3 后台：并行写日志、双标签、重启去重、未决拦截及人工核验",async t=>{
  const event={addListener(){}};
  let listener, calls=0;
  const targetMs=Date.now()-20;
  const db={tc_task:{id:"task",snapshot:{regionId:8,ceiling:3800},targetMs,sessionKey:"10:00",status:"waiting",tabId:7}};
  const storage={get:async key=>({[key]:structuredClone(db[key])}),
    set:async patch=>Object.assign(db,structuredClone(patch))};
  const oldFetch=globalThis.fetch;
  t.after(()=>{delete globalThis.chrome;globalThis.fetch=oldFetch;});
  globalThis.fetch=async()=>{
    calls++;
    assert.equal(db.orderHistory[0].status,"pending");
    return new Response(JSON.stringify({code:1100110}));
  };
  globalThis.chrome={
    storage:{local:storage,session:storage},cookies:{getAll:async()=>[{name:"skey",value:"mock"}]},
    tabs:{onRemoved:event,get:async()=>({windowId:1})},windows:{get:async()=>({focused:true})},
    alarms:{onAlarm:event,getAll:async()=>[]},
    declarativeNetRequest:{getSessionRules:async()=>[],updateSessionRules:async()=>{}},
    runtime:{getManifest:()=>({version:"test"}),onInstalled:event,onStartup:event,
      onMessage:{addListener(fn){listener=fn}}}
  };
  await import("../background.js?test");
  const call=(msg,sender={})=>new Promise(resolve=>listener(msg,sender,resolve));
  await Promise.all(Array.from({length:100},(_,i)=>call({type:"APPEND_LOG",line:"entry "+i})));
  assert.equal(new Set(db.tc_logs.map(x=>x.split("entry ")[1])).size,100);
  const msg={type:"RUN_OFFICIAL",taskId:"task",goods:{...FLASH_SALE,price:{real_cost:3800}},
    start:targetMs,targetMs,offset:0,primary:8};
  const sender={tab:{id:7}};
  assert.equal((await call(msg,{tab:{id:8}})).ok,false);
  assert.equal((await call({...msg,start:0},sender)).ok,false);
  db.tc_task.snapshot.manualOnly=true;
  assert.equal((await call(msg,sender)).ok,false);
  db.tc_task.snapshot.manualOnly=false;
  assert.equal((await call({...msg,taskId:"stale"},sender)).ok,false);
  const both=await Promise.all([call(msg,sender),call(msg,sender)]);
  assert.equal(both.filter(r=>r.ok).length,1,JSON.stringify(both));
  assert.equal(db.orderHistory[0].status,"verify");
  await import("../background.js?restart");
  db.tc_task.status="waiting";
  assert.equal((await call(msg,sender)).ok,false);
  assert.equal((await call({type:"ARM_TASK"})).ok,false);
  assert.equal((await call({type:"CHECKED",targetMs,result:"无订单"})).ok,true);
  assert.equal((await call(msg,sender)).ok,false);
  const log=await call({type:"EXPORT_LOGS"});
  assert.match(log.text,/1100110/);
  assert.match(log.text,/无订单/);
  db.tc_task={...db.tc_task,id:"next",status:"waiting",targetMs:targetMs+1000};
  const next={...msg,targetMs:targetMs+1000,start:targetMs+1000,taskId:"next"};
  const stop=await call({...next,type:"TAKE_OVER"},sender);
  assert.equal(stop.busy,false);
  await import("../background.js?afterStop");
  db.tc_task.status="waiting";
  assert.equal((await call(next,sender)).ok,false);
  assert.equal(calls,1);
  const now=Date.now();
  db.tc_task={...db.tc_task,id:"flying",status:"waiting",targetMs:now};
  const flying={...msg,start:now,targetMs:now,taskId:"flying"};
  let release, started;
  const ready=new Promise(resolve=>{started=resolve});
  globalThis.fetch=async()=>{
    calls++;
    started();
    await new Promise(resolve=>{release=resolve});
    return new Response(JSON.stringify({code:1101001}));
  };
  const result=call(flying,sender);
  await ready;
  const takeover=await call({...flying,type:"TAKE_OVER"},sender);
  assert.equal(takeover.busy,true);
  release();
  assert.equal((await result).record.attempts.length,1);
  assert.equal(calls,2);

  // 升级前已有的预约沿用预约日期、地区和自动模式，演练不覆盖它。
  const target=Date.now()+3600000;
  db.tc_task={status:"armed",sessionKey:"10:00",targetMs:target};
  db.tc_config={rotate:true,regionId:8};
  const alarms=new Map();
  chrome.alarms.get=async name=>alarms.get(name);
  chrome.alarms.create=async (name,{when})=>alarms.set(name,{name,scheduledTime:when});
  chrome.alarms.clear=async name=>alarms.delete(name);
  const state=await call({type:"GET_STATE"});
  assert.equal(state.ok,true);
  assert.ok(state.task.id);
  assert.equal(state.task.snapshot.manualOnly,false);
  assert.equal(state.task.snapshot.regionId,8);
  assert.equal(state.task.targetMs,target);
  assert.equal(alarms.get("tc_seckill_wake").scheduledTime,target-180000);
  assert.equal((await call({type:"START_DRY_RUN"})).ok,true);
  assert.deepEqual(db.tc_task,state.task);
  assert.equal(calls,2);
});

test("限流重放、冲突响应和重试许可",async()=>{
  const permit={allowed:true,noOrder:true};
  const r={http:200,code:408,waitState:"valid",retryMs:1500};
  assert.equal(outcome(r,true)[0],"failed");
  assert.equal(outcome({...r,hasOrder:true},true,permit)[0],"verify");
  assert.equal(outcome({...r,waitState:"missing"},true,permit)[0],"failed");
  assert.equal(outcome(r,true,{allowed:true})[0],"failed");
  let t=0;
  const record=await runOrders({record:{attempts:[]},regions:[8,1],now:()=>t,save:async()=>{},
    send:async()=>r,stopped:()=>false,sleep:async ms=>{t+=ms},permissionFor:()=>permit});
  assert.deepEqual(record.attempts.map(x=>[x.sentMs,x.region]),[[0,8],[1500,8]]);
  assert.equal(parseWait(null).waitState,"missing");
  assert.equal(parseWait("invalid").waitState,"invalid");
  assert.equal(parseWait("10").waitState,"outside");
  assert.equal(parseWait(new Date(3000).toUTCString(),0).retryMs,3000);
  const result=await submit(8,"mock",async()=>new Response(JSON.stringify({code:408,msg:"private 12345678"})));
  assert.equal(result.message,"未收录提示，已隐藏");
});
