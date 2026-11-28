import {
  BuiltinByteString,
  CachedFetcher,
  deserializeDatum,
  Integer,
  List,
  mConStr0,
  mConStr1,
  MeshTxBuilder,
  MeshWallet,
  mint,
  resolveScriptHash,
  spend,
  stringToHex,
  UTxO,
} from "@meshsdk/core";
import { deserializeTx } from "@meshsdk/core-cst";

import { MeshGiftCardContract } from "../src";
import { Ledger, ledger, lovelace } from "./emulator";

/** How a contract is given its builder: a TxBuilder, or the deprecated MeshTxBuilder */
type Input = "builder" | "mesh";

const connect = (
  l: Ledger,
  wallet: MeshWallet,
  version: number,
  input: Input = "builder",
) =>
  new MeshGiftCardContract(
    input === "builder"
      ? { builder: l.builder, wallet, version }
      : {
          mesh: new MeshTxBuilder({ fetcher: l.emulator }),
          fetcher: l.emulator,
          wallet,
          networkId: 0,
          version,
        },
  );

const quantityOf = (utxos: UTxO[], unit: string) =>
  utxos.reduce(
    (sum, utxo) =>
      sum +
      utxo.output.amount
        .filter((asset) => asset.unit === unit)
        .reduce((total, asset) => total + BigInt(asset.quantity), 0n),
    0n,
  );

const feeOf = (tx: string) => deserializeTx(tx).body().fee();

const outRefOf = ({ input }: UTxO) => `${input.txHash}#${input.outputIndex}`;

/** The out refs a transaction puts up as collateral */
const collateralOf = (tx: string) =>
  (deserializeTx(tx).body().collateral()?.values() ?? []).map(
    (input) => `${input.transactionId()}#${input.index()}`,
  );

/** The output of a transaction at an index: the emulator lists a transaction's outputs in no fixed order */
const outputAt = async (l: Ledger, txHash: string, outputIndex: number) =>
  (await l.emulator.fetchUTxOs(txHash, outputIndex))[0];

/** The scripts and addresses of a gift card, as the contract derives them from its parameters */
const cardOf = (
  contract: MeshGiftCardContract,
  tokenName: string,
  paramUtxo: UTxO["input"],
) => {
  const tokenNameHex = stringToHex(tokenName);
  const giftCardScript = contract.giftCardCbor(
    tokenNameHex,
    paramUtxo.txHash,
    paramUtxo.outputIndex,
  );
  const policyId = resolveScriptHash(giftCardScript, contract.languageVersion);
  const redeemScript = contract.redeemCbor(tokenNameHex, policyId);
  return {
    tokenNameHex,
    giftCardScript,
    policyId,
    unit: policyId + tokenNameHex,
    redeemScript,
    redeemAddress: contract.getScriptAddress(redeemScript),
  };
};

