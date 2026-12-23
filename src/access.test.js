import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "node:net";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import { createAccess } from "./access.js";
import { startNode } from "./node.js";
import { createIdentity } from "./identity.js";

const PUB_A = Buffer.alloc(32, 1).toString("base64");
const PUB_B = Buffer.alloc(32, 2).toString("base64");

function dirOf(t, prefix = "access-") {
  const env = process.env;
  process.env = { ...env, STORAGE_PASSPHRASE: "", CHANNEL_PASSES: "{}", WIRE_SECRET: "" };
  t.after(() => { process.env = env; });
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("默认拒绝所有敏感动作，未列动作也拒绝", () => {
  for (const cfg of [undefined, null, {}, { access: {} }, { access: { admin: [] } }]) {
    const a = createAccess(cfg);
    for (const action of ["admin", "gateway", "channel-delete-propose", "channel-delete-agree", "channel-feeds-set", "channel-feeds-reset", "feed-probe", "chat-at-ai", "peer-admin", "peer-gateway", "made-up", "constructor"]) {
      assert.equal(a.allow(action, PUB_A), false, `${JSON.stringify(cfg)} ${action}`);
    }
  }
});

test("独立动作需各自授权：admin 不能代替 gateway，反之亦然", () => {
  const admin = createAccess({ access: { admin: [PUB_A] } });
  assert.equal(admin.allow("channel-delete-propose", PUB_A), true);
  assert.equal(admin.allow("channel-delete-agree", PUB_A), true);
  assert.equal(admin.allow("channel-feeds-set", PUB_A), true);
  assert.equal(admin.allow("channel-feeds-reset", PUB_A), true);
  assert.equal(admin.allow("feed-probe", PUB_A), true);
  assert.equal(admin.allow("admin", PUB_A), true);
  assert.equal(admin.allow("gateway", PUB_A), false);
  assert.equal(admin.allow("chat-at-ai", PUB_A), false);
  assert.equal(admin.allow("peer-admin", PUB_A), false);
  assert.equal(admin.allow("channel-delete-propose", PUB_B), false);
  assert.equal(admin.allow("channel-delete-propose", "admin"), false);

  const gateway = createAccess({ access: { gateway: [PUB_B] } });
  assert.equal(gateway.allow("gateway", PUB_B), true);
  assert.equal(gateway.allow("chat-at-ai", PUB_B), true);
  assert.equal(gateway.allow("feed-subscribe", PUB_B), true);
  assert.equal(gateway.allow("admin", PUB_B), false);
  assert.equal(gateway.allow("channel-delete-propose", PUB_B), false);
  assert.equal(gateway.allow("channel-delete-propose", PUB_A), false);
  assert.equal(gateway.allow("chat-at-ai", PUB_A), false);
});

test("feedAdmin 仅授予新闻源管理，兼容 admin 且不依赖 gateway", () => {
  const editor = createAccess({ access: { feedAdmin: [PUB_A], gateway: [PUB_B] } });
  for (const action of ["feed-probe", "channel-feeds-set", "channel-feeds-reset"]) {
    assert.equal(editor.allow(action, PUB_A), true, action);
    assert.equal(editor.allow(action, PUB_B), false, action);
    for (const feedAdmin of [[], PUB_B, ["invalid"], [PUB_A]]) {
      const access = createAccess({ access: { admin: [PUB_A], feedAdmin } });
      assert.equal(access.allow(action, PUB_A), true);
      assert.equal(access.allow(action, PUB_B), false);
      assert.equal(access.allow(action, "invalid"), false);
    }
  }
  for (const action of ["admin", "channel-delete-propose", "channel-delete-agree", "gateway",
    "feed-subscribe", "feed-unsubscribe", "chat-at-ai", "peer-admin", "peer-gateway"]) {
    assert.equal(editor.allow(action, PUB_A), false, action);
  }
});

test("公钥白名单只接受规范 32 字节 base64，不读浏览器自报字段", () => {
  const bad = ["", "abc", Buffer.alloc(16).toString("base64"), PUB_A.slice(0, -1), 123, null, { pub: PUB_A }];
  const a = createAccess({ access: { admin: [PUB_A], gateway: [PUB_B], peers: ["node-a"], partial: [PUB_A, ...bad] } });
  assert.equal(a.allow("admin", PUB_A), true);
  assert.equal(a.allow("gateway", PUB_B), true);
  assert.equal(a.allow("partial", PUB_A), true);
  for (const v of bad) {
    assert.equal(a.allow("admin", v), false, JSON.stringify(v));
    assert.equal(a.allow("partial", v), false, JSON.stringify(v));
  }
  assert.equal(a.allow("admin", PUB_B), false);
  const rejected = createAccess({ access: { admin: bad } });
  assert.equal(rejected.allow("admin", PUB_A), false);
  assert.equal(rejected.allow("admin", "true"), false);
  assert.equal(rejected.allow("admin", { admin: true, pub: PUB_B }), false);
  assert.deepEqual(a.actions.sort(), ["admin", "gateway", "partial", "peers"]);
});

test("peers 白名单为节点 ID，用于对等转发敏感消息的来源校验", () => {
  const a = createAccess({ access: { peers: ["node-a", "node-b"] } });
  assert.equal(a.allow("peers", "node-a"), true);
  assert.equal(a.allow("peers", "node-b"), true);
  assert.equal(a.allow("peers", "node-c"), false);
  assert.equal(a.allow("peers", ""), false);
  assert.equal(a.allow("peers", 12), false);
  const none = createAccess({ access: { admin: [PUB_A] } });
  assert.equal(none.allow("peers", "node-a"), false);
  assert.equal(none.allow("peer-admin", "node-a"), false);
  const peerAdmin = createAccess({ access: { peers: ["node-a"] } });
  assert.equal(peerAdmin.allow("peer-admin", "node-a"), true, "peers 白名单允许对等敏感操作");
  assert.equal(peerAdmin.allow("channel-delete-propose", "node-a"), false, "peers 白名单不授予浏览器公钥动作");
});

test("access 配置为非对象时视为空，不做类型混淆", () => {
  for (const access of [null, "admin", 1, [], { admin: "all" }, { admin: { [PUB_A]: true } }]) {
    const a = createAccess({ access });
    assert.equal(a.allow("admin", PUB_A), false, JSON.stringify(access));
    assert.equal(a.allow("admin", "all"), false);
  }
});

async function startNodeWith(t, cfg, dir) {
  const listen = t.mock.method(Server.prototype, "listen", { times: 1 });
  const node = await startNode({ cfg, dataDir: dir, shareDir: dir, listenHost: "127.0.0.1", discoveryEnabled: false });
  t.after(() => node.close());
  const port = listen.mock.calls[0].result.address().port;
  return { node, port, url: `ws://127.0.0.1:${port}` };
}

async function connect(t, url) {
  const ws = new WebSocket(url);
  t.after(() => ws.close());
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("open timeout")), 4000);
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === "challenge") { clearTimeout(timer); ws._challenge = m.challenge; resolve(); }
    };
  });
  ws.removeAllListeners("message");
  ws._frames = [];
  ws.on("message", (raw) => ws._frames.push(JSON.parse(String(raw))));
  return ws;
}

