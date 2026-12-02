import {
  Code,
  ConnectError,
  createConnectRouter,
  createContextValues,
  type ConnectRouter,
  type ConnectRouterOptions,
} from "@connectrpc/connect";
import type { UniversalHandler } from "@connectrpc/connect/protocol";
import { codeToString } from "@connectrpc/connect/protocol-connect";
import { callerKey, type Caller } from "./caller.js";
import { globalRuntime, usesStructuredClone, type Port, type Sender, type ServerRuntime } from "./runtime.js";
import {
  checkNumberOption,
  chunks,
  decodePayload,
  defaultMaxChunkBytes,
  defaultPortName,
  encodePayload,
  headersToList,
  listToHeaders,
  parseClientMessage,
  protocolVersion,
  rawPayloads,
  type PayloadEncoding,
  type ServerMessage,
} from "./wire.js";

/** Options for serveServiceWorker. Router options (interceptors, requestGate, ...) are passed on to Connect. */
export interface ServeServiceWorkerOptions extends Omit<ConnectRouterOptions, "grpc" | "grpcWeb" | "connect"> {
  /** Registers the services, as with any Connect router: `(router) => router.service(MyService, impl)`. */
  routes: (router: ConnectRouter) => void;
  /** Port name; must match the transport's. Default "connectrpc-service-worker". */
  portName?: string;
  /**
   * Who may call from outside the extension (web pages in
   * `externally_connectable`, other extensions): a list of exact origins such
   * as "https://app.example.com" or "chrome-extension://<id>", or a function
   * that decides per call. Default: nobody. This extension's own pages and
   * content scripts are always allowed.
   */
  allowOrigins?: readonly string[] | ((origin: string, sender: Sender) => boolean);
  /** Largest piece of a body per message, before base64. Default 1 MiB. */
  maxChunkBytes?: number;
  /** How bytes are put into messages. Default "auto"; see PayloadEncoding. */
  payloadEncoding?: PayloadEncoding;
  /** chrome.runtime to listen on. Default: the global one. For tests. */
  runtime?: ServerRuntime;
}

/** A running serveServiceWorker. */
export interface ServiceWorkerServer {
  /** Stops taking calls, and ends the calls in flight with `unavailable`. */
  close(): void;
}

interface ServerSettings {
  url: string;
  maxChunkBytes: number;
  raw: boolean;
  readMaxBytes: number;
}

/**
 * Serves Connect services from an extension's service worker to callers
 * using createServiceWorkerTransport:
 *
 *     serveServiceWorker({
 *       routes: (router) => router.service(MyService, impl),
 *     });
 *
 * Call it at the top level of the service worker script, not after an
 * await: Chrome only delivers the connection that woke a stopped service
 * worker to listeners added while the script first runs.
 */
