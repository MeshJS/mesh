import { MeshWallet, TxBuilder } from "@meshsdk/core";
import { TxEmulator } from "@meshsdk/tx-emulator";

import { MeshHelloWorldContract } from "../src";

/** Wraps a provider so every method call is counted */
const countCalls = <T extends object>(target: T) => {
  const calls: Record<string, number> = {};
  const provider = new Proxy(target, {
    get(obj, prop) {
      const value = Reflect.get(obj, prop, obj);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls[String(prop)] = (calls[String(prop)] ?? 0) + 1;
        return value.apply(obj, args);
      };
    },
  });
  return { provider, calls };
};

describe("Contract provider calls", () => {
  it("hello world unlock fetches nothing the app or the wallet already has", async () => {
    const emulator = await TxEmulator.create({
      validator: "cquisitor",
      network: "preprod",
    });
    const { provider, calls } = countCalls(emulator);
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words: Array(24).fill("solution") },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    emulator.fund(address, { lovelace: 10_000_000_000n });
    emulator.fund(address, { lovelace: 5_000_000n });
    // One contract for both transactions: a build leaves nothing behind in the builder
    const contract = new MeshHelloWorldContract({
      builder: new TxBuilder({ network: "preprod", provider }),
      wallet,
    });

    const lockTx = await contract.lockAsset([
      { unit: "lovelace", quantity: "10000000" },
    ]);
    const lockTxHash = await wallet.submitTx(await wallet.signTx(lockTx));
    for (const method of Object.keys(calls)) delete calls[method];

    const scriptUtxo = await contract.getUtxoByTxHash(lockTxHash);
    const unlockTx = await contract.unlockAsset(scriptUtxo!, "Hello, World!");
    await wallet.submitTx(await wallet.signTx(unlockTx, true));

    expect(calls).toEqual({
      // The app looks the locked UTxO up once; the builder takes it as given
      fetchUTxOs: 1,
      // Wallet UTxOs and collateral come from one request
      fetchAddressUTxOs: 1,
      // The lock tx runs no script and reads no cost models; the unlock reads them once
      fetchCostModels: 1,
      submitTx: 1,
    });
  });
});
