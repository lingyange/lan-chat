import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync, existsSync, mkdirSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { rootCertificates } from "node:tls";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createHttpsServer } from "node:https";
import { WebSocketServer, WebSocket } from "ws";
import { resolveServerTls, resolvePeerTls, tlsPeerOptions } from "./tls.js";

import { startNode } from "./node.js";
import { createIdentity } from "./identity.js";

function openssl(args, cwd) {
  return execFileSync(process.env.TLS_OPENSSL || "openssl", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

const CA_CNF = "[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\nprompt=no\n[dn]\nCN=lan-chat-test-ca\n[v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n";
const SRV_CNF = "[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n";

function makeCa(dir, name = "ca") {
  writeFileSync(join(dir, `${name}.cnf`), CA_CNF);
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, `${name}.key`), "-out", join(dir, `${name}.pem`), "-days", "30", "-config", join(dir, `${name}.cnf`)], dir);
  return { keyFile: join(dir, `${name}.key`), certFile: join(dir, `${name}.pem`), cert: readFileSync(join(dir, `${name}.pem`), "utf8"), key: readFileSync(join(dir, `${name}.key`), "utf8") };
}

function makeServerCert(dir, ca, name = "srv") {
  writeFileSync(join(dir, `${name}.cnf`), SRV_CNF);
  openssl(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, `${name}.key`), "-out", join(dir, `${name}.csr`), "-config", join(dir, `${name}.cnf`)], dir);
  openssl(["x509", "-req", "-in", join(dir, `${name}.csr`), "-CA", ca.certFile, "-CAkey", ca.keyFile, "-CAcreateserial", "-out", join(dir, `${name}.pem`), "-days", "30", "-sha256", "-extfile", join(dir, `${name}.cnf`), "-extensions", "ext"], dir);
  return { keyFile: join(dir, `${name}.key`), certFile: join(dir, `${name}.pem`), key: readFileSync(join(dir, `${name}.key`), "utf8"), cert: readFileSync(join(dir, `${name}.pem`), "utf8") };
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "lctls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, "data");
  mkdirSync(dataDir);
  const ca = makeCa(dir);
  const srv = makeServerCert(dir, ca);
  return { dir, dataDir, ca, srv, caFile: ca.certFile, cleanEnv: {} };
}

for (const [name, text] of [
  ["非法文本", "not a certificate"],
  ["混合坏 bundle", `${rootCertificates[0]}\n-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----`],
  ["尾部垃圾", `${rootCertificates[0]}\ngarbage`],
]) {
  test(`CA 预检拒绝${name}`, (t) => {
    const { caFile, srv, dataDir } = fixture(t);
    writeFileSync(caFile, text);
    const env = { TLS_CA_FILE: caFile };
    assert.throws(() => tlsPeerOptions(undefined, env), /TLS CA 无效/);
    assert.throws(() => tlsPeerOptions({ ca: text }), /TLS CA 无效/);
    assert.throws(() => resolveServerTls({ tls: srv }, env, dataDir), /TLS CA 无效/);
  });
}

test("CA 预检：服务端和对端均优先环境变量，接受多张证书", (t) => {
  const { caFile, srv, ca, dataDir } = fixture(t);
  const bundle = `${ca.cert}\n${rootCertificates[0]}`.trim();
  writeFileSync(caFile, bundle);
  const tls = { ...srv, caFile: join(dataDir, "missing.pem") };
  const env = { TLS_CA_FILE: caFile };
  assert.equal(resolveServerTls({ tls }, env, dataDir).ca, bundle);
  assert.equal(tlsPeerOptions(tls, env).ca, bundle);
});

