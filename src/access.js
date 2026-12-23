function validPub(pub) {
  if (typeof pub !== "string" || !pub) return false;
  const buf = Buffer.from(pub, "base64");
  return buf.length === 32 && buf.toString("base64") === pub;
}

function validPeerId(id) {
  return typeof id === "string" && id.length > 0 && id.length <= 256;
}

export function createAccess(cfg) {
  const raw = cfg && typeof cfg === "object" && cfg.access && typeof cfg.access === "object" && !Array.isArray(cfg.access) ? cfg.access : {};
  const actions = Object.create(null);
  for (const [name, list] of Object.entries(raw)) {
    if (!Array.isArray(list)) continue;
    actions[name] = new Set(list.filter(name === 'peers' ? validPeerId : validPub));
  }
  function allow(action, id) {
    if (typeof action !== "string" || !action) return false;
    if (action === "channel-feeds-set" || action === "channel-feeds-reset" || action === "feed-probe") {
      return actions.admin?.has(id) || actions.feedAdmin?.has(id) || false;
    }
    if (action === "admin" || action === "channel-delete-propose" || action === "channel-delete-agree") {
      return actions.admin?.has(id) ?? false;
    }
    if (action === "gateway" || action === "chat-at-ai" || action === "feed-subscribe" || action === "feed-unsubscribe") {
      return actions.gateway?.has(id) ?? false;
    }
    if (action === 'peer-admin' || action === 'peer-gateway') return actions.peers?.has(id) ?? false;
    return actions[action]?.has(id) ?? false;
  }
  return {
    feedPolicy: raw.feedPolicy,
    actions: Object.keys(actions).sort(),
    allow,
  };
}
