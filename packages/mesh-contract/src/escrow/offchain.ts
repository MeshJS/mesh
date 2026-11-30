import {
  ConStr0,
  conStr0,
  ConStr1,
  conStr1,
  mConStr1,
  mConStr2,
  MeshValue,
  PubKeyAddress,
  pubKeyAddress,
  Value,
  value,
} from "@meshsdk/common";
import {
  Asset,
  collateral,
  deserializeAddress,
  deserializeDatum,
  guard,
  mergeAssets,
  output,
  OutputPart,
  serializeAddressObj,
  spend,
  UTxO,
} from "@meshsdk/core";
import { applyParamsToScript } from "@meshsdk/core-cst";

import { MeshTxInitiator, MeshTxInitiatorInput } from "../common";
import blueprintV1 from "./aiken-workspace-v1/plutus.json";
import blueprintV2 from "./aiken-workspace-v2/plutus.json";
import blueprintV3 from "./aiken-workspace-v3/plutus.json";

export type InitiationDatum = ConStr0<[PubKeyAddress, Value]>;
export const initiateEscrowDatum = (
  walletAddress: string,
  amount: Asset[],
): InitiationDatum => {
  const { pubKeyHash, stakeCredentialHash } = deserializeAddress(walletAddress);
  return conStr0([
    pubKeyAddress(pubKeyHash, stakeCredentialHash),
    value(amount),
  ]);
};

export type ActiveEscrowDatum = ConStr1<
  [PubKeyAddress, Value, PubKeyAddress, Value]
>;
export const activeEscrowDatum = (
  initiationDatum: InitiationDatum,
  walletAddress: string,
  amount: Asset[],
): ActiveEscrowDatum => {
  const { pubKeyHash, stakeCredentialHash } = deserializeAddress(walletAddress);
  const [initiator, initiatorAmount] = initiationDatum.fields;
  return conStr1([
    initiator,
    initiatorAmount,
    pubKeyAddress(pubKeyHash, stakeCredentialHash),
    value(amount),
  ]);
};

export type RecipientDepositRedeemer = ConStr0<[PubKeyAddress, Value]>;
export const recipientDepositRedeemer = (
  recipient: string,
  depositAmount: Asset[],
) => initiateEscrowDatum(recipient, depositAmount);

export class MeshEscrowContract extends MeshTxInitiator {
  scriptCbor: string;
  scriptAddress: string;

  constructor(inputs: MeshTxInitiatorInput) {
    super(inputs);
    this.scriptCbor = this.getScriptCbor();
    this.scriptAddress = this.getScriptAddress(this.scriptCbor);
  }

  getScriptCbor = () => {
    switch (this.version) {
      case 3:
        return applyParamsToScript(blueprintV3.validators[0]!.compiledCode, []);
      case 2:
        return applyParamsToScript(blueprintV2.validators[0]!.compiledCode, []);
      default:
        return applyParamsToScript(blueprintV1.validators[0]!.compiledCode, []);
    }
  };

  initiateEscrow = async (escrowAmount: Asset[]): Promise<string> => {
    const { utxos, walletAddress } = await this.getWalletInfoForTx();

    return this.buildTx(
      output({
        address: this.scriptAddress,
        value: escrowAmount,
        datum: {
          type: "inline",
          data: {
            type: "JSON",
            content: initiateEscrowDatum(walletAddress, escrowAmount),
          },
        },
      }),
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  cancelEscrow = async (escrowUtxo: UTxO): Promise<string> => {
    const {
      utxos,
      walletAddress,
      collateral: walletCollateral,
    } = await this.getWalletInfoForTx();

    const inputDatum = deserializeDatum<InitiationDatum | ActiveEscrowDatum>(
      escrowUtxo.output.plutusData!,
    );

    // An active escrow pays each party back; the datum's constructor is read as a bigint
    const refunds: OutputPart[] = [];
    if (Number(inputDatum.constructor) === 1) {
      const [
        initiatorAddressObj,
        initiatorAmount,
        recipientAddressObj,
        recipientAmount,
      ] = inputDatum.fields;

      const initiatorAddress = serializeAddressObj(
        initiatorAddressObj,
        this.networkId,
      );
      const recipientAddress = serializeAddressObj(
        recipientAddressObj!,
        this.networkId,
      );
      const initiatorToReceive =
        MeshValue.fromValue(initiatorAmount).toAssets();
      const recipientToReceive = MeshValue.fromValue(
        recipientAmount!,
      ).toAssets();
      refunds.push(
        output({ address: initiatorAddress, value: initiatorToReceive }),
        output({ address: recipientAddress, value: recipientToReceive }),
      );
    }

    return this.buildTx(
      [
        ...refunds,
        spend.plutus({
          utxo: escrowUtxo,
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

  recipientDeposit = async (
    escrowUtxo: UTxO,
    depositAmount: Asset[],
  ): Promise<string> => {
    const {
      utxos,
      walletAddress,
      collateral: walletCollateral,
    } = await this.getWalletInfoForTx();

    const inputDatum = deserializeDatum<InitiationDatum>(
      escrowUtxo.output.plutusData!,
    );
    const outputDatum = activeEscrowDatum(
      inputDatum,
      walletAddress,
      depositAmount,
    );

    const inputAssets = MeshValue.fromValue(inputDatum.fields[1]).toAssets();
    const escrowAmount = mergeAssets([...depositAmount, ...inputAssets]);

    return this.buildTx(
      [
        spend.plutus({
          utxo: escrowUtxo,
          script: { code: this.scriptCbor, version: this.languageVersion },
          redeemer: {
            data: {
              type: "JSON",
              content: recipientDepositRedeemer(walletAddress, depositAmount),
            },
          },
          datum: "inline",
        }),
        output({
          address: this.scriptAddress,
          value: escrowAmount,
          datum: {
            type: "inline",
            data: { type: "JSON", content: outputDatum },
          },
        }),
        collateral({ utxo: walletCollateral }),
      ],
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  completeEscrow = async (escrowUtxo: UTxO): Promise<string> => {
    const {
      utxos,
      walletAddress,
      collateral: walletCollateral,
    } = await this.getWalletInfoForTx();

    const inputDatum = deserializeDatum<ActiveEscrowDatum>(
      escrowUtxo.output.plutusData!,
    );
    const [
      initiatorAddressObj,
      initiatorAmount,
      recipientAddressObj,
      recipientAmount,
    ] = inputDatum.fields;
    const initiatorAddress = serializeAddressObj(
      initiatorAddressObj,
      this.networkId,
    );
    const recipientAddress = serializeAddressObj(
      recipientAddressObj,
      this.networkId,
    );
    const initiatorToReceive = MeshValue.fromValue(recipientAmount).toAssets();
    const recipientToReceive = MeshValue.fromValue(initiatorAmount).toAssets();

    return this.buildTx(
      [
        spend.plutus({
          utxo: escrowUtxo,
          script: { code: this.scriptCbor, version: this.languageVersion },
          redeemer: { data: mConStr2([]) },
          datum: "inline",
        }),
        output({ address: initiatorAddress, value: initiatorToReceive }),
        output({ address: recipientAddress, value: recipientToReceive }),
        guard.pubKey({
          keyHash: deserializeAddress(recipientAddress).pubKeyHash,
        }),
        guard.pubKey({
          keyHash: deserializeAddress(initiatorAddress).pubKeyHash,
        }),
        collateral({ utxo: walletCollateral }),
      ],
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  getUtxoByTxHash = async (txHash: string): Promise<UTxO | undefined> => {
    return await this._getUtxoByTxHash(txHash, this.scriptCbor);
  };
}
