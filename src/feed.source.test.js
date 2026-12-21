import test from "node:test";
import assert from "node:assert/strict";
import { createFeedSource, sanitizeFeedNewsHtml, decodeHtmlEntities } from "./feed.source.js";

test("news source retains complete RSS items and reports parse failures without input", async () => {
  const events = [];
  let body = '<rss><channel><item><title>first</title><link>https://example.invalid/first</link></item><item><title>CANARY_BAD</title></channel></rss>';
  const source = createFeedSource({ feedConfig: {}, env: {}, fetchImpl: async () => ({ ok: true, arrayBuffer: async () => Buffer.from(body) }), log: (...args) => events.push(args) });
  assert.equal(await source.fetchParseNews("https://user:secret@example.invalid/rss", "rss", "private", true), "parse");
  assert.equal((await source.fetchParseNews("https://example.invalid/rss", "rss", "private"))[0].title, "first");
  assert.equal(events.filter(([name]) => name === "feed-parse-failed").length, 2);
  assert.doesNotMatch(JSON.stringify(events), /CANARY_BAD|user:secret|private/);
  body = '<rss><channel><item><title>a</title><link>a</link></item><item><title>bad</title></item><item><title>b</title><link>b</link></item></channel></rss>';
  assert.equal(await source.fetchParseNews('https://example.invalid/rss', 'rss', '', true), 'parse');
  assert.deepEqual((await source.fetchParseNews('https://example.invalid/rss', 'rss', '')).map(i => i.title), ['a', 'b']);
  body = "<rss><channel></channel></rss>";
  const count = events.length;
  assert.deepEqual(await source.fetchParseNews("https://example.invalid/rss", "rss", "private", true), []);
  assert.equal(events.slice(count).some(([name]) => name === "feed-parse-failed"), false);
  source.close();
});

test("news source distinguishes malformed formats, HTTP and network failure", async () => {
  let body = "null", status = 200, failed = false;
  const source = createFeedSource({ feedConfig: {}, env: {}, fetchImpl: async () => {
    if (failed) throw new Error("CANARY_SECRET");
    return { ok: status === 200, status, arrayBuffer: async () => Buffer.from(body) };
  }, log: () => {} });
  assert.equal(await source.fetchParseNews("https://example.invalid", "jin10", "", true), "parse");
  body = '{"data":[]}';
  assert.equal(await source.fetchParseNews("https://example.invalid", "csdn", "", true), "parse");
  body = "<html>empty</html>";
  assert.deepEqual(await source.fetchParseNews("https://example.invalid", "csdn", "", true), []);
  status = 503;
  assert.equal(await source.fetchParseNews("https://example.invalid", "rss", "", true), "http");
  failed = true;
  await assert.rejects(source.fetchParseNews("https://example.invalid", "rss", "", true), /CANARY_SECRET/);
  assert.deepEqual(await source.fetchParseNews("https://example.invalid", "rss", ""), []);
  assert.equal(decodeHtmlEntities("&lt;b&gt;"), "<b>");
  assert.equal(sanitizeFeedNewsHtml('<img src="javascript:bad">'), "");
  source.close();
});

test("stock source normalizes symbols and handles invalid or unavailable quotes", async () => {
  let calls = 0, body = 'var hq_str_sh600000="name,0,10,12";', failure = false;
  const source = createFeedSource({ feedConfig: {}, env: {}, fetchImpl: async (url) => {
    calls++;
    assert.match(url, /list=sh600000$/);
    if (failure) throw new Error("CANARY_QUOTE");
    return { ok: true, arrayBuffer: async () => Buffer.from(body) };
  }, log: () => {} });
  assert.equal(await source.defaultStockSource("invalid"), null);
  assert.equal(calls, 0);
  const quote = await source.defaultStockSource("600000");
  assert.equal(quote.price, 12);
  assert.equal(quote.chg, 2);
  assert.equal(quote.pct, 20);
  assert.ok(Number.isSafeInteger(quote.ts));
  body = "bad response";
  assert.equal(await source.defaultStockSource("sh600000"), null);
  failure = true;
  assert.equal(await source.defaultStockSource("600000"), null);
  source.close();
});

