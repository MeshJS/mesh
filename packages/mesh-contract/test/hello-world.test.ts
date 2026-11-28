import { deserializeAddress, mConStr0, MeshTxBuilder } from "@meshsdk/core";

import { MeshHelloWorldContract } from "../src";
import { ledger, lovelace } from "./emulator";

describe.each([1, 2])("Hello world, version %i", (version) => {
  it("locks lovelace and unlocks it with the message", async () => {
    const {
      emulator,
      builder,
      wallets: [wallet],
      submit,
    } = await ledger();
    const contract = new MeshHelloWorldContract({ builder, wallet, version });

    const lockHash = await submit(
      await contract.lockAsset(lovelace(10_000_000)),
      wallet!,
    );
    const scriptUtxo = await contract.getUtxoByTxHash(lockHash);
    expect(scriptUtxo?.output.address).toBe(contract.scriptAddress);

    await submit(
      await contract.unlockAsset(scriptUtxo!, "Hello, World!"),
      wallet!,
    );
    expect(await emulator.fetchAddressUTxOs(contract.scriptAddress)).toEqual(
      [],
    );
  });

  it("refuses to unlock with another message", async () => {
    const {
      builder,
      wallets: [wallet],
      submit,
    } = await ledger();
    const contract = new MeshHelloWorldContract({ builder, wallet, version });
    const lockHash = await submit(
      await contract.lockAsset(lovelace(10_000_000)),
      wallet!,
    );
    const scriptUtxo = await contract.getUtxoByTxHash(lockHash);

    await expect(
      contract.unlockAsset(scriptUtxo!, "Hello"),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });
});

describe("Hello world, the deprecated MeshTxBuilder input", () => {
  it("builds with a TxBuilder on the given fetcher and network", async () => {
    const {
      emulator,
      wallets: [wallet],
      submit,
    } = await ledger();
    const contract = new MeshHelloWorldContract({
      mesh: new MeshTxBuilder({ fetcher: emulator }),
      fetcher: emulator,
      wallet,
      networkId: 0,
    });
    expect(contract.builder.network.name).toBe("preprod");

    const lockHash = await submit(
      await contract.lockAsset(lovelace(10_000_000)),
      wallet!,
    );
    const scriptUtxo = await contract.getUtxoByTxHash(lockHash);
    await submit(
      await contract.unlockAsset(scriptUtxo!, "Hello, World!"),
      wallet!,
    );
    expect(await emulator.fetchAddressUTxOs(contract.scriptAddress)).toEqual(
      [],
    );
  });

  it("builds for preview when the provider serves preview", async () => {
    const {
      emulator,
      wallets: [wallet],
      submit,
    } = await ledger(1, "preview");
    const contract = new MeshHelloWorldContract({
      mesh: new MeshTxBuilder({ fetcher: emulator }),
      fetcher: emulator,
      wallet,
      networkId: 0,
    });
    expect(contract.builder.network.name).toBe("preview");

    const lockHash = await submit(
      await contract.lockAsset(lovelace(10_000_000)),
      wallet!,
    );
    const scriptUtxo = await contract.getUtxoByTxHash(lockHash);
    await submit(
      await contract.unlockAsset(scriptUtxo!, "Hello, World!"),
      wallet!,
    );
    expect(await emulator.fetchAddressUTxOs(contract.scriptAddress)).toEqual(
      [],
    );
  });

  it("unlocks an output locked with the MeshTxBuilder chain", async () => {
    const {
      emulator,
      builder,
      wallets: [wallet],
      submit,
    } = await ledger();
    const contract = new MeshHelloWorldContract({ builder, wallet });
    const address = await wallet!.getChangeAddress();
    const lockTx = await new MeshTxBuilder({ fetcher: emulator })
      .txOut(contract.scriptAddress, lovelace(10_000_000))
      .txOutDatumHashValue(mConStr0([deserializeAddress(address).pubKeyHash]))
      .changeAddress(address)
      .selectUtxosFrom(await wallet!.getUtxos())
      .complete();
    const lockHash = await submit(lockTx, wallet!);

    const scriptUtxo = await contract.getUtxoByTxHash(lockHash);
    await submit(
      await contract.unlockAsset(scriptUtxo!, "Hello, World!"),
      wallet!,
    );
    expect(await emulator.fetchAddressUTxOs(contract.scriptAddress)).toEqual(
      [],
    );
  });
});

describe("A contract's network", () => {
  it("is the builder's, and another networkId is an error", async () => {
    const {
      builder,
      wallets: [wallet],
    } = await ledger();
    expect(new MeshHelloWorldContract({ builder, wallet }).networkId).toBe(0);
    expect(
      () => new MeshHelloWorldContract({ builder, wallet, networkId: 1 }),
    ).toThrow("does not match the builder's network preprod");
  });
});
