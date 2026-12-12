import { HexBlob } from "@cardano-sdk/util";
import JSONBig from "json-bigint";

import {
  BuilderData,
  Data,
  PlutusDataPrototype,
  toBytes,
} from "@meshsdk/common";

import { plutusDataToPrototype } from "../tx-prototype-from-cbor/plutus-data";
import {
  ConstrPlutusData,
  DatumHash,
  PlutusData,
  PlutusList,
  PlutusMap,
} from "../types";

/** Mesh data given as `{ pairs }`: a map written as its key-value pairs, in their order */
const isPairsData = (data: object): data is { pairs: Array<[Data, Data]> } =>
  "pairs" in data;

const PAIRS_MESSAGE =
  "Malformed pairs in Mesh data, expected an array of pairs, each an array of a key and a value";

/** Reads JSON text with every integer exact. A number written in more than 15 characters is read
 * as a bigint when it is plain digits, with a minus sign or without, and is refused when it has a
 * fraction or an exponent. A number written in at most 15 characters is read as a JavaScript
 * number, which `parseJsonText` refuses unless it is a safe integer: plain digits, and a fraction
 * or exponent form whose value is a safe integer, such as 1e3, are read exactly, and an exponent
 * form past 2^53, such as 1e23, is refused. The one inexact case is a fraction too small for a
 * JavaScript number, such as 1e-400, which is read as 0, as JSON.parse reads it. A number of
 * about 1.8 × 10^308 or more, or as far below zero, is refused in any form. An object that
 * repeats a key, or has a key holding `__proto__`, is refused. The parser takes a few forms JSON
 * does not allow: leading zeros, a point with no digit after it and a minus sign with a point
 * right after it (-.5), read as their value, and
 * control characters as whitespace or in strings. The key `constructor` of Plutus data in the
 * JSON form is kept, which the parser refuses by default */
const exactJson = JSONBig({
  strict: true,
  useNativeBigInt: true,
  constructorAction: "preserve",
});

const INEXACT_JSON_INTEGER =
  "Malformed JSON text of Plutus data, an integer cannot be read exactly from the form it is written in: write it out in plain digits";

/** Refuses each JavaScript number in what the parser read that is not a safe integer: an
 * integer past 2^53 in an exponent form such as 1e23 is read as the nearest JavaScript number,
 * which may be another integer, and a number with a fraction is no integer at all */
const refuseInexactNumbers = (value: unknown): void => {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error(INEXACT_JSON_INTEGER);
  } else if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) refuseInexactNumbers(item);
  }
};

/** JSON text as an object, every integer in it exact (`exactJson`); malformed text is a
 * `SyntaxError`, and a number that cannot be read exactly as an integer is refused */
const parseJsonText = (text: string): object => {
  let parsed: unknown;
  try {
    parsed = exactJson.parse(text);
  } catch (error) {
    // BigInt refuses a number of more than 15 characters with a fraction or an exponent
    if (error instanceof SyntaxError) throw new Error(INEXACT_JSON_INTEGER);
    if (error instanceof Error) throw error;
    // The parser throws a plain object for malformed text, not an Error
    const message = (error as { message?: unknown } | null)?.message;
    throw new SyntaxError(
      typeof message === "string" ? message : "Malformed JSON text",
    );
  }
  refuseInexactNumbers(parsed);
  return parsed as object;
};

