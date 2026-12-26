import type { Protocol } from "@meshsdk/common";

import type { Assets, OutRef, Utxo } from "./parts/types";
import { invalidOption } from "./options";

/** What a UTxO of the payer would be taken for: an input that pays, or collateral */
export type SelectionUse = "payment" | "collateral";

/**
 * Whether a UTxO of the payer may be selected, asked once per build for each use:
 * - `true`: yes;
 * - `"last"`: only when the transaction cannot be made without it. The build is tried without
 *   these UTxOs first; when that fails for lack of funds or of collateral, or for the size of the
 *   transaction or of a value in it, or the units of its scripts, it is made with them;
 * - `false`: never, by whatever selects: the built-in selection, `coinSelection`, the lovelace the
 *   change needs, or collateral.
 */
export type CanSelect = (utxo: Utxo, use: SelectionUse) => boolean | "last";

/** An output of the parts, as `coinSelection` and `changeSelection` see it */
export type PartOutput = {
  /** Its position among the transaction's outputs, which nothing the builder adds moves */
  readonly index: number;
  readonly address: string;
  /** With the lovelace it holds at least, also when its part leaves lovelace out */
  readonly value: Assets;
  readonly label?: string;
  /** Its part has `change: true` */
  readonly change?: true;
};

/** What the transaction would be with a set of inputs, by the builder's own rules */
export type SelectionPrice = {
  /** Nothing is missing: the outputs, deposits, the fee and what the change needs are covered */
  readonly enough: boolean;
  /** The transaction is within `maxTxSize`, and each of its values within `maxValSize` */
  readonly fits: boolean;
  /** What is still missing, as the builder would ask for it next: nothing when `enough` */
  readonly need: Assets;
  /** What is left over the outputs, deposits and fee */
  readonly change: Assets;
  readonly fee: bigint;
  /** Bytes, the signatures included */
  readonly size: number;
};

/** What `coinSelection` is called with */
export type SelectionContext = {
  /** What is missing: `lovelace` always there (it may be `0n`), a token only when it is short */
  readonly need: Assets;
  /**
   * Why:
   * - `"payment"`: outputs, burns, deposits or the fee are not covered. The lovelace a change
   *   output would need is not in the need, so that an exact match can be found;
   * - `"change"`: they are, and the change is short of the lovelace it must hold;
   * - `"input"`: nothing is missing, but a transaction spends at least one input: the need is one
   *   lovelace.
   */
  readonly reason: "payment" | "change" | "input";
  /**
   * The payer's UTxOs that may be selected and are not yet, in the order of their out refs: not
   * spent, read or refused, and locked by a key, or by a script and given with the part that spends
   * them
   */
  readonly candidates: readonly Utxo[];
  /**
   * Of the candidates, those `canSelect` answered `"last"` for: none until the transaction could
   * not be made without them
   */
  readonly last: readonly Utxo[];
  /** Inputs selected in the rounds before */
  readonly selected: readonly Utxo[];
  /** Inputs the parts name */
  readonly inputs: readonly Utxo[];
  /** Outputs of the parts, in order */
  readonly outputs: readonly PartOutput[];
  /**
   * The transaction with these candidates added to what is selected; without an argument, as it
   * stands. No script is run: a Plutus script that locks a candidate and did not run in a round
   * before is priced at the units its redeemer states, else at a share of what a transaction may
   * use. Each call assembles and measures a transaction: price a few sets, not every candidate.
   * @throws TxBuildError INVALID_SELECTION for an out ref that names no candidate
   */
  readonly price: (added?: readonly OutRef[]) => SelectionPrice;
  /** The round of balancing, from 0 */
  readonly round: number;
  /** The fee of this round */
  readonly fee: bigint;
  /**
   * A script of the transaction with what is selected is not evaluated yet: the fee, and so the
   * need of lovelace, are estimates, most often far too high. When no transaction can be made at
   * them, the build is tried again at lower ones
   */
  readonly feeIsEstimate: boolean;
  /** The build's protocol parameters, as a frozen copy */
  readonly params: Protocol;
};

