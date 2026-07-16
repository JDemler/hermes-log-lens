"use strict";

const assert = require("node:assert/strict");
const {
  canonical,
  fingerprint,
  hasDeliveredOutOfBandUserMessage,
  inheritedPrefixLength,
  isCompactionContext,
  untangleSessions,
} = require("../untangle.js");

function physicalCopy(message, overrides) {
  return { ...message, ...overrides };
}

const rootMessages = [
  {
    id: 1,
    session_id: "root",
    role: "user",
    content: "Start the task",
    platform_message_id: "telegram-1",
    timestamp: 100,
  },
  {
    id: 2,
    session_id: "root",
    role: "assistant",
    content: "",
    tool_calls: [{ id: "call-1", type: "function", function: { name: "terminal", arguments: "{}" } }],
    timestamp: 101,
  },
  {
    id: 3,
    session_id: "root",
    role: "tool",
    content: "result",
    tool_call_id: "call-1",
    tool_name: "terminal",
    timestamp: 102,
  },
  {
    id: 4,
    session_id: "root",
    role: "assistant",
    content: "Finished the first task",
    timestamp: 103,
  },
];

const replayedPrefix = [
  {
    id: 10,
    session_id: "child",
    role: "assistant",
    content: "[PRIOR CONTEXT — for reference only; not a new message]\nsummary",
    timestamp: 200,
  },
  physicalCopy(rootMessages[0], { id: 11, session_id: "child", timestamp: 201, compacted: 1 }),
  physicalCopy(rootMessages[1], { id: 12, session_id: "child", timestamp: 202, compacted: 1 }),
  physicalCopy(rootMessages[2], { id: 13, session_id: "child", timestamp: 203, compacted: 1 }),
  physicalCopy(rootMessages[3], { id: 14, session_id: "child", timestamp: 204, compacted: 1 }),
];

const novelAndLaterRepeat = [
  {
    id: 15,
    session_id: "child",
    role: "user",
    content: "Now do something new",
    platform_message_id: "telegram-2",
    timestamp: 205,
  },
  // Stable tool IDs and empty assistant call rows can legitimately recur after
  // a novel event. Prefix-only removal must retain both.
  physicalCopy(rootMessages[2], { id: 16, session_id: "child", timestamp: 206, compacted: 1 }),
  physicalCopy(rootMessages[1], { id: 17, session_id: "child", timestamp: 207, compacted: 1 }),
  // This is identical to an ancestor after physical fields are ignored. It is
  // intentionally after the first novel event and therefore must be retained.
  physicalCopy(rootMessages[3], { id: 18, session_id: "child", timestamp: 208, compacted: 1 }),
];

const rootSession = {
  id: "root",
  title: "Conversation #1",
  started_at: 100,
  messages: rootMessages,
};

const childSession = {
  id: "child",
  parent_session_id: "root",
  title: "Conversation #2",
  started_at: 200,
  messages: [...replayedPrefix, ...novelAndLaterRepeat],
};

function testCanonicalAndFingerprint() {
  assert.equal(canonical({ z: 1, a: { d: 2, c: 3 } }), canonical({ a: { c: 3, d: 2 }, z: 1 }));
  assert.equal(
    fingerprint(rootMessages[3]),
    fingerprint(physicalCopy(rootMessages[3], { id: 999, session_id: "rewritten", timestamp: 999, compacted: 1 }))
  );
  assert.notEqual(fingerprint(rootMessages[3]), fingerprint({ ...rootMessages[3], content: "Actually novel" }));
}

function testPrefixDetectionReasons() {
  const result = inheritedPrefixLength(childSession.messages, rootSession.messages);
  assert.equal(result.cut, 5);
  assert.deepEqual(result.reasons, [
    "synthetic compaction context",
    "reused stable message/tool identifier",
    "reused stable message/tool identifier",
    "reused stable message/tool identifier",
    "exact inherited message fingerprint",
  ]);
  assert.equal(isCompactionContext(replayedPrefix[0]), true);
}

