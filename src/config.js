import { readFileSync } from "node:fs";

export function isBootstrapConfig(cfg) {
  return !cfg.self || !Array.isArray(cfg.peers) || cfg.peers.length === 0;
}

export function isLocalPeer(peer) {
  return ["127.0.0.1", "localhost", "::1"].includes(peer.host);
}

export function loadConfig(path = "config/nodes.json", id) {
  const cfg = JSON.parse(readFileSync(path, "utf8"));
  Object.defineProperty(cfg, "__path", { value: path, enumerable: false });
  if (isBootstrapConfig(cfg)) {
    cfg._bootstrap = true;
  } else if (id && id !== cfg.self.id) {
    // A local demo peer needs the original self as a neighbor, not itself.
    const index = cfg.peers.findIndex(p => p.id === id && isLocalPeer(p));
    if (index !== -1) {
      const host = cfg.self.host === "0.0.0.0" ? "127.0.0.1" : cfg.self.host;
      [cfg.self, cfg.peers[index]] = [cfg.peers[index], { ...cfg.self, host }];
    }
  }
  return cfg;
}
