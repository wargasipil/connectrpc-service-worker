// ExampleService as the tests serve it. It records what the server saw, so
// tests can check that cancelling a call reaches the service worker.

import { Code, ConnectError, type ConnectRouter, type HandlerContext } from "@connectrpc/connect";
import { codeFromString } from "@connectrpc/connect/protocol-connect";
import { ExampleService } from "../example/gen/example/v1/example_pb.js";
import { callerKey } from "../src/index.js";

export interface ServerLog {
  /** Methods whose handler saw its signal abort, with the reason's message. */
  aborted: { method: string; reason: string }[];
  /** Request headers named x-test-*, per call. */
  headers: Record<string, string>[];
}

export function newServerLog(): ServerLog {
  return { aborted: [], headers: [] };
}

export function exampleRoutes(log: ServerLog = newServerLog()) {
  return (router: ConnectRouter) =>
    router.service(ExampleService, {
      say(req, ctx) {
        recordHeaders(log, ctx);
        const caller = ctx.values.get(callerKey);
        ctx.responseHeader.set("x-said", req.sentence);
        ctx.responseTrailer.set("x-trailer", "done");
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
        try {
          for (let n = 1; n <= req.to; n++) {
            if (req.intervalMs > 0) await sleep(req.intervalMs, ctx.signal);
            if (n === req.failAt) throw new ConnectError(`failed at ${n}`, Code.Aborted);
            yield { number: n };
          }
        } finally {
          if (ctx.signal.aborted) log.aborted.push({ method: "count", reason: reasonOf(ctx.signal) });
        }
      },
      fail(req) {
        throw new ConnectError(req.message, codeFromString(req.code) ?? Code.Unknown, { "x-detail": "from fail" });
      },
      async sleep(req, ctx) {
        try {
          await sleep(req.durationMs, ctx.signal);
        } catch (e) {
          log.aborted.push({ method: "sleep", reason: reasonOf(ctx.signal) });
          throw e;
        }
        return {};
      },
      echo(req) {
        return { data: req.data };
      },
      async upload(requests) {
        let count = 0;
        for await (const _ of requests) count++;
        return { count };
      },
      async *chat(requests) {
        for await (const r of requests) yield { text: r.text };
      },
    });
}

function recordHeaders(log: ServerLog, ctx: HandlerContext): void {
  const seen: Record<string, string> = {};
  ctx.requestHeader.forEach((value, name) => {
    if (name.startsWith("x-test-")) seen[name] = value;
  });
  log.headers.push(seen);
}

function reasonOf(signal: AbortSignal): string {
  const r: unknown = signal.reason;
  return r instanceof Error ? r.message : String(r);
}

/** Waits ms, or rejects with the signal's reason when it aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Polls until check() is true, or fails after ms. */
export async function eventually(check: () => boolean, ms = 1000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("condition not met in time");
    await sleep(5);
  }
}
