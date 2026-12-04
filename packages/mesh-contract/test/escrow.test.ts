import {
  Asset,
  deserializeAddress,
  deserializeDatum,
  MeshTxBuilder,
  MeshWallet,
  UTxO,
} from "@meshsdk/core";
import { deserializeTx } from "@meshsdk/core-cst";
import { TxEmulator } from "@meshsdk/tx-emulator";

import {
  ActiveEscrowDatum,
  activeEscrowDatum,
  initiateEscrowDatum,
  InitiationDatum,
  MeshEscrowContract,
} from "../src";
import { ledger, lovelace, scriptFailure, unevaluated } from "./emulator";

/** A token the recipient holds: a made-up policy and the asset name "token" */
const token = "b0".repeat(28) + "746f6b656e";

/** Quantities by unit held at an address */
const holdings = async (emulator: TxEmulator, address: string) => {
  const total: Record<string, bigint> = {};
  for (const { output } of await emulator.fetchAddressUTxOs(address))
    for (const { unit, quantity } of output.amount)
      total[unit] = (total[unit] ?? 0n) + BigInt(quantity);
  return total;
};

/** The outputs of a transaction, in its order */
const outputsOf = async (emulator: TxEmulator, txHash: string) =>
  (await emulator.fetchUTxOs(txHash)).sort(
    (a, b) => a.input.outputIndex - b.input.outputIndex,
  );

const feeOf = (tx: string) => deserializeTx(tx).body().fee();

const requiredSignersOf = (tx: string) =>
  (deserializeTx(tx).body().requiredSigners()?.values() ?? []).map((signer) =>
    signer.toCbor().slice(4),
  );

const keyHashOf = (address: string) => deserializeAddress(address).pubKeyHash;

/** A transaction's collateral inputs */
const collateralOf = (tx: string) =>
  (deserializeTx(tx).body().collateral()?.values() ?? []).map(
    (input) => `${input.transactionId()}#${input.index()}`,
  );

/** The reference of an output, as `collateralOf` writes it */
const refOf = ({ input }: UTxO) => `${input.txHash}#${input.outputIndex}`;

/** The collateral a wallet offers */
const collateralOfWallet = async (wallet: MeshWallet) =>
  (await wallet.getCollateral()).map(refOf).slice(0, 1);

/** A ledger with an initiator, a recipient who holds 100 of the token, and a stranger */
const setup = async (version?: number) => {
  const { emulator, builder, wallets, submit } = await ledger(3);
  const [initiator, recipient, stranger] = wallets as [
    MeshWallet,
    MeshWallet,
    MeshWallet,
  ];
  const recipientAddress = await recipient.getChangeAddress();
  emulator.fund(recipientAddress, { lovelace: 2_000_000n, [token]: 100n });
  const contractOf = (wallet: MeshWallet) =>
    new MeshEscrowContract({ builder, wallet, version });
  /** The escrow the initiator opens with 10 ADA */
  const initiate = async () =>
    (await contractOf(initiator).getUtxoByTxHash(
      await submit(
        await contractOf(initiator).initiateEscrow(escrowAmount),
        initiator,
      ),
    ))!;
  /** The recipient's deposit of 3 ADA and 10 of the token into an escrow */
  const deposit = async (escrowUtxo: UTxO) =>
    (await contractOf(recipient).getUtxoByTxHash(
      await submit(
        await contractOf(recipient).recipientDeposit(escrowUtxo, depositAmount),
        recipient,
      ),
    ))!;
  return {
    emulator,
    submit,
    contractOf,
    initiate,
    deposit,
    initiator,
    recipient,
    stranger,
    initiatorAddress: await initiator.getChangeAddress(),
    recipientAddress,
  };
};

const escrowAmount = lovelace(10_000_000);
const depositAmount: Asset[] = [
  { unit: "lovelace", quantity: "3000000" },
  { unit: token, quantity: "10" },
];

