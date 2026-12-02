# Example extension

A Manifest V3 extension that serves `ExampleService`
([proto](proto/example/v1/example.proto)) from its service worker, and calls
it from:

- the popup (`src/popup.ts`): buttons for a unary call, a stream and an error;
- a content script (`src/content.ts`) on `https://allowed.example` and
  `https://listed.example`;
- a website (`src/site.ts`, `site/index.html`), as an outside caller.

The service worker (`src/background.ts`) allows outside calls only from
`https://allowed.example`. `https://listed.example` is in the manifest's
`externally_connectable` too, so it can reach the extension, but its calls
are refused with `permission_denied`. These `.example` hosts don't exist; the
end-to-end tests serve them with Playwright.

## Build and load

From the package folder:

```sh
npm install
npm run build          # the package, into dist/
npm run example:build  # the example, into example/dist/
```

`example/dist` then holds:

| Folder | |
|---|---|
| `extension/` | The extension, with Chrome's default JSON messages. |
| `extension-structured-clone/` | The same, with `"message_serialization": "structured_clone"` (Chrome 148+). |
| `site/` | The website page and its script. |

In Chrome, open `chrome://extensions`, turn on **Developer mode**, choose
**Load unpacked** and pick `example/dist/extension`. Click the extension's
icon: the popup's buttons call the service worker.

`src/calls.ts` wraps each call so it returns `{ ok, value }` or
`{ ok: false, code, message }`; the popup and the website expose it as
`window.example`, which the end-to-end tests call.
