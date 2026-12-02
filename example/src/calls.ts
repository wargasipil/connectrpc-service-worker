// The calls the popup, the content script and the website make. Each returns
// { ok: true, value } or { ok: false, code, message } instead of throwing, so
// the end-to-end tests can read the result with page.evaluate().

import { Code, ConnectError, createClient, type Transport } from "@connectrpc/connect";
import { ExampleService } from "../gen/example/v1/example_pb.js";

export type Outcome<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

export type ExampleCalls = ReturnType<typeof exampleCalls>;

declare global {
  interface Window {
    example: ExampleCalls;
  }
}

export function exampleCalls(transport: Transport) {
  const client = createClient(ExampleService, transport);
  return {
    /** Unary: the sentence back, and who the service worker thinks called. */
    say: (sentence: string) =>
      outcome(async () => {
        const { caller, ...res } = await client.say({ sentence });
        return {
          sentence: res.sentence,
          external: caller?.external ?? false,
          origin: caller?.origin ?? "",
          tabId: caller?.tabId ?? 0,
          url: caller?.url ?? "",
        };
      }),

    /** Server streaming: the numbers 1 to `to`, one every `intervalMs`. */
    count: (to: number, intervalMs: number) =>
      outcome(async () => {
        const numbers: number[] = [];
        for await (const m of client.count({ to, intervalMs })) numbers.push(m.number);
        return numbers;
      }),

    /** An error from the service, with the given code ("not_found", ...). */
    fail: (code: string, message: string) =>
      outcome(async () => {
        await client.fail({ code, message });
        return null;
      }),

    /** A call that takes `durationMs`, with a deadline of `timeoutMs`. */
    sleep: (durationMs: number, timeoutMs: number) =>
      outcome(async () => {
        await client.sleep({ durationMs }, { timeoutMs });
        return null;
      }),

    /** Sends `size` bytes and checks they come back unchanged. */
    echo: (size: number) =>
      outcome(async () => {
        const data = new Uint8Array(size);
        for (let i = 0; i < size; i++) data[i] = (i * 7) % 251;
        const res = await client.echo({ data });
        return res.data.length === size && res.data.every((b, i) => b === data[i]);
      }),

    /** Client streaming, which the transport refuses with unimplemented. */
    upload: () =>
      outcome(async () => {
        const res = await client.upload(
          (async function* () {
            yield { chunk: "a" };
          })(),
        );
        return res.count;
      }),
  };
}

async function outcome<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (e) {
    const err = ConnectError.from(e);
    return { ok: false, code: Code[err.code], message: err.rawMessage };
  }
}
