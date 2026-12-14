import {
  Cardano,
  Crypto,
  getTransactionOutputs,
  getTransactionValidityInterval,
  HexBlob,
  Serialization,
} from "@meshsdk/core-cst";

/** An empty transaction with the given validity interval, as CBOR hex */
const txWith = (validity: {
  invalidBefore?: number;
  invalidHereafter?: number;
}): string => {
  const body = new Serialization.TransactionBody(
    Serialization.CborSet.fromCore([], Serialization.TransactionInput.fromCore),
    [],
    0n,
  );
  if (validity.invalidBefore !== undefined)
    body.setValidityStartInterval(Cardano.Slot(validity.invalidBefore));
  if (validity.invalidHereafter !== undefined)
    body.setTtl(Cardano.Slot(validity.invalidHereafter));
  return new Serialization.Transaction(
    body,
    new Serialization.TransactionWitnessSet(),
  ).toCbor();
};

describe("getTransactionValidityInterval", () => {
  it("reads both bounds", () => {
    expect(
      getTransactionValidityInterval(
        txWith({ invalidBefore: 10, invalidHereafter: 20 }),
      ),
    ).toEqual({ invalidBefore: 10, invalidHereafter: 20 });
  });

  it("leaves out a bound the transaction does not set", () => {
    expect(
      getTransactionValidityInterval(txWith({ invalidHereafter: 20 })),
    ).toEqual({ invalidHereafter: 20 });
    expect(getTransactionValidityInterval(txWith({}))).toEqual({});
  });

  it("tells a zero start from none", () => {
    expect(
      getTransactionValidityInterval(txWith({ invalidBefore: 0 })),
    ).toEqual({ invalidBefore: 0 });
  });
});

const ADDRESS =
  "addr_test1qpvx0sacufuypa2k4sngk7q40zc5c4npl337uusdh64kv0uafhxhu32dys6pvn6wlw8dav6cmp4pmtv7cc3yel9uu0nq93swx9";

/** Inline datums whose bytes a datum written anew from its value would not keep: 0, dropped as
 * no datum at all, 0 written in two bytes, 1 written as a big number, bytes written in a chunk,
 * and -(2^64) - 1, which a tag 3 read as -n makes -(2^64) */
const DATUMS = ["00", "1800", "c24101", "5f41aaff", "c349010000000000000000"];

/** Native script references whose bytes a script written anew from its value would not keep: a
 * time lock with its slot, 1000, in four bytes, and `any` of a list of indefinite length */
const SCRIPT_REFS = ["820082051a000003e8", "820082029fff"];

const blake = (hex: string) => Crypto.blake2b.hash(HexBlob(hex), 32).toString();

/** A transaction, as CBOR hex, with an output of 2 ada to `ADDRESS` for each of `outputs`:
 * `{ inline }` holds that datum inline, `{ hash }` that datum hash, and `{}` no datum; with
 * `scriptRef`, the output holds that script, given as CBOR, as its reference script */
const txPaying = (
  outputs: (({ inline: string } | { hash: string } | {}) & {
    scriptRef?: string;
  })[],
) => {
  const txOutputs = outputs.map((given) => {
    const output = new Serialization.TransactionOutput(
      Cardano.Address.fromBech32(ADDRESS),
      new Serialization.Value(2_000_000n),
    );
    if ("inline" in given)
      output.setDatum(
        Serialization.Datum.newInlineData(
          Serialization.PlutusData.fromCbor(HexBlob(given.inline)),
        ),
      );
    if ("hash" in given)
      output.setDatum(
        Serialization.Datum.newDataHash(Crypto.Hash32ByteBase16(given.hash)),
      );
    if (given.scriptRef !== undefined)
      output.setScriptRef(
        Serialization.Script.fromCbor(HexBlob(given.scriptRef)),
      );
    return output;
  });
  const body = new Serialization.TransactionBody(
    Serialization.CborSet.fromCore([], Serialization.TransactionInput.fromCore),
    txOutputs,
    0n,
  );
  return new Serialization.Transaction(
    body,
    new Serialization.TransactionWitnessSet(),
  ).toCbor();
};

describe("getTransactionOutputs", () => {
  it("keeps the bytes of each inline datum as written, with the hash of those bytes", () => {
    const outputs = getTransactionOutputs(
      txPaying(DATUMS.map((inline) => ({ inline }))),
    );
    expect(
      outputs.map(({ output }) => [output.plutusData, output.dataHash]),
    ).toEqual(DATUMS.map((datum) => [datum, blake(datum)]));
  });

  it("keeps the bytes of a native script reference as written", () => {
    // Written anew, each would be shorter
    for (const scriptRef of SCRIPT_REFS)
      expect(
        Serialization.Script.fromCore(
          Serialization.Script.fromCbor(HexBlob(scriptRef)).toCore(),
        ).toCbor(),
      ).not.toBe(scriptRef);
    const outputs = getTransactionOutputs(
      txPaying(
        SCRIPT_REFS.map((scriptRef, i) =>
          i === 0 ? { scriptRef } : { inline: "d87980", scriptRef },
        ),
      ),
    );
    expect(
      outputs.map(({ output }) => [output.scriptRef, output.plutusData]),
    ).toEqual([
      [SCRIPT_REFS[0], undefined],
      [SCRIPT_REFS[1], "d87980"],
    ]);
  });

  it("reads an output with a datum inline, by hash or none, its input and value", () => {
    const hash = blake("d87980");
    const tx = txPaying([{ inline: "d87980" }, { hash }, {}]);
    const txHash = Serialization.Transaction.fromCbor(Serialization.TxCBOR(tx))
      .body()
      .hash()
      .toString();
    const amount = [{ unit: "lovelace", quantity: "2000000" }];
    expect(getTransactionOutputs(tx)).toEqual([
      {
        input: { outputIndex: 0, txHash },
        output: {
          address: ADDRESS,
          amount,
          dataHash: hash,
          plutusData: "d87980",
        },
      },
      {
        input: { outputIndex: 1, txHash },
        output: { address: ADDRESS, amount, dataHash: hash },
      },
      {
        input: { outputIndex: 2, txHash },
        output: { address: ADDRESS, amount },
      },
    ]);
  });
});
