"use strict";

const assert = require("node:assert/strict");
const {
  extractOutOfBandMessages,
  interleaveOutOfBandEvents,
} = require("../oob.js");

const start = "[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered mid-turn; not tool output]";
const end = "[/OUT-OF-BAND USER MESSAGE]";

assert.deepEqual(
  extractOutOfBandMessages(`before\n${start}\nPlease also check the second file.\n${end}\nafter`),
  ["Please also check the second file."]
);

assert.deepEqual(
  extractOutOfBandMessages(`[OUT-OF-BAND USER MESSAGE - delivered mid-turn]\nFirst line\nSecond line\n${end}`),
  ["First line\nSecond line"]
);

const jsonWrappedToolOutput = JSON.stringify({
  output: `command output\n${start}\nSteer the current task.\n${end}`,
  exit_code: 0,
});
assert.deepEqual(extractOutOfBandMessages(jsonWrappedToolOutput), ["Steer the current task."]);

const escapedToolOutput = `{"output":"command output\\n${start}\\nEscaped steering message\\n${end}"}`;
assert.deepEqual(extractOutOfBandMessages(escapedToolOutput), ["Escaped steering message"]);

assert.deepEqual(
  extractOutOfBandMessages(`${start}\n<their message>\n${end}`),
  [],
  "the system-prompt documentation placeholder must not become an event"
);
assert.deepEqual(extractOutOfBandMessages(`${start}\nmissing closing marker`), ["missing closing marker"]);

assert.deepEqual(
  extractOutOfBandMessages(`${start}No line breaks around this message${end}`),
  ["No line breaks around this message"]
);

assert.deepEqual(
  extractOutOfBandMessages(`${start}\nThe closing marker was omitted`),
  ["The closing marker was omitted"]
);

const source = {
  id: 42,
  session_id: "session-1",
  role: "tool",
  tool_name: "terminal",
  tool_call_id: "call-1",
  timestamp: 123,
  content: `output\n${start}\nA genuine mid-turn message\n${end}`,
};
const interleaved = interleaveOutOfBandEvents([source, { id: 43, role: "assistant", content: "Done" }]);
assert.equal(interleaved.length, 3);
assert.equal(interleaved[1].role, "out_of_band");
assert.equal(interleaved[1].content, "A genuine mid-turn message");
assert.deepEqual(interleaved[1]._out_of_band, {
  delivered_mid_turn: true,
  source_message_id: 42,
  source_role: "tool",
  source_tool_name: "terminal",
  source_tool_call_id: "call-1",
});

const injectedAfterJsonToolResult = {
  id: 2304,
  session_id: "20260716_132348_d010de",
  role: "tool",
  content: `{"success": true, "done": true, "target": "memory", "message": "Entry added."}\n\n${start}\nAuftrag erstellen Gabi Eisenhut / gibskarton Decke\n${end}`,
  tool_call_id: "call_BERmRKJvAcMke46WIf5fY6Vm",
  tool_name: "memory",
  timestamp: 1784208232.8456085,
};
const injectedAfterJson = interleaveOutOfBandEvents([injectedAfterJsonToolResult]);
assert.equal(injectedAfterJson.length, 2);
assert.equal(injectedAfterJson[1].role, "out_of_band");
assert.equal(injectedAfterJson[1].content, "Auftrag erstellen Gabi Eisenhut / gibskarton Decke");
assert.equal(injectedAfterJson[1]._out_of_band.source_tool_name, "memory");

const mirroredSource = {
  id: 44,
  role: "tool",
  content: "ordinary summarized output",
  codex_message_items: JSON.stringify([
    { type: "function_call_output", output: `${start}\nStored outside content\n${end}` },
  ]),
};
const mirrored = interleaveOutOfBandEvents([mirroredSource]);
assert.equal(mirrored.length, 2);
assert.equal(mirrored[1].content, "Stored outside content");

const duplicateMirror = {
  id: 45,
  role: "tool",
  content: `${start}\nOnly surface this once\n${end}`,
  codex_message_items: `${start}\nOnly surface this once\n${end}`,
};
assert.equal(interleaveOutOfBandEvents([duplicateMirror]).length, 2, "mirrored copies must be deduplicated");

const timestampInversionIsNotEnough = interleaveOutOfBandEvents([
  { id: 50, role: "assistant", content: "Previous answer", finish_reason: "stop", timestamp: 500 },
  { id: 51, role: "user", content: "An older timestamp alone proves nothing", timestamp: 400 },
]);
assert.equal(timestampInversionIsNotEnough[1].role, "user");

console.log("oob.test.js: all assertions passed");
