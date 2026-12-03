# @wargasipil/connectrpc-service-worker

Call [Connect](https://connectrpc.com/) services that run in a Chrome
extension's service worker, from the extension's popup, side panel, options
page and content scripts, and from websites you allow. Calls go over
`chrome.runtime` ports instead of HTTP.

```ts
import { createClient } from "@connectrpc/connect";
import { createServiceWorkerTransport } from "@wargasipil/connectrpc-service-worker";

const transport = createServiceWorkerTransport();
const tabs = createClient(TabService, transport);

const { title } = await tabs.getTitle({ tabId: 1 });
```

Instead of `chrome.runtime.sendMessage({ type: "getTitle", ... })` and a
`switch` in the service worker, you get typed clients and services from a
`.proto` file, errors with codes, deadlines, cancellation, server streaming and
interceptors. The client code does not depend on where the service runs: the
same client works against a real Connect server, or `createRouterTransport` in
tests.

- [What you get](#what-you-get)
- [Install](#install)
- [Quick start](#quick-start)
- [Calling from a website](#calling-from-a-website)
- [Knowing who called](#knowing-who-called)
- [Calls that arrive another way](#calls-that-arrive-another-way)
- [Security](#security)
- [The service worker's lifecycle](#the-service-workers-lifecycle)
- [API](#api)
- [Errors](#errors)
- [Testing your services](#testing-your-services)
- [Example extension](#example-extension)
- [Compatibility](#compatibility)
- [How it works](docs/protocol.md)
- [Development](CONTRIBUTING.md)

## What you get

| | |
|---|---|
| Unary methods | Yes |
| Server-streaming methods | Yes |
| Client-streaming and bidirectional methods | Not yet: they fail with `unimplemented` |
| Callers inside the extension (pages, content scripts) | Always allowed |
| Websites in `externally_connectable`, other extensions | Only origins you list in `allowOrigins` |
| Protobuf binary and JSON formats | Yes (`useBinaryFormat`) |
| Interceptors, request gates, deadlines, cancellation | Yes, as in Connect |
| Long calls and streams | Kept alive with pings, so Chrome doesn't stop the service worker mid-call |
| Structured clone messaging (Chrome 148+) | Used automatically: raw bytes instead of base64 |
| Runtime dependencies | None besides the peer dependencies `@connectrpc/connect` (2.3+) and `@bufbuild/protobuf` (2.7+) |

## Install

```sh
npm install @wargasipil/connectrpc-service-worker @connectrpc/connect @bufbuild/protobuf
npm install --save-dev @bufbuild/buf @bufbuild/protoc-gen-es
```

Generate TypeScript from your `.proto` files with `protoc-gen-es`, as for any
Connect-ES v2 project. A `buf.gen.yaml`:

```yaml
version: v2
inputs:
  - directory: proto
plugins:
  - local: protoc-gen-es
    out: src/gen
    opt: [target=ts]
```

`@types/chrome` is not needed: the package declares the few `chrome.runtime`
types it uses.

## Quick start

### 1. Define the service

```proto
syntax = "proto3";
package tabs.v1;

service TabService {
  rpc GetTitle(GetTitleRequest) returns (GetTitleResponse);
  // Server streaming: one message per tab update.
  rpc WatchTab(WatchTabRequest) returns (stream TabUpdate);
}

message GetTitleRequest { int32 tab_id = 1; }
message GetTitleResponse { string title = 1; }
message WatchTabRequest { int32 tab_id = 1; }
message TabUpdate { string status = 1; string url = 2; }
```

Run `npx buf generate`.

### 2. Serve it from the service worker

```ts
// background.ts, the extension's service worker
import { Code, ConnectError } from "@connectrpc/connect";
import { serveServiceWorker } from "@wargasipil/connectrpc-service-worker";
import { TabService } from "./gen/tabs/v1/tabs_pb";

serveServiceWorker({
  routes: (router) =>
    router.service(TabService, {
      async getTitle(req) {
        const tab = await chrome.tabs.get(req.tabId).catch(() => undefined);
        if (!tab) throw new ConnectError(`no tab ${req.tabId}`, Code.NotFound);
        return { title: tab.title ?? "" };
      },
      async *watchTab(req, ctx) {
        // One message a second, until the caller stops reading or cancels.
        while (!ctx.signal.aborted) {
          const tab = await chrome.tabs.get(req.tabId);
          yield { status: tab.status ?? "", url: tab.url ?? "" };
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      },
    }),
});
```

Call `serveServiceWorker` at the top level of the script, not inside an
`async` function after an `await`. When a call wakes a stopped service worker,
Chrome only delivers the connection to listeners that were added while the
script first ran.

### 3. Call it from the popup, side panel, options page or a content script

```ts
// popup.ts, sidepanel.ts, content.ts: the same code everywhere
import { createClient } from "@connectrpc/connect";
import { createServiceWorkerTransport } from "@wargasipil/connectrpc-service-worker";
import { TabService } from "./gen/tabs/v1/tabs_pb";

const tabs = createClient(TabService, createServiceWorkerTransport());

const { title } = await tabs.getTitle({ tabId: 42 });

for await (const update of tabs.watchTab({ tabId: 42 })) {
  console.log(update.status, update.url);
}
```

Everything else works as with any Connect client: call options such as
`{ timeoutMs: 5000 }`, `{ signal }`, `{ headers }`, `onHeader` and
`onTrailer`, and `ConnectError` with a `code` when something fails.

No manifest permission is needed for this; ports between an extension's own
parts are always available.

## Calling from a website

A website can call the extension too. Two things have to allow it:

1. **Chrome:** the site must match the manifest's `externally_connectable`.
   Chrome doesn't let other sites connect to the extension at all.

   ```json
   {
     "externally_connectable": { "matches": ["https://app.example.com/*"] }
   }
   ```

2. **The service worker:** the site's origin must be in `allowOrigins`. Without
   it, every outside call is refused with `permission_denied`.

   ```ts
   serveServiceWorker({
     routes,
     allowOrigins: ["https://app.example.com"],
   });
   ```

On the website, pass the extension's ID:

```ts
const transport = createServiceWorkerTransport({ extensionId: "abcdefghijklmnopabcdefghijklmnop" });
const tabs = createClient(TabService, transport);
```

Creating the transport never throws. If the extension is not installed, or the
site is not allowed, calls fail with `unavailable` (or `permission_denied`), so
the site can show a "please install the extension" message.

`allowOrigins` can also be a function, `(origin, sender) => boolean`, for
example to allow every subdomain you own.

Other extensions call the same way, with your extension's ID. List them in
`externally_connectable.ids` (once the manifest has `externally_connectable`,
Chrome only lets in the extensions listed there), and their origin,
`chrome-extension://<their id>`, in `allowOrigins`.

## Knowing who called

The service worker sees who called through `callerKey`, in service methods,
interceptors and request gates:

```ts
import { callerKey } from "@wargasipil/connectrpc-service-worker";

router.service(TabService, {
  async getTitle(req, ctx) {
    const caller = ctx.values.get(callerKey);
    caller?.external;     // true for websites and other extensions
    caller?.origin;       // "chrome-extension://<id>", or the web page's origin
    caller?.sender.tab;   // set for content scripts and websites: the calling tab
    caller?.sender.url;   // the calling page or frame
    return { title: (await chrome.tabs.get(req.tabId)).title ?? "" };
  },
});
```

For a content script, `origin` and `sender.url` are those of the web page it
runs in, and `external` is false: it is part of your extension.

## Calls that arrive another way

Ports are not the only way a call can reach a service worker. It may keep a
WebSocket or a streaming `fetch` open to a server, and the server may pass
on calls from its own clients (San Remote's hub does this: Go programs call
services of its extension's service worker through it). `createCallHandler`
runs such calls with the same services, request gate, interceptors and
limits as `serveServiceWorker`, and nothing Chrome-specific:

```ts
import { Code, ConnectError } from "@connectrpc/connect";
import { createCallHandler, serveServiceWorker } from "@wargasipil/connectrpc-service-worker";

const options = { routes, requestGate };
serveServiceWorker(options);                // calls over ports, as before
const handler = createCallHandler(options); // calls from anywhere else

// Calls from a local server, one JSON frame each way per piece
// (base64ToBytes and bytesToBase64 are yours):
//   in:  {id, path, header: [[name, value]], body: base64}
//   out: {id, status, header} then {id, data: base64}... then {id, trailer} or {id, error}
const ws = new WebSocket("ws://127.0.0.1:8080/calls");
ws.onmessage = async (event) => {
  const call = JSON.parse(event.data);
  const send = (m: object) => ws.send(JSON.stringify({ id: call.id, ...m }));
  try {
    const res = await handler.handle({
      path: call.path,                     // "/tabs.v1.TabService/GetTitle"
      header: call.header,                 // Content-Type, Connect-Timeout-Ms, metadata
      body: base64ToBytes(call.body),      // or an AsyncIterable<Uint8Array>
      caller: { external: true, origin: "http://127.0.0.1:8080", sender: {} },
      signal: AbortSignal.timeout(60_000), // abort it to cancel the method
    });
    send({ status: res.status, header: [...res.header] });
    for await (const chunk of res.body) send({ data: bytesToBase64(chunk) });
    send({ trailer: [...res.trailer] });
  } catch (e) {
    // Only what Connect can't answer itself: no such method, too big a body.
    const err = ConnectError.from(e);
    send({ error: { code: Code[err.code], message: err.rawMessage } });
  }
};
```

What goes in and out is what Connect sends over HTTP: the body of a unary
method is its message, that of a server-streaming one its enveloped message;
the response is the Connect protocol's status, headers and body (errors of
service code included: a non-200 status with a JSON body for unary methods,
an end-of-stream error for streams). So the far end can be any Connect
client, given an HTTP server that passes the bytes through. `handler.services`
lists the services served, for announcing them to such a server.

## Security

- **Your own pages and content scripts can always call.** Content scripts run
  inside web pages, which may be hostile. Treat what a content script sends as
  you would treat input from that page. `caller.sender.tab` tells you a call
  came from a tab.
- **Outside callers are refused unless you allow them.** Chrome enforces
  `externally_connectable`, and the service worker checks `allowOrigins`
  (exact origin match, so `https://app.example.com` does not let in
  `https://app.example.com.evil.net`). A function in `allowOrigins` that
  throws counts as "no".
- **Limit methods per caller** with a request gate. It runs before the request
  message is read:

  ```ts
  serveServiceWorker({
    routes,
    allowOrigins: ["https://app.example.com"],
    requestGate(ctx) {
      if (ctx.values.get(callerKey)?.external && ctx.method.name !== "GetTitle") {
        throw new ConnectError("only GetTitle is open to websites", Code.PermissionDenied);
      }
    },
  });
  ```

- **Messages are checked.** A malformed message ends the call with
  `invalid_argument`. Set `readMaxBytes` to bound request size; the service
  worker stops a caller that sends more, before the request is complete.

## The service worker's lifecycle

- **Starting.** A call to a stopped service worker starts it. The caller waits
  up to `acceptTimeoutMs` (10 s) for it to answer.
- **Long calls.** Chrome stops an idle service worker after about 30 seconds.
  While a call is open, the caller sends a ping every 20 seconds, which counts
  as activity (Chrome 114+). A slow method or a long stream is not cut off.
  The pings stop when the call ends.
- **Stopping.** If Chrome stops or reloads the service worker anyway, every
  call in flight fails with `unavailable`. The next call starts it again. Keep
  state in `chrome.storage`, not in variables, as for any extension service worker.
- **From the service worker itself.** `chrome.runtime.connect` does not reach
  listeners in the same context, so the service worker can't call its own
  services through this transport. Use `createRouterTransport` with the same
  routes, or call your functions directly.

## API

### `createServiceWorkerTransport(options?)`

Returns a Connect `Transport`. All options are optional.

| Option | Default | |
|---|---|---|
| `extensionId` | this extension | The extension to call. Required on websites. |
| `portName` | `"connectrpc-service-worker"` | Must match the server's. |
| `useBinaryFormat` | `true` | `false` sends JSON. |
| `interceptors` | `[]` | Connect interceptors. |
| `jsonOptions`, `binaryOptions` | | As in Connect. |
| `defaultTimeoutMs` | none | Timeout for calls that don't set one. |
| `readMaxBytes`, `writeMaxBytes` | ~4 GiB | Largest response / request message. |
| `acceptTimeoutMs` | `10000` | How long to wait for the service worker to take the call. `0` waits forever. |
| `keepAliveIntervalMs` | `20000` | Ping interval while a call is open. `0` turns pings off. |
| `maxChunkBytes` | 1 MiB | Largest piece of a body per port message. |
| `payloadEncoding` | `"auto"` | `"auto"`, `"base64"` or `"raw"`; see below. |
| `runtime` | `chrome.runtime` | A `chrome.runtime` to use instead of the global one. |

Invalid option values throw a `TypeError` when the transport is created.

### `serveServiceWorker(options)`

Starts serving and returns `{ close() }`. `close()` stops taking calls and ends
the calls in flight with `unavailable`.

| Option | Default | |
|---|---|---|
| `routes` | required | `(router) => router.service(MyService, impl)`. |
| `allowOrigins` | `[]` | Origins of outside callers that may call, or `(origin, sender) => boolean`. |
| `portName` | `"connectrpc-service-worker"` | Must match the transport's. |
| `maxChunkBytes` | 1 MiB | Largest piece of a body per port message. |
| `payloadEncoding` | `"auto"` | See below. |
| `runtime` | `chrome.runtime` | For tests. |
| `interceptors`, `requestGate`, `readMaxBytes`, `writeMaxBytes`, `maxTimeoutMs`, `jsonOptions`, `binaryOptions`, `shutdownSignal`, `requireConnectProtocolHeader` | Connect's | Passed to `createConnectRouter`. |

It throws if `chrome.runtime.onConnect` is missing (not in an extension) or an
option is invalid.

### `createCallHandler(options)`

Returns a `CallHandler` for calls that arrive some other way than a port.
`options` are `serveServiceWorker`'s router options: `routes` (required),
`interceptors`, `requestGate`, `readMaxBytes`, `writeMaxBytes`,
`maxTimeoutMs`, `jsonOptions`, `binaryOptions`, `shutdownSignal`,
`requireConnectProtocolHeader`, plus `baseUrl` (scheme and host of the
`ctx.url` the services see; default `chrome-extension://<this extension's
id>`). Connect protocol only.

| Member | |
|---|---|
| `handle({ path, header?, body, caller, signal?, contextValues? })` | Runs one call. `body` is a `Uint8Array` or an `AsyncIterable<Uint8Array>`; `caller` is what `callerKey` gives the services; aborting `signal` cancels the method; `contextValues` are context values of your own to start from. Resolves to `{ status, header, body, trailer }`, `body` an `AsyncIterable<Uint8Array>` (leaving it early cancels the method), `trailer` complete once the body is read. Rejects with a `ConnectError` only for a path nobody serves (`unimplemented`), a body over `readMaxBytes` (`resource_exhausted`) or invalid headers (`invalid_argument`). |
| `has(path)` | Whether `/pkg.Service/Method` is served. |
| `services` | Full names of the services, in registration order. |
| `readMaxBytes` | The request limit in effect. |

`serveServiceWorker` builds one from its own options and runs every port
call through it.

### `callerKey`, `Caller`

A context key holding `{ external, origin, sender }` for the current call. It
is `undefined` when the service runs some other way, for example under
`createRouterTransport`.

### `payloadEncoding`

Chrome copies port messages as JSON unless the manifest sets
`"message_serialization": "structured_clone"` (Chrome 148+). JSON can't carry
a `Uint8Array`, so bytes go as base64 text by default. With `"auto"`, an
extension that uses structured clone sends raw bytes, which saves the base64
work and a third of the size. Web pages can't read the manifest and always
send base64; the service worker reads both. Set `"base64"` to force text
everywhere.

## Errors

| Situation | Code |
|---|---|
| Extension not installed, site not in `externally_connectable`, service worker not serving, port closed mid-call | `unavailable` |
| Outside caller not in `allowOrigins` | `permission_denied` |
| Method not served, or a client-streaming / bidirectional method | `unimplemented` |
| Deadline passed | `deadline_exceeded` |
| Caller aborted | `canceled` |
| Request bigger than the server's `readMaxBytes` | `resource_exhausted` |
| Error thrown by your service code | its own code, message and metadata |

`unavailable` is the one to retry. The full list is in
[docs/protocol.md](docs/protocol.md#failures-and-their-codes).

## Testing your services

Service code doesn't need Chrome to be tested. Run it with Connect's
`createRouterTransport`, and set a caller with a server interceptor when the
code reads `callerKey`:

```ts
import { createClient, createRouterTransport } from "@connectrpc/connect";
import { callerKey } from "@wargasipil/connectrpc-service-worker";

const transport = createRouterTransport(routes, {
  router: {
    interceptors: [
      (next) => (req) => {
        req.contextValues.set(callerKey, { external: true, origin: "https://app.example.com", sender: {} });
        return next(req);
      },
    ],
  },
});
const client = createClient(TabService, transport);
```

## Example extension

[`example/`](example/) is a small extension that serves a test service and
calls it from its popup, a content script and a website. The package's
end-to-end tests load it into Chromium.

```sh
npm install
npm run build
npm run example:build
```

Then open `chrome://extensions`, turn on Developer mode, choose **Load
unpacked** and pick `example/dist/extension`. Click the extension's icon to
open the popup. See [example/README.md](example/README.md).

## Linking the package locally

When an app uses this package from a folder (`npm install ../connectrpc-service-worker`)
or a git submodule, Vite can load two copies of the shared libraries. Add them
to `resolve.dedupe` in the app's `vite.config.ts`:

```ts
resolve: { dedupe: ["@connectrpc/connect", "@bufbuild/protobuf"] }
```

## Compatibility

- Chrome and Chromium with Manifest V3. Chrome 114 or newer, for the
  keep-alive pings to count. Structured clone messaging needs Chrome 148.
- `@connectrpc/connect` 2.3.0 or newer, and the `@bufbuild/protobuf` it
  needs (2.7.0 or newer). Older Connect 2.x releases lack `requestGate`
  (before 2.2.0), and don't cancel a stream when the reader stops early
  (before 2.3.0): the service worker would keep sending to a page that
  stopped reading.
- Code generated by `protoc-gen-es` needs a `@bufbuild/protobuf` at least as
  new as the generator; keep the two on the same version.
- The end-to-end tests run in Playwright's Chromium. Other Chromium browsers
  (Edge, Brave) and Firefox have not been tested.

## License

[MIT](LICENSE)