describe.each([1, 2, 3])("Escrow, version %i", (version) => {
  it("locks the initiator's assets, takes the recipient's, and completes the trade", async () => {
    const {
      emulator,
      submit,
      contractOf,
      initiator,
      recipient,
      initiatorAddress,
      recipientAddress,
    } = await setup(version);
    const { scriptAddress } = contractOf(initiator);
    const initiateTx = await contractOf(initiator).initiateEscrow(escrowAmount);
    const escrowUtxo = await contractOf(initiator).getUtxoByTxHash(
      await submit(initiateTx, initiator),
    );
    expect(escrowUtxo?.output.address).toBe(scriptAddress);
    expect(escrowUtxo?.output.amount).toEqual(escrowAmount);
    const initiation = deserializeDatum<InitiationDatum>(
      escrowUtxo!.output.plutusData!,
    );
    expect(Number(initiation.constructor)).toBe(0);

    const depositTx = await contractOf(recipient).recipientDeposit(
      escrowUtxo!,
      depositAmount,
    );
    expect(collateralOf(depositTx)).toEqual(
      await collateralOfWallet(recipient),
    );
    const activeUtxo = await contractOf(recipient).getUtxoByTxHash(
      await submit(depositTx, recipient),
    );
    expect(activeUtxo?.output.address).toBe(scriptAddress);
    expect(activeUtxo?.output.amount).toEqual([
      { unit: "lovelace", quantity: "13000000" },
      { unit: token, quantity: "10" },
    ]);
    expect(
      Number(
        deserializeDatum<ActiveEscrowDatum>(activeUtxo!.output.plutusData!)
          .constructor,
      ),
    ).toBe(1);

    const completeTx = await contractOf(initiator).completeEscrow(activeUtxo!);
    expect(requiredSignersOf(completeTx).sort()).toEqual(
      [keyHashOf(initiatorAddress), keyHashOf(recipientAddress)].sort(),
    );
    expect(collateralOf(completeTx)).toEqual(
      await collateralOfWallet(initiator),
    );
    const completeHash = await submit(completeTx, initiator, recipient);

    expect(await emulator.fetchAddressUTxOs(scriptAddress)).toEqual([]);
    // Each party gets what the other put in
    const [toInitiator, toRecipient] = await outputsOf(emulator, completeHash);
    expect(toInitiator?.output.address).toBe(initiatorAddress);
    expect(toInitiator?.output.amount).toEqual(depositAmount);
    expect(toRecipient?.output.address).toBe(recipientAddress);
    expect(toRecipient?.output.amount).toEqual(escrowAmount);
  });

  it("lets the initiator cancel before the recipient deposits", async () => {
    const {
      emulator,
      submit,
      contractOf,
      initiate,
      initiator,
      initiatorAddress,
    } = await setup(version);
    const escrowUtxo = await initiate();

    const before = await holdings(emulator, initiatorAddress);
    const cancelTx = await contractOf(initiator).cancelEscrow(escrowUtxo);
    expect(requiredSignersOf(cancelTx)).toEqual([keyHashOf(initiatorAddress)]);
    expect(collateralOf(cancelTx)).toEqual(await collateralOfWallet(initiator));
    await submit(cancelTx, initiator);

    expect(
      await emulator.fetchAddressUTxOs(contractOf(initiator).scriptAddress),
    ).toEqual([]);
    expect(await holdings(emulator, initiatorAddress)).toEqual({
      lovelace: before.lovelace! + 10_000_000n - feeOf(cancelTx),
    });
  });

  it("refuses the recipient's cancel before the deposit", async () => {
    const { emulator, submit, contractOf, initiate, initiator, recipient } =
      await setup(version);
    const escrowUtxo = await initiate();

    await expect(
      contractOf(recipient).cancelEscrow(escrowUtxo),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED" });

    // Built without running the script, the recipient's cancel is refused by the emulator's
    // run of it, and the initiator's, built the same way, is accepted
    const builder = unevaluated(emulator);
    await expect(
      submit(
        await new MeshEscrowContract({
          builder,
          wallet: recipient,
          version,
        }).cancelEscrow(escrowUtxo),
        recipient,
      ),
    ).rejects.toMatchObject(scriptFailure);
    await submit(
      await new MeshEscrowContract({
        builder,
        wallet: initiator,
        version,
      }).cancelEscrow(escrowUtxo),
      initiator,
    );
    expect(
      await emulator.fetchAddressUTxOs(contractOf(initiator).scriptAddress),
    ).toEqual([]);
  });

  it.each(["initiator", "recipient"] as const)(
    "lets the %s cancel after the deposit, giving each party their assets back",
    async (party) => {
      const parties = await setup(version);
      const {
        emulator,
        submit,
        contractOf,
        initiate,
        deposit,
        initiatorAddress,
        recipientAddress,
      } = parties;
      const canceller = parties[party];
      const activeUtxo = await deposit(await initiate());

      const cancelTx = await contractOf(canceller).cancelEscrow(activeUtxo);
      expect(requiredSignersOf(cancelTx)).toEqual([
        keyHashOf(await canceller.getChangeAddress()),
      ]);
      const cancelHash = await submit(cancelTx, canceller);

      expect(
        await emulator.fetchAddressUTxOs(contractOf(canceller).scriptAddress),
      ).toEqual([]);
      const [toInitiator, toRecipient] = await outputsOf(emulator, cancelHash);
      expect(toInitiator?.output.address).toBe(initiatorAddress);
      expect(toInitiator?.output.amount).toEqual(escrowAmount);
      expect(toRecipient?.output.address).toBe(recipientAddress);
      expect(toRecipient?.output.amount).toEqual(depositAmount);
    },
  );

  it("refuses a cancel after the deposit by neither party", async () => {
    const { emulator, submit, contractOf, initiate, deposit, stranger } =
      await setup(version);
    const activeUtxo = await deposit(await initiate());

    await expect(
      contractOf(stranger).cancelEscrow(activeUtxo),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED" });

    // Built without running the script, the cancel is refused by the emulator's run of it
    const unchecked = new MeshEscrowContract({
      builder: unevaluated(emulator),
      wallet: stranger,
      version,
    });
    await expect(
      submit(await unchecked.cancelEscrow(activeUtxo), stranger),
    ).rejects.toMatchObject(scriptFailure);
  });

  it("refuses to complete without the recipient's signature", async () => {
    const { submit, contractOf, initiate, deposit, initiator } =
      await setup(version);
    const activeUtxo = await deposit(await initiate());

    const completeTx = await contractOf(initiator).completeEscrow(activeUtxo);
    await expect(submit(completeTx, initiator)).rejects.toThrow(
      "MissingVKeyWitnesses",
    );
  });
});

describe("Escrow, the deprecated MeshTxBuilder input", () => {
  it("builds with a TxBuilder on the given fetcher and network", async () => {
    const {
      emulator,
      submit,
      initiator,
      recipient,
      initiatorAddress,
      recipientAddress,
    } = await setup();
    const contractOf = (wallet: MeshWallet) =>
      new MeshEscrowContract({
        mesh: new MeshTxBuilder({ fetcher: emulator }),
        fetcher: emulator,
        wallet,
        networkId: 0,
      });
    const initiatorContract = contractOf(initiator);
    const recipientContract = contractOf(recipient);
    expect(initiatorContract.builder.network.name).toBe("preprod");

    const escrowUtxo = await initiatorContract.getUtxoByTxHash(
      await submit(
        await initiatorContract.initiateEscrow(escrowAmount),
        initiator,
      ),
    );
    const activeUtxo = await recipientContract.getUtxoByTxHash(
      await submit(
        await recipientContract.recipientDeposit(escrowUtxo!, depositAmount),
        recipient,
      ),
    );
    const cancelled = await initiatorContract.getUtxoByTxHash(
      await submit(
        await initiatorContract.initiateEscrow(escrowAmount),
        initiator,
      ),
    );
    await submit(await initiatorContract.cancelEscrow(cancelled!), initiator);
    await submit(
      await initiatorContract.completeEscrow(activeUtxo!),
      initiator,
      recipient,
    );

    expect(
      await emulator.fetchAddressUTxOs(initiatorContract.scriptAddress),
    ).toEqual([]);
    expect((await holdings(emulator, initiatorAddress))[token]).toBe(10n);
    expect((await holdings(emulator, recipientAddress))[token]).toBe(90n);
  });

  it("writes the datums the MeshTxBuilder chain writes, and takes a deposit into an escrow the chain locked", async () => {
    const {
      emulator,
      submit,
      contractOf,
      initiate,
      initiator,
      recipient,
      initiatorAddress,
      recipientAddress,
    } = await setup();
    const { scriptAddress } = contractOf(initiator);
    const initiation = initiateEscrowDatum(initiatorAddress, escrowAmount);
    const chainTx = await new MeshTxBuilder({ fetcher: emulator })
      .txOut(scriptAddress, escrowAmount)
      .txOutInlineDatumValue(initiation, "JSON")
      .changeAddress(initiatorAddress)
      .selectUtxosFrom(await initiator.getUtxos())
      .complete();
    const chainUtxo = await contractOf(initiator).getUtxoByTxHash(
      await submit(chainTx, initiator),
    );
    const ownUtxo = await initiate();
    expect(ownUtxo.output.plutusData).toBe(chainUtxo?.output.plutusData);

    const activeUtxo = await contractOf(recipient).getUtxoByTxHash(
      await submit(
        await contractOf(recipient).recipientDeposit(chainUtxo!, depositAmount),
        recipient,
      ),
    );
    // The active datum as the chain writes it, from the same helpers, on an output of its own
    const activeTx = await new MeshTxBuilder({ fetcher: emulator })
      .txOut(initiatorAddress, lovelace(2_000_000))
      .txOutInlineDatumValue(
        activeEscrowDatum(initiation, recipientAddress, depositAmount),
        "JSON",
      )
      .changeAddress(initiatorAddress)
      .selectUtxosFrom(await initiator.getUtxos())
      .complete();
    const [chainActive] = await outputsOf(
      emulator,
      await submit(activeTx, initiator),
    );
    expect(activeUtxo?.output.plutusData).toBe(chainActive?.output.plutusData);

    await submit(
      await contractOf(initiator).completeEscrow(activeUtxo!),
      initiator,
      recipient,
    );
    expect(await emulator.fetchAddressUTxOs(scriptAddress)).toEqual([ownUtxo]);
    expect((await holdings(emulator, initiatorAddress))[token]).toBe(10n);
  });
});
