import {
  deserializeAddress,
  mConStr0,
  MeshTxBuilder,
  resolveDataHash,
  serializeData,
  stringToHex,
  Transaction,
} from "@meshsdk/core";
import { deserializeTx } from "@meshsdk/core-cst";

import { MeshPaymentSplitterContract } from "../src";
import { ledger, lovelace, refusal, unevaluated } from "./emulator";

/** The datum the splitter's outputs hold the hash of: the sender's key hash */
const senderDatum = (address: string) => ({
  alternative: 0,
  fields: [deserializeAddress(address).pubKeyHash],
});

/**
 * Execution units for every redeemer: ample, so the scripts are judged only by the ledger, which
 * validates with cquisitor
 */
const ample = { mem: 2_000_000, steps: 1_000_000_000 };

/**
 * A ledger with the wallet that sends and pays out and one more payee; `input` makes the builder
 * input of the contract
 */
const splitter = async (
  version?: number,
  input?: (
    emulator: Awaited<ReturnType<typeof ledger>>["emulator"],
  ) => ConstructorParameters<typeof MeshPaymentSplitterContract>[0],
) => {
  const {
    emulator,
    builder,
    wallets: [wallet, payee],
    submit,
  } = await ledger(2);
  const walletAddress = await wallet!.getChangeAddress();
  const payeeAddress = await payee!.getChangeAddress();
  const contract = new MeshPaymentSplitterContract(
    { ...(input ? input(emulator) : { builder }), wallet, version },
    [payeeAddress],
  );
  /** The lovelace of each output of a transaction at an address */
  const paidTo = async (txHash: string, address: string) =>
    (await emulator.fetchUTxOs(txHash))
      .filter((utxo) => utxo.output.address === address)
      .sort((a, b) => a.input.outputIndex - b.input.outputIndex)
      .map((utxo) => utxo.output.amount);
  return {
    emulator,
    builder,
    wallet: wallet!,
    walletAddress,
    payeeAddress,
    contract,
    submit,
    paidTo,
  };
};

describe.each([1, 2])("Payment splitter, version %i", (version) => {
  it("applies the script with the wallet's address and the payees", async () => {
    const { builder, wallet, walletAddress, payeeAddress } =
      await splitter(version);
    const contract = new MeshPaymentSplitterContract(
      { builder, wallet, version },
      [payeeAddress],
    );
    // A transaction waits for the wallet's address to join the payees
    const tx = await contract.sendLovelaceToSplitter(20_000_000);

    expect(contract.payees).toEqual([walletAddress, payeeAddress]);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const withPayeesGiven = new MeshPaymentSplitterContract(
      { builder, version },
      [walletAddress, payeeAddress],
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Wallet not provided"),
    );
    warn.mockRestore();
    expect(withPayeesGiven.payees).toEqual([walletAddress, payeeAddress]);
    expect(contract.scriptAddress).toBe(withPayeesGiven.scriptAddress);
    expect(contract.scriptCbor).toBe(withPayeesGiven.scriptCbor);
    expect(deserializeTx(tx).body().outputs()[0]!.address().toBech32()).toBe(
      withPayeesGiven.scriptAddress,
    );
  });

  it("sends lovelace to the splitter under a datum hash of the sender's key", async () => {
    const { emulator, wallet, walletAddress, contract, submit, paidTo } =
      await splitter(version);

    const hash = await submit(
      await contract.sendLovelaceToSplitter(20_000_000),
      wallet,
    );
    const [locked, ...others] = await emulator.fetchAddressUTxOs(
      contract.scriptAddress,
    );
    expect(others).toEqual([]);
    expect(locked!.input.txHash).toBe(hash);
    expect(locked!.output.amount).toEqual(lovelace(20_000_000));
    expect(locked!.output.plutusData).toBeUndefined();
    expect(locked!.output.dataHash).toBe(
      resolveDataHash(serializeData(senderDatum(walletAddress)), "CBOR"),
    );
    // The change goes back to the wallet
    expect(await paidTo(hash, walletAddress)).toHaveLength(1);
  });

  it("pays out the splitter's lovelace in equal parts to the payees", async () => {
    const {
      emulator,
      wallet,
      walletAddress,
      payeeAddress,
      contract,
      submit,
      paidTo,
    } = await splitter(version);
    await submit(await contract.sendLovelaceToSplitter(20_000_000), wallet);
    await submit(await contract.sendLovelaceToSplitter(10_000_000), wallet);

    const hash = await submit(await contract.triggerPayout(), wallet);
    expect(await emulator.fetchAddressUTxOs(contract.scriptAddress)).toEqual(
      [],
    );
    // The parts in the order of the payees, then the change
    expect(
      (await emulator.fetchUTxOs(hash))
        .sort((a, b) => a.input.outputIndex - b.input.outputIndex)
        .map((utxo) => utxo.output.address),
    ).toEqual([walletAddress, payeeAddress, walletAddress]);
    expect(await paidTo(hash, payeeAddress)).toEqual([lovelace(15_000_000)]);
    // The wallet's part, then its change
    const [part, change, ...others] = await paidTo(hash, walletAddress);
    expect(part).toEqual(lovelace(15_000_000));
    expect(change).toBeDefined();
    expect(others).toEqual([]);
  });

  it("names the wallet's collateral once, its key as signer, the sender's datum and the message", async () => {
    const { wallet, walletAddress, contract, submit } = await splitter(version);
    await submit(await contract.sendLovelaceToSplitter(20_000_000), wallet);

    const [walletCollateral] = await wallet.getCollateral();
    const payout = deserializeTx(await contract.triggerPayout());
    const body = payout.body();
    expect(
      (body.collateral()?.values() ?? []).map((input) => [
        input.transactionId().toString(),
        Number(input.index()),
      ]),
    ).toEqual([
      [walletCollateral!.input.txHash, walletCollateral!.input.outputIndex],
    ]);
    expect(
      (body.requiredSigners()?.values() ?? []).map((signer) => signer.value()),
    ).toEqual([deserializeAddress(walletAddress).pubKeyHash]);
    const witnesses = payout.witnessSet();
    // The datum whose hash the splitter's output holds
    expect(
      (witnesses.plutusData()?.values() ?? []).map((datum) => datum.toCbor()),
    ).toEqual([serializeData(senderDatum(walletAddress))]);
    // The script reads only the redeemer's shape, Constr 0 [bytes]: these bytes are the message
    expect(
      (witnesses.redeemers()?.values() ?? []).map((redeemer) =>
        redeemer.data().toCbor(),
      ),
    ).toEqual([serializeData(mConStr0([stringToHex("Hello, World!")]))]);
  });

  it("refuses a payout that does not split into equal parts", async () => {
    const { wallet, contract, submit } = await splitter(version);
    // The odd lovelace goes to the change, so the wallet would get more than the payee
    await submit(await contract.sendLovelaceToSplitter(20_000_001), wallet);

    await expect(contract.triggerPayout()).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });
  });

  it("is refused by the ledger when the payout does not split into equal parts", async () => {
    const { wallet, contract, submit } = await splitter(
      version,
      (emulator) => ({
        builder: unevaluated(emulator, ample),
      }),
    );
    await submit(await contract.sendLovelaceToSplitter(20_000_000), wallet);
    await submit(await contract.triggerPayout(), wallet);

    await submit(await contract.sendLovelaceToSplitter(20_000_001), wallet);
    expect(
      await refusal(submit(await contract.triggerPayout(), wallet)),
    ).toEqual([2]);
  });
});

