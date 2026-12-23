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

  for (const [mode, options] of [
    ["", undefined],
    [" legacy", { legacyEncoding: true }],
  ]) {
    const label = `${format}${mode}`;

    for (const length of [0, 63, 64, 65, 96, 128, 129, 256]) {
      test(`${label} preserves a ${length}-byte script parameter`, () => {
        const bytes = Buffer.from(Array.from({ length }, (_, i) => i));
        const hex = bytes.toString("hex");
        const result = applyParamsToScript(identity, [hex], "Mesh", options);
        assert.equal(
          Buffer.from(appliedBody(result).arg.value.bytes).toString("hex"),
          hex,
        );
      });
    }

    test(`${label} preserves nested bytes when applying a second parameter`, () => {
      const hex = "ab".repeat(96);
      const param = { alternative: 128, fields: [new Map([[hex, [hex]]])] };
      const first = applyParamsToScript(identity, [param], "Mesh", options);
      const result = applyParamsToScript(first, ["1234"], "Mesh", options);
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
      test(`${label} preserves the integer script parameter ${name}`, () => {
        const result = applyParamsToScript(identity, [value], "Mesh", options);
        assert.ok(result.includes(cbor));
        assert.equal(appliedBody(result).arg.value.int, value);
      });
    }

    test(`${label} keeps a large integer when applying a second parameter`, () => {
      const first = applyParamsToScript(
        identity,
        [[2n ** 512n]],
        "Mesh",
        options,
      );
      const result = applyParamsToScript(first, ["1234"], "Mesh", options);
      assert.ok(result.includes(`c2${over64}`));
    });
  }

  // the data constant of a script, as its flat bytes: length, CBOR, end
  const constant = (cbor) =>
    (cbor.length / 2).toString(16).padStart(2, "0") + cbor + "00";
  const legacy = { legacyEncoding: true };

  for (const [name, param, type, asGiven, old] of [
    ["a map", new Map([["aa", 1n]]), "Mesh", "a141aa01", "bf41aa01ff"],
    ["-24", -24n, "Mesh", "37", "3817"],
    ["-(2^32)", -(2n ** 32n), "Mesh", "3affffffff", "3b00000000ffffffff"],
    ["a definite list", "820102", "CBOR", "820102", "9f0102ff"],
    ["a wide head", "1805", "CBOR", "1805", "05"],
  ]) {
    test(`${format} writes ${name} as given unless legacyEncoding`, () => {
      const given = applyParamsToScript(identity, [param], type);
      const rewritten = applyParamsToScript(identity, [param], type, legacy);
      assert.ok(given.includes(constant(asGiven)));
      assert.ok(rewritten.includes(constant(old)));
    });
  }

  test(`${format} leaves the constants of a script as they are`, () => {
    const map = new Map([["aa", 1n]]);
    const oldScript = applyParamsToScript(identity, [map], "Mesh", legacy);
    const newScript = applyParamsToScript(identity, [map]);
    assert.ok(
      applyParamsToScript(oldScript, []).includes(constant("bf41aa01ff")),
    );
    assert.ok(
      applyParamsToScript(newScript, []).includes(constant("a141aa01")),
    );
    assert.equal(
      applyParamsToScript(newScript, [], "Mesh", legacy),
      applyParamsToScript(oldScript, [], "Mesh", legacy),
    );
  });

  // the ledger refuses a byte string of over 64 bytes in one piece
  const long = `5841${"ab".repeat(65)}`;
  for (const [name, given] of [
    ["byte string", long],
    ["bignum", `c2${long}`],
  ]) {
    test(`${format} refuses a ${name} with an over-long piece`, () => {
      for (const options of [undefined, legacy]) {
        assert.throws(
          () => applyParamsToScript(identity, [given], "CBOR", options),
          /exceeds 64 bytes/,
        );
      }
    });
  }
}