async function login(ws, id, clientId, nick) {
  const done = Promise.withResolvers();
  const on = (raw) => { const m = JSON.parse(String(raw)); if (m.type === "history") done.resolve(); };
  ws.on("message", on);
  ws.send(JSON.stringify({
    type: "hello", clientId, nick, pub: id.pubB64, challenge: ws._challenge,
    sig: id.sign(`hello|${clientId}|${nick}|${id.pubB64}|${ws._challenge}`),
  }));
  await done.promise;
  ws.off("message", on);
}

async function waitFor(ws, pred, label, ms = 4000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const hit = ws._frames.find(pred);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timeout: ${label}`);
}

test("浏览器授权接线：默认拒绝删除、网关配置与真实探测，携带 admin:true 不生效", { timeout: 15000 }, async (t) => {
  const dir = dirOf(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(''));
  const idA = createIdentity({ dataDir: dir, nodeId: "browser-a" });
  const idB = createIdentity({ dataDir: dir, nodeId: "browser-b" });
  const { url } = await startNodeWith(t, {
    self: { id: "access-n1", port: 0, host: "127.0.0.1" }, peers: [],
    feed: { gateway: true, mockSources: false, sourceNews: async () => [] },
  }, dir);
  const a = await connect(t, url);
  const b = await connect(t, url);
  await login(a, idA, "a", "alice");
  await login(b, idB, "b", "bob");
  const send = (ws, m) => ws.send(JSON.stringify(m));

  send(a, { type: "new_channel", channel: "proj" });
  await new Promise((r) => setTimeout(r, 150));
  send(a, { type: "channel-delete-propose", channel: "proj", admin: true });
  const deniedDel = await waitFor(a, (m) => m.type === "denied" && m.action === "channel-delete-propose", "denied delete");
  assert.equal(deniedDel.ok, false);
  assert.equal(a._frames.some((m) => m.type === "channel-delete-invite"), false, "拒绝后不得创建待删除请求");
  assert.equal(a._frames.some((m) => m.type === "channel-deleted"), false, "拒绝后频道保持不变");

  send(b, { type: "channel-feeds-set", channel: "general", newsUrl: "https://example.invalid/", newsParser: "rss", admin: true });
  await waitFor(b, (m) => m.type === "denied" && m.action === "channel-feeds-set", "denied feeds set");
  send(b, { type: "channel-feeds-reset", channel: "general" });
  await waitFor(b, (m) => m.type === "denied" && m.action === "channel-feeds-reset", "denied feeds reset");

  const beforeProbe = a._frames.length;
  send(a, { type: "feed-probe", id: "p1", channel: "general", newsUrl: "https://example.invalid/rss", newsParser: "rss" });
  const deniedProbe = await waitFor(a, (m) => m.type === "denied" && m.action === "feed-probe", "denied probe");
  assert.equal(deniedProbe.id, "p1");
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(a._frames.slice(beforeProbe).some((m) => m.type === "feed-probe-result" && m.ok), false, "无授权的探测不得抓取");
});

test("feedAdmin 浏览器可保存、测试和重置，gateway 用户不可代替", { timeout: 15000 }, async (t) => {
  const dir = dirOf(t);
  const editor = createIdentity({ dataDir: dir, nodeId: "editor" });
  const reader = createIdentity({ dataDir: dir, nodeId: "reader" });
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response("<rss><channel><item><title>fixture</title><link>https://example.invalid/</link></item></channel></rss>"));
  const { url } = await startNodeWith(t, {
    self: { id: "feed-admin", port: 0, host: "127.0.0.1" }, peers: [],
    feed: { gateway: true, mockSources: false },
    access: { feedAdmin: [editor.pubB64], gateway: [reader.pubB64] },
  }, dir);
  const a = await connect(t, url);
  const b = await connect(t, url);
  await login(a, editor, "editor", "editor");
  await login(b, reader, "reader", "reader");
  const source = "https://example.invalid/rss";
  function request(ws, type, newsUrl = source) {
    ws.send(JSON.stringify({ type, id: type, channel: "general", newsUrl, newsParser: "rss" }));
    return waitFor(ws, m => m.id === type, type);
  }
  assert.equal((await request(a, "channel-feeds-set")).ok, true);
  for (const type of ["channel-feeds-set", "feed-probe", "channel-feeds-reset"]) {
    assert.equal((await request(b, type, "https://example.invalid/other")).type, "denied");
  }
  assert.equal(fetch.mock.callCount(), 0);
  b.send(JSON.stringify(frame("feed-subscribe", "read", "reader")));
  await waitFor(b, m => m.type === "feed-news", "original channel source");
  assert.equal(String(fetch.mock.calls[0].arguments[0]), source);
  assert.deepEqual((await request(a, "feed-probe")).titles, ["fixture"]);
  const reset = await request(a, "channel-feeds-reset");
  assert.equal(reset.ok, true);
  assert.equal(reset.reset, true);
});

test("浏览器授权接线：白名单公钥允许删除、网关配置与探测", { timeout: 15000 }, async (t) => {
  const dir = dirOf(t);
  t.mock.method(globalThis, 'fetch', async () => new Response('<rss><channel><item><title>fixture</title><link>https://example.invalid/</link></item></channel></rss>'));
  const idAdmin = createIdentity({ dataDir: dir, nodeId: "browser-admin" });
  const { url } = await startNodeWith(t, {
    self: { id: "access-n2", port: 0, host: "127.0.0.1" }, peers: [],
    feed: { gateway: true, mockSources: false, sourceNews: async () => [] },
    access: { admin: [idAdmin.pubB64] },
  }, dir);
  const ws = await connect(t, url);
  await login(ws, idAdmin, "adm", "admin");
  const send = (m) => ws.send(JSON.stringify(m));

  send({ type: "channel-feeds-set", channel: "general", newsUrl: "https://example.invalid/feed.xml", newsParser: "rss" });
  const ack = await waitFor(ws, (m) => m.type === "feed-config-ack" && m.ok === true, "allowed feeds set");
  assert.equal(ack.channel, "general");
  send({type:'feed-probe', channel:'general', id:'allowed', newsUrl:'https://example.invalid/', newsParser:'rss'});
  assert.deepEqual((await waitFor(ws,m=>m.type==='feed-probe-result','probe')).titles,['fixture']);
  send({ type: "channel-feeds-reset", channel: "general" });
  const reset = await waitFor(ws, (m) => m.type === "feed-config-ack" && m.reset === true, "allowed feeds reset");
  assert.equal(reset.channel, "general");

  send({ type: "new_channel", channel: "proj" });
  await new Promise((r) => setTimeout(r, 150));
  let reqId = null;
  ws.on("message", (raw) => { const m = JSON.parse(String(raw)); if (m.type === "channel-delete-invite" && m.channel === "proj") reqId = m.reqId; });
  send({ type: "channel-delete-propose", channel: "proj" });
  const deadline = Date.now() + 3000;
  while (!reqId && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.ok(reqId, "已授权应收到删除邀请");
  send({ type: "channel-delete-agree", channel: "proj", reqId });
  await waitFor(ws, (m) => m.type === "channel-deleted" && m.channel === "proj", "allowed delete");
});

test("未登录不能创建或删除频道、不能配置网关", { timeout: 15000 }, async (t) => {
  const dir = dirOf(t);
  const { url } = await startNodeWith(t, { self: { id: "access-n3", port: 0, host: "127.0.0.1" }, peers: [] }, dir);
  const ws = await connect(t, url);
  const send = (m) => ws.send(JSON.stringify(m));
  send({ type: "new_channel", channel: "nope" });
  send({type:'broadcast',kind:'channel-announce',channel:'nope',src:'peer',path:['peer'],id:'fake',ts:1,ttl:6});
  send({ type: "channel-delete-propose", channel: "general", admin: true });
  send({ type: "channel-feeds-set", channel: "general", newsUrl: "https://example.invalid/", newsParser: "rss", admin: true });
  await waitFor(ws, m => m.action === 'channel-feeds-set', 'denied config');
  assert.deepEqual(ws._frames.filter(m => m.type === 'denied' && !m.ok).map(m => m.action),
    ['new_channel', 'channel-delete-propose', 'channel-feeds-set']);
  assert.equal(ws._frames.some((m) => m.type === "channel-deleted"), false);
  const after = await connect(t, url);
  await login(after, createIdentity({ dataDir: dir, nodeId: "browser-probe" }), "probe", "probe");
  assert.ok(!(await waitFor(after,m=>m.type==='channels','channel list')).list.includes('nope'));
});

test("模拟源保留：登录即可拉取模拟新闻，探测仍需管理权限", { timeout: 15000 }, async (t) => {
  const dir = dirOf(t);
  const mockFetch = t.mock.method(globalThis, "fetch", async () => ({ ok: false }));
  const idU = createIdentity({ dataDir: dir, nodeId: "browser-mock" });
  const { url } = await startNodeWith(t, {
    self: { id: "access-n4", port: 0, host: "127.0.0.1" }, peers: [],
    feed: { gateway: true, mockSources: true, newsIntervalMs: 60 },
  }, dir);
  const ws = await connect(t, url);
  const send = (m) => ws.send(JSON.stringify(m));

  send({ type: "broadcast", kind: "feed-subscribe", channel: "general", feedType: "news", topic: "IT", src: "x", ts: Date.now(), ttl: 6, path: [], id: "fs-anon" });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(ws._frames.some((m) => m.type === "feed-subscribed"), false, "未登录订阅无确认");
  assert.equal(ws._frames.some((m) => m.type === "feed-news"), false, "未登录订阅不触发模拟拉取");

  await login(ws, idU, "u1", "user");
  send({ type: "feed-probe", id: "m1", channel: "general", newsUrl: "https://example.invalid/feed.xml", newsParser: "rss" });
  const probe = await waitFor(ws, (m) => (m.type === "feed-probe-result" && m.id === "m1") || (m.type === "denied" && m.id === "m1"), "mock probe");
  assert.equal(probe.type, 'denied');
  assert.equal(probe.ok, false);
  assert.equal(mockFetch.mock.callCount(), 0, "模拟模式不发起真实网络请求");

  send({ type: "broadcast", kind: "feed-subscribe", channel: "general", feedType: "news", topic: "IT", src: "u1", ts: Date.now(), ttl: 6, path: [], id: "fs-user" });
  const news = await waitFor(ws, (m) => m.type === "feed-news" && m.channel === "general", "mock news", 5000);
  assert.match(news.item.title, /模拟新闻/);
});

const frame = (kind, id, src) => ({type:'broadcast', kind, id, src, channel:'general', ts:Date.now(), ttl:6, path:[],
  text:'question', nick:'user', reqId:id, feedType:'news', topic:'IT'});

async function sharedFeed(t, feed, names = []) {
  const dir = dirOf(t);
  const user = createIdentity({dataDir:dir,nodeId:'owner'});
  const peers = [];
  const sockets = {};
  for (const id of names) {
    const server = new WebSocketServer({host:'127.0.0.1',port:0});
    await once(server,'listening');
    t.after(()=>{for (const ws of server.clients) ws.terminate(); server.close();});
    server.on('headers', headers => headers.push('X-Lan-History: 2'));
    server.on('connection', ws => {
      sockets[id] = ws;
      ws._frames = [];
      ws.on('message', raw => ws._frames.push(JSON.parse(String(raw))));
    });
    peers.push({id,host:'127.0.0.1',port:server.address().port});
  }
  const {url} = await startNodeWith(t,{self:{id:'local',port:0},peers,
    access:{gateway:[user.pubB64],peers:names},feed:{gateway:true,newsIntervalMs:60000,...feed}},dir);
  async function reader(name, authorized=true) {
    const ws = await connect(t,url);
    await login(ws,authorized ? user : createIdentity({dataDir:dir,nodeId:name}),name,name);
    return ws;
  }
  async function reverse(id) {
    const ws = await connect(t,url);
    const hello = await waitFor(sockets[id],m=>m.op==='hello','dial hello');
    ws.send(JSON.stringify({type:'history-v2',src:id,op:'hello',challenge:'a'.repeat(32)}));
    ws.send(JSON.stringify({type:'history-v2',src:id,op:'ready',challenge:hello.challenge}));
    return ws;
  }
  const incoming = {};
  for (const id of names) incoming[id] = await reverse(id);
  return {reader,sockets,incoming,reverse};
}

async function requestFeed(ws, id, subscribe=true, fields={}) {
  const kind = subscribe ? 'feed-subscribe' : 'feed-unsubscribe';
  ws.send(JSON.stringify({...frame(kind,id,'browser'),...fields}));
  assert.equal((await waitFor(ws,m=>m.id===id,id)).type,kind+'d');
}

const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));

for (const disconnect of [false,true]) test(`shared feed: local departure, reconnect and final close, disconnect=${disconnect}`, async t => {
  let calls = 0;
  const {reader} = await sharedFeed(t,{newsIntervalMs:40,sourceNews:async()=>[{title:String(++calls),link:'https://example.invalid/'}]});
  const a = await reader('first'), b = await reader('second');
  await requestFeed(a,'one');
  await requestFeed(b,'two');
  if (disconnect) {
    a.close();
    await once(a,'close');
  } else {
    await requestFeed(a,'leave',false);
    await requestFeed(a,'again',false);
  }
  const before = calls;
  await waitFor(b,m=>m.type==='feed-news' && Number(m.item.title)>before,'next batch',1200);
  const next = await reader('second');
  await requestFeed(next,'rejoin');
  await waitFor(next,m=>m.type==='feed-news','reconnected');
  next.close();
  await once(next,'close');
  await pause(60);
  const stopped = calls;
  await pause(120);
  assert.equal(calls,stopped);
});

for (const feedType of ['news','stock']) test(`shared feed: discard stale ${feedType} on rejoin`, async t => {
  const RealDate = Date;
  t.mock.method(globalThis,'Date',class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [RealDate.UTC(2026,9,2,2,0)])); }
    static now() { return RealDate.now(); }
  });
  const old = Promise.withResolvers();
  let calls = 0;
  const result = n => feedType==='news' ? [{title:String(n),link:'https://example.invalid/'}] : {price:n,ts:Date.now()};
  const source = async()=> ++calls===1 ? old.promise : result(2);
  const {reader} = await sharedFeed(t,{sourceNews:source,sourceStock:source});
  const ws = await reader('reader');
  const fields = {feedType,topic:'600000'};
  await requestFeed(ws,'start',true,fields);
  await requestFeed(ws,'stop',false,fields);
  await requestFeed(ws,'restart',true,fields);
  const value = m => m.quote?.price ?? Number(m.item?.title);
  await waitFor(ws,m=>value(m)===2,'new result');
  old.resolve(result(1));
  await requestFeed(ws,'barrier',true,fields);
  assert.equal(ws._frames.some(m=>value(m)===1),false);
  assert.equal(calls,2);
});

test('shared feed: late peer receives unchanged news without another fetch', async t => {
  const sourceNews = t.mock.fn(async()=>[{title:'fixed',link:'https://example.invalid/'}]);
  const {incoming,sockets,reader} = await sharedFeed(t,{sourceNews},['peer']);
  const ws = await reader('first');
  await requestFeed(ws,'join');
  const first = await waitFor(sockets.peer,m=>m.kind==='feed-news','initial broadcast');
  incoming.peer.send(JSON.stringify(frame('feed-subscribe','late','peer')));
  await waitFor(sockets.peer,m=>m.kind==='feed-news' && m.id!==first.id && m.item.title==='fixed','late news',1200);
  assert.equal(sourceNews.mock.callCount(),1);
});

for (const disconnect of [false,true]) test(`shared feed: two neighbors retain delivery, disconnect=${disconnect}`, async t => {
  let calls = 0;
  const {incoming,sockets} = await sharedFeed(t,{newsIntervalMs:40,
    sourceNews:async()=>[{title:String(++calls),link:'https://example.invalid/'}]},['left','right']);
  const {left,right} = incoming;
  left.send(JSON.stringify(frame('feed-subscribe','first','left')));
  await waitFor(sockets.left,m=>m.kind==='feed-news','first batch');
  right.send(JSON.stringify(frame('feed-subscribe','second','right')));
  await waitFor(sockets.left,m=>m.id==='second','registered');
  if (disconnect) {
    left.close();
    await once(left,'close');
  } else {
    left.send(JSON.stringify(frame('feed-unsubscribe','leave','left')));
    await waitFor(sockets.right,m=>m.id==='leave','released');
  }
  const before = calls;
  await waitFor(sockets.right,m=>m.kind==='feed-news' && Number(m.item.title)>before,'survivor',1200);
  right.close();
  await once(right,'close');
  await pause(60);
  const stopped = calls;
  await pause(120);
  assert.equal(calls,stopped);
});

test('shared feed: typed keys and channel ownership survive unrelated releases', async t => {
  const {reader,sockets} = await sharedFeed(t,{gateway:false},['peer']);
  const ws = await reader('reader');
  const fields = {channel:'project',topic:'600000'};
  await requestFeed(ws,'news',true,fields);
  await requestFeed(ws,'stock',true,{...fields,feedType:'stock'});
  await requestFeed(ws,'other',true,{...fields,channel:'other'});
  await requestFeed(ws,'drop-stock',false,{...fields,feedType:'stock'});
  await requestFeed(ws,'drop-other',false,{...fields,channel:'other'});
  const send = (id,channel) => sockets.peer.send(JSON.stringify({...frame('feed-news',id,'peer'),...fields,channel,
    item:{title:id,hash:id,link:'https://example.invalid/'}}));
  send('ignored','other');
  send('wanted','project');
  await waitFor(ws,m=>m.item?.title==='wanted','retained news');
  assert.deepEqual(ws._frames.filter(m=>m.item).map(m=>m.item.title),['wanted']);
});

test('shared feed: replaced peer survives late close and last local release', async t => {
  let calls = 0;
  const {reader,incoming,sockets,reverse} = await sharedFeed(t,{newsIntervalMs:40,
    sourceNews:async()=>[{title:String(++calls),link:'https://example.invalid/'}]},['peer']);
  const ws = await reader('reader');
  await requestFeed(ws,'join');
  const current = await reverse('peer');
  current.send(JSON.stringify({...frame('feed-subscribe','remote','peer'),path:['peer']}));
  await waitFor(sockets.peer,m=>m.kind==='feed-subscribe' && m.id!=='join','replacement verified');
  incoming.peer.close();
  await once(incoming.peer,'close');
  await requestFeed(ws,'leave',false);
  await waitFor(sockets.peer,m=>m.id==='leave','last local release');
  const before = calls;
  await waitFor(sockets.peer,m=>m.kind==='feed-news' && Number(m.item.title)>before,'remote demand');
  sockets.peer.terminate();
  await pause(80);
  const stopped = calls;
  await pause(120);
  assert.equal(calls,stopped);
});

test('shared feed: only authorized first/last edges and verified replay', async t => {
  const {reader,incoming,sockets,reverse} = await sharedFeed(t,{mockSources:true},['peer']);
  const local = await reader('localonly',false), a = await reader('first'), b = await reader('second');
  await requestFeed(local,'local');
  await requestFeed(a,'absent',false);
  await requestFeed(a,'one');
  await requestFeed(a,'duplicate');
  await requestFeed(b,'two');
  await requestFeed(a,'leave',false);
  const sent = () => sockets.peer._frames.filter(m=>['feed-subscribe','feed-unsubscribe'].includes(m.kind) && m.src==='local');
  assert.deepEqual(sent().map(m=>m.id),['one']);
  await reverse('peer');
  await waitFor(sockets.peer,m=>m.kind==='feed-subscribe' && m.id!=='one','replay');
  incoming.peer.close();
  b.close();
  await waitFor(sockets.peer,m=>m.kind==='feed-unsubscribe','automatic release');
  assert.deepEqual(sent().map(m=>m.kind),['feed-subscribe','feed-subscribe','feed-unsubscribe']);
  assert.equal(new Set(sent().map(m=>m.id)).size,3);
});

test('authenticated feed uses preset sources without AI or management rights', async t => {
  const dir = dirOf(t);
  const sourceNews = t.mock.fn(async topic => [{title:topic,link:'https://example.invalid/'}]);
  const {url} = await startNodeWith(t, {self:{id:'local',port:0},peers:[],access:{feedPolicy:'authenticated'},
    feed:{gateway:true,sourceNews,sourceStock:async()=>null}},dir);
  const ws = await connect(t,url);
  async function request(id, kind='feed-subscribe', topic='IT', feedType='news') {
    ws.send(JSON.stringify({...frame(kind,id,'u'),topic,feedType}));
    return waitFor(ws,m=>m.id===id,id);
  }
  assert.equal((await request('anonymous')).type,'denied');
  await login(ws,createIdentity({dataDir:dir,nodeId:'user'}),'u','user');
  assert.equal((await request('news')).type,'feed-subscribed');
  await waitFor(ws,m=>m.type==='feed-news','preset news');
  assert.equal((await request('repeat')).type,'feed-subscribed');
  assert.equal((await request('stock','feed-subscribe','600519','stock')).type,'feed-subscribed');
  assert.equal(sourceNews.mock.callCount(),1);
  assert.equal((await request('ai','chat-at-ai')).type,'denied');
  ws.send(JSON.stringify({type:'channel-feeds-set',channel:'general',newsUrl:'https://example.invalid/',id:'source'}));
  assert.equal((await waitFor(ws,m=>m.id==='source','source')).type,'denied');
  for (let i=0;i<14;i++) assert.equal((await request(`sub${i}`,'feed-subscribe',`t${i}`)).type,'feed-subscribed');
  assert.equal((await request('limit','feed-subscribe','extra')).code,'feed-limit');
  assert.equal((await request('remove','feed-unsubscribe')).type,'feed-unsubscribed');
  for (let i=0;i<16;i++) await request(`repeat${i}`,'feed-subscribe','t0');
  assert.equal((await request('rate','feed-subscribe','extra')).code,'feed-rate');
});

for (const feedPolicy of ['restricted','disabled','invalid']) test(`feed policy ${feedPolicy} controls mock subscriptions`, async t => {
  const dir = dirOf(t);
  const allowed = createIdentity({dataDir:dir,nodeId:'allowed'});
  const {url} = await startNodeWith(t,{self:{id:'local',port:0},peers:[],access:{feedPolicy,gateway:[allowed.pubB64]},
    feed:{gateway:true,mockSources:true}},dir);
  for (const user of [createIdentity({dataDir:dir,nodeId:'user'}),allowed]) {
    const ws = await connect(t,url);
    await login(ws,user,user===allowed?'ok':'u','reader');
    ws.send(JSON.stringify(frame('feed-subscribe','sub','reader')));
    assert.equal((await waitFor(ws,m=>m.id==='sub','sub')).type,
      user===allowed && feedPolicy==='restricted'?'feed-subscribed':'denied');
  }
});

for (const mockSources of [true, false]) test(`真实 AI 与抓取只认当前会话的 gateway 公钥，mockSources=${mockSources}`, async t => {
  const dir = dirOf(t);
  const user = createIdentity({dataDir:dir, nodeId:'user'});
  const allowed = createIdentity({dataDir:dir, nodeId:'allowed'});
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({choices:[{message:{content:'answer'}}]}));
  const sourceNews = t.mock.fn(async () => [{title:'fixture',link:'https://example.invalid/'}]);
  const {url} = await startNodeWith(t, {self:{id:'local',port:0},peers:[],access:{gateway:[allowed.pubB64],peers:['trusted']},
    ai:{gateway:true},feed:{gateway:true,mockSources,sourceNews}},dir);
  const ws = await connect(t,url);
  const send = (kind,id,src) => ws.send(JSON.stringify({...frame(kind,id,src),pub:allowed.pubB64,admin:true}));
  send('chat-at-ai','anon','local');
  await login(ws,user,'u','user');
  send('chat-at-ai','self','local');
  send('chat-at-ai','peer','trusted');
  if (!mockSources) send('feed-subscribe','sub','local');
  ws.send(JSON.stringify({type:'switch_channel',channel:'general',requestId:12}));
  await waitFor(ws,m=>m.requestId===12,'barrier');
  assert.equal(sourceNews.mock.callCount(),0);
  assert.equal(fetch.mock.callCount(),0);
  assert.deepEqual(ws._frames.filter(m=>m.type==='denied' && !m.ok).map(m=>m.id),mockSources?['anon','self','peer']:['anon','self','peer','sub']);
  const ok = await connect(t,url);
  await login(ok,allowed,'ok','user');
  ok.send(JSON.stringify(frame('chat-at-ai','ok','ok')));
  assert.equal((await waitFor(ok,m=>m.type==='ai-reply','authorized AI')).text,'answer');
  assert.equal(fetch.mock.callCount(),1);
  if (!mockSources) {
    ok.send(JSON.stringify(frame('feed-subscribe','allowed','ok')));
    assert.equal((await waitFor(ok,m=>m.type==='feed-news','authorized news')).item.title,'fixture');
    assert.equal(ws._frames.some(m=>m.type==='feed-news' || m.type==='feed-subscribed'),false);
  }
});

test('出站连接只接受对应白名单邻居，模拟模式也不信自报来源', async t => {
  const dir = dirOf(t);
  const server = new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  t.after(()=>{for (const ws of server.clients) ws.terminate(); server.close();});
  const connected = once(server,'connection');
  const {url} = await startNodeWith(t,{self:{id:'local',port:0},peers:[{id:'peer',host:'127.0.0.1',port:server.address().port}],
    feed:{mockSources:true},access:{peers:['peer','other']}},dir);
  const [peer] = await connected;
  const ws = await connect(t,url);
  await login(ws,createIdentity({dataDir:dir,nodeId:'reader'}),'r','reader');
  const reply = src => JSON.stringify({...frame('ai-reply',src,src),prompt:'prompt'});
  ws.send(reply('peer'));
  ws.send(JSON.stringify({type:'switch_channel',channel:'general',requestId:9}));
  await waitFor(ws,m=>m.requestId===9,'barrier');
  assert.equal(ws._frames.some(m=>m.type==='ai-reply'),false);
  for (const src of ['local','other','unknown','peer']) peer.send(reply(src));
  await waitFor(ws,m=>m.type==='ai-reply' && m.reqId==='peer','trusted peer');
  assert.deepEqual(ws._frames.filter(m=>m.type==='ai-reply').map(m=>m.reqId),['peer']);
});

test('resubscribing while a preset fetch is pending reuses it', async t => {
  const dir = dirOf(t);
  const pending = Promise.withResolvers();
  const sourceNews = t.mock.fn(() => pending.promise);
  const {url} = await startNodeWith(t,{self:{id:'local',port:0},peers:[],access:{feedPolicy:'authenticated'},feed:{gateway:true,sourceNews}},dir);
  const ws = await connect(t,url);
  await login(ws,createIdentity({dataDir:dir,nodeId:'reader'}),'u','user');
  for (const [id,kind] of [['one','feed-subscribe'],['two','feed-unsubscribe'],['three','feed-subscribe']]) {
    ws.send(JSON.stringify(frame(kind,id,'u')));
    assert.equal((await waitFor(ws,m=>m.id===id,id)).type,kind+'d');
  }
  pending.resolve([{title:'ready',link:'https://example.invalid/'}]);
  await waitFor(ws,m=>m.type==='feed-news','pending fetch');
  assert.equal(sourceNews.mock.callCount(),1);
});

test('local readers share preset results independently of gateway subscriptions', async t => {
  const dir = dirOf(t);
  const gateway = createIdentity({dataDir:dir,nodeId:'gateway'});
  const sourceNews = t.mock.fn(async () => [{title:'preset',link:'https://example.invalid/'}]);
  const {url} = await startNodeWith(t,{self:{id:'local',port:0},peers:[],access:{feedPolicy:'authenticated',gateway:[gateway.pubB64]},
    feed:{gateway:true,sourceNews}},dir);
  for (const name of ['gateway','first','second']) {
    const ws = await connect(t,url);
    await login(ws,name==='gateway'?gateway:createIdentity({dataDir:dir,nodeId:name}),name,name);
    ws.send(JSON.stringify(frame('feed-subscribe',name,name)));
    assert.equal((await waitFor(ws,m=>m.type==='feed-news',name,1500)).item.title,'preset');
  }
  assert.equal(sourceNews.mock.callCount(),2);
});

test('shared feed: real gateway restart restores an existing browser subscription', async t => {
  const dir = dirOf(t);
  const user = createIdentity({dataDir:dir,nodeId:'reader'});
  const reservation = new Server().listen(0,'127.0.0.1');
  await once(reservation,'listening');
  const port = reservation.address().port;
  await new Promise(resolve=>reservation.close(resolve));
  const a = await startNodeWith(t,{self:{id:'a',port:0},peers:[{id:'b',host:'127.0.0.1',port}],
    access:{gateway:[user.pubB64],peers:['b']}},join(dir,'a'));
  const startGateway = title => startNodeWith(t,{self:{id:'b',port},peers:[{id:'a',host:'127.0.0.1',port:a.port}],
    access:{peers:['a']},feed:{gateway:true,sourceNews:async()=>[{title,link:'https://example.invalid/'}]}},join(dir,'b'));
  const ws = await connect(t,a.url);
  await login(ws,user,'reader','reader');
  await requestFeed(ws,'join');
  const first = await startGateway('first');
  await waitFor(ws,m=>m.item?.title==='first','first gateway');
  first.node.close();
  await startGateway('second');
  await waitFor(ws,m=>m.item?.title==='second','reconnected gateway');
});

for (const [trusted,feedPolicy] of [[false],[true],[true,'disabled']]) test(`双节点删除与订阅实际投递，白名单=${trusted}, policy=${feedPolicy}`, { timeout: 15000 }, async (t) => {
  const dir = dirOf(t);
  const idA = createIdentity({ dataDir: dir, nodeId: "browser-peer-admin" });
  const reservation = new Server().listen(0,'127.0.0.1');
  await once(reservation,'listening');
  const portB = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const sourceNews = t.mock.fn(async () => [{title:'remote news', link:'https://example.invalid/'}]);
  const a = await startNodeWith(t, {
    self: { id: "peer-a", port: 0, host: "127.0.0.1" },
    peers: [{ id: "peer-b", host: "127.0.0.1", port: portB }],
    access: { admin: [idA.pubB64], gateway:[idA.pubB64], peers:['peer-b'] },
  }, join(dir, "a"));
  const bStart = await startNodeWith(t, {
    self: { id: "peer-b", port: portB, host: "127.0.0.1" },
    peers: [{ id: "peer-a", host: "127.0.0.1", port: a.port }],
    access: { peers: trusted ? ['peer-a'] : [], feedPolicy },
    feed: { gateway: true, sourceNews, newsIntervalMs: 60000 },
  }, join(dir, "b"));
  await new Promise((r) => setTimeout(r, 600));

  const wb = await connect(t, bStart.url);
  await login(wb, createIdentity({ dataDir: dir, nodeId: "browser-b" }), "wb", "watcher");
  const wa = await connect(t, a.url);
  await login(wa, idA, "wa", "admin");

  wa.send(JSON.stringify(frame('feed-subscribe','remote','wa')));
  wa.send(JSON.stringify({ type: "new_channel", channel: "pchan" }));
  await waitFor(wb,m=>m.type==='channels' && m.list.includes('pchan'),'channel received');
  const subscribed = trusted && feedPolicy !== 'disabled';
  assert.equal(sourceNews.mock.callCount(),Number(subscribed));
  if (subscribed) assert.equal((await waitFor(wa,m=>m.type==='feed-news','remote news')).item.title,'remote news');
  wa.send(JSON.stringify({ type: "channel-delete-propose", channel: "pchan" }));
  const invite = await waitFor(wa, (m) => m.type === "channel-delete-invite" && m.channel === "pchan", "invite");
  assert.ok(invite.reqId);
  wa.send(JSON.stringify({ type: "channel-delete-agree", channel: "pchan", reqId: invite.reqId }));
  await waitFor(wa, (m) => m.type === "channel-deleted" && m.channel === "pchan", "delete done");
  wa.send(JSON.stringify({type:'new_channel',channel:'barrier'}));
  const channelsAtB = await waitFor(wb,m=>m.type==='channels' && m.list.includes('barrier'),'peer barrier');
  assert.equal(wb._frames.some(m=>m.type==='channel-deleted' && m.channel==='pchan'),trusted);
  assert.equal(channelsAtB.list.includes('pchan'),!trusted);
});
