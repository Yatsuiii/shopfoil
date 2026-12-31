const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Stream and bound a Web Request body into a Node Buffer.
 * Avoids buffering unbounded payloads in Worker memory.
 *
 * @param {Request} webRequest
 * @param {number} [maxBytes]
 * @returns {Promise<Buffer>}
 */
export async function readWebRequestBody(webRequest, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  const method = (webRequest.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || !webRequest.body) {
    return Buffer.alloc(0);
  }

  const reader = webRequest.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        const err = new Error("Request body too large");
        err.statusCode = 413;
        throw err;
      }
      chunks.push(buf);
    }
  } finally {
    reader.releaseLock();
  }

  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

/**
 * Build a minimal Node http.IncomingMessage-compatible shim around a Web Request
 * and a pre-read Buffer. Body events are lazily delivered on a microtask once
 * listeners attach so async auth checks before readRawBody() never miss data.
 *
 * @param {Request} webRequest
 * @param {Buffer} [rawBodyBuffer]
 */
export function createNodeRequest(webRequest, rawBodyBuffer = Buffer.alloc(0)) {
  const parsedUrl = new URL(webRequest.url);
  const headers = {};
  for (const [key, value] of webRequest.headers.entries()) {
    headers[key.toLowerCase()] = value;
  }
  if (!headers.host) {
    headers.host = parsedUrl.host;
  }

  const listeners = new Map();
  let bodyScheduled = false;
  let bodyEmitted = false;
  let destroyed = false;

  function emit(eventName, arg) {
    const list = listeners.get(eventName);
    if (!list || list.length === 0) {
      return;
    }
    const snapshot = [...list];
    for (const entry of snapshot) {
      if (entry.once) {
        removeListener(eventName, entry.fn);
      }
      entry.fn(arg);
    }
  }

  function removeListener(eventName, fn) {
    const list = listeners.get(eventName);
    if (!list) {
      return req;
    }
    const filtered = list.filter((entry) => entry.fn !== fn);
    if (filtered.length === 0) {
      listeners.delete(eventName);
    } else {
      listeners.set(eventName, filtered);
    }
    return req;
  }

  function scheduleBodyDelivery() {
    if (bodyScheduled || bodyEmitted || destroyed) {
      return;
    }
    bodyScheduled = true;
    queueMicrotask(() => {
      if (bodyEmitted || destroyed) {
        return;
      }
      bodyEmitted = true;
      if (rawBodyBuffer && rawBodyBuffer.length > 0) {
        emit("data", rawBodyBuffer);
      }
      if (!destroyed) {
        emit("end");
      }
    });
  }

  function addListener(eventName, fn, once = false) {
    if (typeof fn !== "function") {
      return req;
    }
    if (!listeners.has(eventName)) {
      listeners.set(eventName, []);
    }
    listeners.get(eventName).push({ fn, once });
    if (eventName === "data" || eventName === "end") {
      scheduleBodyDelivery();
    }
    return req;
  }

  const req = {
    method: (webRequest.method || "GET").toUpperCase(),
    url: `${parsedUrl.pathname}${parsedUrl.search}`,
    headers,
    httpVersion: "1.1",
    socket: { encrypted: parsedUrl.protocol === "https:" },

    on(eventName, fn) {
      return addListener(eventName, fn, false);
    },
    addListener(eventName, fn) {
      return addListener(eventName, fn, false);
    },
    once(eventName, fn) {
      return addListener(eventName, fn, true);
    },
    off(eventName, fn) {
      return removeListener(eventName, fn);
    },
    removeListener(eventName, fn) {
      return removeListener(eventName, fn);
    },
    resume() {
      scheduleBodyDelivery();
      return req;
    },
    pause() {
      return req;
    },
    destroy(err) {
      destroyed = true;
      if (err) {
        emit("error", err);
      }
      return req;
    },
    async *[Symbol.asyncIterator]() {
      if (rawBodyBuffer && rawBodyBuffer.length > 0) {
        yield rawBodyBuffer;
      }
    },
  };

  return req;
}

/**
 * Build a minimal Node http.ServerResponse-compatible shim that resolves
 * into a standard Web Response when res.end() is called.
 */
