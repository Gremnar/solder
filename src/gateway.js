// @ts-check
"use strict";
/**
 * Solder's gateway client: one OpenAI-compatible Chat Completions request with tools, streamed, with
 * its tool calls, usage and any rate-limit allowance the server reports. No npm packages:
 * node:http/https only, which VS Code's extension host routes through its proxy settings.
 *
 * Ported from Alloy's GatewayClient (its native-tools path). What it keeps from Alloy:
 * - a tool call comes back WHOLE in one SSE chunk, so a big write is minutes of silence: the timeout
 *   is quiet time on the socket (480 s for Tool models), not the whole request;
 * - every call's id and extra_content (Gemini models' thought signatures) are kept, to send back exactly;
 * - a stream that ends without [DONE] (or without a finish_reason) is a failure, never "done";
 * - busy answers (429, 503) are retried after a backoff (or Retry-After, up to 60 s); a failure the
 *   model may already have seen (a timeout, a reset, a 5xx other than 503) is NOT retried here:
 *   with no gateway session the retry resends the whole chat and is billed again, so the loop
 *   decides once;
 * - an empty reply is an error (transient unless the output limit or a filter caused it), and billed,
 *   so it isn't resent here either;
 * - a Retry-After over 60 s isn't retried at all: Resume, later;
 * - every failure carries the text that streamed before it (error.partial), so it's never lost;
 * - error text is cleaned of the key, URLs and host names before anyone sees it.
 */

const http = require("node:http");
const https = require("node:https");

const TRANSIENT_HTTP = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const BUSY_HTTP = new Set([429, 503]); // turned away before the model saw it: safe to resend
const BACKOFF_MS = [1000, 4000, 8000];
const MAX_RETRY_AFTER_MS = 65_000;
/** How far into a call being written its path is looked for. */
const PATH_LOOK_CHARS = 2_000;
/** The tools whose calls may show the file they're about while they're written ("Writing …"). */
const FILE_TOOLS = new Set(["read_file", "symbols", "search", "find_files", "changes", "edit_file", "write_file", "move_item", "remove_item", "problems"]);
/** A 429 that asks to wait longer than this is an allowance used up, not a busy moment. */
const EXHAUSTED_WAIT_MS = 10 * 60_000;
const MAX_EVENT_BYTES = 256 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_ERROR_CHARS = 500;
const MAX_EXTRA_CHARS = 20_000;
/** The output limit when none is set: it covers thinking as well as the answer (Google: at least this). */
const NATIVE_MAX_TOKENS = 32_768;
/** How long a reply may go quiet: a call that writes a big file arrives only once it's complete. */
const TOOL_QUIET_MS = 480_000;
/** How long reaching the gateway may take (name lookup, connection, TLS handshake): the quiet time starts only after. */
const CONNECT_MS = 30_000;

/** Rate-limit headers in the common x-ratelimit-{limit,remaining,reset}-<bucket> shape. */
const RATE_HEADER = /^x-ratelimit-(limit|remaining|reset)-(.+)$/;
/** Per-request charge header in the common x-ratelimit-used-<bucket> or x-ratelimit-<bucket>-used shape. */
const RATE_USED = /^x-ratelimit-(?:used-(.+)|(.+)-used)$/;

class GatewayError extends Error {
  /**
   * @param {string} message what the user may see (already cleaned)
   * @param {{transient?: boolean, uncertain?: boolean, status?: number, exhausted?: boolean,
   *          partial?: string, credits?: Credits | null}} [more]
   */
  constructor(message, more = {}) {
    super(message);
    this.name = "GatewayError";
    /** Worth trying again later (the loop decides). */
    this.transient = !!more.transient;
    /** The model may have seen it (and the tokens been counted). */
    this.uncertain = !!more.uncertain;
    this.status = more.status ?? 0;
    /** The day's allowance is used up: switch models or wait for the reset, don't retry. */
    this.exhausted = !!more.exhausted;
    /** Text that streamed before it failed. */
    this.partial = more.partial ?? "";
    this.credits = more.credits ?? null;
  }
}

class Cancelled extends GatewayError {
  constructor() { super("Stopped."); this.name = "Cancelled"; }
}

/**
 * @typedef {{bucket: string, limit: number, remaining: number, resetSeconds?: number, used?: number}} Credits
 * @typedef {{id: string, name: string, arguments: string, extra?: object}} ToolCall
 * @typedef {{role: "system"|"user"|"assistant"|"tool", content: string, tool_calls?: object[],
 *            tool_call_id?: string}} Message
 * @typedef {{content: string, calls: ToolCall[], finishReason: string, usage: any,
 *            credits: Credits | null, ms: number}} Reply
 * @typedef {{endpoint: string, apiKey: string, modelsEndpoint?: string, embeddingsEndpoint?: string, quietMs?: number,
 *            connectMs?: number, maxRetries?: number, maxResponseBytes?: number, maxOutputTokens?: number,
 *            checkRoute?: () => void}} Settings
 */

/**
 * Every allowance the server reports (x-ratelimit-limit-<bucket> with its -remaining-, and -reset- when sent).
 * @param {import("node:http").IncomingHttpHeaders} headers @returns {Credits[]}
 */
/**
 * A reset header's value in seconds: plain seconds ("42", "1.5"), or a duration ("6m0s", "1h2m", "20ms", "23h59m").
 * NaN for anything else, so a value that can't be read isn't taken for a few seconds. @param {string} text
 */
function resetSeconds(text) {
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const num = Number(text);
    if (num >= 1e9) return Math.max(0, (num >= 1e12 ? num / 1000 : num) - Date.now() / 1000);
    return num;
  }
  const parts = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(text);
  if (!parts || !text) return NaN;
  const [, h, m, s, ms] = parts.map(Number);
  return (h || 0) * 3600 + (m || 0) * 60 + (s || 0) + (ms || 0) / 1000;
}

function allowances(headers) {
  /** @type {Map<string, any>} */
  const buckets = new Map();
  for (const [name, raw] of Object.entries(headers)) {
    const match = RATE_HEADER.exec(name.toLowerCase());
    if (!match) continue;
    const text = String(Array.isArray(raw) ? raw[0] : raw ?? "").trim();
    const value = match[1] === "reset" ? resetSeconds(text) : Number.parseInt(text, 10);
    if (!Number.isFinite(value) || value < 0) continue;
    const bucket = buckets.get(match[2]) ?? { bucket: match[2] };
    bucket[match[1] === "reset" ? "resetSeconds" : match[1]] = value;
    buckets.set(match[2], bucket);
  }
  return [...buckets.values()].filter((bucket) => "limit" in bucket && "remaining" in bucket && bucket.limit > 0);
}

