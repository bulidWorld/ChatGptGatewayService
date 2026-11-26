import { quotaAnalytics } from "./quota-analytics.js";
import Fastify from "fastify";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { ServiceLogger } from "./logging.js";
import { join } from "node:path";
import { once } from "node:events";
import type { Config } from "./config.js";
import { Store, hashKey } from "./store.js";
import { OAuthService, OAuthError, type AuthProvider } from "./oauth.js";
import { UsageCollector } from "./usage.js";
import { QuotaHook } from "./quota.js";
import {
  chatCompletionToResponses,
  ChatCompletionInputError,
  ResponsesToChatCompletion,
} from "./chat-completions.js";
import { normalizeResponsesRequest } from "./responses-compat.js";

function parseToolArguments(value: unknown): unknown {
  if (typeof value !== "string")
    return value && typeof value === "object" ? value : {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeToolArguments(
  name: string,
  value: unknown,
): Record<string, unknown> {
  const parsed = parseToolArguments(value);
  const args =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { ...(parsed as Record<string, unknown>) }
      : {};
  if (name === "Read" && args.pages === "") delete args.pages;
  return args;
}

function toolArgumentsJson(name: string, value: unknown): string {
  return JSON.stringify(normalizeToolArguments(name, value));
}

export function buildApp(
  config: Config,
  options: {
    auth?: AuthProvider;
    http?: typeof fetch;
    store?: Store;
    quotaHttp?: typeof fetch;
    logger?: ServiceLogger;
  } = {},
) {
  const logger =
    options.logger ??
    new ServiceLogger(config.logDir ?? join(config.dataDir, "log"));
  const store =
    options.store ?? new Store(config.dataDir, config.encryptionKey);
  const oauth = new OAuthService(store, config.callback);
  const auth = options.auth ?? oauth;
  const http = options.http ?? fetch;
  // The Anthropic adapter reuses the audited Responses route. Mark that
  // internal hop with an unguessable token so Anthropic keys can be
  // authenticated there without making them valid on the public Codex API.
  const anthropicInternalAuth = randomBytes(32).toString("hex");
  const isInternalAnthropicRequest = (value: unknown) =>
    typeof value === "string" &&
    timingSafeEqual(
      Buffer.from(hashKey(value)),
      Buffer.from(hashKey(anthropicInternalAuth)),
    );
  const app = Fastify({
    logger: false,
    bodyLimit: 16 * 1024 * 1024,
    requestTimeout: 30000,
  });
  const active = new Set<AbortController>();
  const quotaLog = (event: Record<string, unknown>) => {
    const { cause, ...fields } = event;
    if (event.event === "query_failed" || event.event === "worker_failed")
      logger.error(
        "quota_" + event.event,
        cause ?? new Error(String(event.error ?? "quota_query_failed")),
        fields,
      );
    else logger.business("quota_" + event.event, fields);
  };
  app.addHook("onRequest", async (req, reply) => {
    logger.http(req.raw, reply.raw, req.id);
  });
  logger.business("gateway_initialized");
  const quota = new QuotaHook(
    store,
    auth,
    config.quotaEnabled ?? true,
    config.quotaTimeoutMs ?? 5000,
    options.quotaHttp,
    config.quotaSource,
    undefined,
    quotaLog,
  );
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (_req, body, done) => done(null, body),
  );
  const parse = (body: unknown) => {
    try {
      const value = JSON.parse(String(body));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw 0;
      return value;
    } catch {
      throw Object.assign(new Error("Expected a JSON object"), {
        statusCode: 400,
      });
    }
  };
  app.setErrorHandler((error, req, reply) => {
    logger.error("request_failed", error, {
      requestId: req.id,
      method: req.method,
      path: req.url.split("?")[0],
    });
    const status =
      typeof (error as any).statusCode === "number"
        ? (error as any).statusCode
        : 500;
    reply
      .code(status)
      .send({
        error: {
          code: status >= 500 ? "internal_error" : "invalid_request",
          message: status >= 500 ? "Request failed" : (error as Error).message,
        },
      });
  });
  app.addHook("onRequest", async (req, reply) => {
    reply
      .header("cache-control", "no-store")
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "no-referrer");
    if (req.url.split("?")[0].startsWith("/admin/")) {
      const token = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
      if (
        !timingSafeEqual(
          Buffer.from(hashKey(token)),
          Buffer.from(hashKey(config.adminKey)),
        )
      )
        return reply.code(401).send({ error: { code: "unauthorized" } });
      // Browser requests are proxied by the same-origin admin app. Direct admin API has no CORS grant.
      if (req.headers.origin)
        return reply.code(403).send({ error: { code: "origin_not_allowed" } });
    }
  });
  app.get("/health", async () => ({ ok: true }));
  // Anthropic Messages compatibility endpoint. The dedicated listener forwards here;
  // the ordinary /v1/responses route remains the single audited upstream path.
  app.post("/_anthropic/v1/messages", async (req, reply) => {
    const input =
      typeof req.body === "string" ? parse(req.body) : (req.body as any);
    if (
      !input ||
      typeof input.model !== "string" ||
      !Array.isArray(input.messages)
    )
      return reply
        .code(400)
        .send({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "model and messages are required",
          },
        });
    const key =
      req.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ??
      (req.headers["x-api-key"] as string) ??
      "";
    if (!store.authenticate(key, "anthropic"))
      return reply
        .code(401)
        .send({
          type: "error",
          error: {
            type: "authentication_error",
            message: "invalid gateway key",
          },
        });
    const systemBlocks =
      typeof input.system === "string"
        ? [{ type: "text", text: input.system }]
        : Array.isArray(input.system)
          ? input.system
          : [];
    const instructions = systemBlocks
      .map((x: any) => x.text ?? "")
      .filter(Boolean)
      .join("\n");
    const responseInput: any[] = [];
    const inputContent = (content: any, role: string): any[] => {
      const textType = role === "assistant" ? "output_text" : "input_text";
      return typeof content === "string"
        ? [{ type: textType, text: content }]
        : Array.isArray(content)
          ? content.flatMap((x: any): any[] =>
              x.type === "text" && typeof x.text === "string"
                ? [{ type: textType, text: x.text }]
                : x.type === "image" &&
                    x.source?.type === "base64" &&
                    typeof x.source.data === "string"
                  ? [
                      {
                        type: "input_image",
                        image_url: `data:${x.source.media_type || "image/jpeg"};base64,${x.source.data}`,
                      },
                    ]
                  : x.type === "image" && typeof x.source?.url === "string"
                    ? [{ type: "input_image", image_url: x.source.url }]
                    : [],
            )
          : [];
    };
    for (const m of input.messages) {
      const blocks =
        typeof m.content === "string"
          ? [{ type: "text", text: m.content }]
          : Array.isArray(m.content)
            ? m.content
            : [];
      let pending: any[] = [];
      const flush = () => {
        if (pending.length) {
          const role = m.role === "assistant" ? "assistant" : "user";
          responseInput.push({ role, content: inputContent(pending, role) });
          pending = [];
        }
      };
      for (const block of blocks) {
        if (
          m.role === "assistant" &&
          block.type === "tool_use" &&
          typeof block.id === "string" &&
          typeof block.name === "string"
        ) {
          flush();
          responseInput.push({
            type: "function_call",
            call_id: block.id,
            name: block.name,
            arguments: JSON.stringify(
              block.input && typeof block.input === "object" ? block.input : {},
            ),
          });
        } else if (
          m.role === "user" &&
          block.type === "tool_result" &&
          typeof block.tool_use_id === "string"
        ) {
          flush();
          const result =
            typeof block.content === "string"
              ? block.content
              : Array.isArray(block.content)
                ? block.content
                    .map((x: any) =>
                      x.type === "text"
                        ? x.text
                        : x.type === "image"
                          ? "[image tool result omitted]"
                          : "",
                    )
                    .filter(Boolean)
                    .join("\n")
                : JSON.stringify(block.content ?? "");
          responseInput.push({
            type: "function_call_output",
            call_id: block.tool_use_id,
            output: result || "[empty tool result]",
          });
        } else if (block.type === "text" || block.type === "image")
          pending.push(block);
      }
      flush();
    }
    if (!responseInput.length)
      responseInput.push({
        role: "user",
        content: [{ type: "input_text", text: " " }],
      });
    const tools = Array.isArray(input.tools)
      ? input.tools
          .filter(
            (t: any) => t && typeof t.name === "string" && t.name.length > 0,
          )
          .map((t: any) => {
            const parameters =
              t.input_schema && typeof t.input_schema === "object"
                ? { ...t.input_schema }
                : { type: "object", properties: {} };
            if (
              t.name === "Read" &&
              parameters.properties?.pages &&
              typeof parameters.properties.pages === "object"
            )
              parameters.properties = {
                ...parameters.properties,
                pages: { ...parameters.properties.pages, minLength: 1 },
              };
            return {
              type: "function",
              name: t.name,
              description:
                typeof t.description === "string" ? t.description : "",
              parameters,
            };
          })
      : [];
    const requestedTool =
      input.tool_choice?.type === "tool" ? input.tool_choice.name : null;
    const toolChoice =
      requestedTool && tools.some((t: any) => t.name === requestedTool)
        ? { type: "function", name: requestedTool }
        : input.tool_choice?.type === "any"
          ? "required"
          : input.tool_choice?.type === "none"
            ? "none"
            : "auto";
    const thinking = input.thinking;
    const effort =
      thinking?.type === "enabled" || thinking?.type === "adaptive"
        ? Number(thinking.budget_tokens) > 8000
          ? "high"
          : Number(thinking.budget_tokens) > 0
            ? "medium"
            : "low"
        : input.output_config?.effort;
    const format = input.output_config?.format;
    const textFormat =
      format?.type === "json_schema" &&
      format.schema &&
      typeof format.schema === "object"
        ? {
            format: {
              type: "json_schema",
              name: "claude_output",
              schema: format.schema,
              strict: true,
            },
          }
        : undefined;
    const request = {
      model: input.model,
      instructions,
      input: responseInput,
      stream: true,
      store: false,
      ...(textFormat ? { text: textFormat } : {}),
      ...(tools.length
        ? {
            tools,
            tool_choice: toolChoice,
            parallel_tool_calls:
              input.tool_choice?.disable_parallel_tool_use === true
                ? false
                : true,
          }
        : {}),
      ...(effort && ["low", "medium", "high"].includes(effort)
        ? { reasoning: { effort } }
        : {}),
      max_output_tokens:
        Number.isSafeInteger(input.max_tokens) && input.max_tokens > 0
          ? input.max_tokens
          : 4096,
    };
    const upstream = await http(
      `http://127.0.0.1:${config.port}/v1/responses`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "x-gateway-internal-auth": anthropicInternalAuth,
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify(request),
      },
    );
    if (!upstream.ok) {
      const body = await upstream.text();
      return reply
        .code(upstream.status)
        .send({
          type: "error",
          error: { type: "api_error", message: body.slice(0, 4096) },
        });
    }
    if (input.stream === true) {
      reply.hijack();
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      let responseId = "msg_" + randomUUID().replaceAll("-", "").slice(0, 24),
        messageStarted = false,
        textIndex: number | null = null,
        textDeltaSeen = false,
        buffered = "",
        response: any,
        usage: any = {};
      let nextIndex = 0;
      const blocks = new Map<
        string,
        {
          index: number;
          id: string;
          name: string;
          argumentsSeen: boolean;
          argumentsText: string;
          argumentsSent: boolean;
        }
      >();
      const toolBlocks = new Map<
        number,
        {
          index: number;
          id: string;
          name: string;
          argumentsSeen: boolean;
          argumentsText: string;
          argumentsSent: boolean;
        }
      >();
      const openIndices: number[] = [];
      const emit = async (event: string, data: unknown) => {
        if (reply.raw.destroyed) return;
        const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        if (!reply.raw.write(chunk)) await once(reply.raw, "drain");
      };
      const startMessage = async () => {
        if (messageStarted) return;
        messageStarted = true;
        await emit("message_start", {
          type: "message_start",
          message: {
            id: responseId,
            type: "message",
            role: "assistant",
            model: input.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: usage.input_tokens ?? 0, output_tokens: 0 },
          },
        });
      };
      const startText = async () => {
        await startMessage();
        if (textIndex !== null) return;
        textIndex = nextIndex++;
        openIndices.push(textIndex);
        await emit("content_block_start", {
          type: "content_block_start",
          index: textIndex,
          content_block: { type: "text", text: "" },
        });
      };
      const startTool = async (id: string, name: string, alias = id) => {
        await startMessage();
        const existing = blocks.get(id) ?? blocks.get(alias);
        if (existing) {
          blocks.set(id, existing);
          blocks.set(alias, existing);
          return existing;
        }
        const block = {
          index: nextIndex++,
          id,
          name,
          argumentsSeen: false,
          argumentsText: "",
          argumentsSent: false,
        };
        blocks.set(id, block);
        blocks.set(alias, block);
        toolBlocks.set(block.index, block);
        openIndices.push(block.index);
        await emit("content_block_start", {
          type: "content_block_start",
          index: block.index,
          content_block: { type: "tool_use", id, name, input: {} },
        });
        return block;
      };
      const emitToolArguments = async (
        block: {
          index: number;
          id: string;
          name: string;
          argumentsSeen: boolean;
          argumentsText: string;
          argumentsSent: boolean;
        },
        value: unknown,
      ) => {
        const args = toolArgumentsJson(block.name, value);
        if (args !== "{}") {
          await emit("content_block_delta", {
            type: "content_block_delta",
            index: block.index,
            delta: { type: "input_json_delta", partial_json: args },
          });
          block.argumentsSent = true;
        }
      };
      const emitToolFallback = async (item: any) => {
        if (item?.type !== "function_call") return;
        const id = String(item.call_id ?? item.id ?? "");
        if (!id) return;
        const name = String(item.name ?? "");
        const block = await startTool(
          id,
          name,
          String(item.id ?? item.call_id ?? ""),
        );
        if (!block.argumentsSent)
          await emitToolArguments(
            block,
            typeof item.arguments === "string" && item.arguments
              ? item.arguments
              : block.argumentsText,
          );
      };
      const failStream = async (message: string) => {
        await startMessage();
        await emit("error", {
          type: "error",
          error: { type: "api_error", message: message.slice(0, 4096) },
        });
        reply.raw.end();
      };
      const consume = async (line: string) => {
        if (!line.startsWith("data:")) return;
        let e: any;
        try {
          e = JSON.parse(line.slice(5).trim());
        } catch {
          return;
        }
        if (
          e.type === "response.created" &&
          typeof e.response?.id === "string"
        ) {
          responseId = e.response.id;
          await startMessage();
          return;
        }
        if (e.type === "response.failed") {
          await failStream(
            e.response?.error?.message ??
              e.error?.message ??
              "Upstream response failed",
          );
          return;
        }
        if (
          e.type === "response.output_text.delta" &&
          typeof e.delta === "string"
        ) {
          await startText();
          textDeltaSeen = true;
          await emit("content_block_delta", {
            type: "content_block_delta",
            index: textIndex,
            delta: { type: "text_delta", text: e.delta },
          });
          return;
        }
        if (
          e.type === "response.output_item.added" &&
          e.item?.type === "function_call"
        ) {
          await startTool(
            String(e.item.call_id ?? e.item.id ?? ""),
            String(e.item.name ?? ""),
            String(e.item.id ?? e.item.call_id ?? ""),
          );
          return;
        }
        if (e.type === "response.function_call_arguments.delta") {
          const id = String(e.call_id ?? e.item_id ?? "");
          const block = blocks.get(id);
          if (block && typeof e.delta === "string") {
            block.argumentsSeen = true;
            block.argumentsText += e.delta;
            if (block.name !== "Read") {
              await emit("content_block_delta", {
                type: "content_block_delta",
                index: block.index,
                delta: { type: "input_json_delta", partial_json: e.delta },
              });
              block.argumentsSent = true;
            }
          }
          return;
        }
        if (e.type === "response.function_call_arguments.done") {
          const block = blocks.get(String(e.call_id ?? e.item_id ?? ""));
          if (block && typeof e.arguments === "string") {
            block.argumentsText = e.arguments;
            block.argumentsSeen = true;
            if (block.name === "Read" && !block.argumentsSent)
              await emitToolArguments(block, e.arguments);
          }
          return;
        }
        if (
          e.type === "response.output_item.done" &&
          e.item?.type === "function_call"
        ) {
          const item = e.item;
          const block = await startTool(
            String(item.call_id ?? item.id ?? ""),
            String(item.name ?? ""),
            String(item.id ?? item.call_id ?? ""),
          );
          block.argumentsSeen = true;
          if (typeof item.arguments === "string" && item.arguments)
            block.argumentsText = item.arguments;
          if (!block.argumentsSent)
            await emitToolArguments(block, block.argumentsText);
          return;
        }
        if (
          e.type === "response.completed" ||
          e.type === "response.incomplete"
        ) {
          response = e.response ?? {};
          if (typeof response.id === "string") responseId = response.id;
          usage = response.usage ?? {};
          await startMessage();
          if (!textDeltaSeen) {
            const fallback = (response.output ?? [])
              .filter((x: any) => x.type === "message")
              .flatMap((x: any) => x.content ?? [])
              .filter((x: any) => x.type === "output_text")
              .map((x: any) => x.text ?? "")
              .join("");
            if (fallback) {
              await startText();
              textDeltaSeen = true;
              await emit("content_block_delta", {
                type: "content_block_delta",
                index: textIndex,
                delta: { type: "text_delta", text: fallback },
              });
            }
          }
          for (const item of response.output ?? []) {
            if (item.type === "function_call") {
              const block =
                blocks.get(String(item.call_id ?? "")) ??
                blocks.get(String(item.id ?? ""));
              if (!block?.argumentsSent) await emitToolFallback(item);
            }
          }
          for (const index of openIndices)
            await emit("content_block_stop", {
              type: "content_block_stop",
              index,
            });
          const hasTools =
            toolBlocks.size > 0 ||
            (response.output ?? []).some(
              (x: any) => x.type === "function_call",
            );
          const stopReason = hasTools
            ? "tool_use"
            : response.status === "incomplete" &&
                response.incomplete_details?.reason === "max_output_tokens"
              ? "max_tokens"
              : "end_turn";
          await emit("message_delta", {
            type: "message_delta",
            delta: { stop_reason: stopReason, stop_sequence: null },
            usage: { output_tokens: usage.output_tokens ?? 0 },
          });
          await emit("message_stop", { type: "message_stop" });
          reply.raw.end();
          return;
        }
      };
      const decoder = new TextDecoder();
      try {
        if (upstream.body)
          for await (const chunk of upstream.body) {
            buffered += decoder.decode(chunk, { stream: true });
            const lines = buffered.split("\n");
            buffered = lines.pop() ?? "";
            for (const line of lines) {
              await consume(line);
              if (reply.raw.writableEnded) return;
            }
          }
        buffered += decoder.decode();
        if (buffered) await consume(buffered);
        if (!reply.raw.writableEnded)
          await failStream(
            "Upstream stream ended before a terminal response event",
          );
      } catch (error) {
        logger.error("anthropic_stream_failed", error, { requestId: req.id });
        if (!reply.raw.writableEnded && !reply.raw.destroyed)
          await failStream(
            error instanceof Error ? error.message : "Upstream stream failed",
          );
      }
      return;
    }
    let buffered = "",
      text = "",
      responseId = "msg_" + randomUUID().replaceAll("-", "").slice(0, 24),
      usage: any = {},
      response: any;
    const upstreamError: { message?: string } = {};
    const completedToolCalls = new Map<
      string,
      {
        type: "tool_use";
        id: string;
        name: string;
        input: Record<string, unknown>;
      }
    >();
    const decoder = new TextDecoder();
    const consume = (line: string) => {
      if (!line.startsWith("data:")) return;
      try {
        const e = JSON.parse(line.slice(5).trim());
        if (e.type === "response.output_text.delta") text += e.delta ?? "";
        if (
          e.type === "response.output_item.done" &&
          e.item?.type === "function_call"
        ) {
          const item = e.item,
            id = String(item.call_id ?? item.id ?? "");
          if (id)
            completedToolCalls.set(id, {
              type: "tool_use",
              id,
              name: item.name,
              input: normalizeToolArguments(item.name, item.arguments),
            });
        }
        if (
          e.type === "response.completed" ||
          e.type === "response.incomplete"
        ) {
          response = e.response;
          responseId = e.response?.id ?? responseId;
          usage = e.response?.usage ?? {};
          for (const item of response?.output ?? [])
            if (item.type === "function_call") {
              const id = String(item.call_id ?? item.id ?? "");
              if (id)
                completedToolCalls.set(id, {
                  type: "tool_use",
                  id,
                  name: item.name,
                  input: normalizeToolArguments(item.name, item.arguments),
                });
            }
        }
        if (e.type === "response.failed")
          upstreamError.message =
            e.response?.error?.message ??
            e.error?.message ??
            "Upstream response failed";
      } catch {}
    };
    if (upstream.body)
      for await (const chunk of upstream.body) {
        buffered += decoder.decode(chunk, { stream: true });
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) consume(line);
      }
    buffered += decoder.decode();
    if (buffered) consume(buffered);
    if (upstreamError.message)
      return reply
        .code(502)
        .send({
          type: "error",
          error: {
            type: "api_error",
            message: upstreamError.message.slice(0, 4096),
          },
        });
    if (!response)
      return reply
        .code(502)
        .send({
          type: "error",
          error: {
            type: "api_error",
            message: "Upstream stream ended before a terminal response event",
          },
        });
    const functionCalls = [...completedToolCalls.values()];
    const content: any[] = [
      ...(text ? [{ type: "text", text }] : []),
      ...functionCalls,
    ];
    const stopReason = functionCalls.length
      ? "tool_use"
      : response?.status === "incomplete" &&
          response?.incomplete_details?.reason === "max_output_tokens"
        ? "max_tokens"
        : "end_turn";
    const message = {
      id: responseId,
      type: "message",
      role: "assistant",
      model: input.model,
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: {
        input_tokens: usage.input_tokens ?? 0,
        output_tokens: usage.output_tokens ?? 0,
      },
    };
    if (input.stream === true) {
      reply
        .header("content-type", "text/event-stream")
        .header("cache-control", "no-store");
      const emit = (event: string, data: unknown) =>
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      reply.hijack();
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      });
      emit("message_start", {
        type: "message_start",
        message: {
          ...message,
          content: [],
          stop_reason: null,
          usage: { input_tokens: message.usage.input_tokens, output_tokens: 0 },
        },
      });
      let index = 0;
      for (const block of content) {
        if (block.type === "text") {
          emit("content_block_start", {
            type: "content_block_start",
            index,
            content_block: { type: "text", text: "" },
          });
          if (block.text)
            emit("content_block_delta", {
              type: "content_block_delta",
              index,
              delta: { type: "text_delta", text: block.text },
            });
        } else {
          emit("content_block_start", {
            type: "content_block_start",
            index,
            content_block: {
              type: "tool_use",
              id: block.id,
              name: block.name,
              input: {},
            },
          });
          const json = JSON.stringify(block.input);
          if (json !== "{}")
            emit("content_block_delta", {
              type: "content_block_delta",
              index,
              delta: { type: "input_json_delta", partial_json: json },
            });
        }
        emit("content_block_stop", { type: "content_block_stop", index });
        index++;
      }
      emit("message_delta", {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: message.usage.output_tokens },
      });
      emit("message_stop", { type: "message_stop" });
      reply.raw.end();
      return;
    }
    return reply.send(message);
  });
  app.get("/admin/status", async () => ({
    oauth: auth.status(),
    activeRequests: active.size,
    transport: "HTTP/SSE",
    upstream: config.upstream,
  }));
  app.get("/admin/quota", async () => quota.status());
  app.get<{ Querystring: Record<string, string> }>(
    "/admin/quota/analytics",
    async (req) =>
      quotaAnalytics(
        store.db
          .prepare(
            "SELECT r.id,r.client_id,r.created_at,r.model,CASE WHEN json_valid(r.request_body) THEN COALESCE(json_extract(r.request_body,'$.reasoning.effort'),json_extract(r.request_body,'$.reasoning_effort')) END AS reasoning_effort,r.status,q.checked_at,q.snapshot_json FROM requests r LEFT JOIN quota_checks q ON q.request_id=r.id AND q.status='succeeded' WHERE r.path IN ('/v1/responses','/v1/chat/completions') ORDER BY r.created_at",
          )
          .all() as any,
        Date.now(),
        req.query.client ?? "",
      ),
  );
  app.get<{ Querystring: Record<string, string> }>(
    "/admin/quota/history",
    async (req, reply) => {
      const limit = Number(req.query.limit ?? 30),
        offset = Number(req.query.offset ?? 0);
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      )
        return reply.code(400).send({ error: { code: "invalid_pagination" } });
      return quota.history(limit, offset);
    },
  );
  app.get("/admin/stats", async () => store.stats());
  app.get("/admin/clients", async () => store.clients());
  app.post("/admin/clients", async (req, reply) => {
    const { name, kind = "codex" } = parse(req.body);
    if (typeof name !== "string" || !name.trim() || name.length > 80)
      return reply.code(400).send({ error: { code: "invalid_client_name" } });
    if (kind !== "codex" && kind !== "anthropic")
      return reply.code(400).send({ error: { code: "invalid_client_kind" } });
    return store.createClient(name.trim(), kind);
  });
  app.delete<{ Params: { id: string } }>(
    "/admin/clients/:id",
    async (req, reply) =>
      store.revoke(req.params.id)
        ? { ok: true }
        : reply.code(404).send({ error: { code: "not_found" } }),
  );
  app.post("/admin/oauth/disconnect", async () => {
    for (const controller of active) controller.abort();
    await quota.cancelPending();
    return oauth.disconnect();
  });
  app.get<{ Querystring: Record<string, string> }>(
    "/admin/requests",
    async (req, reply) => {
      const limit = Number(req.query.limit ?? 50),
        offset = Number(req.query.offset ?? 0);
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      )
        return reply.code(400).send({ error: { code: "invalid_pagination" } });
      return store.list(
        limit,
        offset,
        req.query.client ?? "",
        req.query.status ?? "",
      );
    },
  );
  app.get<{ Params: { id: string } }>(
    "/admin/requests/:id",
    async (req, reply) =>
      store.detail(req.params.id) ??
      reply.code(404).send({ error: { code: "not_found" } }),
  );
  app.get<{ Params: { id: string }; Querystring: Record<string, string> }>(
    "/admin/requests/:id/chunks",
    async (req, reply) => {
      const after = Number(req.query.after ?? -1);
      if (!Number.isSafeInteger(after) || after < -1)
        return reply.code(400).send({ error: { code: "invalid_cursor" } });
      if (!store.detail(req.params.id))
        return reply.code(404).send({ error: { code: "not_found" } });
      const chunks = store.chunks(req.params.id, after, 16);
      return {
        chunks: chunks.map((c) => ({
          seq: c.seq,
          base64: Buffer.from(c.data).toString("base64"),
        })),
        next: chunks.length === 16 ? chunks.at(-1)!.seq : null,
      };
    },
  );
  app.route({
    method: ["GET", "POST"],
    url: "/v1/*",
    handler: async (req, reply) => {
      const key = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? "";
      const internalAnthropic = isInternalAnthropicRequest(
        req.headers["x-gateway-internal-auth"],
      );
      const client = store.authenticate(
        key,
        internalAnthropic ? "anthropic" : "codex",
      );
      if (!client)
        return reply.code(401).send({ error: { code: "invalid_gateway_key" } });
      const path = req.url.split("?")[0];
      const isModels = path === "/v1/models" && req.method === "GET";
      const isResponse = path === "/v1/responses" && req.method === "POST";
      const isChatCompletion =
        path === "/v1/chat/completions" && req.method === "POST";
      const id = randomUUID(),
        start = Date.now();
      let body: any;
      const raw = req.method === "POST" ? String(req.body ?? "") : null;
      try {
        if (raw !== null) body = parse(raw);
      } catch {
        body = null;
      }
      store.begin({
        id,
        clientId: client.id,
        method: req.method,
        path,
        body: raw,
        model: typeof body?.model === "string" ? body.model : null,
        sessionId:
          typeof req.headers["session_id"] === "string"
            ? req.headers["session_id"].slice(0, 256)
            : null,
      });
      reply.header("x-gateway-request-id", id);
      const reject = (status: number, code: string, message?: string) => {
        store.finish(id, {
          status: "rejected",
          http_status: status,
          duration_ms: Date.now() - start,
          error: code,
        });
        return reply
          .code(status)
          .send(
            isChatCompletion
              ? {
                  error: {
                    message: message ?? code,
                    type: "invalid_request_error",
                    code,
                  },
                }
              : { error: { code } },
          );
      };
      if (!isModels && !isResponse && !isChatCompletion)
        return reject(501, "unsupported_endpoint");
      if (
        isResponse &&
        (!body ||
          typeof body.model !== "string" ||
          (!Array.isArray(body.input) && typeof body.input !== "string"))
      )
        return reject(400, "model_and_input_required");
      if (isResponse) {
        if (body.stream === undefined) body.stream = true;
        if (body.store === undefined) body.store = false;
        body = normalizeResponsesRequest(body);
      }
      if (isResponse && (body.stream !== true || body.store !== false))
        return reject(400, "plus_requires_stream_true_store_false");
      if (isResponse && body.previous_response_id != null)
        return reject(400, "send_full_history_without_previous_response_id");
      let chatRequest: Record<string, unknown> | undefined,
        chatAdapter: ResponsesToChatCompletion | undefined;
      if (isChatCompletion) {
        try {
          chatRequest = chatCompletionToResponses(body);
          chatAdapter = new ResponsesToChatCompletion(body);
        } catch (cause) {
          return reject(
            400,
            "invalid_chat_completion_request",
            cause instanceof ChatCompletionInputError
              ? cause.message
              : "Invalid chat completion request",
          );
        }
      }
      if (active.size >= config.maxConcurrent) {
        reply.header("retry-after", "2");
        return reject(429, "gateway_concurrency_limit");
      }
      const controller = new AbortController();
      active.add(controller);
      const timer = setTimeout(
        () => controller.abort(new Error("upstream_timeout")),
        config.timeoutMs,
      );
      timer.unref();
      let disconnected = false,
        finished = false,
        httpStatus: number | null = null,
        firstByte: number | null = null,
        bytes = 0,
        seq = 0,
        upstreamId: string | null = null;
      let status = "failed",
        error: string | null = null;
      let collector: UsageCollector | undefined;
      const onClose = () => {
        if (!finished) {
          disconnected = true;
          controller.abort();
        }
      };
      reply.raw.once("close", onClose);
      try {
        const accessToken = await auth.accessToken();
        if (controller.signal.aborted) throw controller.signal.reason;
        const upstream = await http(
          config.upstream + (isModels ? "/models" : "/responses"),
          {
            method: req.method,
            headers: {
              authorization: `Bearer ${accessToken}`,
              "content-type": "application/json",
              accept: isModels ? "application/json" : "text/event-stream",
            },
            body: isChatCompletion
              ? JSON.stringify(chatRequest)
              : isResponse
                ? JSON.stringify(body)
                : (raw ?? undefined),
            signal: controller.signal,
            redirect: "error",
          },
        );
        httpStatus = upstream.status;
        upstreamId = upstream.headers.get("x-request-id");
        const contentType =
          upstream.headers.get("content-type") ?? "application/json";
        collector = new UsageCollector(isResponse || isChatCompletion);
        const translateChat = Boolean(
          isChatCompletion && upstream.ok && chatAdapter,
        );
        const collectChatJson = Boolean(translateChat && !chatAdapter!.stream);
        if (!collectChatJson) {
          reply.hijack();
          reply.raw.writeHead(upstream.status, {
            "content-type": translateChat
              ? "text/event-stream; charset=utf-8"
              : contentType,
            "cache-control": translateChat ? "no-cache" : "no-store",
            "x-accel-buffering": "no",
            "x-content-type-options": "nosniff",
            "x-gateway-request-id": id,
            ...(translateChat ? { connection: "keep-alive" } : {}),
            ...(upstreamId ? { "x-request-id": upstreamId } : {}),
            ...(upstream.headers.has("retry-after")
              ? { "retry-after": upstream.headers.get("retry-after")! }
              : {}),
          });
          reply.raw.flushHeaders();
        }
        if (upstream.body) {
          for await (const chunk of upstream.body) {
            if (controller.signal.aborted) throw controller.signal.reason;
            firstByte ??= Date.now() - start;
            // Bound individual SQLite rows; persist raw response bytes before forwarding.
            for (let offset = 0; offset < chunk.length; offset += 65536)
              store.chunk(id, seq++, chunk.subarray(offset, offset + 65536));
            bytes += chunk.length;
            collector.feed(chunk);
            if (collectChatJson) chatAdapter!.feed(chunk);
            else if (translateChat) {
              for (const output of chatAdapter!.feed(chunk))
                if (!reply.raw.write(output))
                  await once(reply.raw, "drain", { signal: controller.signal });
            } else if (!reply.raw.write(chunk))
              await once(reply.raw, "drain", { signal: controller.signal });
          }
        }
        if (translateChat) {
          const tail = chatAdapter!.end();
          if (!collectChatJson)
            for (const output of tail)
              if (!reply.raw.write(output))
                await once(reply.raw, "drain", { signal: controller.signal });
        }
        collector.end();
        status = upstream.ok
          ? isModels
            ? "completed"
            : (collector.terminal ?? "incomplete")
          : "failed";
        if (!upstream.ok) error = "upstream_http_error";
        else if (status === "incomplete")
          error = "missing_or_incomplete_terminal_event";
        else if (status === "failed") error = "upstream_response_failed";
        if (translateChat && chatAdapter!.error) {
          status = "failed";
          error = "upstream_response_failed";
        }
        if (error)
          logger.error("upstream_response_failed", new Error(error), {
            requestId: req.id,
            gatewayRequestId: id,
            httpStatus,
            upstreamId,
          });
        if (
          (isResponse || isChatCompletion) &&
          status === "completed" &&
          !options.auth
        )
          store.put("inference_verified_at", new Date().toISOString());
        finished = true;
        if (collectChatJson) {
          if (
            status === "completed" ||
            (status === "incomplete" && chatAdapter!.hasTerminalResponse)
          )
            reply.code(upstream.status).send(chatAdapter!.completion());
          else
            reply
              .code(502)
              .send({
                error: {
                  message:
                    chatAdapter!.error ?? error ?? "Upstream response failed",
                  type: "server_error",
                  code: error ?? "upstream_response_failed",
                },
              });
        } else reply.raw.end();
      } catch (e) {
        logger.error("upstream_request_failed", e, {
          requestId: req.id,
          gatewayRequestId: id,
        });
        status = disconnected
          ? "cancelled"
          : controller.signal.aborted
            ? "interrupted"
            : "failed";
        error = disconnected
          ? "client_disconnected"
          : controller.signal.aborted
            ? "request_aborted"
            : e instanceof OAuthError
              ? e.code
              : "upstream_or_storage_error";
        if (!reply.raw.headersSent && !disconnected) {
          httpStatus =
            e instanceof OAuthError
              ? 503
              : controller.signal.aborted
                ? 504
                : 502;
          finished = true;
          reply
            .code(httpStatus)
            .send(
              isChatCompletion
                ? {
                    error: {
                      message: error,
                      type: "server_error",
                      code: error,
                    },
                  }
                : { error: { code: error } },
            );
        } else if (!reply.raw.destroyed) reply.raw.destroy();
      } finally {
        finished = true;
        clearTimeout(timer);
        reply.raw.off("close", onClose);
        active.delete(controller);
        store.finish(id, {
          status,
          error,
          http_status: httpStatus,
          upstream_request_id: upstreamId,
          duration_ms: Date.now() - start,
          first_byte_ms: firstByte,
          response_bytes: bytes,
          ...(collector?.fields() ?? {}),
        });
        logger.business("model_request_finished", {
          requestId: req.id,
          gatewayRequestId: id,
          status,
          error,
          httpStatus,
          durationMs: Date.now() - start,
        });
        // One asynchronous quota check per admitted model request, never per SSE chunk.
        if (isResponse || isChatCompletion) {
          try {
            quota.enqueue(id);
          } catch (error) {
            logger.error("quota_hook_enqueue_failed", error, {
              gatewayRequestId: id,
            });
          }
        }
      }
    },
  });
  app.addHook("preClose", async () => {
    for (const c of active) c.abort();
  });
  app.addHook("onClose", async () => {
    await quota.close();
    store.close();
    logger.business("gateway_stopped");
    logger.close();
  });
  return { app, store, oauth, quota, logger };
}
