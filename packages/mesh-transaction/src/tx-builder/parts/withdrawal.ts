import {
  checkCredential,
  fail,
  freeze,
  labelOf,
  partContext,
  PartContext,
  rewardCredential,
  toNativeScriptSource,
  toPlutusScriptSource,
  toRedeemer,
  toRewardAddress,
  withKnownHash,
} from "./normalize";
import { shownValue } from "./shape";
import {
  KeyWitness,
  NativeScriptInput,
  NativeWitness,
  PartParams,
  PlutusScriptInput,
  PlutusWitness,
  RedeemerInput,
  WithdrawalPart,
} from "./types";

type Credential = ReturnType<typeof rewardCredential>;

/** What every withdrawal takes */
export interface WithdrawalParams extends PartParams {
  /**
   * Lovelace to withdraw, which must be the whole reward balance; `"all"` looks the balance up
   * before assembly, and is nothing once an earlier step of the plan or a transaction of `after`
   * has withdrawn it. With a script credential, `0n` runs the script without withdrawing anything
   */
  amount: bigint | "all";
}

/** What `withdrawal.pubKey` takes */
export interface WithdrawalPubKeyParams extends WithdrawalParams {
  /** The stake address, in bech32 or hex */
  rewardAddress: string;
  /**
   * `"needed"`: the transaction has the withdrawal only when it cannot be made without it: when the
   * payer's UTxOs, those `canSelect` answers `"last"` for left out, do not pay, or as many of them
   * as it takes do not fit, or run Plutus scripts for which there are not units or collateral
   * enough. As collateral those UTxOs are put up first. Several are taken in the order of the parts,
   * each added to those before it, and an empty account never. Nor is one taken when an output with
   * `change: true` is at another address than the payer's change address: the rewards would go
   * there. Left out: the transaction always has it
   */
  when?: "needed";
}

/** What a script's withdrawal takes besides its script; its reward address may be left out */
export interface ScriptWithdrawalParams extends WithdrawalParams {
  /**
   * The stake address, in bech32 or hex, checked against the script hash at the call and
   * against the network at build. Left out: the script's own reward address, derived on the
   * build's network; it cannot be left out for a script referenced by out ref alone without
   * `scriptHash`
   */
  rewardAddress?: string;
}

/** What `withdrawal.native` takes */
export interface WithdrawalNativeParams extends ScriptWithdrawalParams {
  /**
   * The script: attached as a `NativeScript` or its CBOR, or held in a reference output
   * (`{ reference }`)
   */
  script: NativeScriptInput;
}

/** What `withdrawal.plutus` takes */
export interface WithdrawalPlutusParams extends ScriptWithdrawalParams {
  /**
   * The script: attached (`{ code, version }`, the code flat or in one or two CBOR wrappings)
   * or held in a reference output (`{ reference }`)
   */
  script: PlutusScriptInput;
  /**
   * Data, or a function of the final transaction (`self`: this reward account's index among
   * the withdrawals), with execution units if already known
   */
  redeemer: RedeemerInput;
}

const build = (
  params: ScriptWithdrawalParams,
  makeWitness: (
    ctx: PartContext,
    credential: Credential | undefined,
  ) => KeyWitness | NativeWitness | PlutusWitness,
  keyOnly = false,
): WithdrawalPart => {
  const ctx = partContext("withdrawal", params);
  // A key credential has no script to derive the address from: `pubKey` always parses it
  const given =
    params.rewardAddress === undefined && !keyOnly
      ? undefined
      : toRewardAddress(ctx, params.rewardAddress!);
  const { amount } = params;
  if (amount !== "all" && (typeof amount !== "bigint" || amount < 0n))
    fail(
      ctx,
      "INVALID_VALUE",
      `invalid withdrawal amount ${shownValue(amount)}`,
    );
  const witness = makeWitness(ctx, given?.credential);
  if (given)
    checkCredential(
      ctx,
      params.rewardAddress!,
      given.credential,
      witness.type === "key"
        ? { type: "key" }
        : { type: "script", hash: witness.script.scriptHash },
    );
  // Without an address the part keeps the script's credential: its hash, which must be known
  else if (witness.type !== "key" && witness.script.scriptHash === undefined)
    fail(
      ctx,
      "INVALID_SCRIPT",
      "the script hash is unknown: pass rewardAddress, scriptHash, or the reference UTxO in full",
    );
  return freeze({
    kind: "withdrawal",
    ...(given && { rewardAddress: given.address }),
    ...(amount !== "all" && { amount: amount.toString() }),
    witness,
    ...labelOf(params.label),
  });
};

/** The builders of withdrawal parts, by the kind of the stake credential */
export interface WithdrawalBuilders {
  /** Withdraw rewards from a stake address with a key stake credential. */
  pubKey(params: WithdrawalPubKeyParams): WithdrawalPart;

  /** Withdraw rewards from a stake address with a native script stake credential. */
  native(params: WithdrawalNativeParams): WithdrawalPart;

  /** Withdraw rewards from a stake address with a Plutus script stake credential. */
  plutus(params: WithdrawalPlutusParams): WithdrawalPart;
}

/**
 * Withdrawal parts. A script's reward address may be left out: the part keeps the script's
 * credential and the build derives the address on its network.
 */
export const withdrawal: WithdrawalBuilders = {
  pubKey: (params: WithdrawalPubKeyParams): WithdrawalPart => {
    const part = build(params, () => ({ type: "key" }), true);
    const { when } = params;
    if (when === undefined) return part;
    if (when !== "needed")
      fail(
        partContext("withdrawal", params),
        "INVALID_VALUE",
        `invalid when ${shownValue(when)}: expected "needed", or none for a withdrawal the transaction always has`,
      );
    return freeze({ ...part, when });
  },

  native: (params: WithdrawalNativeParams): WithdrawalPart =>
    build(params, (ctx, credential) => ({
      type: "native",
      script: withKnownHash(
        toNativeScriptSource(ctx, params.script),
        credential,
      ),
    })),

  plutus: (params: WithdrawalPlutusParams): WithdrawalPart =>
    build(params, (ctx, credential) => ({
      type: "plutus",
      script: withKnownHash(
        toPlutusScriptSource(ctx, params.script),
        credential,
      ),
      redeemer: toRedeemer(ctx, params.redeemer),
    })),
};