/**
 * The tightest allowance: the bucket with the smallest share left. It decides whether a 429 means "used up"
 * (a per-minute bucket at 0 is only a moment's wait). null when the server reports none.
 * @param {import("node:http").IncomingHttpHeaders} headers @returns {Credits | null}
 */
function credits(headers) {
  let best = null;
  for (const bucket of allowances(headers)) if (!best || bucket.remaining / bucket.limit < best.remaining / best.limit) best = bucket;
  return best;
}

/**
 * Per-request allowance charge from response headers, when reported (complete replies on gateways that send a
 * `x-ratelimit-used-<bucket>` or `x-ratelimit-<bucket>-used` header). @param {import("node:http").IncomingHttpHeaders} headers @param {string} bucket
 */
function usedFor(headers, bucket) {
  /** @type {[string, number][]} */
  const entries = [];
  for (const [name, raw] of Object.entries(headers)) {
    const match = RATE_USED.exec(name.toLowerCase());
    if (!match) continue;
    const text = String(Array.isArray(raw) ? raw[0] : raw ?? "").trim();
    if (!/^\d+$/.test(text)) continue;
    const value = Number.parseInt(text, 10);
    if (Number.isFinite(value) && value >= 0) entries.push([match[1] || match[2], value]);
  }
  const exact = entries.find(([key]) => key === bucket);
  if (exact) return exact[1];
  const prefixed = entries.find(([key]) => bucket.startsWith(key + "-") || key.startsWith(bucket + "-"));
  return prefixed ? prefixed[1] : undefined;
}

/**
 * The allowance to show as what's left: the one with the longest window (the latest reset, so a daily allowance
 * over a per-minute one, which is nearly empty just after a big request), else the largest. null when none.
 * @param {import("node:http").IncomingHttpHeaders} headers @returns {Credits | null}
 */
function allowanceOf(headers) {
  let best = null;
  for (const bucket of allowances(headers)) {
    const longer = !best || (bucket.resetSeconds ?? -1) > (best.resetSeconds ?? -1)
      || ((bucket.resetSeconds ?? -1) === (best.resetSeconds ?? -1) && bucket.limit > best.limit);
    if (longer) best = bucket;
  }
  if (!best) return null;
  const used = usedFor(headers, best.bucket);
  return used !== undefined ? { ...best, used } : best;
}

/** The longest a session field may be (a session id, a token). */
const MAX_SESSION_FIELD_CHARS = 8192;
/**
 * Fields a session block may not carry: they're the request's own. Session fields go at the top level of the next
 * request, before the rest is set, so a response naming one of these would otherwise rewrite the request (its model,
 * past an organisation's model filter; its tools or output limit).
 */
const REQUEST_FIELDS = new Set(["model", "messages", "stream", "tools", "tool_choice", "reasoning_effort", "max_tokens"]);
/** How long an answer-whole side request may take (they've taken minutes on slow backends). */
const SIDE_MS = 180_000;

/**
 * An Assist session from a response or a chunk: every short printable string field of the named block (a session
 * id and a token, as the gateway names them; anything else, such as a list of thoughts, is left out). null when
 * there's no such block, or fewer than two such fields. Never logged: only fingerprints of it are.
 * @param {any} value @param {string} block @returns {{block: string, fields: Record<string, string>} | null}
 */
function sessionOf(value, block) {
  const found = value && typeof value === "object" ? value[block] : null;
  if (!found || typeof found !== "object" || Array.isArray(found)) return null;
  /** @type {Record<string, string>} */
  const fields = {};
  for (const [key, field] of Object.entries(found)) {
    if (typeof field === "string" && field.length > 0 && field.length <= MAX_SESSION_FIELD_CHARS
      && /^[\x20-\x7e]+$/.test(field) && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) && !REQUEST_FIELDS.has(key)) fields[key] = field;
  }
  return Object.keys(fields).length >= 2 ? { block, fields } : null;
}

/** A session's identity, for "the same session or another": its field called session, else its first. @param {Record<string, string>} fields */
function sessionId(fields) {
  return fields.session ?? Object.values(fields)[0] ?? "";
}

/** @param {unknown} call */
function callId(call) {
  const value = call && typeof call === "object" ? /** @type {any} */ (call).id : undefined;
  return typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\x00-\x1f]/.test(value)
    ? value : "";
}

/** A plain object: not null, not an array. @param {unknown} value @returns {value is Record<string, any>} */
function plainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * What one tool call (a whole reply's) or one streamed piece of one says, by the same rules on both paths, for MCP
 * only (calls are rebuilt as they always were): the reply is damaged when it isn't a plain object, or its function,
 * name or index is there but isn't a plain object, text or a whole number from 0; the call is nonText when its
 * arguments are there but aren't text. An explicit null is there: a supplied non-string. @param {unknown} piece
 */
function pieceFlags(piece) {
  if (!plainObject(piece)) return { damaged: true, nonText: false };
  let damaged = Object.hasOwn(piece, "index") && !(Number.isInteger(piece.index) && piece.index >= 0);
  if (Object.hasOwn(piece, "function") && !plainObject(piece.function)) damaged = true;
  const fn = plainObject(piece.function) ? piece.function : {};
  if (Object.hasOwn(fn, "name") && typeof fn.name !== "string") damaged = true;
  return { damaged, nonText: Object.hasOwn(fn, "arguments") && typeof fn.arguments !== "string" };
}

/** Whether two calls share an id: they can't be told apart by their results. @param {{id: string}[]} calls */
function sharedIds(calls) {
  return new Set(calls.map((call) => call.id)).size !== calls.length;
}

/** extra_content (the thought signature), kept only when it's small plain JSON. @param {unknown} call */
function callExtra(call) {
  const value = call && typeof call === "object" ? /** @type {any} */ (call).extra_content : undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) return undefined;
  try {
    return JSON.stringify(value).length <= MAX_EXTRA_CHARS ? value : undefined;
  } catch { return undefined; }
}

/**
 * Give up on a request that hasn't reached the gateway within `ms`. A request's own timeout starts only once its
 * socket has connected, so a name lookup or TLS handshake that never answers would wait for Stop. The timer stops
 * once the socket is connected (and, for https, its handshake done; a socket reused or handed over ready counts at
 * once), once the request has gone out or been answered, and when it ends. Nothing has gone out when it fires, so the
 * failure is safe to send again. @param {import("node:http").ClientRequest} req @param {number} ms @param {boolean} tls
 * @param {() => void} onTimeout @returns {() => void} stops the timer
 */