for (const globalTls of [false, true]) {
  test(`CA 预检：仅 ${globalTls ? "TLS_PEERS" : "peer.tls"} 启用时错误 CA 阻止启动`, async (t) => {
    const { dir, dataDir, caFile } = fixture(t);
    if (!globalTls) writeFileSync(caFile, "invalid");
    const saved = process.env;
    process.env = { TLS_CA_FILE: globalTls ? join(dir, "missing.pem") : caFile, TLS_PEERS: globalTls ? "1" : "" };
    t.after(() => { process.env = saved; });
    const self = { id: "a", host: "127.0.0.1", port: 0 };
    const peer = { ...self, id: "b", port: await freePort(), tls: !globalTls };
    await assert.rejects(async () => {
      const node = await startNode({ cfg: { self, peers: [peer] }, dataDir, publicDir: dir, shareDir: dir, listenHost: self.host, discoveryEnabled: false });
      node.close();
    }, /TLS CA/);
  });
}

test("自签生成不得写穿悬空证书链接或留下新密钥", (t) => {
  const { dataDir } = fixture(t);
  const target = join(dataDir, "target");
  symlinkSync(target, join(dataDir, "tls-cert.pem"));
  assert.throws(() => resolveServerTls({ tls: true }, {}, dataDir), /TLS/);
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(join(dataDir, "tls-key.pem")), false);
});

test("resolveServerTls: 默认与显式关闭返回 null", (t) => {
  const { dataDir, cleanEnv } = fixture(t);
  assert.equal(resolveServerTls(undefined, cleanEnv, dataDir), null);
  assert.equal(resolveServerTls({}, cleanEnv, dataDir), null);
  assert.equal(resolveServerTls({ tls: false }, cleanEnv, dataDir), null);
  for (const value of ["", "0", "false", "NO", " off "]) {
    const env = { TLS: value, TLS_PEERS: value, TLS_KEY: "", TLS_CERT: "", TLS_KEY_FILE: "", TLS_CERT_FILE: "", TLS_CA_FILE: "" };
    assert.equal(resolveServerTls({ tls: false, peers: [{ tls: false }] }, env, dataDir), null);
    assert.equal(resolvePeerTls({ tls: false }, {}, env).enabled, false);
  }
});

test("TLS 严格预检：非法开关不能被其他开关掩盖", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lctls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const tls of ["yes", "true", "false", "", null, 0, 1, []]) {
    assert.throws(() => resolveServerTls({ tls }, {}, dir), /cfg\.tls/);
    assert.throws(() => resolveServerTls({ peers: [{ tls: true }, { tls }] }, { TLS_PEERS: "1" }, dir), /peer\.tls/);
    assert.throws(() => resolvePeerTls({ tls }, {}, { TLS_PEERS: "1" }), /peer\.tls/);
  }
  assert.throws(() => resolvePeerTls({ tls: {} }, {}), /peer\.tls/);
  for (const value of ["treu", "2", "  ", false, null]) {
    assert.throws(() => resolveServerTls({}, { TLS: value }, dir), /TLS/);
    assert.throws(() => resolveServerTls({}, { TLS_PEERS: value }, dir), /TLS_PEERS/);
    assert.throws(() => resolvePeerTls({ tls: true }, {}, { TLS_PEERS: value }), /TLS_PEERS/);
  }
});

test("TLS 严格预检：空白材料不能触发明文或自动生成", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lctls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const field of ["TLS_KEY", "TLS_CERT", "TLS_KEY_FILE", "TLS_CERT_FILE", "TLS_CA_FILE"]) {
    assert.throws(() => resolveServerTls({}, { [field]: " \t" }, dir), new RegExp(field));
  }
  for (const field of ["key", "cert", "keyFile", "certFile", "caFile"]) {
    assert.throws(() => resolveServerTls({ tls: { auto: true, [field]: " " } }, {}, dir), new RegExp(field));
  }
  assert.throws(() => tlsPeerOptions({}, { TLS_CA_FILE: " " }), /TLS_CA_FILE/);
  assert.equal(existsSync(join(dir, "tls-key.pem")), false);
});

