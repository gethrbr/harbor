// A scripted model for the real-agent proof: no API key, no spend.
//
// It speaks the two wire formats the agents use:
// - Gemini CLI: `POST /v1beta/models/<model>:streamGenerateContent?alt=sse` (the turn),
//   `:generateContent` (routing, JSON checks, compression), `:countTokens`;
// - OpenCode 1.x and 2.x: OpenAI-compatible `POST /v1/chat/completions`, streamed or not.
//
// Every request is normalised into a `Seen` record (which scenario it belongs to, how many
// model turns came before it, the last tool result, the tool names offered) and kept, so the
// proof can assert on what the agent actually sent. What it answers comes from `decide`, a
// function the proof passes in: plain text, or one tool call.

import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

/**
 * @typedef {{ name: string, params: Record<string, unknown> }} OfferedTool
 * @typedef {{
 *   api: 'gemini' | 'openai',
 *   path: string,
 *   streamed: boolean,
 *   jsonMode: boolean,
 *   scenario: string,
 *   firstUser: string,
 *   lastUser: string,
 *   turn: number,
 *   lastToolResult: string,
 *   tools: OfferedTool[],
 *   text: string,
 *   at: number,
 * }} Seen
 * @typedef {{ text: string } | { call: { name: string, args: Record<string, unknown> } }} Reply
 * @typedef {(seen: Seen) => Reply} Decide
 */

/** @param {unknown} value @returns {Record<string, unknown>} */
function rec(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string, unknown>} */ (value) : {};
}

/** @param {unknown} value @returns {unknown[]} */
function list(value) {
  return Array.isArray(value) ? value : [];
}

/** @param {unknown} value @returns {string} */
function str(value) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value);
}

/**
 * Where the current run's prompt sits: the LAST message carrying a scenario tag, since a
 * resumed session (`gemini --resume`) holds the earlier runs' prompts too. A request with
 * no tag (a subagent's own chat) is read from its first message.
 */
function promptIndex(texts) {
  for (let at = texts.length - 1; at >= 0; at -= 1) if (/SCENARIO:/.test(texts[at])) return at;
  return texts.findIndex((text) => text.trim() !== '');
}

/** The scenario tag a run's first prompt carries: `SCENARIO:recall`. */
function scenarioOf(text) {
  const match = /SCENARIO:([a-z0-9-]+)/.exec(text);
  return match ? match[1] : '';
}

/** @param {Record<string, unknown>} body @returns {Omit<Seen, 'path' | 'streamed' | 'at' | 'text'>} */
function readGemini(body) {
  const contents = list(body.contents).map(rec);
  const texts = (/** @type {Record<string, unknown>} */ content) =>
    list(content.parts).map(rec).map((part) => str(part.text)).join('\n');
  const users = contents.filter((content) => content.role === 'user' && texts(content).trim() !== '');
  let lastToolResult = '';
  for (const content of contents) {
    for (const part of list(content.parts).map(rec)) {
      if (part.functionResponse !== undefined) lastToolResult = str(rec(part.functionResponse).response);
    }
  }
  const tools = list(body.tools)
    .flatMap((tool) => list(rec(tool).functionDeclarations))
    .map(rec)
    .map((decl) => ({ name: str(decl.name), params: rec(rec(decl.parametersJsonSchema ?? decl.parameters).properties) }));
  const at = promptIndex(contents.map((content) => (content.role === 'user' ? texts(content) : '')).map((text, index) => (users.includes(contents[index]) ? text : '')));
  const firstUser = at >= 0 ? texts(contents[at]) : '';
  const config = rec(body.generationConfig);
  return {
    api: 'gemini',
    jsonMode: config.responseMimeType === 'application/json',
    scenario: scenarioOf(firstUser) || scenarioOf(JSON.stringify(body)),
    firstUser,
    lastUser: users.length > 0 ? texts(users[users.length - 1]) : '',
    turn: contents.slice(Math.max(at, 0)).filter((content) => content.role === 'model').length,
    lastToolResult,
    tools,
  };
}

/** @param {Record<string, unknown>} body @returns {Omit<Seen, 'path' | 'streamed' | 'at' | 'text'>} */
function readOpenAi(body) {
  const messages = list(body.messages).map(rec);
  const content = (/** @type {Record<string, unknown>} */ message) =>
    typeof message.content === 'string'
      ? message.content
      : list(message.content).map(rec).map((part) => str(part.text)).join('\n');
  const users = messages.filter((message) => message.role === 'user');
  const tools = list(body.tools)
    .map(rec)
    .map((tool) => rec(tool.function))
    .map((fn) => ({ name: str(fn.name), params: rec(rec(fn.parameters).properties) }));
  const lastTool = [...messages].reverse().find((message) => message.role === 'tool');
  const at = promptIndex(messages.map((message) => (message.role === 'user' ? content(message) : '')));
  const firstUser = at >= 0 ? content(messages[at]) : '';
  return {
    api: 'openai',
    jsonMode: rec(body.response_format).type === 'json_object' || rec(body.response_format).type === 'json_schema',
    scenario: scenarioOf(firstUser) || scenarioOf(JSON.stringify(body)),
    firstUser,
    lastUser: users.length > 0 ? content(users[users.length - 1]) : '',
    turn: messages.slice(Math.max(at, 0)).filter((message) => message.role === 'assistant').length,
    lastToolResult: lastTool ? content(lastTool) : '',
    tools,
  };
}