function connectWithin(req, ms, tls, onTimeout) {
  /** @type {NodeJS.Timeout | null} */
  let timer = setTimeout(() => { timer = null; onTimeout(); }, ms);
  const done = () => { if (timer) { clearTimeout(timer); timer = null; } };
  req.on("socket", (socket) => {
    // A TLS socket's handshake is done once it's established (or verified, or its verification failed and was let
    // through): what a proxy hands over ready. Its protocol name is set before the handshake, so it can't tell.
    const s = /** @type {any} */ (socket);
    const handshaken = s._secureEstablished === true || s.authorized === true || !!s.authorizationError;
    if (req.reusedSocket || (!socket.connecting && (!tls || handshaken))) done();
    else socket.once(tls ? "secureConnect" : "connect", done);
  });
  for (const event of ["finish", "response", "close", "error"]) req.once(event, done);
  return done;
}

/**
 * Whether a streamed tool-call piece carries anything: an id, a name, arguments or extra content (judged as callExtra
 * keeps it, so an empty object is nothing). @param {unknown} piece
 */
function callPiece(piece) {
  if (!piece || typeof piece !== "object") return false;
  const { id, function: fn } = /** @type {any} */ (piece);
  const name = fn && typeof fn === "object" ? fn.name : undefined;
  const args = fn && typeof fn === "object" ? fn.arguments : undefined;
  return (typeof id === "string" && id !== "") || (typeof name === "string" && name !== "")
    || (typeof args === "string" && args !== "") || (!!args && typeof args === "object") || callExtra(piece) !== undefined;
}

class GatewayClient {
  /** @param {Settings} settings */
  constructor(settings) {
    this.endpoint = checkedUrl(settings.endpoint, "Endpoint");
    this.checkRoute = settings.checkRoute;
    this.modelsEndpoint = settings.modelsEndpoint ? checkedUrl(settings.modelsEndpoint, "Models endpoint") : "";
    this.embeddingsEndpoint = settings.embeddingsEndpoint ? checkedUrl(settings.embeddingsEndpoint, "Embeddings endpoint") : "";
    const key = String(settings.apiKey ?? "").trim();
    if (/[\x00-\x20\x7f]/.test(key) || !/^[\x21-\x7e]*$/.test(key)) {
      throw new GatewayError("The API key must be a token without spaces or control characters.");
    }
    this.apiKey = key;
    this.quietMs = settings.quietMs ?? TOOL_QUIET_MS;
    this.connectMs = settings.connectMs ?? CONNECT_MS;
    this.maxRetries = settings.maxRetries ?? 2;
    this.maxResponseBytes = settings.maxResponseBytes ?? 8 * 1024 * 1024;
    this.maxOutputTokens = settings.maxOutputTokens || NATIVE_MAX_TOKENS;
    /** Active reactive HTTP 429 cooldown expiry (epoch ms) per model id, shared across concurrent chats. @type {Map<string, number>} */
    this._cooldowns = new Map();
  }

  /** Wait out an active per-model HTTP 429 cooldown before sending a sibling request, without spending a retry slot.
   *  @param {string} model @param {(info: {waitMs: number, status: number, attempt: number}) => void} onRetry @param {AbortSignal | undefined} signal */
  async _waitCooldown(model, onRetry, signal) {
    for (;;) {
      const until = this._cooldowns.get(model) || 0;
      const waitMs = until - Date.now();
      if (waitMs < 50) {
        if (until && waitMs <= 0) this._cooldowns.delete(model);
        return;
      }
      onRetry({ waitMs, status: 429, attempt: 0 });
      await sleep(waitMs, signal);
    }
  }

  /** Record a reactive per-model cooldown expiry from a transient HTTP 429 backoff wait. @param {string} model @param {number} waitMs */
  _noteCooldown(model, waitMs) {
    const capped = Math.min(Math.max(0, waitMs), MAX_RETRY_AFTER_MS);
    if (capped < 50) return;
    const until = Date.now() + capped;
    if (until > (this._cooldowns.get(model) || 0)) this._cooldowns.set(model, until);
  }

  /**
   * One reply. On the Tool lane, `messages` is the whole chat (no session), starting with the system message; the
   * last must be user text or a tool result. On the Assist lane (`assist`), it's plain user and assistant text only,
   * ending with the user's, and no tools, effort or output limit go with it; `session` continues a conversation the
   * gateway holds, and `sessionBlock` names the response object that carries one. Text streams through `onText`;
   * `stream: false` (Assist side requests) waits for the whole answer instead.
   * @param {{model: string, messages: Message[], tools?: object[], effort?: "low"|"medium"|"high"|"xhigh",
   *          assist?: boolean, session?: {block: string, fields: Record<string, string>} | null, sessionBlock?: string,
   *          fastFail502?: boolean, stream?: boolean, onText?: (text: string) => void, onCalls?: (calls: any[]) => void,
   *          beforeAttempt?: () => void, onDispatch?: () => void, beforeRetry?: () => Promise<void>,
   *          onRetry?: (info: {waitMs: number, status: number, attempt: number}) => void, signal?: AbortSignal,
   *          beforeSend?: () => void}} request
   * @returns {Promise<Reply>}
   */
  async reply({ model, messages, tools, effort, assist = false, session = null, sessionBlock = "", fastFail502 = false, stream = true,
    onText = () => {}, onCalls = () => {}, onRetry = () => {}, signal, beforeAttempt, onDispatch, beforeRetry, beforeSend }) {
    if (typeof model !== "string" || !model.trim() || model.length > 500) {
      throw new GatewayError("Choose a model before sending a message.");
    }
    if (!Array.isArray(messages) || !messages.length) throw new GatewayError("There's nothing to send.");
    const last = messages[messages.length - 1].role;
    if (assist) {
      // Plain user and assistant text only, ending with the user's: Assist models take nothing else.
      for (const m of messages) {
        if ((m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") {
          throw new GatewayError("Only user and assistant text can go to this model.");
        }
      }
      if (last !== "user") throw new GatewayError("The last message must be user text.");
    } else if (last !== "user" && last !== "tool") throw new GatewayError("The last message must be user text or a tool result.");
    // Field order as Alloy sends it (the gateway was picky about Zom's shape; keep it): the model, a session (at the
    // top level, then inside its block), the messages, stream.
    /** @type {any} */
    const payload = { model };
    if (assist && session && session.block) Object.assign(payload, session.fields, { [session.block]: { ...session.fields } });
    Object.assign(payload, { messages, stream });
    if (!assist) {
      if (tools && tools.length) Object.assign(payload, { tools, tool_choice: "auto" });
      if (effort) payload.reasoning_effort = effort; // Engine sends "low" by default (omitting it lets thinking models think high)
      payload.max_tokens = this.maxOutputTokens;
    }
    const block = assist ? String(sessionBlock || session?.block || "") : "";
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    if (body.length > this.maxResponseBytes) {
      throw new GatewayError("The chat is too long to send. Compact it or start a new chat.");
    }
    const started = Date.now();
    let streamed = false;
    // A dead session answers like a backend hiccup (502): with a session, one more try at most, so the engine can
    // carry the conversation over soon instead of waiting out every retry.
    const retries = assist && session ? Math.min(this.maxRetries, 1) : this.maxRetries;
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new Cancelled();
      await this._waitCooldown(model, onRetry, signal);
      // Last synchronous gate for both transports on EVERY attempt. A queued
      // request may have outlived the policy, client or scope that admitted it.
      if (signal?.aborted) throw new Cancelled();
      this.checkRoute?.();
      beforeSend?.();
      beforeAttempt?.();
      try {
        const result = stream ? await this._streamOnce(body, (text) => { streamed = true; onText(text); }, signal, onCalls, block, onDispatch)
          : await this._wholeOnce(body, signal, block);
        return { ...result, ms: Date.now() - started };
      } catch (error) {
        if (error instanceof Cancelled || !(error instanceof GatewayError)) throw error;
        const limit = error.status === 429 && /** @type {any} */ (error).retryAfterMs !== undefined && retries > 0 ? retries + 1 : retries;
        const wait = /** @type {any} */ (error).retryAfterMs ?? BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
        // A busy 429 holds every chat on this model for its wait, whether or not this caller has a retry left (a used-up
        // allowance isn't transient, and is reported instead).
        if (error.status === 429 && error.transient && !error.exhausted) this._noteCooldown(model, wait);
        // Never resend once words have reached the user, or when the model may have seen it.
        // Fast-fail expired/small Assist sessions on 502 so the engine carries over immediately instead of waiting out a retry.
        if (!error.transient || error.uncertain || streamed || error.exhausted || attempt >= limit
          || (fastFail502 && assist && session && error.status === 502)) throw error;
        onRetry({ waitMs: wait, status: error.status, attempt: attempt + 1 });
        await sleep(wait, signal);
        // Only an eligible retry can wait here. Cooldown and every final
        // synchronous guard run again after the dispatch checkpoint.
        if (beforeRetry) await beforeRetry();
      }
    }
  }

