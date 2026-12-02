// A website calling the extension. The extension's ID comes from the page's
// URL (?extension=<id>); a real site would have it built in.

import { createServiceWorkerTransport } from "@wargasipil/connectrpc-service-worker";
import { exampleCalls } from "./calls.js";

const extensionId = new URLSearchParams(location.search).get("extension") ?? "";
const example = exampleCalls(createServiceWorkerTransport({ extensionId }));
window.example = example;

document.getElementById("say")!.addEventListener("click", async () => {
  document.getElementById("out")!.textContent = JSON.stringify(await example.say("hello from a website"), null, 2);
});
