import assert from "node:assert/strict";
import test from "node:test";
import { localEndpoint } from "../server/endpoint.ts";

test("prefer the owner socket on hosts without a local credential file", () => {
  assert.deepEqual(localEndpoint({ listen: "127.0.0.1:6767", ownerEndpoint: "/tmp/paseo-owner.sock" }), {
    address: "/tmp/paseo-owner.sock", needsCredential: false,
  });
});

test("legacy hosts still use the local credential on loopback", () => {
  assert.deepEqual(localEndpoint({ listen: "0.0.0.0:6767" }), {
    address: "127.0.0.1:6767", needsCredential: true,
  });
  assert.throws(() => localEndpoint({ listen: "example.com:6767" }), /local listener/);
  assert.throws(() => localEndpoint({ listen: "127.0.0.1:6767", ownerEndpoint: "example.com:6767" }), /local listener/);
});
