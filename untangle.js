(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.HermesUntangle = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const COMPACTION_MARKERS = [
    "[PRIOR CONTEXT — for reference only; not a new message]",
    "[CONTEXT COMPACTION — REFERENCE ONLY]",
    "[PRIOR CONTEXT - for reference only; not a new message]",
    "[CONTEXT COMPACTION - REFERENCE ONLY]",
  ];

  const FINGERPRINT_IGNORED_FIELDS = new Set([
    "id",
    "session_id",
    "timestamp",
    "created_at",
    "updated_at",
    "compacted",
  ]);

  function sessionId(session) {
    const value = session?.session_id || session?.id;
    if (!value) throw new Error("A session object has neither 'id' nor 'session_id'.");
    return String(value);
  }

  function canonical(value) {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`;
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }

  function normalizedContent(message) {
    const value = message?.content;
    if (value === null || value === undefined) return "";
    return typeof value === "string" ? value : canonical(value);
  }

  function isCompactionContext(message) {
    const text = normalizedContent(message);
    return COMPACTION_MARKERS.some((marker) => text.includes(marker));
  }

  function hasDeliveredOutOfBandUserMessage(value, depth = 0) {
    if (depth > 5 || value === null || value === undefined) return false;
    if (Array.isArray(value)) return value.some((item) => hasDeliveredOutOfBandUserMessage(item, depth + 1));
    if (typeof value === "object") return Object.values(value).some((item) => hasDeliveredOutOfBandUserMessage(item, depth + 1));
    if (typeof value !== "string") return false;

    const text = value.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n").replace(/\\r/g, "\n");
    const pattern = /\[OUT-OF-BAND USER MESSAGE(?:[^\]]*)\]\s*([\s\S]*?)(?:\s*\[\/OUT-OF-BAND USER MESSAGE\]|$)/gi;
    let match;
    while ((match = pattern.exec(text))) {
      const content = match[1].trim();
      if (content && content !== "<their message>") return true;
    }
    return false;
  }

  function strongKeys(message) {
    const keys = new Set();
    if (message?.tool_call_id) keys.add(`tool_result_id\u0000${String(message.tool_call_id)}`);

    const calls = message?.tool_calls;
    if (Array.isArray(calls)) {
      calls.forEach((call) => {
        if (call && typeof call === "object" && call.id) {
          keys.add(`assistant_tool_call_id\u0000${String(call.id)}`);
        }
      });
    }

    if (message?.platform_message_id !== null && message?.platform_message_id !== undefined && message.platform_message_id !== "") {
      keys.add(`platform_message_id\u0000${String(message.platform_message_id)}`);
    }
    return keys;
  }

  function fingerprint(message) {
    const payload = {};
    Object.keys(message || {}).forEach((key) => {
      if (!FINGERPRINT_IGNORED_FIELDS.has(key)) payload[key] = message[key];
    });
    return canonical(payload);
  }

  function hasIntersection(left, right) {
    for (const value of left) if (right.has(value)) return true;
    return false;
  }

  function inheritedPrefixLength(childMessages, ancestorMessages) {
    const ancestorKeys = new Set();
    const ancestorFingerprints = new Set();
    ancestorMessages.forEach((message) => {
      strongKeys(message).forEach((key) => ancestorKeys.add(key));
      ancestorFingerprints.add(fingerprint(message));
    });

    const reasons = [];
    let cut = 0;
    for (const message of childMessages) {
      let reason = null;
      if (isCompactionContext(message)) {
        reason = "synthetic compaction context";
      } else if (!hasDeliveredOutOfBandUserMessage(message)) {
        const keys = strongKeys(message);
        if (keys.size && hasIntersection(keys, ancestorKeys)) {
          reason = "reused stable message/tool identifier";
        } else if (ancestorFingerprints.has(fingerprint(message))) {
          reason = "exact inherited message fingerprint";
        }
      }

      if (!reason) break;
      reasons.push(reason);
      cut += 1;
    }
    return { cut, reasons };
  }

  function lineageForLeaf(byId, leafId) {
    const chain = [];
    const seen = new Set();
    let current = byId.get(String(leafId));
    let missingParentId = null;

    while (current) {
      const id = sessionId(current);
      if (seen.has(id)) throw new Error(`Cycle in parent_session_id at ${id}.`);
      seen.add(id);
      chain.push(current);

      const parentValue = current.parent_session_id;
      if (!parentValue) break;
      const parentId = String(parentValue);
      if (!byId.has(parentId)) {
        missingParentId = parentId;
        break;
      }
      current = byId.get(parentId);
    }

    chain.reverse();
    return { chain, missingParentId };
  }

  function detectionReasonCounts(reasons) {
    const counts = {};
    [...new Set(reasons)].sort().forEach((reason) => {
      counts[reason] = reasons.filter((candidate) => candidate === reason).length;
    });
    return counts;
  }

  function timestampIso(value) {
    if (value === null || value === undefined || value === "") return null;
    let date;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) date = new Date(numeric > 10_000_000_000 ? numeric : numeric * 1000);
    else date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
  }

  function countToolCalls(messages) {
    const assistantCalls = messages.reduce((total, message) => {
      if (Array.isArray(message.tool_calls)) return total + message.tool_calls.length;
      if (typeof message.tool_calls === "string" && message.tool_calls) {
        try {
          const parsed = JSON.parse(message.tool_calls);
          return total + (Array.isArray(parsed) ? parsed.length : 1);
        } catch { return total + 1; }
      }
      return total;
    }, 0);
    const toolRows = messages.filter((message) => message.role === "tool").length;
    return Math.max(assistantCalls, toolRows);
  }

  function reconstruct(chain, missingParentId) {
    const logicalEvents = [];
    const ancestorPhysicalMessages = [];
    const rows = [];

    chain.forEach((session, lineageIndex) => {
      const messages = Array.isArray(session.messages) ? session.messages : [];
      const result = lineageIndex === 0
        ? { cut: 0, reasons: [] }
        : inheritedPrefixLength(messages, ancestorPhysicalMessages);

      messages.slice(result.cut).forEach((message, offset) => {
        logicalEvents.push({
          ...message,
          _provenance: {
            lineage_index: lineageIndex,
            session_id: sessionId(session),
            session_title: session.title ?? null,
            physical_message_index: result.cut + offset,
            physical_message_id: message.id ?? null,
            timestamp_iso: timestampIso(message.timestamp),
          },
        });
      });

      rows.push({
        lineage_index: lineageIndex,
        session_id: sessionId(session),
        title: session.title ?? null,
        parent_session_id: session.parent_session_id ?? null,
        physical_messages: messages.length,
        inherited_prefix_removed: result.cut,
        novel_messages_kept: messages.length - result.cut,
        first_kept_physical_index: result.cut < messages.length ? result.cut : null,
        detection_reasons: detectionReasonCounts(result.reasons),
      });

      // Deliberately include inherited copies from every preceding physical
      // session so stable IDs remain available for later child comparisons.
      ancestorPhysicalMessages.push(...messages);
    });

    const physicalMessageCount = rows.reduce((sum, row) => sum + row.physical_messages, 0);
    const inheritedMessagesRemoved = rows.reduce((sum, row) => sum + row.inherited_prefix_removed, 0);
    return {
      events: logicalEvents,
      report: {
        lineage_session_count: chain.length,
        physical_message_count: physicalMessageCount,
        inherited_messages_removed: inheritedMessagesRemoved,
        logical_message_count: logicalEvents.length,
        missing_parent_session_id: missingParentId,
        sessions: rows,
      },
    };
  }

  function untangleSessions(sessions) {
    if (!Array.isArray(sessions) || !sessions.length) {
      return {
        sessions: [],
        summary: {
          physical_session_count: 0,
          logical_session_count: 0,
          physical_message_count: 0,
          inherited_messages_removed: 0,
          logical_message_count: 0,
        },
      };
    }

    const byId = new Map();
    sessions.forEach((session) => {
      const id = sessionId(session);
      if (byId.has(id)) throw new Error(`Duplicate session ID ${id}.`);
      byId.set(id, session);
    });

    // Validate every chain, including components that would otherwise have no
    // leaf because a malformed export contains a cycle.
    byId.forEach((_, id) => lineageForLeaf(byId, id));

    const parentIds = new Set(
      sessions.filter((session) => session.parent_session_id).map((session) => String(session.parent_session_id))
    );
    const leaves = sessions.filter((session) => !parentIds.has(sessionId(session)));
    if (!leaves.length) throw new Error("No lineage leaves found in the session export.");

    const logicalSessions = leaves.map((leaf) => {
      const leafId = sessionId(leaf);
      const { chain, missingParentId } = lineageForLeaf(byId, leafId);
      const { events, report } = reconstruct(chain, missingParentId);
      const rootSession = chain[0];
      return {
        ...leaf,
        id: leafId,
        messages: events,
        message_count: events.length,
        tool_call_count: countToolCalls(events),
        started_at: rootSession.started_at ?? leaf.started_at,
        __untangleReport: {
          ...report,
          selected_leaf_session_id: leafId,
          applied: chain.length > 1 || report.inherited_messages_removed > 0,
        },
      };
    });

    const reports = logicalSessions.map((session) => session.__untangleReport);
    return {
      sessions: logicalSessions,
      summary: {
        physical_session_count: sessions.length,
        logical_session_count: logicalSessions.length,
        physical_message_count: sessions.reduce((sum, session) => sum + (session.messages?.length || 0), 0),
        inherited_messages_removed: reports.reduce((sum, report) => sum + report.inherited_messages_removed, 0),
        logical_message_count: reports.reduce((sum, report) => sum + report.logical_message_count, 0),
        lineages_merged: reports.filter((report) => report.lineage_session_count > 1).length,
        missing_parent_count: reports.filter((report) => report.missing_parent_session_id).length,
      },
    };
  }

  return {
    COMPACTION_MARKERS,
    canonical,
    fingerprint,
    hasDeliveredOutOfBandUserMessage,
    inheritedPrefixLength,
    isCompactionContext,
    lineageForLeaf,
    normalizedContent,
    reconstruct,
    sessionId,
    strongKeys,
    untangleSessions,
  };
});
