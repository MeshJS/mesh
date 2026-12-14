import {
  builtinByteString,
  Data,
  integer,
  mPairs,
  value,
} from "@meshsdk/common";
import {
  applyParamsToScript,
  fromBuilderToPlutusData,
  fromJsonToPlutusData,
  resolveDataHash,
  toPlutusData,
} from "@meshsdk/core-cst";

/*
 * The `bytes` of Plutus data in the JSON form are hex of whole bytes, in either case: anything
 * else is refused, its text quoted nowhere, never read up to its first bad digit or with its last
 * digit dropped (which would make of `abc` the bytes `ab`, and of `zz` no bytes).
 */

const MESSAGE =
  "Malformed bytes field in Plutus data, expected hex of whole bytes";

/** `bytes` that are not hex of whole bytes, each with a run of it a message would show */
const BAD: [string, string][] = [
  ["abc", "abc"],
  ["zz", "zz"],
  ["abzz", "abzz"],
  ["zzab", "zzab"],
  ["ab cd", "ab cd"],
  ["0xab", "0xab"],
  [`d8799f${"01".repeat(40)}f`, "d8799f0101"],
  ["ABC", "ABC"],
];

/** Each placed alone, in a constructor's fields, in a list, as a map's key and as its value */
const placed = (bytes: string): [string, object][] => [
  ["alone", { bytes }],
  ["in a constructor", { constructor: 0, fields: [{ bytes }] }],
  ["in a list", { list: [{ int: 1 }, { bytes }] }],
  ["a map's key", { map: [{ k: { bytes }, v: { int: 1 } }] }],
  ["a map's value", { map: [{ k: { int: 1 }, v: { bytes } }] }],
];

const refusal = (run: () => unknown): Error => {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a refusal");
};

describe("The bytes of Plutus data in the JSON form", () => {
  it("are refused when not hex of whole bytes, alone and nested, quoting none of them", () => {
    for (const [bytes, shown] of BAD)
      for (const [where, json] of placed(bytes)) {
        const at = [bytes, where];
        for (const run of [
          () => fromJsonToPlutusData(json),
          () => fromBuilderToPlutusData({ type: "JSON", content: json }),
          () =>
            fromBuilderToPlutusData({
              type: "JSON",
              content: JSON.stringify(json),
            }),
        ]) {
          const error = refusal(run);
          expect([at, error.message]).toEqual([at, MESSAGE]);
          expect([at, error.message.includes(shown)]).toEqual([at, false]);
        }
      }
  });

  it("are refused as a parameter applied to a script in the JSON form", () => {
    const script =
      "584501000032323232323222533300432323253330073370e900018041baa0011324a2600c0022c60120026012002600600229309b2b118021baa0015734aae7555cf2ba157441";
    for (const bytes of ["123", "zz"])
      expect(() => applyParamsToScript(script, [{ bytes }], "JSON")).toThrow(
        MESSAGE,
      );
    // Hex of whole bytes as before
    expect(
      applyParamsToScript(script, [builtinByteString("1234")], "JSON"),
    ).toBe(
      "584f584d010000332323232323222533300432323253330073370e900018041baa0011324a2600c0022c60120026012002600600229309b2b118021baa0015734aae7555cf2ba157449801034212340001",
    );
  });

  it("are read as before when hex of whole bytes, in either case, empty or long", () => {
    const cases: [object, string][] = [
      [{ bytes: "abcd" }, "42abcd"],
      [{ bytes: "ABCD" }, "42abcd"],
      [{ bytes: "aBcD" }, "42abcd"],
      [{ bytes: "" }, "40"],
      [
        { bytes: "ab".repeat(100) },
        `5f5840${"ab".repeat(64)}5824${"ab".repeat(36)}ff`,
      ],
      [
        {
          constructor: 1,
          fields: [
            { list: [{ bytes: "00ff" }] },
            { map: [{ k: { bytes: "AA" }, v: { bytes: "" } }] },
          ],
        },
        "d87a9f9f4200ffffa141aa40ff",
      ],
    ];
    for (const [json, cbor] of cases) {
      expect([json, fromJsonToPlutusData(json).toCbor().toString()]).toEqual([
        json,
        cbor,
      ]);
      expect([
        json,
        fromBuilderToPlutusData({ type: "JSON", content: JSON.stringify(json) })
          .toCbor()
          .toString(),
      ]).toEqual([json, cbor]);
    }
  });
});