export function serveServiceWorker(options: ServeServiceWorkerOptions): ServiceWorkerServer {
  const {
    routes,
    portName = defaultPortName,
    allowOrigins = [],
    maxChunkBytes,
    payloadEncoding = "auto",
    runtime: givenRuntime,
    ...routerOptions
  } = options;
  const runtime = givenRuntime ?? (globalRuntime() as ServerRuntime | undefined);
  if (typeof runtime?.onConnect?.addListener !== "function") {
    throw new Error(
      "@wargasipil/connectrpc-service-worker: chrome.runtime.onConnect is not available; call serveServiceWorker in the extension's service worker",
    );
  }
  if (typeof portName !== "string" || portName === "") {
    throw new TypeError("@wargasipil/connectrpc-service-worker: portName must be a non-empty string");
  }
  if (!["auto", "base64", "raw"].includes(payloadEncoding)) {
    throw new TypeError(`@wargasipil/connectrpc-service-worker: unknown payloadEncoding ${String(payloadEncoding)}`);
  }
  if (typeof allowOrigins !== "function" && !Array.isArray(allowOrigins)) {
    throw new TypeError("@wargasipil/connectrpc-service-worker: allowOrigins must be an array of origins or a function");
  }
  const router = createConnectRouter({ ...routerOptions, connect: true, grpc: false, grpcWeb: false });
  routes(router);
  const handlers = new Map<string, UniversalHandler>();
  for (const handler of router.handlers) handlers.set(handler.requestPath, handler);
  const settings: ServerSettings = {
    url: `chrome-extension://${runtime.id ?? "service-worker"}`,
    maxChunkBytes: checkNumberOption("maxChunkBytes", maxChunkBytes, defaultMaxChunkBytes, 1),
    raw: rawPayloads(payloadEncoding, usesStructuredClone(runtime)),
    readMaxBytes: routerOptions.readMaxBytes ?? 0xffffffff,
  };

  const calls = new Set<ServerCall>();
  let closed = false;
  const accept = (port: Port, external: boolean): void => {
    // Other ports belong to other code in the extension.
    if (closed || port.name !== portName) return;
    const sender: Sender = port.sender ?? {};
    const origin = senderOrigin(sender);
    if (external && !isAllowed(allowOrigins, origin, sender)) {
      refuse(port, Code.PermissionDenied, `${origin ?? "this caller"} is not allowed to call this extension`);
      return;
    }
    const call = new ServerCall(port, { external, origin, sender }, handlers, settings, () => calls.delete(call));
    calls.add(call);
  };
  const onConnect = (port: Port): void => accept(port, false);
  const onConnectExternal = (port: Port): void => accept(port, true);
  runtime.onConnect.addListener(onConnect);
  runtime.onConnectExternal?.addListener(onConnectExternal);

  return {
    close() {
      if (closed) return;
      closed = true;
      runtime.onConnect.removeListener(onConnect);
      runtime.onConnectExternal?.removeListener(onConnectExternal);
      for (const call of [...calls]) call.fail(Code.Unavailable, "the service worker stopped serving");
    },
  };
}

/** One call on the service worker's side. */
class ServerCall {
  // waiting: no "call" message yet. running: the handler has it. done: over.
  private state: "waiting" | "running" | "done" = "waiting";
  private readonly abort = new AbortController();
  private readonly requestQueue: Uint8Array[] = [];
  private requestBytes = 0;
  private requestClosed = false;
  private wake: (() => void) | undefined;

  constructor(
    private readonly port: Port,
    private readonly caller: Caller,
    private readonly handlers: Map<string, UniversalHandler>,
    private readonly s: ServerSettings,
    private readonly onDone: () => void,
  ) {
    port.onMessage.addListener(this.onMessage);
    port.onDisconnect.addListener(this.onDisconnect);
    // Tells the caller a server is listening, before the method runs.
    this.post({ t: "accept", v: protocolVersion });
  }

  private readonly onMessage = (message: unknown): void => {
    if (this.state === "done") return;
    const m = parseClientMessage(message);
    if (m === undefined) return this.fail(Code.InvalidArgument, "protocol error: malformed message");
    switch (m.t) {
      case "call":
        return this.start(m.v, m.path, m.header);
      case "data": {
        if (this.state !== "running" || this.requestClosed) return this.fail(Code.InvalidArgument, "protocol error: unexpected data");
        let bytes: Uint8Array;
        try {
          bytes = decodePayload(m.d);
        } catch {
          return this.fail(Code.InvalidArgument, "protocol error: invalid payload");
        }
        this.requestBytes += bytes.byteLength;
        // A request holds one message (plus its 5-byte envelope when streaming).
        if (this.requestBytes > this.s.readMaxBytes + 5) {
          return this.fail(Code.ResourceExhausted, `request is larger than readMaxBytes (${this.s.readMaxBytes})`);
        }
        this.requestQueue.push(bytes);
        this.notify();
        return;
      }
      case "close":
        if (this.state !== "running" || this.requestClosed) return this.fail(Code.InvalidArgument, "protocol error: unexpected close");
        this.requestClosed = true;
        this.notify();
        return;
      case "ping":
        // Its arrival is the point: it keeps the service worker running.
        return;
    }
  };

