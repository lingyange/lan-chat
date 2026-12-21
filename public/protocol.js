(() => {
  const DEFAULT_CHANNEL = "general";
  const CHANNEL_RE = /^[a-zA-Z0-9_\-\u4e00-\u9fa5]{1,32}$/;

  function isValidChannel(ch) {
    return typeof ch === "string" && CHANNEL_RE.test(ch);
  }

  globalThis.LanChatProtocol = Object.freeze({ DEFAULT_CHANNEL, CHANNEL_RE, isValidChannel });
})();