/*
 * A map of Mesh data is a `Map`, which holds one entry per key, or `{ pairs }` (`mPairs`), which
 * keeps every pair in its order, a repeated key included, as a map of the JSON form does.
 */

const PAIRS_MESSAGE =
  "Malformed pairs in Mesh data, expected an array of pairs, each an array of a key and a value";

describe("A map of Mesh data", () => {
  it("given as pairs keeps every pair in its order, a repeated key included, as the JSON form writes it", () => {
    const cases: [Data, object, string][] = [
      [
        mPairs([
          [1, 2],
          [1, 3],
        ]),
        {
          map: [
            { k: { int: 1 }, v: { int: 2 } },
            { k: { int: 1 }, v: { int: 3 } },
          ],
        },
        "a201020103",
      ],
      [
        mPairs([
          ["aa", 1],
          ["bb", 2],
          ["aa", 3],
        ]),
        {
          map: [
            { k: { bytes: "aa" }, v: { int: 1 } },
            { k: { bytes: "bb" }, v: { int: 2 } },
            { k: { bytes: "aa" }, v: { int: 3 } },
          ],
        },
        "a341aa0141bb0241aa03",
      ],
      // In a constructor, with a map given as pairs as the repeated key
      [
        {
          alternative: 0,
          fields: [
            mPairs([
              [mPairs([[7, "aa"]]), [1]],
              [mPairs([[7, "aa"]]), [2]],
            ]),
          ],
        },
        {
          constructor: 0,
          fields: [
            {
              map: [
                {
                  k: { map: [{ k: { int: 7 }, v: { bytes: "aa" } }] },
                  v: { list: [{ int: 1 }] },
                },
                {
                  k: { map: [{ k: { int: 7 }, v: { bytes: "aa" } }] },
                  v: { list: [{ int: 2 }] },
                },
              ],
            },
          ],
        },
        "d8799fa2a10741aa9f01ffa10741aa9f02ffff",
      ],
      [mPairs([]), { map: [] }, "a0"],
    ];
    for (const [mesh, json, cbor] of cases) {
      expect([cbor, toPlutusData(mesh).toCbor().toString()]).toEqual([
        cbor,
        cbor,
      ]);
      expect([
        cbor,
        fromBuilderToPlutusData({ type: "Mesh", content: mesh })
          .toCbor()
          .toString(),
      ]).toEqual([cbor, cbor]);
      expect([cbor, fromJsonToPlutusData(json).toCbor().toString()]).toEqual([
        cbor,
        cbor,
      ]);
    }
  });

  it("given as pairs refuses a pair that is not an array of a key and a value, alone and nested", () => {
    const bad: unknown[] = [
      [1],
      [1, 2, 3],
      [],
      1,
      "aa",
      { 0: 1, 1: 2, length: 2 },
      new Map([[1, 2]]),
      [1, undefined],
      [undefined, 1],
      // A key left out: an array of length 2 with a hole
      [, 1],
      undefined,
      null,
    ];
    for (const pair of bad) {
      expect(() => toPlutusData({ pairs: [[1, 2], pair] } as Data)).toThrow(
        PAIRS_MESSAGE,
      );
      expect(() => toPlutusData([{ pairs: [pair] } as Data])).toThrow(
        PAIRS_MESSAGE,
      );
    }
    // A pair left out: an array of pairs with a hole
    expect(() =>
      toPlutusData({ pairs: [[1, 2], , [3, 4]] } as unknown as Data),
    ).toThrow(PAIRS_MESSAGE);
  });

  it("given as pairs refuses pairs that are not an array", () => {
    for (const pairs of ["aa", 1, null, undefined, {}, new Map([[1, 2]])]) {
      expect(() => toPlutusData({ pairs } as unknown as Data)).toThrow(
        PAIRS_MESSAGE,
      );
      expect(() =>
        toPlutusData({
          alternative: 0,
          fields: [{ pairs }],
        } as unknown as Data),
      ).toThrow(PAIRS_MESSAGE);
    }
  });

  it("given as a Map holds one pair per key", () => {
    // The Map keeps the last value set for a key
    expect(
      toPlutusData(
        new Map([
          [1, 2],
          [1, 3],
        ]),
      )
        .toCbor()
        .toString(),
    ).toBe("a10103");
    expect(
      toPlutusData(
        new Map<Data, Data>([
          ["aa", 1],
          ["bb", 2],
        ]),
      )
        .toCbor()
        .toString(),
    ).toBe("a241aa0141bb02");
  });
});

