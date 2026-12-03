// The transport-neutral server: Connect services called with a path,
// headers and a body, answered with a status, headers and a body. The port
// server (server.ts) runs every call through it, and code that carries calls
// some other way (a WebSocket, a stream from a server the service worker is
// attached to) can run the same services, with the same request gates,
// interceptors, callerKey and limits.

import {
  Code,
  ConnectError,
  createConnectRouter,
  createContextValues,
  type ConnectRouter,
  type ConnectRouterOptions,
  type ContextValues,
} from "@connectrpc/connect";
import type { UniversalHandler } from "@connectrpc/connect/protocol";
import { callerKey, type Caller } from "./caller.js";

/**
 * Options for createCallHandler: the services and Connect's router options,
 * as serveServiceWorker takes them (interceptors, requestGate, readMaxBytes,
 * ...). Only the Connect protocol is served; gRPC and gRPC-web are off.
 */
export interface CallHandlerOptions extends Omit<ConnectRouterOptions, "grpc" | "grpcWeb" | "connect"> {
  /** Registers the services, as with any Connect router: `(router) => router.service(MyService, impl)`. */
  routes: (router: ConnectRouter) => void;
  /**
   * Scheme and host of the request URL the services see (`ctx.url`), before
   * the path. Default `chrome-extension://<this extension's id>`, or
   * `chrome-extension://service-worker` outside an extension.
   */
  baseUrl?: string;
}

/** One call for a CallHandler. */
export interface CallRequest {
  /** `/<package.Service>/<Method>`, as in a Connect URL. */
  path: string;
  /** Request headers: Content-Type, Connect-Timeout-Ms, metadata. Default none. */
  header?: HeadersInit;
  /**
   * The request body as Connect sends it over HTTP: the message for a unary
   * method, the enveloped message for a server-streaming one. All of it at
   * once, or its pieces in order.
   */
  body: Uint8Array | AsyncIterable<Uint8Array>;
  /** Who called; service code reads it with `ctx.values.get(callerKey)`. */
  caller: Caller;
  /** Cancels the call: the method's `ctx.signal` aborts. */
  signal?: AbortSignal;
  /**
   * Context values to start from, for values of your own besides callerKey
   * (which is set on them). Default: new ones.
   */
  contextValues?: ContextValues;
}

/**
 * A call's response, as Connect answers over HTTP: status, headers, then the
 * body. Errors thrown by service code are part of it (a non-200 status with
 * a JSON error body for unary methods, an end-of-stream error for streams).
 */
export interface CallResponse {
  /** HTTP status: 200, or the error's for a failed unary call. */
  status: number;
  /** Response headers; for unary methods also the trailers, as `trailer-<name>`. */
  header: Headers;
  /**
   * The body in pieces. Read it to the end; leaving the loop early cancels
   * the method, as a caller that goes away does.
   */
  body: AsyncIterable<Uint8Array>;
  /**
   * HTTP trailers, complete once the body has been read. The Connect protocol
   * sends none (its trailers are in the header or the body), so it is
   * usually empty; pass it on anyway.
   */
  trailer: Headers;
}

/** Connect services that take calls from any carrier. Made by createCallHandler. */
export interface CallHandler {
  /**
   * Runs one call. It rejects with a ConnectError only for what Connect
   * itself can't answer: a path no service serves (`unimplemented`), a request
   * body bigger than `readMaxBytes` (`resource_exhausted`), invalid headers
   * (`invalid_argument`). Everything else comes back in the response.
   */
  handle(request: CallRequest): Promise<CallResponse>;
  /** Whether a path such as `/pkg.Service/Method` is served. */
  has(path: string): boolean;
  /** Full names of the services served (`pkg.Service`), in the order they were registered. */
  readonly services: readonly string[];
  /** Largest request message, from the `readMaxBytes` option (default ~4 GiB). */
  readonly readMaxBytes: number;
}

