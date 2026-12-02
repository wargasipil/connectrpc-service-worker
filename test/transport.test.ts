import { Code, ConnectError, createClient, type Interceptor } from "@connectrpc/connect";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ExampleService } from "../example/gen/example/v1/example_pb.js";
import {
  callerKey,
  createServiceWorkerTransport,
  defaultPortName,
  serveServiceWorker,
  type ClientRuntime,
  type ServeServiceWorkerOptions,
  type ServiceWorkerTransportOptions,
} from "../src/index.js";
import { FakeExtension, type FakeExtensionOptions, type FakePort } from "./fake-runtime.js";
import { eventually, exampleRoutes, newServerLog, sleep } from "./service.js";

interface Setup {
  ext?: FakeExtensionOptions;
  serve?: Partial<ServeServiceWorkerOptions>;
  transport?: ServiceWorkerTransportOptions;
  caller?: (ext: FakeExtension) => ClientRuntime;
}

function setup(o: Setup = {}) {
  const ext = new FakeExtension(o.ext);
  const log = newServerLog();
  const server = serveServiceWorker({ routes: exampleRoutes(log), runtime: ext.serverRuntime(), ...o.serve });
  const transport = createServiceWorkerTransport({ runtime: (o.caller ?? ((e) => e.pageRuntime()))(ext), ...o.transport });
  return { ext, log, server, client: createClient(ExampleService, transport) };
}

async function rejectsWith(p: Promise<unknown>, code: Code, message?: RegExp): Promise<ConnectError> {
  try {
    await p;
  } catch (e) {
    const err = ConnectError.from(e);
    assert.equal(Code[err.code], Code[code], `got ${Code[err.code]}: ${err.message}`);
    if (message) assert.match(err.rawMessage, message);
    return err;
  }
  assert.fail(`expected ${Code[code]}, but the call succeeded`);
}

/** Records the intervals started until restore(); `live` holds those not cleared. */
function trackIntervals(): { live: Set<unknown>; restore: () => void } {
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  const live = new Set<unknown>();
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const handle = realSet(...args);
    live.add(handle);
    return handle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle: Parameters<typeof clearInterval>[0]) => {
    live.delete(handle);
    realClear(handle);
  }) as typeof clearInterval;
  return {
    live,
    restore: () => {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    },
  };
}

async function numbers(stream: AsyncIterable<{ number: number }>): Promise<number[]> {
  const out: number[] = [];
  for await (const m of stream) out.push(m.number);
  return out;
}

describe("unary calls", () => {
  it("returns the response, with headers and trailers both ways", async () => {
    const { client, log, server } = setup();
    let header: Headers | undefined;
    let trailer: Headers | undefined;
    const res = await client.say(
      { sentence: "hello" },
      { headers: { "x-test-one": "1" }, onHeader: (h) => (header = h), onTrailer: (t) => (trailer = t) },
    );
    assert.equal(res.sentence, "hello");
    assert.deepEqual(log.headers, [{ "x-test-one": "1" }]);
    assert.equal(header?.get("x-said"), "hello");
    assert.equal(trailer?.get("x-trailer"), "done");
    server.close();
  });

  it("works with the JSON format", async () => {
    const { client, server } = setup({ transport: { useBinaryFormat: false } });
    assert.equal((await client.say({ sentence: "json" })).sentence, "json");
    server.close();
  });

  it("sends a 3 MiB message in 1 MiB pieces, and gets it back", async () => {
    const { client, ext, server } = setup();
    const data = new Uint8Array(3 * 1024 * 1024 + 17).map((_, i) => i % 251);
    const res = await client.echo({ data });
    assert.deepEqual(res.data, data);
    assert.ok(ext.count("toServer", "data") >= 4, `toServer data: ${ext.count("toServer", "data")}`);
    assert.ok(ext.count("toClient", "data") >= 4, `toClient data: ${ext.count("toClient", "data")}`);
    // JSON mode: bytes travel as base64 text.
    const first = ext.log.find((m) => (m.message as { t: string }).t === "data")?.message as { d: unknown };
    assert.equal(typeof first.d, "string");
    server.close();
  });

  it("runs client and server interceptors", async () => {
    const seen: string[] = [];
    const clientInterceptor: Interceptor = (next) => (req) => {
      req.header.set("x-test-interceptor", "client");
      return next(req);
    };
    const serverInterceptor: Interceptor = (next) => (req) => {
      seen.push(`${req.method.name} external=${req.contextValues.get(callerKey)?.external}`);
      return next(req);
    };
    const { client, log, server } = setup({
      transport: { interceptors: [clientInterceptor] },
      serve: { interceptors: [serverInterceptor] },
    });
    await client.say({ sentence: "x" });
    assert.deepEqual(log.headers, [{ "x-test-interceptor": "client" }]);
    assert.deepEqual(seen, ["Say external=false"]);
    server.close();
  });
});

