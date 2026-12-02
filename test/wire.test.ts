import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  chunks,
  decodePayload,
  encodePayload,
  headersToList,
  listToHeaders,
  parseClientMessage,
  parseServerMessage,
  rawPayloads,
} from "../src/wire.js";

describe("wire", () => {
  it("reads valid messages and refuses malformed ones", () => {
    assert.deepEqual(parseClientMessage({ t: "call", v: 1, path: "/a/B", header: [["x", "y"]] }), {
      t: "call",
      v: 1,
      path: "/a/B",
      header: [["x", "y"]],
    });
    assert.deepEqual(parseClientMessage({ t: "ping", extra: 1 }), { t: "ping" });
    for (const bad of [null, 1, "x", {}, { t: "call", v: 1, path: "/a" }, { t: "call", v: 1, path: "/a", header: [["x"]] }, { t: "data", d: 5 }, { t: "nope" }]) {
      assert.equal(parseClientMessage(bad), undefined, JSON.stringify(bad));
    }
    assert.deepEqual(parseServerMessage({ t: "head", status: 200, header: [] }), { t: "head", status: 200, header: [] });
    assert.equal(parseServerMessage({ t: "head", status: "200", header: [] }), undefined);
    assert.equal(parseServerMessage({ t: "error", code: "internal" }), undefined);
    // A Uint8Array after JSON serialization is a plain object: not a payload.
    assert.equal(parseServerMessage(JSON.parse(JSON.stringify({ t: "data", d: new Uint8Array([1]) }))), undefined);
  });

  it("round-trips bytes as base64 and raw", () => {
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    const b64 = encodePayload(bytes, false);
    assert.equal(b64, "AAEC/f7/");
    assert.deepEqual(decodePayload(b64), bytes);
    assert.equal(encodePayload(bytes, true), bytes);
  });

  it("copies a raw view that is part of a bigger buffer", () => {
    const big = new Uint8Array(100);
    const view = big.subarray(10, 20);
    const sent = encodePayload(view, true) as Uint8Array;
    assert.notEqual(sent, view);
    assert.equal(sent.buffer.byteLength, 10);
  });

  it("splits bytes into pieces", () => {
    const bytes = new Uint8Array(10).map((_, i) => i);
    assert.deepEqual([...chunks(bytes, 4)].map((c) => [...c]), [[0, 1, 2, 3], [4, 5, 6, 7], [8, 9]]);
    assert.equal([...chunks(bytes, 10)].length, 1);
    assert.equal([...chunks(new Uint8Array(0), 4)].length, 1);
  });

  it("turns headers into pairs and back", () => {
    const h = new Headers({ "Content-Type": "application/proto", "x-a": "1" });
    const list = headersToList(h);
    assert.deepEqual(list, [["content-type", "application/proto"], ["x-a", "1"]]);
    assert.equal(listToHeaders(list).get("x-a"), "1");
    assert.throws(() => listToHeaders([["bad name", "x"]]));
  });

  it("resolves the payload encoding", () => {
    assert.equal(rawPayloads("auto", false), false);
    assert.equal(rawPayloads("auto", true), true);
    assert.equal(rawPayloads("base64", true), false);
    assert.equal(rawPayloads("raw", false), true);
  });
});
