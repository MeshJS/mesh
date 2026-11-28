import {
  mConStr0,
  MeshTxBuilder,
  MeshWallet,
  output,
  serializeData,
  spend,
  stringToHex,
  UTxO,
} from "@meshsdk/core";

import { marketplaceDatum, MeshMarketplaceContract } from "../src";
import { ledger, lovelace, refusal, unevaluated } from "./emulator";

/** A token to sell, held by the seller */
const unit = "ab".repeat(28) + stringToHex("Mesh Token");
/** 2% of each sale goes to the marketplace owner */
const feeBasisPoints = 200;

const quantityOf = (utxo: UTxO | undefined, of = "lovelace") =>
  BigInt(utxo?.output.amount.find((asset) => asset.unit === of)?.quantity ?? 0);

/**
 * Execution units for every redeemer: ample, so the scripts are judged only by the ledger, which
 * validates with cquisitor
 */
const ample = { mem: 2_000_000, steps: 1_000_000_000 };

/**
 * A ledger with a seller holding the token, a buyer and the marketplace owner; `input` makes the
 * builder input of each contract, and `fee` is the owner's share in basis points
 */
const market = async (
  version?: number,
  input?: (
    emulator: Awaited<ReturnType<typeof ledger>>["emulator"],
  ) => ConstructorParameters<typeof MeshMarketplaceContract>[0],
  fee = feeBasisPoints,
) => {
  const {
    emulator,
    builder,
    wallets: [seller, buyer, owner],
    submit,
  } = await ledger(3);
  const sellerAddress = await seller!.getChangeAddress();
  const ownerAddress = await owner!.getChangeAddress();
  emulator.fund(sellerAddress, { lovelace: 2_000_000n, [unit]: 1n });
  const contract = (wallet?: MeshWallet) =>
    new MeshMarketplaceContract(
      { ...(input ? input(emulator) : { builder }), wallet, version },
      ownerAddress,
      fee,
    );
  const list = async (price: number) => {
    const hash = await submit(
      await contract(seller!).listAsset(unit, price),
      seller!,
    );
    return (await contract(seller!).getUtxoByTxHash(hash))!;
  };
  /** The outputs of a transaction at an address */
  const outputsAt = async (txHash: string, address: string) =>
    (await emulator.fetchUTxOs(txHash)).filter(
      (utxo) => utxo.output.address === address,
    );
  return {
    emulator,
    builder,
    seller: seller!,
    buyer: buyer!,
    sellerAddress,
    ownerAddress,
    buyerAddress: await buyer!.getChangeAddress(),
    contract,
    list,
    submit,
    outputsAt,
  };
};

