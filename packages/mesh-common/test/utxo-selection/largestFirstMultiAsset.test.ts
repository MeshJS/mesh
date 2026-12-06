import { largestFirstMultiAsset, UTxO, UtxoSelection } from "@meshsdk/common";

const unit = "5066154a102ee037390c5236f78db23239b49c5748d3d349f3ccf04b55534458";

const utxo = (txHash: string, lovelace: string): UTxO => ({
  input: { outputIndex: 0, txHash },
  output: {
    address:
      "addr_test1qqzgg5pcaeyea69uptl9da5g7fajm4m0yvxndx9f4lxpkehqgezy0s04rtdwlc0tlvxafpdrfxnsg7ww68ge3j7l0lnszsw2wt",
    amount: [
      { unit: "lovelace", quantity: lovelace },
      { unit, quantity: "100" },
    ],
  },
});

const utxos = [
  utxo("aa".repeat(32), "10000000"),
  utxo("bb".repeat(32), "10000000"),
];

describe("largestFirstMultiAsset", () => {
  test("does not change the requested output set", () => {
    const required = new Map([
      ["lovelace", "1000000"],
      [unit, "50"],
    ]);
    largestFirstMultiAsset(required, utxos, true);
    expect(required.get("lovelace")).toBe("1000000");
  });

  test("UtxoSelection gives the same result when called twice", () => {
    const selector = new UtxoSelection("5000000", false);
    const required = new Map([
      ["lovelace", "4000000"],
      [unit, "50"],
    ]);
    const first = selector.largestFirstMultiAsset(required, utxos);
    const second = selector.largestFirstMultiAsset(required, utxos);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(required.get("lovelace")).toBe("4000000");
  });
});
