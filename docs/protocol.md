# How it works

This page describes what goes over the port. You don't need it to use the
package; it is for debugging, and for anyone writing another implementation.

## Layers

```
your code          createClient(MyService, transport)        router.service(MyService, impl)
Connect            createTransport (Connect protocol)         createConnectRouter (Connect protocol)
this package       PortCall: request -> port messages         ServerCall: port messages -> handler
Chrome             chrome.runtime.connect / Port              runtime.onConnect / onConnectExternal
```

The transport is Connect's own Connect-protocol transport
(`@connectrpc/connect/protocol-connect`) with a different HTTP client. Where
connect-web would send an HTTP request with `fetch`, this package sends the
same request over a port. On the service worker's side, the request is handed
to the handlers of an ordinary Connect router. So serialization, error codes,
metadata, deadlines and interceptors all behave as they do over HTTP. This is
the same design as Connect's `createRouterTransport`, with a port in the middle.

Since 0.2.0 the service worker's side is two layers. `createCallHandler`
(`src/handler.ts`) knows nothing of ports: it takes a path, headers, a body,
a `Caller` and a signal, runs the router's handler for the path, and gives
back the status, headers, body and trailers. `ServerCall` (`src/server.ts`)
turns port messages into one such call and the answer back into port
messages, so code that receives calls some other way (a WebSocket, a stream
from a server) runs the same services with the same gates, interceptors,
`callerKey` and limits. The messages below are unchanged from 0.1.0.

## One port per call

Every call opens its own port, named `connectrpc-service-worker` unless you
choose another name. That keeps calls apart without call ids:

- Cancelling a call disconnects its port.
- When Chrome stops the service worker, it disconnects every port, so every
  call in flight fails at once with `unavailable`.
- Ports with other names are left alone, so the package can share
  `runtime.onConnect` with other code in the extension.

## Messages

Messages are plain objects with a type in `t`. Bytes are carried as base64
text, because Chrome copies port messages as JSON by default, and a
`Uint8Array` does not survive JSON. An extension whose manifest sets
`"message_serialization": "structured_clone"` (Chrome 148+) sends raw
`Uint8Array`s instead. Receivers accept both, so the two ends don't need to agree.

Caller to service worker:

| `t`     | Fields                                  | Meaning |
|---------|-----------------------------------------|---------|
| `call`  | `v` version, `path`, `header` pairs     | Starts the call. `path` is `/<package.Service>/<Method>`. Sent first. |
| `data`  | `d` bytes                               | A piece of the request body, at most 1 MiB before base64. |
| `close` |                                         | The request body is complete. |
| `ping`  |                                         | Keep-alive while the call is open; the service worker ignores it. |

Service worker to caller:

| `t`      | Fields                     | Meaning |
|----------|----------------------------|---------|
| `accept` | `v` version                | A server is listening on this port name. Sent as soon as the port connects. |
| `head`   | `status`, `header` pairs   | The response starts. Status and headers are those of the Connect protocol. |
| `data`   | `d` bytes                  | A piece of the response body. |
| `end`    | `trailer` pairs            | The response is complete. The caller then disconnects. |
| `error`  | `code`, `message`          | The call failed outside Connect's own error handling: refused caller, unknown method, malformed message, stopped server. The service worker disconnects after sending it. |

Headers are lists of `[name, value]` pairs, since `Headers` objects don't
survive serialization.

## A unary call

```mermaid
sequenceDiagram
  participant C as Popup (transport)
  participant S as Service worker (serveServiceWorker)
  C->>S: connect(name)
  S-->>C: accept {v: 1}
  C->>S: call {v: 1, path, header}
  C->>S: data {d}
  C->>S: close
  Note over S: Connect handler runs the method
  S-->>C: head {status: 200, header}
  S-->>C: data {d}
  S-->>C: end {trailer}
  C->>S: disconnect
```

A server-streaming call is the same, with one `data` message per piece of the
enveloped response stream; the last envelope (Connect's end-of-stream message)
carries the status. Errors from service code are part of the Connect response,
exactly as over HTTP: a non-200 `head` with a JSON error body for unary
methods, an end-of-stream error for streams.

## Keeping the service worker running

Chrome stops an idle extension service worker after about 30 seconds. Since
Chrome 114, a message arriving on a port counts as activity. While a call is
open, the caller sends a `ping` every 20 seconds (`keepAliveIntervalMs`), so a
slow method or a long stream is not cut off. The pings stop when the call ends,
so the package never keeps an idle service worker running.

## Failures and their codes

| What happened | Code |
|---------------|------|
| `chrome.runtime.connect` missing (web page not in `externally_connectable`, extension not installed) | `unavailable` |
| `connect()` threw (extension reloaded, "Extension context invalidated") | `unavailable` |
| Nobody listens on `runtime.onConnect` ("Receiving end does not exist") | `unavailable` |
| Listeners exist, but no `serveServiceWorker` with this port name (no `accept` within `acceptTimeoutMs`) | `unavailable` |
| The port closed before the response ended (service worker stopped or reloaded) | `unavailable` |
| `close()` was called on the server | `unavailable` |
| Outside caller whose origin is not in `allowOrigins` | `permission_denied` |
| Method not served by the service worker | `unimplemented` |
| Client-streaming or bidirectional method (checked before a port is opened) | `unimplemented` |
| Other protocol version | `unimplemented` |
| Malformed message from the caller | `invalid_argument` |
| Request bigger than the server's `readMaxBytes` | `resource_exhausted` |
| Malformed message from the service worker | `internal` |
| Caller aborted the signal | `canceled` |
| Deadline passed | `deadline_exceeded` |
| Error thrown by service code | the error's own code |

## Versions

`call` and `accept` carry the protocol version, currently 1. A service worker
answers a call of another version with `unimplemented`. A later version may
add message types; version 1 treats unknown types as malformed.
