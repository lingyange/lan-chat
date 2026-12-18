(function () {
  const makeLocalId = (channel, clientId) => "c:" + channel + ":" + clientId + ":" + Date.now() + ":" + (++makeLocalId.__seq);

  function mergeIncoming(list, msg) {
    const idx = list.findIndex((m) => m.id === msg.id);
    if (idx >= 0) return { isNew: false, index: idx };
    const index = list.length;
    list.push(msg);
    return { isNew: true, index };
  }

  function indexOutboundMsgs(outbox) {
    return outbox.slice().sort((a, b) => (a.created === b.created ? 0 : a.created - b.created));
  }

  const api = { makeLocalId, mergeIncoming, indexOutboundMsgs };
  makeLocalId.__seq = 0;
  if (typeof globalThis !== "undefined") globalThis.OfflineUtil = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();