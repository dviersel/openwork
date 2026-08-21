import assert from "node:assert/strict";
import test from "node:test";
import { startAnthropicGateway } from "../src/anthropic-gateway.ts";

const MODEL_ID = "claude-sonnet-4-5";

test("lists models and answers messages when the expected header is present", async () => {
  const gateway = await startAnthropicGateway({
    modelId: MODEL_ID,
    modelName: "Claude Sonnet 4.5",
    reply: "gateway reached",
    expectHeader: { name: "x-corp-token", value: "secret-value" },
  });
  try {
    const list = await fetch(`${gateway.baseUrl}/models`, {
      headers: { "x-corp-token": "secret-value" },
    });
    assert.equal(list.status, 200);
    const listBody = await list.json();
    assert.deepEqual(listBody.data.map((entry: { id: string }) => entry.id), [MODEL_ID]);

    const message = await fetch(`${gateway.baseUrl}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-corp-token": "secret-value" },
      body: JSON.stringify({ model: MODEL_ID, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(message.status, 200);
    const messageBody = await message.json();
    assert.equal(messageBody.content[0].text, "gateway reached");

    const recorded = gateway.requests();
    assert.equal(recorded.length, 2);
    assert.equal(recorded[1].model, MODEL_ID);
    assert.equal(recorded[1].headers["x-corp-token"], "secret-value");
  } finally {
    await gateway.close();
  }
});

test("rejects a request without the expected header", async () => {
  const gateway = await startAnthropicGateway({
    modelId: MODEL_ID,
    modelName: "Claude Sonnet 4.5",
    reply: "gateway reached",
    expectHeader: { name: "x-corp-token", value: "secret-value" },
  });
  try {
    const response = await fetch(`${gateway.baseUrl}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL_ID, messages: [] }),
    });
    assert.equal(response.status, 401);
    assert.equal(gateway.requests().length, 1);
  } finally {
    await gateway.close();
  }
});

test("an empty POST body is rejected with 400 before inference", async () => {
  const gateway = await startAnthropicGateway({
    modelId: MODEL_ID,
    modelName: "Claude Sonnet 4.5",
    reply: "gateway reached",
    expectHeader: { name: "x-corp-token", value: "secret-value" },
  });
  try {
    const response = await fetch(`${gateway.baseUrl}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-corp-token": "secret-value" },
      body: "{}",
    });
    assert.equal(response.status, 400);
  } finally {
    await gateway.close();
  }
});

test("hides the model list when exposeModelList is false", async () => {
  const gateway = await startAnthropicGateway({
    modelId: MODEL_ID,
    modelName: "Claude Sonnet 4.5",
    reply: "gateway reached",
    expectHeader: { name: "x-corp-token", value: "secret-value" },
    exposeModelList: false,
  });
  try {
    const response = await fetch(`${gateway.baseUrl}/models`, {
      headers: { "x-corp-token": "secret-value" },
    });
    assert.equal(response.status, 404);
  } finally {
    await gateway.close();
  }
});

test("answers a streaming request with server-sent events carrying the reply", async () => {
  const gateway = await startAnthropicGateway({
    modelId: MODEL_ID,
    modelName: "Claude Sonnet 4.5",
    reply: "gateway reached",
    expectHeader: { name: "x-corp-token", value: "secret-value" },
  });
  try {
    const response = await fetch(`${gateway.baseUrl}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-corp-token": "secret-value" },
      body: JSON.stringify({ model: MODEL_ID, messages: [{ role: "user", content: "hi" }], stream: true }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    const text = await response.text();
    // The engine always sets stream: true, so these frames are the only path
    // by which a reply ever reaches a chat turn.
    for (const event of ["message_start", "content_block_delta", "message_stop"]) {
      assert.ok(text.includes(`event: ${event}`), `missing ${event} frame`);
    }
    assert.ok(text.includes('"text":"gateway reached"'));
  } finally {
    await gateway.close();
  }
});