/**
 * Serves Connect services to calls that arrive some other way than a
 * `chrome.runtime` port: a WebSocket, a server the service worker keeps a
 * stream open to, a test. It takes the same routes and options as
 * serveServiceWorker, which runs its own port calls through one:
 *
 *     const handler = createCallHandler({ routes, requestGate });
 *     const res = await handler.handle({
 *       path: "/tabs.v1.TabService/GetTitle",
 *       header: { "content-type": "application/proto" },
 *       body: requestBytes,
 *       caller: { external: true, origin: "http://127.0.0.1:8080", sender: {} },
 *       signal,
 *     });
 *     for await (const chunk of res.body) send(chunk);
 */
export function createCallHandler(options: CallHandlerOptions): CallHandler {
  const { routes, baseUrl, ...routerOptions } = options;
  if (typeof routes !== "function") {
    throw new TypeError("@wargasipil/connectrpc-service-worker: routes must be a function");
  }
  const router = createConnectRouter({ ...routerOptions, connect: true, grpc: false, grpcWeb: false });
  routes(router);
  const handlers = new Map<string, UniversalHandler>();
  const services: string[] = [];
  for (const handler of router.handlers) {
    handlers.set(handler.requestPath, handler);
    if (!services.includes(handler.service.typeName)) services.push(handler.service.typeName);
  }
  const url = baseUrl ?? defaultBaseUrl();
  const readMaxBytes = routerOptions.readMaxBytes ?? maxBytes;

  return {
    services,
    readMaxBytes,
    has: (path) => handlers.has(path),
    async handle(req) {
      const handler = handlers.get(req.path);
      if (handler === undefined) throw notServed(req.path);
      let header: Headers;
      try {
        header = new Headers(req.header);
      } catch {
        throw new ConnectError("invalid request header", Code.InvalidArgument);
      }
      const res = await handler({
        httpVersion: "2.0",
        method: "POST",
        url: url + req.path,
        header,
        body: requestBody(req.body, readMaxBytes),
        signal: req.signal ?? new AbortController().signal,
        contextValues: (req.contextValues ?? createContextValues()).set(callerKey, req.caller),
      });
      return {
        status: res.status,
        header: res.header ?? new Headers(),
        body: res.body ?? noBody(),
        trailer: res.trailer ?? new Headers(),
      };
    },
  };
}

/** Largest request when readMaxBytes is not set: Connect's own default. */
const maxBytes = 0xffffffff;

/** The error for a path no service serves; the port server sends the same. */
export function notServed(path: string): ConnectError {
  return new ConnectError(`${path} is not served by this service worker`, Code.Unimplemented);
}

/** The error for a request bigger than readMaxBytes; the port server sends the same. */
export function tooLarge(readMaxBytes: number): ConnectError {
  return new ConnectError(`request is larger than readMaxBytes (${readMaxBytes})`, Code.ResourceExhausted);
}

/**
 * The body as Connect reads it, stopped with tooLarge once it passes
 * readMaxBytes. A request holds one message, plus its 5-byte envelope for a
 * streaming method.
 */
function requestBody(body: Uint8Array | AsyncIterable<Uint8Array>, readMaxBytes: number): AsyncIterable<Uint8Array> {
  if (body instanceof Uint8Array) {
    if (body.byteLength > readMaxBytes + 5) throw tooLarge(readMaxBytes);
    return (async function* () {
      yield body;
    })();
  }
  if (body === null || typeof body !== "object" || !(Symbol.asyncIterator in body)) {
    throw new ConnectError("request body must be a Uint8Array or an async iterable of them", Code.InvalidArgument);
  }
  return (async function* () {
    let n = 0;
    for await (const chunk of body) {
      n += chunk.byteLength;
      if (n > readMaxBytes + 5) throw tooLarge(readMaxBytes);
      yield chunk;
    }
  })();
}

async function* noBody(): AsyncGenerator<Uint8Array> {}

function defaultBaseUrl(): string {
  const id = (globalThis as { chrome?: { runtime?: { id?: string } } }).chrome?.runtime?.id;
  return `chrome-extension://${id ?? "service-worker"}`;
}
