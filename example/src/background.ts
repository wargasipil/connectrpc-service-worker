// The extension's service worker: serves ExampleService to the popup, the
// content script, and the website https://allowed.example.

import { Code, ConnectError, type ConnectRouter } from "@connectrpc/connect";
import { codeFromString } from "@connectrpc/connect/protocol-connect";
import { callerKey, serveServiceWorker } from "@wargasipil/connectrpc-service-worker";
import { ExampleService } from "../gen/example/v1/example_pb.js";

function routes(router: ConnectRouter) {
  router.service(ExampleService, {
    say(req, ctx) {
      const caller = ctx.values.get(callerKey);
      return {
        sentence: req.sentence,
        caller: {
          external: caller?.external ?? false,
          origin: caller?.origin ?? "",
          tabId: caller?.sender.tab?.id ?? 0,
          url: caller?.sender.url ?? "",
        },
      };
    },
    async *count(req, ctx) {
      for (let n = 1; n <= req.to; n++) {
        if (req.intervalMs > 0) await sleep(req.intervalMs, ctx.signal);
        if (n === req.failAt) throw new ConnectError(`failed at ${n}`, Code.Aborted);
        yield { number: n };
      }
    },
    fail(req) {
      throw new ConnectError(req.message, codeFromString(req.code) ?? Code.Unknown);
    },
    async sleep(req, ctx) {
      await sleep(req.durationMs, ctx.signal);
      return {};
    },
    echo(req) {
      return { data: req.data };
    },
    // Upload and Chat are not implemented: the transport refuses client
    // streaming and bidirectional methods before they reach the service worker.
  });
}

// At the top level, so Chrome delivers the connection that woke the worker.
serveServiceWorker({
  routes,
  allowOrigins: ["https://allowed.example"],
});

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