describe.each([1, 2])("Marketplace, version %i", (version) => {
  it("lists the token with the seller, price and token in an inline datum", async () => {
    const { emulator, sellerAddress, contract, list } = await market(version);
    const listing = await list(100_000_000);

    expect(listing.output.address).toBe(contract().scriptAddress);
    expect(listing.output.amount.map(({ unit }) => unit)).toEqual([
      "lovelace",
      unit,
    ]);
    expect(quantityOf(listing, unit)).toBe(1n);
    expect(listing.output.plutusData).toBe(
      serializeData(marketplaceDatum(sellerAddress, 100_000_000, unit), "JSON"),
    );
    expect(
      (await emulator.fetchAddressUTxOs(sellerAddress)).some(
        (utxo) => quantityOf(utxo, unit) > 0n,
      ),
    ).toBe(false);
  });

  it("delists: the token goes back to the seller", async () => {
    const { emulator, seller, sellerAddress, contract, list, submit } =
      await market(version);
    const listing = await list(100_000_000);

    await submit(await contract(seller).delistAsset(listing), seller);
    expect(await emulator.fetchAddressUTxOs(contract().scriptAddress)).toEqual(
      [],
    );
    expect(
      (await emulator.fetchAddressUTxOs(sellerAddress)).some(
        (utxo) => quantityOf(utxo, unit) === 1n,
      ),
    ).toBe(true);
  });

  it("purchases: the seller gets the price, the owner the fee, the buyer the token", async () => {
    const {
      emulator,
      buyer,
      sellerAddress,
      ownerAddress,
      buyerAddress,
      contract,
      list,
      submit,
      outputsAt,
    } = await market(version);
    const listing = await list(100_000_000);

    const hash = await submit(
      await contract(buyer).purchaseAsset(listing),
      buyer,
    );
    const outputs = (await emulator.fetchUTxOs(hash)).sort(
      (a, b) => a.input.outputIndex - b.input.outputIndex,
    );
    // The owner's fee first, then the seller's proceeds, then the buyer's change
    expect(outputs.map((utxo) => utxo.output.address)).toEqual([
      ownerAddress,
      sellerAddress,
      buyerAddress,
    ]);
    expect(
      (await outputsAt(hash, sellerAddress)).map((utxo) => utxo.output.amount),
    ).toEqual([lovelace(100_000_000 + Number(quantityOf(listing)))]);
    expect(
      (await outputsAt(hash, ownerAddress)).map((utxo) => utxo.output.amount),
    ).toEqual([lovelace(2_000_000)]);
    expect(quantityOf(outputs[2], unit)).toBe(1n);
    expect(await emulator.fetchAddressUTxOs(contract().scriptAddress)).toEqual(
      [],
    );
  });

  it("purchases a cheap listing with the owner's fee raised to 1 ADA", async () => {
    const { buyer, ownerAddress, contract, list, submit, outputsAt } =
      await market(version);
    const listing = await list(10_000_000);

    const hash = await submit(
      await contract(buyer).purchaseAsset(listing),
      buyer,
    );
    expect(
      (await outputsAt(hash, ownerAddress)).map((utxo) => utxo.output.amount),
    ).toEqual([lovelace(1_000_000)]);
  });

  it("rounds the owner's fee up to a whole lovelace", async () => {
    const { buyer, ownerAddress, contract, list, submit, outputsAt } =
      await market(version);
    const listing = await list(123_456_789);

    const hash = await submit(
      await contract(buyer).purchaseAsset(listing),
      buyer,
    );
    // 2% of 123 456 789 is 2 469 135.78
    expect(
      (await outputsAt(hash, ownerAddress)).map((utxo) => utxo.output.amount),
    ).toEqual([lovelace(2_469_136)]);
  });

  it("purchases without a fee: nothing goes to the owner", async () => {
    const {
      emulator,
      buyer,
      sellerAddress,
      buyerAddress,
      contract,
      list,
      submit,
    } = await market(version, undefined, 0);
    const listing = await list(100_000_000);

    const hash = await submit(
      await contract(buyer).purchaseAsset(listing),
      buyer,
    );
    const outputs = (await emulator.fetchUTxOs(hash)).sort(
      (a, b) => a.input.outputIndex - b.input.outputIndex,
    );
    // The seller's proceeds, then the buyer's change
    expect(outputs.map((utxo) => utxo.output.address)).toEqual([
      sellerAddress,
      buyerAddress,
    ]);
    expect(outputs[0]!.output.amount).toEqual(
      lovelace(100_000_000 + Number(quantityOf(listing))),
    );
    expect(quantityOf(outputs[1], unit)).toBe(1n);
  });

  it("relists at a new price", async () => {
    const { emulator, seller, sellerAddress, contract, list, submit } =
      await market(version);
    const listing = await list(100_000_000);

    const hash = await submit(
      await contract(seller).relistAsset(listing, 150_000_000),
      seller,
    );
    const [relisted, ...others] = await emulator.fetchAddressUTxOs(
      contract().scriptAddress,
    );
    expect(others).toEqual([]);
    expect(relisted!.input.txHash).toBe(hash);
    expect(quantityOf(relisted, unit)).toBe(1n);
    expect(relisted!.output.plutusData).toBe(
      serializeData(marketplaceDatum(sellerAddress, 150_000_000, unit), "JSON"),
    );
  });

  it("refuses a delist or relist that the seller does not sign", async () => {
    const { buyer, contract, list } = await market(version);
    const listing = await list(100_000_000);

    await expect(contract(buyer).delistAsset(listing)).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });
    await expect(
      contract(buyer).relistAsset(listing, 1_000_000),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });

  it("refuses a purchase that pays the seller or the owner less", async () => {
    const { builder, buyer, sellerAddress, ownerAddress, contract, list } =
      await market(version);
    const listing = await list(100_000_000);
    const { scriptCbor, languageVersion } = contract(buyer);
    const proceeds = 100_000_000 + Number(quantityOf(listing));
    const purchase = (fee: number, toSeller: number) =>
      builder.build(
        [
          spend.plutus({
            utxo: listing,
            script: { code: scriptCbor, version: languageVersion },
            redeemer: { data: mConStr0([]) },
          }),
          output({ address: ownerAddress, value: lovelace(fee) }),
          output({ address: sellerAddress, value: lovelace(toSeller) }),
        ],
        { payer: buyer },
      );

    await expect(purchase(2_000_000, proceeds)).resolves.toBeDefined();
    await expect(purchase(2_000_000, proceeds - 1)).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });
    await expect(purchase(1_999_999, proceeds)).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });
  });

  it("is refused by the ledger without the seller's key, or paying the seller short", async () => {
    const {
      emulator,
      seller,
      buyer,
      sellerAddress,
      ownerAddress,
      contract,
      list,
      submit,
    } = await market(version, (emulator) => ({
      builder: unevaluated(emulator, ample),
    }));

    // The buyer's delist is refused, the seller's is taken
    let listing = await list(100_000_000);
    expect(
      await refusal(submit(await contract(buyer).delistAsset(listing), buyer)),
    ).toEqual([2]);
    await submit(await contract(seller).delistAsset(listing), seller);

    // A purchase paying the seller 1 lovelace short is refused, the contract's is taken
    listing = await list(100_000_000);
    const { scriptCbor, languageVersion } = contract();
    const short = await unevaluated(emulator, ample).build(
      [
        spend.plutus({
          utxo: listing,
          script: { code: scriptCbor, version: languageVersion },
          redeemer: { data: mConStr0([]) },
        }),
        output({ address: ownerAddress, value: lovelace(2_000_000) }),
        output({
          address: sellerAddress,
          value: lovelace(100_000_000 + Number(quantityOf(listing)) - 1),
        }),
      ],
      { payer: buyer },
    );
    expect(await refusal(submit(short.tx, buyer))).toEqual([2]);
    await submit(await contract(buyer).purchaseAsset(listing), buyer);
    expect(await emulator.fetchAddressUTxOs(contract().scriptAddress)).toEqual(
      [],
    );
  });
});