describe("server streaming", () => {
  it("streams every message", async () => {
    const { client, server } = setup();
    assert.deepEqual(await numbers(client.count({ to: 5, intervalMs: 1 })), [1, 2, 3, 4, 5]);
    server.close();
  });

  it("delivers the messages before an error, then the error", async () => {
    const { client, server } = setup();
    const got: number[] = [];
    await rejectsWith(
      (async () => {
        for await (const m of client.count({ to: 5, failAt: 3 })) got.push(m.number);
      })(),
      Code.Aborted,
      /failed at 3/,
    );
    assert.deepEqual(got, [1, 2]);
    server.close();
  });

  it("stops the handler when the reader stops early", async () => {
    const { client, log, server } = setup();
    const got: number[] = [];
    for await (const m of client.count({ to: 1000, intervalMs: 5 })) {
      got.push(m.number);
      if (got.length === 2) break;
    }
    await eventually(() => log.aborted.some((a) => a.method === "count"));
    server.close();
  });
});

describe("errors", () => {
  it("passes the code, message and metadata of a service error", async () => {
    const { client, server } = setup();
    const err = await rejectsWith(client.fail({ code: "permission_denied", message: "nope" }), Code.PermissionDenied, /^nope$/);
    assert.equal(err.metadata.get("x-detail"), "from fail");
    server.close();
  });

  it("answers unimplemented for a method the service worker doesn't serve", async () => {
    const { client, server } = setup({ serve: { routes: () => {} } });
    await rejectsWith(client.say({ sentence: "x" }), Code.Unimplemented, /ExampleService\/Say is not served/);
    server.close();
  });

  for (const [name, call] of [
    ["client streaming", (c: ReturnType<typeof setup>["client"]) => c.upload((async function* () {})())],
    [
      "bidi streaming",
      async (c: ReturnType<typeof setup>["client"]) => {
        for await (const _ of c.chat((async function* () {})()));
      },
    ],
  ] as const) {
    it(`refuses ${name} without opening a port`, async () => {
      const { client, ext, server } = setup();
      await rejectsWith(call(client), Code.Unimplemented, /only unary and server-streaming/);
      assert.equal(ext.serverPorts.length, 0);
      server.close();
    });
  }

  it("fails with deadline_exceeded, and cancels the handler", async () => {
    const { client, log, server } = setup();
    await rejectsWith(client.sleep({ durationMs: 5000 }, { timeoutMs: 50 }), Code.DeadlineExceeded);
    await eventually(() => log.aborted.some((a) => a.method === "sleep"));
    server.close();
  });

  it("fails with canceled when the caller aborts, and cancels the handler", async () => {
    const { client, log, server } = setup();
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 30);
    await rejectsWith(client.sleep({ durationMs: 5000 }, { signal: abort.signal }), Code.Canceled);
    await eventually(() => log.aborted.some((a) => a.method === "sleep"));
    server.close();
  });

  it("opens no port for a call whose signal is already aborted", async () => {
    const { client, ext, server } = setup();
    const abort = new AbortController();
    abort.abort();
    await rejectsWith(client.say({ sentence: "x" }, { signal: abort.signal }), Code.Canceled);
    assert.equal(ext.serverPorts.length, 0);
    server.close();
  });

  it("fails with unavailable when Chrome stops the service worker mid-stream", async () => {
    const { client, ext, server } = setup();
    const got: number[] = [];
    await rejectsWith(
      (async () => {
        for await (const m of client.count({ to: 1000, intervalMs: 5 }, { timeoutMs: 3000 })) {
          got.push(m.number);
          if (got.length === 3) ext.stopServiceWorker();
        }
      })(),
      Code.Unavailable,
      /closed the call/,
    );
    assert.ok(got.length >= 3);
    server.close();
  });

  it("fails fast with unavailable when nothing listens", async () => {
    const ext = new FakeExtension();
    const client = createClient(ExampleService, createServiceWorkerTransport({ runtime: ext.pageRuntime() }));
    const started = Date.now();
    await rejectsWith(client.say({ sentence: "x" }, { timeoutMs: 2000 }), Code.Unavailable, /Receiving end does not exist/);
    assert.ok(Date.now() - started < 1000);
  });

  it("fails with unavailable when no server takes the port name", async () => {
    const ext = new FakeExtension();
    // Some other code in the service worker listens, for another port name.
    ext.onConnect.addListener(() => {});
    const client = createClient(ExampleService, createServiceWorkerTransport({ runtime: ext.pageRuntime(), acceptTimeoutMs: 50 }));
    await rejectsWith(client.say({ sentence: "x" }, { timeoutMs: 2000 }), Code.Unavailable, /did not accept the call within 50 ms/);
  });

  it("fails with unavailable when chrome.runtime is missing", async () => {
    const client = createClient(ExampleService, createServiceWorkerTransport());
    await rejectsWith(client.say({ sentence: "x" }), Code.Unavailable, /chrome\.runtime\.connect is not available/);
  });

  it("enforces the server's readMaxBytes", async () => {
    const { client, server } = setup({ serve: { readMaxBytes: 64 } });
    await rejectsWith(client.echo({ data: new Uint8Array(1000) }), Code.ResourceExhausted);
    server.close();
  });
});

