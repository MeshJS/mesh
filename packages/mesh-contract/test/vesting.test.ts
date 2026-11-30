import {
  deserializeAddress,
  deserializeDatum,
  mConStr0,
  MeshTxBuilder,
  MeshWallet,
  SLOT_CONFIG_NETWORK,
  TxBuilder,
  unixTimeToEnclosingSlot,
  UTxO,
} from "@meshsdk/core";
import { deserializeTx } from "@meshsdk/core-cst";
import { TxEmulator } from "@meshsdk/tx-emulator";

import { MeshVestingContract, VestingDatum } from "../src";
import { ledger, lovelace, scriptFailure, unevaluated } from "./emulator";

/** Lovelace held at an address */
const lovelaceAt = async (emulator: TxEmulator, address: string) => {
  let total = 0n;
  for (const { output } of await emulator.fetchAddressUTxOs(address))
    total += BigInt(
      output.amount.find((asset) => asset.unit === "lovelace")?.quantity ?? 0,
    );
  return total;
};

const keyHashOf = (address: string) => deserializeAddress(address).pubKeyHash;

/**
 * The fee a transaction pays, the keys it requires, its first valid slot, its collateral inputs
 * and the data of its redeemers
 */
const bodyOf = (tx: string) => {
  const transaction = deserializeTx(tx);
  const body = transaction.body();
  return {
    fee: body.fee(),
    requiredSigners: (body.requiredSigners()?.values() ?? []).map((signer) =>
      signer.toCbor().slice(4),
    ),
    invalidBefore: body.validityStartInterval(),
    collateral: (body.collateral()?.values() ?? []).map(
      (input) => `${input.transactionId()}#${input.index()}`,
    ),
    redeemers: (transaction.witnessSet().redeemers()?.values() ?? []).map(
      (redeemer) => redeemer.data().toCbor(),
    ),
  };
};

/** The reference of an output, as `bodyOf` writes collateral inputs */
const refOf = ({ input }: UTxO) => `${input.txHash}#${input.outputIndex}`;

/** A ledger with an owner, a beneficiary and a stranger, each with a contract on the builder */
const setup = async (version?: number) => {
  const { emulator, builder, wallets, submit } = await ledger(3);
  const [owner, beneficiary, stranger] = wallets as [
    MeshWallet,
    MeshWallet,
    MeshWallet,
  ];
  const contractOf = (wallet: MeshWallet) =>
    new MeshVestingContract({ builder, wallet, version });
  return {
    emulator,
    submit,
    contractOf,
    owner,
    beneficiary,
    stranger,
    ownerAddress: await owner.getChangeAddress(),
    beneficiaryAddress: await beneficiary.getChangeAddress(),
  };
};

afterEach(() => jest.restoreAllMocks());

