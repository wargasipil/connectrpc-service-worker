// A content script: calls the service worker as part of the extension, and
// leaves the result on the page for the end-to-end tests.

import { createServiceWorkerTransport } from "@wargasipil/connectrpc-service-worker";
import { exampleCalls } from "./calls.js";

const example = exampleCalls(createServiceWorkerTransport());

void example.say("from a content script").then((outcome) => {
  document.documentElement.dataset.contentScript = JSON.stringify(outcome);
});
