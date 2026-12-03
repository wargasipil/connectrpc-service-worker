// createCallHandler: the transport-neutral server, driven by Connect's own
// Connect-protocol client (as an HTTP server would be) and with raw bytes.

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, createContextKey, createContextValues, type Interceptor } from "@connectrpc/connect";
import type { UniversalClientFn } from "@connectrpc/connect/protocol";
import { createTransport } from "@connectrpc/connect/protocol-connect";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CountRequestSchema,
  CountResponseSchema,
  ExampleService,
  SayRequestSchema,
  SayResponseSchema,
} from "../example/gen/example/v1/example_pb.js";
import { callerKey, createCallHandler, type CallHandler, type CallHandlerOptions, type Caller } from "../src/index.js";
import { eventually, exampleRoutes, newServerLog, sleep } from "./service.js";

const hub: Caller = { external: true, origin: "http://127.0.0.1:7476", sender: { url: "http://127.0.0.1:7476/" } };

/** A client whose HTTP requests go to handler.handle, as a server in front of it would pass them. */
function clientOf(handler: CallHandler, caller: Caller = hub) {
  const httpClient: UniversalClientFn = async (req) => {
    const res = await handler.handle({
      path: new URL(req.url).pathname,
      header: req.header,
      body: req.body ?? new Uint8Array(),
      caller,
      signal: req.signal,
    });
    return { status: res.status, header: res.header, body: res.body, trailer: res.trailer };
  };
  return createClient(
    ExampleService,
    createTransport({
      httpClient,
      baseUrl: "http://hub.invalid",
      useBinaryFormat: true,
      interceptors: [],
      acceptCompression: [],
      sendCompression: null,
      compressMinBytes: Number.MAX_SAFE_INTEGER,
      readMaxBytes: 0xffffffff,
      writeMaxBytes: 0xffffffff,
      useHttpGet: false,
    }),
  );
}

function setup(o: Partial<CallHandlerOptions> = {}) {
  const log = newServerLog();
  const handler = createCallHandler({ routes: exampleRoutes(log), ...o });
  return { log, handler, client: clientOf(handler) };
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

async function readAll(body: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const p of body) parts.push(p);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** A Connect streaming envelope: flags, big-endian length, message. */
function envelope(flags: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + data.byteLength);
  new DataView(out.buffer).setUint32(1, data.byteLength);
  out[0] = flags;
  out.set(data, 5);
  return out;
}

function envelopes(bytes: Uint8Array): { flags: number; data: Uint8Array }[] {
  const out: { flags: number; data: Uint8Array }[] = [];
  for (let at = 0; at < bytes.byteLength; ) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + at + 1, 4).getUint32(0);
    out.push({ flags: bytes[at], data: bytes.subarray(at + 5, at + 5 + len) });
    at += 5 + len;
  }
  return out;
}

