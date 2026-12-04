import {
  deserializeAddress,
  deserializeDatum,
  ForgeScript,
  mConStr,
  mConStr0,
  mConStr1,
  MeshTxBuilder,
  MeshWallet,
  mScriptAddress,
  resolveScriptHash,
  serializeData,
  stringToHex,
  toUtxo,
  UTxO,
} from "@meshsdk/core";
import { deserializeTx, fromCardanoMetadatum } from "@meshsdk/core-cst";

import { MeshContentOwnershipContract } from "../src";
import { ledger } from "./emulator";

type Input = "builder" | "mesh";

type Setup = ConstructorParameters<typeof MeshContentOwnershipContract>[1];

type RefScriptUtxos = NonNullable<Setup["refScriptUtxos"]>;

type ScriptInfo = MeshContentOwnershipContract["scriptInfo"];

/** The scripts the contract reads as reference scripts, by their key in `refScriptUtxos` */
const REFERENCE_SCRIPTS = {
  contentRegistry: "ContentRegistry",
  contentRefToken: "ContentRefToken",
  ownershipRegistry: "OwnershipRegistry",
  ownershipRefToken: "OwnershipRefToken",
} as const;

/** Every script `sendRefScriptOnchain` sends, with its key in `scriptInfo` */
const SCRIPT_INDICES = {
  OracleNFT: "oracleNFT",
  OracleValidator: "oracleValidator",
  ContentRegistry: "contentRegistry",
  ContentRefToken: "contentRefToken",
  OwnershipRegistry: "ownershipRegistry",
  OwnershipRefToken: "ownershipRefToken",
} as const;

const registryName = (n: number) => stringToHex(`Registry (${n})`);

/** The policy id of the token `mintUserToken` mints for the wallet at `address` */
const userPolicyId = (address: string) =>
  resolveScriptHash(
    ForgeScript.fromNativeScript({
      type: "all",
      scripts: [
        { type: "sig", keyHash: deserializeAddress(address).pubKeyHash },
      ],
    }),
  );

