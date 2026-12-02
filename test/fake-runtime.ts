// A stand-in for chrome.runtime that behaves like Chrome's ports where this
// package depends on it:
// - messages are copied as JSON (Chrome's default) or by structured clone
//   ("message_serialization": "structured_clone"),
// - they arrive later, in order, after anything posted before,
// - disconnect() fires onDisconnect on the other end only,
// - postMessage on a disconnected port throws,
// - connecting with no onConnect listener disconnects the port with
//   lastError "Could not establish connection. Receiving end does not exist."
//   (lastError is set only while onDisconnect listeners run).

import type { ClientRuntime, Port, Sender, ServerRuntime } from "../src/index.js";

type Listener = (...args: never[]) => void;

export class FakeEvent<T extends Listener> {
  readonly listeners: T[] = [];
  addListener(callback: T): void {
    this.listeners.push(callback);
  }
  removeListener(callback: T): void {
    const i = this.listeners.indexOf(callback);
    if (i >= 0) this.listeners.splice(i, 1);
  }
  emit(...args: Parameters<T>): void {
    for (const l of [...this.listeners]) l(...args);
  }
}

export interface LoggedMessage {
  /** "toServer" for caller -> service worker, "toClient" for the answer. */
  direction: "toServer" | "toClient";
  message: unknown;
}

export class FakePort implements Port {
  other!: FakePort;
  connected = true;
  readonly onMessage = new FakeEvent<(message: unknown, port: Port) => void>();
  readonly onDisconnect = new FakeEvent<(port: Port) => void>();

  constructor(
    private readonly hub: FakeExtension,
    readonly name: string,
    readonly side: "client" | "server",
    readonly sender?: Sender,
  ) {}

  postMessage(message: unknown): void {
    if (!this.connected) throw new Error("Attempting to use a disconnected port object");
    const copy = this.hub.copy(message);
    this.hub.log.push({ direction: this.side === "client" ? "toServer" : "toClient", message: copy });
    const target = this.other;
    this.hub.later(() => {
      if (target.connected) target.onMessage.emit(copy, target);
    });
  }

  disconnect(): void {
    if (!this.connected) return;
    this.connected = false;
    const target = this.other;
    this.hub.later(() => {
      if (!target.connected) return;
      target.connected = false;
      target.onDisconnect.emit(target);
    });
  }
}

export interface FakeExtensionOptions {
  id?: string;
  serialization?: "json" | "structured_clone";
}

/** One installed extension: its service worker's runtime, and runtimes for callers. */
export class FakeExtension {
  readonly id: string;
  readonly serialization: "json" | "structured_clone";
  readonly log: LoggedMessage[] = [];
  /** Server-side ends of every port opened to this extension. */
  readonly serverPorts: FakePort[] = [];
  lastError: { message: string } | undefined;

  readonly onConnect = new FakeEvent<(port: Port) => void>();
  readonly onConnectExternal = new FakeEvent<(port: Port) => void>();

  constructor(options: FakeExtensionOptions = {}) {
    this.id = options.id ?? "abcdefghijklmnopabcdefghijklmnop";
    this.serialization = options.serialization ?? "json";
  }

  copy(message: unknown): unknown {
    return this.serialization === "json" ? JSON.parse(JSON.stringify(message ?? null)) : structuredClone(message);
  }

  later(fn: () => void): void {
    setTimeout(fn, 0);
  }

  /** chrome.runtime as the service worker sees it. */
  serverRuntime(): ServerRuntime {
    const manifest = { message_serialization: this.serialization === "json" ? undefined : this.serialization };
    return {
      id: this.id,
      onConnect: this.onConnect,
      onConnectExternal: this.onConnectExternal,
      getManifest: () => manifest,
    };
  }

  /** chrome.runtime of one of the extension's pages (popup, side panel, options). */
  pageRuntime(page = "popup.html"): ClientRuntime {
    return this.callerRuntime({ id: this.id, url: `chrome-extension://${this.id}/${page}`, origin: `chrome-extension://${this.id}` }, true);
  }

  /** chrome.runtime of a content script running in a tab. */
  contentScriptRuntime(pageUrl: string, tabId = 7): ClientRuntime {
    return this.callerRuntime({ id: this.id, url: pageUrl, origin: new URL(pageUrl).origin, frameId: 0, tab: { id: tabId, url: pageUrl } }, true);
  }

  /** chrome.runtime of a web page listed in externally_connectable: no id, no manifest. */
  webPageRuntime(pageUrl: string, tabId = 9): ClientRuntime {
    return this.callerRuntime({ url: pageUrl, origin: new URL(pageUrl).origin, frameId: 0, tab: { id: tabId, url: pageUrl } }, false);
  }

  /** Chrome stopping the service worker: every open port to it closes. */
  stopServiceWorker(): void {
    for (const p of this.serverPorts) p.disconnect();
  }

  /** Messages of one type sent in one direction. */
  count(direction: LoggedMessage["direction"], type: string): number {
    return this.log.filter((m) => m.direction === direction && (m.message as { t?: string } | null)?.t === type).length;
  }

  private callerRuntime(sender: Sender, insideExtension: boolean): ClientRuntime {
    const hub = this;
    const manifest = { message_serialization: this.serialization === "json" ? undefined : this.serialization };
    const runtime: ClientRuntime = {
      id: insideExtension ? this.id : undefined,
      get lastError() {
        return hub.lastError;
      },
      connect(a?: string | { name?: string }, b?: { name?: string }): Port {
        const extensionId = typeof a === "string" ? a : undefined;
        const info = typeof a === "string" ? b : a;
        if (!insideExtension && extensionId === undefined) {
          throw new Error("chrome.runtime.connect() called from a webpage must specify an Extension ID (string) for its first argument.");
        }
        const external = !insideExtension || (extensionId !== undefined && extensionId !== hub.id);
        const name = info?.name ?? "";
        const client = new FakePort(hub, name, "client");
        const server = new FakePort(hub, name, "server", { ...sender, ...(insideExtension ? { id: hub.id } : {}) });
        client.other = server;
        server.other = client;
        const event = external ? hub.onConnectExternal : hub.onConnect;
        if ((extensionId !== undefined && extensionId !== hub.id) || event.listeners.length === 0) {
          // Chrome closes the port when nobody is listening.
          client.connected = true;
          hub.later(() => {
            if (!client.connected) return;
            client.connected = false;
            hub.lastError = { message: "Could not establish connection. Receiving end does not exist." };
            try {
              client.onDisconnect.emit(client);
            } finally {
              hub.lastError = undefined;
            }
          });
          return client;
        }
        hub.serverPorts.push(server);
        hub.later(() => event.emit(server));
        return client;
      },
    };
    if (insideExtension) runtime.getManifest = () => manifest;
    return runtime;
  }
}