describe("port names", () => {
  it("connects when both ends use the same custom name", async () => {
    const { client, server } = setup({ serve: { portName: "rpc" }, transport: { portName: "rpc" } });
    assert.equal((await client.say({ sentence: "x" })).sentence, "x");
    server.close();
  });

  it("ignores ports with other names, leaving them to other code", async () => {
    const { client, ext, server } = setup({ serve: { portName: "rpc" }, transport: { acceptTimeoutMs: 50 } });
    await rejectsWith(client.say({ sentence: "x" }, { timeoutMs: 2000 }), Code.Unavailable, /did not accept/);
    assert.equal(ext.count("toClient", "accept"), 0);
    assert.equal(defaultPortName, "connectrpc-service-worker");
    server.close();
  });
});

describe("callers", () => {
  it("tells the service an extension page called", async () => {
    const { client, ext, server } = setup();
    const { caller } = await client.say({ sentence: "x" });
    assert.deepEqual(
      { ...caller, $typeName: undefined },
      { $typeName: undefined, external: false, origin: `chrome-extension://${ext.id}`, tabId: 0, url: `chrome-extension://${ext.id}/popup.html` },
    );
    server.close();
  });

  it("tells the service a content script called, from which tab", async () => {
    const { client, server } = setup({ caller: (e) => e.contentScriptRuntime("https://shop.example/item/1", 42) });
    const { caller } = await client.say({ sentence: "x" });
    assert.equal(caller?.external, false);
    assert.equal(caller?.origin, "https://shop.example");
    assert.equal(caller?.tabId, 42);
    server.close();
  });

  it("refuses web pages by default", async () => {
    const ext = new FakeExtension();
    const server = serveServiceWorker({ routes: exampleRoutes(), runtime: ext.serverRuntime() });
    const client = createClient(
      ExampleService,
      createServiceWorkerTransport({ runtime: ext.webPageRuntime("https://app.example/"), extensionId: ext.id }),
    );
    await rejectsWith(client.say({ sentence: "x" }), Code.PermissionDenied, /https:\/\/app\.example is not allowed/);
    server.close();
  });

  it("lets listed origins call, and marks them external", async () => {
    const { client, server } = setup({
      serve: { allowOrigins: ["https://app.example"] },
      transport: { extensionId: "abcdefghijklmnopabcdefghijklmnop" },
      caller: (e) => e.webPageRuntime("https://app.example/page", 5),
    });
    const { caller } = await client.say({ sentence: "x" });
    assert.equal(caller?.external, true);
    assert.equal(caller?.origin, "https://app.example");
    assert.equal(caller?.tabId, 5);
    server.close();
  });

  it("does not match origins loosely", async () => {
    const { client, server } = setup({
      serve: { allowOrigins: ["https://app.example"] },
      transport: { extensionId: "abcdefghijklmnopabcdefghijklmnop" },
      caller: (e) => e.webPageRuntime("https://app.example.evil.example/"),
    });
    await rejectsWith(client.say({ sentence: "x" }), Code.PermissionDenied);
    server.close();
  });

  it("asks an allowOrigins function, and refuses when it throws", async () => {
    const asked: string[] = [];
    let mode: "yes" | "throw" = "yes";
    const { client, server } = setup({
      serve: {
        allowOrigins: (origin, sender) => {
          asked.push(`${origin} tab=${sender.tab?.id}`);
          if (mode === "throw") throw new Error("boom");
          return true;
        },
      },
      transport: { extensionId: "abcdefghijklmnopabcdefghijklmnop" },
      caller: (e) => e.webPageRuntime("https://app.example/", 3),
    });
    await client.say({ sentence: "x" });
    mode = "throw";
    await rejectsWith(client.say({ sentence: "x" }), Code.PermissionDenied);
    assert.deepEqual(asked, ["https://app.example tab=3", "https://app.example tab=3"]);
    server.close();
  });

  it("needs an extension id on a web page", async () => {
    const { client, server } = setup({ caller: (e) => e.webPageRuntime("https://app.example/") });
    await rejectsWith(client.say({ sentence: "x" }), Code.Unavailable, /must specify an Extension ID/);
    server.close();
  });

  it("lets a request gate refuse external callers using callerKey", async () => {
    const { client, server } = setup({
      serve: {
        allowOrigins: ["https://app.example"],
        requestGate: (ctx) => {
          if (ctx.values.get(callerKey)?.external && ctx.method.name === "Echo") {
            throw new ConnectError("extension only", Code.PermissionDenied);
          }
        },
      },
      transport: { extensionId: "abcdefghijklmnopabcdefghijklmnop" },
      caller: (e) => e.webPageRuntime("https://app.example/"),
    });
    await client.say({ sentence: "allowed" });
    await rejectsWith(client.echo({ data: new Uint8Array([1]) }), Code.PermissionDenied, /extension only/);
    server.close();
  });
});