describe.each([1, 2])("Gift card, version %i", (version) => {
  it("locks the gift with a minted card, and another wallet redeems it", async () => {
    const l = await ledger(2);
    const [giver, receiver] = l.wallets as [MeshWallet, MeshWallet];
    const [paramUtxo] = await giver.getUtxos();

    const giverContract = connect(l, giver, version);
    const createTx = await giverContract.createGiftCard(
      "Mesh Gift",
      lovelace(20_000_000),
    );
    const createHash = await l.submit(createTx, giver);
    const card = cardOf(giverContract, "Mesh Gift", paramUtxo!.input);
    expect(giverContract.tokenNameHex).toBe(card.tokenNameHex);
    expect(giverContract.paramUtxo).toEqual(paramUtxo!.input);

    const giftCardUtxo = await outputAt(l, createHash, 0);
    expect(giftCardUtxo?.output.address).toBe(card.redeemAddress);
    expect(quantityOf([giftCardUtxo!], "lovelace")).toBe(20_000_000n);
    expect(quantityOf([giftCardUtxo!], card.unit)).toBe(1n);
    expect(giftCardUtxo!.output.amount).toHaveLength(2);
    const datum = deserializeDatum<List>(giftCardUtxo!.output.plutusData!).list;
    expect(datum).toEqual([
      { bytes: paramUtxo!.input.txHash },
      { int: BigInt(paramUtxo!.input.outputIndex) },
      { bytes: card.tokenNameHex },
    ]);
    // The parameter UTxO is spent: the card's policy can mint once
    const giverUtxos = await l.emulator.fetchAddressUTxOs(
      await giver.getChangeAddress(),
    );
    expect(
      giverUtxos.some(
        (utxo) =>
          utxo.input.txHash === paramUtxo!.input.txHash &&
          utxo.input.outputIndex === paramUtxo!.input.outputIndex,
      ),
    ).toBe(false);

    const receiverAddress = await receiver.getChangeAddress();
    const before = quantityOf(
      await l.emulator.fetchAddressUTxOs(receiverAddress),
      "lovelace",
    );
    const redeemTx = await connect(l, receiver, version).redeemGiftCard(
      giftCardUtxo!,
    );
    await l.submit(redeemTx, receiver);

    expect(await l.emulator.fetchAddressUTxOs(card.redeemAddress)).toEqual([]);
    expect(await l.emulator.fetchAssetAddresses(card.unit)).toEqual([]);
    const after = quantityOf(
      await l.emulator.fetchAddressUTxOs(receiverAddress),
      "lovelace",
    );
    expect(after - before).toBe(20_000_000n - feeOf(redeemTx));
  });

  it("gives a gift of tokens, and the giver redeems it back", async () => {
    const l = await ledger(1);
    const [giver] = l.wallets as [MeshWallet];
    const address = await giver.getChangeAddress();
    const token = "ab".repeat(28) + stringToHex("Gift Token");
    l.emulator.fund(address, { lovelace: 2_000_000n, [token]: 50n });

    const createTx = await connect(l, giver, version).createGiftCard("Tokens", [
      { unit: "lovelace", quantity: "5000000" },
      { unit: token, quantity: "30" },
    ]);
    const createHash = await l.submit(createTx, giver);
    const giftCardUtxo = await outputAt(l, createHash, 0);
    expect(quantityOf([giftCardUtxo!], token)).toBe(30n);
    expect(quantityOf(await giver.getUtxos(), token)).toBe(20n);

    await l.submit(
      await connect(l, giver, version).redeemGiftCard(giftCardUtxo!),
      giver,
    );
    expect(quantityOf(await giver.getUtxos(), token)).toBe(50n);
    expect(
      await l.emulator.fetchAddressUTxOs(giftCardUtxo!.output.address),
    ).toEqual([]);
  });

  it("redeems a gift card once", async () => {
    const l = await ledger(2);
    const [giver, receiver] = l.wallets as [MeshWallet, MeshWallet];
    const createHash = await l.submit(
      await connect(l, giver, version).createGiftCard(
        "Once",
        lovelace(10_000_000),
      ),
      giver,
    );
    const giftCardUtxo = await outputAt(l, createHash, 0);
    await l.submit(
      await connect(l, receiver, version).redeemGiftCard(giftCardUtxo!),
      receiver,
    );

    // The ledger refuses a second spend of the gift card's output
    const again = connect(l, giver, version)
      .redeemGiftCard(giftCardUtxo!)
      .then((tx) => l.submit(tx, giver));
    await expect(again).rejects.toThrow(
      `UtxoNotAvailable: outputs not in the ledger: ${giftCardUtxo!.input.txHash}#0`,
    );
  });

  it("puts up the wallets' collateral, which the builder would not choose", async () => {
    const l = await ledger(2);
    const [giver, receiver] = l.wallets as [MeshWallet, MeshWallet];
    // Plain UTxOs below the wallets' 5 ADA collateral: left to choose, the builder takes one
    for (const wallet of [giver, receiver]) {
      const address = await wallet.getChangeAddress();
      l.emulator.fund(address, { lovelace: 2_000_000n });
      l.emulator.fund(address, { lovelace: 3_000_000n });
    }
    CachedFetcher.wrap(l.emulator).clearVolatile();

    const [giverCollateral] = await giver.getCollateral();
    expect(giverCollateral!.output.amount).toEqual(lovelace(5_000_000));
    const createTx = await connect(l, giver, version).createGiftCard(
      "Collateral",
      lovelace(10_000_000),
    );
    expect(collateralOf(createTx)).toEqual([outRefOf(giverCollateral!)]);
    const giftCardUtxo = await outputAt(l, await l.submit(createTx, giver), 0);

    const [receiverCollateral] = await receiver.getCollateral();
    expect(receiverCollateral!.output.amount).toEqual(lovelace(5_000_000));
    const redeemTx = await connect(l, receiver, version).redeemGiftCard(
      giftCardUtxo!,
    );
    expect(collateralOf(redeemTx)).toEqual([outRefOf(receiverCollateral!)]);
    await l.submit(redeemTx, receiver);
    expect(
      await l.emulator.fetchAddressUTxOs(giftCardUtxo!.output.address),
    ).toEqual([]);
  });

  it("refuses to spend a gift card without burning its token", async () => {
    const l = await ledger(1);
    const [giver] = l.wallets as [MeshWallet];
    const [paramUtxo] = await giver.getUtxos();
    const contract = connect(l, giver, version);
    const createHash = await l.submit(
      await contract.createGiftCard("Kept", lovelace(10_000_000)),
      giver,
    );
    const giftCardUtxo = await outputAt(l, createHash, 0);
    const card = cardOf(contract, "Kept", paramUtxo!.input);

    await expect(
      l.builder.build(
        spend.plutus({
          utxo: giftCardUtxo!,
          script: {
            code: card.redeemScript,
            version: contract.languageVersion,
          },
          redeemer: { data: "" },
          label: "redeem",
        }),
        { payer: giver },
      ),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED", label: "redeem" });
  });

  it("refuses to mint a gift card without spending its parameter UTxO", async () => {
    const l = await ledger(1);
    const [giver] = l.wallets as [MeshWallet];
    const [paramUtxo, ...otherUtxos] = await giver.getUtxos();
    const contract = connect(l, giver, version);
    const card = cardOf(contract, "Forged", paramUtxo!.input);

    await expect(
      l.builder.build(
        mint.plutus({
          script: {
            code: card.giftCardScript,
            version: contract.languageVersion,
          },
          redeemer: { data: mConStr0([]) },
          assets: { [card.tokenNameHex]: 1n },
          label: "gift card",
        }),
        {
          payer: {
            changeAddress: await giver.getChangeAddress(),
            utxos: otherUtxos,
          },
        },
      ),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED", label: "gift card" });
  });
});

/** The transaction `createGiftCard` builds, built with the MeshTxBuilder chain */
const createWithChain = async (
  l: Ledger,
  wallet: MeshWallet,
  version: number,
  tokenName: string,
  giftValue: { unit: string; quantity: string }[],
) => {
  const [first, ...rest] = await wallet.getUtxos();
  const [collateral] = await wallet.getCollateral();
  const [address] = await wallet.getUsedAddresses();
  const contract = connect(l, wallet, version);
  const card = cardOf(contract, tokenName, first!.input);
  return new MeshTxBuilder({ fetcher: l.emulator })
    .txIn(
      first!.input.txHash,
      first!.input.outputIndex,
      first!.output.amount,
      first!.output.address,
    )
    .mintPlutusScript(contract.languageVersion)
    .mint("1", card.policyId, card.tokenNameHex)
    .mintingScript(card.giftCardScript)
    .mintRedeemerValue(mConStr0([]))
    .txOut(card.redeemAddress, [
      ...giftValue,
      { unit: card.unit, quantity: "1" },
    ])
    .txOutInlineDatumValue([
      first!.input.txHash,
      first!.input.outputIndex,
      card.tokenNameHex,
    ])
    .changeAddress(address!)
    .txInCollateral(
      collateral!.input.txHash,
      collateral!.input.outputIndex,
      collateral!.output.amount,
      collateral!.output.address,
    )
    .selectUtxosFrom(rest)
    .complete();
};

/** The transaction `redeemGiftCard` builds, built with the MeshTxBuilder chain */
const redeemWithChain = async (
  l: Ledger,
  wallet: MeshWallet,
  version: number,
  giftCardUtxo: UTxO,
) => {
  const utxos = await wallet.getUtxos();
  const [collateral] = await wallet.getCollateral();
  const [address] = await wallet.getUsedAddresses();
  const contract = connect(l, wallet, version);
  const [paramTxHash, paramTxId, tokenNameHex] = deserializeDatum<List>(
    giftCardUtxo.output.plutusData!,
  ).list as [BuiltinByteString, Integer, BuiltinByteString];
  const giftCardScript = contract.giftCardCbor(
    tokenNameHex.bytes,
    paramTxHash.bytes,
    paramTxId.int as number,
  );
  const policyId = resolveScriptHash(giftCardScript, contract.languageVersion);
  return new MeshTxBuilder({ fetcher: l.emulator })
    .spendingPlutusScript(contract.languageVersion)
    .txIn(
      giftCardUtxo.input.txHash,
      giftCardUtxo.input.outputIndex,
      giftCardUtxo.output.amount,
      giftCardUtxo.output.address,
    )
    .spendingReferenceTxInInlineDatumPresent()
    .spendingReferenceTxInRedeemerValue("")
    .txInScript(contract.redeemCbor(tokenNameHex.bytes, policyId))
    .mintPlutusScript(contract.languageVersion)
    .mint("-1", policyId, tokenNameHex.bytes)
    .mintingScript(giftCardScript)
    .mintRedeemerValue(mConStr1([]))
    .changeAddress(address!)
    .txInCollateral(
      collateral!.input.txHash,
      collateral!.input.outputIndex,
      collateral!.output.amount,
      collateral!.output.address,
    )
    .selectUtxosFrom(utxos)
    .complete();
};

describe.each([1, 2])(
  "Gift card and the MeshTxBuilder chain, version %i",
  (version) => {
    it("builds the transactions the chain builds, byte for byte", async () => {
      const l = await ledger(2);
      const [giver, receiver] = l.wallets as [MeshWallet, MeshWallet];
      const gift = lovelace(15_000_000);

      const createTx = await connect(l, giver, version).createGiftCard(
        "Same",
        gift,
      );
      expect(createTx).toBe(
        await createWithChain(l, giver, version, "Same", gift),
      );

      const giftCardUtxo = await outputAt(
        l,
        await l.submit(createTx, giver),
        0,
      );
      const redeemTx = await connect(l, receiver, version).redeemGiftCard(
        giftCardUtxo!,
      );
      expect(redeemTx).toBe(
        await redeemWithChain(l, receiver, version, giftCardUtxo!),
      );
    });

    it("redeems a gift card the chain created", async () => {
      const l = await ledger(2);
      const [giver, receiver] = l.wallets as [MeshWallet, MeshWallet];
      const createHash = await l.submit(
        await createWithChain(l, giver, version, "Chain", lovelace(12_000_000)),
        giver,
      );
      const giftCardUtxo = await outputAt(l, createHash, 0);

      await l.submit(
        await connect(l, receiver, version).redeemGiftCard(giftCardUtxo!),
        receiver,
      );
      expect(
        await l.emulator.fetchAddressUTxOs(giftCardUtxo!.output.address),
      ).toEqual([]);
    });
  },
);

describe("Gift card, the deprecated MeshTxBuilder input", () => {
  it("creates and redeems with a TxBuilder on the given fetcher", async () => {
    const l = await ledger(1);
    const [giver] = l.wallets as [MeshWallet];
    const contract = connect(l, giver, 2, "mesh");
    expect(contract.builder.network.name).toBe("preprod");

    const createHash = await l.submit(
      await contract.createGiftCard("Deprecated", lovelace(10_000_000)),
      giver,
    );
    const giftCardUtxo = await outputAt(l, createHash, 0);
    // The same contract builds the next transaction: a build leaves nothing behind
    await l.submit(await contract.redeemGiftCard(giftCardUtxo!), giver);
    expect(
      await l.emulator.fetchAddressUTxOs(giftCardUtxo!.output.address),
    ).toEqual([]);
  });
});
