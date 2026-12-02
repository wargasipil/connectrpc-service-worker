// The popup: calls the service worker when a button is pressed.

import { createServiceWorkerTransport } from "@wargasipil/connectrpc-service-worker";
import { exampleCalls } from "./calls.js";

const example = exampleCalls(createServiceWorkerTransport());
window.example = example;

const out = document.getElementById("out")!;
const show = (value: unknown) => {
  out.textContent = JSON.stringify(value, null, 2);
};

document.getElementById("say")!.addEventListener("click", async () => {
  show(await example.say("hello from the popup"));
});
document.getElementById("count")!.addEventListener("click", async () => {
  show(await example.count(5, 200));
});
document.getElementById("fail")!.addEventListener("click", async () => {
  show(await example.fail("permission_denied", "this method always fails"));
});
