// The parts of chrome.runtime this package uses, typed here so that users
// don't need @types/chrome. The real chrome.runtime fits these shapes, and
// tests pass a fake one.

/**
 * Who opened a port: the parts of `chrome.runtime.MessageSender` the server
 * reads. The value given to your service code is Chrome's own object, so it
 * may hold more fields.
 */
export interface Sender {
  /** ID of the extension that opened the port. */
  id?: string;
  /** URL of the page or frame that opened the port. */
  url?: string;
  /** Origin of the page or frame that opened the port (Chrome 80+). */
  origin?: string;
  /** Frame that opened the port; 0 is the tab's top frame. */
  frameId?: number;
  /** Document that opened the port. */
  documentId?: string;
  /** Tab that opened the port: set for content scripts and web pages. */
  tab?: { id?: number; url?: string; windowId?: number };
}

/** An event of a port or of chrome.runtime. */
export interface RuntimeEvent<T extends (...args: never[]) => void> {
  addListener(callback: T): void;
  removeListener(callback: T): void;
}

/** One end of a `chrome.runtime.Port`. */
export interface Port {
  readonly name: string;
  readonly sender?: Sender;
  postMessage(message: unknown): void;
  disconnect(): void;
  readonly onMessage: RuntimeEvent<(message: unknown, port: Port) => void>;
  readonly onDisconnect: RuntimeEvent<(port: Port) => void>;
}

/** The manifest fields this package reads. */
export interface Manifest {
  message_serialization?: string;
}

/** What the transport needs from chrome.runtime. */
export interface ClientRuntime {
  /** ID of the extension this code runs in; undefined on web pages. */
  readonly id?: string;
  /** Set while an onDisconnect listener runs, when the port broke. */
  readonly lastError?: { message?: string } | undefined;
  connect(extensionId?: string | { name?: string }, connectInfo?: { name?: string }): Port;
  getManifest?(): Manifest;
}

/** What serveServiceWorker needs from chrome.runtime. */
export interface ServerRuntime {
  readonly id?: string;
  readonly onConnect: RuntimeEvent<(port: Port) => void>;
  /** Present when the manifest allows outside callers (externally_connectable). */
  readonly onConnectExternal?: RuntimeEvent<(port: Port) => void>;
  getManifest?(): Manifest;
}

/** chrome.runtime of the current context, if there is one. */
export function globalRuntime(): (ClientRuntime & Partial<ServerRuntime>) | undefined {
  const chrome = (globalThis as { chrome?: { runtime?: ClientRuntime & Partial<ServerRuntime> } }).chrome;
  return chrome?.runtime;
}

/**
 * Whether this extension sends messages with the structured clone algorithm
 * (manifest key `message_serialization`, Chrome 148+). Web pages have no
 * manifest to read, so they answer false.
 */
export function usesStructuredClone(runtime: { getManifest?(): Manifest } | undefined): boolean {
  try {
    return runtime?.getManifest?.()?.message_serialization === "structured_clone";
  } catch {
    return false;
  }
}