for (const [name, cfg, env, error] of [
  ["cfg.tls", { tls: "true" }, {}, /cfg\.tls/],
  ["peer.tls", { peers: [{ id: "b", host: "127.0.0.1", port: 1, tls: "true" }] }, {}, /peer\.tls/],
  ["TLS", {}, { TLS: "invalid" }, /TLS/],
  ["TLS_PEERS", {}, { TLS_PEERS: "invalid" }, /TLS_PEERS/],
  ["空白路径", {}, { TLS_KEY_FILE: " ", TLS_CERT_FILE: "\t" }, /TLS_(KEY|CERT)_FILE/],
]) {
  test(`TLS 严格预检：${name} 非法时拒绝启动`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lctls-"));
    const saved = process.env;
    t.after(() => { process.env = saved; rmSync(dir, { recursive: true, force: true }); });
    process.env = env;
    const self = { id: "a", host: "127.0.0.1", port: 0 };
    await assert.rejects(async () => {
      const node = await startNode({ cfg: { self, peers: [], ...cfg }, dataDir: dir, publicDir: dir, shareDir: dir, listenHost: self.host, discoveryEnabled: false });
      node.close();
    }, error);
  });
}

test("resolveServerTls: TLS=1 自动生成自签并持久化，重启复用", (t) => {
  const { dataDir, cleanEnv } = fixture(t);
  const first = resolveServerTls(undefined, { ...cleanEnv, TLS: "1" }, dataDir);
  assert.ok(first.key.includes("BEGIN"), "key 应为 PEM");
  assert.ok(first.cert.includes("BEGIN CERTIFICATE"), "cert 应为 PEM");
  const keyFile = join(dataDir, "tls-key.pem");
  const certFile = join(dataDir, "tls-cert.pem");
  assert.ok(existsSync(keyFile) && existsSync(certFile));
  assert.equal(readFileSync(keyFile, "utf8").trim(), first.key);
  assert.equal(readFileSync(certFile, "utf8").trim(), first.cert);
  const second = resolveServerTls(undefined, { TLS: "1" }, dataDir);
  assert.equal(second.key, first.key);
  assert.equal(second.cert, first.cert);
});

test("resolveServerTls: cfg.tls=true 使用已有文件，文件损坏抛错", (t) => {
  const { dataDir, cleanEnv, srv } = fixture(t);
  writeFileSync(join(dataDir, "tls-key.pem"), srv.key);
  writeFileSync(join(dataDir, "tls-cert.pem"), srv.cert);
  const got = resolveServerTls({ tls: true }, cleanEnv, dataDir);
  assert.equal(got.key, srv.key.trim());
  assert.equal(got.cert, srv.cert.trim());
  const badDir = join(dataDir, "bad");
  mkdirSync(badDir);
  writeFileSync(join(badDir, "tls-key.pem"), "not a key");
  writeFileSync(join(badDir, "tls-cert.pem"), "not a cert");
  assert.throws(() => resolveServerTls({ tls: true }, cleanEnv, badDir), /密钥|证书|PEM|tls/i);
});

test("resolveServerTls: cfg.tls=true 仅存在其中一个文件时不覆盖已有证书，抛错", (t) => {
  const { dataDir, cleanEnv, srv } = fixture(t);
  writeFileSync(join(dataDir, "tls-key.pem"), srv.key);
  assert.throws(() => resolveServerTls({ tls: true }, cleanEnv, dataDir), /tls-cert|证书/);
  assert.equal(readFileSync(join(dataDir, "tls-key.pem"), "utf8"), srv.key);
});

test("resolveServerTls: 已有文件不可读时抛错而非重新生成", (t) => {
  const { dataDir, cleanEnv, srv } = fixture(t);
  writeFileSync(join(dataDir, "tls-key.pem"), srv.key);
  writeFileSync(join(dataDir, "tls-cert.pem"), srv.cert);
  chmodSync(join(dataDir, "tls-cert.pem"), 0o000);
  t.after(() => { try { chmodSync(join(dataDir, "tls-cert.pem"), 0o600); } catch {} });
  if (process.getuid && process.getuid() === 0) return;
  assert.throws(() => resolveServerTls({ tls: true }, cleanEnv, dataDir), /tls-cert|读取/);
});

