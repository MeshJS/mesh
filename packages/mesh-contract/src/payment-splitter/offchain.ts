import { builtinByteString, list, PlutusScript, UTxO } from "@meshsdk/common";
import {
  collateral,
  deserializeAddress,
  guard,
  output,
  spend,
} from "@meshsdk/core";
import { applyParamsToScript } from "@meshsdk/core-cst";

import { MeshTxInitiator, MeshTxInitiatorInput } from "../common";
import blueprintV1 from "./aiken-workspace-v1/plutus.json";
import blueprintV2 from "./aiken-workspace-v2/plutus.json";

export class MeshPaymentSplitterContract extends MeshTxInitiator {
  scriptCbor: string;
  scriptAddress: string;
  payees: string[] = [];
  /**
   * Settles once the wallet's address has joined the payees and the script is applied with
   * them; each transaction waits for it
   */
  private payeesSettled: Promise<void> = Promise.resolve();

  wrapPayees = (payees: string[]) =>
    list(
      payees.map((payee) =>
        builtinByteString(deserializeAddress(payee).pubKeyHash),
      ),
    );

  constructor(inputs: MeshTxInitiatorInput, payees: string[]) {
    super(inputs);

    if (inputs.wallet) {
      this.payeesSettled = inputs.wallet
        .getUsedAddresses()
        .then((addresses) => {
          this.payees = [addresses[0]!, ...payees];
          this.scriptCbor = this.getScriptCbor();
          this.scriptAddress = this.getScriptAddress(this.scriptCbor);
        });
      // What the wallet throws is thrown by the next transaction
      this.payeesSettled.catch(() => undefined);
    } else {
      this.payees = payees;
      console.warn(
        "Wallet not provided. Therefore the payment address will not be added to the payees list which makes it impossible to trigger the payout.",
      );
    }

    this.scriptCbor = this.getScriptCbor();
    this.scriptAddress = this.getScriptAddress(this.scriptCbor);
  }

  getScriptCbor = () => {
    switch (this.version) {
      case 2:
        return applyParamsToScript(
          blueprintV2.validators[0]!.compiledCode,
          [this.wrapPayees(this.payees)],
          "JSON",
        );

      default:
        return applyParamsToScript(
          blueprintV1.validators[0]!.compiledCode,
          [this.wrapPayees(this.payees)],
          "JSON",
        );
    }
  };

  sendLovelaceToSplitter = async (lovelaceAmount: number): Promise<string> => {
    if (this.wallet === null || this.wallet === undefined) {
      throw new Error("Wallet not provided");
    }
    await this.payeesSettled;

    const { utxos, walletAddress } = await this.getWalletInfoForTx();
    const changeAddress = await this.wallet.getChangeAddress();

    const { pubKeyHash } = deserializeAddress(walletAddress);
    const datum = {
      alternative: 0,
      fields: [pubKeyHash],
    };

    return this.buildTx(
      output({
        address: this.scriptAddress,
        value: [{ unit: "lovelace", quantity: lovelaceAmount.toString() }],
        datum: { type: "hash", data: datum },
      }),
      { payer: { changeAddress, utxos } },
    );
  };

  triggerPayout = async () => {
    if (this.wallet === null || this.wallet === undefined) {
      throw new Error("Wallet not provided");
    }
    await this.payeesSettled;

    const { utxos: walletUtxos, walletAddress } =
      await this.getWalletInfoForTx();
    const changeAddress = await this.wallet.getChangeAddress();

    const script: PlutusScript = {
      code: this.scriptCbor,
      version: this.languageVersion,
    };

    const utxos =
      (await this.fetcher?.fetchAddressUTxOs(this.scriptAddress)) || [];
    const { pubKeyHash } = deserializeAddress(walletAddress);
    const datum = {
      alternative: 0,
      fields: [pubKeyHash],
    };

    const redeemerData = "Hello, World!";
    const redeemer = { data: { alternative: 0, fields: [redeemerData] } };

    const spent: UTxO[] = [];
    let split = 0;
    for (const utxo of utxos) {
      const amount = utxo.output?.amount;
      if (amount) {
        let lovelace = amount.find((asset) => asset.unit === "lovelace");
        if (lovelace) {
          split += Math.floor(Number(lovelace.quantity) / this.payees.length);
        }
        spent.push(utxo);
      }
    }

    return this.buildTx(
      [
        spent.map((utxo) =>
          spend.plutus({
            utxo,
            script,
            datum: { data: datum },
            redeemer,
          }),
        ),
        // Every UTxO the wallet puts up as collateral
        (await this.wallet.getCollateral()).map((utxo) => collateral({ utxo })),
        this.payees.map((payee) =>
          output({
            address: payee,
            value: [{ unit: "lovelace", quantity: split.toString() }],
          }),
        ),
        guard.pubKey({ keyHash: pubKeyHash }),
      ],
      { payer: { changeAddress, utxos: walletUtxos } },
    );
  };
}
