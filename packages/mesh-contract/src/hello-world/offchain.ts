import {
  Asset,
  BuiltinByteString,
  collateral,
  ConStr0,
  deserializeAddress,
  guard,
  Integer,
  mConStr0,
  output,
  spend,
  stringToHex,
  UTxO,
} from "@meshsdk/core";
import { applyParamsToScript } from "@meshsdk/core-cst";

import { MeshTxInitiator, MeshTxInitiatorInput } from "../common";
import blueprintV1 from "./aiken-workspace-v1/plutus.json";
import blueprintV2 from "./aiken-workspace-v2/plutus.json";

export type HelloWorldDatum = ConStr0<
  [Integer, BuiltinByteString, BuiltinByteString]
>;

export class MeshHelloWorldContract extends MeshTxInitiator {
  scriptCbor: string;
  scriptAddress: string;

  constructor(inputs: MeshTxInitiatorInput) {
    super(inputs);
    this.scriptCbor = this.getScriptCbor();
    this.scriptAddress = this.getScriptAddress(this.scriptCbor);
  }

  getScriptCbor = () => {
    switch (this.version) {
      case 2:
        return applyParamsToScript(blueprintV2.validators[0]!.compiledCode, []);
      default:
        return applyParamsToScript(blueprintV1.validators[0]!.compiledCode, []);
    }
  };

  lockAsset = async (assets: Asset[]): Promise<string> => {
    const { utxos, walletAddress } = await this.getWalletInfoForTx();

    const signerHash = deserializeAddress(walletAddress).pubKeyHash;

    return this.buildTx(
      output({
        address: this.scriptAddress,
        value: assets,
        datum: { type: "hash", data: mConStr0([signerHash]) },
      }),
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  unlockAsset = async (scriptUtxo: UTxO, message: string): Promise<string> => {
    const {
      utxos,
      walletAddress,
      collateral: walletCollateral,
    } = await this.getWalletInfoForTx();
    const signerHash = deserializeAddress(walletAddress).pubKeyHash;

    return this.buildTx(
      [
        spend.plutus({
          utxo: scriptUtxo,
          script: { code: this.scriptCbor, version: this.languageVersion },
          redeemer: { data: mConStr0([stringToHex(message)]) },
          datum: { data: mConStr0([signerHash]) },
        }),
        guard.pubKey({ keyHash: signerHash }),
        collateral({ utxo: walletCollateral }),
      ],
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  getUtxoByTxHash = async (txHash: string): Promise<UTxO | undefined> => {
    return await this._getUtxoByTxHash(txHash, this.scriptCbor);
  };
}
