import {
  AssetMetadata,
  conStr0,
  Data,
  integer,
  mConStr0,
  mOutputReference,
  mPubKeyAddress,
  stringToHex,
} from "@meshsdk/common";
import {
  applyCborEncoding,
  applyParamsToScript,
  collateral,
  deserializeAddress,
  metadata,
  mint,
  output,
  resolveScriptHash,
  serializeAddressObj,
  serializePlutusScript,
  spend,
  UTxO,
} from "@meshsdk/core";
import { parseDatumCbor } from "@meshsdk/core-cst";

import { MeshTxInitiator, MeshTxInitiatorInput } from "../common";
import blueprint from "./aiken-workspace/plutus.json";
import { OracleDatum } from "./type";

/**
 * Mesh Plutus NFT contract class
 *
 * This NFT minting script enables users to mint NFTs with an automatically incremented index, which increases by one for each newly minted NFT.
 *
 * To facilitate this process, the first step is to set up a one-time minting policy by minting an oracle token. This oracle token is essential as it holds the current state and index of the NFTs, acting as a reference for the minting sequence.
 *
 * With each new NFT minted, the token index within the oracle is incremented by one, ensuring a consistent and orderly progression in the numbering of the NFTs.
 */
export class MeshPlutusNFTContract extends MeshTxInitiator {
  collectionName: string;
  paramUtxo: UTxO["input"] = { outputIndex: 0, txHash: "" };
  oracleAddress: string;

  getOracleCbor = () => {
    return applyCborEncoding(blueprint.validators[0]!.compiledCode);
  };

  getOracleNFTCbor = () => {
    return applyParamsToScript(blueprint.validators[2]!.compiledCode, [
      mOutputReference(this.paramUtxo.txHash, this.paramUtxo.outputIndex),
    ]);
  };

  getNFTCbor = () => {
    const oracleNftPolicyId = resolveScriptHash(this.getOracleNFTCbor(), "V3");
    return applyParamsToScript(blueprint.validators[4]!.compiledCode, [
      stringToHex(this.collectionName),
      oracleNftPolicyId,
    ]);
  };

  constructor(
    inputs: MeshTxInitiatorInput,
    contract: {
      collectionName: string;
      paramUtxo?: UTxO["input"];
    },
  ) {
    super(inputs);
    this.collectionName = contract.collectionName;
    if (contract.paramUtxo) {
      this.paramUtxo = contract.paramUtxo;
    }
    // On the contract's network: the builder's, or that of `networkId` with `mesh`
    this.oracleAddress = serializePlutusScript(
      {
        code: applyCborEncoding(blueprint.validators[0]!.compiledCode),
        version: "V3",
      },
      inputs.stakeCredential,
      this.networkId,
    ).address;
  }

  /**
   * Set up a one-time minting policy by minting an oracle token. This oracle token is essential as it holds the current state and index of the NFTs, acting as a reference for the minting sequence.
   * @param lovelacePrice - Price of the NFT in lovelace
   * @returns - Transaction hex and paramUtxo
   *
   * @example
   * ```typescript
   * const { tx, paramUtxo } = await contract.setupOracle(lovelacePrice);
   * ```
   */
  setupOracle = async (lovelacePrice: number) => {
    const {
      utxos,
      collateral: walletCollateral,
      walletAddress,
    } = await this.getWalletInfoForTx();
    if (utxos?.length <= 0) {
      throw new Error("No UTxOs found");
    }
    const paramUtxo = utxos[0]!;
    const script = blueprint.validators[2]!.compiledCode;
    const param: Data = mOutputReference(
      paramUtxo.input.txHash,
      paramUtxo.input.outputIndex,
    );
    const paramScript = applyParamsToScript(script, [param]);
    const policyId = resolveScriptHash(paramScript, "V3");
    const tokenName = "";
    const { pubKeyHash, stakeCredentialHash } =
      deserializeAddress(walletAddress);

    // The oracle token's policy mints only in a transaction that spends the parameter UTxO
    const txHex = await this.buildTx(
      [
        spend.pubKey({ utxo: paramUtxo }),
        mint.plutus({
          script: { code: paramScript, version: "V3" },
          redeemer: { data: mConStr0([]) },
          assets: { [tokenName]: 1n },
        }),
        output({
          address: this.oracleAddress,
          value: [{ unit: policyId, quantity: "1" }],
          datum: {
            type: "inline",
            data: mConStr0([
              0,
              lovelacePrice,
              mPubKeyAddress(pubKeyHash, stakeCredentialHash),
            ]),
          },
        }),
        collateral({ utxo: walletCollateral }),
      ],
      { payer: { changeAddress: walletAddress, utxos } },
    );

    this.paramUtxo = paramUtxo.input;

    return { tx: txHex, paramUtxo: paramUtxo.input };
  };