  private readonly onDisconnect = (): void => {
    if (this.state === "done") return;
    this.state = "done";
    this.abort.abort(new ConnectError("the caller went away", Code.Canceled));
    this.notify();
    this.onDone();
  };

  private start(version: number, path: string, headerList: [string, string][]): void {
    if (this.state !== "waiting") return this.fail(Code.InvalidArgument, "protocol error: second call message");
    if (version !== protocolVersion) {
      return this.fail(Code.Unimplemented, `caller speaks version ${version}; this service worker speaks version ${protocolVersion}`);
    }
    const handler = this.handlers.get(path);
    if (handler === undefined) return this.fail(Code.Unimplemented, `${path} is not served by this service worker`);
    let header: Headers;
    try {
      header = listToHeaders(headerList);
    } catch {
      return this.fail(Code.InvalidArgument, "protocol error: invalid request header");
    }
    this.state = "running";
    void this.run(handler, path, header);
  }

  private async run(handler: UniversalHandler, path: string, header: Headers): Promise<void> {
    try {
      const res = await handler({
        httpVersion: "2.0",
        method: "POST",
        url: this.s.url + path,
        header,
        body: this.requestBody(),
        signal: this.abort.signal,
        contextValues: createContextValues().set(callerKey, this.caller),
      });
      if (this.isDone()) return;
      this.post({ t: "head", status: res.status, header: headersToList(res.header) });
      if (res.body) {
        for await (const chunk of res.body) {
          for (const piece of chunks(chunk, this.s.maxChunkBytes)) {
            if (this.isDone()) return;
            this.post({ t: "data", d: encodePayload(piece, this.s.raw) });
          }
        }
      }
      if (this.isDone()) return;
      this.post({ t: "end", trailer: headersToList(res.trailer) });
      // The caller disconnects once it has the end.
      this.state = "done";
      this.onDone();
    } catch (e) {
      const err = ConnectError.from(e, Code.Internal);
      this.fail(err.code, err.rawMessage);
    }
  }

  private async *requestBody(): AsyncGenerator<Uint8Array> {
    for (;;) {
      const next = this.requestQueue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.requestClosed) return;
      if (this.abort.signal.aborted) throw this.abort.signal.reason;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  /** Ends the call with an error for the caller, and cancels the handler. */
  fail(code: Code, message: string): void {
    if (this.state === "done") return;
    this.state = "done";
    this.post({ t: "error", code: codeToString(code), message });
    this.abort.abort(new ConnectError(message, code));
    this.notify();
    this.onDone();
    try {
      this.port.disconnect();
    } catch {
      // Already disconnected.
    }
  }

  private post(m: ServerMessage): void {
    try {
      this.port.postMessage(m);
    } catch {
      // The caller is gone; onDisconnect cancels the call.
    }
  }

  // A method, so TypeScript doesn't keep a narrowed state across awaits.
  private isDone(): boolean {
    return this.state === "done";
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }
}

/** Sends an error to a caller that may not call, and closes its port. */
function refuse(port: Port, code: Code, message: string): void {
  try {
    port.postMessage({ t: "error", code: codeToString(code), message } satisfies ServerMessage);
    port.disconnect();
  } catch {
    // Already gone.
  }
}

function senderOrigin(sender: Sender): string | undefined {
  if (sender.origin) return sender.origin;
  if (sender.url) {
    try {
      return new URL(sender.url).origin;
    } catch {
      // Fall through.
    }
  }
  return sender.id ? `chrome-extension://${sender.id}` : undefined;
}

function isAllowed(allow: ServeServiceWorkerOptions["allowOrigins"], origin: string | undefined, sender: Sender): boolean {
  if (origin === undefined) return false;
  if (typeof allow === "function") {
    try {
      return allow(origin, sender) === true;
    } catch {
      return false;
    }
  }
  return (allow ?? []).includes(origin);
}
