import {
  Asset,
  conStr0,
  deserializeAddress,
  MeshTxBuilder,
  MeshWallet,
  output,
  pubKeyAddress,
  UTxO,
  value,
} from "@meshsdk/core";
import { deserializeTx } from "@meshsdk/core-cst";
import { TxEmulator } from "@meshsdk/tx-emulator";

import { MeshSwapContract } from "../src";
import { ledger, lovelace, scriptFailure, unevaluated } from "./emulator";

/** A token the acceptor holds: a made-up policy and the asset name "token" */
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

/** A ledger with an initiator, and an acceptor who holds 100 of the token */
const setup = async (version?: number) => {
  const { emulator, builder, wallets, submit } = await ledger(2);
  const [initiator, acceptor] = wallets as [MeshWallet, MeshWallet];
  const acceptorAddress = await acceptor.getChangeAddress();
  emulator.fund(acceptorAddress, { lovelace: 2_000_000n, [token]: 100n });
  const contractOf = (wallet: MeshWallet) =>
    new MeshSwapContract({ builder, wallet, version });
  return {
    emulator,
    builder,
    submit,
    contractOf,
    initiator,
    acceptor,
    initiatorAddress: await initiator.getChangeAddress(),
    acceptorAddress,
  };
};

const toProvide = lovelace(10_000_000);
const toReceive: Asset[] = [
  { unit: "lovelace", quantity: "3000000" },
  { unit: token, quantity: "10" },
];

