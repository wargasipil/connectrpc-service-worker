import type {
  BinaryReadOptions,
  BinaryWriteOptions,
  DescMessage,
  DescMethodStreaming,
  JsonReadOptions,
  JsonWriteOptions,
  MessageInitShape,
} from "@bufbuild/protobuf";
import { Code, ConnectError, type ContextValues, type Interceptor, type StreamResponse, type Transport } from "@connectrpc/connect";
import {
  getAbortSignalReason,
  type UniversalClientFn,
  type UniversalClientRequest,
  type UniversalClientResponse,
} from "@connectrpc/connect/protocol";
import { codeFromString, createTransport } from "@connectrpc/connect/protocol-connect";
import { globalRuntime, usesStructuredClone, type ClientRuntime, type Port } from "./runtime.js";
import {
  checkNumberOption,
  chunks,
  decodePayload,
  defaultMaxChunkBytes,
  defaultPortName,
  encodePayload,
  headersToList,
  listToHeaders,
  parseServerMessage,
  protocolVersion,
  rawPayloads,
  type ClientMessage,
  type PayloadEncoding,
} from "./wire.js";

/** Options for createServiceWorkerTransport. All are optional. */
export interface ServiceWorkerTransportOptions {
  /**
   * The extension to call. Leave it out inside the extension itself (popup,
   * side panel, options page, content scripts). A web page must set it, and
   * must be listed in the extension's `externally_connectable`.
   */
  extensionId?: string;
  /** Port name; must match serveServiceWorker's. Default "connectrpc-service-worker". */
  portName?: string;
  /** Protobuf binary (true, the default) or JSON (false) for messages. */
  useBinaryFormat?: boolean;
  /** Interceptors that run on every call, as with any Connect transport. */
  interceptors?: Interceptor[];
  /** Options for the JSON format. */
  jsonOptions?: Partial<JsonReadOptions & JsonWriteOptions>;
  /** Options for the binary format. */
  binaryOptions?: Partial<BinaryReadOptions & BinaryWriteOptions>;
  /** Timeout for calls that don't set one. Default: none. */
  defaultTimeoutMs?: number;
  /** Largest response message accepted. Default ~4 GiB. */
  readMaxBytes?: number;
  /** Largest request message sent. Default ~4 GiB. */
  writeMaxBytes?: number;
  /**
   * How long to wait for the service worker to accept a call before failing
   * with `unavailable`. This covers starting a stopped service worker.
   * Default 10000. 0 waits forever.
   */
  acceptTimeoutMs?: number;
  /**
   * While a call is open, a ping is sent this often. Messages on a port keep
   * the service worker running (Chrome 114+); without them Chrome stops it
   * after about 30 s idle, ending long calls and streams. Default 20000. 0 sends none.
   */
  keepAliveIntervalMs?: number;
  /** Largest piece of a body per message, before base64. Default 1 MiB. */
  maxChunkBytes?: number;
  /** How bytes are put into messages. Default "auto"; see PayloadEncoding. */
  payloadEncoding?: PayloadEncoding;
  /** chrome.runtime to use. Default: the global one. For tests and wrappers. */
  runtime?: ClientRuntime;
}

const defaultAcceptTimeoutMs = 10_000;
const defaultKeepAliveIntervalMs = 20_000;
const maxBytes = 0xffffffff;

interface CallSettings {
  extensionId: string | undefined;
  portName: string;
  acceptTimeoutMs: number;
  keepAliveIntervalMs: number;
  maxChunkBytes: number;
  payloadEncoding: PayloadEncoding;
  runtime: ClientRuntime | undefined;
}

/**
 * Creates a Connect transport that calls services served by
 * serveServiceWorker in an extension's service worker, over a
 * `chrome.runtime` port. Use it like any other transport:
 *
 *     const transport = createServiceWorkerTransport();
 *     const client = createClient(MyService, transport);
 *
 * Unary and server-streaming methods are supported. Client-streaming and
 * bidirectional methods fail with `unimplemented`.
 *
 * Creating the transport never throws for a missing extension; calls fail
 * with `unavailable` instead, so a web page can create it unconditionally.
 */
