import {
  Budget,
  CachedFetcher,
  DEFAULT_REDEEMER_BUDGET,
  MeshWallet,
  RedeemerTagType,
  TxBuilder,
} from "@meshsdk/core";
import { deserializeTx } from "@meshsdk/core-cst";
import { TxEmulator, TxRejectedError } from "@meshsdk/tx-emulator";

/** The mnemonic every test wallet derives from, one account each */
const words = Array(24).fill("solution");

export type Ledger = {
  /** A ledger whose transactions are validated by cquisitor, scripts included */
  emulator: TxEmulator;
  /** A builder that reads from the emulator; its own default evaluator runs the scripts */
  builder: TxBuilder;
  /** Wallets of accounts 0, 1, ...: 1000 ADA each, and an output of 5 ADA for collateral */
  wallets: MeshWallet[];
  /**
   * Signs the transaction with each wallet in turn, then submits it to the emulator, and drops
   * the cached reads of the ledger, so the next build reads the new UTxOs
   */
  submit: (tx: string, ...signers: MeshWallet[]) => Promise<string>;
};

/** A ledger of `network` with `accounts` funded wallets and a builder on it */
export const ledger = async (
  accounts = 1,
  network: "preprod" | "preview" = "preprod",
): Promise<Ledger> => {
  const emulator = await TxEmulator.create({ validator: "cquisitor", network });
  const wallets: MeshWallet[] = [];
  for (let accountIndex = 0; accountIndex < accounts; accountIndex++) {
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: emulator,
      submitter: emulator,
      key: { type: "mnemonic", words },
      accountIndex,
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    emulator.fund(address, { lovelace: 1_000_000_000n });
    emulator.fund(address, { lovelace: 5_000_000n });
    wallets.push(wallet);
  }
  const builder = new TxBuilder({ network, provider: emulator });
  const submit = async (tx: string, ...signers: MeshWallet[]) => {
    let signed = tx;
    for (const signer of signers) signed = await signer.signTx(signed, true);
    const txHash = await emulator.submitTx(signed);
    // Wallets, contracts and builders read the emulator through one cache, which keeps
    // address UTxOs for 10 s; a wallet's own submitTx drops it the same way
    CachedFetcher.wrap(emulator).clearVolatile();
    return txHash;
  };
  return { emulator, builder, wallets, submit };
};

/** Mesh assets holding only lovelace */
export const lovelace = (quantity: number) => [
  { unit: "lovelace", quantity: String(quantity) },
];

/** Redeemer tags by the number the ledger gives each */
const redeemerTags: readonly RedeemerTagType[] = [
  "SPEND",
  "MINT",
  "CERT",
  "REWARD",
  "VOTE",
  "PROPOSE",
];

/**
 * A builder on the emulator that runs no script: it gives every redeemer `budget`, so a
 * transaction a script refuses is built, and the emulator judges the script at the submit
 */
export const unevaluated = (
  emulator: TxEmulator,
  budget: Budget = DEFAULT_REDEEMER_BUDGET,
) =>
  new TxBuilder({
    network: "preprod",
    provider: emulator,
    evaluator: {
      evaluateTx: async (tx: string) =>
        (deserializeTx(tx).witnessSet().redeemers()?.values() ?? []).map(
          (redeemer) => ({
            tag: redeemerTags[redeemer.tag()]!,
            index: Number(redeemer.index()),
            budget,
          }),
        ),
    },
  });

/** What the emulator's refusal holds when a script fails and nothing else is wrong */
export const scriptFailure = { result: { errors: [{ phase: 2 }] } };

/** The phase of each problem the ledger finds with a transaction it refuses: 2 for a script */
export const refusal = async (submission: Promise<string>) => {
  try {
    await submission;
  } catch (error) {
    if (error instanceof TxRejectedError)
      return error.result.errors.map(({ phase }) => phase);
    throw error;
  }
  throw new Error("The ledger took the transaction");
};