  /**
   * Mint NFT token with an automatically incremented index, which increases by one for each newly minted NFT.
   * @param assetMetadata - Asset metadata
   * @returns - Transaction hex
   *
   * @example
   * ```typescript
   * const assetMetadata = {
   *  ...demoAssetMetadata,
   * name: `Mesh Token ${oracleData.nftIndex}`,
   * };
   * const tx = await contract.mintPlutusNFT(assetMetadata);
   * ```
   */
  mintPlutusNFT = async (assetMetadata?: AssetMetadata) => {
    const {
      utxos,
      collateral: walletCollateral,
      walletAddress,
    } = await this.getWalletInfoForTx();
    if (utxos?.length <= 0) {
      throw new Error("No UTxOs found");
    }

    const {
      nftIndex,
      policyId,
      lovelacePrice,
      oracleUtxo,
      oracleNftPolicyId,
      feeCollectorAddress,
      feeCollectorAddressObj,
    } = await this.getOracleData();

    const tokenName = `${this.collectionName} (${nftIndex})`;
    const tokenNameHex = stringToHex(tokenName);

    // The count is read from the datum as a bigint
    const updatedOracleDatum: OracleDatum = conStr0([
      integer(BigInt(nftIndex) + 1n),
      integer(lovelacePrice),
      feeCollectorAddressObj,
    ]);

    // The oracle goes back to its address with the count up by one, the fee goes to the
    // collector, and the NFT to the change address
    return this.buildTx(
      [
        spend.plutus({
          utxo: oracleUtxo,
          script: { code: this.getOracleCbor(), version: "V3" },
          redeemer: { data: mConStr0([]) },
          datum: "inline",
        }),
        output({
          address: this.oracleAddress,
          value: [{ unit: oracleNftPolicyId, quantity: "1" }],
          datum: {
            type: "inline",
            data: { type: "JSON", content: updatedOracleDatum },
          },
        }),
        mint.plutus({
          script: { code: this.getNFTCbor(), version: "V3" },
          redeemer: { data: mConStr0([]) },
          assets: { [tokenNameHex]: 1n },
        }),
        ...(assetMetadata
          ? [
              metadata({
                metadataLabel: 721,
                value: { [policyId]: { [tokenName]: { ...assetMetadata } } },
              }),
            ]
          : []),
        output({
          address: feeCollectorAddress,
          value: [{ unit: "lovelace", quantity: lovelacePrice.toString() }],
        }),
        collateral({ utxo: walletCollateral }),
      ],
      { payer: { changeAddress: walletAddress, utxos } },
    );
  };

  /**
   * Get the current oracle data.
   *
   * @returns - Oracle data
   *
   * @example
   * ```typescript
   * const oracleData = await contract.getOracleData();
   * ```
   */
  getOracleData = async () => {
    const oracleNftPolicyId = resolveScriptHash(this.getOracleNFTCbor(), "V3");
    const oracleUtxo = (
      await this.getAddressUtxosWithToken(this.oracleAddress, oracleNftPolicyId)
    )[0]!;
    const oracleDatum: OracleDatum = parseDatumCbor(
      oracleUtxo!.output.plutusData!,
    );

    const nftIndex = oracleDatum.fields[0].int;
    const lovelacePrice = oracleDatum.fields[1].int;
    const feeCollectorAddressObj = oracleDatum.fields[2];
    const feeCollectorAddress = serializeAddressObj(
      feeCollectorAddressObj,
      this.networkId,
    );

    const policyId = resolveScriptHash(this.getNFTCbor(), "V3");

    return {
      nftIndex,
      policyId,
      lovelacePrice,
      oracleUtxo,
      oracleNftPolicyId,
      feeCollectorAddress,
      feeCollectorAddressObj,
    };
  };

  getUtxoByTxHash = async (txHash: string): Promise<UTxO | undefined> => {
    return await this._getUtxoByTxHash(txHash);
  };
}
