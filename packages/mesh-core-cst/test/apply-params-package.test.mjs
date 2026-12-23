import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { Cbor, CborBytes } from "@harmoniclabs/cbor";
import { parseUPLC } from "@harmoniclabs/uplc";

const require = createRequire(import.meta.url);
// Flat UPLC 1.1.0 identity function.
const identity = "010100200101";

function appliedBody(script) {
  const outer = Cbor.parse(Buffer.from(script, "hex"));
  assert.ok(outer instanceof CborBytes);
  const inner = Cbor.parse(outer.bytes);
  assert.ok(inner instanceof CborBytes);
  const { body } = parseUPLC(inner.bytes, "flat");
  return body;
}

for (const format of ["esm", "cjs"]) {
  const { applyParamsToScript } =
    format === "esm"
      ? await import("@meshsdk/core-cst")
      : require("@meshsdk/core-cst");

  for (const length of [0, 63, 64, 65, 96, 128, 129, 256]) {
    test(`${format} preserves a ${length}-byte script parameter`, () => {
      const bytes = Buffer.from(Array.from({ length }, (_, i) => i));
      const hex = bytes.toString("hex");
      const result = applyParamsToScript(identity, [hex]);
      assert.equal(
        Buffer.from(appliedBody(result).arg.value.bytes).toString("hex"),
        hex,
      );
    });
  }

  test(`${format} preserves nested bytes when applying a second parameter`, () => {
    const hex = "ab".repeat(96);
    const param = { alternative: 128, fields: [new Map([[hex, [hex]]])] };
    const first = applyParamsToScript(identity, [param]);
    const result = applyParamsToScript(first, ["1234"]);
    const { func, arg } = appliedBody(result);
    const nested = func.arg.value;
    assert.equal(nested.constr, 128n);
    const [pair] = nested.fields[0].map;
    assert.equal(Buffer.from(pair.fst.bytes).toString("hex"), hex);
    assert.equal(Buffer.from(pair.snd.list[0].bytes).toString("hex"), hex);
    assert.equal(Buffer.from(arg.value.bytes).toString("hex"), "1234");
  });

  // 2^512 takes 65 bytes: a chunk of 64 and a chunk of 1
  const over64 = `5f584001${"00".repeat(63)}4100ff`;

  for (const [name, value, cbor] of [
    ["2^64 - 1", 2n ** 64n - 1n, "1bffffffffffffffff"],
    ["-(2^64)", -(2n ** 64n), "3bffffffffffffffff"],
    ["2^64", 2n ** 64n, "c249010000000000000000"],
    ["-(2^64) - 1", -(2n ** 64n) - 1n, "c349010000000000000000"],
    ["2^512 - 1", 2n ** 512n - 1n, `c25840${"ff".repeat(64)}`],
    ["2^512", 2n ** 512n, `c2${over64}`],
    ["-(2^512) - 1", -(2n ** 512n) - 1n, `c3${over64}`],
  ]) {
    test(`${format} preserves the integer script parameter ${name}`, () => {
      const result = applyParamsToScript(identity, [value]);
      assert.ok(result.includes(cbor));
      assert.equal(appliedBody(result).arg.value.int, value);
    });
  }

  test(`${format} keeps a large integer when applying a second parameter`, () => {
    const first = applyParamsToScript(identity, [[2n ** 512n]]);
    const result = applyParamsToScript(first, ["1234"]);
    assert.ok(result.includes(`c2${over64}`));
  });
}
