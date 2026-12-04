import {
  Asset,
  conStr0,
  ConStr0,
  mConStr0,
  mConStr1,
  MeshValue,
  pubKeyAddress,
  PubKeyAddress,
  UTxO,
  value,
  Value,
} from "@meshsdk/common";
import {
  collateral,
  deserializeAddress,
  deserializeDatum,
  guard,
  output,
  serializeAddressObj,
  spend,
} from "@meshsdk/core";
import { applyParamsToScript } from "@meshsdk/core-cst";

import { MeshTxInitiator, MeshTxInitiatorInput } from "../common";
import blueprintV1 from "./aiken-workspace-v1/plutus.json";
import blueprintV2 from "./aiken-workspace-v2/plutus.json";

export type SwapDatum = ConStr0<[PubKeyAddress, Value, Value]>;

export class MeshSwapContract extends MeshTxInitiator {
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

  initiateSwap = async (
    toProvide: Asset[],
    toReceive: Asset[],
  ): Promise<string> => {
    const {
      utxos,
      walletAddress,
      collateral: walletCollateral,
    } = await this.getWalletInfoForTx();
    const { pubKeyHash, stakeCredentialHash } =
      deserializeAddress(walletAddress);
    const swapDatum: SwapDatum = conStr0([
      pubKeyAddress(pubKeyHash, stakeCredentialHash),
      value(toProvide),
      value(toReceive),
    ]);

    return this.buildTx(
      [
        output({
          address: this.scriptAddress,
          value: toProvide,
          datum: { type: "inline", data: { type: "JSON", content: swapDatum } },
        }),
        collateral({ utxo: walletCollateral }),
      ],
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  acceptSwap = async (swapUtxo: UTxO): Promise<string> => {
    const {
      utxos,
      walletAddress,
      collateral: walletCollateral,
    } = await this.getWalletInfoForTx();
    const inlineDatum = deserializeDatum<SwapDatum>(
      swapUtxo.output.plutusData!,
    );
    const initiatorAddress = serializeAddressObj(
      inlineDatum.fields[0],
      this.networkId,
    );
    const initiatorToReceive = inlineDatum.fields[2];

    return this.buildTx(
      [
        spend.plutus({
          utxo: swapUtxo,
          script: { code: this.scriptCbor, version: this.languageVersion },
          redeemer: { data: mConStr1([]) },
          datum: "inline",
        }),
        output({
          address: initiatorAddress,
          value: MeshValue.fromValue(initiatorToReceive).toAssets(),
        }),
        collateral({ utxo: walletCollateral }),
      ],
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  cancelSwap = async (swapUtxo: UTxO): Promise<string> => {
    const {
      utxos,
      walletAddress,
      collateral: walletCollateral,
    } = await this.getWalletInfoForTx();
    const inlineDatum = deserializeDatum<SwapDatum>(
      swapUtxo.output.plutusData!,
    );
    const initiatorAddress = serializeAddressObj(
      inlineDatum.fields[0],
      this.networkId,
    );

    return this.buildTx(
      [
        spend.plutus({
          utxo: swapUtxo,
          script: { code: this.scriptCbor, version: this.languageVersion },
          redeemer: { data: mConStr0([]) },
          datum: "inline",
        }),
        collateral({ utxo: walletCollateral }),
        guard.pubKey({
          keyHash: deserializeAddress(initiatorAddress).pubKeyHash,
        }),
      ],
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  getUtxoByTxHash = async (txHash: string): Promise<UTxO | undefined> => {
    return await this._getUtxoByTxHash(txHash, this.scriptCbor);
  };
}