describe.each([1, 2])("Vesting, version %i", (version) => {
  it("locks the deposit, and the owner withdraws it before the lock time", async () => {
    const {
      emulator,
      submit,
      contractOf,
      owner,
      ownerAddress,
      beneficiaryAddress,
    } = await setup(version);
    const contract = contractOf(owner);
    const lockUntil = emulator.time + 3_600_000;

    const depositHash = await submit(
      await contract.depositFund(
        lovelace(10_000_000),
        lockUntil,
        beneficiaryAddress,
      ),
      owner,
    );
    const vestingUtxo = await contract.getUtxoByTxHash(depositHash);
    expect(vestingUtxo?.output.address).toBe(contract.scriptAddress);
    expect(vestingUtxo?.output.amount).toEqual(lovelace(10_000_000));
    const datum = deserializeDatum<VestingDatum>(
      vestingUtxo!.output.plutusData!,
    );
    expect(Number(datum.fields[0].int)).toBe(lockUntil);
    expect(datum.fields[1].bytes).toBe(keyHashOf(ownerAddress));
    expect(datum.fields[2].bytes).toBe(keyHashOf(beneficiaryAddress));

    const before = await lovelaceAt(emulator, ownerAddress);
    const withdrawTx = await contract.withdrawFund(vestingUtxo!);
    const [walletCollateral] = await owner.getCollateral();
    expect(bodyOf(withdrawTx)).toMatchObject({
      requiredSigners: [keyHashOf(ownerAddress)],
      collateral: [refOf(walletCollateral!)],
      // The empty byte string, which the script does not read
      redeemers: ["40"],
    });
    const withdrawHash = await submit(withdrawTx, owner);

    expect(await emulator.fetchAddressUTxOs(contract.scriptAddress)).toEqual(
      [],
    );
    expect(await lovelaceAt(emulator, ownerAddress)).toBe(
      before + 10_000_000n - bodyOf(withdrawTx).fee,
    );
    // An output of the minimum lovelace to the wallet, then the change
    const [paid, change] = (await emulator.fetchUTxOs(withdrawHash)).sort(
      (a, b) => a.input.outputIndex - b.input.outputIndex,
    );
    expect(paid?.output.address).toBe(ownerAddress);
    expect(paid?.output.amount).toHaveLength(1);
    expect(Number(paid?.output.amount[0]?.quantity)).toBeLessThan(2_000_000);
    expect(change?.output.address).toBe(ownerAddress);
  });

  it("refuses the beneficiary before the lock time, and lets them withdraw after it", async () => {
    const {
      emulator,
      submit,
      contractOf,
      owner,
      beneficiary,
      beneficiaryAddress,
    } = await setup(version);
    const lockUntil = emulator.time + 3_600_000;
    const depositHash = await submit(
      await contractOf(owner).depositFund(
        lovelace(10_000_000),
        lockUntil,
        beneficiaryAddress,
      ),
      owner,
    );
    const contract = contractOf(beneficiary);
    const vestingUtxo = await contract.getUtxoByTxHash(depositHash);

    await expect(contract.withdrawFund(vestingUtxo!)).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });
    // Built without running the script, the transaction is refused by the emulator's run of it
    const unchecked = new MeshVestingContract({
      builder: unevaluated(emulator),
      wallet: beneficiary,
      version,
    });
    await expect(
      submit(await unchecked.withdrawFund(vestingUtxo!), beneficiary),
    ).rejects.toMatchObject(scriptFailure);

    // A minute past the lock time, by the ledger's clock and the local one
    const later = lockUntil + 60_000;
    emulator.advanceTo({ time: later });
    jest.spyOn(Date, "now").mockReturnValue(later);
    const before = await lovelaceAt(emulator, beneficiaryAddress);
    const withdrawTx = await contract.withdrawFund(vestingUtxo!);
    // Valid from the slot after the one holding the lock time
    expect(bodyOf(withdrawTx).invalidBefore).toBe(
      unixTimeToEnclosingSlot(lockUntil, SLOT_CONFIG_NETWORK.preprod) + 1,
    );
    expect(bodyOf(withdrawTx).requiredSigners).toEqual([
      keyHashOf(beneficiaryAddress),
    ]);
    await submit(withdrawTx, beneficiary);

    expect(await emulator.fetchAddressUTxOs(contract.scriptAddress)).toEqual(
      [],
    );
    expect(await lovelaceAt(emulator, beneficiaryAddress)).toBe(
      before + 10_000_000n - bodyOf(withdrawTx).fee,
    );
  });

  it("refuses a withdrawal by someone who is neither owner nor beneficiary", async () => {
    const {
      emulator,
      submit,
      contractOf,
      owner,
      stranger,
      beneficiaryAddress,
    } = await setup(version);
    // The lock time has passed: still only the owner's or the beneficiary's key unlocks
    const depositHash = await submit(
      await contractOf(owner).depositFund(
        lovelace(10_000_000),
        emulator.time - 60_000,
        beneficiaryAddress,
      ),
      owner,
    );
    const contract = contractOf(stranger);
    const vestingUtxo = await contract.getUtxoByTxHash(depositHash);

    await expect(contract.withdrawFund(vestingUtxo!)).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });
    // Built without running the script, the stranger's withdrawal is refused by the emulator's
    // run of it, and the owner's, built the same way, is accepted
    const builder = unevaluated(emulator);
    await expect(
      submit(
        await new MeshVestingContract({
          builder,
          wallet: stranger,
          version,
        }).withdrawFund(vestingUtxo!),
        stranger,
      ),
    ).rejects.toMatchObject(scriptFailure);
    await submit(
      await new MeshVestingContract({
        builder,
        wallet: owner,
        version,
      }).withdrawFund(vestingUtxo!),
      owner,
    );
    expect(await emulator.fetchAddressUTxOs(contract.scriptAddress)).toEqual(
      [],
    );
  });
});

