# Development

## Layout

```
src/             the package
  client.ts      createServiceWorkerTransport: Connect's transport over a port, one port per call
  server.ts      serveServiceWorker: port messages -> Connect router handlers
  wire.ts        the port messages, checking them, bytes as base64 or raw
  caller.ts      callerKey
  runtime.ts     the chrome.runtime types the package needs
test/            unit tests (node:test) against a fake chrome.runtime (fake-runtime.ts)
example/         an extension that serves ExampleService, plus a website that calls it
  proto/         example.proto; `npm run generate` writes example/gen
  src/           background (service worker), popup, content script, site
  build.mjs      bundles example/dist with esbuild, from the built package in dist/
e2e/             Playwright tests that load example/dist into Chromium
docs/            protocol.md: the messages, lifecycle and error codes
```

## Scripts

| Script | |
|---|---|
| `npm run build` | Compiles `src/` to `dist/` (ESM, `.d.ts`, source maps). |
| `npm run typecheck` | Type-checks `src/`, `test/` and `example/`. |
| `npm test` | Unit tests. They need no browser. |
| `npm run generate` | Regenerates `example/gen` from `example/proto` (buf + protoc-gen-es). |
| `npm run example:build` | Builds the example into `example/dist`. Run `npm run build` first. |
| `npm run test:e2e` | Builds everything, then runs the Playwright tests in Chromium. |
| `npm run check` | All of the above: what to run before a release. |

The end-to-end tests need Playwright's Chromium once: `npx playwright install chromium`.
They use `channel: "chromium"`, since branded Chrome no longer loads unpacked
extensions from the command line. Websites are served by Playwright itself
(`context.route`), so the tests use no network.

## The fake chrome.runtime

`test/fake-runtime.ts` copies messages the way Chrome does (JSON, or
structured clone), delivers them later and in order, fires `onDisconnect`
only on the other end, throws on a disconnected port, and closes a port
nobody listens to with "Receiving end does not exist". When Chrome behaves
differently from the fake, fix the fake first, then add an e2e test that
shows the real behaviour.

## Releasing

1. Update `CHANGELOG.md`: move the Unreleased notes under the new version.
2. Bump the version: `npm version <patch|minor|major> --no-git-tag-version`.
3. Run `npm run check`.
4. Look at what would be published: `npm pack --dry-run`. It should list only
   `dist/`, `src/` (for the source maps), `README.md`, `LICENSE`,
   `CHANGELOG.md` and `package.json`.
5. Commit, tag `v<version>`, and push both.
6. `npm publish`. The package is scoped, and `publishConfig.access` is
   `public`, so it is published publicly. It needs an npm account with publish
   rights on the `@wargasipil` scope (`npm login`).