/*
 * The integers of Plutus data in the JSON form are read exactly from JSON text, past 2^53 too
 * (below about 1.8 × 10^308), as the object form with a bigint writes them: as CBOR major type 0
 * or 1 from -(2^64) to 2^64 - 1, else as tag 2 (n) or tag 3 (-1 - n) over the big-endian bytes of
 * n, in chunks of 64 bytes past 64 of them. A number in JSON text whose form does not give an
 * exact integer is refused: one read as a JavaScript number that is not a safe integer, and one
 * of more than 15 characters with a fraction or an exponent; the one exception is a fraction too
 * small for a JavaScript number, read as 0. In an object, a JavaScript number is the exact value
 * it holds, as before.
 */

/** Integers past 2^53, each with its CBOR */
const BIG: [bigint, string][] = [
  [2n ** 60n + 1n, "1b1000000000000001"],
  [2n ** 64n + 1n, "c249010000000000000001"],
  [-(2n ** 64n + 1n), "c349010000000000000000"],
  [2n ** 70n, "c249400000000000000000"],
  [-(2n ** 70n), "c3493fffffffffffffffff"],
  // 66 bytes: a chunk of 64 and one of 2
  [2n ** 520n, `c25f584001${"00".repeat(63)}420000ff`],
];

/** The integer `int`, of CBOR `cbor`, placed alone, in a constructor's fields, in a list, as a
 * map's key and as its value: as an object, as JSON text and as CBOR */
const placedInt = (
  int: bigint,
  cbor: string,
): [string, object, string, string][] => [
  ["alone", { int }, `{"int":${int}}`, cbor],
  [
    "in a constructor",
    { constructor: 0, fields: [{ int }] },
    `{"constructor":0,"fields":[{"int":${int}}]}`,
    `d8799f${cbor}ff`,
  ],
  [
    "in a list",
    { list: [{ int: 1 }, { int }] },
    `{"list":[{"int":1},{"int":${int}}]}`,
    `9f01${cbor}ff`,
  ],
  [
    "a map's key",
    { map: [{ k: { int }, v: { int: 1 } }] },
    `{"map":[{"k":{"int":${int}},"v":{"int":1}}]}`,
    `a1${cbor}01`,
  ],
  [
    "a map's value",
    { map: [{ k: { int: 1 }, v: { int } }] },
    `{"map":[{"k":{"int":1},"v":{"int":${int}}}]}`,
    `a101${cbor}`,
  ],
];

const INEXACT =
  "Malformed JSON text of Plutus data, an integer cannot be read exactly from the form it is written in: write it out in plain digits";

const notInteger = (field: string) =>
  `Malformed ${field} field in Plutus data, a number must be an integer`;

/** A script that takes parameters, as CBOR */
const PARAMETRIC_SCRIPT =
  "584501000032323232323222533300432323253330073370e900018041baa0011324a2600c0022c60120026012002600600229309b2b118021baa0015734aae7555cf2ba157441";