export function createNodeResponse() {
  let statusCode = 200;
  let headersSent = false;
  let writableEnded = false;
  const headersMap = new Map();
  const chunks = [];

  let resolveResponse;
  const responsePromise = new Promise((resolve) => {
    resolveResponse = resolve;
  });

  function setHeader(name, value) {
    if (typeof name !== "string" || !name.trim()) {
      return;
    }
    headersMap.set(name.toLowerCase(), { name, value });
  }

  function getHeader(name) {
    const entry = headersMap.get(String(name || "").toLowerCase());
    return entry ? entry.value : undefined;
  }

  function removeHeader(name) {
    headersMap.delete(String(name || "").toLowerCase());
  }

  function writeHead(code, statusMessageOrHeaders, maybeHeaders) {
    statusCode = Number(code) || 200;
    const headerObj =
      typeof statusMessageOrHeaders === "object" && statusMessageOrHeaders !== null
        ? statusMessageOrHeaders
        : typeof maybeHeaders === "object" && maybeHeaders !== null
          ? maybeHeaders
          : null;

    if (headerObj) {
      for (const [k, v] of Object.entries(headerObj)) {
        if (v !== undefined) {
          setHeader(k, v);
        }
      }
    }
    headersSent = true;
    return res;
  }

  function appendChunk(chunk, encoding) {
    if (chunk === undefined || chunk === null) {
      return;
    }
    if (Buffer.isBuffer(chunk)) {
      chunks.push(chunk);
    } else if (chunk instanceof Uint8Array) {
      chunks.push(Buffer.from(chunk));
    } else {
      chunks.push(Buffer.from(String(chunk), typeof encoding === "string" ? encoding : "utf8"));
    }
  }

  function write(chunk, encoding, callback) {
    if (writableEnded) {
      return false;
    }
    headersSent = true;
    appendChunk(chunk, typeof encoding === "string" ? encoding : "utf8");
    const cb = typeof encoding === "function" ? encoding : callback;
    if (typeof cb === "function") {
      cb();
    }
    return true;
  }

  function end(chunk, encoding, callback) {
    if (writableEnded) {
      return res;
    }
    if (typeof chunk === "function") {
      callback = chunk;
      chunk = undefined;
      encoding = undefined;
    } else if (typeof encoding === "function") {
      callback = encoding;
      encoding = undefined;
    }

    appendChunk(chunk, encoding);
    headersSent = true;
    writableEnded = true;

    const webHeaders = new Headers();
    for (const { name, value } of headersMap.values()) {
      if (Array.isArray(value)) {
        for (const item of value) {
          webHeaders.append(name, String(item));
        }
      } else if (value !== undefined && value !== null) {
        webHeaders.set(name, String(value));
      }
    }

    const bodyBuf = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
    const responseBody = NULL_BODY_STATUSES.has(statusCode) ? null : bodyBuf;
    const webResponse = new Response(responseBody, {
      status: statusCode,
      headers: webHeaders,
    });

    resolveResponse(webResponse);
    if (typeof callback === "function") {
      callback();
    }
    return res;
  }

  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code) {
      statusCode = Number(code) || 200;
    },
    get headersSent() {
      return headersSent;
    },
    get writableEnded() {
      return writableEnded;
    },
    setHeader,
    getHeader,
    hasHeader(name) {
      return headersMap.has(String(name || "").toLowerCase());
    },
    removeHeader,
    writeHead,
    write,
    end,
    responsePromise,
  };

  return res;
}

/**
 * Bridge a Web Request through a Node (req, res) handler into a Web Response.
 *
 * @param {Request} webRequest
 * @param {(req: any, res: any) => Promise<void> | void} handleRequest
 * @param {{ rawBodyBuffer?: Buffer, maxBodyBytes?: number }} [options]
 * @returns {Promise<Response>}
 */
export async function bridgeRequestToHandler(webRequest, handleRequest, options = {}) {
  let rawBodyBuffer = options.rawBodyBuffer;
  if (!rawBodyBuffer) {
    try {
      rawBodyBuffer = await readWebRequestBody(
        webRequest,
        options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
      );
    } catch (err) {
      const status = typeof err?.statusCode === "number" ? err.statusCode : 400;
      return new Response(JSON.stringify({ ok: false, error: err?.message || "Invalid request body" }), {
        status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
  }

  const nodeReq = createNodeRequest(webRequest, rawBodyBuffer);
  const nodeRes = createNodeResponse();

  try {
    await handleRequest(nodeReq, nodeRes);
  } catch (err) {
    if (!nodeRes.writableEnded) {
      const status = typeof err?.statusCode === "number" ? err.statusCode : 500;
      if (status >= 500) {
        console.error("[shopfoil-shim-500]", err);
      }
      nodeRes.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      nodeRes.end(
        JSON.stringify({
          ok: false,
          error: status >= 500 ? "Internal server error" : err?.message || "Request failed",
        }),
      );
    }
  }

  if (!nodeRes.writableEnded) {
    nodeRes.writeHead(500, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    nodeRes.end(JSON.stringify({ ok: false, error: "Handler finished without sending a response" }));
  }

  return nodeRes.responsePromise;
}
