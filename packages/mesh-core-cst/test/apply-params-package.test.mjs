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
      assert.equal(appliedBody(result).argTerm.value.bytes.toString(), hex);
    });
  }

  test(`${format} preserves nested bytes when applying a second parameter`, () => {
    const hex = "ab".repeat(96);
    const param = { alternative: 128, fields: [new Map([[hex, [hex]]])] };
    const first = applyParamsToScript(identity, [param]);
    const result = applyParamsToScript(first, ["1234"]);
    const { funcTerm, argTerm } = appliedBody(result);
    const nested = funcTerm.argTerm.value;
    assert.equal(nested.constr, 128n);
    const [pair] = nested.fields[0].map;
    assert.equal(pair.fst.bytes.toString(), hex);
    assert.equal(pair.snd.list[0].bytes.toString(), hex);
    assert.equal(argTerm.value.bytes.toString(), "1234");
  });
}