/**
 * Chooses inputs in place of the built-in selection. Called whenever something is missing, until
 * nothing is: it answers with the out refs of the candidates to add (the candidates themselves will
 * do). More than the need is fine, less is asked for again, and none is INSUFFICIENT_FUNDS. While
 * the fee is an estimate and what is selected for it is not enough, does not fit or leaves too
 * little change, the function is called again at a lower one. It keeps no state: the builder may
 * call it any number of times, and the same argument gets the same answer.
 */
export type SelectInputs = (context: SelectionContext) => readonly OutRef[];

/** What `collateralSelection` is called with */
export type CollateralContext = {
  /**
   * The lovelace still to be put up, more than none. What the collateral holds beyond it comes
   * back when that makes an output, about 1 ADA, and is at stake as well when it does not
   */
  readonly need: Assets;
  /**
   * The payer's UTxOs that may be put up and are not yet, in the order of their out refs: not read
   * or refused, and locked by a key. The inputs that may be are among them: a UTxO may be both
   */
  readonly candidates: readonly Utxo[];
  /**
   * The transaction's inputs, those the parts name and those selected. One that is a candidate is
   * the same object in both lists: `inputs.includes(utxo)`
   */
  readonly inputs: readonly Utxo[];
};

/**
 * Chooses the collateral in place of the built-in rule, for the inputs a round has selected, once
 * the scripts are evaluated. It answers with the out refs of the candidates to put up (the
 * candidates themselves will do): less than the need is asked for again, none is
 * INSUFFICIENT_COLLATERAL, and `null` leaves the choice to the built-in rule. When the inputs took
 * what it would put up, that is kept from paying and the inputs are selected anew. A CIP-30 wallet
 * with `getCollateral` is asked before none is an error: the function is called again, with what
 * the wallet gives as the candidates. It keeps no state: the builder may call it any number of
 * times, and the same argument gets the same answer.
 */
export type SelectCollateral = (
  context: CollateralContext,
) => readonly OutRef[] | null;

/** What a strategy was made with, as plain data */
export type StrategyOptions = Readonly<Record<string, string | number>>;

/** A strategy of input selection with a name */
export type CoinSelector = {
  /** With its options, what the JSON of a builder knows the strategy by */
  readonly name: string;
  readonly options?: StrategyOptions;
  readonly selectInputs: SelectInputs;
};

/** A strategy for collateral with a name */
export type CollateralSelector = {
  /** With its options, what the JSON of a builder knows the strategy by */
  readonly name: string;
  readonly options?: StrategyOptions;
  readonly selectCollateral: SelectCollateral;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const areStrategyOptions = (value: unknown): boolean =>
  value === undefined ||
  (isRecord(value) &&
    Object.values(value).every(
      (each) =>
        typeof each === "string" ||
        (typeof each === "number" && Number.isFinite(each)),
    ));

/**
 * The function of a strategy given as an option: a bare function, or an object with a `name` and
 * the function as its method, called on the object
 * @throws TxBuildError INVALID_OPTION naming the option
 */
export const strategyOf = <F extends (context: never) => unknown>(
  option: "coinSelection" | "collateralSelection" | "changeSelection",
  method: "selectInputs" | "selectCollateral" | "selectChange",
  value: unknown,
): F | undefined => {
  if (value === undefined) return undefined;
  const allowed = `a function taking one object, or { name, options?, ${method} } with that function, a name and options of texts and numbers`;
  const given = isRecord(value) ? value[method] : value;
  if (
    typeof given !== "function" ||
    (isRecord(value) &&
      (typeof value.name !== "string" ||
        value.name === "" ||
        !areStrategyOptions(value.options)))
  )
    throw invalidOption(option, value, allowed);
  // A function written for several arguments would read the first as one of its own
  if (given.length > 1)
    throw invalidOption(
      option,
      value,
      allowed,
      ` that takes ${given.length} arguments: everything comes in one object, { ${option === "changeSelection" ? "change, inputs" : "need, candidates"}, ... }`,
    );
  return ((context: never) => given.call(value, context) as unknown) as F;
};
