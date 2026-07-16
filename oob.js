(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.HermesOutOfBand = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const BLOCK_PATTERN = /\[OUT-OF-BAND USER MESSAGE(?:[^\]]*)\]\s*([\s\S]*?)\s*\[\/OUT-OF-BAND USER MESSAGE\]/gi;
  const UNCLOSED_BLOCK_PATTERN = /\[OUT-OF-BAND USER MESSAGE(?:[^\]]*)\]\s*([\s\S]+)$/i;

  function normalizeEscapedNewlines(value) {
    return String(value)
      .replace(/\r\n/g, "\n")
      .replace(/\\r\\n/g, "\n")
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\n");
  }

  function nestedStringLeaves(value, depth = 0) {
    if (depth > 5 || value === null || value === undefined) return [];
    if (Array.isArray(value)) return value.flatMap((item) => nestedStringLeaves(item, depth + 1));
    if (typeof value === "object") return Object.values(value).flatMap((item) => nestedStringLeaves(item, depth + 1));
    if (typeof value !== "string") return [];

    const leaves = [];
    const trimmed = value.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try { return nestedStringLeaves(JSON.parse(trimmed), depth + 1); }
      catch { /* The raw string remains a valid fallback candidate. */ }
    }
    leaves.push(value);
    return leaves;
  }

  function extractFromText(value) {
    const text = normalizeEscapedNewlines(value);
    const messages = [];
    BLOCK_PATTERN.lastIndex = 0;
    let match;
    let sawClosedBlock = false;
    while ((match = BLOCK_PATTERN.exec(text))) {
      sawClosedBlock = true;
      const content = match[1].trim();
      // Hermes includes this literal placeholder in the system-prompt marker
      // documentation. It is not a delivered user message.
      if (content && content !== "<their message>") messages.push(content);
    }
    if (!sawClosedBlock) {
      const unclosed = text.match(UNCLOSED_BLOCK_PATTERN);
      const content = unclosed?.[1]?.trim();
      if (content && content !== "<their message>") messages.push(content);
    }
    return messages;
  }

  function extractOutOfBandMessages(content) {
    if (content === null || content === undefined) return [];
    const raw = typeof content === "string" ? content : JSON.stringify(content);
    const parsedLeaves = nestedStringLeaves(raw);
    const nestedMatches = parsedLeaves.flatMap(extractFromText);
    if (nestedMatches.length) return [...new Set(nestedMatches)];
    return extractFromText(raw);
  }

  function createOutOfBandEvent(sourceMessage, content, index) {
    return {
      id: `${sourceMessage.id ?? "message"}-oob-${index + 1}`,
      session_id: sourceMessage.session_id ?? null,
      role: "out_of_band",
      content,
      timestamp: sourceMessage.timestamp ?? null,
      _out_of_band: {
        delivered_mid_turn: true,
        source_message_id: sourceMessage.id ?? null,
        source_role: sourceMessage.role ?? null,
        source_tool_name: sourceMessage.tool_name ?? null,
        source_tool_call_id: sourceMessage.tool_call_id ?? null,
      },
    };
  }

  function interleaveOutOfBandEvents(messages) {
    const items = [];
    (messages || []).forEach((message) => {
      items.push(message);
      // Scan the complete physical row. Depending on the Hermes provider, the
      // appended tool result can live in content, codex_message_items, or
      // another serialized response field.
      extractOutOfBandMessages(message).forEach((content, index) => {
        items.push(createOutOfBandEvent(message, content, index));
      });
    });
    return items;
  }

  return {
    createOutOfBandEvent,
    extractOutOfBandMessages,
    interleaveOutOfBandEvents,
    normalizeEscapedNewlines,
  };
});
