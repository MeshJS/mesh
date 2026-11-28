import {
  AssetMetadata,
  CachedFetcher,
  conStr0,
  deserializeAddress,
  integer,
  mConStr0,
  MeshTxBuilder,
  MeshWallet,
  mint,
  mPubKeyAddress,
  output,
  resolveScriptHash,
  spend,
  stringToHex,
  TxBuilder,
  UTxO,
} from "@meshsdk/core";
import { deserializeTx } from "@meshsdk/core-cst";

import { MeshPlutusNFTContract } from "../src";
import { Ledger, ledger } from "./emulator";

/** How a contract is given its builder: a TxBuilder, or the deprecated MeshTxBuilder */
type Input = "builder" | "mesh";

type Collection = { collectionName: string; paramUtxo?: UTxO["input"] };

const connect = (
  l: Ledger,
  wallet: MeshWallet,
  collection: Collection,
  input: Input = "builder",
) =>
  new MeshPlutusNFTContract(
    input === "builder"
      ? { builder: l.builder, wallet }
      : {
          mesh: new MeshTxBuilder({ fetcher: l.emulator }),
          fetcher: l.emulator,
          wallet,
          networkId: 0,
        },
    collection,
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

/** The output of a transaction at an index: the emulator lists a transaction's outputs in no fixed order */
const outputAt = async (l: Ledger, txHash: string, outputIndex: number) =>
  (await l.emulator.fetchUTxOs(txHash, outputIndex))[0];

/** The metadata of a transaction under a label, maps written as plain objects */
const metadataOf = (tx: string, label: bigint) => {
  const plain = (value: unknown): unknown =>
    value instanceof Map
      ? Object.fromEntries(
          [...value].map(([key, item]) => [String(plain(key)), plain(item)]),
        )
      : Array.isArray(value)
        ? value.map(plain)
        : value;
  return plain(
    deserializeTx(tx).auxiliaryData()?.metadata()?.toCore().get(label),
  );
};

const outRefsOf = (
  inputs: readonly { transactionId(): string; index(): bigint }[],
) => inputs.map((input) => `${input.transactionId()}#${input.index()}`);

/** The out refs a transaction spends */
const inputsOf = (tx: string) =>
  outRefsOf(deserializeTx(tx).body().inputs().values());

/** The out refs a transaction puts up as collateral */
const collateralOf = (tx: string) =>
  outRefsOf(deserializeTx(tx).body().collateral()?.values() ?? []);

const outRefOf = ({ input }: UTxO) => `${input.txHash}#${input.outputIndex}`;

/** The wallet listing its UTxOs without `kept`, as an application keeps a UTxO from selection */
const listedWithout = (wallet: MeshWallet, kept: UTxO): MeshWallet =>
  new Proxy(wallet, {
    get: (target, key) => {
      if (key === "getUtxos")
        return async () =>
          (await target.getUtxos()).filter(
            (utxo) => outRefOf(utxo) !== outRefOf(kept),
          );
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

/**
 * What a mint transaction holds besides the inputs that pay for it, its change and fee: the
 * oracle output, the fee output, the mint, the collateral inputs, the redeemers' data, the
 * scripts and the auxiliary data
 */
const madeBy = (tx: string) => {
  const transaction = deserializeTx(tx);
  const body = transaction.body();
  const witnesses = transaction.witnessSet();
  return {
    outputs: body
      .outputs()
      .slice(0, 2)
      .map((made) => made.toCbor()),
    mint: body.mint(),
    collateral: outRefsOf(body.collateral()?.values() ?? []),
    redeemers: witnesses
      .redeemers()
      ?.values()
      .map((redeemer) => [redeemer.tag(), redeemer.data().toCbor()]),
    scripts: witnesses
      .plutusV3Scripts()
      ?.values()
      .map((script) => script.toCbor()),
    auxiliaryData: transaction.auxiliaryData()?.toCbor(),
  };
};

const nftMetadata: AssetMetadata = {
  name: "Mesh Token",
  image: "ipfs://QmRzicpReutwCkM6aotuKjErFCUD213DpwPq6ByuzMJaua",
  mediaType: "image/jpg",
  description: "This NFT was minted by Mesh (https://meshjs.dev/).",
};

/** Sets up the oracle of a collection by `owner`; the collection names its parameter UTxO */
const setUp = async (
  l: Ledger,
  owner: MeshWallet,
  collectionName: string,
  lovelacePrice: number,
) => {
  const { tx, paramUtxo } = await connect(l, owner, {
    collectionName,
  }).setupOracle(lovelacePrice);
  const txHash = await l.submit(tx, owner);
  return { txHash, collection: { collectionName, paramUtxo } };
};

/** Sends all of a wallet's UTxOs to itself as one, which is then also its collateral */
const consolidate = async (l: Ledger, wallet: MeshWallet) => {
  const address = await wallet.getChangeAddress();
  const { tx } = await l.builder.build([], {
    payer: wallet,
    sendAllTo: address,
  });
  await l.submit(tx, wallet);
};

describe("Plutus NFT", () => {
  it("sets up the oracle with the wallet's first UTxO as its parameter", async () => {
    const l = await ledger(1);
    const [owner] = l.wallets as [MeshWallet];
    const ownerAddress = await owner.getChangeAddress();
    const [firstUtxo] = await owner.getUtxos();

    const contract = connect(l, owner, { collectionName: "Mesh" });
    const { tx, paramUtxo } = await contract.setupOracle(5_000_000);
    expect(paramUtxo).toEqual(firstUtxo!.input);
    expect(contract.paramUtxo).toEqual(firstUtxo!.input);
    const setupHash = await l.submit(tx, owner);

    const oracleNftPolicyId = resolveScriptHash(
      contract.getOracleNFTCbor(),
      "V3",
    );
    const oracle = await outputAt(l, setupHash, 0);
    expect(oracle?.output.address).toBe(contract.oracleAddress);
    expect(quantityOf([oracle!], oracleNftPolicyId)).toBe(1n);
    expect(oracle!.output.amount).toHaveLength(2);
    expect(await contract.getOracleData()).toMatchObject({
      nftIndex: 0n,
      lovelacePrice: 5_000_000n,
      oracleUtxo: { input: oracle!.input },
      oracleNftPolicyId,
      feeCollectorAddress: ownerAddress,
    });
    // The parameter UTxO is spent: the oracle token's policy can mint once
    expect(
      (await owner.getUtxos()).map(({ input }) => input),
    ).not.toContainEqual(firstUtxo!.input);
  });

  it("sets up the oracle from a wallet's only UTxO, which is also its collateral", async () => {
    const l = await ledger(1);
    const [owner] = l.wallets as [MeshWallet];
    await consolidate(l, owner);
    const [only, ...others] = await owner.getUtxos();
    expect(others).toEqual([]);
    expect((await owner.getCollateral()).map(outRefOf)).toEqual([
      outRefOf(only!),
    ]);

    // The contract spends it as the parameter UTxO, and the wallet puts it up as collateral too
    const contract = connect(l, owner, { collectionName: "Only" });
    const { tx, paramUtxo } = await contract.setupOracle(5_000_000);
    expect(paramUtxo).toEqual(only!.input);
    expect(inputsOf(tx)).toEqual([outRefOf(only!)]);
    expect(collateralOf(tx)).toEqual([outRefOf(only!)]);
    await l.submit(tx, owner);
    expect(await contract.getOracleData()).toMatchObject({
      nftIndex: 0n,
      lovelacePrice: 5_000_000n,
      feeCollectorAddress: await owner.getChangeAddress(),
    });
  });

  it("puts up the wallets' collateral, which the builder would not choose", async () => {
    const l = await ledger(2);
    const [owner, buyer] = l.wallets as [MeshWallet, MeshWallet];
    // Plain UTxOs below the wallets' 5 ADA collateral: left to choose, the builder takes one
    for (const wallet of [owner, buyer]) {
      const address = await wallet.getChangeAddress();
      l.emulator.fund(address, { lovelace: 2_000_000n });
      l.emulator.fund(address, { lovelace: 3_000_000n });
    }
    CachedFetcher.wrap(l.emulator).clearVolatile();
    const fiveAda = [{ unit: "lovelace", quantity: "5000000" }];

    const [ownerCollateral] = await owner.getCollateral();
    expect(ownerCollateral!.output.amount).toEqual(fiveAda);
    const { tx, paramUtxo } = await connect(l, owner, {
      collectionName: "Kept",
    }).setupOracle(5_000_000);
    expect(collateralOf(tx)).toEqual([outRefOf(ownerCollateral!)]);
    await l.submit(tx, owner);

    const [buyerCollateral] = await buyer.getCollateral();
    expect(buyerCollateral!.output.amount).toEqual(fiveAda);
    const collection = { collectionName: "Kept", paramUtxo };
    const mintTx = await connect(l, buyer, collection).mintPlutusNFT();
    expect(collateralOf(mintTx)).toEqual([outRefOf(buyerCollateral!)]);
    await l.submit(mintTx, buyer);
    expect((await connect(l, buyer, collection).getOracleData()).nftIndex).toBe(
      1n,
    );
  });

  it("mints NFTs whose index counts up, paying the fee collector", async () => {
    const l = await ledger(2);
    const [owner, buyer] = l.wallets as [MeshWallet, MeshWallet];
    const ownerAddress = await owner.getChangeAddress();
    const { collection } = await setUp(l, owner, "Mesh", 5_000_000);
    const data = await connect(l, buyer, collection).getOracleData();

    const before = quantityOf(
      await l.emulator.fetchAddressUTxOs(ownerAddress),
      "lovelace",
    );
    const firstMint = await connect(l, buyer, collection).mintPlutusNFT(
      nftMetadata,
    );
    const firstHash = await l.submit(firstMint, buyer);
    const firstUnit = data.policyId + stringToHex("Mesh (0)");
    expect(quantityOf(await buyer.getUtxos(), firstUnit)).toBe(1n);
    expect(metadataOf(firstMint, 721n)).toEqual({
      [data.policyId]: { "Mesh (0)": nftMetadata },
    });
    const oracle = await outputAt(l, firstHash, 0);
    expect(oracle?.output.address).toBe(data.oracleUtxo.output.address);
    expect(oracle!.output.amount).toHaveLength(2);
    expect(quantityOf([oracle!], data.oracleNftPolicyId)).toBe(1n);
    const fee = await outputAt(l, firstHash, 1);
    expect(fee?.output).toMatchObject({
      address: ownerAddress,
      amount: [{ unit: "lovelace", quantity: "5000000" }],
    });
    expect(
      quantityOf(await l.emulator.fetchAddressUTxOs(ownerAddress), "lovelace") -
        before,
    ).toBe(5_000_000n);
    expect(await connect(l, buyer, collection).getOracleData()).toMatchObject({
      nftIndex: 1n,
      lovelacePrice: 5_000_000n,
      feeCollectorAddress: ownerAddress,
    });

    const secondMint = await connect(l, buyer, collection).mintPlutusNFT();
    await l.submit(secondMint, buyer);
    expect(
      quantityOf(
        await buyer.getUtxos(),
        data.policyId + stringToHex("Mesh (1)"),
      ),
    ).toBe(1n);
    expect(deserializeTx(secondMint).auxiliaryData()).toBeUndefined();
    const after = await connect(l, owner, collection).getOracleData();
    expect(after.nftIndex).toBe(2n);
    expect(quantityOf([after.oracleUtxo], data.oracleNftPolicyId)).toBe(1n);
  });

  it("refuses a mint that does not pay the fee collector", async () => {
    const l = await ledger(2);
    const [owner, buyer] = l.wallets as [MeshWallet, MeshWallet];
    const { collection } = await setUp(l, owner, "Mesh", 5_000_000);
    const contract = connect(l, buyer, collection);
    const data = await contract.getOracleData();

    await expect(
      l.builder.build(
        [
          spend.plutus({
            utxo: data.oracleUtxo,
            script: { code: contract.getOracleCbor(), version: "V3" },
            redeemer: { data: mConStr0([]) },
            label: "oracle",
          }),
          output({
            address: contract.oracleAddress,
            value: { [data.oracleNftPolicyId]: 1n },
            datum: {
              type: "inline",
              data: {
                type: "JSON",
                content: conStr0([
                  integer(1),
                  integer(data.lovelacePrice),
                  data.feeCollectorAddressObj,
                ]),
              },
            },
          }),
          mint.plutus({
            script: { code: contract.getNFTCbor(), version: "V3" },
            redeemer: { data: mConStr0([]) },
            assets: { [stringToHex("Mesh (0)")]: 1n },
          }),
        ],
        { payer: buyer },
      ),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED", label: "oracle" });
  });

  it("refuses an NFT named off the oracle's count", async () => {
    const l = await ledger(2);
    const [owner, buyer] = l.wallets as [MeshWallet, MeshWallet];
    const { collection } = await setUp(l, owner, "Mesh", 5_000_000);
    const contract = connect(l, buyer, collection);
    const data = await contract.getOracleData();

    await expect(
      l.builder.build(
        [
          spend.plutus({
            utxo: data.oracleUtxo,
            script: { code: contract.getOracleCbor(), version: "V3" },
            redeemer: { data: mConStr0([]) },
          }),
          output({
            address: contract.oracleAddress,
            value: { [data.oracleNftPolicyId]: 1n },
            datum: {
              type: "inline",
              data: {
                type: "JSON",
                content: conStr0([
                  integer(1),
                  integer(data.lovelacePrice),
                  data.feeCollectorAddressObj,
                ]),
              },
            },
          }),
          mint.plutus({
            script: { code: contract.getNFTCbor(), version: "V3" },
            redeemer: { data: mConStr0([]) },
            assets: { [stringToHex("Mesh (7)")]: 1n },
            label: "nft",
          }),
          output({
            address: data.feeCollectorAddress,
            value: { lovelace: 5_000_000n },
          }),
        ],
        { payer: buyer },
      ),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED", label: "nft" });
  });

  it("refuses a second oracle token for the same parameter UTxO", async () => {
    const l = await ledger(1);
    const [owner] = l.wallets as [MeshWallet];
    const { collection } = await setUp(l, owner, "Mesh", 5_000_000);

    await expect(
      l.builder.build(
        mint.plutus({
          script: {
            code: connect(l, owner, collection).getOracleNFTCbor(),
            version: "V3",
          },
          redeemer: { data: mConStr0([]) },
          assets: { "": 1n },
          label: "oracle token",
        }),
        { payer: owner },
      ),
    ).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
      label: "oracle token",
    });
  });

  it("refuses a mint on an oracle another mint has spent", async () => {
    const l = await ledger(3);
    const [owner, first, second] = l.wallets as [
      MeshWallet,
      MeshWallet,
      MeshWallet,
    ];
    const { collection } = await setUp(l, owner, "Mesh", 5_000_000);
    const { oracleUtxo } = await connect(l, owner, collection).getOracleData();

    const firstMint = await connect(l, first, collection).mintPlutusNFT();
    const secondMint = await connect(l, second, collection).mintPlutusNFT();
    await l.submit(firstMint, first);
    await expect(l.submit(secondMint, second)).rejects.toThrow(
      `UtxoNotAvailable: outputs not in the ledger: ${oracleUtxo.input.txHash}#${oracleUtxo.input.outputIndex}`,
    );
  });
});

/** The transaction `setupOracle` builds, built with the MeshTxBuilder chain */
const setupWithChain = async (
  l: Ledger,
  wallet: MeshWallet,
  collectionName: string,
  lovelacePrice: number,
) => {
  const utxos = await wallet.getUtxos();
  const [collateral] = await wallet.getCollateral();
  const [walletAddress] = await wallet.getUsedAddresses();
  const paramUtxo = utxos[0]!;
  const contract = connect(l, wallet, {
    collectionName,
    paramUtxo: paramUtxo.input,
  });
  const paramScript = contract.getOracleNFTCbor();
  const policyId = resolveScriptHash(paramScript, "V3");
  const { pubKeyHash, stakeCredentialHash } = deserializeAddress(
    walletAddress!,
  );
  const tx = await new MeshTxBuilder({ fetcher: l.emulator })
    .txIn(
      paramUtxo.input.txHash,
      paramUtxo.input.outputIndex,
      paramUtxo.output.amount,
      paramUtxo.output.address,
    )
    .mintPlutusScriptV3()
    .mint("1", policyId, "")
    .mintingScript(paramScript)
    .mintRedeemerValue(mConStr0([]))
    .txOut(contract.oracleAddress, [{ unit: policyId, quantity: "1" }])
    .txOutInlineDatumValue(
      mConStr0([
        0,
        lovelacePrice,
        mPubKeyAddress(pubKeyHash, stakeCredentialHash),
      ]),
    )
    .txInCollateral(
      collateral!.input.txHash,
      collateral!.input.outputIndex,
      collateral!.output.amount,
      collateral!.output.address,
    )
    .changeAddress(walletAddress!)
    .selectUtxosFrom(utxos)
    .complete();
  return { tx, paramUtxo: paramUtxo.input };
};

/**
 * The transaction `mintPlutusNFT` builds, built with the MeshTxBuilder chain; the oracle's count,
 * which `getOracleData` reads as a bigint, is counted up in bigint arithmetic
 */
const mintWithChain = async (
  l: Ledger,
  wallet: MeshWallet,
  collection: Collection,
  assetMetadata?: AssetMetadata,
) => {
  const utxos = await wallet.getUtxos();
  const [collateral] = await wallet.getCollateral();
  const [walletAddress] = await wallet.getUsedAddresses();
  const contract = connect(l, wallet, collection);
  const {
    nftIndex,
    policyId,
    lovelacePrice,
    oracleUtxo,
    oracleNftPolicyId,
    feeCollectorAddress,
    feeCollectorAddressObj,
  } = await contract.getOracleData();
  const tokenName = `${collection.collectionName} (${nftIndex})`;
  const tx = new MeshTxBuilder({ fetcher: l.emulator })
    .spendingPlutusScriptV3()
    .txIn(
      oracleUtxo.input.txHash,
      oracleUtxo.input.outputIndex,
      oracleUtxo.output.amount,
      oracleUtxo.output.address,
    )
    .txInRedeemerValue(mConStr0([]))
    .txInScript(contract.getOracleCbor())
    .txInInlineDatumPresent()
    .txOut(contract.oracleAddress, [{ unit: oracleNftPolicyId, quantity: "1" }])
    .txOutInlineDatumValue(
      conStr0([
        integer(BigInt(nftIndex) + 1n),
        integer(lovelacePrice),
        feeCollectorAddressObj,
      ]),
      "JSON",
    )
    .mintPlutusScriptV3()
    .mint("1", policyId, stringToHex(tokenName))
    .mintingScript(contract.getNFTCbor());
  if (assetMetadata) {
    tx.metadataValue(721, {
      [policyId]: { [tokenName]: { ...assetMetadata } },
    });
  }
  tx.mintRedeemerValue(mConStr0([]))
    .txOut(feeCollectorAddress, [
      { unit: "lovelace", quantity: lovelacePrice.toString() },
    ])
    .txInCollateral(
      collateral!.input.txHash,
      collateral!.input.outputIndex,
      collateral!.output.amount,
      collateral!.output.address,
    )
    .changeAddress(walletAddress!)
    .selectUtxosFrom(utxos);
  return tx.complete();
};

describe("Plutus NFT and the MeshTxBuilder chain", () => {
  it("builds the transactions the chain builds", async () => {
    const l = await ledger(2);
    const [owner, buyer] = l.wallets as [MeshWallet, MeshWallet];

    const setup = await connect(l, owner, {
      collectionName: "Same",
    }).setupOracle(3_000_000);
    expect(setup).toEqual(await setupWithChain(l, owner, "Same", 3_000_000));
    await l.submit(setup.tx, owner);

    const collection = { collectionName: "Same", paramUtxo: setup.paramUtxo };
    const firstMint = await connect(l, buyer, collection).mintPlutusNFT(
      nftMetadata,
    );
    expect(firstMint).toBe(
      await mintWithChain(l, buyer, collection, nftMetadata),
    );
    await l.submit(firstMint, buyer);

    // The buyer now holds its collateral UTxO of 5 ADA and the change of the first mint, which
    // holds the NFT. Its UTxOs are listed without the collateral UTxO, so selection spends the
    // change, and the collateral UTxO is only put up
    const [walletCollateral] = await buyer.getCollateral();
    const collateralRef = outRefOf(walletCollateral!);
    const listed = listedWithout(buyer, walletCollateral!);
    const chainMint = await mintWithChain(l, listed, collection);
    const secondMint = await connect(l, listed, collection).mintPlutusNFT();
    expect(secondMint).toBe(chainMint);
    expect(inputsOf(secondMint)).not.toContain(collateralRef);
    expect(madeBy(secondMint).collateral).toEqual([collateralRef]);
    await l.submit(secondMint, buyer);
  });

  it("mints on an oracle the chain set up and counted up", async () => {
    const l = await ledger(2);
    const [owner, buyer] = l.wallets as [MeshWallet, MeshWallet];
    const setup = await setupWithChain(l, owner, "Chain", 2_000_000);
    await l.submit(setup.tx, owner);
    const collection = { collectionName: "Chain", paramUtxo: setup.paramUtxo };
    await l.submit(await mintWithChain(l, buyer, collection), buyer);

    await l.submit(
      await connect(l, buyer, collection).mintPlutusNFT(nftMetadata),
      buyer,
    );
    const { nftIndex, policyId } = await connect(
      l,
      owner,
      collection,
    ).getOracleData();
    expect(nftIndex).toBe(2n);
    expect(
      quantityOf(await buyer.getUtxos(), policyId + stringToHex("Chain (1)")),
    ).toBe(1n);
  });
});

describe("Plutus NFT, the deprecated MeshTxBuilder input", () => {
  it("sets up and mints with a TxBuilder on the given fetcher", async () => {
    const l = await ledger(1);
    const [owner] = l.wallets as [MeshWallet];
    const contract = connect(l, owner, { collectionName: "Old" }, "mesh");
    expect(contract.builder.network.name).toBe("preprod");

    const { tx } = await contract.setupOracle(2_000_000);
    await l.submit(tx, owner);
    // The same contract builds the next transaction: a build leaves nothing behind
    await l.submit(await contract.mintPlutusNFT(), owner);
    const { nftIndex, policyId } = await contract.getOracleData();
    expect(nftIndex).toBe(1n);
    expect(
      quantityOf(await owner.getUtxos(), policyId + stringToHex("Old (0)")),
    ).toBe(1n);
  });
});

describe("Plutus NFT's oracle address", () => {
  it("is on the network of the builder, or of networkId", () => {
    const onBuilder = (network: "mainnet" | "preprod") =>
      new MeshPlutusNFTContract(
        { builder: new TxBuilder({ network }) },
        { collectionName: "Net" },
      ).oracleAddress;
    const onMesh = (networkId: number) =>
      new MeshPlutusNFTContract(
        { mesh: new MeshTxBuilder(), networkId },
        { collectionName: "Net" },
      ).oracleAddress;

    expect(onBuilder("mainnet")).toMatch(/^addr1/);
    expect(onBuilder("preprod")).toMatch(/^addr_test1/);
    expect(onMesh(1)).toBe(onBuilder("mainnet"));
    expect(onMesh(0)).toBe(onBuilder("preprod"));
  });
});