test("resolveServerTls: 自动生成失败（找不到 openssl）抛错", (t) => {
  const { dataDir } = fixture(t);
  const bad = join(dataDir, "no-such-openssl");
  assert.throws(() => resolveServerTls({ tls: { auto: true, openssl: bad } }, {}, dataDir), /openssl|生成/);
  assert.throws(() => resolveServerTls({ tls: true }, { TLS_OPENSSL: bad }, dataDir), /openssl|生成/);
  assert.equal(existsSync(join(dataDir, "tls-key.pem")), false);
  assert.equal(existsSync(join(dataDir, "tls-cert.pem")), false);
});

test("resolveServerTls: TLS_CERT_FILE 与 TLS_KEY_FILE 读取文件", (t) => {
  const { dataDir, cleanEnv, srv } = fixture(t);
  const got = resolveServerTls(undefined, { TLS_CERT_FILE: srv.certFile, TLS_KEY_FILE: srv.keyFile }, dataDir);
  assert.equal(got.key, srv.key.trim());
  assert.equal(got.cert, srv.cert.trim());
});

test("resolveServerTls: TLS_CERT_FILE 缺失抛错", (t) => {
  const { dir, dataDir, cleanEnv, srv } = fixture(t);
  assert.throws(() => resolveServerTls(undefined, { TLS_CERT_FILE: join(dir, "missing.pem"), TLS_KEY_FILE: srv.keyFile }, dataDir), /missing\.pem|读取/);
});

test("resolveServerTls: TLS_KEY 非空而 TLS_CERT 空 抛错", (t) => {
  const { dataDir, cleanEnv, srv } = fixture(t);
  assert.throws(() => resolveServerTls(undefined, { TLS_KEY: srv.key, TLS_CERT: "" }, dataDir), /证书|TLS_CERT/);
  assert.throws(() => resolveServerTls(undefined, { TLS_KEY: "", TLS_CERT: srv.cert }, dataDir), /密钥|TLS_KEY/);
});

test("resolveServerTls: TLS_KEY/TLS_CERT PEM 内容直接使用", (t) => {
  const { dataDir, cleanEnv, srv } = fixture(t);
  const got = resolveServerTls(undefined, { TLS_KEY: srv.key, TLS_CERT: srv.cert }, dataDir);
  assert.equal(got.key, srv.key.trim());
  assert.equal(got.cert, srv.cert.trim());
});

test("resolveServerTls: 无效 PEM 抛错", (t) => {
  const { dataDir, cleanEnv } = fixture(t);
  assert.throws(() => resolveServerTls(undefined, { TLS_KEY: "garbage", TLS_CERT: "garbage" }, dataDir), /密钥|证书|PEM|tls/i);
  assert.throws(() => resolveServerTls({ tls: { key: "   ", cert: "   " } }, cleanEnv, dataDir), /密钥|证书|空|PEM|tls/i);
  assert.throws(() => resolveServerTls({ tls: { keyFile: join(dataDir, "missing-key.pem"), certFile: join(dataDir, "missing-cert.pem") } }, cleanEnv, dataDir), /读取|missing/);
});

test("resolveServerTls: cfg.tls 对象支持 key/cert、keyFile/certFile、auto 与 caFile", (t) => {
  const { dataDir, cleanEnv, srv, ca } = fixture(t);
  const inline = resolveServerTls({ tls: { key: srv.key, cert: srv.cert, caFile: ca.certFile } }, cleanEnv, dataDir);
  assert.equal(inline.key, srv.key.trim());
  assert.equal(inline.cert, srv.cert.trim());
  assert.equal(inline.ca, ca.cert.trim());

  const byFile = resolveServerTls({ tls: { keyFile: srv.keyFile, certFile: srv.certFile } }, cleanEnv, dataDir);
  assert.equal(byFile.key, srv.key.trim());
  assert.equal(byFile.cert, srv.cert.trim());
  assert.equal("ca" in byFile, false);

  const auto = resolveServerTls({ tls: { auto: true } }, cleanEnv, dataDir);
  assert.ok(auto.key.includes("BEGIN") && auto.cert.includes("BEGIN CERTIFICATE"));

  assert.throws(() => resolveServerTls({ tls: { key: srv.key, cert: srv.cert, caFile: join(dataDir, "nope-ca.pem") } }, cleanEnv, dataDir), /ca|读取|nope-ca/i);
  writeFileSync(join(dataDir, "empty-ca.pem"), "  \n");
  assert.throws(() => resolveServerTls({ tls: { key: srv.key, cert: srv.cert, caFile: join(dataDir, "empty-ca.pem") } }, cleanEnv, dataDir), /ca|空/i);
});

