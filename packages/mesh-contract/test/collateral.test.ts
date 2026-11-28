import { CachedFetcher, MeshWallet, stringToHex, UTxO } from "@meshsdk/core";
import { deserializeTx } from "@meshsdk/core-cst";

import { MeshGiftCardContract, MeshPlutusNFTContract } from "../src";
import { Ledger, ledger } from "./emulator";

const outRefOf = ({ input }: UTxO) => `${input.txHash}#${input.outputIndex}`;

/** The out refs a transaction spends */
const inputsOf = (tx: string) =>
  deserializeTx(tx)
    .body()
    .inputs()
    .values()
    .map((input) => `${input.transactionId()}#${input.index()}`);

/** The out refs a transaction puts up as collateral */
const collateralOf = (tx: string) =>
  (deserializeTx(tx).body().collateral()?.values() ?? []).map(
    (input) => `${input.transactionId()}#${input.index()}`,
  );

/** A wallet funded once: its only UTxO is also the one its getCollateral gives */
const fundedOnce = async (
  l: Ledger,
  accountIndex: number,
  lovelace: bigint,
) => {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: l.emulator,
    submitter: l.emulator,
    key: { type: "mnemonic", words: Array(24).fill("solution") },
    accountIndex,
  });
  await wallet.init();
  l.emulator.fund(await wallet.getChangeAddress(), { lovelace });
  CachedFetcher.wrap(l.emulator).clearVolatile();
  return wallet;
};

/** An NFT collection whose oracle the first wallet of the ledger sets up, at 5 ADA a mint */
const collection = async (l: Ledger) => {
  const [owner] = l.wallets as [MeshWallet];
  const { tx, paramUtxo } = await new MeshPlutusNFTContract(
    { builder: l.builder, wallet: owner },
    { collectionName: "Collateral" },
  ).setupOracle(5_000_000);
  await l.submit(tx, owner);
  return (wallet: MeshWallet) =>
    new MeshPlutusNFTContract(
      { builder: l.builder, wallet },
      { collectionName: "Collateral", paramUtxo },
    );
};

describe("The wallet's collateral", () => {
  it("pays too when the wallet holds nothing else", async () => {
    const l = await ledger();
    const contractOf = await collection(l);
    const buyer = await fundedOnce(l, 9, 100_000_000n);
    const [only] = await buyer.getUtxos();
    expect(await buyer.getCollateral()).toEqual([only]);

    const tx = await contractOf(buyer).mintPlutusNFT();
    expect(inputsOf(tx)).toContain(outRefOf(only!));
    expect(collateralOf(tx)).toEqual([outRefOf(only!)]);
    await l.submit(tx, buyer);
  });

  it("lets a wallet that holds nothing else redeem a gift card", async () => {
    const l = await ledger();
    const [giver] = l.wallets as [MeshWallet];
    const token = "ab".repeat(28) + stringToHex("Gift Token");
    l.emulator.fund(await giver.getChangeAddress(), {
      lovelace: 2_000_000n,
      [token]: 50n,
    });
    CachedFetcher.wrap(l.emulator).clearVolatile();
    const createHash = await l.submit(
      await new MeshGiftCardContract({
        builder: l.builder,
        wallet: giver,
      }).createGiftCard("Tokens", [{ unit: token, quantity: "30" }]),
      giver,
    );
    const [card] = await l.emulator.fetchUTxOs(createHash, 0);
    const receiver = await fundedOnce(l, 9, 100_000_000n);
    const [only] = await receiver.getUtxos();

    const tx = await new MeshGiftCardContract({
      builder: l.builder,
      wallet: receiver,
    }).redeemGiftCard(card!);
    // The card's lovelace pays the fee and the change: the wallet's UTxO is only put up
    expect(inputsOf(tx)).toEqual([outRefOf(card!)]);
    expect(collateralOf(tx)).toEqual([outRefOf(only!)]);
    await l.submit(tx, receiver);
    expect(
      await l.emulator.fetchAddressUTxOs(
        await receiver.getChangeAddress(),
        token,
      ),
    ).toHaveLength(1);
  });

  it("stays unspent when a larger UTxO of the wallet pays", async () => {
    const l = await ledger(2);
    const contractOf = await collection(l);
    const buyer = l.wallets[1]!;
    const [collateral] = await buyer.getCollateral();

    // Selection takes the largest UTxO first: the wallet's 1000 ADA
    const tx = await contractOf(buyer).mintPlutusNFT();
    expect(inputsOf(tx)).not.toContain(outRefOf(collateral!));
    expect(collateralOf(tx)).toEqual([outRefOf(collateral!)]);
  });

  it("does not hide a shortfall: a wallet that cannot pay gets INSUFFICIENT_FUNDS", async () => {
    const l = await ledger();
    const contractOf = await collection(l);
    // Enough for the collateral, not for the price, the fee and the change
    const buyer = await fundedOnce(l, 9, 6_000_000n);

    await expect(contractOf(buyer).mintPlutusNFT()).rejects.toMatchObject({
      code: "INSUFFICIENT_FUNDS",
    });
  });
});
