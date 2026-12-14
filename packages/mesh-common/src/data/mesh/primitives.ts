import { Data } from "../../types";
import { MConStr0, mConStr0, MConStr1, mConStr1 } from "./constructors";

/**
 * The Mesh Data boolean
 */
export type MBool = MConStr0<[]> | MConStr1<[]>;

/**
 * Aiken alias
 * The Mesh Data map written as its key-value pairs, in their order, where a key may repeat
 */
export type MPairs<K extends Data = Data, V extends Data = Data> = {
  pairs: [K, V][];
};

/**
 * The utility function to create a Mesh Data boolean
 * @param b boolean value
 * @returns The Mesh Data boolean object
 */
export const mBool = (b: boolean): MBool =>
  b ? mConStr1<[]>([]) : mConStr0<[]>([]);

/**
 * The utility function to create a Mesh Data map from its key-value pairs, keeping every pair in
 * its order, a repeated key included (a `Map` holds one entry per key)
 * @param pairs The key-value pairs of the map, in order
 * @returns The Mesh Data pairs object
 */
export const mPairs = <P extends [Data, Data]>(
  pairs: P[],
): MPairs<P[0], P[1]> => ({ pairs });

/**
 * Converting a hex string into a BuiltinByteString Array, with max 32 bytes on each items
 * @param hexString The hex string to be converted into BuiltinByteString Array
 * @returns The BuiltinByteString Array representation of the hex string
 */
export const mStringToPlutusBSArray = (hexString: string): string[] => {
  const chunks = [];
  for (let i = 0; i < hexString.length; i += 64) {
    const chunk = hexString.substring(i, i + 64);
    chunks.push(chunk);
  }
  return chunks;
};

/**
 * Converting BuiltinByteString Array into a single string
 * @param bsArray The BuiltinByteString Array to be converted into a single string
 * @returns The string representation of the BuiltinByteString Array
 */
export const mPlutusBSArrayToString = (bsArray: string[]): string => {
  return bsArray.join("");
};