describe("The integers of Plutus data in the JSON form", () => {
  it("are read exactly from JSON text past 2^53, alone and nested, as the object form with a bigint writes them", () => {
    for (const [value, int] of BIG)
      for (const [where, object, text, cbor] of placedInt(value, int)) {
        const at = [`${value}`, where];
        for (const content of [text, object])
          expect([
            at,
            fromBuilderToPlutusData({ type: "JSON", content })
              .toCbor()
              .toString(),
          ]).toEqual([at, cbor]);
        expect([at, resolveDataHash(text, "JSON")]).toEqual([
          at,
          resolveDataHash(object, "JSON"),
        ]);
        expect([at, resolveDataHash(text, "JSON")]).toEqual([
          at,
          resolveDataHash(cbor, "CBOR"),
        ]);
      }
  });

  it("read a constructor from JSON text as before", () => {
    expect(
      fromBuilderToPlutusData({
        type: "JSON",
        content: '{"constructor":0,"fields":[]}',
      })
        .toCbor()
        .toString(),
    ).toBe("d87980");
  });

  it("are read exactly from JSON text in plain digits while their size stays below about 1.8 × 10^308, and refused past it", () => {
    // 2^1023, of 308 digits: 128 bytes, in two chunks of 64
    const cbor = `c25f5840${"80"}${"00".repeat(63)}5840${"00".repeat(64)}ff`;
    expect(
      fromBuilderToPlutusData({
        type: "JSON",
        content: `{"int":${2n ** 1023n}}`,
      })
        .toCbor()
        .toString(),
    ).toBe(cbor);
    expect(
      fromBuilderToPlutusData({
        type: "JSON",
        content: `{"int":-${2n ** 1023n}}`,
      })
        .toCbor()
        .toString(),
    ).toBe(
      toPlutusData(-(2n ** 1023n))
        .toCbor()
        .toString(),
    );
    for (const digits of [`1${"0".repeat(309)}`, `-${"9".repeat(400)}`])
      expect(() =>
        fromBuilderToPlutusData({ type: "JSON", content: `{"int":${digits}}` }),
      ).toThrow(SyntaxError);
  });

  it("are refused in JSON text written in a form that does not give the integer exactly, alone and nested, with a plain Error", () => {
    for (const text of [
      // Read as the nearest JavaScript number, 99999999999999991611392
      '{"int":1e23}',
      '{"int":-1e23}',
      // Past 2^53, exact as a JavaScript number, yet not told apart from an inexact one
      '{"int":1e16}',
      '{"int":1.5}',
      '{"int":-0.25}',
      // More than 15 characters with a fraction or an exponent
      '{"int":1.0000000000000000}',
      '{"int":12345678901234567e0}',
      '{"int":-1.50000000000000e+20}',
      '{"constructor":1e23,"fields":[]}',
      '{"constructor":0,"fields":[{"int":2.5}]}',
      '{"list":[{"int":1},{"int":1e300}]}',
      '{"map":[{"k":{"int":1e20},"v":{"int":1}}]}',
      '{"map":[{"k":{"int":1},"v":{"int":1.0000000000000001}}]}',
    ]) {
      const error = refusal(() =>
        fromBuilderToPlutusData({ type: "JSON", content: text }),
      );
      expect([text, error.constructor, error.message]).toEqual([
        text,
        Error,
        INEXACT,
      ]);
      expect([
        text,
        refusal(() => resolveDataHash(text, "JSON")).message,
      ]).toEqual([text, INEXACT]);
    }
  });

  it("are read from JSON text written with a fraction or an exponent in at most 15 characters when the value is a safe integer, and a fraction too small for a JavaScript number as 0", () => {
    const cases: [string, string][] = [
      ['{"int":1e3}', "1903e8"],
      ['{"int":1.5e1}', "0f"],
      ['{"int":-2.0}', "21"],
      ['{"int":1e15}', "1b00038d7ea4c68000"],
      ['{"int":1e-400}', "00"],
      ['{"int":-1e-400}', "00"],
      ['{"constructor":1E0,"fields":[]}', "d87a80"],
    ];
    for (const [text, cbor] of cases)
      expect([
        text,
        fromBuilderToPlutusData({ type: "JSON", content: text })
          .toCbor()
          .toString(),
      ]).toEqual([text, cbor]);
  });

  it("are refused in JSON text whose object repeats a key, alone and nested", () => {
    for (const text of [
      '{"int":1,"int":2}',
      '{"int":1,"int":1}',
      '{"constructor":0,"fields":[],"constructor":1}',
      '{"list":[{"bytes":"aa","bytes":"bb"}]}',
      '{"map":[{"k":{"int":1},"v":{"int":2},"v":{"int":3}}]}',
    ]) {
      const error = refusal(() =>
        fromBuilderToPlutusData({ type: "JSON", content: text }),
      );
      expect([text, error instanceof SyntaxError]).toEqual([text, true]);
      expect([text, error.message]).toEqual([
        text,
        expect.stringContaining("Duplicate key"),
      ]);
    }
  });

  it("are taken from an object as the exact value of a JavaScript number, past 2^53 too, as before", () => {
    const cases: [object, string][] = [
      [{ int: 2 ** 60 }, "1b1000000000000000"],
      [{ int: -(2 ** 60) }, "3b0fffffffffffffff"],
      [{ int: 2 ** 64 }, "c249010000000000000000"],
      [{ int: 1e21 }, "c2493635c9adc5dea00000"],
      // The value of the JavaScript number 1e23, 99999999999999991611392
      [{ int: 1e23 }, "c24a152d02c7e14af6000000"],
      [{ list: [{ int: 2 ** 60 }] }, "9f1b1000000000000000ff"],
      [
        { map: [{ k: { int: 2 ** 63 }, v: { int: 1 } }] },
        "a11b800000000000000001",
      ],
      [{ constructor: 2 ** 60, fields: [] }, "d866821b100000000000000080"],
    ];
    for (const [content, cbor] of cases) {
      expect([
        content,
        fromBuilderToPlutusData({ type: "JSON", content }).toCbor().toString(),
      ]).toEqual([content, cbor]);
      expect([
        content,
        fromJsonToPlutusData(content).toCbor().toString(),
      ]).toEqual([content, cbor]);
      expect([content, resolveDataHash(content, "JSON")]).toEqual([
        content,
        resolveDataHash(cbor, "CBOR"),
      ]);
    }
  });

  it("are taken from what value and integer write, as before", () => {
    // A quantity of 10^18, which `value` writes as a JavaScript number past 2^53
    const tokens = value([
      { unit: `${"ab".repeat(28)}6d657368`, quantity: "1000000000000000000" },
    ]);
    const cbor = `a1581c${"ab".repeat(28)}a1446d6573681b0de0b6b3a7640000`;
    expect(
      fromBuilderToPlutusData({ type: "JSON", content: tokens })
        .toCbor()
        .toString(),
    ).toBe(cbor);
    expect(resolveDataHash(tokens, "JSON")).toBe(
      "16f0c7496bd9b61b0f689138ae89e21a9250f30fef86183ef55dcfd65408cfa8",
    );
    expect(resolveDataHash(tokens, "JSON")).toBe(resolveDataHash(cbor, "CBOR"));
    // 10^18 as an integer: the hash it has always had
    expect(resolveDataHash(integer(1e18), "JSON")).toBe(
      "7a39c9ff6a6b05f6999e7b225adadf26c64a453c7f1adda80cca95c53a02c586",
    );
    expect(resolveDataHash(integer(1e18), "JSON")).toBe(
      resolveDataHash("1b0de0b6b3a7640000", "CBOR"),
    );
    expect(
      applyParamsToScript(PARAMETRIC_SCRIPT, [integer(1e18)], "JSON"),
    ).toBe(
      applyParamsToScript(PARAMETRIC_SCRIPT, ["1b0de0b6b3a7640000"], "CBOR"),
    );
  });

  it("are refused from an object as a JavaScript number that is not an integer", () => {
    const cases: [object, string][] = [
      [{ int: 1.5 }, "int"],
      [{ int: NaN }, "int"],
      [{ int: Infinity }, "int"],
      [{ list: [{ int: -0.5 }] }, "int"],
      [{ constructor: 0.5, fields: [] }, "constructor"],
    ];
    for (const [content, field] of cases)
      expect(() => fromBuilderToPlutusData({ type: "JSON", content })).toThrow(
        notInteger(field),
      );
  });

  it("are taken as before as a safe integer, a bigint or a string", () => {
    const cases: [object | string, string][] = [
      ['{"int":1e3}', "1903e8"],
      ['{"int":-1}', "20"],
      [{ int: 2 ** 53 - 1 }, "1b001fffffffffffff"],
      [{ int: -(2 ** 53 - 1) }, "3b001ffffffffffffe"],
      [{ int: 2n ** 60n + 1n }, "1b1000000000000001"],
      [{ int: "1152921504606846977" }, "1b1000000000000001"],
      [{ constructor: 2n ** 60n, fields: [] }, "d866821b100000000000000080"],
    ];
    for (const [content, cbor] of cases)
      expect([
        content,
        fromBuilderToPlutusData({ type: "JSON", content }).toCbor().toString(),
      ]).toEqual([content, cbor]);
  });

  it("are refused with a SyntaxError when the JSON text holding them is malformed", () => {
    expect(() =>
      fromBuilderToPlutusData({ type: "JSON", content: '{"int":' }),
    ).toThrow(SyntaxError);
  });
});