function testOneLineageReconstruction() {
  const result = untangleSessions([rootSession, childSession]);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.summary.physical_session_count, 2);
  assert.equal(result.summary.logical_session_count, 1);
  assert.equal(result.summary.inherited_messages_removed, 5);

  const logical = result.sessions[0];
  assert.equal(logical.id, "child");
  assert.equal(logical.started_at, 100);
  assert.equal(logical.messages.length, 8);
  assert.deepEqual(logical.messages.map((message) => message.id), [1, 2, 3, 4, 15, 16, 17, 18]);
  assert.equal(logical.messages.at(-1).content, "Finished the first task", "later repeats must survive prefix-only removal");
  assert.deepEqual(logical.messages.at(-1)._provenance, {
    lineage_index: 1,
    session_id: "child",
    session_title: "Conversation #2",
    physical_message_index: 8,
    physical_message_id: 18,
    timestamp_iso: "1970-01-01T00:03:28.000Z",
  });
  assert.equal(logical.__untangleReport.sessions[1].first_kept_physical_index, 5);
  assert.deepEqual(logical.__untangleReport.sessions[1].detection_reasons, {
    "exact inherited message fingerprint": 1,
    "reused stable message/tool identifier": 3,
    "synthetic compaction context": 1,
  });
}

function testBranchesProduceSeparateLogicalSessions() {
  const sibling = {
    id: "sibling",
    parent_session_id: "root",
    title: "Conversation #3",
    messages: [
      ...replayedPrefix.map((message, index) => ({ ...message, id: 30 + index, session_id: "sibling" })),
      { id: 35, session_id: "sibling", role: "user", content: "A different branch", timestamp: 300 },
    ],
  };
  const result = untangleSessions([rootSession, childSession, sibling]);
  assert.equal(result.sessions.length, 2);
  assert.deepEqual(result.sessions.map((session) => session.id), ["child", "sibling"]);
  assert.equal(result.sessions[0].messages[4].content, "Now do something new");
  assert.equal(result.sessions[1].messages[4].content, "A different branch");
}

function testInjectedOutOfBandToolOutputEndsInheritedPrefix() {
  const marker = "[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered mid-turn; not tool output]";
  const injectedToolResult = physicalCopy(rootMessages[2], {
    id: 13,
    session_id: "child-with-oob",
    timestamp: 203,
    compacted: 1,
    content: `result\n\n${marker}\nA new mid-turn instruction\n[/OUT-OF-BAND USER MESSAGE]`,
  });
  const child = {
    id: "child-with-oob",
    parent_session_id: "root",
    messages: [
      physicalCopy(rootMessages[0], { id: 11, session_id: "child-with-oob", timestamp: 201 }),
      physicalCopy(rootMessages[1], { id: 12, session_id: "child-with-oob", timestamp: 202 }),
      injectedToolResult,
      physicalCopy(rootMessages[3], { id: 14, session_id: "child-with-oob", timestamp: 204 }),
    ],
  };

  assert.equal(hasDeliveredOutOfBandUserMessage(injectedToolResult), true);
  assert.equal(hasDeliveredOutOfBandUserMessage({ content: `${marker}\n<their message>\n[/OUT-OF-BAND USER MESSAGE]` }), false);
  const prefix = inheritedPrefixLength(child.messages, rootMessages);
  assert.equal(prefix.cut, 2, "the injected message is novel even though its tool_call_id was replayed");

  const result = untangleSessions([rootSession, child]);
  assert.deepEqual(result.sessions[0].messages.map((message) => message.id), [1, 2, 3, 4, 13, 14]);
}

function testMissingParentIsReportedWithoutGuessing() {
  const orphan = {
    id: "orphan",
    parent_session_id: "not-exported",
    messages: [replayedPrefix[0], { id: 99, role: "user", content: "Available event" }],
  };
  const result = untangleSessions([orphan]);
  assert.equal(result.sessions[0].messages.length, 2, "without an exported ancestor, the first physical session is preserved");
  assert.equal(result.sessions[0].__untangleReport.missing_parent_session_id, "not-exported");
  assert.equal(result.summary.missing_parent_count, 1);
}

function testCycleFailsClearly() {
  assert.throws(
    () => untangleSessions([
      { id: "a", parent_session_id: "b", messages: [] },
      { id: "b", parent_session_id: "a", messages: [] },
    ]),
    /Cycle in parent_session_id/
  );
}

testCanonicalAndFingerprint();
testPrefixDetectionReasons();
testOneLineageReconstruction();
testBranchesProduceSeparateLogicalSessions();
testInjectedOutOfBandToolOutputEndsInheritedPrefix();
testMissingParentIsReportedWithoutGuessing();
testCycleFailsClearly();

console.log("untangle.test.js: all assertions passed");