  /** An address next to /chat/completions (its /models, its /embeddings). @param {string} name @param {string} what */
  sibling(name, what) {
    const url = new URL(this.endpoint);
    const path = url.pathname.replace(/\/+$/, "");
    if (!path.toLowerCase().endsWith("/chat/completions")) {
      throw new GatewayError(`Set ${what}; it can't be worked out from the endpoint.`);
    }
    url.pathname = path.slice(0, -"/chat/completions".length) + "/" + name;
    url.search = url.hash = "";
    return url.toString();
  }

  /**
   * One vector per text, in order, from the gateway's /embeddings (next to /chat/completions). Busy answers are
   * retried like replies; a failure the gateway may have worked on (and billed) isn't, as with replies.
   * @param {{model: string, input: string[], signal?: AbortSignal}} request
   * @returns {Promise<{vectors: number[][], tokens: number, credits: Credits | null}>}
   */
  async embed({ model, input, signal }) {
    if (typeof model !== "string" || !model.trim()) throw new GatewayError("Choose an embeddings model in Settings, under Your docs.");
    const endpoint = this.embeddingsEndpoint || this.sibling("embeddings", "an embeddings endpoint");
    const body = Buffer.from(JSON.stringify({ model, input }), "utf8");
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new Cancelled();
      this.checkRoute?.();
      let failure;
      try {
        const { status, headers, text } = await this._request(endpoint, body, signal, 120_000);
        if (status === 200) {
          const value = parseJson(text);
          const usage = value.usage || {};
          const tokens = Number(usage.prompt_tokens ?? usage.total_tokens ?? 0) || 0;
          // What came back can't be used, but was worked on (and billed): the refusal carries what it cost.
          const refuse = (/** @type {string} */ message) => Object.assign(new GatewayError(message), { tokens });
          const data = Array.isArray(value.data) ? value.data : null;
          if (!data || data.length !== input.length) throw refuse("The embeddings didn't come back one for each text.");
          // Each vector in its text's place: by its index (in range, once each, every place filled), else in order.
          /** @type {any[]} */
          const vectors = new Array(input.length).fill(null);
          let placed = true;
          data.forEach((/** @type {any} */ item, /** @type {number} */ position) => {
            const slot = Number.isInteger(item?.index) ? item.index : position;
            if (slot < 0 || slot >= input.length || vectors[slot] !== null) placed = false;
            else vectors[slot] = item?.embedding;
          });
          // Every number finite, also as the 32-bit float it's stored as, and every vector the same size.
          if (!placed || vectors.some((vector) => !Array.isArray(vector) || !vector.length
            || !vector.every((x) => typeof x === "number" && Number.isFinite(Math.fround(x))))) {
            throw refuse("The embeddings didn't come back as lists of numbers.");
          }
          if (vectors.some((vector) => vector.length !== vectors[0].length)) throw refuse("The embeddings didn't all come back the same size.");
          return { vectors, tokens, credits: allowanceOf(headers) };
        }
        failure = this._httpFailure(status, headers, text);
      } catch (error) {
        if (error instanceof Cancelled) throw error;
        failure = error;
      }
      const e = /** @type {any} */ (failure);
      // Never resent when the gateway may have worked on it (and billed it): only busy refusals and requests that never went out.
      if (!(failure instanceof GatewayError) || !e.transient || e.uncertain || e.exhausted || attempt >= this.maxRetries) throw failure;
      await sleep(e.retryAfterMs ?? BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)], signal);
    }
  }

  /** The model ids the gateway offers (its /models next to /chat/completions).
   * @param {AbortSignal} [signal] @param {(id: string, record: any) => void} [observe] */
  async models(signal, observe) {
    const endpoint = this.modelsEndpoint || this.sibling("models", "a models endpoint");
    this.checkRoute?.();
    const { status, headers, text } = await this._request(endpoint, null, signal, 60_000);
    if (status !== 200) throw this._httpFailure(status, headers, text);
    const value = parseJson(text);
    if (!Array.isArray(value.data)) throw new GatewayError("The models list didn't come back as a list.");
    if (observe) for (const item of value.data) {
      if (typeof item?.id === "string" && item.id.trim()) observe(item.id.trim(), item);
    }
    return [...new Set(value.data.map((item) => item && typeof item.id === "string" ? item.id.trim() : "")
      .filter(Boolean))].sort((a, b) => a.localeCompare(b));
  }

  /**
   * One request answered whole (stream: false): an Assist side request, such as a title or a summary, which can't
   * stream on some gateways. Slow backends take minutes over these, so the wait is long.
   * @param {Buffer} body @param {AbortSignal | undefined} signal @param {string} block the session block's name ("" = none)
   */
  async _wholeOnce(body, signal, block) {
    let answer;
    try { answer = await this._request(this.endpoint, body, signal, SIDE_MS); }
    catch (error) {
      if (error instanceof Cancelled || error instanceof GatewayError) throw error;
      throw this._transportFailure(error, true);
    }
    const { status, headers, text } = answer;
    if (status !== 200) throw this._httpFailure(status, headers, text);
    let value;
    try { value = parseJson(text); } catch { throw new GatewayError("The gateway's answer wasn't JSON.", { transient: true, uncertain: true }); }
    const choice = Array.isArray(value?.choices) ? value.choices[0] : null;
    const content = typeof choice?.message?.content === "string" ? choice.message.content : "";
    const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "";
    const usage = value?.usage && typeof value.usage === "object" ? value.usage : {};
    // Side requests offer no tools and nothing here runs a call, but one that came back is reported: an answer that
    // asked for a tool isn't a finished one, whether or not it says how it finished.
    // pieceFlags' rules, as the stream applies them, plus: a call with no name, an index two calls share, or an id
    // two calls share damages the reply (MCP wrappers are refused for damage or nonText; other calls run as before).
    const listed = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [];
    let damaged = false;
    /** @type {Set<number>} */
    const indexes = new Set();
    const calls = listed
      .filter((/** @type {any} */ call) => (call && typeof call === "object") || !(damaged = true))
      .map((/** @type {any} */ call, /** @type {number} */ n) => {
        const flags = pieceFlags(call);
        if (flags.damaged) damaged = true;
        if (Number.isInteger(call.index)) {
          if (indexes.has(call.index)) damaged = true;
          indexes.add(call.index);
        }
        const fn = call.function;
        const out = { id: callId(call) || `call_${n}`, name: String(fn?.name ?? "").trim(),
          arguments: typeof fn?.arguments === "string" ? fn.arguments : JSON.stringify(fn?.arguments ?? {}) };
        if (!out.name) damaged = true;
        if (flags.nonText) /** @type {any} */ (out).nonText = true;
        return out;
      });
    if (sharedIds(calls)) damaged = true;
    if (!content.trim()) {
      const error = new GatewayError("The model sent an empty reply.", { transient: finishReason !== "length", uncertain: true });
      /** @type {any} */ (error).empty = true;
      /** @type {any} */ (error).usage = usage;
      throw error;
    }
    return { content, calls, finishReason, usage, session: block ? sessionOf(value, block) : null, credits: allowanceOf(headers),
      ...(damaged ? { damaged } : {}) };
  }

  /**
   * @param {Buffer} body @param {(text: string) => void} emit @param {AbortSignal} [signal]
   * @param {(calls: {name: string, chars: number, path: string}[]) => void} [onCalls] tool calls as they're written
   * @param {string} [block] the Assist session block's name, to look for in the stream ("" = none)
   * @param {()=>void} [onDispatch] marks the handoff of a streaming request to the transport
   */
  _streamOnce(body, emit, signal, onCalls, block = "", onDispatch) {
    return new Promise((resolve, reject) => {
      const url = new URL(this.endpoint);
      const lib = url.protocol === "https:" ? https : http;
      const req = lib.request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": body.length,
                   ...(this.apiKey ? { Authorization: "Bearer " + this.apiKey } : {}) },
      });
      let settled = false;
      let sent = false;
      /** @type {ChatStream | null} */
      let reader = null;
      // Reaching the gateway has its own limit; once connected, the quiet time below applies.
      const connected = connectWithin(req, this.connectMs, url.protocol === "https:", () => fail(new GatewayError(
        "Couldn't connect to the gateway in time.", { transient: true, uncertain: sent })));
      /**
       * Every failure carries what streamed before it (a reset, a timeout and Stop too), and the usage the gateway
       * already reported (billed, so counted, once: only where the error has none of its own). @param {any} error
       */
      const fail = (error) => {
        if (settled) return;
        settled = true;
        connected();
        signal?.removeEventListener("abort", onAbort); // a turn's signal outlives many failed requests
        if (error instanceof GatewayError && reader && !error.partial) error.partial = reader.text;
        if (error instanceof GatewayError && reader && /** @type {any} */ (error).usage === undefined && Object.keys(reader.usage).length) {
          /** @type {any} */ (error).usage = reader.usage;
        }
        reject(error);
        req.destroy();
      };
      const onAbort = () => fail(new Cancelled());
      signal?.addEventListener("abort", onAbort, { once: true });
      // Quiet time, not total time: a long reply that keeps streaming is fine.
      req.setTimeout(this.quietMs, () => fail(new GatewayError("The gateway went quiet for too long.",
        { transient: true, uncertain: true })));
      req.on("finish", () => { sent = true; });
      req.on("error", (error) => fail(this._transportFailure(error, sent)));
      req.on("response", (res) => {
        sent = true;
        const status = res.statusCode ?? 0;
        const found = credits(res.headers);
        if (status !== 200) {
          collect(res, MAX_ERROR_BYTES).then((text) => fail(this._httpFailure(status, res.headers, text, found)),
            () => fail(this._httpFailure(status, res.headers, "", found)));
          return;
        }
        const type = String(res.headers["content-type"] ?? "").toLowerCase();
        if (type && !type.includes("text/event-stream")) {
          fail(new GatewayError("The gateway didn't answer with a stream. Check the endpoint."));
          return;
        }
        const stream = reader = new ChatStream(emit, onCalls, block);
        const sse = new SseParser(MAX_EVENT_BYTES);
        let total = 0;
        /** Feed events; true once the reply is complete (and resolved). @param {string[]} events */
        const take = (events) => {
          for (const data of events) {
            if (stream.event(data)) {
              const done = stream.finish(); // may throw (an empty reply): before settling
              settled = true;
              signal?.removeEventListener("abort", onAbort);
              resolve({ ...done, credits: allowanceOf(res.headers) });
              res.destroy();
              return true;
            }
          }
          return false;
        };
        res.on("data", (/** @type {Buffer} */ chunk) => {
          if (settled) return;
          total += chunk.length;
          try {
            if (total > this.maxResponseBytes) throw new GatewayError("The reply was larger than the size limit.");
            take(sse.push(chunk));
          } catch (error) {
            fail(error);
          }
        });
        res.on("end", () => {
          if (settled) return;
          try { if (take(sse.end())) return; } catch (error) { fail(error); return; }
          fail(new GatewayError(
            "The gateway's stream ended before it finished. What came through has been kept.",
            { transient: true, uncertain: true }));
        });
        res.on("error", (error) => fail(this._transportFailure(error, true)));
      });
      req.end(body);
      onDispatch?.();
    });
  }

  /** @param {string} endpoint @param {Buffer|null} body @param {AbortSignal|undefined} signal @param {number} ms */
  _request(endpoint, body, signal, ms) {
    return new Promise((resolve, reject) => {
      const url = new URL(endpoint);
      const lib = url.protocol === "https:" ? https : http;
      const req = lib.request(url, { method: body ? "POST" : "GET", signal,
        headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}),
          ...(this.apiKey ? { Authorization: "Bearer " + this.apiKey } : {}) } });
      // A request that went out may have been seen (and billed): never sent again on its own.
      req.setTimeout(ms, () => req.destroy(new GatewayError("The gateway took too long to answer.", { transient: true, uncertain: !!body })));
      // Once a body has gone out, a connection that then fails may have been worked on (as _streamOnce tracks it).
      let sent = false;
      // Reaching the gateway has its own limit (the timeout above starts once connected).
      connectWithin(req, this.connectMs, url.protocol === "https:", () => req.destroy(new GatewayError(
        "Couldn't connect to the gateway in time.", { transient: true, uncertain: sent && !!body })));
      req.on("finish", () => { sent = true; });
      req.on("error", (error) => reject(signal?.aborted ? new Cancelled()
        : error instanceof GatewayError ? error : this._transportFailure(error, sent && !!body)));
      req.on("response", (res) => {
        sent = true;
        collect(res, this.maxResponseBytes).then((text) => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }), reject);
      });
      req.end(body ?? undefined);
    });
  }

  /** @param {number} status @param {import("node:http").IncomingHttpHeaders} headers @param {string} text
   *  @param {Credits|null} [found] */
  _httpFailure(status, headers, text, found = credits(headers)) {
    let message = `The gateway answered HTTP ${status}.`;
    let detail = "";
    try {
      const error = parseJson(text).error;
      detail = error && typeof error.message === "string" ? this._clean(error.message) : "";
      if (detail) message = message.slice(0, -1) + ": " + detail;
    } catch { /* never show a proxy's HTML page */ }
    // A 429 is "used up", not "busy", when the tightest allowance is at 0 and doesn't come back within a
    // minute, or when the gateway asks to wait more than 10 minutes (seen: a daily limit, with a
    // Retry-After of hours and no usable bucket header), or when its words say so ("credit limit", "quota")
    // and it doesn't ask for a short wait (a per-minute quota is busy). Waiting a few seconds won't help: not retried.
    const asked = retryAfterMs(headers["retry-after"]);
    // A tight short-window bucket rejected a large request even when some allowance remains (remaining < limit, not just 0).
    const shortBucket = status === 429 ? allowances(headers)
      .filter((b) => b.resetSeconds !== undefined && b.resetSeconds >= 0 && b.resetSeconds * 1000 <= MAX_RETRY_AFTER_MS && b.remaining < b.limit)
      .sort((a, b) => (a.remaining / a.limit) - (b.remaining / b.limit) || (/** @type {number} */ (a.resetSeconds) - /** @type {number} */ (b.resetSeconds)))[0] ?? null
      : null;
    const tightIsShort = !!shortBucket && !!found && shortBucket.bucket === found.bucket;
    const zero = !!found && found.remaining === 0
      && !(found.resetSeconds !== undefined && found.resetSeconds * 1000 <= MAX_RETRY_AFTER_MS)
      && !(asked !== null && asked <= MAX_RETRY_AFTER_MS);
    const said = USED_UP_WORDS.test(detail) && !(asked !== null && asked <= MAX_RETRY_AFTER_MS) && !tightIsShort;
    if (status === 429 && (zero || (asked !== null && asked > EXHAUSTED_WAIT_MS) || said)) {
      const told = toldAllowance(detail);
      const seconds = zero && found?.resetSeconds ? found.resetSeconds
        : asked !== null && asked > MAX_RETRY_AFTER_MS ? asked / 1000 : told.resetSeconds ?? 0;
      // What's shown: the long-window allowance, at 0 (its header may lag the refusal), else what the words said.
      const shown = allowanceOf(headers);
      const left = shown ? { ...shown, remaining: 0 } : told.limit ? { bucket: "credits", limit: told.limit, remaining: 0, resetSeconds: seconds || undefined } : null;
      const size = left?.limit ? ` (${left.limit.toLocaleString("en-US")} ${left.bucket})` : "";
      const when = seconds ? ` It resets in about ${spoken(seconds)}, at ${clock(seconds)}.` : "";
      return new GatewayError(`The allowance is used up${size}.` + when + (detail ? ` (The gateway said: ${detail})` : ""),
        { status, exhausted: true, credits: left });
    }
    if (TRANSIENT_HTTP.has(status)) {
      let retryAfter = asked;
      if (retryAfter === null && shortBucket && shortBucket.resetSeconds !== undefined) {
        retryAfter = shortBucket.resetSeconds * 1000; // short bucket waiting to replenish (empty or too low for this prompt)
      }
      if (retryAfter !== null && retryAfter > MAX_RETRY_AFTER_MS) {
        // Not retried automatically (Resume still works): hammering a limiter that asked for minutes won't help.
        return new GatewayError(message + " The gateway asked to wait longer; try again later.",
          { status, uncertain: !BUSY_HTTP.has(status), credits: allowanceOf(headers) });
      }
      const error = new GatewayError(message, { status, transient: true, uncertain: !BUSY_HTTP.has(status),
        credits: allowanceOf(headers) });
      if (retryAfter !== null) /** @type {any} */ (error).retryAfterMs = retryAfter;
      return error;
    }
    return new GatewayError(message, { status, credits: allowanceOf(headers) });
  }

  /** @param {any} error @param {boolean} [sent] the request had gone out (the model may have seen it) */
  _transportFailure(error, sent = false) {
    const code = error && error.code;
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new GatewayError("The gateway's name couldn't be found.", { transient: true });
    if (code === "ECONNREFUSED") return new GatewayError("The gateway refused the connection.", { transient: true });
    if (code === "ECONNRESET" || code === "EPIPE" || code === "ECONNABORTED") {
      // Corporate gateways reset connections now and then (WinError 10054 on Windows).
      return new GatewayError("The connection to the gateway was interrupted.", { transient: true, uncertain: sent });
    }
    if (code === "ETIMEDOUT") return new GatewayError("The gateway took too long to answer.", { transient: true, uncertain: sent });
    if (String(code).startsWith("CERT_") || code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" || code === "SELF_SIGNED_CERT_IN_CHAIN") {
      return new GatewayError("The gateway's certificate couldn't be verified.");
    }
    return new GatewayError(sent ? "The connection to the gateway failed." : "Couldn't reach the gateway.",
      { transient: true, uncertain: sent });
  }

  /** Error text with the key, URLs and server names taken out. @param {string} text */
  _clean(text) {
    let out = String(text).slice(0, MAX_ERROR_BYTES);
    if (this.apiKey) out = out.split(this.apiKey).join("[redacted]");
    out = out.replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
      .replace(/https?:\/\/[^\s<>"']+/gi, "[endpoint]")
      .replace(/\b(?:[A-Za-z0-9_-]+\.)+[A-Za-z0-9_-]+(?::\d+)?\b/g, "[server]")
      .replace(/[\x00-\x1f\x7f]/g, " ");
    return out.split(/\s+/).join(" ").trim().slice(0, MAX_ERROR_CHARS);
  }
}

/** Reads Chat Completions SSE events: text deltas, tool-call pieces (by index), usage, finish. */
class ChatStream {
  /**
   * @param {(text: string) => void} emit
   * @param {(calls: {name: string, chars: number, path: string}[]) => void} [onCalls] the tool calls so far, as
   *   pieces arrive (from gateways that stream them; others send each call whole, at the end)
   */
  constructor(emit, onCalls = () => {}, sessionBlock = "") {
    /** @type {Map<number, string>} each call's path, once found */
    this.paths = new Map();
    /** The Assist session block's name ("" = don't look), and the session found in the stream. */
    this.sessionBlock = sessionBlock;
    /** @type {{block: string, fields: Record<string, string>} | null} */
    this.session = null;
    this.emit = emit;
    this.onCalls = onCalls;
    this.text = "";
    this.reason = "";
    this.usage = {};
    /** @type {Map<number, {id: string, name: string, arguments: string, extra?: object, head: string, argsSeen: boolean, nonText?: true}>} */
    this.calls = new Map();
    /** Remaps colliding provider tool-call indices (e.g. parallel calls both numbered index 0 with distinct ids). @type {Map<number, number>} */
    this.indexMap = new Map();
    /** A piece was skipped as malformed, a name piece wasn't a string, or a piece's index or id conflicted. */
    this.damaged = false;
  }

  /** One event's data. True once the stream is complete ([DONE] after a finish_reason). @param {string} data */
  event(data) {
    if (data.trim() === "[DONE]") {
      if (!this.reason) throw new GatewayError("The gateway ended its reply without saying it was finished.", { transient: true, uncertain: true });
      return true;
    }
    let value;
    try { value = parseJson(data); } catch {
      throw new GatewayError("The gateway sent a stream event Solder couldn't read.", { transient: true, uncertain: true });
    }
    if (value.error) throw new GatewayError("The gateway's stream failed.", { transient: true, uncertain: true });
    if (value.usage && typeof value.usage === "object") this.usage = value.usage;
    if (this.sessionBlock) {
      const found = sessionOf(value, this.sessionBlock);
      if (found) this.session = found;
    }
    if (!Array.isArray(value.choices)) {
      if (value.usage || this.session) return false; // a usage-only or session-only chunk
      throw new GatewayError("The gateway's stream wasn't Chat Completions events.");
    }
    for (const choice of value.choices) {
      if (!choice || typeof choice !== "object") continue;
      if ((choice.index ?? 0) !== 0) continue;
      const delta = choice.delta && typeof choice.delta === "object" ? choice.delta : {};
      let pieces = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
      if (this.reason) {
        // After the finish only trailers belong (usage, a session, an empty delta). A call or more of one there is
        // refused before it touches the calls, so it can't run, and not retried: the reply was malformed.
        if (pieces.some(callPiece)) throw new GatewayError("The gateway sent a tool call after finishing.");
        pieces = [];
      }
      for (let position = 0; position < pieces.length; position++) {
        const piece = pieces[position];
        if (!piece || typeof piece !== "object") { this.damaged = true; continue; }
        // pieceFlags' rules, as the whole-reply path applies them. The call is still rebuilt as before.
        const flags = pieceFlags(piece);
        if (flags.damaged) this.damaged = true;
        const rawIndex = Number.isInteger(piece.index) ? piece.index : position;
        let index = this.indexMap.get(rawIndex) ?? rawIndex;
        const id = callId(piece);
        if (id && this.calls.get(index)?.id && this.calls.get(index)?.id !== id) {
          this.damaged = true; // two ids for one index: told apart as before, but no MCP step runs from this reply
          if (!Number.isInteger(piece.index) || typeof piece.function?.name === "string") {
            index = Math.max(...this.calls.keys()) + 1; // a new call, not more of the one at this index
            this.indexMap.set(rawIndex, index);
          }
        }
        const entry = this.calls.get(index) ?? { id: "", name: "", arguments: "", head: "", argsSeen: false };
        entry.id ||= callId(piece);
        entry.extra ??= callExtra(piece);
        const fn = piece.function && typeof piece.function === "object" ? piece.function : {};
        if (typeof fn.name === "string") entry.name += fn.name;
        if (fn.arguments != null) entry.argsSeen = true;
        if (flags.nonText) entry.nonText = true; // sticky: MCP wrappers refuse it
        if (typeof fn.arguments === "string") {
          entry.arguments += fn.arguments;
          if (entry.head.length < PATH_LOOK_CHARS) entry.head += fn.arguments.slice(0, PATH_LOOK_CHARS - entry.head.length);
        } else if (fn.arguments && typeof fn.arguments === "object") {
          entry.arguments = JSON.stringify(fn.arguments);
          entry.head = entry.arguments.slice(0, PATH_LOOK_CHARS);
        }
        this.calls.set(index, entry);
      }
      if (pieces.length) {
        this.onCalls([...this.calls.entries()].map(([index, call]) => ({ name: call.name, chars: call.arguments.length, path: this._pathOf(index, call) })));
      }
      for (const text of [delta.content, delta.refusal]) {
        if (typeof text === "string" && text) {
          if (this.reason) throw new GatewayError("The gateway sent text after finishing.");
          this.text += text;
          this.emit(text);
        }
      }
      if (typeof choice.finish_reason === "string" && choice.finish_reason) {
        let finish = choice.finish_reason;
        if (finish === "tool_calls" || finish === "function_call") {
          if (!this.calls.size) throw new GatewayError("The model sent a tool call Solder couldn't read.");
          finish = "stop";
        }
        if (this.reason && this.reason !== finish) throw new GatewayError("The gateway gave two different finish reasons.");
        this.reason = finish;
      }
    }
    return false;
  }

  /**
   * The file a call being written is about, for "Writing …": looked for near its start only (a call can be
   * megabytes, and arrive in thousands of pieces), before any "content" (whose text may hold a "path" of its own),
   * and kept once found. Only once the call's name is done (some of its arguments have come) and is a file tool's:
   * an MCP wrapper's arguments are the server's business, not a path to show. @param {number} index @param {any} call
   */
  _pathOf(index, call) {
    if (this.paths.has(index)) return /** @type {string} */ (this.paths.get(index));
    if (!call.argsSeen || !FILE_TOOLS.has(call.name.trim())) return "";
    const head = typeof call.head === "string" ? call.head : call.arguments.slice(0, PATH_LOOK_CHARS);
    const found = /"(?:path|to)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(head);
    const content = head.indexOf('"content"');
    if (!found || (content !== -1 && content < found.index)) {
      if (head.length >= PATH_LOOK_CHARS || (content !== -1 && (!found || content < found.index))) this.paths.set(index, "");
      return "";
    }
    const path = found[1].replace(/\\\\/g, "\\");
    this.paths.set(index, path);
    return path;
  }

  finish() {
    const calls = [...this.calls.keys()].sort((a, b) => a - b).map((index, n) => {
      const { head: _head, argsSeen: _seen, ...call } = /** @type {any} */ (this.calls.get(index));
      // A call with no id still needs one: every tool result must answer its call by id.
      return { ...call, id: call.id || `call_${Date.now().toString(36)}_${n}`, name: call.name.trim() };
    });
    const damaged = this.damaged || calls.some((call) => !call.name) || sharedIds(calls);
    if (!this.text.trim() && !calls.length) {
      const why = this.reason === "length" ? " It ran out of room (the output limit)."
        : this.reason === "content_filter" ? " The gateway filtered it." : "";
      const error = new GatewayError("The model sent an empty reply." + why,
        { transient: this.reason !== "length" && this.reason !== "content_filter", uncertain: true });
      /** @type {any} */ (error).empty = true;
      /** @type {any} */ (error).usage = this.usage;
      throw error;
    }
    return { content: this.text, calls, finishReason: this.reason, usage: this.usage, session: this.session, ...(damaged ? { damaged } : {}) };
  }
}

/** UTF-8 server-sent events, LF / CRLF / CR, comments, multi-line data. Yields each event's data. */
class SseParser {
  /** @param {number} limit */
  constructor(limit) {
    this.limit = limit;
    this.decoder = new TextDecoder("utf-8", { fatal: true });
    this.buffer = "";
    /** @type {string[]} */
    this.data = [];
    this.size = 0;
    /** The last chunk ended in a CR: an LF starting the next one is the rest of that CRLF. */
    this.afterCr = false;
  }

  /** The stream ended: flush any trailing complete event (or unterminated final `data: [DONE]` marker). */
  end() {
    if (this.buffer.trim() === "data: [DONE]") {
      this.data.push("[DONE]");
      this.buffer = "";
    }
    if (!this.data.length) return [];
    const out = [this.data.join("\n")];
    this.data = [];
    this.size = 0;
    return out;
  }

  /** @param {Buffer} chunk @returns {string[]} */
  push(chunk) {
    let text;
    try { text = this.decoder.decode(chunk, { stream: true }); } catch {
      throw new GatewayError("The gateway's stream wasn't valid UTF-8.");
    }
    // The CR's partner is looked for in the first characters to arrive: a chunk that decodes to none (part of a
    // character) leaves it waiting; any other, LF or not, settles it.
    if (this.afterCr && text) {
      this.afterCr = false;
      if (text.startsWith("\n")) text = text.slice(1);
    }
    this.buffer += text;
    /** @type {string[]} */
    const events = [];
    for (;;) {
      const match = /\r\n|\r|\n/.exec(this.buffer);
      if (!match) break;
      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      // A CR at the very end is a line end now (no waiting, so a bare-CR stream isn't held up a chunk);
      // if the next chunk starts with LF, that LF was its other half.
      if (match[0] === "\r" && !this.buffer) this.afterCr = true;
      if (!line) {
        if (this.data.length) events.push(this.data.join("\n"));
        this.data = [];
        this.size = 0;
        continue;
      }
      this.size += Buffer.byteLength(line) + 1;
      if (this.size > this.limit) throw new GatewayError("One of the gateway's stream events was too large.");
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") this.data.push(value);
    }
    if (Buffer.byteLength(this.buffer) + this.size > this.limit) {
      throw new GatewayError("One of the gateway's stream events was too large.");
    }
    return events;
  }
}

/** @param {string} value @param {string} label */
function checkedUrl(value, label) {
  let url;
  try { url = new URL(String(value ?? "").trim()); } catch { throw new GatewayError(`${label} isn't a valid address.`); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) {
    throw new GatewayError(`${label} must use https (http only for this PC).`);
  }
  if (url.username || url.password) throw new GatewayError(`${label} mustn't hold a user name or password.`);
  return url.toString();
}

/** @param {string} text */
function parseJson(text) {
  let value;
  try { value = JSON.parse(text); } catch { throw new GatewayError("The gateway sent something that wasn't JSON."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new GatewayError("The gateway sent something that wasn't a JSON object.");
  return value;
}

/** @param {unknown} raw @returns {number | null} */
function retryAfterMs(raw) {
  const text = String(Array.isArray(raw) ? raw[0] : raw ?? "").trim();
  if (!text || text.length > 128) return null;
  const seconds = Number(text);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const when = Date.parse(text);
  return Number.isNaN(when) ? null : Math.max(0, when - Date.now());
}

/** @param {import("node:http").IncomingMessage} res @param {number} limit @returns {Promise<string>} */
function collect(res, limit) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const parts = [];
    let size = 0;
    res.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) { res.destroy(); reject(new GatewayError("The gateway's answer was too large.")); return; }
      parts.push(chunk);
    });
    res.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    res.on("error", reject);
  });
}