describe("Vesting on the builder's network", () => {
  it("converts the lower bound with preview's slot clock", async () => {
    const emulator = await TxEmulator.create({
      validator: "cquisitor",
      network: "preview",
    });
    const wallets: MeshWallet[] = [];
    for (const accountIndex of [0, 1]) {
      const wallet = new MeshWallet({
        networkId: 0,
        fetcher: emulator,
        submitter: emulator,
        key: { type: "mnemonic", words: Array(24).fill("solution") },
        accountIndex,
      });
      await wallet.init();
      emulator.fund(await wallet.getChangeAddress(), {
        lovelace: 1_000_000_000n,
      });
      emulator.fund(await wallet.getChangeAddress(), { lovelace: 5_000_000n });
      wallets.push(wallet);
    }
    const [owner, beneficiary] = wallets as [MeshWallet, MeshWallet];
    const builder = new TxBuilder({ network: "preview", provider: emulator });
    const lockUntil = emulator.time - 60_000;

    const deposit = new MeshVestingContract({ builder, wallet: owner });
    const depositHash = await owner.submitTx(
      await owner.signTx(
        await deposit.depositFund(
          lovelace(10_000_000),
          lockUntil,
          await beneficiary.getChangeAddress(),
        ),
      ),
    );
    const contract = new MeshVestingContract({ builder, wallet: beneficiary });
    const withdrawTx = await contract.withdrawFund(
      (await contract.getUtxoByTxHash(depositHash))!,
    );
    expect(bodyOf(withdrawTx).invalidBefore).toBe(
      unixTimeToEnclosingSlot(lockUntil, SLOT_CONFIG_NETWORK.preview) + 1,
    );
    await beneficiary.submitTx(await beneficiary.signTx(withdrawTx, true));
    expect(await emulator.fetchAddressUTxOs(contract.scriptAddress)).toEqual(
      [],
    );
  });
});

describe("Vesting, the deprecated MeshTxBuilder input", () => {
  it("builds with a TxBuilder on the given fetcher and network", async () => {
    const { emulator, submit, owner, ownerAddress, beneficiaryAddress } =
      await setup();
    const contract = new MeshVestingContract({
      mesh: new MeshTxBuilder({ fetcher: emulator }),
      fetcher: emulator,
      wallet: owner,
      networkId: 0,
    });
    expect(contract.builder.network.name).toBe("preprod");

    const depositHash = await submit(
      await contract.depositFund(
        lovelace(10_000_000),
        emulator.time + 3_600_000,
        beneficiaryAddress,
      ),
      owner,
    );
    const vestingUtxo = await contract.getUtxoByTxHash(depositHash);
    const before = await lovelaceAt(emulator, ownerAddress);
    const withdrawTx = await contract.withdrawFund(vestingUtxo!);
    await submit(withdrawTx, owner);
    expect(await emulator.fetchAddressUTxOs(contract.scriptAddress)).toEqual(
      [],
    );
    expect(await lovelaceAt(emulator, ownerAddress)).toBe(
      before + 10_000_000n - bodyOf(withdrawTx).fee,
    );
  });

  it("writes the datum the MeshTxBuilder chain writes, and withdraws an output the chain locked", async () => {
    const {
      emulator,
      submit,
      contractOf,
      owner,
      ownerAddress,
      beneficiaryAddress,
    } = await setup();
    const contract = contractOf(owner);
    const lockUntil = emulator.time + 3_600_000;
    const chainTx = await new MeshTxBuilder({ fetcher: emulator })
      .txOut(contract.scriptAddress, lovelace(10_000_000))
      .txOutInlineDatumValue(
        mConStr0([
          lockUntil,
          keyHashOf(ownerAddress),
          keyHashOf(beneficiaryAddress),
        ]),
      )
      .changeAddress(ownerAddress)
      .selectUtxosFrom(await owner.getUtxos())
      .complete();
    const chainUtxo = await contract.getUtxoByTxHash(
      await submit(chainTx, owner),
    );
    const ownUtxo = await contract.getUtxoByTxHash(
      await submit(
        await contract.depositFund(
          lovelace(10_000_000),
          lockUntil,
          beneficiaryAddress,
        ),
        owner,
      ),
    );
    expect(ownUtxo?.output.plutusData).toBe(chainUtxo?.output.plutusData);

    await submit(await contract.withdrawFund(chainUtxo!), owner);
    expect(await emulator.fetchAddressUTxOs(contract.scriptAddress)).toEqual([
      ownUtxo,
    ]);
  });
});