test("feed source reuses proxy, prefers environment and destroys dispatcher once", async () => {
  const agents = [], requests = [], events = [];
  class SyntheticAgent {
    constructor(opts) { this.opts = opts; this.destroyed = 0; agents.push(this); }
    destroy() { this.destroyed++; }
  }
  const source = createFeedSource({ feedConfig: { proxy: "fallback.invalid:8080" }, env: { FEED_PROXY: "user:pass@proxy.invalid:8080" }, proxyAgentClass: SyntheticAgent,
    fetchImpl: async (url, init) => { requests.push([url, init]); return { ok: true, arrayBuffer: async () => Buffer.from("<rss><channel></channel></rss>") }; },
    log: (...args) => events.push(args) });
  await source.fetchParseNews("https://example.invalid/a", "rss", "secret");
  await source.fetchParseNews("https://example.invalid/b", "rss", "secret");
  assert.equal(agents.length, 1);
  assert.match(agents[0].opts.uri, /proxy\.invalid:8080$/);
  assert.equal(agents[0].opts.token, "Basic " + Buffer.from("user:pass").toString("base64"));
  assert.equal(requests[0][1].dispatcher, agents[0]);
  assert.equal(requests[1][1].dispatcher, agents[0]);
  assert.doesNotMatch(JSON.stringify(events), /user:pass|secret|example\.invalid/);
  source.close();
  source.close();
  assert.equal(agents[0].destroyed, 1);
});

test("news source preserves RSS entities, Jin10 fields and CSDN titles", async () => {
  let body = '<rss><channel><item><title>&lt;b&gt;first&lt;/b&gt;</title><link>https://example.invalid/a</link><description>&lt;img src="https://example.invalid/a.png"&gt;</description></item></channel></rss>';
  const requests = [];
  const source = createFeedSource({ feedConfig: {}, env: {}, log: () => {}, fetchImpl: async (url, init) => {
    requests.push([url, init]);
    return { ok: true, arrayBuffer: async () => Buffer.from(body) };
  } });
  const [rss] = await source.fetchParseNews("https://example.invalid/rss", "rss", "fixture");
  assert.equal(rss.title, "first");
  assert.match(rss.desc, /<img src="https:\/\/example\.invalid\/a\.png">/);
  assert.ok(requests[0][1].signal instanceof AbortSignal);
  body = JSON.stringify({ data: [{ id: "abc", time: "2026-10-02 10:00:00", data: { title: "headline", content: "<p>body</p>" } }] });
  const [jin10] = await source.fetchParseNews("https://example.invalid/jin10", "jin10", "fixture");
  assert.equal(jin10.title, "headline");
  assert.equal(jin10.desc, "body");
  assert.equal(jin10.link, "https://flash.jin10.com/detail/abc");
  assert.equal(requests[1][1].headers.Accept, "application/json");
  body = '<a href="https://blog.csdn.net/user/article/details/123"><h4>CSDN title</h4></a>';
  assert.deepEqual((await source.fetchParseNews("https://example.invalid/csdn", "csdn", "fixture")).map(item => item.title), ["CSDN title"]);
  source.close();
});

test("source decodes GBK fallback and handles failed proxy construction without leaking credentials", async () => {
  const events = [];
  const requests = [];
  const source = createFeedSource({ feedConfig: { proxy: "user:pass@proxy.invalid:8080" }, env: {},
    proxyAgentClass: class { constructor() { throw new Error("CANARY_SECRET"); } },
    fetchImpl: async (url, init) => {
      requests.push(init);
      return { ok: true, arrayBuffer: async () => Buffer.concat([Buffer.from('<rss><item><title>'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('</title><link>https://example.invalid/a</link></item></rss>')]) };
    }, log: (...args) => events.push(args) });
  assert.equal((await source.fetchParseNews("https://example.invalid/rss", "rss", "fixture"))[0].title, "中文");
  assert.equal(requests[0].dispatcher, undefined);
  assert.match(JSON.stringify(events), /feed-proxy-failed/);
  assert.doesNotMatch(JSON.stringify(events), /user:pass|CANARY_SECRET|proxy\.invalid/);
  source.close();
});