describe.each([1, 2])("Swap, version %i", (version) => {
  it("locks what the initiator provides, and the acceptor pays what they ask for", async () => {
    const {
      emulator,
      submit,
      contractOf,
      initiator,
      acceptor,
      initiatorAddress,
      acceptorAddress,
    } = await setup(version);
    const initiateTx = await contractOf(initiator).initiateSwap(
      toProvide,
      toReceive,
    );
    // The wallet's collateral is put up, though the transaction runs no script
    expect(collateralOf(initiateTx)).toEqual(
      await collateralOfWallet(initiator),
    );
    const swapUtxo = await contractOf(initiator).getUtxoByTxHash(
      await submit(initiateTx, initiator),
    );
    const { scriptAddress } = contractOf(initiator);
    expect(swapUtxo?.output.address).toBe(scriptAddress);
    expect(swapUtxo?.output.amount).toEqual(toProvide);

    const before = await holdings(emulator, acceptorAddress);
    const acceptTx = await contractOf(acceptor).acceptSwap(swapUtxo!);
    expect(collateralOf(acceptTx)).toEqual(await collateralOfWallet(acceptor));
    const acceptHash = await submit(acceptTx, acceptor);

    expect(await emulator.fetchAddressUTxOs(scriptAddress)).toEqual([]);
    const [paid] = await outputsOf(emulator, acceptHash);
    expect(paid?.output.address).toBe(initiatorAddress);
    expect(paid?.output.amount).toEqual(toReceive);
    expect(await holdings(emulator, acceptorAddress)).toEqual({
      lovelace: before.lovelace! + 10_000_000n - 3_000_000n - feeOf(acceptTx),
      [token]: 90n,
    });
  });

  it("lets the initiator cancel and take back what they provided", async () => {
    const { emulator, submit, contractOf, initiator, initiatorAddress } =
      await setup(version);
    const swapUtxo = await contractOf(initiator).getUtxoByTxHash(
      await submit(
        await contractOf(initiator).initiateSwap(toProvide, toReceive),
        initiator,
      ),
    );

    const before = await holdings(emulator, initiatorAddress);
    const cancelTx = await contractOf(initiator).cancelSwap(swapUtxo!);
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

  it("refuses a cancel the initiator does not sign", async () => {
    const { submit, contractOf, initiator, acceptor } = await setup(version);
    const swapUtxo = await contractOf(initiator).getUtxoByTxHash(
      await submit(
        await contractOf(initiator).initiateSwap(toProvide, toReceive),
        initiator,
      ),
    );

    // The transaction names the initiator's key, which the acceptor cannot sign for
    const cancelTx = await contractOf(acceptor).cancelSwap(swapUtxo!);
    await expect(submit(cancelTx, acceptor)).rejects.toThrow(
      "MissingVKeyWitnesses",
    );
  });

  it("refuses to accept an output holding less than its datum offers", async () => {
    const {
      emulator,
      builder,
      submit,
      contractOf,
      initiator,
      acceptor,
      initiatorAddress,
    } = await setup(version);
    const { pubKeyHash, stakeCredentialHash } =
      deserializeAddress(initiatorAddress);
    const { scriptAddress } = contractOf(initiator);
    // The datum offers 10 ADA, the output holds 5
    const forged = await builder.build(
      output({
        address: scriptAddress,
        value: lovelace(5_000_000),
        datum: {
          type: "inline",
          data: {
            type: "JSON",
            content: conStr0([
              pubKeyAddress(pubKeyHash, stakeCredentialHash),
              value(toProvide),
              value(toReceive),
            ]),
          },
        },
      }),
      { payer: initiator },
    );
    const forgedUtxo = await contractOf(initiator).getUtxoByTxHash(
      await submit(forged.tx, initiator),
    );

    await expect(
      contractOf(acceptor).acceptSwap(forgedUtxo!),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED" });

    // Built without running the script, the acceptance is refused by the emulator's run of it,
    // and accepting a swap that initiateSwap locked, built the same way, goes through
    const unchecked = new MeshSwapContract({
      builder: unevaluated(emulator),
      wallet: acceptor,
      version,
    });
    await expect(
      submit(await unchecked.acceptSwap(forgedUtxo!), acceptor),
    ).rejects.toMatchObject(scriptFailure);
    const swapUtxo = await contractOf(initiator).getUtxoByTxHash(
      await submit(
        await contractOf(initiator).initiateSwap(toProvide, toReceive),
        initiator,
      ),
    );
    await submit(await unchecked.acceptSwap(swapUtxo!), acceptor);
    expect(await emulator.fetchAddressUTxOs(scriptAddress)).toEqual([
      forgedUtxo,
    ]);
  });
});

describe("Swap, the deprecated MeshTxBuilder input", () => {
  it("builds with a TxBuilder on the given fetcher and network", async () => {
    const { emulator, submit, initiator, acceptor, initiatorAddress } =
      await setup();
    const contractOf = (wallet: MeshWallet) =>
      new MeshSwapContract({
        mesh: new MeshTxBuilder({ fetcher: emulator }),
        fetcher: emulator,
        wallet,
        networkId: 0,
      });
    const initiatorContract = contractOf(initiator);
    expect(initiatorContract.builder.network.name).toBe("preprod");

    const first = await initiatorContract.getUtxoByTxHash(
      await submit(
        await initiatorContract.initiateSwap(toProvide, toReceive),
        initiator,
      ),
    );
    const second = await initiatorContract.getUtxoByTxHash(
      await submit(
        await initiatorContract.initiateSwap(toProvide, toReceive),
        initiator,
      ),
    );
    await submit(await contractOf(acceptor).acceptSwap(first!), acceptor);
    await submit(await initiatorContract.cancelSwap(second!), initiator);

    expect(
      await emulator.fetchAddressUTxOs(initiatorContract.scriptAddress),
    ).toEqual([]);
    expect((await holdings(emulator, initiatorAddress))[token]).toBe(10n);
  });

  it("writes the datum the MeshTxBuilder chain writes, and accepts a swap the chain locked", async () => {
    const {
      emulator,
      submit,
      contractOf,
      initiator,
      acceptor,
      initiatorAddress,
    } = await setup();
    const { scriptAddress } = contractOf(initiator);
    const { pubKeyHash, stakeCredentialHash } =
      deserializeAddress(initiatorAddress);
    const chainTx = await new MeshTxBuilder({ fetcher: emulator })
      .txOut(scriptAddress, toProvide)
      .txOutInlineDatumValue(
        conStr0([
          pubKeyAddress(pubKeyHash, stakeCredentialHash),
          value(toProvide),
          value(toReceive),
        ]),
        "JSON",
      )
      .changeAddress(initiatorAddress)
      .selectUtxosFrom(await initiator.getUtxos())
      .complete();
    const chainUtxo = await contractOf(initiator).getUtxoByTxHash(
      await submit(chainTx, initiator),
    );
    const ownUtxo = await contractOf(initiator).getUtxoByTxHash(
      await submit(
        await contractOf(initiator).initiateSwap(toProvide, toReceive),
        initiator,
      ),
    );
    expect(ownUtxo?.output.plutusData).toBe(chainUtxo?.output.plutusData);

    await submit(await contractOf(acceptor).acceptSwap(chainUtxo!), acceptor);
    expect(await emulator.fetchAddressUTxOs(scriptAddress)).toEqual([ownUtxo]);
    expect((await holdings(emulator, initiatorAddress))[token]).toBe(10n);
  });
});