/** A minimal value that fits a JSON schema: what a JSON-mode side call gets. */
function fill(schema) {
  const node = rec(schema);
  if (Array.isArray(node.enum) && node.enum.length > 0) return node.enum[0];
  const raw = Array.isArray(node.type) ? node.type[0] : node.type;
  const type = typeof raw === 'string' ? raw.toLowerCase() : raw;
  if (type === 'object' || node.properties !== undefined) {
    const out = {};
    for (const [key, value] of Object.entries(rec(node.properties))) out[key] = fill(value);
    return out;
  }
  if (type === 'array') return [];
  if (type === 'number' || type === 'integer') return 1;
  if (type === 'boolean') return false;
  return 'ok';
}

/** @param {Record<string, unknown>} body @returns {unknown} */
function jsonSchemaOf(body) {
  const config = rec(body.generationConfig);
  return config.responseJsonSchema ?? config.responseSchema ?? rec(rec(body.response_format).json_schema).schema ?? {};
}

let callCounter = 0;

/** Gemini's answer: one candidate, text or one functionCall. @param {Reply} reply */
function geminiCandidate(reply, promptTokens) {
  const parts = 'text' in reply ? [{ text: reply.text }] : [{ functionCall: { id: `call_${++callCounter}`, name: reply.call.name, args: reply.call.args } }];
  return {
    candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
    usageMetadata: { promptTokenCount: promptTokens, candidatesTokenCount: 10, totalTokenCount: promptTokens + 10 },
    modelVersion: 'fake-model',
  };
}

/** @param {import('node:http').ServerResponse} res @param {Reply} reply @param {string} model @param {boolean} streamed */
function answerOpenAi(res, reply, model, streamed, promptTokens) {
  const id = `chatcmpl-${++callCounter}`;
  const toolCall = 'call' in reply
    ? { index: 0, id: `call_${callCounter}`, type: 'function', function: { name: reply.call.name, arguments: JSON.stringify(reply.call.args) } }
    : null;
  const finish = toolCall ? 'tool_calls' : 'stop';
  if (!streamed) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id, object: 'chat.completion', created: 1, model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'text' in reply ? reply.text : null, ...(toolCall ? { tool_calls: [toolCall] } : {}) }, finish_reason: finish }],
      usage: { prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 },
    }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const chunk = (delta, finishReason) =>
    `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
  res.write(chunk({ role: 'assistant', content: '' }, null));
  if (toolCall) res.write(chunk({ tool_calls: [toolCall] }, null));
  else res.write(chunk({ content: reply.text }, null));
  res.write(chunk({}, finish));
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

/**
 * Starts the model on `port` (127.0.0.1 only).
 * @param {{ port: number, logFile: string, decide: Decide }} options
 * @returns {Promise<{ seen: Seen[], close: () => Promise<void> }>}
 */
export function startFakeModel({ port, logFile, decide }) {
  /** @type {Seen[]} */
  const seen = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const path = req.url ?? '';
      let body = {};
      try {
        body = rec(JSON.parse(raw || '{}'));
      } catch {
        body = {};
      }
      if (path.includes(':countTokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ totalTokens: Math.ceil(raw.length / 4) }));
        return;
      }
      const isGemini = path.includes(':generateContent') || path.includes(':streamGenerateContent');
      const isOpenAi = path.includes('/chat/completions');
      if (!isGemini && !isOpenAi) {
        appendFileSync(logFile, `${JSON.stringify({ unknown: path, method: req.method })}\n`);
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"error":{"message":"not here"}}');
        return;
      }
      const read = isGemini ? readGemini(body) : readOpenAi(body);
      const streamed = isGemini ? path.includes(':streamGenerateContent') : body.stream === true;
      /** @type {Seen} */
      const record = { ...read, path, streamed, text: raw, at: Date.now() };
      seen.push(record);
      /** @type {Reply} */
      let reply;
      if (read.jsonMode) {
        reply = { text: JSON.stringify(fill(jsonSchemaOf(body))) };
      } else {
        try {
          reply = decide(record);
        } catch (error) {
          reply = { text: `fake model error: ${String(error)}` };
        }
      }
      appendFileSync(logFile, `${JSON.stringify({ path, scenario: record.scenario, turn: record.turn, streamed, json: read.jsonMode, tools: read.tools.map((tool) => tool.name), reply, bytes: raw.length, last: record.lastUser.slice(-160) })}\n`);
      // The compaction scenario reports a prompt over every agent's compression line.
      const promptTokens = record.scenario === 'compact' ? 600000 : 100;
      if (isOpenAi) {
        answerOpenAi(res, reply, str(body.model) || 'fake', streamed, promptTokens);
        return;
      }
      if (streamed) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify(geminiCandidate(reply, promptTokens))}\r\n\r\n`);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(geminiCandidate(reply, promptTokens)));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      resolve({
        seen,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
