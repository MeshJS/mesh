import {
  ConStr0,
  conStr0,
  CurrencySymbol,
  currencySymbol,
  Integer,
  integer,
  mConStr0,
  mConStr1,
  parseAssetUnit,
  PubKeyAddress,
  pubKeyAddress,
  TokenName,
  tokenName,
} from "@meshsdk/common";
import {
  collateral,
  deserializeAddress,
  deserializeDatum,
  guard,
  output,
  serializeAddressObj,
  spend,
  UTxO,
} from "@meshsdk/core";
import { applyParamsToScript } from "@meshsdk/core-cst";

import { MeshTxInitiator, MeshTxInitiatorInput } from "../common";
import blueprintV1 from "./aiken-workspace-v1/plutus.json";
import blueprintV2 from "./aiken-workspace-v2/plutus.json";

export type MarketplaceDatum = ConStr0<
  [PubKeyAddress, Integer, CurrencySymbol, TokenName]
>;
export const marketplaceDatum = (
  sellerAddress: string,
  lovelaceFee: number,
  assetHex: string,
): MarketplaceDatum => {
  const { pubKeyHash, stakeCredentialHash } = deserializeAddress(sellerAddress);
  const { policyId, assetName } = parseAssetUnit(assetHex);
  return conStr0([
    pubKeyAddress(pubKeyHash, stakeCredentialHash),
    integer(lovelaceFee),
    currencySymbol(policyId),
    tokenName(assetName),
  ]);
};

export class MeshMarketplaceContract extends MeshTxInitiator {
  ownerAddress: string;
  feePercentageBasisPoint: number;
  scriptCbor: string;
  scriptAddress: string;

  constructor(
    inputs: MeshTxInitiatorInput,
    ownerAddress: string,
    feePercentageBasisPoint: number,
  ) {
    super(inputs);
    this.ownerAddress = ownerAddress;
    this.feePercentageBasisPoint = feePercentageBasisPoint;

    const { pubKeyHash, stakeCredentialHash } =
      deserializeAddress(ownerAddress);

    this.scriptCbor = this.getScriptCbor(
      pubKeyHash,
      stakeCredentialHash,
      feePercentageBasisPoint,
    );
    this.scriptAddress = this.getScriptAddress(this.scriptCbor);
  }

  getScriptCbor = (
    pubKeyHash: string,
    stakeCredentialHash: string,
    feePercentageBasisPoint: number,
  ) => {
    switch (this.version) {
      case 2:
        return applyParamsToScript(
          blueprintV2.validators[0]!.compiledCode,
          [
            pubKeyAddress(pubKeyHash, stakeCredentialHash),
            integer(feePercentageBasisPoint),
          ],
          "JSON",
        );
      default:
        return applyParamsToScript(
          blueprintV1.validators[0]!.compiledCode,
          [
            pubKeyAddress(pubKeyHash, stakeCredentialHash),
            integer(feePercentageBasisPoint),
          ],
          "JSON",
        );
    }
  };

  listAsset = async (asset: string, price: number) => {
    const { utxos, walletAddress } = await this.getWalletInfoForTx();

    const tokenForSale = [{ unit: asset, quantity: "1" }];
    const outputDatum = marketplaceDatum(walletAddress, price, asset);

    return this.buildTx(
      output({
        address: this.scriptAddress,
        value: tokenForSale,
        datum: {
          type: "inline",
          data: { type: "JSON", content: outputDatum },
        },
      }),
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  delistAsset = async (marketplaceUtxo: UTxO) => {
    const {
      utxos,
      walletAddress,
      collateral: walletCollateral,
    } = await this.getWalletInfoForTx();

    return this.buildTx(
      [
        spend.plutus({
          utxo: marketplaceUtxo,
          script: { code: this.scriptCbor, version: this.languageVersion },
          redeemer: { data: mConStr1([]) },
          datum: "inline",
        }),
        guard.pubKey({ keyHash: deserializeAddress(walletAddress).pubKeyHash }),
        collateral({ utxo: walletCollateral }),
      ],
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  purchaseAsset = async (marketplaceUtxo: UTxO) => {
    const {
      utxos,
      walletAddress,
      collateral: walletCollateral,
    } = await this.getWalletInfoForTx();

    const inputDatum = deserializeDatum<MarketplaceDatum>(
      marketplaceUtxo.output.plutusData!,
    );
    // The datum's integers are read as bigints
    const price = Number(inputDatum.fields[1].int);

    const inputLovelace = marketplaceUtxo.output.amount.find(
      (a) => a.unit === "lovelace",
    )!.quantity;

    let ownerToReceiveLovelace = (price * this.feePercentageBasisPoint) / 10000;
    if (this.feePercentageBasisPoint > 0 && ownerToReceiveLovelace < 1000000) {
      ownerToReceiveLovelace = 1000000;
    }

    const sellerToReceiveLovelace = price + Number(inputLovelace);

    return this.buildTx(
      [
        spend.plutus({
          utxo: marketplaceUtxo,
          script: { code: this.scriptCbor, version: this.languageVersion },
          redeemer: { data: mConStr0([]) },
          datum: "inline",
        }),
        collateral({ utxo: walletCollateral }),
        // The owner's fee, then the seller's proceeds
        ownerToReceiveLovelace > 0 &&
          output({
            address: this.ownerAddress,
            value: [
              {
                unit: "lovelace",
                quantity: Math.ceil(ownerToReceiveLovelace).toString(),
              },
            ],
          }),
        sellerToReceiveLovelace > 0 &&
          output({
            address: serializeAddressObj(inputDatum.fields[0], this.networkId),
            value: [
              {
                unit: "lovelace",
                quantity: sellerToReceiveLovelace.toString(),
              },
            ],
          }),
      ],
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  relistAsset = async (marketplaceUtxo: UTxO, newPrice: number) => {
    const {
      utxos,
      walletAddress,
      collateral: walletCollateral,
    } = await this.getWalletInfoForTx();
    const inputAsset = marketplaceUtxo.output.amount.find(
      (a) => a.unit !== "lovelace",
    )!.unit;

    const tokenForSale = [{ unit: inputAsset, quantity: "1" }];
    const outputDatum = marketplaceDatum(walletAddress, newPrice, inputAsset);

    return this.buildTx(
      [
        spend.plutus({
          utxo: marketplaceUtxo,
          script: { code: this.scriptCbor, version: this.languageVersion },
          redeemer: { data: mConStr1([]) },
          datum: "inline",
        }),
        output({
          address: this.scriptAddress,
          value: tokenForSale,
          datum: {
            type: "inline",
            data: { type: "JSON", content: outputDatum },
          },
        }),
        guard.pubKey({ keyHash: deserializeAddress(walletAddress).pubKeyHash }),
        collateral({ utxo: walletCollateral }),
      ],
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  getUtxoByTxHash = async (txHash: string): Promise<UTxO | undefined> => {
    return await this._getUtxoByTxHash(txHash, this.scriptCbor);
  };

  static getCompiledCode = (version = 2) => {
    switch (version) {
      case 2:
        return blueprintV2.validators[0]!.compiledCode;
      default:
        return blueprintV1.validators[0]!.compiledCode;
    }
  };
}
