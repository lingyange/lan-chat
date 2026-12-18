import dgram from "node:dgram";

export function createDiscovery({ nodeId, nick, port, tls = false, multicastAddr = "239.255.42.12", multicastPort = port, intervalMs = 3000, onPeer }) {
  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  socket.bind(multicastPort, () => {
    try {
      socket.addMembership(multicastAddr);
      socket.setMulticastLoopback(true);
    } catch {}
  });
  const payload = Buffer.from(JSON.stringify({ kind: "announce", nodeId, nick, port, tls: !!tls }));
  const timer = setInterval(() => {
    try { socket.send(payload, 0, payload.length, multicastPort, multicastAddr); } catch {}
  }, intervalMs);

  const seen = new Set();
  socket.on("message", (msg, rinfo) => {
    let m;
    try { m = JSON.parse(msg.toString("utf8")); } catch { return; }
    if (m && m.kind === "announce" && m.nodeId && m.nodeId !== nodeId && typeof onPeer === "function") {
      if (seen.has(m.nodeId)) return;
      seen.add(m.nodeId);
      onPeer({ nodeId: m.nodeId, host: rinfo.address, port: m.port, nick: m.nick, tls: !!(m.tls && m.tls !== "0") });
    }
  });
  socket.on("error", () => {});

  return {
    close() {
      clearInterval(timer);
      try { socket.dropMembership(multicastAddr); } catch {}
      try { socket.close(); } catch {}
    },
  };
}