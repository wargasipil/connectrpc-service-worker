/**
 * Connect RPC between a Chrome extension's service worker and its pages,
 * content scripts and allowed websites, over `chrome.runtime` ports.
 *
 * In the service worker:
 *
 *     import { serveServiceWorker } from "@wargasipil/connectrpc-service-worker";
 *     serveServiceWorker({ routes: (router) => router.service(MyService, impl) });
 *
 * In a popup, side panel, options page or content script:
 *
 *     import { createClient } from "@connectrpc/connect";
 *     import { createServiceWorkerTransport } from "@wargasipil/connectrpc-service-worker";
 *     const client = createClient(MyService, createServiceWorkerTransport());
 *
 * Calls that reach the service worker some other way (a WebSocket, a stream
 * from a server it is attached to) can run the same services through
 * `createCallHandler`.
 *
 * @packageDocumentation
 */
export { createServiceWorkerTransport, type ServiceWorkerTransportOptions } from "./client.js";
export { serveServiceWorker, type ServeServiceWorkerOptions, type ServiceWorkerServer } from "./server.js";
export {
  createCallHandler,
  type CallHandler,
  type CallHandlerOptions,
  type CallRequest,
  type CallResponse,
} from "./handler.js";
export { callerKey, type Caller } from "./caller.js";
export { defaultPortName, protocolVersion, type PayloadEncoding } from "./wire.js";
export type { ClientRuntime, Manifest, Port, RuntimeEvent, Sender, ServerRuntime } from "./runtime.js";
