/**
 * Plutus data in the Mesh form. A map is a `Map`, which holds one entry per key, or `{ pairs }`,
 * the map written as its key-value pairs, which keeps every pair in its order, a repeated key
 * included (see `mPairs`).
 */
export type Data =
  | string
  | number
  | bigint
  | Array<Data>
  | Map<Data, Data>
  | { pairs: Array<[Data, Data]> }
  | {
      alternative: number;
      fields: Array<Data>;
    };