describe("createCallHandler", () => {
  it("lists the services and paths it serves", () => {
    const { handler } = setup();
    assert.deepEqual(handler.services, ["example.v1.ExampleService"]);
    assert.ok(handler.has("/example.v1.ExampleService/Say"));
    assert.ok(!handler.has("/example.v1.ExampleService/Nope"));
    assert.equal(handler.readMaxBytes, 0xffffffff);
  });

  it("runs a unary call, with headers and trailers, and the caller", async () => {
    const { client, log } = setup();
    let header: Headers | undefined;
    let trailer: Headers | undefined;
    const res = await client.say(
      { sentence: "hi" },
      { headers: { "x-test-one": "1" }, onHeader: (h) => (header = h), onTrailer: (t) => (trailer = t) },
    );
    assert.equal(res.sentence, "hi");
    assert.equal(res.caller?.external, true);
    assert.equal(res.caller?.origin, "http://127.0.0.1:7476");
    assert.equal(res.caller?.url, "http://127.0.0.1:7476/");
    assert.deepEqual(log.headers, [{ "x-test-one": "1" }]);
    assert.equal(header?.get("x-said"), "hi");
    assert.equal(trailer?.get("x-trailer"), "done");
  });

  it("takes the whole body as one Uint8Array, and answers in Connect's unary format", async () => {
    const { handler } = setup();
    const res = await handler.handle({
      path: "/example.v1.ExampleService/Say",
      header: { "content-type": "application/proto" },
      body: toBinary(SayRequestSchema, create(SayRequestSchema, { sentence: "raw" })),
      caller: hub,
    });
    assert.equal(res.status, 200);
    assert.equal(res.header.get("content-type"), "application/proto");
    assert.equal(res.header.get("trailer-x-trailer"), "done");
    assert.equal(fromBinary(SayResponseSchema, await readAll(res.body)).sentence, "raw");
  });

  it("streams a server-streaming response as envelopes, ending with the end-of-stream message", async () => {
    const { handler } = setup();
    const res = await handler.handle({
      path: "/example.v1.ExampleService/Count",
      header: { "content-type": "application/connect+proto" },
      body: envelope(0, toBinary(CountRequestSchema, create(CountRequestSchema, { to: 3 }))),
      caller: hub,
    });
    assert.equal(res.status, 200);
    const all = envelopes(await readAll(res.body));
    assert.deepEqual(
      all.slice(0, 3).map((e) => fromBinary(CountResponseSchema, e.data).number),
      [1, 2, 3],
    );
    assert.equal(all[3].flags, 2);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(all[3].data)), {});
  });

  it("streams through a client", async () => {
    const { client } = setup();
    const got: number[] = [];
    for await (const m of client.count({ to: 4, intervalMs: 1 })) got.push(m.number);
    assert.deepEqual(got, [1, 2, 3, 4]);
  });

  it("passes a service error's code, message and metadata", async () => {
    const { client } = setup();
    const err = await rejectsWith(client.fail({ code: "permission_denied", message: "nope" }), Code.PermissionDenied, /^nope$/);
    assert.equal(err.metadata.get("x-detail"), "from fail");
  });

  it("puts a service error in a unary response, not a rejection", async () => {
    const { handler } = setup();
    const res = await handler.handle({
      path: "/example.v1.ExampleService/Fail",
      header: { "content-type": "application/json" },
      body: new TextEncoder().encode(JSON.stringify({ code: "not_found", message: "gone" })),
      caller: hub,
    });
    assert.equal(res.status, 404);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(await readAll(res.body))), { code: "not_found", message: "gone" });
  });

  it("rejects a path no service serves with unimplemented", async () => {
    const { handler, client } = setup();
    await rejectsWith(
      handler.handle({ path: "/example.v1.Other/Say", body: new Uint8Array(), caller: hub }),
      Code.Unimplemented,
      /^\/example\.v1\.Other\/Say is not served by this service worker$/,
    );
    const empty = clientOf(createCallHandler({ routes: () => {} }));
    await rejectsWith(empty.say({ sentence: "x" }), Code.Unimplemented, /ExampleService\/Say is not served/);
    assert.equal((await client.say({ sentence: "still works" })).sentence, "still works");
  });

  it("rejects invalid headers with invalid_argument", async () => {
    const { handler } = setup();
    await rejectsWith(
      handler.handle({ path: "/example.v1.ExampleService/Say", header: [["bad name", "x"]], body: new Uint8Array(), caller: hub }),
      Code.InvalidArgument,
    );
  });

  it("runs the request gate with the caller", async () => {
    const seen: string[] = [];
    const { client } = setup({
      requestGate: (ctx) => {
        const caller = ctx.values.get(callerKey);
        seen.push(`${ctx.method.name} ${caller?.origin}`);
        if (caller?.external && ctx.method.name === "Echo") throw new ConnectError("not through the hub", Code.PermissionDenied);
      },
    });
    await client.say({ sentence: "ok" });
    await rejectsWith(client.echo({ data: new Uint8Array([1]) }), Code.PermissionDenied, /not through the hub/);
    assert.deepEqual(seen, ["Say http://127.0.0.1:7476", "Echo http://127.0.0.1:7476"]);
  });

  it("runs server interceptors, which see callerKey and the context values given", async () => {
    const extra = createContextKey<string>("none");
    const seen: string[] = [];
    const interceptor: Interceptor = (next) => (req) => {
      seen.push(`${req.method.name} ${req.contextValues.get(callerKey)?.external} ${req.contextValues.get(extra)}`);
      return next(req);
    };
    const handler = createCallHandler({ routes: exampleRoutes(), interceptors: [interceptor] });
    const res = await handler.handle({
      path: "/example.v1.ExampleService/Say",
      header: { "content-type": "application/proto" },
      body: toBinary(SayRequestSchema, create(SayRequestSchema, { sentence: "x" })),
      caller: hub,
      contextValues: createContextValues().set(extra, "from the carrier"),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ["Say true from the carrier"]);
  });

  it("cancels the method when the signal aborts", async () => {
    const { client, log } = setup();
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 30);
    await rejectsWith(client.sleep({ durationMs: 5000 }, { signal: abort.signal }), Code.Canceled);
    await eventually(() => log.aborted.some((a) => a.method === "sleep"));
  });

  it("cancels a stream whose reader stops early", async () => {
    const { handler, log } = setup();
    const abort = new AbortController();
    const res = await handler.handle({
      path: "/example.v1.ExampleService/Count",
      header: { "content-type": "application/connect+proto" },
      body: envelope(0, toBinary(CountRequestSchema, create(CountRequestSchema, { to: 1000, intervalMs: 5 }))),
      caller: hub,
      signal: abort.signal,
    });
    let n = 0;
    for await (const _ of res.body) if (++n === 2) break;
    abort.abort();
    await eventually(() => log.aborted.some((a) => a.method === "count"));
  });

  it("applies Connect-Timeout-Ms: deadline_exceeded, and the method is cancelled", async () => {
    const { client, log } = setup();
    await rejectsWith(client.sleep({ durationMs: 5000 }, { timeoutMs: 50 }), Code.DeadlineExceeded);
    await eventually(() => log.aborted.some((a) => a.method === "sleep"));
  });

  it("refuses a Uint8Array body bigger than readMaxBytes before the method runs", async () => {
    const { handler } = setup({ readMaxBytes: 64 });
    assert.equal(handler.readMaxBytes, 64);
    await rejectsWith(
      handler.handle({ path: "/example.v1.ExampleService/Echo", body: new Uint8Array(100), caller: hub }),
      Code.ResourceExhausted,
      /^request is larger than readMaxBytes \(64\)$/,
    );
  });

  it("stops a streamed body at readMaxBytes, before it ends", async () => {
    const { handler } = setup({ readMaxBytes: 10 });
    let sent = 0;
    const body = (async function* () {
      for (;;) {
        sent++;
        yield new Uint8Array(6);
        await sleep(1);
      }
    })();
    const res = await handler.handle({
      path: "/example.v1.ExampleService/Echo",
      header: { "content-type": "application/proto" },
      body,
      caller: hub,
    });
    assert.equal(res.status, 429);
    assert.match(new TextDecoder().decode(await readAll(res.body)), /resource_exhausted/);
    assert.ok(sent <= 3, `sent ${sent}`);
  });

  it("enforces readMaxBytes through a client", async () => {
    const { client } = setup({ readMaxBytes: 64 });
    await rejectsWith(client.echo({ data: new Uint8Array(1000) }), Code.ResourceExhausted);
  });

  it("rejects a body that is neither bytes nor an async iterable", async () => {
    const { handler } = setup();
    await rejectsWith(
      handler.handle({ path: "/example.v1.ExampleService/Say", body: "text" as never, caller: hub }),
      Code.InvalidArgument,
    );
  });

  it("needs routes", () => {
    assert.throws(() => createCallHandler({} as never), /routes must be a function/);
  });
});
