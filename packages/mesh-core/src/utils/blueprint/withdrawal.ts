import type { ApplyParamsOptions } from "@meshsdk/core-cst";
import {
  Data,
  IWithdrawalBlueprint,
  LanguageVersion,
  PlutusDataType,
} from "@meshsdk/common";

import { applyParamsToScript, serializeRewardAddress } from "../..";
import { resolveScriptHash } from "../resolver";

/**
 * Withdrawal blueprint
 * @category Blueprint
 * @implements IWithdrawalBlueprint
 * @class
 * @example
 *
 * const blueprint = new WithdrawalBlueprint("V3", 0);
 * blueprint.paramScript("84xxxxxx", ["params"], "Mesh");
 *
 * const scriptHash = blueprint.hash;
 * const scriptCbor = blueprint.cbor;
 * const rewardAddress = blueprint.address;
 */
export class WithdrawalBlueprint implements IWithdrawalBlueprint {
  version: LanguageVersion;
  networkId: number;
  cbor: string;
  hash: string;
  address: string;

  constructor(version: LanguageVersion, networkId: number) {
    this.version = version;
    this.networkId = networkId;
    this.cbor = "";
    this.hash = "";
    this.address = "";
  }

  /**
   * Initialize the withdrawal blueprint, with the same parameters to `applyParamsToScript`
   * @param compiledCode The raw script CborHex from blueprint.
   * @param params The parameters to apply, in an array.
   * @param paramsType The type of the parameters, default to be Mesh's Data type. It could also be in JSON and raw CBOR.
   * @param options Set legacyEncoding to get the script Mesh 2.0 and earlier built.
   * @returns The withdrawal blueprint object
   */
  paramScript(
    compiledCode: string,
    params: object[] | Data[],
    paramsType: PlutusDataType = "Mesh",
    options?: ApplyParamsOptions,
  ): this {
    const cbor = applyParamsToScript(compiledCode, params, paramsType, options);
    const hash = resolveScriptHash(cbor, this.version);
    this.address = serializeRewardAddress(hash, true, this.networkId as 0 | 1);
    this.hash = hash;
    this.cbor = cbor;
    return this;
  }

  /**
   * Initialize the withdrawal blueprint, with no parameters
   * @param compiledCode The raw script CborHex from blueprint.
   * @param options Set legacyEncoding to get the script Mesh 2.0 and earlier built.
   * @returns The withdrawal blueprint object
   */
  noParamScript(compiledCode: string, options?: ApplyParamsOptions): this {
    return this.paramScript(compiledCode, [], "Mesh", options);
  }
}
