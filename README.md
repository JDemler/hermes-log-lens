# Hermes Lens

A zero-backend viewer for Hermes Agent session exports. Drop in JSON, JSONL, or NDJSON logs and inspect the conversation, reasoning, tool calls, correlated tool outputs, token usage, and session metadata.

Compression lineages are untangled automatically. The viewer follows `parent_session_id`, merges each root-to-leaf lineage into one logical session, removes only a child's inherited leading prefix, and stops removing as soon as it reaches the first novel event. Each logical session includes a detailed untangling report under **Session details**.

The viewer runs entirely in the browser. Files selected through the picker are never uploaded anywhere.

> Session exports often contain system prompts, user data, and full tool output. The included `.gitignore` excludes JSONL/NDJSON logs by default; review any log before publishing it.

## Run locally

Because the project has no dependencies or build step, any static file server works:

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080` and choose a log file.

Run the untangling regression suite with:

```bash
node tests/untangle.test.js
```

## Publish with GitHub Pages

1. Push these files to a GitHub repository.
2. Open **Settings → Pages**.
3. Under **Build and deployment**, choose **Deploy from a branch**.
4. Select the branch containing the site and the `/ (root)` folder.
5. Save. GitHub will publish the static viewer without a build action.

## Supported shapes

- A Hermes session object with a nested `messages` array.
- Multiple session objects in a JSONL/NDJSON file.
- A JSON array of sessions.
- Flat message/event records grouped by `session_id` or `conversation_id`.

Tool outputs are paired with calls through `tool_call_id` when available. Original array order is preserved even when recorded timestamps are out of sequence.

Hermes out-of-band user messages embedded in tool output are extracted into distinct **Out of band** timeline events. They remain next to the tool event that received them and can be filtered independently or combined with the other role filters. Classification requires the explicit `[OUT-OF-BAND USER MESSAGE …]` marker block; timestamps are never used to infer out-of-band status. A marker appended to a replayed tool result is treated as the first novel event after compaction, so the injected message survives untangling.

## Compaction handling

Inherited rows are detected using, in order:

1. Hermes compaction-context markers.
2. Reused stable tool-call, tool-result, or platform-message IDs.
3. An exact logical message fingerprint that excludes physical row fields such as message ID, session ID, timestamp, and compaction state.

Removal is prefix-only. Once a child contains its first genuinely new event, every later event is retained—even if a later command, empty assistant message, or tool output resembles an ancestor event.
