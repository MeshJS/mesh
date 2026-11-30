import { BuiltinByteString, ConStr0, Integer, mConStr0 } from "@meshsdk/common";
import {
  Asset,
  collateral,
  deserializeAddress,
  deserializeDatum,
  guard,
  output,
  spend,
  UTxO,
  validity,
} from "@meshsdk/core";
import { applyParamsToScript } from "@meshsdk/core-cst";

import { MeshTxInitiator, MeshTxInitiatorInput } from "../common";
import blueprintV1 from "./aiken-workspace-v1/plutus.json";
import blueprintV2 from "./aiken-workspace-v2/plutus.json";

export type VestingDatum = ConStr0<
  [Integer, BuiltinByteString, BuiltinByteString]
>;

export class MeshVestingContract extends MeshTxInitiator {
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

  depositFund = async (
    amount: Asset[],
    lockUntilTimeStampMs: number,
    beneficiary: string,
  ): Promise<string> => {
    const { utxos, walletAddress } = await this.getWalletInfoForTx();

    const { pubKeyHash: ownerPubKeyHash } = deserializeAddress(walletAddress);
    const { pubKeyHash: beneficiaryPubKeyHash } =
      deserializeAddress(beneficiary);

    return this.buildTx(
      output({
        address: this.scriptAddress,
        value: amount,
        datum: {
          type: "inline",
          data: mConStr0([
            lockUntilTimeStampMs,
            ownerPubKeyHash,
            beneficiaryPubKeyHash,
          ]),
        },
      }),
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  withdrawFund = async (vestingUtxo: UTxO): Promise<string> => {
    const {
      utxos,
      walletAddress,
      collateral: walletCollateral,
    } = await this.getWalletInfoForTx();

    const { pubKeyHash } = deserializeAddress(walletAddress);

    const datum = deserializeDatum<VestingDatum>(
      vestingUtxo.output.plutusData!,
    );

    // Valid from just after the lock time once that is more than 15 s past, else from 15 s
    // ago: the beneficiary needs a lower bound after the lock time, the owner none
    const validFrom =
      Math.min(Number(datum.fields[0].int), Date.now() - 15000) + 1;

    return this.buildTx(
      [
        spend.plutus({
          utxo: vestingUtxo,
          script: { code: this.scriptCbor, version: this.languageVersion },
          redeemer: { data: "" },
          datum: "inline",
        }),
        output({ address: walletAddress, value: [] }),
        collateral({ utxo: walletCollateral }),
        validity({ from: validFrom }),
        guard.pubKey({ keyHash: pubKeyHash }),
      ],
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  getUtxoByTxHash = async (txHash: string): Promise<UTxO | undefined> => {
    return await this._getUtxoByTxHash(txHash, this.scriptCbor);
  };
}