describe("Marketplace, the deprecated MeshTxBuilder input", () => {
  it("builds with a TxBuilder on the given fetcher and network", async () => {
    const {
      buyer,
      sellerAddress,
      ownerAddress,
      contract,
      list,
      submit,
      outputsAt,
    } = await market(undefined, (emulator) => ({
      mesh: new MeshTxBuilder({ fetcher: emulator }),
      fetcher: emulator,
      networkId: 0,
    }));
    expect(contract().builder.network.name).toBe("preprod");

    const listing = await list(100_000_000);
    const hash = await submit(
      await contract(buyer).purchaseAsset(listing),
      buyer,
    );
    expect(
      (await outputsAt(hash, sellerAddress)).map((utxo) => utxo.output.amount),
    ).toEqual([lovelace(100_000_000 + Number(quantityOf(listing)))]);
    expect(
      (await outputsAt(hash, ownerAddress)).map((utxo) => utxo.output.amount),
    ).toEqual([lovelace(2_000_000)]);
  });

  it("buys and delists listings made with the MeshTxBuilder chain", async () => {
    const {
      emulator,
      seller,
      buyer,
      sellerAddress,
      ownerAddress,
      contract,
      submit,
      outputsAt,
    } = await market();
    emulator.fund(sellerAddress, { lovelace: 2_000_000n, [unit + "02"]: 1n });
    const { scriptAddress } = contract();
    const listWithChain = async (token: string, price: number) => {
      const tx = await new MeshTxBuilder({ fetcher: emulator })
        .txOut(scriptAddress, [{ unit: token, quantity: "1" }])
        .txOutInlineDatumValue(
          marketplaceDatum(sellerAddress, price, token),
          "JSON",
        )
        .changeAddress(sellerAddress)
        .selectUtxosFrom(await seller.getUtxos())
        .complete();
      return (await contract().getUtxoByTxHash(await submit(tx, seller)))!;
    };

    const listing = await listWithChain(unit, 100_000_000);
    const hash = await submit(
      await contract(buyer).purchaseAsset(listing),
      buyer,
    );
    expect(
      (await outputsAt(hash, sellerAddress)).map((utxo) => utxo.output.amount),
    ).toEqual([lovelace(100_000_000 + Number(quantityOf(listing)))]);
    expect(
      (await outputsAt(hash, ownerAddress)).map((utxo) => utxo.output.amount),
    ).toEqual([lovelace(2_000_000)]);

    const second = await listWithChain(unit + "02", 50_000_000);
    await submit(await contract(seller).delistAsset(second), seller);
    expect(await emulator.fetchAddressUTxOs(scriptAddress)).toEqual([]);
  });
});
