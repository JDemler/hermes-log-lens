(() => {
  "use strict";

  const ROLE_FILTERS = ["user", "assistant", "tools", "out_of_band"];

  const state = {
    sessions: [],
    activeSessionId: null,
    filters: new Set(ROLE_FILTERS),
    query: "",
    fileNames: new Map(),
    timelineDays: [],
    activeDayIndex: 0,
    scrollFrame: null,
    selectedMessageKeys: new Set(),
  };

  const els = Object.fromEntries(
    [
      "welcomeView", "workspaceView", "fileInput", "openButton", "chooseButton", "addFilesButton",
      "dropZone", "sessionList", "sessionCount", "sessionKicker", "sessionTitle", "statsGrid",
      "searchInput", "filterGroup", "timeline", "resultsSummary", "emptyResults", "clearFilters",
      "detailsButton", "detailsDrawer", "drawerContent", "closeDetails", "drawerScrim", "toast",
      "allCount", "userCount", "assistantCount", "toolCount", "outOfBandCount", "sidebar", "openSidebar", "closeSidebar",
      "sessionView", "controlsWrap", "timelineNav", "previousDay", "nextDay", "dateSelect",
      "dayScrubber", "datePosition", "latestDay", "copyView", "copyViewLabel", "clearSelection",
    ].map((id) => [id, document.getElementById(id)])
  );

  const numberFormatter = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
  const exactNumberFormatter = new Intl.NumberFormat();
  const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  const timeFormatter = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const messageDateFormatter = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const dayFormatter = new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
  });

  function toDate(value) {
    if (value === null || value === undefined || value === "") return null;
    if (typeof value === "number") return new Date(value < 1e12 ? value * 1000 : value);
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function formatDate(value, short = false) {
    const date = toDate(value);
    if (!date) return "Unknown time";
    return short ? timeFormatter.format(date) : dateFormatter.format(date);
  }

  function formatMessageDate(value) {
    const date = toDate(value);
    return date ? messageDateFormatter.format(date) : "Unknown time";
  }

  function messageDay(value) {
    const date = toDate(value);
    if (!date) return { key: "unknown", label: "Unknown date" };
    const key = [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0"),
    ].join("-");
    return { key, label: dayFormatter.format(date) };
  }

  function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "—";
    if (seconds < 60) return `${Math.round(seconds)}s`;
    const minutes = Math.floor(seconds / 60);
    const remaining = Math.round(seconds % 60);
    if (minutes < 60) return `${minutes}m ${remaining}s`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${minutes % 60}m`;
  }

  function formatNumber(value, compact = true) {
    const number = Number(value);
    if (!Number.isFinite(number)) return "—";
    return compact ? numberFormatter.format(number) : exactNumberFormatter.format(number);
  }

  function safeJson(value, pretty = true) {
    if (typeof value === "string") {
      try { return JSON.stringify(JSON.parse(value), null, pretty ? 2 : 0); } catch { return value; }
    }
    try { return JSON.stringify(value, null, pretty ? 2 : 0); } catch { return String(value); }
  }

  function parseJsonRecords(text, fileName) {
    const trimmed = text.trim();
    if (!trimmed) throw new Error(`${fileName} is empty.`);

    try {
      const whole = JSON.parse(trimmed);
      return Array.isArray(whole) ? whole : [whole];
    } catch {
      const records = [];
      const errors = [];
      trimmed.split(/\r?\n/).forEach((line, index) => {
        if (!line.trim()) return;
        try { records.push(JSON.parse(line)); }
        catch (error) { errors.push(`line ${index + 1}: ${error.message}`); }
      });
      if (!records.length) throw new Error(`${fileName} is not valid JSON or JSONL (${errors[0] || "no records"}).`);
      if (errors.length) showToast(`Skipped ${errors.length} invalid line${errors.length === 1 ? "" : "s"} in ${fileName}.`, true);
      return records;
    }
  }

  function messageLike(record) {
    return record && typeof record === "object" && (
      typeof record.role === "string" ||
      (record.message && typeof record.message === "object" && typeof record.message.role === "string")
    );
  }

  function normalizeMessage(record, index, sessionId) {
    const base = record.message && typeof record.message === "object"
      ? { ...record, ...record.message }
      : { ...record };
    if (Array.isArray(base.content)) {
      base.content = base.content.map((item) => typeof item === "string" ? item : item.text || item.content || safeJson(item)).join("\n");
    } else if (base.content !== null && typeof base.content === "object") {
      base.content = base.content.text || safeJson(base.content);
    }
    base.content = base.content == null ? "" : String(base.content);
    base.role = String(base.role || base.type || "event").toLowerCase();
    base.id = base.id ?? `${sessionId}-message-${index + 1}`;
    base.session_id = base.session_id || sessionId;
    return base;
  }

  function sessionFromRecords(records, fileName) {
    const sessions = [];
    const flatMessages = [];

    const visit = (record) => {
      if (!record || typeof record !== "object") return;
      if (Array.isArray(record.sessions)) { record.sessions.forEach(visit); return; }
      if (Array.isArray(record.messages)) {
        const id = String(record.id || record.session_id || `${fileName}-${sessions.length + 1}`);
        sessions.push({ ...record, id, messages: record.messages.map((message, index) => normalizeMessage(message, index, id)), __fileName: fileName });
        return;
      }
      if (messageLike(record)) flatMessages.push(record);
      else sessions.push({ ...record, id: String(record.id || `${fileName}-${sessions.length + 1}`), messages: [], __fileName: fileName });
    };

    records.forEach(visit);

    if (flatMessages.length) {
      const groups = new Map();
      flatMessages.forEach((record) => {
        const value = record.message && typeof record.message === "object" ? { ...record, ...record.message } : record;
        const key = String(value.session_id || value.conversation_id || fileName);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(record);
      });
      groups.forEach((messages, id) => {
        const existing = sessions.find((session) => String(session.id) === id);
        if (existing) existing.messages.push(...messages.map((message, index) => normalizeMessage(message, existing.messages.length + index, id)));
        else sessions.push({ id, title: fileName.replace(/\.(jsonl?|ndjson)$/i, ""), messages: messages.map((message, index) => normalizeMessage(message, index, id)), __fileName: fileName });
      });
    }

    return sessions;
  }

  function uniqueSessionId(session) {
    let id = String(session.id || "session");
    let suffix = 2;
    while (state.sessions.some((item) => String(item.id) === id)) id = `${session.id}-${suffix++}`;
    return id;
  }

  async function loadFiles(files) {
    const accepted = Array.from(files || []).filter((file) => /\.(jsonl?|ndjson)$/i.test(file.name) || file.type === "application/json" || !file.type);
    if (!accepted.length) { showToast("Choose a JSON, JSONL, or NDJSON file.", true); return; }
    let added = 0;
    const failures = [];
    const loadSummary = {
      physicalSessions: 0,
      logicalSessions: 0,
      inheritedRemoved: 0,
      lineagesMerged: 0,
      missingParents: 0,
    };

    for (const file of accepted) {
      try {
        const records = parseJsonRecords(await file.text(), file.name);
        const physicalSessions = sessionFromRecords(records, file.name);
        const untangled = window.HermesUntangle.untangleSessions(physicalSessions);
        const sessions = untangled.sessions;
        loadSummary.physicalSessions += untangled.summary.physical_session_count;
        loadSummary.logicalSessions += untangled.summary.logical_session_count;
        loadSummary.inheritedRemoved += untangled.summary.inherited_messages_removed;
        loadSummary.lineagesMerged += untangled.summary.lineages_merged;
        loadSummary.missingParents += untangled.summary.missing_parent_count;
        sessions.forEach((session) => {
          session.id = uniqueSessionId(session);
          state.sessions.push(session);
          state.fileNames.set(String(session.id), file.name);
          added += 1;
        });
      } catch (error) { failures.push(error.message); }
    }

    if (!added) { showToast(failures[0] || "No sessions found in these files.", true); return; }
    state.activeSessionId = state.sessions[state.sessions.length - added].id;
    state.selectedMessageKeys.clear();
    selectAllFilters();
    state.query = "";
    els.searchInput.value = "";
    els.welcomeView.classList.add("is-hidden");
    els.workspaceView.classList.remove("is-hidden");
    renderAll();
    const untangleNote = loadSummary.inheritedRemoved
      ? ` · ${loadSummary.inheritedRemoved} inherited message${loadSummary.inheritedRemoved === 1 ? "" : "s"} removed`
      : "";
    const physicalNote = loadSummary.physicalSessions !== loadSummary.logicalSessions
      ? ` from ${loadSummary.physicalSessions} physical sessions`
      : "";
    const warningNote = loadSummary.missingParents
      ? ` · ${loadSummary.missingParents} missing parent${loadSummary.missingParents === 1 ? "" : "s"}`
      : "";
    showToast(`${added} logical session${added === 1 ? "" : "s"} loaded${physicalNote}${untangleNote}${warningNote}${failures.length ? ` · ${failures.length} skipped` : ""}.`, Boolean(failures.length || loadSummary.missingParents));
    els.fileInput.value = "";
  }

  function activeSession() {
    return state.sessions.find((session) => String(session.id) === String(state.activeSessionId)) || state.sessions[0];
  }

  function sessionTimes(session) {
    const messageTimes = (session.messages || []).map((message) => toDate(message.timestamp)?.getTime()).filter(Number.isFinite);
    const start = toDate(session.started_at)?.getTime() ?? (messageTimes.length ? Math.min(...messageTimes) : null);
    const end = toDate(session.ended_at)?.getTime() ?? (messageTimes.length ? Math.max(...messageTimes) : null);
    return { start, end, duration: start !== null && end !== null ? Math.max(0, (end - start) / 1000) : null };
  }

  function getCalls(message) {
    if (Array.isArray(message.tool_calls)) return message.tool_calls;
    if (!message.tool_calls) return [];
    try { const parsed = JSON.parse(message.tool_calls); return Array.isArray(parsed) ? parsed : [parsed]; }
    catch { return [message.tool_calls]; }
  }

  function callInfo(call) {
    if (!call || typeof call !== "object") return { id: "", name: "tool", args: call };
    const fn = call.function || call;
    return {
      id: call.id || call.call_id || call.tool_call_id || "",
      name: fn.name || call.name || call.tool_name || call.type || "tool",
      args: fn.arguments ?? call.arguments ?? call.input ?? call.args ?? "",
    };
  }

  function sessionCounts(session) {
    const messages = session.messages || [];
    const displayMessages = window.HermesOutOfBand.interleaveOutOfBandEvents(messages);
    const assistantCalls = messages.reduce((sum, message) => sum + getCalls(message).length, 0);
    const tools = messages.filter((message) => message.role === "tool");
    return {
      all: displayMessages.length,
      user: messages.filter((message) => message.role === "user").length,
      assistant: messages.filter((message) => message.role === "assistant").length,
      tools: Number(session.tool_call_count) || Math.max(assistantCalls, tools.length),
      toolMessages: tools.length,
      outOfBand: displayMessages.filter((message) => message.role === "out_of_band").length,
    };
  }

  function renderAll() {
    renderSessionList();
    renderSessionHeader();
    renderTimeline();
    renderDrawer();
  }

  function renderSessionList() {
    els.sessionList.replaceChildren();
    els.sessionCount.textContent = state.sessions.length;
    state.sessions.forEach((session) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `session-item${String(session.id) === String(state.activeSessionId) ? " is-active" : ""}`;
      const counts = sessionCounts(session);
      const times = sessionTimes(session);
      const report = session.__untangleReport;
      const lineageNote = report?.applied
        ? node("div", "session-lineage", `↳ ${report.lineage_session_count} physical sessions · ${report.inherited_messages_removed} inherited removed`)
        : null;
      button.append(
        node("div", "session-item-top", [
          node("span", "session-source", session.source || session.platform || "Hermes"),
          node("time", "", times.start !== null ? formatDate(new Date(times.start), true) : "—"),
        ]),
        node("h3", "", session.title || session.display_name || `Session ${session.id}`),
        ...(lineageNote ? [lineageNote] : []),
        node("div", "session-range", [
          node("span", "", [node("b", "", "From"), times.start !== null ? formatDate(new Date(times.start)) : "Unknown"]),
          node("span", "", [node("b", "", session.ended_at ? "To" : "Last event"), times.end !== null ? formatDate(new Date(times.end)) : "Unknown"]),
        ]),
        node("div", "session-item-meta", [
          node("span", "", `${counts.user} user`),
          ...(counts.outOfBand ? [node("span", "session-oob-count", `${counts.outOfBand} OOB`)] : []),
          node("span", "", `${counts.tools} tools`),
          node("span", "", formatDuration(times.duration)),
        ])
      );
      button.addEventListener("click", () => {
        state.activeSessionId = session.id;
        state.selectedMessageKeys.clear();
        state.query = ""; selectAllFilters(); els.searchInput.value = "";
        closeSidebar(); renderAll();
        document.querySelector(".session-view")?.scrollTo({ top: 0 });
      });
      els.sessionList.append(button);
    });
  }

  function renderSessionHeader() {
    const session = activeSession();
    if (!session) return;
    const counts = sessionCounts(session);
    const times = sessionTimes(session);
    const report = session.__untangleReport;
    els.sessionTitle.textContent = session.title || session.display_name || `Session ${session.id}`;
    const lineageLabel = report?.applied
      ? ` · untangled ${report.lineage_session_count} physical sessions · ${report.inherited_messages_removed} inherited removed`
      : "";
    els.sessionKicker.textContent = `${session.source || "Hermes"} · ${times.start !== null ? formatDate(new Date(times.start)) : "Unknown time"} · ${state.fileNames.get(String(session.id)) || session.__fileName || "log file"}${lineageLabel}`;
    els.statsGrid.replaceChildren();

    const stats = [
      ["Messages", formatNumber(session.message_count ?? counts.all, false), `${counts.user} user${counts.outOfBand ? ` · ${counts.outOfBand} OOB` : ""}`],
      ["Tool calls", formatNumber(session.tool_call_count ?? counts.tools, false), `${uniqueToolNames(session).length} types`],
      ["Duration", formatDuration(times.duration), session.end_reason || (session.ended_at ? "ended" : "recorded")],
      ["Tokens", formatNumber(totalTokens(session)), tokenBreakdown(session)],
      ["Model", session.model || "Unknown", session.source || "Hermes"],
    ];
    stats.forEach(([label, value, sub]) => {
      const stat = node("div", "stat");
      stat.append(node("span", "stat-label", label));
      const valueEl = node("span", "stat-value", value);
      if (sub && sub !== "—") valueEl.append(node("span", "stat-sub", sub));
      stat.append(valueEl);
      els.statsGrid.append(stat);
    });

    els.allCount.textContent = counts.all;
    els.userCount.textContent = counts.user;
    els.assistantCount.textContent = counts.assistant;
    els.toolCount.textContent = counts.tools;
    els.outOfBandCount.textContent = counts.outOfBand;
    updateFilterButtons();
  }

  function totalTokens(session) {
    const fields = ["input_tokens", "output_tokens", "reasoning_tokens"];
    const values = fields.map((field) => Number(session[field])).filter(Number.isFinite);
    if (values.length) return values.reduce((sum, value) => sum + value, 0);
    return (session.messages || []).reduce((sum, message) => sum + (Number(message.token_count) || 0), 0);
  }

  function tokenBreakdown(session) {
    const input = Number(session.input_tokens);
    const output = Number(session.output_tokens);
    if (!Number.isFinite(input) && !Number.isFinite(output)) return "—";
    return `${formatNumber(input || 0)} in · ${formatNumber(output || 0)} out`;
  }

  function uniqueToolNames(session) {
    const names = new Set();
    (session.messages || []).forEach((message) => {
      if (message.tool_name) names.add(message.tool_name);
      getCalls(message).forEach((call) => names.add(callInfo(call).name));
    });
    return [...names].filter(Boolean);
  }

  function searchableText(message, outputs) {
    const calls = getCalls(message).map((call) => {
      const info = callInfo(call);
      const output = outputs.get(String(info.id));
      return `${info.name} ${safeJson(info.args)} ${output?.content || ""}`;
    }).join(" ");
    return [message.role, message.content, message.reasoning, message.reasoning_content, message.tool_name, calls].filter(Boolean).join(" ").toLowerCase();
  }

  function messageSelectionKey(session, message, index) {
    return `${session.id}\u0000${index}\u0000${message.role || "event"}\u0000${message.id ?? ""}`;
  }

  function currentTimelineView() {
    const session = activeSession();
    if (!session) return null;
    const messages = session.messages || [];
    const displayMessages = window.HermesOutOfBand.interleaveOutOfBandEvents(messages);
    const outputs = new Map(messages.filter((message) => message.role === "tool" && message.tool_call_id).map((message) => [String(message.tool_call_id), message]));
    const pairedOutputIds = new Set(outputs.keys());
    const query = state.query.trim().toLowerCase();
    const entries = [];

    displayMessages.forEach((message, index) => {
      const calls = getCalls(message);
      if (message.role === "tool" && pairedOutputIds.has(String(message.tool_call_id))) return;
      const filterMatch =
        (state.filters.has("user") && message.role === "user") ||
        (state.filters.has("assistant") && message.role === "assistant") ||
        (state.filters.has("tools") && (message.role === "tool" || calls.length > 0)) ||
        (state.filters.has("out_of_band") && message.role === "out_of_band");
      const queryMatch = !query || searchableText(message, outputs).includes(query);
      if (filterMatch && queryMatch) {
        entries.push({
          message,
          index,
          day: messageDay(message.timestamp),
          selectionKey: messageSelectionKey(session, message, index),
        });
      }
    });

    return { session, messages, outputs, pairedOutputIds, query, entries };
  }

  function renderTimeline() {
    const view = currentTimelineView();
    if (!view) return;
    const { session, messages, outputs, pairedOutputIds, query, entries: visibleEntries } = view;
    let turn = 0;
    els.timeline.replaceChildren();

    const visibleSelectionKeys = new Set(visibleEntries.map((entry) => entry.selectionKey));
    state.selectedMessageKeys.forEach((key) => {
      if (!visibleSelectionKeys.has(key)) state.selectedMessageKeys.delete(key);
    });

    const daysByKey = new Map();
    visibleEntries.forEach(({ day }) => {
      if (!daysByKey.has(day.key)) {
        daysByKey.set(day.key, {
          ...day,
          count: 0,
          anchorId: `timeline-day-${day.key}`,
          index: daysByKey.size,
        });
      }
      daysByKey.get(day.key).count += 1;
    });

    let previousDayKey = null;
    const daySegmentCounts = new Map();
    visibleEntries.forEach(({ message, index, day, selectionKey }) => {
      const dayInfo = daysByKey.get(day.key);
      if (day.key !== previousDayKey) {
        const segment = daySegmentCounts.get(day.key) || 0;
        daySegmentCounts.set(day.key, segment + 1);
        const divider = node("div", "day-divider", [
          node("span", "day-divider-date", day.label),
          node("span", "day-divider-count", `${dayInfo.count} event${dayInfo.count === 1 ? "" : "s"}`),
        ]);
        divider.dataset.dayIndex = String(dayInfo.index);
        divider.id = segment === 0 ? dayInfo.anchorId : `${dayInfo.anchorId}-segment-${segment + 1}`;
        els.timeline.append(divider);
        previousDayKey = day.key;
      }

      if (message.role === "user" || message.role === "out_of_band") {
        turn += 1;
        const label = message.role === "out_of_band" ? `Turn ${turn} · out of band` : `Turn ${turn}`;
        els.timeline.append(node("div", `turn-divider${message.role === "out_of_band" ? " turn-divider-oob" : ""}`, label));
      }
      els.timeline.append(renderMessage(message, index, outputs, query, selectionKey));
    });

    const visible = visibleEntries.length;
    renderTimelineNavigator([...daysByKey.values()]);
    els.copyView.disabled = visible === 0;
    updateSelectionControls();

    els.emptyResults.classList.toggle("is-hidden", visible > 0);
    const hiddenPaired = messages.filter((message) => message.role === "tool" && pairedOutputIds.has(String(message.tool_call_id))).length;
    const untangleSummary = session.__untangleReport?.inherited_messages_removed
      ? ` · ${session.__untangleReport.inherited_messages_removed} inherited events removed`
      : "";
    els.resultsSummary.textContent = query || !allFiltersSelected()
      ? `${visible} matching event${visible === 1 ? "" : "s"}`
      : `${visible} timeline events · ${hiddenPaired} tool outputs paired with their calls${untangleSummary}`;
  }

  function filterDescription() {
    if (allFiltersSelected()) return "All events";
    const labels = {
      user: "User",
      assistant: "Assistant",
      tools: "Tools",
      out_of_band: "Out of band",
    };
    return ROLE_FILTERS.filter((filter) => state.filters.has(filter)).map((filter) => labels[filter]).join(" + ");
  }

  function plaintextMessage(message, index, outputs) {
    const timestamp = toDate(message.timestamp)?.toISOString() || "Unknown time";
    const role = message.role === "out_of_band"
      ? "OUT-OF-BAND USER"
      : message.role === "tool"
        ? `TOOL OUTPUT${message.tool_name ? `: ${message.tool_name}` : ""}`
        : String(message.role || "event").toUpperCase();
    const sections = [`[${timestamp}] ${role} (#${message.id ?? index + 1})`];
    const content = String(message.content || "").trim();
    if (content) sections.push(content);

    const reasoning = String(message.reasoning_content || (typeof message.reasoning === "string" ? message.reasoning : "")).trim();
    if (reasoning) sections.push(`Reasoning:\n${reasoning}`);

    getCalls(message).forEach((call) => {
      const info = callInfo(call);
      const output = outputs.get(String(info.id));
      const callSections = [`Tool call: ${info.name}${info.id ? ` (${info.id})` : ""}`, `Arguments:\n${safeJson(info.args)}`];
      if (output) callSections.push(`Output:\n${String(output.content || "(empty output)").trim()}`);
      else callSections.push("Output: (no correlated output found)");
      sections.push(callSections.join("\n"));
    });

    if (sections.length === 1) sections.push("(empty event)");
    return sections.join("\n\n");
  }

  function plaintextForCurrentView(view, entries = view.entries, selected = false) {
    const { session, outputs } = view;
    const times = sessionTimes(session);
    const start = times.start !== null ? new Date(times.start).toISOString() : "Unknown";
    const end = times.end !== null ? new Date(times.end).toISOString() : "Unknown";
    const header = [
      selected ? "HERMES LENS — SELECTED SESSION MESSAGES" : "HERMES LENS — FILTERED SESSION TRANSCRIPT",
      `Session: ${session.title || session.display_name || session.id}`,
      `Session ID: ${session.id}`,
      `Source: ${session.source || session.platform || "Hermes"}`,
      `Session range: ${start} to ${end}`,
      `${selected ? "Visible filter" : "Included"}: ${filterDescription()}`,
      ...(state.query.trim() ? [`Search: ${state.query.trim()}`] : []),
      `${selected ? "Selected messages" : "Matching events"}: ${entries.length}`,
      "Times below use ISO 8601.",
      "",
      "---",
      "",
    ];
    return header.concat(entries.map(({ message, index }) => plaintextMessage(message, index, outputs)).join("\n\n---\n\n")).join("\n");
  }

  function fallbackCopyText(text) {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.append(textarea);
    textarea.select();
    const copied = document.execCommand("copy");
    textarea.remove();
    if (!copied) throw new Error("Clipboard access was denied.");
  }

  async function copyCurrentView() {
    const view = currentTimelineView();
    if (!view?.entries.length) { showToast("There are no matching events to copy.", true); return; }
    const selectedEntries = view.entries.filter((entry) => state.selectedMessageKeys.has(entry.selectionKey));
    const copyingSelection = selectedEntries.length > 0;
    const entries = copyingSelection ? selectedEntries : view.entries;
    const text = plaintextForCurrentView(view, entries, copyingSelection);
    try {
      if (navigator.clipboard?.writeText) {
        try { await navigator.clipboard.writeText(text); }
        catch { fallbackCopyText(text); }
      } else {
        fallbackCopyText(text);
      }
      els.copyView.classList.add("is-copied");
      els.copyViewLabel.textContent = "Copied";
      const item = copyingSelection ? "selected message" : "filtered event";
      showToast(`${entries.length} ${item}${entries.length === 1 ? "" : "s"} copied as plaintext.`);
      window.setTimeout(() => {
        els.copyView.classList.remove("is-copied");
        updateSelectionControls();
      }, 1800);
    } catch (error) {
      showToast(`Could not copy: ${error.message}`, true);
    }
  }

  function updateSelectionControls() {
    const count = state.selectedMessageKeys.size;
    els.copyViewLabel.textContent = count ? `Copy selected (${count})` : "Copy view";
    els.copyView.title = count
      ? `Copy ${count} selected message${count === 1 ? "" : "s"} as plaintext`
      : "Copy the current filtered transcript as plaintext";
    els.clearSelection.hidden = count === 0;
  }

  function clearMessageSelection() {
    state.selectedMessageKeys.clear();
    els.timeline.querySelectorAll(".message.is-selected").forEach((article) => article.classList.remove("is-selected"));
    els.timeline.querySelectorAll(".message-select[aria-pressed='true']").forEach((button) => {
      button.classList.remove("is-active");
      button.setAttribute("aria-pressed", "false");
      button.setAttribute("aria-label", button.getAttribute("aria-label").replace(/^Deselect/, "Select"));
      button.title = "Select message to copy";
    });
    updateSelectionControls();
  }

  function renderTimelineNavigator(days) {
    state.timelineDays = days;
    state.activeDayIndex = Math.min(state.activeDayIndex, Math.max(0, days.length - 1));
    els.timelineNav.hidden = days.length === 0;
    els.dateSelect.replaceChildren();

    days.forEach((day, index) => {
      const option = node("option", "", `${day.label} — ${day.count} event${day.count === 1 ? "" : "s"}`);
      option.value = String(index);
      els.dateSelect.append(option);
    });

    els.dayScrubber.min = "0";
    els.dayScrubber.max = String(Math.max(0, days.length - 1));
    els.dayScrubber.disabled = days.length < 2;
    window.requestAnimationFrame(updateDateNavigatorFromScroll);
  }

  function setActiveDay(index) {
    if (!state.timelineDays.length) return;
    const safeIndex = Math.max(0, Math.min(index, state.timelineDays.length - 1));
    const day = state.timelineDays[safeIndex];
    state.activeDayIndex = safeIndex;
    els.dateSelect.value = String(safeIndex);
    els.dayScrubber.value = String(safeIndex);
    els.datePosition.textContent = `${safeIndex + 1} of ${state.timelineDays.length}`;
    els.previousDay.disabled = safeIndex === 0;
    els.nextDay.disabled = safeIndex === state.timelineDays.length - 1;
    els.latestDay.disabled = safeIndex === state.timelineDays.length - 1;
    els.timelineNav.setAttribute("aria-label", `Timeline navigation. ${day.label}, ${day.count} event${day.count === 1 ? "" : "s"}.`);
  }

  function jumpToDay(index, behavior = "smooth") {
    const day = state.timelineDays[index];
    const target = day ? document.getElementById(day.anchorId) : null;
    if (!target) return;
    setActiveDay(index);
    const scrollerRect = els.sessionView.getBoundingClientRect();
    const targetTop = els.sessionView.scrollTop + target.getBoundingClientRect().top - scrollerRect.top - els.controlsWrap.offsetHeight - 12;
    els.sessionView.scrollTo({ top: Math.max(0, targetTop), behavior });
  }

  function updateDateNavigatorFromScroll() {
    state.scrollFrame = null;
    if (!state.timelineDays.length || els.timelineNav.hidden) return;
    const threshold = els.controlsWrap.getBoundingClientRect().bottom + 18;
    const markers = els.timeline.querySelectorAll("[data-day-index]");
    let activeIndex = 0;
    markers.forEach((marker) => {
      if (marker.getBoundingClientRect().top <= threshold) activeIndex = Number(marker.dataset.dayIndex);
    });
    if (Math.ceil(els.sessionView.scrollTop + els.sessionView.clientHeight) >= els.sessionView.scrollHeight - 2) {
      activeIndex = state.timelineDays.length - 1;
    }
    setActiveDay(activeIndex);
  }

  function scheduleDateNavigatorUpdate() {
    if (state.scrollFrame !== null) return;
    state.scrollFrame = window.requestAnimationFrame(updateDateNavigatorFromScroll);
  }

  function renderMessage(message, index, outputs, query, selectionKey) {
    const role = ["user", "assistant", "tool", "out_of_band"].includes(message.role) ? message.role : "tool";
    const selected = state.selectedMessageKeys.has(selectionKey);
    const article = node("article", `message message-${role}${selected ? " is-selected" : ""}`);
    const avatarLabel = role === "user" ? "U" : role === "assistant" ? "H" : role === "out_of_band" ? "↯" : "↳";
    const rail = node("div", "message-rail");
    const selectButton = node("button", `message-select${selected ? " is-active" : ""}`, "✓");
    selectButton.type = "button";
    selectButton.setAttribute("aria-label", `${selected ? "Deselect" : "Select"} ${role === "out_of_band" ? "out-of-band user" : role} message ${message.id ?? index + 1}`);
    selectButton.setAttribute("aria-pressed", String(selected));
    selectButton.title = selected ? "Deselect message" : "Select message to copy";
    selectButton.addEventListener("click", () => {
      const nowSelected = !state.selectedMessageKeys.has(selectionKey);
      if (nowSelected) state.selectedMessageKeys.add(selectionKey);
      else state.selectedMessageKeys.delete(selectionKey);
      article.classList.toggle("is-selected", nowSelected);
      selectButton.classList.toggle("is-active", nowSelected);
      selectButton.setAttribute("aria-pressed", String(nowSelected));
      selectButton.setAttribute("aria-label", `${nowSelected ? "Deselect" : "Select"} ${role === "out_of_band" ? "out-of-band user" : role} message ${message.id ?? index + 1}`);
      selectButton.title = nowSelected ? "Deselect message" : "Select message to copy";
      updateSelectionControls();
    });
    rail.append(node("div", "message-avatar", avatarLabel), selectButton);
    article.append(rail);
    const card = node("div", `message-card${role === "tool" ? " standalone-tool" : ""}`);
    const head = node("div", "message-head");
    const roleLabel = role === "tool"
      ? (message.tool_name || "Tool output")
      : role === "out_of_band" ? "Out-of-band user" : role;
    head.append(node("span", "message-role", roleLabel));
    if (message.timestamp) {
      const timestamp = node("time", "", formatMessageDate(message.timestamp));
      timestamp.dateTime = toDate(message.timestamp)?.toISOString() || "";
      head.append(timestamp);
    }
    if (message.compacted) head.append(node("span", "badge", "compacted"));
    if (message.active === 0) head.append(node("span", "badge", "inactive"));
    if (role === "out_of_band") {
      head.append(node("span", "badge badge-oob", "delivered mid-turn"));
    }
    head.append(node("span", "message-id", `#${message.id ?? index + 1}`));
    card.append(head);

    if (message.content) {
      const content = node("div", "message-content");
      renderMarkdown(content, message.content, query);
      if (isContextBlock(message.content)) {
        const context = node("details", "context-block");
        context.open = Boolean(query && message.content.toLowerCase().includes(query));
        context.append(
          node("summary", "", [
            node("span", "context-icon", "↺"),
            node("span", "", "Prior context & compaction summary"),
            node("span", "context-size", `${formatNumber(message.content.length, false)} characters`),
          ]),
          content
        );
        card.append(context);
      } else {
        card.append(content);
      }
    }

    const reasoning = message.reasoning_content || (typeof message.reasoning === "string" ? message.reasoning : "");
    if (reasoning) {
      const details = node("details", "reasoning");
      if (query && reasoning.toLowerCase().includes(query)) details.open = true;
      details.append(node("summary", "", "Agent reasoning"));
      const body = node("div", "reasoning-content");
      appendHighlighted(body, reasoning, query);
      details.append(body);
      card.append(details);
    }

    const calls = getCalls(message);
    if (calls.length) {
      const stack = node("div", "tool-stack");
      calls.forEach((call) => stack.append(renderToolCall(call, outputs, query)));
      card.append(stack);
    }

    const raw = node("details", "raw-json");
    raw.append(node("summary", "", "View raw event"), node("pre", "", safeJson(message)));
    card.append(raw);
    article.append(card);
    return article;
  }

  function isContextBlock(content) {
    const start = String(content).trimStart().slice(0, 160);
    return start.startsWith("[PRIOR CONTEXT") || start.startsWith("[CONTEXT COMPACTION");
  }

  function renderToolCall(call, outputs, query) {
    const info = callInfo(call);
    const output = outputs.get(String(info.id));
    const details = node("details", "tool-call");
    const searchable = `${info.name} ${safeJson(info.args)} ${output?.content || ""}`.toLowerCase();
    if (query && searchable.includes(query)) details.open = true;
    const summary = node("summary", "");
    summary.append(
      node("span", "tool-icon", "↗"),
      node("span", "tool-name", info.name),
      node("span", "tool-preview", argumentPreview(info.args)),
      node("span", `tool-status${output ? "" : " no-output"}`)
    );
    details.append(summary);
    const body = node("div", "tool-body");
    body.append(node("div", "tool-label", "Arguments"), node("pre", "tool-code", safeJson(info.args)));
    if (output) {
      const outputWrap = node("div", "tool-output");
      outputWrap.append(node("div", "tool-label", "Output"));
      const pre = node("pre", "tool-code");
      appendHighlighted(pre, output.content || "(empty output)", query);
      outputWrap.append(pre);
      body.append(outputWrap);
    } else {
      body.append(node("div", "tool-label", "No correlated output found"));
    }
    details.append(body);
    return details;
  }

  function argumentPreview(args) {
    if (!args) return "";
    let value = args;
    if (typeof args === "string") {
      try { value = JSON.parse(args); } catch { return args.replace(/\s+/g, " ").slice(0, 100); }
    }
    if (value && typeof value === "object") {
      const candidate = value.command || value.cmd || value.query || value.path || value.url || value.name;
      if (candidate) return String(candidate).replace(/\s+/g, " ").slice(0, 100);
    }
    return safeJson(value, false).slice(0, 100);
  }

  function renderMarkdown(container, rawText, query) {
    const text = String(rawText).replace(/\r/g, "");
    const lines = text.split("\n");
    let index = 0;
    while (index < lines.length) {
      const line = lines[index];
      if (/^```/.test(line)) {
        const codeLines = [];
        index += 1;
        while (index < lines.length && !/^```/.test(lines[index])) codeLines.push(lines[index++]);
        index += index < lines.length ? 1 : 0;
        const pre = node("pre", "");
        const code = node("code", ""); appendHighlighted(code, codeLines.join("\n"), query); pre.append(code); container.append(pre); continue;
      }
      if (/^\s*\|?.+\|.+/.test(line) && index + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[index + 1])) {
        const tableLines = [line]; index += 2;
        while (index < lines.length && lines[index].includes("|")) tableLines.push(lines[index++]);
        container.append(renderTable(tableLines, query)); continue;
      }
      const heading = line.match(/^(#{1,3})\s+(.+)$/);
      if (heading) { const el = node(`h${heading[1].length}`, ""); appendInline(el, heading[2], query); container.append(el); index += 1; continue; }
      if (/^>\s?/.test(line)) {
        const quote = node("blockquote", "");
        while (index < lines.length && /^>\s?/.test(lines[index])) { const p = node("p", ""); appendInline(p, lines[index].replace(/^>\s?/, ""), query); quote.append(p); index += 1; }
        container.append(quote); continue;
      }
      if (/^\s*(?:[-*+] |\d+[.)] )/.test(line)) {
        const p = node("p", "list-line"); appendInline(p, line.trim(), query); container.append(p); index += 1; continue;
      }
      if (!line.trim()) { index += 1; continue; }
      const paragraph = [];
      while (index < lines.length && lines[index].trim() && !/^(?:```|#{1,3}\s|>\s?)/.test(lines[index]) && !(/^\s*\|?.+\|.+/.test(lines[index]) && index + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[index + 1]))) paragraph.push(lines[index++]);
      const p = node("p", ""); appendInline(p, paragraph.join("\n"), query); container.append(p);
    }
  }

  function renderTable(lines, query) {
    const table = node("table", "");
    const split = (line) => line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
    const header = node("tr", ""); split(lines[0]).forEach((cell) => { const th = node("th", ""); appendInline(th, cell, query); header.append(th); });
    table.append(node("thead", "", header));
    const body = node("tbody", "");
    lines.slice(1).forEach((line) => { const row = node("tr", ""); split(line).forEach((cell) => { const td = node("td", ""); appendInline(td, cell, query); row.append(td); }); body.append(row); });
    table.append(body); return table;
  }

  function appendInline(parent, text, query) {
    const tokenPattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
    let cursor = 0; let match;
    while ((match = tokenPattern.exec(text))) {
      appendHighlighted(parent, text.slice(cursor, match.index), query);
      const token = match[0];
      if (token.startsWith("**")) { const strong = node("strong", ""); appendHighlighted(strong, token.slice(2, -2), query); parent.append(strong); }
      else if (token.startsWith("`")) { const code = node("code", ""); appendHighlighted(code, token.slice(1, -1), query); parent.append(code); }
      else {
        const parts = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
        const href = safeHref(parts[2]);
        if (href) { const link = node("a", ""); link.href = href; link.target = "_blank"; link.rel = "noopener noreferrer"; appendHighlighted(link, parts[1], query); parent.append(link); }
        else appendHighlighted(parent, parts[1], query);
      }
      cursor = match.index + token.length;
    }
    appendHighlighted(parent, text.slice(cursor), query);
  }

  function safeHref(value) {
    try { const url = new URL(value, window.location.href); return ["http:", "https:", "mailto:"].includes(url.protocol) ? url.href : null; }
    catch { return null; }
  }

  function appendHighlighted(parent, text, query) {
    if (!query) { parent.append(document.createTextNode(String(text))); return; }
    const source = String(text); const lower = source.toLowerCase(); let cursor = 0; let found;
    while ((found = lower.indexOf(query, cursor)) !== -1) {
      parent.append(document.createTextNode(source.slice(cursor, found)), node("mark", "", source.slice(found, found + query.length)));
      cursor = found + query.length;
    }
    parent.append(document.createTextNode(source.slice(cursor)));
  }

  function renderDrawer() {
    const session = activeSession(); if (!session) return;
    const metadata = [
      ["Session ID", session.id], ["Parent session", session.parent_session_id], ["Source", session.source],
      ["Display name", session.display_name], ["User ID", session.user_id], ["Chat type", session.chat_type],
      ["Started", formatDate(session.started_at)], ["Ended", session.ended_at ? formatDate(session.ended_at) : "Not recorded"],
      ["End reason", session.end_reason], ["Model", session.model], ["API calls", session.api_call_count],
      ["Estimated cost", session.estimated_cost_usd != null ? `$${session.estimated_cost_usd}` : null],
      ["Git branch", session.git_branch], ["Working directory", session.cwd], ["Rewinds", session.rewind_count],
    ].filter(([, value]) => value !== null && value !== undefined && value !== "");
    els.drawerContent.replaceChildren();
    els.drawerContent.append(detailSection("Overview", detailGrid(metadata), true));
    if (session.__untangleReport?.applied || session.__untangleReport?.missing_parent_session_id) {
      els.drawerContent.append(detailSection("Untangling report", renderUntangleReport(session.__untangleReport), true));
    }
    if (session.system_prompt) els.drawerContent.append(detailSection("System prompt", node("pre", "detail-pre", session.system_prompt)));
    if (session.model_config) els.drawerContent.append(detailSection("Model configuration", node("pre", "detail-pre", safeJson(session.model_config))));
    if (session.origin_json) els.drawerContent.append(detailSection("Origin", node("pre", "detail-pre", safeJson(session.origin_json))));
    const rawCopy = { ...session, messages: `[${(session.messages || []).length} messages hidden here]` };
    els.drawerContent.append(detailSection("Raw session metadata", node("pre", "detail-pre", safeJson(rawCopy))));
  }

  function renderUntangleReport(report) {
    const wrap = node("div", "untangle-report");
    wrap.append(detailGrid([
      ["Logical leaf", report.selected_leaf_session_id],
      ["Physical sessions", report.lineage_session_count],
      ["Physical messages", report.physical_message_count],
      ["Inherited removed", report.inherited_messages_removed],
      ["Logical messages", report.logical_message_count],
    ]));
    if (report.missing_parent_session_id) {
      wrap.append(node("p", "untangle-warning", `Missing parent ${report.missing_parent_session_id}; only the available portion of this lineage could be reconstructed.`));
    }
    const list = node("ol", "lineage-report");
    (report.sessions || []).forEach((row) => {
      const item = node("li", "");
      item.append(
        node("strong", "", row.title || row.session_id),
        node("code", "", row.session_id),
        node("span", "", `${row.physical_messages} physical · ${row.inherited_prefix_removed} removed · ${row.novel_messages_kept} kept`)
      );
      const reasons = Object.entries(row.detection_reasons || {});
      if (reasons.length) item.append(node("small", "", reasons.map(([reason, count]) => `${count}× ${reason}`).join(" · ")));
      list.append(item);
    });
    wrap.append(list);
    return wrap;
  }

  function detailGrid(items) {
    const dl = node("dl", "detail-grid");
    items.forEach(([label, value]) => dl.append(node("dt", "", label), node("dd", "", String(value))));
    return dl;
  }

  function detailSection(title, content, open = false) {
    const details = node("details", "detail-section"); details.open = open;
    details.append(node("summary", "", title), node("div", "detail-section-body", content)); return details;
  }

  function node(tag, className = "", content = null) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (content !== null && content !== undefined) {
      const values = Array.isArray(content) ? content : [content];
      values.forEach((value) => element.append(value instanceof Node ? value : document.createTextNode(String(value))));
    }
    return element;
  }

  function updateFilterButtons() {
    const allSelected = allFiltersSelected();
    els.filterGroup.querySelectorAll("[data-filter]").forEach((button) => {
      const selected = button.dataset.filter === "all"
        ? allSelected
        : !allSelected && state.filters.has(button.dataset.filter);
      button.classList.toggle("is-active", selected);
      button.setAttribute("aria-pressed", String(selected));
    });
  }

  function allFiltersSelected() {
    return ROLE_FILTERS.every((filter) => state.filters.has(filter));
  }

  function selectAllFilters() {
    state.filters = new Set(ROLE_FILTERS);
  }

  function toggleFilter(filter) {
    if (filter === "all") {
      selectAllFilters();
      return;
    }
    if (allFiltersSelected()) state.filters = new Set([filter]);
    else if (state.filters.has(filter)) state.filters.delete(filter);
    else state.filters.add(filter);
    if (!state.filters.size) selectAllFilters();
  }

  let toastTimer;
  function showToast(message, error = false) {
    window.clearTimeout(toastTimer); els.toast.textContent = message;
    els.toast.classList.toggle("is-error", error); els.toast.classList.add("is-visible");
    toastTimer = window.setTimeout(() => els.toast.classList.remove("is-visible"), 3400);
  }

  function openDetails() { els.detailsDrawer.inert = false; els.detailsDrawer.classList.add("is-open"); els.drawerScrim.classList.add("is-open"); els.detailsDrawer.setAttribute("aria-hidden", "false"); }
  function closeDetails() { els.detailsDrawer.classList.remove("is-open"); els.drawerScrim.classList.remove("is-open"); els.detailsDrawer.setAttribute("aria-hidden", "true"); els.detailsDrawer.inert = true; }
  function openSidebar() { els.sidebar.classList.add("is-open"); }
  function closeSidebar() { els.sidebar.classList.remove("is-open"); }

  [els.openButton, els.chooseButton, els.addFilesButton].forEach((button) => button.addEventListener("click", () => els.fileInput.click()));
  els.fileInput.addEventListener("change", (event) => loadFiles(event.target.files));
  ["dragenter", "dragover"].forEach((name) => document.addEventListener(name, (event) => { event.preventDefault(); if (!els.welcomeView.classList.contains("is-hidden")) els.dropZone.classList.add("is-dragging"); }));
  ["dragleave", "drop"].forEach((name) => document.addEventListener(name, (event) => { event.preventDefault(); if (name === "drop") loadFiles(event.dataTransfer.files); els.dropZone.classList.remove("is-dragging"); }));
  els.filterGroup.addEventListener("click", (event) => { const button = event.target.closest("[data-filter]"); if (!button) return; toggleFilter(button.dataset.filter); updateFilterButtons(); renderTimeline(); });
  els.searchInput.addEventListener("input", (event) => { state.query = event.target.value; renderTimeline(); });
  els.clearFilters.addEventListener("click", () => { selectAllFilters(); state.query = ""; els.searchInput.value = ""; updateFilterButtons(); renderTimeline(); });
  els.previousDay.addEventListener("click", () => jumpToDay(state.activeDayIndex - 1));
  els.nextDay.addEventListener("click", () => jumpToDay(state.activeDayIndex + 1));
  els.latestDay.addEventListener("click", () => jumpToDay(state.timelineDays.length - 1));
  els.copyView.addEventListener("click", copyCurrentView);
  els.clearSelection.addEventListener("click", clearMessageSelection);
  els.dateSelect.addEventListener("change", (event) => jumpToDay(Number(event.target.value)));
  els.dayScrubber.addEventListener("input", (event) => jumpToDay(Number(event.target.value), "auto"));
  els.sessionView.addEventListener("scroll", scheduleDateNavigatorUpdate, { passive: true });
  window.addEventListener("resize", scheduleDateNavigatorUpdate);
  els.detailsButton.addEventListener("click", openDetails); els.closeDetails.addEventListener("click", closeDetails); els.drawerScrim.addEventListener("click", closeDetails);
  els.openSidebar.addEventListener("click", openSidebar); els.closeSidebar.addEventListener("click", closeSidebar);
  document.addEventListener("keydown", (event) => {
    if (event.key === "/" && document.activeElement !== els.searchInput && !els.workspaceView.classList.contains("is-hidden")) { event.preventDefault(); els.searchInput.focus(); }
    if (event.key === "Escape") { closeDetails(); closeSidebar(); els.searchInput.blur(); }
  });
})();