export const toPlutusData = (data: Data): PlutusData => {
  const toPlutusList = (data: Data[]) => {
    const plutusList = new PlutusList();
    data.forEach((element) => {
      plutusList.add(toPlutusData(element));
    });
    return plutusList;
  };

  switch (typeof data) {
    case "string":
      return PlutusData.newBytes(toBytes(data));
    case "number":
      return PlutusData.newInteger(BigInt(data));
    case "bigint":
      return PlutusData.newInteger(BigInt(data));
    case "object":
      if (data instanceof Array) {
        const plutusList = toPlutusList(data);
        return PlutusData.newList(plutusList);
      } else if (data instanceof Map) {
        const plutusMap = new PlutusMap();
        data.forEach((value, key) => {
          plutusMap.insert(toPlutusData(key), toPlutusData(value));
        });
        return PlutusData.newMap(plutusMap);
      } else if (isPairsData(data)) {
        if (!Array.isArray(data.pairs)) throw new Error(PAIRS_MESSAGE);
        // Every pair is inserted in its order: the map keeps each key object it is given, so a
        // repeated key stays
        const plutusMap = new PlutusMap();
        for (const pair of data.pairs as unknown[]) {
          if (
            !Array.isArray(pair) ||
            pair.length !== 2 ||
            pair[0] === undefined ||
            pair[1] === undefined
          ) {
            throw new Error(PAIRS_MESSAGE);
          }
          plutusMap.insert(toPlutusData(pair[0]), toPlutusData(pair[1]));
        }
        return PlutusData.newMap(plutusMap);
      } else {
        return PlutusData.newConstrPlutusData(
          new ConstrPlutusData(
            BigInt(data.alternative),
            toPlutusList(data.fields),
          ),
        );
      }
  }
};

type ConstrPlutusDataJson = {
  constructor: number | bigint | string;
  fields: object[];
};

const isConstrPlutusDataJson = (data: object): data is ConstrPlutusDataJson => {
  return (
    typeof data === "object" &&
    "constructor" in data &&
    (typeof data.constructor === "number" ||
      typeof data.constructor === "bigint" ||
      typeof data.constructor === "string") &&
    "fields" in data &&
    Array.isArray(data.fields)
  );
};

type KeyValuePlutusDataJson = {
  k: object;
  v: object;
};

/** Hex of whole bytes, in either case; the empty text is no bytes */
const HEX_BYTES = /^(?:[0-9a-fA-F]{2})*$/;

/** An integer of Plutus data in the JSON form, in its `field`: a JavaScript number is read as the
 * exact value it holds, past 2^53 too, and one with a fraction is refused; a bigint and a string
 * are read as before. JSON text holds no number that is not a safe integer (`parseJsonText`) */
const jsonInteger = (
  value: number | bigint | string,
  field: string,
): bigint => {
  if (typeof value === "number" && !Number.isInteger(value)) {
    throw new Error(
      `Malformed ${field} field in Plutus data, a number must be an integer`,
    );
  }
  return BigInt(value);
};

function isMapPlutusDataJson(data: any) {
  return typeof data === "object" && Array.isArray(data);
}

function isKeyValuePlutusDataJson(data: any): data is KeyValuePlutusDataJson {
  return (
    typeof data === "object" &&
    "k" in data &&
    typeof data.k === "object" &&
    "v" in data &&
    typeof data.v === "object"
  );
}

