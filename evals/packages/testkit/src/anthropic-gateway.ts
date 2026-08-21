import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface AnthropicGatewayRequest {
  sequence: number;
  path: string;
  model: string;
  headers: Record<string, string>;
  bodyText: string;
}

export interface AnthropicGatewayHandle extends AsyncDisposable {
  baseUrl: string;
  requests(): AnthropicGatewayRequest[];
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json" });
  response.end(text);
}

/**
 * Anthropic's `POST /messages` streaming response, as server-sent events.
 *
 * The engine always asks for `"stream": true` — `@ai-sdk/anthropic` calls
 * `doStream` and parses the reply with an event-source handler. Answering a
 * streaming request with a single JSON body yields no frames at all, so the
 * assistant message renders EMPTY with no error anywhere: the request looks
 * like it succeeded and the reply silently never arrives. Serving real SSE is
 * therefore what makes a chat turn against this stub observable at all.
 */
function writeMessageStream(response: ServerResponse, input: { id: string; model: string; reply: string }): void {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const send = (event: string, data: unknown): void => {
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send("message_start", {
    type: "message_start",
    message: {
      id: input.id,
      type: "message",
      role: "assistant",
      model: input.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 8, output_tokens: 0 },
    },
  });
  send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  send("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: input.reply },
  });
  send("content_block_stop", { type: "content_block_stop", index: 0 });
  send("message_delta", {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 8 },
  });
  send("message_stop", { type: "message_stop" });
  response.end();
}

function headerMap(message: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(message.headers)) {
    if (typeof value === "string") headers[name.toLowerCase()] = value;
    else if (Array.isArray(value)) headers[name.toLowerCase()] = value.join(", ");
  }
  return headers;
}

async function readBody(request: IncomingMessage): Promise<string> {
  request.setEncoding("utf8");
  let text = "";
  for await (const chunk of request) text += chunk;
  return text;
}

export async function startAnthropicGateway(input: {
  modelId: string;
  modelName: string;
  reply: string;
  expectHeader: { name: string; value: string };
  exposeModelList?: boolean;
}): Promise<AnthropicGatewayHandle> {
  const exposeModelList = input.exposeModelList ?? true;
  const expectedName = input.expectHeader.name.toLowerCase();
  const recorded: AnthropicGatewayRequest[] = [];
  let sequence = 0;

  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const headers = headerMap(request);
      const bodyText = request.method === "POST" ? await readBody(request) : "";
      let body: unknown = null;
      try { body = bodyText ? JSON.parse(bodyText) : null; } catch { body = null; }
      const model = isRecord(body) && typeof body.model === "string" ? body.model : "";
      sequence += 1;
      recorded.push({ sequence, path: url.pathname, model, headers, bodyText });

      if (headers[expectedName] !== input.expectHeader.value) {
        writeJson(response, 401, { type: "error", error: { type: "authentication_error", message: "missing or wrong credential" } });
        return;
      }

      if (request.method === "GET" && url.pathname.endsWith("/models")) {
        if (!exposeModelList) {
          writeJson(response, 404, { type: "error", error: { type: "not_found_error", message: "no model list" } });
          return;
        }
        writeJson(response, 200, {
          data: [{ id: input.modelId, display_name: input.modelName, type: "model" }],
          has_more: false,
        });
        return;
      }

      if (request.method === "POST" && url.pathname.endsWith("/messages")) {
        // Anthropic rejects a body with no model/messages before doing any
        // inference. The probe's token-free fallback depends on this.
        if (!isRecord(body) || typeof body.model !== "string" || !Array.isArray(body.messages)) {
          writeJson(response, 400, { type: "error", error: { type: "invalid_request_error", message: "model and messages are required" } });
          return;
        }
        if (body.stream === true) {
          writeMessageStream(response, { id: `msg_openwork_${sequence}`, model, reply: input.reply });
          return;
        }
        writeJson(response, 200, {
          id: `msg_openwork_${sequence}`,
          type: "message",
          role: "assistant",
          model,
          content: [{ type: "text", text: input.reply }],
          stop_reason: "end_turn",
          usage: { input_tokens: 8, output_tokens: 8 },
        });
        return;
      }

      writeJson(response, 404, { type: "error", error: { type: "not_found_error", message: "not found" } });
    })();
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Anthropic gateway stub did not bind a TCP port."));
        return;
      }
      resolve(address.port);
    });
  });

  const close = () => new Promise<void>((resolve) => { server.close(() => resolve()); });

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests: () => [...recorded],
    close,
    async [Symbol.asyncDispose]() { await close(); },
  };
}