describe("Payment splitter, the deprecated MeshTxBuilder input", () => {
  it("builds with a TxBuilder on the given fetcher and network", async () => {
    const { emulator, wallet, payeeAddress, contract, submit, paidTo } =
      await splitter(undefined, (emulator) => ({
        mesh: new MeshTxBuilder({ fetcher: emulator }),
        fetcher: emulator,
        networkId: 0,
      }));
    expect(contract.builder.network.name).toBe("preprod");

    await submit(await contract.sendLovelaceToSplitter(20_000_000), wallet);
    const hash = await submit(await contract.triggerPayout(), wallet);
    expect(await paidTo(hash, payeeAddress)).toEqual([lovelace(10_000_000)]);
    expect(await emulator.fetchAddressUTxOs(contract.scriptAddress)).toEqual(
      [],
    );
  });

  it("pays out lovelace sent with the Transaction and MeshTxBuilder chains", async () => {
    const {
      emulator,
      wallet,
      walletAddress,
      payeeAddress,
      contract,
      submit,
      paidTo,
    } = await splitter();
    // A transaction waits for the wallet's address to join the payees, and so for the address
    // of the script applied with them
    await contract.sendLovelaceToSplitter(20_000_000);
    const datum = senderDatum(walletAddress);
    // The Transaction chain has no fetcher: it warns that it builds on built-in parameters
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    await submit(
      await new Transaction({ initiator: wallet })
        .sendLovelace(
          { address: contract.scriptAddress, datum: { value: datum } },
          "20000000",
        )
        .build(),
      wallet,
    );
    warn.mockRestore();
    await submit(
      await new MeshTxBuilder({ fetcher: emulator })
        .txOut(contract.scriptAddress, lovelace(10_000_000))
        .txOutDatumHashValue(datum)
        .changeAddress(walletAddress)
        .selectUtxosFrom(await wallet.getUtxos())
        .complete(),
      wallet,
    );
    expect(
      await emulator.fetchAddressUTxOs(contract.scriptAddress),
    ).toHaveLength(2);

    const hash = await submit(await contract.triggerPayout(), wallet);
    expect(await paidTo(hash, payeeAddress)).toEqual([lovelace(15_000_000)]);
    expect(await emulator.fetchAddressUTxOs(contract.scriptAddress)).toEqual(
      [],
    );
  });
});