describe("structured clone extensions", () => {
  it("sends raw bytes both ways", async () => {
    const { client, ext, server } = setup({ ext: { serialization: "structured_clone" } });
    const data = new Uint8Array([1, 2, 3, 250]);
    assert.deepEqual((await client.echo({ data })).data, data);
    const payloads = ext.log.filter((m) => (m.message as { t: string }).t === "data").map((m) => (m.message as { d: unknown }).d);
    assert.ok(payloads.length >= 2);
    assert.ok(payloads.every((d) => d instanceof Uint8Array));
    server.close();
  });

  it("still takes base64 from web pages, which can't read the manifest", async () => {
    const { client, ext, server } = setup({
      ext: { serialization: "structured_clone" },
      serve: { allowOrigins: ["https://app.example"] },
      transport: { extensionId: "abcdefghijklmnopabcdefghijklmnop" },
      caller: (e) => e.webPageRuntime("https://app.example/"),
    });
    const data = new Uint8Array([9, 8, 7]);
    assert.deepEqual((await client.echo({ data })).data, data);
    const toServer = ext.log.find((m) => m.direction === "toServer" && (m.message as { t: string }).t === "data");
    const toClient = ext.log.find((m) => m.direction === "toClient" && (m.message as { t: string }).t === "data");
    assert.equal(typeof (toServer?.message as { d: unknown }).d, "string");
    assert.ok((toClient?.message as { d: unknown }).d instanceof Uint8Array);
    server.close();
  });
});

describe("keep-alive", () => {
  it("pings while a call is open, and stops after", async () => {
    const { client, ext, server } = setup({ transport: { keepAliveIntervalMs: 20 } });
    const intervals = trackIntervals();
    try {
      await client.sleep({ durationMs: 130 });
      const pings = ext.count("toServer", "ping");
      assert.ok(pings >= 3, `pings: ${pings}`);
      await sleep(80);
      assert.equal(ext.count("toServer", "ping"), pings);
      // The interval is cleared, not just quiet.
      assert.equal(intervals.live.size, 0);
    } finally {
      intervals.restore();
      server.close();
    }
  });

  it("sends no pings when turned off", async () => {
    const { client, ext, server } = setup({ transport: { keepAliveIntervalMs: 0 } });
    await client.sleep({ durationMs: 60 });
    assert.equal(ext.count("toServer", "ping"), 0);
    server.close();
  });
});