test("resolveServerTls: cfg.tls 对象缺 key/cert 不回退自动生成，抛错", (t) => {
  const { dataDir, cleanEnv } = fixture(t);
  assert.throws(() => resolveServerTls({ tls: { auto: false } }, cleanEnv, dataDir), /密钥|证书|TLS/i);
  assert.throws(() => resolveServerTls({ tls: {} }, cleanEnv, dataDir), /密钥|证书|TLS/i);
});

test("tlsPeerOptions: 默认验证对端且不信任系统外 CA", (t) => {
  const { cleanEnv } = fixture(t);
  const opts = tlsPeerOptions(undefined, cleanEnv);
  assert.equal(opts.rejectUnauthorized, true);
  assert.equal("ca" in opts, false);
  assert.equal(opts.servername, undefined);
});

test("tlsPeerOptions: 读取 TLS_CA_FILE 与 cfg.tls.caFile，不可读或为空抛错", (t) => {
  const { cleanEnv, caFile, dir } = fixture(t);
  const fromEnv = tlsPeerOptions(undefined, { TLS_CA_FILE: caFile });
  assert.equal(fromEnv.rejectUnauthorized, true);
  assert.equal(fromEnv.ca, readFileSync(caFile, "utf8").trim());
  const fromCfg = tlsPeerOptions({ caFile }, cleanEnv);
  assert.equal(fromCfg.ca, readFileSync(caFile, "utf8").trim());
  const envWins = tlsPeerOptions({ caFile: join(dir, "missing.pem") }, { ...cleanEnv, TLS_CA_FILE: caFile });
  assert.equal(envWins.ca, readFileSync(caFile, "utf8").trim());
  assert.throws(() => tlsPeerOptions(undefined, { TLS_CA_FILE: join(dir, "missing-ca.pem") }), /missing-ca|CA|读取/i);
  assert.throws(() => tlsPeerOptions({ caFile: join(dir, "missing-ca.pem") }, cleanEnv), /missing-ca|CA|读取/i);
  writeFileSync(join(dir, "empty-ca.pem"), "\n");
  assert.throws(() => tlsPeerOptions(undefined, { TLS_CA_FILE: join(dir, "empty-ca.pem") }), /CA|空/i);
});

test("resolvePeerTls: 默认与显式关闭返回 false，TLS_PEERS 或 peer.tls 启用", (t) => {
  const { cleanEnv, caFile, dir } = fixture(t);
  assert.deepEqual(resolvePeerTls(undefined, {}, { ...cleanEnv, TLS_PEERS: "" }), { enabled: false });
  assert.deepEqual(resolvePeerTls({ id: "a", host: "127.0.0.1", port: 1 }, {}, cleanEnv), { enabled: false });
  assert.deepEqual(resolvePeerTls({ id: "a", host: "127.0.0.1", port: 1, tls: false }, {}, { TLS_PEERS: "0" }), { enabled: false });
  const byPeer = resolvePeerTls({ id: "a", host: "127.0.0.1", port: 1, tls: true }, {}, cleanEnv);
  assert.equal(byPeer.enabled, true);
  assert.equal(byPeer.options.rejectUnauthorized, true);
  assert.equal(byPeer.options.ca, undefined);
  const byEnv = resolvePeerTls({ id: "a", host: "127.0.0.1", port: 1 }, {}, { TLS_PEERS: "1", TLS_CA_FILE: caFile });
  assert.equal(byEnv.enabled, true);
  assert.equal(byEnv.options.rejectUnauthorized, true);
  assert.equal(byEnv.options.ca, readFileSync(caFile, "utf8").trim());
  const missingCa = join(dir, "no-such-ca.pem");
  assert.throws(() => resolvePeerTls({ id: "a", host: "127.0.0.1", port: 1, tls: true }, {}, { TLS_CA_FILE: missingCa }), /no-such-ca|CA|读取/i);
});