export function createServiceWorkerTransport(options: ServiceWorkerTransportOptions = {}): Transport {
  const portName = options.portName ?? defaultPortName;
  if (typeof portName !== "string" || portName === "") {
    throw new TypeError("@wargasipil/connectrpc-service-worker: portName must be a non-empty string");
  }
  const payloadEncoding = options.payloadEncoding ?? "auto";
  if (!["auto", "base64", "raw"].includes(payloadEncoding)) {
    throw new TypeError(`@wargasipil/connectrpc-service-worker: unknown payloadEncoding ${String(payloadEncoding)}`);
  }
  const settings: CallSettings = {
    extensionId: options.extensionId,
    portName,
    acceptTimeoutMs: checkNumberOption("acceptTimeoutMs", options.acceptTimeoutMs, defaultAcceptTimeoutMs, 0),
    keepAliveIntervalMs: checkNumberOption("keepAliveIntervalMs", options.keepAliveIntervalMs, defaultKeepAliveIntervalMs, 0),
    maxChunkBytes: checkNumberOption("maxChunkBytes", options.maxChunkBytes, defaultMaxChunkBytes, 1),
    payloadEncoding,
    runtime: options.runtime,
  };
  const inner = createTransport({
    httpClient: createPortClient(settings),
    // Only the path reaches the service worker; the host is never used.
    baseUrl: "chrome-extension://service-worker",
    useBinaryFormat: options.useBinaryFormat ?? true,
    interceptors: options.interceptors ?? [],
    jsonOptions: options.jsonOptions,
    binaryOptions: options.binaryOptions,
    acceptCompression: [],
    sendCompression: null,
    compressMinBytes: Number.MAX_SAFE_INTEGER,
    readMaxBytes: options.readMaxBytes ?? maxBytes,
    writeMaxBytes: options.writeMaxBytes ?? maxBytes,
    defaultTimeoutMs: options.defaultTimeoutMs,
    useHttpGet: false,
  });
  return {
    unary: inner.unary,
    stream<I extends DescMessage, O extends DescMessage>(
      method: DescMethodStreaming<I, O>,
      signal: AbortSignal | undefined,
      timeoutMs: number | undefined,
      header: HeadersInit | undefined,
      input: AsyncIterable<MessageInitShape<I>>,
      contextValues?: ContextValues,
    ): Promise<StreamResponse<I, O>> {
      if (method.methodKind !== "server_streaming") {
        return Promise.reject(
          new ConnectError(
            `${method.parent.typeName}.${method.name} is ${method.methodKind.replace("_", "-")}; ` +
              "only unary and server-streaming methods can be called over a service worker port",
            Code.Unimplemented,
          ),
        );
      }
      return inner.stream(method, signal, timeoutMs, header, input, contextValues);
    },
  };
}

/** The HTTP client Connect's transport sends requests through: one port per call. */
function createPortClient(s: CallSettings): UniversalClientFn {
  return async (req) => {
    const signal = req.signal ?? new AbortController().signal;
    if (signal.aborted) throw getAbortSignalReason(signal);
    const runtime = s.runtime ?? globalRuntime();
    if (typeof runtime?.connect !== "function") {
      throw new ConnectError(
        "chrome.runtime.connect is not available here. On a web page, check that the extension is installed " +
          "and that this site is listed in its externally_connectable",
        Code.Unavailable,
      );
    }
    let port: Port;
    try {
      port =
        s.extensionId === undefined
          ? runtime.connect({ name: s.portName })
          : runtime.connect(s.extensionId, { name: s.portName });
    } catch (e) {
      throw new ConnectError(`cannot reach the service worker: ${errorMessage(e)}`, Code.Unavailable, undefined, undefined, e);
    }
    const raw = rawPayloads(s.payloadEncoding, usesStructuredClone(runtime));
    return new PortCall(port, runtime, s, raw, signal).run(req);
  };
}

