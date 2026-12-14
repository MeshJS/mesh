import {
  bool,
  byteString,
  integer,
  mBool,
  mPairs,
  mPlutusBSArrayToString,
  mStringToPlutusBSArray,
  pairs,
} from "@meshsdk/common";

import { serializeData } from "./common";

describe("Plutus data type", () => {
  describe("bool", () => {
    test("bool - true", () => {
      const [meshCbor, jsonCbor] = serializeData(mBool(true), bool(true));
      expect(meshCbor).toBe(jsonCbor);
    });
    test("bool - false", () => {
      const [meshCbor, jsonCbor] = serializeData(mBool(false), bool(false));
      expect(meshCbor).toBe(jsonCbor);
    });
  });

  describe("pairs", () => {
    test("mPairs builds { pairs }, in the order given", () => {
      expect(
        mPairs([
          [1, 2],
          [1, 3],
        ]),
      ).toEqual({
        pairs: [
          [1, 2],
          [1, 3],
        ],
      });
      expect(mPairs([])).toEqual({ pairs: [] });
    });
    test("pairs - a repeated key keeps each pair", () => {
      const [meshCbor, jsonCbor] = serializeData(
        mPairs([
          ["aa", 1],
          ["aa", 2],
        ]),
        pairs([
          [byteString("aa"), integer(1)],
          [byteString("aa"), integer(2)],
        ]),
      );
      expect(meshCbor).toBe(jsonCbor);
      expect(meshCbor).toBe("a241aa0141aa02");
    });
  });
});

describe("String List of byte array conversion", () => {
  const testString =
    "baefdc6c5b191be372a794cd8d40d839ec0dbdd3c28957267dc8170074657374696e676e657777616c2e616461baefdc6c5b191be372a794cd8d40d839ec0dbdd3c28957267dc8170074657374696e676e657777616c2e616461baefdc6c5b191be372a794cd8d40d839ec0dbdd3c28957267dc8170074657374696e676e657777616c2e616461";
  const testList: string[] = [
    "baefdc6c5b191be372a794cd8d40d839ec0dbdd3c28957267dc8170074657374",
    "696e676e657777616c2e616461baefdc6c5b191be372a794cd8d40d839ec0dbd",
    "d3c28957267dc8170074657374696e676e657777616c2e616461baefdc6c5b19",
    "1be372a794cd8d40d839ec0dbdd3c28957267dc8170074657374696e676e6577",
    "77616c2e616461",
  ];

  test("stringToPlutusBSArray", () => {
    const result = mStringToPlutusBSArray(testString);
    expect(JSON.stringify(testList)).toBe(JSON.stringify(result));
  });
  test("plutusBSArrayToString", () => {
    const result = mPlutusBSArrayToString(testList);
    expect(result).toBe(testString);
  });
});
