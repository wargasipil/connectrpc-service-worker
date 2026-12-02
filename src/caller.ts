import { createContextKey } from "@connectrpc/connect";
import type { Sender } from "./runtime.js";

/** Who made a call, as seen by the service worker. */
export interface Caller {
  /**
   * True when the call came from outside this extension: a web page listed
   * in the manifest's `externally_connectable`, or another extension.
   * False for this extension's own pages and content scripts.
   */
  external: boolean;
  /**
   * Origin of the page or frame that opened the port, such as
   * "https://app.example.com" or "chrome-extension://<id>". For a content
   * script this is the origin of the web page it runs in.
   */
  origin: string | undefined;
  /** Chrome's `MessageSender` for the port. `sender.tab` is set for content scripts and web pages. */
  sender: Sender;
}

/**
 * Context key holding the Caller of the current call. Read it in a service
 * method, an interceptor or a request gate:
 *
 *     const caller = ctx.values.get(callerKey);
 *     if (caller?.external) throw new ConnectError("not for websites", Code.PermissionDenied);
 *
 * It is undefined when the service runs without serveServiceWorker, for
 * example under createRouterTransport in tests.
 */
export const callerKey = createContextKey<Caller | undefined>(undefined, {
  description: "@wargasipil/connectrpc-service-worker caller",
});