const quantityOf = (utxo: UTxO, unit: string) =>
  BigInt(utxo.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");

const datumOf = (utxo: UTxO) => deserializeDatum(utxo.output.plutusData!);

/** The datum of a registry: its count and its records */
const registryDatum = (records: unknown[]) => ({
  constructor: 0n,
  fields: [{ int: BigInt(records.length) }, { list: records }],
});

/** An owner record of the ownership registry: the policy id and name of the owner's token */
const ownerRecord = (unit: string) => ({
  list: [{ bytes: unit.slice(0, 56) }, { bytes: unit.slice(56) }],
});

const outRef = ({ input }: UTxO) => `${input.txHash}#${input.outputIndex}`;

/** What a transaction spends, reads, mints and asks to sign, as its body states it */
const bodyOf = (tx: string) => {
  const body = deserializeTx(tx).toCore().body;
  const refs = (inputs?: { txId: string; index: number }[]) =>
    (inputs ?? []).map(({ txId, index }) => `${txId}#${index}`).sort();
  return {
    inputs: refs(body.inputs),
    referenceInputs: refs(body.referenceInputs),
    collaterals: refs(body.collaterals),
    requiredSigners: body.requiredExtraSignatures ?? [],
    mint: Object.fromEntries(body.mint ?? []),
  };
};

/** The oracle datum, as the contract writes it */
const oracleDatum = (
  scriptInfo: ScriptInfo,
  opsKey: string,
  stakeCredential: string,
  contentCount: number,
  ownershipCount: number,
) =>
  mConStr0([
    scriptInfo.oracleNFT.hash,
    mScriptAddress(scriptInfo.oracleValidator.hash, stakeCredential),
    scriptInfo.contentRefToken.hash,
    mScriptAddress(scriptInfo.contentRegistry.hash, stakeCredential),
    contentCount,
    scriptInfo.ownershipRefToken.hash,
    mScriptAddress(scriptInfo.ownershipRegistry.hash, stakeCredential),
    ownershipCount,
    opsKey,
    opsKey,
  ]);

/**
 * A ledger with three wallets: the operator, whose address is the contract's operation
 * address, a user and a stranger. Each holds one more output of 100 ADA: selection takes plain
 * UTxOs before those holding tokens, and the largest first, so it pays from that one and leaves
 * the output of 5 ADA the wallet gives for collateral to the next transactions.
 * `contract(wallet)` is the contract of a wallet, with the `builder` input or the deprecated
 * `mesh` one, set up with what `configure` was given.
 */
const world = async (input: Input) => {
  const { emulator, builder, wallets, submit } = await ledger(3);
  const [operator, user, stranger] = wallets as [
    MeshWallet,
    MeshWallet,
    MeshWallet,
  ];
  for (const wallet of wallets)
    emulator.fund(await wallet.getChangeAddress(), {
      lovelace: 100_000_000n,
    });
  const operationAddress = await operator.getChangeAddress();
  let setup: Partial<Setup> = {};
  const contracts = new Map<MeshWallet, MeshContentOwnershipContract>();
  const configure = (more: Partial<Setup>) => {
    setup = { ...setup, ...more };
    contracts.clear();
  };
  const contract = (wallet: MeshWallet = operator) => {
    let made = contracts.get(wallet);
    if (!made) {
      made = new MeshContentOwnershipContract(
        input === "builder"
          ? { builder, wallet }
          : {
              mesh: new MeshTxBuilder({ fetcher: emulator }),
              fetcher: emulator,
              wallet,
              networkId: 0,
            },
        { operationAddress, ...setup },
      );
      contracts.set(wallet, made);
    }
    return made;
  };
  const utxosAt = (address: string, unit?: string) =>
    emulator.fetchAddressUTxOs(address, unit);

  /** Mints the oracle NFT with `mintOneTimeMintingPolicy` */
  const mintOracleNFT = async () => {
    const { tx, paramUtxo } = await contract().mintOneTimeMintingPolicy();
    await submit(tx, operator);
    configure({ paramUtxo });
  };

  /** Mints the oracle NFT, sets up the oracle and sends the four reference scripts */
  const deploy = async () => {
    await mintOracleNFT();
    await submit(await contract().setupOracleUtxo(), operator);
    const refScriptUtxos = {} as RefScriptUtxos;
    for (const [key, scriptIndex] of Object.entries(REFERENCE_SCRIPTS)) {
      const txHash = await submit(
        await contract().sendRefScriptOnchain(scriptIndex),
        operator,
      );
      refScriptUtxos[key as keyof RefScriptUtxos] = { txHash, outputIndex: 0 };
    }
    configure({ refScriptUtxos });
    return contract().scriptInfo;
  };

  /** Deploys, then creates the registry pair 0 */
  const registries = async () => {
    const scriptInfo = await deploy();
    await submit(await contract().createContentRegistry(), operator);
    await submit(await contract().createOwnershipRegistry(), operator);
    return scriptInfo;
  };

  /** Mints a user token for `wallet` with `mintUserToken`, and gives its unit */
  const userToken = async (wallet: MeshWallet, tokenName: string) => {
    await submit(await contract(wallet).mintUserToken(tokenName), wallet);
    return (
      userPolicyId(await wallet.getChangeAddress()) + stringToHex(tokenName)
    );
  };

  /** The UTxO of `wallet` holding the token */
  const holding = async (wallet: MeshWallet, unit: string) => {
    const [utxo] = await utxosAt(await wallet.getChangeAddress(), unit);
    return utxo!;
  };

  /** The UTxO of the oracle */
  const oracle = async () => {
    const { oracleValidator, oracleNFT } = contract().scriptInfo;
    const [utxo] = await utxosAt(oracleValidator.address, oracleNFT.hash);
    return utxo!;
  };

  return {
    emulator,
    builder,
    operator,
    user,
    stranger,
    operationAddress,
    configure,
    contract,
    submit,
    utxosAt,
    mintOracleNFT,
    deploy,
    registries,
    userToken,
    holding,
    oracle,
  };
};

type World = Awaited<ReturnType<typeof world>>;

/** The out ref of the UTxO the wallet gives for collateral */
const collateralOf = async (wallet: MeshWallet) =>
  outRef((await wallet.getCollateral())[0]!);

/** A UTxO of the wallet other than the one it gives for collateral */
const spareUtxo = async (wallet: MeshWallet) => {
  const collateral = await collateralOf(wallet);
  return (await wallet.getUtxos()).find((utxo) => outRef(utxo) !== collateral)!;
};

/** A contract of another operation address, on the deployment of `contract()` */
const elsewhere = async (w: World, wallet: MeshWallet) => {
  const { paramUtxo, refScriptUtxos } = w.contract();
  return new MeshContentOwnershipContract(
    { builder: w.builder, wallet },
    {
      operationAddress: await wallet.getChangeAddress(),
      paramUtxo,
      refScriptUtxos,
    },
  );
};

/**
 * Every flow of the contract in order: the setup, a registry pair, a user token, content
 * created, updated and transferred, then the registries and the oracle stopped
 */
const everyFlow = async (w: World) => {
  const { emulator, operator, user, stranger, contract, submit, utxosAt } = w;
  const {
    contentRegistry,
    contentRefToken,
    ownershipRegistry,
    ownershipRefToken,
    oracleValidator,
    oracleNFT,
  } = await w.registries();
  const owner = await w.userToken(user, "MeshContentOwnership");
  await submit(
    await contract(user).createContent(owner, stringToHex("QmFirst"), 0),
    user,
  );
  await submit(
    await contract(user).updateContent({
      ownerTokenUtxo: await w.holding(user, owner),
      registryNumber: 0,
      newContentHashHex: stringToHex("QmUpdated"),
      contentNumber: 0,
    }),
    user,
  );
  expect(await contract().getContent(0, 0)).toBe("QmUpdated");
  const newOwner = await w.userToken(stranger, "NewOwner");
  await submit(
    await contract(user).transferContent({
      ownerTokenUtxo: await w.holding(user, owner),
      registryNumber: 0,
      newOwnerAssetHex: newOwner,
      contentNumber: 0,
    }),
    user,
  );
  const [ownership] = await utxosAt(ownershipRegistry.address);
  expect(datumOf(ownership!)).toEqual(registryDatum([ownerRecord(newOwner)]));

  await submit(await contract().stopContentRegistry(0), operator);
  await submit(await contract().stopOwnershipRegistry(0), operator);
  const { input } = await spareUtxo(operator);
  await submit(
    await contract().stopOracle(input.txHash, input.outputIndex),
    operator,
  );
  for (const address of [
    contentRegistry.address,
    ownershipRegistry.address,
    oracleValidator.address,
  ])
    expect(await utxosAt(address)).toEqual([]);
  for (const unit of [
    contentRefToken.hash + registryName(0),
    ownershipRefToken.hash + registryName(0),
    oracleNFT.hash,
  ])
    expect(await emulator.fetchAssetAddresses(unit)).toEqual([]);
};

describe("Content ownership", () => {
  beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => {});
  });

  it("mints the oracle NFT, then locks it at the oracle with its datum", async () => {
    const { operator, operationAddress, configure, contract, submit, utxosAt } =
      await world("builder");
    const [first] = await operator.getUtxos();
    const minter = contract();
    const { tx, paramUtxo } = await minter.mintOneTimeMintingPolicy();
    // The first UTxO of the wallet parameterizes the policy and is spent
    expect(paramUtxo).toEqual(first!.input);
    expect(bodyOf(tx).inputs).toContain(outRef(first!));
    expect(minter.paramUtxo).toEqual(paramUtxo);
    const { oracleNFT, oracleValidator } = minter.scriptInfo;
    expect(bodyOf(tx)).toMatchObject({
      mint: { [oracleNFT.hash]: 1n },
      collaterals: [await collateralOf(operator)],
      requiredSigners: [],
    });
    await submit(tx, operator);
    const held = await utxosAt(operationAddress, oracleNFT.hash);
    expect(held.map((utxo) => quantityOf(utxo, oracleNFT.hash))).toEqual([1n]);

    // The contract that minted holds the new parameter, as one made with it does
    configure({ paramUtxo });
    expect(contract().scriptInfo).toEqual(minter.scriptInfo);
    await submit(await minter.setupOracleUtxo(), operator);
    const [oracle, ...others] = await utxosAt(oracleValidator.address);
    expect(others).toEqual([]);
    expect(oracle!.output.amount).toHaveLength(2);
    expect(quantityOf(oracle!, oracleNFT.hash)).toBe(1n);
    const { opsKey, scriptInfo, stakeCredential } = contract();
    const fields = datumOf(oracle!).fields;
    expect(fields).toHaveLength(10);
    expect(fields[0]).toEqual({ bytes: oracleNFT.hash });
    expect(fields[2]).toEqual({ bytes: scriptInfo.contentRefToken.hash });
    expect(fields[4]).toEqual({ int: 0n });
    expect(fields[5]).toEqual({ bytes: scriptInfo.ownershipRefToken.hash });
    expect(fields[7]).toEqual({ int: 0n });
    expect(fields.slice(8)).toEqual([{ bytes: opsKey }, { bytes: opsKey }]);
    // The whole datum, addresses included, in the bytes Mesh data is serialized to
    expect(oracle!.output.plutusData).toBe(
      serializeData(oracleDatum(scriptInfo, opsKey, stakeCredential!, 0, 0)),
    );
    const { contentNumber, ownershipNumber } = await contract().getOracleData();
    expect([Number(contentNumber), Number(ownershipNumber)]).toEqual([0, 0]);
  });

  it("sends each script on chain as a reference script, at the operation key's script", async () => {
    const { emulator, operator, contract, submit, mintOracleNFT } =
      await world("builder");
    await mintOracleNFT();
    const { scriptInfo, getOwnerNativeScript } = contract();
    const { scriptAddress } = getOwnerNativeScript();
    for (const [scriptIndex, key] of Object.entries(SCRIPT_INDICES)) {
      const txHash = await submit(
        await contract().sendRefScriptOnchain(
          scriptIndex as keyof typeof SCRIPT_INDICES,
        ),
        operator,
      );
      const [output] = await emulator.fetchUTxOs(txHash, 0);
      const { address, value, script } = toUtxo(output!);
      expect(address).toBe(scriptAddress);
      expect(Object.keys(value)).toEqual(["lovelace"]);
      expect(script).toMatchObject({
        type: "plutus",
        version: "V3",
        hash: scriptInfo[key].hash,
      });
    }
  });

  it("creates content and ownership registries, counted by the oracle", async () => {
    const { operator, contract, submit, utxosAt, deploy, oracle } =
      await world("builder");
    const { contentRegistry, contentRefToken, ownershipRegistry } =
      await deploy();
    const { ownershipRefToken } = contract().scriptInfo;
    for (const n of [0, 1]) {
      const content = await contract().createContentRegistry();
      expect(bodyOf(content).inputs).toContain(outRef(await oracle()));
      expect(bodyOf(content)).toMatchObject({
        mint: { [contentRefToken.hash + registryName(n)]: 1n },
        collaterals: [await collateralOf(operator)],
        requiredSigners: [],
      });
      await submit(content, operator);
      const ownership = await contract().createOwnershipRegistry();
      expect(bodyOf(ownership).inputs).toContain(outRef(await oracle()));
      expect(bodyOf(ownership)).toMatchObject({
        mint: { [ownershipRefToken.hash + registryName(n)]: 1n },
        collaterals: [await collateralOf(operator)],
        requiredSigners: [],
      });
      await submit(ownership, operator);
      const { contentNumber, ownershipNumber } =
        await contract().getOracleData();
      expect([Number(contentNumber), Number(ownershipNumber)]).toEqual([
        n + 1,
        n + 1,
      ]);
      for (const [registry, token] of [
        [contentRegistry, contentRefToken],
        [ownershipRegistry, ownershipRefToken],
      ] as const) {
        const [utxo, ...others] = await utxosAt(
          registry.address,
          token.hash + registryName(n),
        );
        expect(others).toEqual([]);
        expect(utxo!.output.amount).toHaveLength(2);
        expect(quantityOf(utxo!, token.hash + registryName(n))).toBe(1n);
        expect(datumOf(utxo!)).toEqual(registryDatum([]));
      }
    }
  });

  it("refuses a registry whose oracle datum changes more than the count", async () => {
    const w = await world("builder");
    await w.deploy();
    // A contract of another operation address writes its own keys into the oracle datum
    const other = await elsewhere(w, w.stranger);
    await expect(other.createContentRegistry()).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });
    await expect(other.createOwnershipRegistry()).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });
  });

  it("mints a user token with its token metadata", async () => {
    const { user, contract, submit, utxosAt } = await world("builder");
    const tokenName = "MeshContentOwnership";
    const tx = await contract(user).mintUserToken(tokenName, {
      name: "Mesh Content Ownership",
      description: "A user token",
    });
    const userAddress = await user.getChangeAddress();
    const policyId = userPolicyId(userAddress);
    const label721 = deserializeTx(tx)
      .auxiliaryData()
      ?.metadata()
      ?.metadata()
      ?.get(721n);
    expect(fromCardanoMetadatum(label721!)).toEqual(
      new Map([
        [
          policyId,
          new Map([
            [
              tokenName,
              new Map([
                ["name", "Mesh Content Ownership"],
                ["description", "A user token"],
              ]),
            ],
          ]),
        ],
      ]),
    );
    await submit(tx, user);
    const unit = policyId + stringToHex(tokenName);
    const held = await utxosAt(userAddress, unit);
    expect(held.map((utxo) => quantityOf(utxo, unit))).toEqual([1n]);
  });

  it("creates content in a registry pair and reads it back", async () => {
    const { user, contract, submit, utxosAt, registries, userToken, oracle } =
      await world("builder");
    const { contentRegistry, ownershipRegistry } = await registries();
    const owner = await userToken(user, "MeshContentOwnership");

    const first = await contract(user).createContent(
      owner,
      stringToHex("QmFirstContent"),
      0,
    );
    const { refScriptUtxos } = contract();
    expect(bodyOf(first)).toMatchObject({
      referenceInputs: [
        outRef(await oracle()),
        `${refScriptUtxos.contentRegistry.txHash}#0`,
        `${refScriptUtxos.ownershipRegistry.txHash}#0`,
      ].sort(),
      collaterals: [await collateralOf(user)],
      requiredSigners: [],
    });
    await submit(first, user);
    await submit(
      await contract(user).createContent(
        owner,
        stringToHex("QmSecondContent"),
        0,
      ),
      user,
    );
    const [content] = await utxosAt(contentRegistry.address);
    expect(datumOf(content!)).toEqual(
      registryDatum([
        { bytes: stringToHex("QmFirstContent") },
        { bytes: stringToHex("QmSecondContent") },
      ]),
    );
    expect(content!.output.amount).toHaveLength(2);
    const [ownership] = await utxosAt(ownershipRegistry.address);
    expect(datumOf(ownership!)).toEqual(
      registryDatum([ownerRecord(owner), ownerRecord(owner)]),
    );
    expect(ownership!.output.amount).toHaveLength(2);
    expect(await contract().getContent(0, 0)).toBe("QmFirstContent");
    expect(await contract().getContent(0, 1)).toBe("QmSecondContent");
    await expect(contract().getContent(0, 2)).rejects.toThrow(
      "Content not found",
    );
  });

  it("updates content with the owner's token, and transfers its ownership", async () => {
    const {
      user,
      stranger,
      contract,
      submit,
      utxosAt,
      registries,
      userToken,
      holding,
      oracle,
    } = await world("builder");
    const { contentRegistry, ownershipRegistry } = await registries();
    const owner = await userToken(user, "MeshContentOwnership");
    await submit(
      await contract(user).createContent(owner, stringToHex("QmFirst"), 0),
      user,
    );

    const ownerTokenUtxo = await holding(user, owner);
    const update = await contract(user).updateContent({
      ownerTokenUtxo,
      registryNumber: 0,
      newContentHashHex: stringToHex("QmUpdated"),
      contentNumber: 0,
    });
    const [ownershipBefore] = await utxosAt(ownershipRegistry.address);
    const [contentBefore] = await utxosAt(contentRegistry.address);
    const { refScriptUtxos } = contract();
    expect(bodyOf(update).inputs).toEqual(
      expect.arrayContaining([outRef(ownerTokenUtxo), outRef(contentBefore!)]),
    );
    expect(bodyOf(update)).toMatchObject({
      referenceInputs: [
        outRef(await oracle()),
        outRef(ownershipBefore!),
        `${refScriptUtxos.contentRegistry.txHash}#0`,
      ].sort(),
      collaterals: [await collateralOf(user)],
      requiredSigners: [],
    });
    await submit(update, user);
    expect(await contract().getContent(0, 0)).toBe("QmUpdated");
    // The owner's token is spent and returned with the change
    expect(await utxosAt(await user.getChangeAddress(), owner)).toHaveLength(1);

    const newOwner = await userToken(stranger, "NewOwner");
    const transfer = await contract(user).transferContent({
      ownerTokenUtxo: await holding(user, owner),
      registryNumber: 0,
      newOwnerAssetHex: newOwner,
      contentNumber: 0,
    });
    expect(bodyOf(transfer)).toMatchObject({
      referenceInputs: [
        outRef(await oracle()),
        `${refScriptUtxos.ownershipRegistry.txHash}#0`,
      ].sort(),
      collaterals: [await collateralOf(user)],
      requiredSigners: [],
    });
    await submit(transfer, user);
    const [ownership] = await utxosAt(ownershipRegistry.address);
    expect(datumOf(ownership!)).toEqual(registryDatum([ownerRecord(newOwner)]));
    expect(ownership!.output.amount).toHaveLength(2);

    // The new owner updates the content; the former owner can no longer
    await submit(
      await contract(stranger).updateContent({
        ownerTokenUtxo: await holding(stranger, newOwner),
        registryNumber: 0,
        newContentHashHex: stringToHex("QmByNewOwner"),
        contentNumber: 0,
      }),
      stranger,
    );
    expect(await contract().getContent(0, 0)).toBe("QmByNewOwner");
    await expect(
      contract(user).updateContent({
        ownerTokenUtxo: await holding(user, owner),
        registryNumber: 0,
        newContentHashHex: stringToHex("QmByFormerOwner"),
        contentNumber: 0,
      }),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });

  it("refuses an update and a transfer spending no owner token", async () => {
    const { user, stranger, contract, submit, registries, userToken } =
      await world("builder");
    await registries();
    const owner = await userToken(user, "MeshContentOwnership");
    await submit(
      await contract(user).createContent(owner, stringToHex("QmFirst"), 0),
      user,
    );
    const [strangerUtxo] = await stranger.getUtxos();

    await expect(
      contract(stranger).updateContent({
        ownerTokenUtxo: strangerUtxo!,
        registryNumber: 0,
        newContentHashHex: stringToHex("QmStolen"),
        contentNumber: 0,
      }),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
    await expect(
      contract(stranger).transferContent({
        ownerTokenUtxo: strangerUtxo!,
        registryNumber: 0,
        newOwnerAssetHex: owner.slice(0, 56) + stringToHex("Other"),
        contentNumber: 0,
      }),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });

  it("stops the registries and the oracle, burning their tokens, signed by the operation key", async () => {
    const {
      emulator,
      operator,
      contract,
      submit,
      utxosAt,
      registries,
      oracle,
    } = await world("builder");
    const {
      contentRegistry,
      contentRefToken,
      ownershipRegistry,
      ownershipRefToken,
      oracleValidator,
      oracleNFT,
    } = await registries();
    const { opsKey, refScriptUtxos } = contract();

    const stopContent = await contract().stopContentRegistry(0);
    expect(bodyOf(stopContent)).toMatchObject({
      requiredSigners: [opsKey],
      mint: { [contentRefToken.hash + registryName(0)]: -1n },
      referenceInputs: [
        outRef(await oracle()),
        `${refScriptUtxos.contentRefToken.txHash}#0`,
      ].sort(),
      collaterals: [await collateralOf(operator)],
    });
    await submit(stopContent, operator);
    expect(await utxosAt(contentRegistry.address)).toEqual([]);
    expect(
      await emulator.fetchAssetAddresses(
        contentRefToken.hash + registryName(0),
      ),
    ).toEqual([]);

    const stopOwnership = await contract().stopOwnershipRegistry(0);
    expect(bodyOf(stopOwnership)).toMatchObject({
      requiredSigners: [opsKey],
      mint: { [ownershipRefToken.hash + registryName(0)]: -1n },
      referenceInputs: [
        outRef(await oracle()),
        `${refScriptUtxos.ownershipRefToken.txHash}#0`,
      ].sort(),
      collaterals: [await collateralOf(operator)],
    });
    await submit(stopOwnership, operator);
    expect(await utxosAt(ownershipRegistry.address)).toEqual([]);
    expect(
      await emulator.fetchAssetAddresses(
        ownershipRefToken.hash + registryName(0),
      ),
    ).toEqual([]);

    const spare = await spareUtxo(operator);
    const stopOracle = await contract().stopOracle(
      spare.input.txHash,
      spare.input.outputIndex,
    );
    expect(bodyOf(stopOracle)).toMatchObject({
      requiredSigners: [opsKey],
      mint: { [oracleNFT.hash]: -1n },
      referenceInputs: [],
      collaterals: [await collateralOf(operator)],
    });
    expect(bodyOf(stopOracle).inputs).toEqual(
      expect.arrayContaining([outRef(spare), outRef(await oracle())]),
    );
    await submit(stopOracle, operator);
    expect(await utxosAt(oracleValidator.address)).toEqual([]);
    expect(await emulator.fetchAssetAddresses(oracleNFT.hash)).toEqual([]);
    expect(
      await emulator.fetchUTxOs(spare.input.txHash, spare.input.outputIndex),
    ).toEqual([]);
  });

  it("takes no stop without the operation key's signature", async () => {
    const w = await world("builder");
    const { operator, stranger, contract, submit } = w;
    await w.registries();
    const tx = await contract(stranger).stopContentRegistry(0);
    await expect(submit(tx, stranger)).rejects.toThrow("MissingVKeyWitnesses");
    const { input } = await spareUtxo(stranger);
    await expect(
      submit(
        await contract(stranger).stopOracle(input.txHash, input.outputIndex),
        stranger,
      ),
    ).rejects.toThrow("MissingVKeyWitnesses");

    // A contract of another operation address asks for its own key, not the oracle's stop key
    const other = await elsewhere(w, stranger);
    for (const stop of [
      () => other.stopContentRegistry(0),
      () => other.stopOwnershipRegistry(0),
      () => other.stopOracle(input.txHash, input.outputIndex),
    ])
      await expect(stop()).rejects.toMatchObject({
        code: "EVALUATION_FAILED",
      });

    await submit(tx, stranger, operator);
  });
});

describe("Content ownership, the deprecated MeshTxBuilder input", () => {
  beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => {});
  });

  it("builds every flow with a TxBuilder on the given fetcher and network", async () => {
    const w = await world("mesh");
    expect(w.contract().builder.network.name).toBe("preprod");
    await everyFlow(w);
  });
});

