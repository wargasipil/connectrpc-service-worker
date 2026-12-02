// Loads the example extension into Chromium and calls its service worker
// from an extension page, a content script and websites. Websites are
// served by Playwright itself (context.route), so no network is used:
//   https://allowed.example   in externally_connectable and allowOrigins
//   https://listed.example    in externally_connectable only
//   https://unlisted.example  in neither
// Both builds run: JSON messages (Chrome's default) and structured clone.

import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

type Outcome = { ok: true; value: unknown } | { ok: false; code: string; message: string };

const dist = (p: string) => fileURLToPath(new URL(`../example/dist/${p}`, import.meta.url));

/** Runs one of the example's calls (example/src/calls.ts) in the page. */
function call(page: Page, expression: string): Promise<Outcome> {
  return page.evaluate(`window.example.${expression}`) as Promise<Outcome>;
}

for (const variant of ["extension", "extension-structured-clone"] as const) {
  test.describe(variant, () => {
    let context: BrowserContext;
    let extensionId: string;

    test.beforeAll(async () => {
      const path = dist(variant);
      context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        args: [`--disable-extensions-except=${path}`, `--load-extension=${path}`],
      });
      const html = await readFile(dist("site/index.html"), "utf8");
      const js = await readFile(dist("site/site.js"), "utf8");
      await context.route(/^https:\/\/(allowed|listed|unlisted)\.example\//, (route) => {
        const url = new URL(route.request().url());
        return url.pathname === "/site.js"
          ? route.fulfill({ contentType: "text/javascript", body: js })
          : route.fulfill({ contentType: "text/html", body: html });
      });
      let [worker] = context.serviceWorkers();
      worker ??= await context.waitForEvent("serviceworker");
      extensionId = new URL(worker.url()).host;
    });

    test.afterAll(async () => {
      await context?.close();
    });

    async function extensionPage(): Promise<Page> {
      const page = await context.newPage();
      await page.goto(`chrome-extension://${extensionId}/popup.html`);
      await page.waitForFunction(() => "example" in window);
      return page;
    }

    async function site(host: string): Promise<Page> {
      const page = await context.newPage();
      await page.goto(`https://${host}/?extension=${extensionId}`);
      await page.waitForFunction(() => "example" in window);
      return page;
    }

    test("an extension page makes unary and streaming calls", async () => {
      const page = await extensionPage();
      expect(await call(page, `say("hello")`)).toEqual({
        ok: true,
        value: {
          sentence: "hello",
          external: false,
          origin: `chrome-extension://${extensionId}`,
          tabId: expect.any(Number),
          url: `chrome-extension://${extensionId}/popup.html`,
        },
      });
      expect(await call(page, "count(5, 10)")).toEqual({ ok: true, value: [1, 2, 3, 4, 5] });
      expect(await call(page, "echo(3 * 1024 * 1024 + 7)")).toEqual({ ok: true, value: true });
    });

    test("errors keep their code and message", async () => {
      const page = await extensionPage();
      expect(await call(page, `fail("permission_denied", "nope")`)).toEqual({ ok: false, code: "PermissionDenied", message: "nope" });
      expect(await call(page, "sleep(5000, 200)")).toMatchObject({ ok: false, code: "DeadlineExceeded" });
      expect(await call(page, "upload()")).toMatchObject({ ok: false, code: "Unimplemented" });
    });

    test("a content script calls as part of the extension", async () => {
      const page = await context.newPage();
      await page.goto("https://allowed.example/");
      const handle = await page.waitForFunction(() => document.documentElement.dataset.contentScript);
      const outcome = JSON.parse((await handle.jsonValue()) as string) as Outcome & { value: { tabId: number } };
      expect(outcome).toEqual({
        ok: true,
        value: {
          sentence: "from a content script",
          external: false,
          origin: "https://allowed.example",
          tabId: expect.any(Number),
          url: "https://allowed.example/",
        },
      });
      expect(outcome.value.tabId).toBeGreaterThan(0);
    });

    test("an allowed website calls as an external caller", async () => {
      const page = await site("allowed.example");
      expect(await call(page, `say("from the web")`)).toMatchObject({
        ok: true,
        value: { sentence: "from the web", external: true, origin: "https://allowed.example" },
      });
      expect(await call(page, "count(3, 0)")).toEqual({ ok: true, value: [1, 2, 3] });
      expect(await call(page, "echo(100 * 1024)")).toEqual({ ok: true, value: true });
    });

    test("a listed website that is not in allowOrigins is refused", async () => {
      const page = await site("listed.example");
      expect(await call(page, `say("x")`)).toEqual({
        ok: false,
        code: "PermissionDenied",
        message: "https://listed.example is not allowed to call this extension",
      });
    });

    test("an unlisted website can't reach the extension", async () => {
      const page = await site("unlisted.example");
      expect(await call(page, `say("x")`)).toMatchObject({ ok: false, code: "Unavailable" });
    });

    test("a stream fails when the service worker stops, and the next call starts it again", async () => {
      const page = await extensionPage();
      // `void`: evaluate() would otherwise wait for the stream to finish.
      await page.evaluate(`void (window.pending = window.example.count(1000, 50))`);
      await page.waitForTimeout(300);
      const cdp = await context.newCDPSession(page);
      await cdp.send("ServiceWorker.enable");
      await cdp.send("ServiceWorker.stopAllWorkers");
      expect(await page.evaluate("window.pending")).toEqual({
        ok: false,
        code: "Unavailable",
        message: expect.stringContaining("the service worker closed the call"),
      });
      expect(await call(page, `say("after the restart")`)).toMatchObject({ ok: true, value: { sentence: "after the restart" } });
    });
  });
}
