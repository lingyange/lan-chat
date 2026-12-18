import test from "node:test";
import assert from "node:assert/strict";
import { createDiscovery } from "./discovery.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("两个实例在同一组播组互相发现，且滤掉自己", async () => {
  const foundA = [];
  const foundB = [];
  const multicastPort = 50000 + Math.floor(Math.random() * 1000);
  const base = { multicastAddr: "239.255.55.88", multicastPort, intervalMs: 60 };
  const a = createDiscovery({ ...base, nodeId: "c-a", nick: "阿A", port: 44001, onPeer: (p) => foundA.push(p) });
  const b = createDiscovery({ ...base, nodeId: "c-b", nick: "阿B", port: 44002, onPeer: (p) => foundB.push(p) });
  try {
    await wait(600);
    assert.ok(foundA.some((p) => p.nodeId === "c-b"), "A 应发现 B");
    assert.ok(foundB.some((p) => p.nodeId === "c-a"), "B 应发现 A");
    assert.ok(!foundA.some((p) => p.nodeId === "c-a"), "A 不应把自己当邻居");
  } finally {
    a.close();
    b.close();
  }
});