/** A 429's words that mean the allowance is gone, not a moment's rush. */
const USED_UP_WORDS = /\b(credit limit|quota)\b/i;

/**
 * What a used-up message says about the allowance: "N/N credits used" and "reset … in 3h 12m".
 * @param {string} text @returns {{ limit?: number, resetSeconds?: number }}
 */
function toldAllowance(text) {
  /** @type {{ limit?: number, resetSeconds?: number }} */
  const told = {};
  const used = /(\d[\d,]*)\s*\/\s*(\d[\d,]*)\s*credits?\b/i.exec(text);
  if (used) { const limit = Number(used[2].replace(/,/g, "")); if (limit > 0) told.limit = limit; }
  const reset = /\breset[^.]*?\bin\s+(?:(\d+)\s*h(?:ours?|rs?)?\b)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?\b)?/i.exec(text);
  if (reset && (reset[1] || reset[2])) told.resetSeconds = (Number(reset[1] || 0) * 60 + Number(reset[2] || 0)) * 60;
  return told;
}

/** The time of day `seconds` from now, as "4:12 PM". @param {number} seconds */
function clock(seconds) {
  return new Date(Date.now() + seconds * 1000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

/** @param {number} seconds */
function spoken(seconds) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  return minutes < 90 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : `${Math.round(minutes / 60)} hours`;
}

/**
 * A wait that Stop ends early (at once if Stop came before it began); its listener goes when the wait ends either way.
 * @param {number} ms @param {AbortSignal} [signal]
 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Cancelled()); return; }
    const onAbort = () => { clearTimeout(timer); reject(new Cancelled()); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(undefined); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

module.exports = { sessionOf, sessionId, GatewayClient, GatewayError, Cancelled, credits, allowanceOf, SseParser, ChatStream, NATIVE_MAX_TOKENS, TOOL_QUIET_MS };