describe("close", () => {
  it("ends calls in flight, and takes no new ones", async () => {
    const { client, log, server } = setup();
    const call = client.sleep({ durationMs: 5000 });
    await sleep(20);
    server.close();
    await rejectsWith(call, Code.Unavailable, /stopped serving/);
    await eventually(() => log.aborted.some((a) => a.method === "sleep"));
    await rejectsWith(client.say({ sentence: "x" }), Code.Unavailable, /Receiving end does not exist/);
  });
});

describe("protocol", () => {
  function rawPort(ext: FakeExtension): { port: FakePort; got: unknown[]; disconnected: () => boolean } {
    const port = ext.pageRuntime().connect({ name: defaultPortName }) as FakePort;
    const got: unknown[] = [];
    let disconnected = false;
    port.onMessage.addListener((m) => got.push(m));
    port.onDisconnect.addListener(() => (disconnected = true));
    return { port, got, disconnected: () => disconnected };
  }

  it("answers a malformed message with invalid_argument and closes the port", async () => {
    const { ext, server } = setup();
    const { port, got, disconnected } = rawPort(ext);
    port.postMessage({ t: "call", v: 1, path: 42 });
    await eventually(disconnected);
    assert.deepEqual(got, [
      { t: "accept", v: 1 },
      { t: "error", code: "invalid_argument", message: "protocol error: malformed message" },
    ]);
    server.close();
  });

  it("answers another protocol version with unimplemented", async () => {
    const { ext, server } = setup();
    const { port, got, disconnected } = rawPort(ext);
    port.postMessage({ t: "call", v: 2, path: "/example.v1.ExampleService/Say", header: [] });
    await eventually(disconnected);
    assert.match((got[1] as { message: string }).message, /version 2/);
    assert.equal((got[1] as { code: string }).code, "unimplemented");
    server.close();
  });

  it("rejects data before the call message", async () => {
    const { ext, server } = setup();
    const { port, got, disconnected } = rawPort(ext);
    port.postMessage({ t: "data", d: "AAAA" });
    await eventually(disconnected);
    assert.equal((got[1] as { code: string }).code, "invalid_argument");
    server.close();
  });

  it("stops a caller that sends more than readMaxBytes, before the request ends", async () => {
    // The gate holds the handler before it reads the body, so only the
    // service worker's own limit can stop the caller.
    const { ext, server } = setup({ serve: { readMaxBytes: 10, requestGate: (ctx) => sleep(10_000, ctx.signal) } });
    const { port, got, disconnected } = rawPort(ext);
    port.postMessage({ t: "call", v: 1, path: "/example.v1.ExampleService/Echo", header: [["content-type", "application/proto"]] });
    for (let i = 0; i < 5; i++) port.postMessage({ t: "data", d: "AAAAAAAA" }); // 6 bytes each, no close
    await eventually(disconnected);
    assert.deepEqual(got.at(-1), { t: "error", code: "resource_exhausted", message: "request is larger than readMaxBytes (10)" });
    server.close();
  });
});

describe("options", () => {
  it("rejects invalid values when created", () => {
    assert.throws(() => createServiceWorkerTransport({ maxChunkBytes: 0 }), /maxChunkBytes must be a number >= 1/);
    assert.throws(() => createServiceWorkerTransport({ acceptTimeoutMs: -1 }), /acceptTimeoutMs/);
    assert.throws(() => createServiceWorkerTransport({ keepAliveIntervalMs: Number.NaN }), /keepAliveIntervalMs/);
    assert.throws(() => createServiceWorkerTransport({ portName: "" }), /portName/);
    assert.throws(() => createServiceWorkerTransport({ payloadEncoding: "hex" as never }), /payloadEncoding/);
    const runtime = new FakeExtension().serverRuntime();
    assert.throws(() => serveServiceWorker({ routes: () => {}, runtime, maxChunkBytes: 0 }), /maxChunkBytes/);
    assert.throws(() => serveServiceWorker({ routes: () => {}, runtime, allowOrigins: "https://a.example" as never }), /allowOrigins/);
    assert.throws(() => serveServiceWorker({ routes: () => {} }), /chrome\.runtime\.onConnect is not available/);
  });
});