/** One call, from opening the port to the end of the response. */
class PortCall {
  // open: waiting for the head. streaming: reading the body. done: finished or failed.
  private state: "open" | "streaming" | "done" = "open";
  private accepted = false;
  private readonly head: Promise<UniversalClientResponse>;
  private resolveHead!: (res: UniversalClientResponse) => void;
  private rejectHead!: (reason: unknown) => void;
  private readonly queue: Uint8Array[] = [];
  private readonly trailer = new Headers();
  private ended = false;
  private failed = false;
  private failure: unknown;
  private wake: (() => void) | undefined;
  private acceptTimer: ReturnType<typeof setTimeout> | undefined;
  private keepAliveTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly port: Port,
    private readonly runtime: ClientRuntime,
    private readonly s: CallSettings,
    private readonly raw: boolean,
    private readonly signal: AbortSignal,
  ) {
    this.head = new Promise((resolve, reject) => {
      this.resolveHead = resolve;
      this.rejectHead = reject;
    });
    // run() hands the promise to Connect; this only stops an early failure
    // from being reported as unhandled before then.
    this.head.catch(() => {});
    port.onMessage.addListener(this.onMessage);
    port.onDisconnect.addListener(this.onDisconnect);
    signal.addEventListener("abort", this.onAbort);
    if (s.acceptTimeoutMs > 0) this.acceptTimer = setTimeout(this.onAcceptTimeout, s.acceptTimeoutMs);
    if (s.keepAliveIntervalMs > 0) this.keepAliveTimer = setInterval(this.onKeepAlive, s.keepAliveIntervalMs);
  }

  async run(req: UniversalClientRequest): Promise<UniversalClientResponse> {
    this.send({ t: "call", v: protocolVersion, path: new URL(req.url).pathname, header: headersToList(req.header) });
    try {
      if (req.body) {
        for await (const chunk of req.body) {
          for (const piece of chunks(chunk, this.s.maxChunkBytes)) {
            if (this.state === "done") break;
            this.send({ t: "data", d: encodePayload(piece, this.raw) });
          }
          if (this.state === "done") break;
        }
      }
      this.send({ t: "close" });
    } catch (e) {
      this.fail(ConnectError.from(e, Code.Internal));
    }
    return this.head;
  }

  private send(m: ClientMessage): void {
    if (this.state === "done") return;
    try {
      this.port.postMessage(m);
    } catch (e) {
      this.fail(new ConnectError(`the service worker port is closed: ${errorMessage(e)}`, Code.Unavailable));
    }
  }

  private readonly onMessage = (message: unknown): void => {
    if (this.state === "done") return;
    const m = parseServerMessage(message);
    if (m === undefined) return this.protocolError("malformed message");
    switch (m.t) {
      case "accept":
        if (m.v !== protocolVersion) return this.protocolError(`service worker speaks version ${m.v}, not ${protocolVersion}`);
        this.accepted = true;
        clearTimeout(this.acceptTimer);
        return;
      case "head": {
        if (this.state !== "open") return this.protocolError("second head");
        let header: Headers;
        try {
          header = listToHeaders(m.header);
        } catch {
          return this.protocolError("invalid response header");
        }
        this.accepted = true;
        clearTimeout(this.acceptTimer);
        this.state = "streaming";
        this.resolveHead({ status: m.status, header, body: this.body(), trailer: this.trailer });
        return;
      }
      case "data": {
        if (this.state !== "streaming") return this.protocolError("data before head");
        let bytes: Uint8Array;
        try {
          bytes = decodePayload(m.d);
        } catch {
          return this.protocolError("invalid payload");
        }
        this.queue.push(bytes);
        this.notify();
        return;
      }
      case "end":
        if (this.state !== "streaming") return this.protocolError("end before head");
        try {
          for (const [name, value] of m.trailer) this.trailer.append(name, value);
        } catch {
          return this.protocolError("invalid trailer");
        }
        this.ended = true;
        this.finish();
        this.notify();
        return;
      case "error":
        this.fail(new ConnectError(m.message, codeFromString(m.code) ?? Code.Unknown));
        return;
    }
  };

  private readonly onDisconnect = (): void => {
    // Reading lastError also keeps Chrome from logging it as unchecked.
    const reason = this.runtime.lastError?.message;
    if (this.state === "done") return;
    const detail = reason ? `: ${reason}` : "";
    this.fail(
      new ConnectError(
        this.accepted
          ? `the service worker closed the call${detail}`
          : `no service worker answered on port "${this.s.portName}"${detail}`,
        Code.Unavailable,
      ),
    );
  };

  private readonly onAbort = (): void => {
    this.fail(getAbortSignalReason(this.signal));
  };

  private readonly onAcceptTimeout = (): void => {
    if (this.accepted) return;
    this.fail(
      new ConnectError(
        `the service worker did not accept the call within ${this.s.acceptTimeoutMs} ms; ` +
          `is serveServiceWorker() called at the top level of the service worker, with port name "${this.s.portName}"?`,
        Code.Unavailable,
      ),
    );
  };

  private readonly onKeepAlive = (): void => {
    this.send({ t: "ping" });
  };

  private protocolError(what: string): void {
    this.fail(new ConnectError(`protocol error from the service worker: ${what}`, Code.Internal));
  }

  private async *body(): AsyncGenerator<Uint8Array> {
    // When the reader stops early, Connect (2.3+) aborts the request signal,
    // and onAbort cancels the call, so the service worker stops too.
    for (;;) {
      const next = this.queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.failed) throw this.failure;
      if (this.ended) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  /** The response ended: release everything. Queued data can still be read. */
  private finish(): void {
    this.state = "done";
    this.cleanup();
  }

  private fail(reason: unknown): void {
    if (this.state === "done") return;
    this.state = "done";
    this.failed = true;
    this.failure = reason;
    this.cleanup();
    this.rejectHead(reason);
    this.notify();
  }

  private cleanup(): void {
    clearTimeout(this.acceptTimer);
    clearInterval(this.keepAliveTimer);
    this.signal.removeEventListener("abort", this.onAbort);
    try {
      this.port.disconnect();
    } catch {
      // Already disconnected.
    }
  }
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
