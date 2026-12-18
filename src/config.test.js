import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, isBootstrapConfig } from "./config.js";

test("loadConfig 解析 self 与 peers（用测试专用 fixture，避免耦合活跃本地配置）", () => {
  // 不读取活跃的 config/nodes.json（其 self/peers 随实际部署变化），而是构造临时 fixture
  const dir = mkdtempSync(join(tmpdir(), "cfg-"));
  const fp = join(dir, "nodes.json");
  writeFileSync(fp, JSON.stringify({
    self: { id: "c-3000", host: "0.0.0.0", port: 3000 },
    peers: [{ id: "c-3001", host: "10.0.0.1", port: 3001 }],
    crypto: { key: Buffer.alloc(32, 11).toString("base64") },
  }));
  try {
    const cfg = loadConfig(fp);
    assert.equal(cfg.self.id, "c-3000");
    assert.equal(cfg.peers.length, 1);
    assert.equal(cfg._bootstrap, undefined, "含 self 与 peers 不应判为 bootstrap");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("配置文件不存在时抛错", () => {
  assert.throws(() => loadConfig("config/absent.json"));
});

test("isBootstrapConfig 对空 self 返回 true", () => {
  assert.equal(isBootstrapConfig({ crypto: { key: "x" } }), true);
});

test("isBootstrapConfig 对空 peers 返回 true", () => {
  assert.equal(isBootstrapConfig({ self: { id: "c-0" }, peers: [] }), true);
});

test("isBootstrapConfig 对完整配置返回 false", () => {
  assert.equal(isBootstrapConfig({ self: { id: "c-0" }, peers: [{ id: "c-1" }] }), false);
});

test("loadConfig 精简配置不再抛错且标注 _bootstrap", () => {
  const cfg = loadConfig("config/nodes.min.json");
  assert.equal(cfg._bootstrap, true);
});