test("wss 互通：受信 CA 握手成功，未配置 CA 握手失败", async (t) => {
  const { dir, srv, caFile } = fixture(t);
  const server = createHttpsServer({ key: srv.key, cert: srv.cert }, (req, res) => res.end("ok"));
  const wss = new WebSocketServer({ server });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  t.after(() => { for (const c of wss.clients) c.terminate(); wss.close(); server.close(); });

  wss.on("connection", (ws) => ws.on("message", () => ws.send("pong")));
  const reply = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}`, { ...tlsPeerOptions(undefined, { TLS_CA_FILE: caFile }) });
    ws.on("open", () => ws.send("ping"));
    ws.on("message", (d) => { resolve(String(d)); ws.close(); });
    ws.on("error", reject);
  });
  assert.equal(reply, "pong");

  const failure = await new Promise((resolve) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}`, { ...tlsPeerOptions(undefined, {}) });
    ws.on("open", () => resolve(null));
    ws.on("error", (e) => resolve(e));
  });
  assert.ok(failure, "未信任自签 CA 必须握手失败");
  assert.match(String(failure.code || failure.message), /SELF_SIGNED|UNABLE_TO_VERIFY|CERT|DEPTH_ZERO|ERR_TLS/i);

  const badCaFile = makeCa(dir, "ca2").certFile;
  const wrong = await new Promise((resolve) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}`, { ...tlsPeerOptions(undefined, { TLS_CA_FILE: badCaFile }) });
    ws.on("open", () => resolve(null));
    ws.on("error", (e) => resolve(e));
  });
  assert.ok(wrong, "错误 CA 必须握手失败");
});

test("节点双 wss 互通：TLS_CA_FILE 信任后聊天可达；错误 CA 不连通", { timeout: 25000 }, async (t) => {
  const { dir, ca, srv } = fixture(t);
  const env = process.env;
  const saved = { ...env };
  process.env = { ...env, CHANNEL_PASSES: "{}", STORAGE_PASSPHRASE: "", WIRE_SECRET: "", TLS_KEY: "", TLS_CERT: "", TLS_KEY_FILE: "", TLS_CERT_FILE: "", TLS_CA_FILE: "", TLS: "", TLS_PEERS: "" };
  t.after(() => { process.env = saved; });

  const wrongDir = join(dir, "wrong");
  mkdirSync(wrongDir);
  const wrongCa = makeCa(wrongDir, "ca-wrong");
  const ident = createIdentity({ dataDir: join(dir, "ident"), nodeId: "tls-browser" });
  const clients = [];
  const start = async (id, port, peer) => {
    const host = "127.0.0.1";
    const peers = peer ? [{ id: peer.id, host, port: peer.port, tls: true }] : [];
    const cfg = { self: { id, host, port }, peers, tls: { key: srv.key, cert: srv.cert } };
    return startNode({ cfg, dataDir: join(dir, id), publicDir: join(dir, "pub"), shareDir: join(dir, "share"), listenHost: host, discoveryEnabled: false });
  };
  const waitChat = (ws) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), 8000);
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === "chat" && m.text === "hello-tls") { clearTimeout(timer); resolve(m.text); } };
  });
  const connectBrowser = (url, caFile) => new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { ...tlsPeerOptions(undefined, { TLS_CA_FILE: caFile }) });
    clients.push(ws);
    ws.on("error", reject);
    ws.addEventListener("message", function onMsg(e) {
      const m = JSON.parse(e.data);
      if (m.type !== "challenge") return;
      ws.removeEventListener("message", onMsg);
      const sig = ident.sign(["hello", "tlsc", "tlsu", ident.pubB64, m.challenge].join("|"));
      ws.send(JSON.stringify({ type: "hello", clientId: "tlsc", nick: "tlsu", pub: ident.pubB64, challenge: m.challenge, sig }));
      resolve(ws);
    });
  });

  let a = null, b = null, b2 = null;
  t.after(() => { try { a?.close(); } catch {} try { b?.close(); } catch {} try { b2?.close(); } catch {} for (const c of clients) try { c.close(); } catch {} });

  // 1) 双方都信任测试 CA：A→B 聊天经 wss 可达
  process.env.TLS_CA_FILE = ca.certFile;
  const portA = await freePort();
  b = await start("tls-b", await freePort(), { id: 'tls-a', port: portA });
  a = await start("tls-a", portA, b);
  assert.equal(a.protocol, "https");
  const wb = await connectBrowser(`wss://127.0.0.1:${b.port}`, ca.certFile);
  const gotChat = waitChat(wb);
  const wa = await connectBrowser(`wss://127.0.0.1:${a.port}`, ca.certFile);
  await new Promise((r) => setTimeout(r, 1200));
  const ts = Date.now();
  const id = "tls:msg:1";
  const sig = ident.sign(["chat", "general", "tlsc", "tlsu", "hello-tls", String(ts), id].join("|"));
  wa.send(JSON.stringify({ type: "chat", id, channel: "general", clientId: "tlsc", nick: "tlsu", text: "hello-tls", ts, pub: ident.pubB64, sig }));
  assert.equal(await gotChat, "hello-tls");
  a.close(); b.close(); a = b = null;
  for (const c of clients.splice(0)) try { c.close(); } catch {}
  await new Promise((r) => setTimeout(r, 150));

  // 2) A 用错误 CA 连接 B：握手失败，不会以 ws 回退拿到聊天
  const portA2 = await freePort();
  b2 = await start("tls-b2", await freePort(), { id: 'tls-a2', port: portA2 });
  process.env.TLS_CA_FILE = wrongCa.certFile;
  a = await start("tls-a2", portA2, b2);
  const wb2 = await connectBrowser(`wss://127.0.0.1:${b2.port}`, ca.certFile);
  const waitAny = new Promise((resolve) => {
    wb2.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.type === "chat" && m.text === "wrong-ca-msg") resolve(m.text); });
    setTimeout(() => resolve(null), 2500);
  });
  const ts2 = Date.now();
  const id2 = "tls:msg:2";
  const sig2 = ident.sign(["chat", "general", "tlsc", "tlsu", "wrong-ca-msg", String(ts2), id2].join("|"));
  // 浏览器直接发到 A 再由 A 转发；A 与 B 的 wss 因错误 CA 无法建立，B 不应收到
  const wa2 = await connectBrowser(`wss://127.0.0.1:${a.port}`, ca.certFile);
  await new Promise((r) => setTimeout(r, 300));
  wa2.send(JSON.stringify({ type: "chat", id: id2, channel: "general", clientId: "tlsc", nick: "tlsu", text: "wrong-ca-msg", ts: ts2, pub: ident.pubB64, sig: sig2 }));
  assert.equal(await waitAny, null);
});

test("CLI：TLS 配置错误时非零退出且不回退明文", async (t) => {
  const { dir, dataDir } = fixture(t);
  const cfgPath = join(dir, "nodes.json");
  writeFileSync(cfgPath, JSON.stringify({ self: { id: "cli-tls", host: "127.0.0.1", port: 0 }, peers: [{ id: "other", host: "127.0.0.1", port: await freePort(), tls: true }], tls: { keyFile: join(dir, "missing-key.pem"), certFile: join(dir, "missing-cert.pem") } }));
  const nodePath = fileURLToPath(new URL("./node.js", import.meta.url));
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [nodePath, "--config", cfgPath], { cwd: dataDir, env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR || tmpdir(), TLS: "" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve({ code: "timeout", out, err }); }, 5000);
    child.on("exit", (code, signal) => { clearTimeout(timer); resolve({ code: code ?? signal, out, err }); });
  });
  assert.notEqual(result.code, 0, `CLI 必须以非零退出，实际 ${result.code}，stdout=${result.out}`);
  assert.notEqual(result.code, "timeout", "TLS 配置错误不得启动明文监听");
  assert.match(result.err, /\[tls\]/);
  assert.match(result.err, /missing-key|读取|密钥/i);
});
