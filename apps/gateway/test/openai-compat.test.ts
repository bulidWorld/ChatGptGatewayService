import test from "node:test";
import assert from "node:assert/strict";
import { chatCompletionToResponses } from "../src/chat-completions.js";
import { normalizeResponsesRequest } from "../src/responses-compat.js";

test("Responses compatibility converts system messages without mutating the request", () => {
  const request = {
    model: "test",
    input: [
      { role: "system", content: "Follow this" },
      { type: "message", role: "user", content: "Hello" },
    ],
  };
  const normalized = normalizeResponsesRequest(request);
  assert.equal(normalized.input[0].role, "developer");
  assert.equal(normalized.input[1], request.input[1]);
  assert.equal(request.input[0].role, "system");
});

test("Responses compatibility accepts the public string input shorthand", () => {
  assert.deepEqual(normalizeResponsesRequest({ model: "test", input: "Hello" }), {
    model: "test",
    input: [
      {
        role: "user",
        content: [{ type: "input_text", text: "Hello" }],
      },
    ],
  });
});

test("Responses compatibility ignores sampling controls rejected by the Plus transport", () => {
  const request = {
    model: "test",
    input: [{ role: "user", content: "Hello" }],
    temperature: 0.2,
    top_p: 0.8,
    stream: true,
    store: false,
  };
  assert.deepEqual(normalizeResponsesRequest(request), {
    model: "test",
    input: request.input,
    stream: true,
    store: false,
  });
  assert.equal(request.temperature, 0.2);
  assert.equal(request.top_p, 0.8);
});

test("Chat Completions maps system/developer, tools, images and JSON schema", () => {
  const result: any = chatCompletionToResponses({
    model: "test",
    messages: [
      { role: "system", content: "System" },
      { role: "developer", content: [{ type: "text", text: "Developer" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "Inspect" },
          { type: "image_url", image_url: { url: "https://example.test/a.png", detail: "low" } },
        ],
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{\"id\":1}" } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "done" },
    ],
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" }, strict: true } }],
    tool_choice: { type: "function", function: { name: "lookup" } },
    response_format: { type: "json_schema", json_schema: { name: "answer", schema: { type: "object" }, strict: true } },
    max_completion_tokens: 123,
    reasoning_effort: "high",
  });
  assert.equal(result.instructions, "System\n\nDeveloper");
  assert.equal(result.input[0].content[1].type, "input_image");
  assert.equal(result.input[1].type, "function_call");
  assert.equal(result.input[2].type, "function_call_output");
  assert.equal(result.tools[0].name, "lookup");
  assert.deepEqual(result.tool_choice, { type: "function", name: "lookup" });
  assert.equal(result.text.format.type, "json_schema");
  assert.equal(result.max_output_tokens, 123);
  assert.equal(result.reasoning.effort, "high");
});