export const fromJsonToPlutusData = (data: object): PlutusData => {
  if (isConstrPlutusDataJson(data)) {
    const plutusList = new PlutusList();
    data.fields.map((val) => {
      plutusList.add(fromJsonToPlutusData(val));
    });
    const plutusConstrData = new ConstrPlutusData(
      jsonInteger(data.constructor, "constructor"),
      plutusList,
    );
    return PlutusData.newConstrPlutusData(plutusConstrData);
  } else if ("int" in data && Object.keys(data).length === 1) {
    if (
      typeof data.int === "bigint" ||
      typeof data.int === "number" ||
      typeof data.int === "string"
    ) {
      return PlutusData.newInteger(jsonInteger(data.int, "int"));
    } else {
      throw new Error(
        "Malformed int field in Plutus data, expected one of bigint, number or string",
      );
    }
  } else if ("bytes" in data && Object.keys(data).length === 1) {
    if (typeof data.bytes === "string") {
      // Hex of whole bytes, in either case: Buffer.from drops an odd last digit and stops at the
      // first character that is not hex. The message quotes none of it
      if (!HEX_BYTES.test(data.bytes)) {
        throw new Error(
          "Malformed bytes field in Plutus data, expected hex of whole bytes",
        );
      }
      return PlutusData.newBytes(Buffer.from(data.bytes, "hex"));
    } else {
      throw new Error("Malformed bytes field in Plutus data, expected string");
    }
  } else if ("list" in data && Object.keys(data).length === 1) {
    if (Array.isArray(data.list)) {
      const plutusList = new PlutusList();
      data.list.map((val) => {
        plutusList.add(fromJsonToPlutusData(val));
      });
      return PlutusData.newList(plutusList);
    } else {
      throw new Error("Malformed list field in Plutus data, expected list");
    }
  } else if ("map" in data && Object.keys(data).length === 1) {
    if (isMapPlutusDataJson(data.map)) {
      const plutusMap = new PlutusMap();
      data.map.forEach((val) => {
        if (isKeyValuePlutusDataJson(val)) {
          plutusMap.insert(
            fromJsonToPlutusData(val.k),
            fromJsonToPlutusData(val.v),
          );
        } else {
          throw new Error("Malformed key value pair in Plutus data map");
        }
      });
      return PlutusData.newMap(plutusMap);
    } else {
      console.log(data);
      throw new Error("Malformed map field in Plutus data");
    }
  } else {
    throw new Error("Malformed Plutus data json");
  }
};

export const fromBuilderToPlutusData = (data: BuilderData): PlutusData => {
  if (data.type === "Mesh") {
    return toPlutusData(data.content);
  } else if (data.type === "CBOR") {
    return PlutusData.fromCbor(HexBlob(data.content));
  } else if (data.type === "JSON") {
    let content: object;
    if (typeof data.content === "string") {
      content = parseJsonText(data.content);
    } else {
      content = data.content;
    }
    return fromJsonToPlutusData(content);
  } else {
    throw new Error(
      "Malformed builder data, expected types of, Mesh, CBOR or JSON",
    );
  }
};

/** Plutus data in the JSON form, from its prototype shape: an integer and a constructor's index
 * as bigints, bytes in lower case hex, and a map with every pair it holds, in their order */
const prototypeToJson = (data: PlutusDataPrototype): object => {
  switch (data.type) {
    case "CONSTR":
      return {
        constructor: data.alternative,
        fields: data.fields.map(prototypeToJson),
      };
    case "MAP":
      return {
        map: data.value.map(([k, v]) => ({
          k: prototypeToJson(k),
          v: prototypeToJson(v),
        })),
      };
    case "LIST":
      return { list: data.value.map(prototypeToJson) };
    case "INTEGER":
      return { int: data.value };
    case "BYTES":
      return { bytes: data.value };
  }
};

/** Plutus data in the JSON form, read from its bytes: a map shows every pair it holds, in their
 * order, a repeated key with each of its own values, and an integer past 64 bits is read as its
 * tag says */
export const fromPlutusDataToJson = (data: PlutusData): object =>
  prototypeToJson(plutusDataToPrototype(data));

const datumCborToJson = <T = any>(datumCbor: string): T => {
  const parsedDatum = PlutusData.fromCbor(HexBlob(datumCbor));
  return fromPlutusDataToJson(parsedDatum) as T;
};
export const parseDatumCbor = <T = any>(datumCbor: string): T => {
  return datumCborToJson(datumCbor) as T;
};

export const parseInlineDatum = <T extends { inline_datum?: string }, X>(
  utxo: T,
): X => {
  const datumCbor: string = utxo.inline_datum || "";
  return datumCborToJson(datumCbor) as X;
};

export const deserializeDataHash = (dataHash: string): DatumHash =>
  DatumHash(dataHash);

export const deserializePlutusData = (plutusData: string): PlutusData =>
  PlutusData.fromCbor(HexBlob(plutusData));