describe("Content ownership, outputs of the MeshTxBuilder chain", () => {
  beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => {});
  });

  it("reads and spends the oracle, reference scripts and registries the chain made", async () => {
    const w = await world("builder");
    const { emulator, operator, user, operationAddress, contract, submit } = w;
    const chain = () => new MeshTxBuilder({ fetcher: emulator });
    const payment = async () => ({
      utxos: await operator.getUtxos(),
      collateral: (await operator.getCollateral())[0]!,
    });
    await w.mintOracleNFT();
    const { scriptInfo, opsKey, stakeCredential, getOwnerNativeScript } =
      contract();
    const datum = (contentCount: number, ownershipCount: number) =>
      oracleDatum(
        scriptInfo,
        opsKey,
        stakeCredential!,
        contentCount,
        ownershipCount,
      );

    // The chain of `setupOracleUtxo`
    await submit(
      await chain()
        .txOut(scriptInfo.oracleValidator.address, [
          { unit: scriptInfo.oracleNFT.hash, quantity: "1" },
        ])
        .txOutInlineDatumValue(datum(0, 0))
        .changeAddress(operationAddress)
        .selectUtxosFrom((await payment()).utxos)
        .complete(),
      operator,
    );
    // The chain of `sendRefScriptOnchain`
    const refScriptUtxos = {} as RefScriptUtxos;
    for (const key of Object.keys(REFERENCE_SCRIPTS)) {
      const txHash = await submit(
        await chain()
          .txOut(getOwnerNativeScript().scriptAddress, [])
          .txOutReferenceScript(scriptInfo[key as keyof RefScriptUtxos].cbor)
          .changeAddress(operationAddress)
          .selectUtxosFrom((await payment()).utxos)
          .complete(),
        operator,
      );
      refScriptUtxos[key as keyof RefScriptUtxos] = { txHash, outputIndex: 0 };
    }
    w.configure({ refScriptUtxos });

    // The chains of `createContentRegistry` and `createOwnershipRegistry`
    for (const kind of ["content", "ownership"] as const) {
      const [refToken, registry, ref] =
        kind === "content"
          ? [
              scriptInfo.contentRefToken,
              scriptInfo.contentRegistry,
              refScriptUtxos.contentRefToken,
            ]
          : [
              scriptInfo.ownershipRefToken,
              scriptInfo.ownershipRegistry,
              refScriptUtxos.ownershipRefToken,
            ];
      // The content registry is created first, then the ownership registry
      const ownershipCount = kind === "content" ? 0 : 1;
      const oracleUtxo = await w.oracle();
      const { utxos, collateral } = await payment();
      await submit(
        await chain()
          .spendingPlutusScriptV3()
          .txIn(
            oracleUtxo.input.txHash,
            oracleUtxo.input.outputIndex,
            oracleUtxo.output.amount,
            oracleUtxo.output.address,
          )
          .txInInlineDatumPresent()
          .txInRedeemerValue(kind === "content" ? mConStr0([]) : mConStr1([]))
          .txInScript(scriptInfo.oracleValidator.cbor)
          .txOut(scriptInfo.oracleValidator.address, [
            { unit: scriptInfo.oracleNFT.hash, quantity: "1" },
          ])
          .txOutInlineDatumValue(datum(1, ownershipCount))
          .txOut(registry.address, [
            { unit: refToken.hash + registryName(0), quantity: "1" },
          ])
          .txOutInlineDatumValue(mConStr0([0, []]))
          .mintPlutusScriptV3()
          .mint("1", refToken.hash, registryName(0))
          .mintTxInReference(
            ref.txHash,
            ref.outputIndex,
            (refToken.cbor.length / 2).toString(),
            refToken.hash,
          )
          .mintRedeemerValue(mConStr0([]))
          .txInCollateral(
            collateral.input.txHash,
            collateral.input.outputIndex,
            collateral.output.amount,
            collateral.output.address,
          )
          .changeAddress(operationAddress)
          .selectUtxosFrom(utxos)
          .complete(),
        operator,
      );
    }

    // The chain of `createContent`
    const owner = await w.userToken(user, "MeshContentOwnership");
    const ownerAssetClass = [owner.slice(0, 56), owner.slice(56)];
    const [contentUtxo] = await w.utxosAt(scriptInfo.contentRegistry.address);
    const [ownershipUtxo] = await w.utxosAt(
      scriptInfo.ownershipRegistry.address,
    );
    const oracleUtxo = await w.oracle();
    const { utxos, collateral } = await payment();
    await submit(
      await chain()
        .spendingPlutusScriptV3()
        .txIn(
          contentUtxo!.input.txHash,
          contentUtxo!.input.outputIndex,
          contentUtxo!.output.amount,
          contentUtxo!.output.address,
        )
        .txInInlineDatumPresent()
        .txInRedeemerValue(
          mConStr(0, [stringToHex("QmFirst"), ownerAssetClass]),
        )
        .spendingTxInReference(
          refScriptUtxos.contentRegistry.txHash,
          refScriptUtxos.contentRegistry.outputIndex,
          (scriptInfo.contentRegistry.cbor.length / 2).toString(),
          scriptInfo.contentRegistry.hash,
        )
        .txOut(scriptInfo.contentRegistry.address, [
          {
            unit: scriptInfo.contentRefToken.hash + registryName(0),
            quantity: "1",
          },
        ])
        .txOutInlineDatumValue(mConStr0([1, [stringToHex("QmFirst")]]))
        .spendingPlutusScriptV3()
        .txIn(
          ownershipUtxo!.input.txHash,
          ownershipUtxo!.input.outputIndex,
          ownershipUtxo!.output.amount,
          ownershipUtxo!.output.address,
        )
        .txInInlineDatumPresent()
        .txInRedeemerValue(mConStr(0, []))
        .spendingTxInReference(
          refScriptUtxos.ownershipRegistry.txHash,
          refScriptUtxos.ownershipRegistry.outputIndex,
          (scriptInfo.ownershipRegistry.cbor.length / 2).toString(),
          scriptInfo.ownershipRegistry.hash,
        )
        .txOut(scriptInfo.ownershipRegistry.address, [
          {
            unit: scriptInfo.ownershipRefToken.hash + registryName(0),
            quantity: "1",
          },
        ])
        .txOutInlineDatumValue(mConStr0([1, [ownerAssetClass]]))
        .readOnlyTxInReference(
          oracleUtxo.input.txHash,
          oracleUtxo.input.outputIndex,
        )
        .changeAddress(operationAddress)
        .txInCollateral(
          collateral.input.txHash,
          collateral.input.outputIndex,
          collateral.output.amount,
          collateral.output.address,
        )
        .selectUtxosFrom(utxos)
        .complete(),
      operator,
    );
    expect(await contract().getContent(0, 0)).toBe("QmFirst");

    // The contract goes on from what the chain made
    await submit(
      await contract(user).createContent(owner, stringToHex("QmSecond"), 0),
      user,
    );
    await submit(
      await contract(user).updateContent({
        ownerTokenUtxo: await w.holding(user, owner),
        registryNumber: 0,
        newContentHashHex: stringToHex("QmUpdated"),
        contentNumber: 0,
      }),
      user,
    );
    await submit(
      await contract(user).transferContent({
        ownerTokenUtxo: await w.holding(user, owner),
        registryNumber: 0,
        newOwnerAssetHex: owner.slice(0, 56) + stringToHex("Other"),
        contentNumber: 1,
      }),
      user,
    );
    expect(await contract().getContent(0, 0)).toBe("QmUpdated");
    expect(await contract().getContent(0, 1)).toBe("QmSecond");
    await submit(await contract().createContentRegistry(), operator);
    await submit(await contract().stopContentRegistry(1), operator);
    await submit(await contract().stopContentRegistry(0), operator);
    await submit(await contract().stopOwnershipRegistry(0), operator);
    const { input } = await spareUtxo(operator);
    await submit(
      await contract().stopOracle(input.txHash, input.outputIndex),
      operator,
    );
    expect(await w.utxosAt(scriptInfo.oracleValidator.address)).toEqual([]);
    expect(
      await emulator.fetchAssetAddresses(scriptInfo.oracleNFT.hash),
    ).toEqual([]);
  });
});
