import { emptyTxBuilderBody, MintParam, TxTester } from "@meshsdk/common";

const policyId = "eab3a1d125a3bf4cd941a6a0b5d7752af96fae7f5bcc641e8a0b6762";

const testerWithMints = (mints: MintParam[]) => {
  const body = emptyTxBuilderBody();
  body.mints = mints;
  return new TxTester(body);
};

// The tx builder and the parser put every token of one policy into one MintParam
const twoTokensOnePolicy: MintParam = {
  type: "Plutus",
  policyId,
  mintValue: [
    { assetName: "aa", amount: "1" },
    { assetName: "bb", amount: "1" },
  ],
};

describe("TxTester mint checks", () => {
  it("policyOnlyMintedToken fails when the policy mints another token", () => {
    const tester = testerWithMints([twoTokensOnePolicy]);
    tester.policyOnlyMintedToken(policyId, "aa", 1);
    expect(tester.success()).toBe(false);
  });

  it("onlyTokenMinted fails when another token is minted under the same policy", () => {
    const tester = testerWithMints([twoTokensOnePolicy]);
    tester.onlyTokenMinted(policyId, "aa", 1);
    expect(tester.success()).toBe(false);
  });

  it("both pass when the token is the only one minted", () => {
    const tester = testerWithMints([
      {
        type: "Plutus",
        policyId,
        mintValue: [{ assetName: "aa", amount: "1" }],
      },
    ]);
    tester.policyOnlyMintedToken(policyId, "aa", 1);
    tester.onlyTokenMinted(policyId, "aa", 1);
    expect(tester.success()).toBe(true);
  });
});
