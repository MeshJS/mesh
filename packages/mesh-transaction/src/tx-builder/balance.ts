import type { Protocol, TransactionOutputPrototype } from "@meshsdk/common";
import { Address, CredentialType } from "@meshsdk/core-cst";

import type { AssembledTx } from "./assemble";
import type { ChangeRound, PlacedChange, SelectChange } from "./change";
import type { InsufficientFundsDetails } from "./errors";
import type {
  CollateralPart,
  CollateralReturnPart,
  LinkedPart,
  OutputPart,
  OutRef,
  SpendPart,
  TxPart,
  Utxo,
  WithdrawalPart,
} from "./parts/types";
import type {
  CanSelect,
  SelectCollateral,
  SelectInputs,
  SelectionContext,
  SelectionPrice,
  SelectionUse,
} from "./selection";
import type { Value } from "./value";
import { assembleToMeasure, assembleTxPrototype, atMostOne } from "./assemble";
import { changeMaker, partOutputsOf } from "./change";
import { TxBuildError } from "./errors";
import { coversMinCoin, feeForSize, outputMinCoin } from "./fee";
import { compareInputs } from "./ordering";
import { freeze, outRefString } from "./parts/normalize";
import { isPromise } from "./parts/shape";
import {
  countedScriptSize,
  scriptRefOf,
  scriptSize,
  utxoKey,
} from "./parts/utxo";
import { inputsOf } from "./resolve";
import {
  addValues,
  coinValue,
  emptyValue,
  fromMultiAsset,
  subtractValues,
  toAssets,
  toValuePrototype,
  valueOf,
} from "./value";
import { placeholderWitnesses, pricedSigners } from "./witnesses";

/** What a filter answered for one use of the payer's UTxOs, as out refs */
export type Filtered = {
  /** Never taken */
  readonly refused: ReadonlySet<string>;
  /** Taken only when the transaction cannot be made without them */
  readonly last: ReadonlySet<string>;
};

/** Whether a part runs a Plutus script */
export const runsPlutus = (part: TxPart) =>
  "witness" in part && part.witness.type === "plutus";

/** The parts that spend UTxOs of the payer that scripts lock, by the out ref of the UTxO */
export type Unlocked = ReadonlyMap<string, SpendPart>;

/** Why a UTxO of the payer is left out that it gives the part for, as `pool` counts it */
export type BarredFor = "timeLocked" | "scriptMissing";

export type BalanceContext = {
  params: Protocol;
  costModels: readonly (readonly number[])[];
  /**
   * The payer's change address, where change goes and, unless a script locks it, the collateral
   * return by default
   */
  changeAddress: string;
  /**
   * UTxOs inputs and collateral may be selected from. Those the parts read are never selected;
   * one a collateral part puts up may be selected as an input as well.
   */
  utxos: readonly Utxo[];
  /** What a filter answered of the UTxOs for payment and for collateral */
  filtered?: { readonly [use in SelectionUse]: Filtered };
  /**
   * How many of the payer's UTxOs are left out of `utxos` because a transaction the build was
   * given as `after` spends them
   */
  spentByAfter?: number;
  /**
   * The UTxOs collateral is chosen from in place of the payer's, which are then still selected
   * for payment only: those a wallet gave for collateral
   */
  collateralPool?: readonly Utxo[];
  /** Selects the inputs in place of the built-in selection */
  coinSelection?: SelectInputs;
  /** Chooses the collateral in place of the built-in rule, once the scripts are evaluated */
  collateralSelection?: SelectCollateral;
  /**
   * How those of `utxos` that scripts lock are spent, by out ref: selected for payment as any
   * other, and never put up. Without its part here one is not selected
   */
  unlocked?: Unlocked;
  /** Those left out of `unlocked` though the payer gives the part that spends them, by out ref */
  barred?: ReadonlyMap<string, BarredFor>;
  /** Divides the change; without it, or with `sendAllTo`, all of it is the rest */
  changeSelection?: SelectChange;
  /**
   * The inputs among the parts that a plan put there, as `txHash#index`: of the payer, as what
   * selection takes is
   */
  payerInputs?: ReadonlySet<string>;
  /** Refuses an output `changeSelection` makes at an address of another network */
  checkOutput?: (part: OutputPart) => void;
  /**
   * Every selectable UTxO is spent, and what is left goes to this address in place of the
   * change address; the outputs it takes are change only when it is the change address
   */
  sendAllTo?: string;
  /** Every UTxO known to the build, keyed by `txHash#index` */
  known: ReadonlyMap<string, Utxo>;
  /**
   * Reference-script sizes stated for out refs whose UTxO the build does not know, keyed by
   * `txHash#index`: counted for the fee where no known UTxO holds a script
   */
  scriptSizes?: ReadonlyMap<string, number>;
  /**
   * A fee fixed by the caller, used as is: never raised, and judged against the minimum fee
   * only for a transaction whose scripts are all evaluated
   */
  fee?: bigint;
  /** Pools already registered: registering them again takes no deposit */
  registeredPools: ReadonlySet<string>;
  /** Key witnesses expected beyond those the parts call for */
  extraKeyWitnesses: number;
  serialize: (prototype: AssembledTx["prototype"]) => string;
  /**
   * The scripts whose execution units are still placeholders. A transaction that runs one is an
   * estimate: its fee, and so the collateral it calls for, is not known yet, so collateral that
   * falls short is put up as it is rather than rejected
   */
  unevaluated?: {
    /** Whether a script of the parts is among them, which every transaction runs */
    readonly parts: boolean;
    /** Those of the payer's UTxOs that may be selected and such scripts lock, by out ref */
    readonly utxos: ReadonlySet<string>;
    /** Whether the placeholders of all of them come to what a transaction may use */
    readonly whole: boolean;
  };
  /**
   * What is let in, and no more, of what is to be taken only when needed; left out: as much as the
   * transaction needs
   */
  letIn?: LetIn;
  /** The transaction is only priced: no collateral is put up but the inputs the parts give */
  withoutCollateral?: boolean;
  /**
   * `false`: collateral inputs given by parts are used as they are. Otherwise, when they do not
   * cover the collateral, inputs are added to them from the UTxOs collateral is chosen from
   */
  topUpCollateral?: boolean;
  /**
   * `false`: the collateral has neither a return nor a stated total, and all of the lovelace of
   * its inputs is at stake; its inputs must hold lovelace alone. Otherwise what is left of the
   * collateral is returned
   */
  collateralReturn?: boolean;
  /** Told of every round that prices a transaction */
  onRound?: (round: PricedRound) => void;
};

/** A balancing round that priced a transaction */
export type PricedRound = {
  /** The round's number within its balancing, from 0 */
  round: number;
  /** The fee the round's transaction carries */
  fee: bigint;
  /** Its size in bytes, with placeholder witnesses */
  size: number;
  /** How many inputs selection has added */
  selected: number;
};

/** The collateral of a built transaction */
export type TxCollateral = {
  /** The collateral inputs: those given by parts first, then those the builder added or chose */
  inputs: Utxo[];
  /**
   * Lovelace forfeited if a script fails: the total the transaction states, else, without a
   * collateral return, all the lovelace of the inputs. Then the builder chooses the inputs that
   * put the least at stake, counting for each input after the first the fee of one more input
   * with its key witness: one input unless more spare more than they cost
   */
  total: bigint;
  /**
   * What is left of the collateral, returned if a script fails: the UTxO it then becomes,
   * output number `outputs.length` of the transaction. Absent when the transaction has no
   * collateral return (`collateralReturn: false`, or a rest too small to be an output)
   */
  return?: Utxo;
};

/** The collateral balancing puts up, its return as the body holds it */
export type BalancedCollateral = {
  inputs: Utxo[];
  /** Lovelace forfeited if a script fails */
  total: bigint;
  /** What is left of the collateral, returned if a script fails */
  return?: TransactionOutputPrototype;
};

export type Balanced = {
  /** The unsigned transaction */
  assembled: AssembledTx;
  /** Every part of it, the ones added by balancing included */
  parts: TxPart[];
  fee: bigint;
  /** Inputs added to pay for the transaction */
  selected: Utxo[];
  /** The output parts of `parts` that return change to the payer's change address */
  change: readonly OutputPart[];
  /** Those that hold some of the change, wherever they are */
  holders: readonly OutputPart[];
  /** Of these, those `changeSelection` put it in itself */
  chosen: ReadonlySet<OutputPart>;
  /** The minimum fee of the transaction, with a witness for every key expected to sign */
  minFee: bigint;
  collateral?: BalancedCollateral;
};

/** A round that settled: its parts, fee, change, minimum fee and collateral */
type Settled = {
  all: TxPart[];
  size: number;
  fee: bigint;
  change: PlacedChange;
  minFee: bigint;
  collateral: BalancedCollateral | undefined;
};

/** Most balancing rounds; each one selects more inputs or raises the fee */
const MAX_ROUNDS = 50;

/** The bytes one more collateral input adds to a transaction at most: it and a key witness */
export const COLLATERAL_INPUT_BYTES = 140;

/**
 * Without a collateral return, how many of the UTxOs smaller than what is missing the search for
 * two or three collateral inputs looks at: the largest ones
 */
const COLLATERAL_SEARCH_LIMIT = 64;

/**
 * The out refs of the outputs the parts read: reference inputs and reference scripts, those of the
 * parts that spend UTxOs of the payer among them, selected or not. A part left out for this
 * transaction (`barred`) is not among those: what it would read may pay
 */
const readByParts = (
  parts: readonly TxPart[],
  unlocked: Unlocked = NO_PARTS,
): Set<string> => {
  const read = new Set<string>();
  for (const part of [...parts, ...unlocked.values()]) {
    if (part.kind === "referenceInput") read.add(outRefString(part.input));
    if (!("witness" in part)) continue;
    const { witness } = part;
    if (
      (witness.type === "native" || witness.type === "plutus") &&
      witness.script.type === "reference"
    )
      read.add(outRefString(witness.script.input));
  }
  return read;
};

/** Whether a UTxO is locked by a key: a key payment credential, or a Byron address */
export const isKeyLocked = (utxo: Pick<Utxo, "address">) => {
  const address = Address.fromString(utxo.address);
  if (!address) return false;
  if (address.asByron()) return true;
  return address.getProps().paymentPart?.type === CredentialType.KeyHash;
};

const NO_KEYS: ReadonlySet<string> = new Set();

const NO_PARTS: Unlocked = new Map();

/**
 * Whether a UTxO of the payer may be selected for a use: any that a key locks, and to pay also one
 * that a script locks, given with what spends it
 */
const canBeSpent = (utxo: Utxo, use: SelectionUse, unlocked = NO_PARTS) =>
  isKeyLocked(utxo) || (use === "payment" && unlocked.has(utxoKey(utxo)));

/** Whose signature a key-locked UTxO takes: the hash of its payment key, or its Byron address */
const signerOf = (utxo: Utxo): string => {
  const address = Address.fromString(utxo.address)!;
  return address.asByron()
    ? utxo.address
    : address.getProps().paymentPart!.hash.toString();
};

/** Whether a UTxO holds lovelace alone, no token */
export const lovelaceOnly = (utxo: Utxo) =>
  Object.entries(utxo.value).every(
    ([unit, quantity]) => unit === "lovelace" || quantity === 0n,
  );

/** UTxOs in the order of their out refs: by transaction id, then by output index */
const byOutRef = (a: Utxo, b: Utxo) =>
  compareInputs(
    { transaction_id: a.txHash, index: a.outputIndex },
    { transaction_id: b.txHash, index: b.outputIndex },
  );

/**
 * The payer's UTxOs selection may take for payment: locked by a key, or by a script and given with
 * what spends them, not spent or read by a part, and not refused by the filter; with the count of
 * the others, each by its first reason. One a collateral part puts up is taken as any other: the
 * payer leaves it out, or the filter refuses it, to keep it unspent.
 */
export const paymentPool = (
  parts: readonly TxPart[],
  utxos: readonly Utxo[],
  {
    refused = NO_KEYS,
    spentByAfter = 0,
    unlocked,
    barred,
  }: {
    refused?: ReadonlySet<string>;
    spentByAfter?: number;
    unlocked?: Unlocked;
    barred?: ReadonlyMap<string, BarredFor>;
  } = {},
): { pool: Utxo[]; counts: InsufficientFundsDetails["pool"] } => {
  const spent = new Set(
    parts.flatMap((p) => (p.kind === "spend" ? [utxoKey(p.utxo!)] : [])),
  );
  const read = readByParts(parts, unlocked);
  const pool: Utxo[] = [];
  const counts: InsufficientFundsDetails["pool"] = {
    // Those spent by `after` were given too, and are counted by that reason
    given: utxos.length + spentByAfter,
    selectable: 0,
    scriptLocked: 0,
    timeLocked: 0,
    scriptMissing: 0,
    excludedByFilter: 0,
    readByParts: 0,
    spentByAfter,
  };
  for (const utxo of utxos) {
    const key = utxoKey(utxo);
    // Already an input: only given
    if (spent.has(key)) continue;
    const reason = barred?.get(key);
    if (reason !== undefined) counts[reason]++;
    else if (!canBeSpent(utxo, "payment", unlocked)) counts.scriptLocked++;
    else if (read.has(key)) counts.readByParts++;
    else if (refused.has(key)) counts.excludedByFilter++;
    else pool.push(utxo);
  }
  counts.selectable = pool.length;
  return { pool, counts };
};

/**
 * The UTxOs of a list that may be put up as collateral: key-locked, not read by a part, and let
 * by the filter, which is asked once about each; each out ref once. What the filter throws is
 * not caught.
 */
export const collateralCandidates = (
  parts: readonly TxPart[],
  utxos: readonly Utxo[],
  canSelect?: CanSelect,
): { candidates: Utxo[]; last: ReadonlySet<string> } => {
  const read = readByParts(parts);
  const seen = new Set<string>();
  const last = new Set<string>();
  const candidates = utxos.filter((utxo) => {
    const key = utxoKey(utxo);
    if (seen.has(key) || !isKeyLocked(utxo) || read.has(key)) return false;
    seen.add(key);
    const answer = !canSelect || answerOf(canSelect, utxo, "collateral");
    if (answer === "last") last.add(key);
    return answer !== false;
  });
  return { candidates, last };
};

/** Collateral errors raised because the UTxOs collateral is chosen from cannot cover it */
const poolShortfalls = new WeakSet<object>();

/**
 * Whether an error is INSUFFICIENT_COLLATERAL of the builder's own choice of collateral: the
 * UTxOs it chooses from cannot cover it, alone or added to the inputs given by parts. Not for
 * given inputs used as they are, nor for a given total below the minimum.
 */
export const isPoolShortfall = (error: unknown) =>
  typeof error === "object" && error !== null && poolShortfalls.has(error);

/** The errors `balance` ends with when a try of it lacked collateral that a wallet may give */
const uncovered = new WeakSet<object>();

/**
 * Whether other UTxOs to choose collateral from, as a wallet gives them, may do for what `balance`
 * refused with this error
 */
export const lacksCollateral = (error: unknown) =>
  typeof error === "object" && error !== null && uncovered.has(error);

/**
 * What balancing knew of a round that was larger than the ledger allows: the inputs selection
 * had added, in the order it took them, the inputs the round put up as collateral (given by
 * parts, chosen by the builder or given by a wallet), and what the parts bring into the
 * transaction and take out of it, the fee aside, as `valueFlow` gives them
 */
export type OversizedRound = {
  readonly selected: readonly Utxo[];
  readonly collateral: readonly Utxo[];
  readonly consumed: Value;
  readonly produced: Value;
};

/** The rounds behind TX_TOO_LARGE errors, by error; none for a sweep (`sendAllTo`) */
const oversized = new WeakMap<object, OversizedRound>();

/**
 * The round behind a TX_TOO_LARGE error balancing raised, when it was not a sweep; undefined for
 * any other value. The error itself is not changed: this is known only to the code that asks.
 */
export const oversizedRoundOf = (error: unknown): OversizedRound | undefined =>
  typeof error === "object" && error !== null
    ? oversized.get(error)
    : undefined;

/**
 * Whether a step's failed build is one consolidation serves: TX_TOO_LARGE raised by balancing
 * because of what selection added (`details.cause: "selection"`), and not in a sweep
 * (`sendAllTo`). Never for `"parts"` or another error.
 */
export const isConsolidable = (error: unknown): boolean =>
  TxBuildError.is(error, "TX_TOO_LARGE") &&
  error.details.cause === "selection" &&
  oversizedRoundOf(error) !== undefined;

/**
 * What a filter answers of a UTxO for one use
 * @throws TxBuildError INVALID_OPTION for a text other than `"last"` and for a promise, which
 *   would each let every UTxO through
 */
export const answerOf = (
  canSelect: CanSelect,
  utxo: Utxo,
  use: SelectionUse,
): boolean | "last" => {
  const answer: unknown = canSelect(utxo, use);
  if (answer === "last") return answer;
  if (typeof answer === "string" || isPromise(answer))
    throw new TxBuildError(
      "INVALID_OPTION",
      `invalid canSelect: it must return true, false or "last"; it returned ${typeof answer === "string" ? "another text" : "a promise"}`,
      {
        details: {
          option: "canSelect",
          value: typeof answer,
          allowed: 'a function returning true, false or "last"',
        },
      },
    );
  return Boolean(answer);
};

/**
 * What a filter answers for one use, asking it once about each UTxO it could let be selected: one
 * that may be for that use and no part reads, those collateral parts put up among them. What the
 * filter throws is not caught.
 */
export const filteredBy = (
  canSelect: CanSelect,
  parts: readonly TxPart[],
  utxos: readonly Utxo[],
  use: SelectionUse,
  unlocked?: Unlocked,
): Filtered => {
  const read = readByParts(parts, unlocked);
  const refused = new Set<string>();
  const last = new Set<string>();
  for (const utxo of utxos) {
    const key = utxoKey(utxo);
    if (!canBeSpent(utxo, use, unlocked) || read.has(key)) continue;
    const answer = answerOf(canSelect, utxo, use);
    if (answer === false) refused.add(key);
    else if (answer === "last") last.add(key);
  }
  return { refused, last };
};

/** Lovelace deposited and refunded by a part */
const depositsOf = (
  part: TxPart,
  params: Protocol,
  registeredPools: ReadonlySet<string>,
): { deposit: bigint; refund: bigint } => {
  const none = { deposit: 0n, refund: 0n };
  if (part.kind === "proposal")
    return { deposit: BigInt(part.proposal.deposit!), refund: 0n };
  if (part.kind !== "certificate") return none;
  const { certificate } = part;
  switch (certificate.type) {
    case "STAKE_REGISTRATION":
      return {
        deposit: BigInt(certificate.value.coin ?? params.keyDeposit),
        refund: 0n,
      };
    case "STAKE_DEREGISTRATION":
      return {
        deposit: 0n,
        refund: BigInt(certificate.value.coin ?? params.keyDeposit),
      };
    case "POOL_REGISTRATION":
      return registeredPools.has(certificate.value.pool_params.operator)
        ? none
        : { deposit: BigInt(params.poolDeposit), refund: 0n };
    case "DREP_DEREGISTRATION":
      return { deposit: 0n, refund: BigInt(certificate.value.coin!) };
    case "DREP_REGISTRATION":
    case "STAKE_REGISTRATION_AND_DELEGATION":
    case "VOTE_REGISTRATION_AND_DELEGATION":
    case "STAKE_VOTE_REGISTRATION_AND_DELEGATION":
      return { deposit: BigInt(certificate.value.coin!), refund: 0n };
    default:
      return none;
  }
};

/**
 * What the parts bring into the transaction and what they take out of it, the fee aside:
 * inputs, withdrawals, refunds and minted tokens against outputs, deposits, donation and burnt
 * tokens.
 */
export const valueFlow = (
  parts: readonly TxPart[],
  params: Protocol,
  registeredPools: ReadonlySet<string>,
): { consumed: Value; produced: Value } => {
  const consumed: Value[] = [];
  const produced: Value[] = [];
  for (const part of parts) {
    switch (part.kind) {
      case "spend":
        consumed.push(valueOf(part.utxo!.value));
        break;
      case "output":
        produced.push(
          fromMultiAsset(
            part.output.amount.multiasset,
            BigInt(part.output.amount.coin!),
          ),
        );
        break;
      case "withdrawal":
        consumed.push(coinValue(BigInt(part.amount!)));
        break;
      case "mint": {
        const minted = fromMultiAsset({ [part.policyId]: part.assets });
        const burnt = emptyValue();
        for (const [unit, n] of minted.assets)
          if (n < 0n) {
            minted.assets.delete(unit);
            burnt.assets.set(unit, -n);
          }
        consumed.push(minted);
        produced.push(burnt);
        break;
      }
      case "donation":
        produced.push(coinValue(BigInt(part.amount)));
        break;
      case "certificate":
      case "proposal": {
        const { deposit, refund } = depositsOf(part, params, registeredPools);
        produced.push(coinValue(deposit));
        consumed.push(coinValue(refund));
        break;
      }
      default:
        break;
    }
  }
  return { consumed: addValues(...consumed), produced: addValues(...produced) };
};

/** The parts of a value below zero, as positive quantities */
const shortfallOf = (value: Value): Value => {
  const shortfall = coinValue(value.coin < 0n ? -value.coin : 0n);
  for (const [unit, n] of value.assets)
    if (n < 0n) shortfall.assets.set(unit, -n);
  return shortfall;
};

const isEmpty = (value: Value) => value.coin === 0n && value.assets.size === 0;

const spendPart = (utxo: Utxo): SpendPart => ({
  kind: "spend",
  input: { transaction_id: utxo.txHash, index: utxo.outputIndex },
  utxo,
  witness: { type: "key" },
});

/** No change at all */
const NO_CHANGE: PlacedChange = {
  replaced: new Map(),
  created: [],
  holders: [],
  chosen: new Set(),
  own: [],
  optional: [],
};

/** What a filter says of a use it is not asked about */
export const NOTHING_FILTERED: Filtered = {
  refused: new Set(),
  last: new Set(),
};

/** The out refs a use may not take: those refused and, until they are let in, the last ones */
const keptOut = (
  { refused, last }: Filtered,
  lastLetIn: boolean,
): ReadonlySet<string> =>
  lastLetIn || last.size === 0 ? refused : new Set([...refused, ...last]);

/** How a try to balance takes the UTxOs a filter answered `"last"` for */
type LastUtxos = {
  /** For payment: not at all, after every other UTxO, or as any other */
  readonly payment: "none" | "after" | "any";
  /** For collateral: whether they may be put up */
  readonly collateral: boolean;
};

/** Whether a transaction has this part only when it cannot be made without it */
export const isWhenNeeded = (part: TxPart): part is WithdrawalPart =>
  part.kind === "withdrawal" && part.when === "needed";

/** Whether a transaction with these inputs selected runs a script that is not evaluated yet */
const isEstimate = (
  { unevaluated }: BalanceContext,
  inputs: readonly Utxo[],
): boolean =>
  unevaluated !== undefined &&
  (unevaluated.parts ||
    inputs.some((utxo) => unevaluated.utxos.has(utxoKey(utxo))));

/** Whether a part is an output that takes all the change to another address than the payer's */
export const goesElsewhere = (
  part: TxPart | LinkedPart,
  changeAddress: string,
) =>
  part.kind === "output" &&
  part.change === true &&
  part.output.address !== changeAddress;

/** What is let in of what is to be taken only when needed */
export type LetIn = {
  readonly last: LastUtxos;
  /** The withdrawals left out */
  readonly without: ReadonlySet<TxPart>;
};

/** Nothing of it, as every transaction is tried at first */
export const nothingLetIn = (parts: readonly TxPart[]): LetIn => ({
  last: { payment: "none", collateral: false },
  without: new Set(parts.filter(isWhenNeeded)),
});

/** What a try to balance takes of the payer */
type Attempt = LetIn & {
  /** The payer's UTxOs kept from paying for the collateral, as out refs */
  readonly kept?: ReadonlySet<string>;
};

/** By an INSUFFICIENT_COLLATERAL error of a round, the inputs selected in it */
const uncoveredWith = new WeakMap<object, readonly Utxo[]>();

/** Whether an error says `collateralSelection` put up more UTxOs than a transaction takes */
export const isTooManyPutUp = (error: unknown): boolean =>
  TxBuildError.is(error, "INVALID_SELECTION") &&
  error.details.reason === "tooManyCollateral";

/** Whether an error says there is no collateral: too little, or more than a transaction takes */
const isNoCollateral = (error: unknown): boolean =>
  TxBuildError.is(error, "INSUFFICIENT_COLLATERAL") || isTooManyPutUp(error);

/** How many answers of `collateralSelection` are kept from paying, one after another */
const MAX_KEPT = 5;

/**
 * By the error that says `collateralSelection` put up nothing beside the inputs selected: what it
 * puts up when none is, as out refs, some of the candidates left out
 */
const wouldPutUp = new WeakMap<
  object,
  (without: ReadonlySet<string>) => readonly string[]
>();

/** A question to `collateralSelection`: what it would put up with these candidates left out */
type Question = {
  readonly ask: (without: ReadonlySet<string>) => readonly string[];
  readonly without: ReadonlySet<string>;
};

/**
 * Whether an error refuses what becomes of the change, which is another at a lower fee or with
 * other inputs: too little is left for an output of it, for what `changeSelection` makes of it, or
 * for an output of it that a redeemer asks for
 */
export const refusesChange = (error: unknown): boolean =>
  TxBuildError.is(error, "OUTPUT_BELOW_MIN_COIN") ||
  (TxBuildError.is(error, "INVALID_OPTION") &&
    error.details.option === "changeSelection") ||
  (TxBuildError.is(error, "INVALID_SELECTION") &&
    (error.details.reason === "payerFunds" ||
      error.details.reason === "beyondChange")) ||
  (TxBuildError.is(error, "INVALID_REDEEMER") &&
    error.details.reason === "noSuchOutput");

/**
 * Whether an error refuses what the application gives: its fee, its collateral, or what it makes of
 * the change
 */
const refusesGiven = (error: unknown): boolean =>
  TxBuildError.is(error, "FEE_TOO_LOW") ||
  (TxBuildError.is(error, "INSUFFICIENT_COLLATERAL") &&
    !isPoolShortfall(error)) ||
  refusesChange(error);

/**
 * Whether an error says that the UTxOs collateral is chosen from do not do: they do not cover it,
 * or `collateralSelection` puts up more of them than a transaction takes
 */
const isLack = (error: unknown): boolean =>
  isPoolShortfall(error) || isTooManyPutUp(error);

/** Whether a transaction is too large with the inputs selected: fewer or others may do */
const isOversized = (error: unknown): boolean =>
  (oversizedRoundOf(error)?.selected.length ?? 0) > 0;

/**
 * The same of a transaction, of a value in it, or of the units of its scripts: other inputs may
 * bring fewer tokens, or run fewer scripts
 */
const isTooLarge = (error: unknown): boolean =>
  isOversized(error) ||
  TxBuildError.is(error, "VALUE_TOO_LARGE") ||
  TxBuildError.is(error, "EXUNITS_EXCEEDED");

/** Whether a redeemer asks for an input the transaction does not spend, and that is none of these */
const asksForOther = (error: unknown, kept: readonly string[]): boolean =>
  TxBuildError.is(error, "INVALID_REDEEMER") &&
  error.details.reason === "notAnInput" &&
  !kept.includes(error.details.ref ?? "");

/** Whether an error refuses one try to balance: with other inputs or collateral, another may do */
const refusesTry = (error: unknown): boolean =>
  TxBuildError.is(error, "INSUFFICIENT_FUNDS") ||
  TxBuildError.is(error, "TX_TOO_LARGE") ||
  isTooLarge(error) ||
  isLack(error) ||
  refusesGiven(error) ||
  (TxBuildError.is(error, "INVALID_REDEEMER") &&
    error.details.reason === "notAnInput");

/** Whether a Plutus script locks one of these inputs selected */
const plutusSelected = (
  { unlocked }: BalanceContext,
  inputs: readonly Utxo[],
): boolean =>
  inputs.some(
    (utxo) => unlocked?.get(utxoKey(utxo))?.witness.type === "plutus",
  );

/**
 * One try to balance, refused too when the scripts of the inputs it selected take the transaction
 * past the units one may use
 */
const balanceOnce = (
  parts: readonly TxPart[],
  ctx: BalanceContext,
  attempt: Attempt,
): Balanced => {
  const balanced = balanceWith(parts, ctx, attempt);
  const { selected, assembled } = balanced;
  // The units of scripts not evaluated yet say nothing of the limits
  const beyond =
    plutusSelected(ctx, selected) && !isEstimate(ctx, selected)
      ? tooManyUnits(assembled, ctx.params)
      : undefined;
  if (beyond !== undefined) throw beyond;
  return balanced;
};

/**
 * One try to balance, and when `collateralSelection` puts up nothing beside the inputs selected,
 * the same with what it would put up kept from paying, one answer after another. When none does,
 * the error is that of the first try
 * @param onRefused Told of each try with an answer kept that is refused for a size that a plan
 *   mends, or for what the application gives, which that error does not say
 */
const balanceApart = (
  parts: readonly TxPart[],
  ctx: BalanceContext,
  attempt: Attempt,
  onRefused: (error: unknown) => void,
): Balanced => {
  try {
    return balanceOnce(parts, ctx, attempt);
  } catch (error) {
    const alone = wouldPutUp.get(error as object);
    // A sweep spends every UTxO: none is kept
    if (!alone || ctx.sendAllTo !== undefined) throw error;
    const tried = new Set<string>();
    /** For the more that the inputs taken in place of those kept call for */
    const more: Question[] = [];
    /** Without the UTxOs of its answers so far */
    const next: Question[] = [{ ask: alone, without: NO_KEYS }];
    /** Without one UTxO of such an answer of several: the others may do */
    const partly: Question[] = [];
    /** The same of any other answer, and for more without what the last try was asked without */
    const later: Question[] = [];
    while (tried.size < MAX_KEPT) {
      const list = [more, next, partly, later].find(({ length }) => length > 0);
      if (!list) break;
      const { ask, without } = list.shift()!;
      const kept = ask(without);
      if (kept.length === 0) continue;
      const askedWithout = (keys: readonly string[]): Question => ({
        ask,
        without: new Set([...without, ...keys]),
      });
      if (list === next) next.push(askedWithout(kept));
      const answer = [...kept].sort().join();
      if (tried.has(answer)) continue;
      tried.add(answer);
      if (kept.length > 1)
        (list === next ? partly : later).push(
          ...kept.map((key) => askedWithout([key])),
        );
      try {
        return balanceOnce(parts, ctx, { ...attempt, kept: new Set(kept) });
      } catch (again) {
        if (!refusesTry(again)) throw again;
        if (
          isConsolidable(again) ||
          refusesGiven(again) ||
          asksForOther(again, kept)
        )
          onRefused(again);
        const askMore = wouldPutUp.get(again as object);
        if (!askMore) continue;
        more.push({ ask: askMore, without: NO_KEYS });
        if (without.size > 0) later.push({ ask: askMore, without });
      }
    }
    throw error;
  }
};

/**
 * Balances resolved parts whose redeemers all carry execution units, and whose outputs all
 * hold their lovelace. What is to be taken only when needed is left out at first, and let in for
 * what fails without it, in this order: for collateral the UTxOs a filter answered `"last"` for,
 * when the others do not cover it or the transaction is too large; the withdrawals marked so, one
 * after another; and for payment those UTxOs, after the others when the funds are short, and as any
 * other when that does not do, or when those selected do not: the transaction, or a value in it, is
 * too large so, its scripts take more than one may use, there is no collateral for what a script
 * that locks one of them takes, or they still leave `collateralSelection` nothing to put up, or only
 * more than a transaction takes. A try with something let in may be refused for what the application
 * gives: the next goes on for what the tries before it lacked. No such withdrawal is let in while an
 * output with `change: true` is at another address than the payer's: as no UTxO of the payer is
 * selected then, what the parts name pays by itself.
 * @returns with it what it let in
 */
export const balance = (
  parts: readonly TxPart[],
  ctx: BalanceContext,
): Balanced & { letIn: LetIn } => {
  const { payment, collateral } = ctx.filtered ?? {
    payment: NOTHING_FILTERED,
    collateral: NOTHING_FILTERED,
  };
  const nothing = nothingLetIn(parts);
  let { last, without } = ctx.letIn ?? nothing;
  /** The withdrawals that may be let in: of accounts that hold something */
  const withdrawals = parts.some((part) =>
    goesElsewhere(part, ctx.changeAddress),
  )
    ? []
    : parts.filter(isWhenNeeded).filter((part) => BigInt(part.amount!) > 0n);
  // What to let in next follows from all the tries so far, not from the last alone:
  /** Whether one lacked the funds, or left `collateralSelection` nothing that does */
  let short = false;
  /**
   * Whether one may do with other inputs: it was too large, left it nothing that does, or took
   * those to take last after the others
   */
  let others = false;
  /** Whether one lacked collateral: when no try does, a wallet is asked for some */
  let lacked = false;
  // When no try does, the first of these there is stands, before the error of the last one:
  /** The first error of size that a plan mends with fewer inputs */
  let consolidable: unknown;
  /** The same of a try with an answer kept from paying */
  let consolidableApart: unknown;
  /** The first other error of size, or of units */
  let tooLarge: unknown;
  /**
   * The first refusal of what the application gives, by a try with an answer kept from paying, or
   * for what comes once the collateral is put up: it did not lack that
   */
  let refused: unknown;
  /** The first lack of collateral with the UTxOs to take last let in for it */
  let lack: unknown;
  for (;;) {
    try {
      const balanced = balanceApart(parts, ctx, { last, without }, (error) => {
        if (isConsolidable(error)) consolidableApart ??= error;
        else refused ??= error;
      });
      return { ...balanced, letIn: { last, without } };
    } catch (error) {
      // What other inputs or collateral cannot help is told as it is, and so is any error when what
      // to let in is given
      if (ctx.letIn || !refusesTry(error)) throw error;
      // The inputs took what collateralSelection would put up, or it puts up too many of those they
      // leave: more to pay with may spare it
      const tookAll =
        ctx.sendAllTo === undefined &&
        (wouldPutUp.has(error as object) || isTooManyPutUp(error));
      short ||= TxBuildError.is(error, "INSUFFICIENT_FUNDS") || tookAll;
      others ||=
        isTooLarge(error) ||
        tookAll ||
        last.payment === "after" ||
        // Others may do without the collateral their scripts call for
        plutusSelected(ctx, uncoveredWith.get(error as object) ?? []);
      lacked ||= isLack(error);
      /** Whether the UTxOs to take last may be put up next, as the others did not do */
      const putUpNext =
        !last.collateral &&
        collateral.last.size > 0 &&
        (isLack(error) || TxBuildError.is(error, "TX_TOO_LARGE"));
      if (isConsolidable(error)) consolidable ??= error;
      else if (isTooLarge(error)) tooLarge ??= error;
      else if (isNoCollateral(error)) {
        if (!putUpNext) lack ??= error;
      } else if (
        TxBuildError.is(error, "FEE_TOO_LOW") ||
        TxBuildError.is(error, "INVALID_REDEEMER")
      )
        refused ??= error;

      const withdrawal =
        short || others
          ? withdrawals.find((part) => without.has(part))
          : undefined;
      /** How the UTxOs to take last may pay next, if they do not already */
      const next =
        payment.last.size === 0 || ctx.sendAllTo !== undefined
          ? undefined
          : short && last.payment === "none"
            ? "after"
            : others && last.payment !== "any"
              ? "any"
              : undefined;
      if (putUpNext) last = { ...last, collateral: true };
      // Other inputs may do without the collateral the UTxOs to take last were let in for
      else if (withdrawal) {
        without = new Set([...without].filter((part) => part !== withdrawal));
        last = { ...last, collateral: false };
      } else if (next) {
        last = { payment: next, collateral: false };
        // The withdrawals did not do: these UTxOs may do without them
        without = nothing.without;
      } else {
        const told =
          consolidable ??
          consolidableApart ??
          tooLarge ??
          refused ??
          lack ??
          error;
        if (lacked) uncovered.add(told as object);
        throw told;
      }
    }
  }
};

/**
 * One try to balance: selects inputs, makes change, puts up collateral and settles the fee.
 *
 * Each round works out what is missing with the current fee and selects inputs for it; once
 * nothing is, it makes change, puts up collateral and prices the transaction with placeholder
 * witnesses. The fee only ever rises, and inputs are only ever added, so the rounds settle.
 * A transaction that settled above its minimum fee, because a later round made it smaller, is
 * priced once more at that minimum, and kept so when it still settles there.
 */
const balanceWith = (
  all: readonly TxPart[],
  ctx: BalanceContext,
  { last, without, kept = NO_KEYS }: Attempt,
): Balanced => {
  const { params } = ctx;
  const parts = all.filter((part) => !without.has(part));
  const { maxTxSize, maxCollateralInputs: maxCollateral } = params;
  const partsRunPlutus = parts.some(runsPlutus);
  const givenCollateral = parts.filter(
    (p): p is CollateralPart => p.kind === "collateral",
  );
  const beyond = givenCollateral[maxCollateral];
  if (beyond)
    throw new TxBuildError(
      "INVALID_COLLATERAL",
      `${givenCollateral.length} collateral inputs are given, and a transaction puts up at most ${maxCollateral}`,
      {
        part: beyond.kind,
        ...(beyond.label !== undefined && { label: beyond.label }),
      },
    );
  // Every given return is checked, not the first taken: a second one would be left out
  // unseen, whether or not collateral is put up
  const givenReturn = atMostOne(
    parts.filter(
      (p): p is CollateralReturnPart => p.kind === "collateralReturn",
    ),
    "collateral return",
  );
  // Without a collateral return every unit of the collateral inputs is at stake, and the ledger
  // takes no token as collateral
  const withReturn = ctx.collateralReturn !== false;
  if (!withReturn)
    for (const part of givenCollateral)
      if (!lovelaceOnly(part.utxo!))
        throw new TxBuildError(
          "INVALID_COLLATERAL",
          `the collateral input ${outRefString(part.input)} holds native assets, which can only be put up with a collateral return: give collateral inputs without assets, or drop \`collateralReturn: false\``,
          {
            part: part.kind,
            ...(part.label !== undefined && { label: part.label }),
          },
        );
  const core = parts.filter(
    (p) => p.kind !== "collateral" && p.kind !== "collateralReturn",
  );
  const flow = valueFlow(core, params, ctx.registeredPools);

  const spent = new Set(
    parts.flatMap((p) => (p.kind === "spend" ? [utxoKey(p.utxo!)] : [])),
  );
  const read = readByParts(parts, ctx.unlocked);
  const filtered = ctx.filtered;
  const forPayment = filtered?.payment ?? NOTHING_FILTERED;
  const forCollateral = filtered?.collateral ?? NOTHING_FILTERED;
  // Handed to the caller's functions as they are, call after call
  const partInputs = freeze(
    core.flatMap((part) =>
      part.kind === "spend"
        ? [
            {
              utxo: part.utxo!,
              from: ctx.payerInputs?.has(utxoKey(part.utxo!))
                ? ("selection" as const)
                : ("part" as const),
              ...(part.label !== undefined && { label: part.label }),
            },
          ]
        : [],
    ),
  );
  const outputParts = core.filter((p): p is OutputPart => p.kind === "output");
  const partOutputs = freeze(partOutputsOf(outputParts));
  /** What the builder took from the payer beside the inputs selection adds */
  const payerPays = partInputs.some(({ from }) => from === "selection")
    ? "the plan put UTxOs of the payer among the inputs"
    : parts.some(isWhenNeeded)
      ? "rewards were withdrawn because they were needed"
      : undefined;
  /** Whether the fee of a transaction with these inputs selected is one of placeholder units */
  const feeIsEstimate = (inputs: readonly Utxo[]) =>
    ctx.fee === undefined && isEstimate(ctx, inputs);
  const changes = changeMaker({
    outputs: outputParts,
    params,
    changeAddress: ctx.changeAddress,
    ...(payerPays !== undefined && { payerPays }),
    ...(ctx.sendAllTo !== undefined && { sendAllTo: ctx.sendAllTo }),
    ...(ctx.changeSelection &&
      ctx.sendAllTo === undefined && { selectChange: ctx.changeSelection }),
    contextOf: ({ round, fee, selected }) => {
      const taken = new Set([...spent, ...selected.map(utxoKey)]);
      return {
        changeAddress: ctx.changeAddress,
        inputs: [
          ...partInputs,
          ...selected.map((utxo) => ({ utxo, from: "selection" as const })),
        ],
        outputs: partOutputs,
        unspent: ctx.utxos
          .filter((utxo) => !taken.has(utxoKey(utxo)))
          .sort(byOutRef),
        round,
        fee,
        feeIsEstimate: feeIsEstimate(selected),
        params: selectionParams(),
      };
    },
    check: (part) => ctx.checkOutput?.(part),
  });
  // The UTxOs selection may take, and why the others may not, each counted once
  const { pool: selectable, counts } = paymentPool(parts, ctx.utxos, {
    // A sweep spends every UTxO that may be spent
    refused: new Set([
      ...keptOut(
        forPayment,
        last.payment !== "none" || ctx.sendAllTo !== undefined,
      ),
      ...kept,
    ]),
    ...(ctx.spentByAfter !== undefined && { spentByAfter: ctx.spentByAfter }),
    ...(ctx.unlocked && { unlocked: ctx.unlocked }),
    ...(ctx.barred && { barred: ctx.barred }),
  });
  /** The part that spends an input selected: the one its script takes, or a key's */
  const spendOf = (utxo: Utxo): SpendPart =>
    ctx.unlocked?.get(utxoKey(utxo)) ?? spendPart(utxo);
  // Change that goes to another address than the payer's is of the inputs the parts name: nothing
  // of the payer is added to it
  const pool = changes.elsewhere ? [] : selectable;
  if (changes.elsewhere) counts.selectable = 0;
  /** Whether a UTxO is taken only after the others */
  const isLate = (utxo: Utxo) =>
    last.payment === "after" && forPayment.last.has(utxoKey(utxo));
  /**
   * What locks a UTxO, by what it takes to spend one: a key's signature, a native script beside
   * those, or a Plutus script, which is run, and needs collateral
   */
  const lockOf = (utxo: Utxo) =>
    ({ key: 0, native: 1, plutus: 2 })[spendOf(utxo).witness.type];
  const selected: Utxo[] = [];
  const selectedKeys = new Set<string>();
  const select = (utxo: Utxo) => {
    selected.push(utxo);
    selectedKeys.add(utxoKey(utxo));
  };

  let fee = ctx.fee ?? 0n;
  /** Up to which position `changeSelection` may have wishes: less once they take too much room */
  let wishesBefore = Number.POSITIVE_INFINITY;

  /**
   * A transaction of these inputs and this change: its parts, its size and its minimum fee. Short
   * of change it may lack an output a redeemer looks up, which only the transaction settled on may
   * not
   */
  const measured = (
    inputs: readonly Utxo[],
    placed: PlacedChange,
    fee: bigint,
    collateral: BalancedCollateral | undefined,
  ) => {
    let index = 0;
    const all: TxPart[] = [
      ...core.map((part) =>
        part.kind === "output" ? (placed.replaced.get(index++) ?? part) : part,
      ),
      ...inputs.map(spendOf),
      ...placed.created,
      ...(collateral ? collateralParts(collateral) : []),
    ];
    const sized = assembleToMeasure(all, {
      fee,
      costModels: ctx.costModels,
      ...placeholderWitnesses(pricedSigners(all), ctx.extraKeyWitnesses),
    });
    const size = ctx.serialize(sized.prototype).length / 2;
    const minFee = () =>
      feeForSize(
        size,
        refScriptSize(sized, ctx.known, ctx.scriptSizes),
        totalExUnits(sized),
        params,
      );
    return { all, size, minFee };
  };

  /** What is left over the outputs of the parts, deposits and the fee with these inputs */
  const leftWith = (inputs: readonly Utxo[], fee: bigint) =>
    subtractValues(
      addValues(flow.consumed, ...inputs.map((u) => valueOf(u.value))),
      addValues(flow.produced, coinValue(fee)),
    );

  /**
   * The change of a transaction with these inputs, or what it is short of and why. With `need`
   * what selection is asked for
   */
  const settledChange = (
    rest: Value,
    round: ChangeRound,
  ):
    | { placed: PlacedChange }
    | { need: Value; reason: SelectionContext["reason"] } => {
    const need = shortfallOf(rest);
    const short = !isEmpty(need);
    // A transaction spends at least one input, even when refunds and withdrawals pay for it
    if (spent.size + round.selected.length === 0 && need.coin === 0n)
      need.coin = 1n;
    if (!isEmpty(need)) return { need, reason: short ? "payment" : "input" };
    const placed = changes.place(rest, round);
    return "missing" in placed
      ? { need: coinValue(placed.missing), reason: "change" }
      : { placed };
  };

  /** The position of the first wish to leave out for this many bytes, from the last wish on */
  const fewerWishes = (
    optional: PlacedChange["optional"],
    excess: number,
  ): number => {
    let kept = optional.length;
    let over = excess;
    do over -= optional[--kept]!.size;
    while (kept > 0 && over > 0);
    return optional[kept]!.position;
  };

  /**
   * The bytes a transaction with wishes has to lose: those over the size allowed, or those a given
   * fee does not pay for; none when it is fine, or while a script of it has placeholder units
   */
  const excessOf = (
    size: number,
    minFee: () => bigint,
    inputs: readonly Utxo[],
  ): number => {
    if (size > maxTxSize) return size - maxTxSize;
    if (ctx.fee === undefined || isEstimate(ctx, inputs)) return 0;
    const unpaid = minFee() - ctx.fee;
    return unpaid <= 0n
      ? 0
      : Math.ceil(Number(unpaid) / Math.max(params.minFeeA, 1));
  };

  /**
   * Whether the placeholder units of a transaction with these inputs selected are as many as one
   * may use, which makes its fee an upper bound
   */
  const isHighest = (inputs: readonly Utxo[]): boolean => {
    const { whole, parts, utxos } = ctx.unevaluated!;
    return (
      whole &&
      (parts ||
        inputs.filter((utxo) => utxos.has(utxoKey(utxo))).length === utxos.size)
    );
  };

  /** What the parts bring in and every selectable UTxO holds, selected or not */
  const everything = () =>
    addValues(flow.consumed, ...pool.map((u) => valueOf(u.value)));

  /**
   * The fee and the change minimum of the transaction with every selectable UTxO an input and
   * its change at the minimum, as the rounds would settle them. The fee of the current round
   * when that transaction cannot be made.
   */
  const estimate = (): { feeEstimate: bigint; changeMinimum?: bigint } => {
    const funds = everything();
    const tokens = new Map(
      Array.from(subtractValues(funds, flow.produced).assets).filter(
        ([, n]) => n > 0n,
      ),
    );
    // A fixed fee lets a transaction short of outputs plus fee pass without change
    const withoutChange =
      ctx.fee !== undefined &&
      tokens.size === 0 &&
      funds.coin < flow.produced.coin + ctx.fee;
    let change: PlacedChange = NO_CHANGE;
    let changeMinimum: bigint | undefined;
    if (!withoutChange) {
      try {
        const least = changes.least(tokens, fee);
        change = least.placed;
        // An output of the parts that takes the change may need nothing more than it states
        if (least.needed > 0n) changeMinimum = least.needed;
      } catch {
        return { feeEstimate: fee };
      }
    }
    const withMinimum = (estimated: { feeEstimate: bigint }) => {
      // Divided by the caller, the change may need more: what its own outputs take. Asked of a
      // change that holds the least undivided, as one short of the payment has none to divide
      if (!withoutChange && ctx.changeSelection && ctx.sendAllTo === undefined)
        try {
          const rest = leftWith(pool, estimated.feeEstimate);
          const least = changeMinimum ?? 1n;
          if (rest.coin < least) rest.coin = least;
          const settled = settledChange(rest, {
            round: 0,
            fee: estimated.feeEstimate,
            selected: pool,
          });
          if ("need" in settled && settled.reason === "change")
            changeMinimum = rest.coin + settled.need.coin;
        } catch {
          // The minimum of the change undivided
        }
      return changeMinimum === undefined
        ? estimated
        : { ...estimated, changeMinimum };
    };
    if (ctx.fee !== undefined) return withMinimum({ feeEstimate: ctx.fee });
    try {
      // Priced again while the fee the body carries is below its own minimum, as the rounds do
      let estimated = 0n;
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const required = priced(pool, change, estimated, true).minFee();
        if (required <= estimated)
          return withMinimum({ feeEstimate: estimated });
        estimated = required;
      }
    } catch {
      // The fee of the current round, below
    }
    return withMinimum({ feeEstimate: fee });
  };

  /** What the transaction holds as it stands: what the parts bring in and what is selected */
  const held = () =>
    addValues(flow.consumed, ...selected.map((u) => valueOf(u.value)));

  /**
   * Fails for `unit`, the first one selection cannot cover. With `unanswered`, the shortfall a
   * `coinSelection` function answered with nothing, the details are of the transaction as it
   * stands, since the UTxOs it left could still cover it.
   */
  const insufficient = (unit: string, unanswered?: Value): never => {
    const quantity = (value: Value) =>
      unit === "lovelace" ? value.coin : (value.assets.get(unit) ?? 0n);
    /** The inputs selected in the transaction the details are of */
    const priced = unanswered ? selected : pool;
    const available = quantity(unanswered ? held() : everything());
    const produced = quantity(flow.produced);
    let estimated: { feeEstimate?: bigint; changeMinimum?: bigint } = {};
    let required: bigint;
    if (unanswered) {
      required = available + quantity(unanswered);
      // A shortfall of lovelace beyond the outputs and the fee is of the change minimum, once
      // the transaction has an input
      const ofChange =
        available >= produced + fee && spent.size + selected.length > 0;
      if (unit === "lovelace")
        estimated = {
          feeEstimate: fee,
          ...(ofChange && { changeMinimum: required - produced - fee }),
        };
    } else {
      if (unit === "lovelace") estimated = estimate();
      required =
        produced +
        (estimated.feeEstimate ?? 0n) +
        (estimated.changeMinimum ?? 0n);
    }
    const missing = required - available > 0n ? required - available : 1n;
    // Judged on the UTxOs left after the transactions of `after`
    const reason: InsufficientFundsDetails["reason"] =
      counts.given === counts.spentByAfter && !changes.elsewhere
        ? "noUtxos"
        : unit === "lovelace" &&
            available >= produced + estimated.feeEstimate! &&
            available < required
          ? "change"
          : "payment";
    const included = `the fee of ${estimated.feeEstimate}${estimated.changeMinimum === undefined ? "" : ` and change of at least ${estimated.changeMinimum}`} included`;
    // What is available covers what the transaction takes: the one lovelace is the input a
    // transaction must spend, when refunds and withdrawals pay for the rest
    const onlyInput =
      unit === "lovelace" &&
      !unanswered &&
      required <= available &&
      spent.size + selected.length === 0;
    const what = onlyInput
      ? `${missing} lovelace are missing: the transaction must spend at least one input, and no UTxO of the payer can be selected; the ${available} available cover the ${required} it takes, ${included}`
      : unit === "lovelace"
        ? `${missing} lovelace are missing: the transaction takes ${required}, ${included}, and ${available} are available`
        : `${missing} of ${unit} are missing: the transaction takes ${required}, and ${available} are available`;
    const notes = [
      ...(unanswered
        ? [
            "coinSelection selected nothing for it; it is called with one object, { need, candidates, ... }",
          ]
        : []),
      ...(changes.elsewhere
        ? [
            `the output with change: true is at ${changes.elsewhere.output.address}, not at the payer's change address, so no UTxO of the payer is selected${without.size > 0 ? ' and no withdrawal with when: "needed" is made' : ""}: name the inputs that pay in the parts`,
          ]
        : []),
      ...(reason === "noUtxos"
        ? [
            counts.spentByAfter > 0
              ? `the transactions before this one, given in after or steps of the plan, spend every UTxO of the payer ${ctx.changeAddress}, and no change of theirs can be selected; a payer given as a list may need to be read anew`
              : `no UTxOs are given for the payer ${ctx.changeAddress}; a provider may answer a failed request with an empty list`,
          ]
        : []),
      ...(counts.scriptLocked > 0
        ? [
            `${counts.scriptLocked} of the payer's UTxOs that scripts lock are left out: one is selected when the payer's utxos give the part that spends it, spend.native or spend.plutus`,
          ]
        : []),
      ...(counts.timeLocked > 0
        ? [
            `${counts.timeLocked} of the payer's UTxOs are left out because their native scripts do not hold in the transaction's validity interval, whoever signs: a time lock takes a validity part, validity({ from, until }), that meets it`,
          ]
        : []),
      ...(counts.scriptMissing > 0
        ? [
            `${counts.scriptMissing} of the payer's UTxOs are left out because the output their parts read the script from is not there for this transaction: one given in after, or another step of the plan, spends it, or only a later step makes it`,
          ]
        : []),
      ...(unit === "lovelace" && feeIsEstimate(priced)
        ? [
            `the fee is ${isHighest(priced) ? "an upper bound" : "an estimate"}, taken before the scripts were evaluated`,
          ]
        : []),
    ];
    throw new TxBuildError("INSUFFICIENT_FUNDS", [what, ...notes].join("; "), {
      details: {
        unit,
        missing,
        required,
        available,
        reason,
        ...estimated,
        pool: { ...counts },
      },
    });
  };

  /** The unit reported when a shortfall cannot be covered: its first token, else lovelace */
  const firstUnit = (shortfall: Value) =>
    Array.from(shortfall.assets.keys()).sort()[0] ?? "lovelace";

  // The parameters may be the provider cache's own object, which every build on that provider
  // reads: the caller's function gets a frozen copy, made once
  let frozenParams: Readonly<Protocol> | undefined;
  const selectionParams = () => (frozenParams ??= Object.freeze({ ...params }));

  /** The candidates a list of out refs from the caller names, each once, in its order */
  const candidatesOf = (
    refs: unknown,
    byKey: ReadonlyMap<string, Utxo>,
    what: string,
    option: "coinSelection" | "collateralSelection" = "coinSelection",
  ): Utxo[] => {
    /** Not a list of out refs: the function is not one of the option */
    const notAList = (value: unknown) => {
      const orNull = option === "coinSelection" ? "" : ", or null";
      return new TxBuildError(
        "INVALID_OPTION",
        `invalid ${option}: ${what} must be a list of the out refs of its candidates${orNull}${isPromise(value) ? "; it is a promise, and the function must be synchronous" : ""}`,
        {
          details: {
            option,
            value,
            allowed: `a function returning a list of the out refs of its candidates, { txHash, outputIndex } each${orNull}`,
          },
        },
      );
    };
    if (!Array.isArray(refs)) throw notAList(refs);
    const picked = new Map<string, Utxo>();
    for (const entry of refs as unknown[]) {
      const given = entry as {
        txHash?: unknown;
        outputIndex?: unknown;
      } | null;
      if (
        typeof given?.txHash !== "string" ||
        typeof given.outputIndex !== "number"
      )
        throw notAList(entry);
      const ref: OutRef = {
        txHash: given.txHash,
        outputIndex: given.outputIndex,
      };
      // Out refs compare in lower case, as the payer's UTxOs are kept
      const key = `${ref.txHash.toLowerCase()}#${ref.outputIndex}`;
      const candidate = byKey.get(key);
      if (!candidate)
        throw new TxBuildError(
          "INVALID_SELECTION",
          `${what} names ${ref.txHash}#${ref.outputIndex}, which is not among the candidates of ${option}`,
          { details: { reason: "notACandidate", utxo: ref } },
        );
      picked.set(key, candidate);
    }
    return Array.from(picked.values());
  };

  /**
   * The transaction with these inputs selected, as the rounds would settle it from the fee of
   * this one, whether or not it has what it needs
   */
  const priceOf = (inputs: readonly Utxo[], round: number): SelectionPrice => {
    let at = fee;
    let before = wishesBefore;
    let beforeWishes: bigint | undefined;
    /**
     * Goes back to before the first wish, as the rounds do for what is lacking or fails after it
     */
    const dropWishes = (): boolean => {
      if (beforeWishes === undefined) return false;
      at = beforeWishes;
      beforeWishes = undefined;
      before = 0;
      return true;
    };
    for (let tries = 0; tries < MAX_ROUNDS;) {
      const rest = leftWith(inputs, at);
      const over = {
        coin: rest.coin > 0n ? rest.coin : 0n,
        assets: new Map(Array.from(rest.assets).filter(([, n]) => n > 0n)),
      };
      let placed: PlacedChange;
      let need: Value | undefined;
      let fits = true;
      try {
        const settled = settledChange(rest, {
          round,
          fee: at,
          selected: inputs,
          mayMake: (position) => position < before,
        });
        if ("placed" in settled) placed = settled.placed;
        else {
          need = settled.need;
          placed = changes.least(over.assets, at).placed;
        }
      } catch (error) {
        if (dropWishes()) continue;
        if (!TxBuildError.is(error, "VALUE_TOO_LARGE")) throw error;
        // No output can hold the change of these inputs: the size is that without its tokens
        fits = false;
        placed = changes.least(new Map(), at).placed;
      }
      if (need && dropWishes()) continue;
      if (placed.optional.length > 0) beforeWishes ??= at;
      const { all, size, minFee, collateral } = priced(
        inputs,
        placed,
        at,
        true,
      );
      const excess =
        placed.optional.length > 0 ? excessOf(size, minFee, inputs) : 0;
      if (excess > 0) {
        before = fewerWishes(placed.optional, excess);
        continue;
      }
      const required = ctx.fee ?? minFee();
      if (required > at) {
        at = required;
        tries++;
        continue;
      }
      const again =
        required < at && need === undefined && fits && !isEstimate(ctx, inputs)
          ? lowered(
              {
                all,
                size,
                fee: at,
                change: placed,
                minFee: required,
                collateral,
              },
              inputs,
              rest,
              round,
              true,
            )
          : undefined;
      return {
        enough: need === undefined,
        fits: fits && size <= maxTxSize,
        need: toAssets(need ?? emptyValue()),
        change: toAssets(
          again ? { ...over, coin: over.coin + at - again.fee } : over,
        ),
        fee: again?.fee ?? at,
        size: again?.size ?? size,
      };
    }
    throw notConverged();
  };

  /**
   * Selects inputs for a shortfall with the caller's function: what it returns must be among
   * the candidates, and something must be returned. Not called with no candidate left.
   */
  const selectWith = (
    coinSelection: SelectInputs,
    shortfall: Value,
    reason: SelectionContext["reason"],
    round: number,
  ) => {
    const candidates = pool
      .filter((u) => !selectedKeys.has(utxoKey(u)))
      .sort(byOutRef);
    if (candidates.length === 0) insufficient(firstUnit(shortfall));
    const byKey = new Map(candidates.map((u) => [utxoKey(u), u]));
    const before = [...selected];
    const answer: unknown = coinSelection({
      need: toAssets(shortfall),
      reason,
      candidates,
      last: candidates.filter((u) => forPayment.last.has(utxoKey(u))),
      selected: [...before],
      inputs: partInputs.map(({ utxo }) => utxo),
      outputs: partOutputs,
      price: (added = []) =>
        priceOf(
          [...before, ...candidatesOf(added, byKey, "the argument of price")],
          round,
        ),
      round,
      fee,
      feeIsEstimate: feeIsEstimate(selected),
      params: selectionParams(),
    });
    const picked = candidatesOf(answer, byKey, "its answer");
    if (picked.length === 0) insufficient(firstUnit(shortfall), shortfall);
    for (const utxo of picked) select(utxo);
  };

  /**
   * Selects inputs covering a shortfall: with the caller's function when there is one, else
   * each token from its largest holders, then lovelace; what a script locks after what a key does,
   * what holds a reference script after both, and UTxOs to take last after the others
   */
  const selectFor = (
    shortfall: Value,
    reason: SelectionContext["reason"],
    round: number,
  ) => {
    if (ctx.coinSelection)
      return selectWith(ctx.coinSelection, shortfall, reason, round);
    // What this call has selected so far, which may already hold the next token
    let added = emptyValue();
    const take = (utxo: Utxo) => {
      select(utxo);
      added = addValues(added, valueOf(utxo.value));
    };
    for (const unit of Array.from(shortfall.assets.keys()).sort()) {
      let missing =
        shortfall.assets.get(unit)! - (added.assets.get(unit) ?? 0n);
      const quantity = (u: Utxo) => u.value[unit] ?? 0n;
      const holders = pool
        .filter((u) => !selectedKeys.has(utxoKey(u)) && quantity(u) > 0n)
        .sort((a, b) => {
          const byTurn = Number(isLate(a)) - Number(isLate(b));
          if (byTurn !== 0) return byTurn;
          const byScript = Number(!!a.script) - Number(!!b.script);
          if (byScript !== 0) return byScript;
          const byLock = lockOf(a) - lockOf(b);
          if (byLock !== 0) return byLock;
          const diff = quantity(b) - quantity(a);
          return diff !== 0n ? (diff > 0n ? 1 : -1) : 0;
        });
      for (const utxo of holders) {
        if (missing <= 0n) break;
        take(utxo);
        missing -= quantity(utxo);
      }
      if (missing > 0n) insufficient(unit);
    }
    let missing = shortfall.coin - added.coin;
    if (missing <= 0n) return;
    // Lovelace from plain UTxOs first: tokens and reference scripts cost more to carry along, and
    // what a script locks costs more to spend
    const rank = (u: Utxo) =>
      (isLate(u) ? 12 : 0) +
      (u.script ? 6 : 0) +
      lockOf(u) * 2 +
      (Object.keys(u.value).length > 1 ? 1 : 0);
    const candidates = pool
      .filter((u) => !selectedKeys.has(utxoKey(u)))
      .sort((a, b) => {
        const byRank = rank(a) - rank(b);
        if (byRank !== 0) return byRank;
        const diff = b.value.lovelace - a.value.lovelace;
        return diff !== 0n ? (diff > 0n ? 1 : -1) : 0;
      });
    for (const utxo of candidates) {
      if (missing <= 0n) break;
      select(utxo);
      missing -= utxo.value.lovelace;
    }
    if (missing > 0n) insufficient("lovelace");
  };

  /** Whether a transaction with these inputs selected puts up collateral */
  const putsUp = (inputs: Iterable<SpendPart>) =>
    partsRunPlutus ||
    givenCollateral.length > 0 ||
    Array.from(inputs).some(runsPlutus);
  const mayPutUp = putsUp((ctx.unlocked ?? NO_PARTS).values());
  const notCollateral = keptOut(forCollateral, last.collateral);
  // Without a return UTxOs holding tokens are left out, and counted for the error's advice
  const collateralSource =
    ctx.collateralPool?.filter((u) => !notCollateral.has(utxoKey(u))) ??
    ctx.utxos.filter(
      (u) =>
        isKeyLocked(u) &&
        !read.has(utxoKey(u)) &&
        !notCollateral.has(utxoKey(u)),
    );
  const collateralPool = collateralSource.filter(
    (u) => withReturn || lovelaceOnly(u),
  );
  const given = givenCollateral.map((p) => p.utxo!);
  const changeToKey = isKeyLocked({ address: ctx.changeAddress });
  /**
   * Where the rest of collateral inputs goes: where the parts say, else with the change. A return
   * has no datum, and a script may never let go of an output without one: when a script locks the
   * change address, the rest goes back to the address of the first input
   */
  const returnTo = (inputs: readonly Utxo[]): string =>
    givenReturn?.address ??
    (changeToKey ? undefined : inputs[0]?.address) ??
    ctx.changeAddress;
  const terms = (fee: bigint): CollateralTerms => ({
    minimum: (fee * BigInt(params.collateralPercent) + 99n) / 100n,
    ...(givenReturn?.totalCollateral !== undefined && {
      stated: BigInt(givenReturn.totalCollateral),
    }),
    ...(withReturn && { returnTo }),
    coinsPerUtxoSize: params.coinsPerUtxoSize,
  });
  /**
   * `collateralSelection`; not when given inputs, used as they are or as many as a transaction
   * takes, leave it nothing to choose
   */
  const selectCollateral =
    mayPutUp &&
    given.length < maxCollateral &&
    (given.length === 0 || ctx.topUpCollateral !== false)
      ? ctx.collateralSelection
      : undefined;
  /**
   * Whether it is asked about a transaction with these inputs selected: once the scripts of that
   * are evaluated, as until then the need may be overstated many times over
   */
  const asksSelector = (inputs: readonly Utxo[]) =>
    selectCollateral !== undefined && !isEstimate(ctx, inputs);
  const collateralByKey = new Map(
    [...collateralPool].sort(byOutRef).map((u) => [utxoKey(u), u]),
  );
  /**
   * What `collateralSelection` puts up for the lovelace missing, of the candidates but those
   * `without` names, when the transaction has these inputs selected; `null` when it leaves the
   * choice to the built-in rule
   */
  const askCollateral = (
    missing: bigint,
    without: ReadonlySet<string>,
    inputs: readonly Utxo[],
  ): Utxo[] | null => {
    const byKey = new Map(
      Array.from(collateralByKey).filter(([key]) => !without.has(key)),
    );
    const answer: unknown = selectCollateral!({
      need: { lovelace: missing },
      candidates: Array.from(byKey.values()),
      inputs: [...partInputs.map(({ utxo }) => utxo), ...inputs].map(
        (utxo) => collateralByKey.get(utxoKey(utxo)) ?? utxo,
      ),
    });
    return answer === null
      ? null
      : candidatesOf(answer, byKey, "its answer", "collateralSelection");
  };
  /**
   * The collateral `collateralSelection` puts up for a fee, some candidates left out, asked again
   * while it is short; undefined when the choice is the built-in rule's
   */
  const selectedCollateral = (
    fee: bigint,
    inputs: readonly Utxo[],
    without: ReadonlySet<string> = NO_KEYS,
  ): BalancedCollateral | undefined => {
    if (!asksSelector(inputs)) return undefined;
    const asked = terms(fee);
    // A stated total below the minimum: no choice makes up for it, and the built-in rule refuses it
    if (requiredBy(asked) < asked.minimum) return undefined;
    const put = [...given];
    for (;;) {
      const covered = covering(put, asked);
      if (covered && put.length > 0) return covered;
      const missing = covered ? 1n : lacking(put, asked);
      const picked = askCollateral(
        missing,
        new Set([...put.map(utxoKey), ...without]),
        inputs,
      );
      if (picked === null) return undefined;
      if (picked.length === 0) {
        const available = lovelaceIn(put);
        const nothing = new TxBuildError(
          "INSUFFICIENT_COLLATERAL",
          `${missing} lovelace of collateral are missing, and collateralSelection put up nothing for them; null leaves the choice to the builder`,
          { details: { required: available + missing, available } },
        );
        poolShortfalls.add(nothing);
        wouldPutUp.set(nothing, (tried) => {
          try {
            const alone = selectedCollateral(fee, [], tried);
            return alone?.inputs.slice(given.length).map(utxoKey) ?? [];
          } catch (error) {
            // Asked about a transaction not made: more than one takes is no answer either
            if (isNoCollateral(error)) return [];
            throw error;
          }
        });
        throw nothing;
      }
      put.push(...picked);
      const count = put.length - given.length;
      const max = maxCollateral - given.length;
      if (count > max)
        throw new TxBuildError(
          "INVALID_SELECTION",
          `collateralSelection put up ${count} UTxOs, and a transaction takes at most ${max}${given.length > 0 ? ` beside the ${given.length} given as parts` : ""}`,
          { details: { reason: "tooManyCollateral", count, max } },
        );
    }
  };
  /** Whose signature each UTxO collateral is chosen from takes */
  const signerOfCollateral = new Map(
    mayPutUp ? collateralPool.map((u) => [u, signerOf(u)]) : [],
  );
  const collateralSigners = new Set(signerOfCollateral.values());
  /** Of those, the ones that sign a transaction with these inputs selected whatever is put up */
  const signingAnyway = (inputs: readonly Utxo[]): ReadonlySet<string> => {
    // One signer signs for each of them
    if (collateralSigners.size < 2) return NO_KEYS;
    const { keyHashes, byronAddresses } = pricedSigners([
      ...core,
      ...givenCollateral,
      ...inputs.map(spendOf),
    ]);
    return new Set(
      Array.from(collateralSigners).filter(
        (signer) => keyHashes.has(signer) || byronAddresses.has(signer),
      ),
    );
  };
  /**
   * What the built-in rule put up, by the fee and by who signs anyway: `price` asks many times
   * about the same few
   */
  const builtIn = new Map<string, BalancedCollateral>();
  const builtInCollateral = (
    fee: bigint,
    inputs: readonly Utxo[],
  ): BalancedCollateral => {
    const signing = signingAnyway(inputs);
    const key = [fee, ...signing].join();
    let collateral = builtIn.get(key);
    if (!collateral) {
      collateral = collateralFor(terms(fee), {
        params,
        given,
        givenParts: givenCollateral,
        ...(givenReturn && { returnPart: givenReturn }),
        pool: collateralPool,
        signs: (utxo) => signing.has(signerOfCollateral.get(utxo)!),
        topUp: ctx.topUpCollateral !== false,
        assetsLeftOut: collateralSource.length - collateralPool.length,
      });
      builtIn.set(key, collateral);
    }
    return collateral;
  };
  /** The collateral inputs of the parts, put up as they are */
  const givenAlone = (): BalancedCollateral => ({
    inputs: given,
    total: lovelaceIn(given),
  });
  /**
   * The collateral for a fee and these inputs selected. Leniently, what is given is put up alone
   * where the rest falls short or is too many: placeholder units overstate the fee it is for
   */
  const putUpCollateral = (
    fee: bigint,
    inputs: readonly Utxo[],
    lenient: boolean,
  ): BalancedCollateral => {
    if (ctx.withoutCollateral === true) return givenAlone();
    try {
      return selectedCollateral(fee, inputs) ?? builtInCollateral(fee, inputs);
    } catch (error) {
      if (!lenient || !isNoCollateral(error)) throw error;
      return givenAlone();
    }
  };
  /**
   * A transaction of these inputs and this change at a fee, with its collateral. The rounds start
   * from no fee, which says nothing of the collateral it calls for: `collateralSelection` is asked
   * of it only when the transaction takes none. One that is only asked about is priced with what
   * collateral there is
   */
  const priced = (
    inputs: readonly Utxo[],
    placed: PlacedChange,
    fee: bigint,
    asked = false,
  ) => {
    const withCollateral = (collateral: BalancedCollateral | undefined) => ({
      ...measured(inputs, placed, fee, collateral),
      collateral,
    });
    if (!putsUp(inputs.map(spendOf))) return withCollateral(undefined);
    if (asksSelector(inputs) && fee === 0n && ctx.fee === undefined) {
      const alone = withCollateral(givenAlone());
      if (alone.minFee() > 0n) return alone;
    }
    return withCollateral(
      putUpCollateral(fee, inputs, asked || isEstimate(ctx, inputs)),
    );
  };

  /** The labels of the collateral parts, by out ref */
  const collateralLabels = new Map(
    givenCollateral.flatMap((p) =>
      p.label === undefined ? [] : [[outRefString(p.input), p.label] as const],
    ),
  );
  /**
   * The collateral and collateral return parts of a round, given ones keeping their labels;
   * without a collateral return, the collateral parts alone
   */
  const collateralParts = (collateral: BalancedCollateral): TxPart[] => [
    ...collateral.inputs.map((utxo): CollateralPart => {
      const label = collateralLabels.get(utxoKey(utxo));
      return {
        kind: "collateral",
        input: { transaction_id: utxo.txHash, index: utxo.outputIndex },
        utxo,
        ...(label !== undefined && { label }),
      };
    }),
    ...(withReturn
      ? [
          {
            kind: "collateralReturn" as const,
            address: returnTo(collateral.inputs),
            totalCollateral: collateral.total.toString(),
            ...(givenReturn?.label !== undefined && {
              label: givenReturn.label,
            }),
          },
        ]
      : []),
  ];

  /**
   * Why a round's transaction is larger than the ledger allows: `"selection"` when the parts fit
   * with one of the selected inputs, a change holding the tokens the parts leave over and those
   * of that input, and the round's collateral; `"parts"` when they do not, or when selection
   * added no input. It assembles and serializes one transaction more, and is asked only when the
   * round fails.
   */
  const causeOfSize = (
    fee: bigint,
    collateral: BalancedCollateral | undefined,
  ): "selection" | "parts" => {
    if (selected.length === 0) return "parts";
    const one = selected[0]!;
    // The input comes with its tokens, which go to the change
    const left = addValues(subtractValues(flow.consumed, flow.produced), {
      coin: 0n,
      assets: valueOf(one.value).assets,
    });
    const tokens = new Map(Array.from(left.assets).filter(([, n]) => n > 0n));
    let change: PlacedChange;
    try {
      change = changes.least(tokens, fee).placed;
    } catch {
      // Tokens the parts leave over that fit no output
      return "parts";
    }
    try {
      const { size } = measured([one], change, fee, collateral);
      return size > maxTxSize ? "parts" : "selection";
    } catch {
      // A redeemer function that fails with these inputs alone says nothing of the parts' size
      return "selection";
    }
  };

  /**
   * A settled round priced again at its minimum fee, with the same inputs, the same number of
   * change outputs and the same collateral inputs; undefined when it does not settle there. The
   * collateral is put up anew at the lower fee when that keeps its inputs and its return, else
   * kept as it was, which still covers the lower fee. A wish the settled round left out stays
   * out, though the lower fee may leave the lovelace for it. Its pricing is traced as a round,
   * kept or not, as the rounds that raise the fee are; not when a selector only asks for it.
   */
  const lowered = (
    settled: Settled,
    inputs: readonly Utxo[],
    rest: Value,
    round: number,
    asked = false,
  ): Settled | undefined => {
    const lower = settled.minFee;
    const made = new Set(settled.change.optional.map((w) => w.position));
    const change = changes.place(
      addValues(rest, coinValue(settled.fee - lower)),
      {
        round: round + 1,
        fee: lower,
        selected: inputs,
        mayMake: (position) => made.has(position),
      },
    );
    if (
      "missing" in change ||
      change.created.length !== settled.change.created.length
    )
      return undefined;
    let collateral = settled.collateral;
    if (collateral) {
      const again = putUpCollateral(lower, inputs, true);
      if (
        again.inputs.length === collateral.inputs.length &&
        again.inputs.every((u, i) => u === collateral!.inputs[i]) &&
        (again.return === undefined) === (collateral.return === undefined)
      )
        collateral = again;
    }
    const { all, size, minFee } = measured(inputs, change, lower, collateral);
    if (!asked)
      ctx.onRound?.({
        round: round + 1,
        fee: lower,
        size,
        selected: inputs.length,
      });
    if (size > maxTxSize) return undefined;
    const required = minFee();
    if (required > lower) return undefined;
    return {
      all,
      size,
      fee: lower,
      change,
      minFee: required,
      collateral,
    };
  };

  // A sweep spends every selectable UTxO from the start, leaving selection nothing to choose
  if (ctx.sendAllTo !== undefined) for (const utxo of pool) select(utxo);

  /** The rounds that raised the fee */
  let raised = 0;
  /** Where the rounds stood before the first wish, whose bytes are in every fee after it */
  let beforeWishes: { fee: bigint; raised: number } | undefined;
  /** Whether wishes may be made: not once they were dropped, until an input is selected */
  let mayWish = true;
  /** Goes back to before the first wish, to do without any; false when none was made */
  const dropWishes = (): boolean => {
    if (!beforeWishes) return false;
    ({ fee, raised } = beforeWishes);
    beforeWishes = undefined;
    mayWish = false;
    return true;
  };

  /**
   * One round: the transaction when it settles, undefined when there is another round to come. Only
   * the rounds that raise the fee are counted: one that selects takes an input at least, one that
   * leaves out wishes a wish, and between two selections the wishes are dropped once
   */
  const settle = (round: number): Balanced | undefined => {
    if (raised === MAX_ROUNDS) throw notConverged();
    const rest = leftWith(selected, fee);
    const settling = settledChange(rest, {
      round,
      fee,
      selected,
      mayMake: (position) => mayWish && position < wishesBefore,
    });
    if ("need" in settling) {
      // What is lacking may be the fee of the wishes, and no input is ever selected for one
      if (!dropWishes()) {
        selectFor(settling.need, settling.reason, round);
        mayWish = true;
      }
      return undefined;
    }
    const change = settling.placed;
    if (change.optional.length > 0) beforeWishes ??= { fee, raised };
    const { all, size, minFee, collateral } = priced(selected, change, fee);
    ctx.onRound?.({ round, fee, size, selected: selected.length });
    const excess =
      change.optional.length > 0 ? excessOf(size, minFee, selected) : 0;
    if (excess > 0) {
      wishesBefore = fewerWishes(change.optional, excess);
      return undefined;
    }
    if (size > maxTxSize) {
      const tooLarge = new TxBuildError(
        "TX_TOO_LARGE",
        `the transaction takes ${size} bytes, more than the ${maxTxSize} allowed`,
        {
          details: {
            size,
            maxTxSize,
            cause: causeOfSize(fee, collateral),
          },
        },
      );
      // A sweep spends every selectable UTxO by rule: its selection is not one to split
      if (ctx.sendAllTo === undefined)
        oversized.set(tooLarge, {
          selected: [...selected],
          collateral: collateral ? [...collateral.inputs] : [],
          consumed: flow.consumed,
          produced: flow.produced,
        });
      throw tooLarge;
    }
    const required = minFee();
    const estimated = isEstimate(ctx, selected);
    // A given fee is never raised. Placeholder units may overstate the minimum, so the fee is
    // judged only once they are real
    if (ctx.fee !== undefined && !estimated && required > ctx.fee)
      throw new TxBuildError(
        "FEE_TOO_LOW",
        `the fee ${ctx.fee} is below the transaction's minimum fee ${required}`,
        { details: { fee: ctx.fee, minFee: required } },
      );
    if (ctx.fee !== undefined || required <= fee) {
      const settled: Settled = {
        all,
        size,
        fee,
        change,
        minFee: required,
        collateral,
      };
      // The rounds only raise the fee, so a round that made the transaction smaller (collateral
      // put up without a return, say) leaves it above the minimum: it is priced once more at
      // that minimum. An estimate is made again anyway, and a given fee stays
      const final =
        ctx.fee === undefined && !estimated && required < fee
          ? (lowered(settled, selected, rest, round) ?? settled)
          : settled;
      return {
        assembled: assembleTxPrototype(final.all, {
          fee: final.fee,
          costModels: ctx.costModels,
        }),
        parts: final.all,
        fee: final.fee,
        selected,
        // What goes to another address is not the payer's change
        change: final.change.own,
        holders: final.change.holders,
        chosen: final.change.chosen,
        minFee: final.minFee,
        ...(final.collateral && { collateral: final.collateral }),
      };
    }
    fee = required;
    raised++;
    return undefined;
  };

  for (let round = 0; ; round++)
    try {
      const balanced = settle(round);
      if (balanced) return balanced;
    } catch (error) {
      if (TxBuildError.is(error, "INSUFFICIENT_COLLATERAL"))
        uncoveredWith.set(error, selected);
      // What fails once a wish was made is tried without any
      if (!dropWishes()) throw error;
    }
};

const notConverged = () =>
  new TxBuildError(
    "FEE_NOT_CONVERGED",
    `the fee did not settle within ${MAX_ROUNDS} rounds`,
  );

/**
 * Total size of the reference scripts the transaction's inputs and reference inputs hold: those
 * of the known UTxOs, else the size stated for the out ref
 */
export const refScriptSize = (
  assembled: AssembledTx,
  known: ReadonlyMap<string, Utxo>,
  stated?: ReadonlyMap<string, number>,
): bigint => {
  const { body } = assembled.prototype;
  let size = 0n;
  for (const input of [...body.inputs, ...(body.reference_inputs ?? [])]) {
    const key = `${input.transaction_id}#${input.index}`;
    const script = known.get(key)?.script;
    if (script) size += BigInt(scriptSize(script));
    else size += BigInt(stated?.get(key) ?? 0);
  }
  return size;
};

/**
 * The bytes of the reference scripts the transaction's inputs and reference inputs hold, as the
 * ledger counts them toward `MAX_REF_SCRIPT_BYTES`, each out ref once: those of the known UTxOs,
 * else the size stated for the out ref
 */
export const countedRefScripts = (
  assembled: AssembledTx,
  known: ReadonlyMap<string, Utxo>,
  stated?: ReadonlyMap<string, number>,
): number => {
  const { body } = assembled.prototype;
  const seen = new Set<string>();
  let size = 0;
  for (const input of [...body.inputs, ...(body.reference_inputs ?? [])]) {
    const key = `${input.transaction_id}#${input.index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const script = known.get(key)?.script;
    size += script
      ? countedScriptSize(scriptRefOf(script))
      : (stated?.get(key) ?? 0);
  }
  return size;
};

/**
 * The out refs the parts spend and read, as `txHash#index` in lower case, each once: the inputs
 * and reference inputs they bring to a transaction, its collateral inputs left out
 */
export const partsReadRefs = (parts: readonly TxPart[]): Set<string> => {
  const keys = new Set<string>();
  for (const part of parts)
    for (const input of inputsOf(part))
      // A collateral input is not spent, and the ledger does not count what it holds
      if (part.kind !== "collateral" || input !== part.input)
        keys.add(`${input.transaction_id.toLowerCase()}#${input.index}`);
  return keys;
};

/**
 * The bytes of the reference scripts the UTxOs the parts spend and read hold, as
 * `countedRefScripts` counts them, each out ref once: a part of what the transaction will hold,
 * known before its inputs are selected
 */
export const partsRefScripts = (
  parts: readonly TxPart[],
  known: ReadonlyMap<string, Utxo>,
  stated?: ReadonlyMap<string, number>,
): number => {
  let size = 0;
  for (const key of partsReadRefs(parts)) {
    const script = known.get(key)?.script;
    size += script
      ? countedScriptSize(scriptRefOf(script))
      : (stated?.get(key) ?? 0);
  }
  return size;
};

export const totalExUnits = (assembled: AssembledTx) =>
  assembled.redeemers.reduce(
    (total, r) => ({
      mem: total.mem + BigInt(r.exUnits.mem),
      steps: total.steps + BigInt(r.exUnits.steps),
    }),
    { mem: 0n, steps: 0n },
  );

/**
 * The error for scripts that need more units than a transaction may use; undefined when they fit
 */
export const tooManyUnits = (
  assembled: AssembledTx,
  params: Protocol,
): TxBuildError<"EXUNITS_EXCEEDED"> | undefined => {
  const total = totalExUnits(assembled);
  return total.mem > BigInt(params.maxTxExMem) ||
    total.steps > BigInt(params.maxTxExSteps)
    ? new TxBuildError(
        "EXUNITS_EXCEEDED",
        `the scripts need ${total.mem} memory and ${total.steps} steps, more than the ${params.maxTxExMem} and ${params.maxTxExSteps} a transaction may use`,
        { details: total },
      )
    : undefined;
};

const lovelaceIn = (inputs: readonly Utxo[]) =>
  inputs.reduce((total, u) => total + u.value.lovelace, 0n);

/** What the collateral of a transaction must be */
type CollateralTerms = {
  /** The share of the fee the ledger asks for */
  readonly minimum: bigint;
  /** The total a collateral return part states: nothing beyond it is forfeited */
  readonly stated?: bigint;
  /** Where the rest of the inputs goes back; without it all of their lovelace is at stake */
  readonly returnTo?: (inputs: readonly Utxo[]) => string;
  readonly coinsPerUtxoSize: number;
};

const requiredBy = ({ stated, minimum }: CollateralTerms) => stated ?? minimum;

/** The output that returns what collateral inputs hold over the requirement */
const returnOf = (
  inputs: readonly Utxo[],
  terms: CollateralTerms,
): TransactionOutputPrototype => ({
  address: terms.returnTo!(inputs),
  amount: toValuePrototype(
    subtractValues(
      addValues(...inputs.map((u) => valueOf(u.value))),
      coinValue(requiredBy(terms)),
    ),
  ),
});

/** The collateral these inputs make by the terms; undefined when they do not cover it */
const covering = (
  inputs: Utxo[],
  terms: CollateralTerms,
): BalancedCollateral | undefined => {
  const required = requiredBy(terms);
  const held = addValues(...inputs.map((u) => valueOf(u.value)));
  if (held.coin < required) return undefined;
  // Without a return the inputs are forfeited whole, and may hold nothing but lovelace
  if (terms.returnTo === undefined)
    return held.assets.size > 0 ? undefined : { inputs, total: held.coin };
  if (held.assets.size === 0 && held.coin === required)
    return { inputs, total: required };
  const output = returnOf(inputs, terms);
  if (coversMinCoin(output, terms.coinsPerUtxoSize))
    return { inputs, total: required, return: output };
  if (held.assets.size > 0 || terms.stated !== undefined) return undefined;
  return { inputs, total: held.coin };
};

/** The lovelace that inputs which do not cover lack, that of the return they must have included */
const lacking = (inputs: readonly Utxo[], terms: CollateralTerms): bigint => {
  const rest = lovelaceIn(inputs) - requiredBy(terms);
  if (rest < 0n) return -rest;
  return outputMinCoin(returnOf(inputs, terms), terms.coinsPerUtxoSize) - rest;
};

/**
 * Collateral covering `collateralPercent` of the fee, with what is left returned.
 *
 * Without a return (`withReturn` false) all of the lovelace of the inputs is at stake, and the
 * pool holds lovelace-only UTxOs alone: the inputs chosen are those that cover the requirement
 * at the least cost, the lovelace at stake plus, for each input after the first, the fee of one
 * more input with its key witness (`COLLATERAL_INPUT_BYTES` at `minFeeA`), so that several are
 * taken over one only when they spare more than they cost; UTxOs holding a reference script
 * only when the others cannot.
 *
 * Given collateral inputs that cover the requirement are used as they are. Otherwise inputs are
 * chosen from the pool: the smallest lovelace-only UTxO that covers the requirement and leaves a
 * return worth making, else the smallest that covers it, both times one whose signer signs anyway
 * first; else the largest ones, up to `maxCollateralInputs`, else the smallest UTxO holding tokens
 * or a reference script alone. Given inputs that do not cover it are topped up so, after them and
 * with them counted, unless `topUp` is false: then they are rejected.
 *
 * A return too small to be an output is left out, and the whole collateral is forfeited
 * instead, unless the total was given.
 */
const collateralFor = (
  terms: CollateralTerms,
  ctx: {
    params: Protocol;
    given: Utxo[];
    /** The collateral parts `given` comes from, for the part an error names */
    givenParts?: readonly TxPart[];
    /** The collateral return part, which states the total when it is given */
    returnPart?: TxPart;
    pool: readonly Utxo[];
    /** Whether who signs for a UTxO of the pool signs whatever is put up */
    signs: (utxo: Utxo) => boolean;
    /** Given inputs that do not cover the requirement get inputs from the pool added */
    topUp: boolean;
    /** Without a return, the UTxOs left out of `pool` because they hold tokens */
    assetsLeftOut: number;
  },
): BalancedCollateral => {
  const { params } = ctx;
  const { maxCollateralInputs: maxInputs } = params;
  const { minimum } = terms;
  const required = requiredBy(terms);
  const withReturn = terms.returnTo !== undefined;
  const fail = (
    message: string,
    details: { required: bigint; available: bigint },
    part?: TxPart,
  ): never => {
    throw new TxBuildError("INSUFFICIENT_COLLATERAL", message, {
      ...(part && {
        part: part.kind,
        ...(part.label !== undefined && { label: part.label }),
      }),
      details,
    });
  };
  const cover = (inputs: Utxo[]) => covering(inputs, terms);

  /**
   * Inputs from the pool that make the collateral cover after `given`, each UTxO once and never
   * a given one, judged by what `cover` gives with them: the smallest lovelace-only UTxO without
   * a reference script that leaves a return worth making (nothing forfeited beyond the
   * requirement), else the smallest of those that covers, both times one whose signer signs anyway
   * first; else the largest ones, lovelace-only first, up to `room`, else the smallest of the
   * others alone. Without a cover, the inputs the largest-first phase tried, and whether it ran
   * out of UTxOs before `room`.
   */
  const choose = (
    given: Utxo[],
    room: number,
  ):
    | { found: BalancedCollateral }
    | { found?: undefined; tried: Utxo[]; usedUp: boolean } => {
    const seen = new Set(given.map((u) => utxoKey(u)));
    const candidates = ctx.pool.filter((u) => {
      const key = utxoKey(u);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const byLovelace = (a: Utxo, b: Utxo) => {
      const diff = a.value.lovelace - b.value.lovelace;
      return diff !== 0n ? (diff > 0n ? 1 : -1) : 0;
    };
    const adaOnly = candidates
      .filter((u) => Object.keys(u.value).length === 1 && !u.script)
      .sort(byLovelace);
    const withOne = adaOnly.flatMap((u) => {
      const collateral = cover([...given, u]);
      return collateral ? [{ collateral, signs: ctx.signs(u) }] : [];
    });
    const returned = withOne.filter((c) => c.collateral.total === required);
    const one =
      returned.find((c) => c.signs) ??
      returned[0] ??
      withOne.find((c) => c.signs) ??
      withOne[0];
    if (one) return { found: one.collateral };
    const others = candidates.filter((u) => !adaOnly.includes(u));
    const added: Utxo[] = [];
    for (const utxo of [...[...adaOnly].reverse(), ...others]) {
      if (added.length >= room) break;
      added.push(utxo);
      const found = cover([...given, ...added]);
      if (found) return { found };
    }
    // Last, one UTxO holding tokens or a reference script alone, which can cover where the
    // largest ones leave a rest too small to return or use up the room first
    for (const utxo of [...others].sort(byLovelace)) {
      const found = cover([...given, utxo]);
      if (found) return { found };
    }
    return { tried: added, usedUp: added.length < room };
  };

  /**
   * Without a return: the inputs from the pool, after `given`, that make the collateral cover at
   * the least cost, the lovelace at stake plus `perInput` for each input, among UTxOs without a
   * reference script, else among all of the pool; ties go to fewer inputs, then to the smaller
   * out refs. Exact for sets of one, two and three: the smallest UTxO that covers alone, and the
   * cheapest pair and triple of the `COLLATERAL_SEARCH_LIMIT` largest UTxOs below what is
   * missing (a UTxO that covers alone costs a set more than it costs alone). Never more than
   * `room` inputs; where `room` allows more than three and no set of three covers, the largest
   * ones until they cover. Undefined when none cover.
   */
  const chooseAtStake = (
    given: Utxo[],
    room: number,
  ): BalancedCollateral | undefined => {
    const perInput = BigInt(params.minFeeA) * BigInt(COLLATERAL_INPUT_BYTES);
    const missing = required - lovelaceIn(given);
    const keys = new Set(given.map((u) => utxoKey(u)));
    const candidates = ctx.pool
      .filter((u) => {
        const key = utxoKey(u);
        if (keys.has(key)) return false;
        keys.add(key);
        return true;
      })
      .sort((a, b) => {
        const diff = a.value.lovelace - b.value.lovelace;
        return diff !== 0n ? (diff > 0n ? 1 : -1) : byOutRef(a, b);
      });
    const costOf = (set: readonly Utxo[]) =>
      lovelaceIn(set) + perInput * BigInt(set.length);
    /** Whether `a` is the better set: cheaper, else fewer inputs, else smaller out refs */
    const better = (a: readonly Utxo[], b: readonly Utxo[]) => {
      const diff = costOf(a) - costOf(b);
      if (diff !== 0n) return diff < 0n;
      if (a.length !== b.length) return a.length < b.length;
      const refsA = [...a].sort(byOutRef);
      const refsB = [...b].sort(byOutRef);
      for (let i = 0; i < refsA.length; i++) {
        const order = byOutRef(refsA[i]!, refsB[i]!);
        if (order !== 0) return order < 0;
      }
      return false;
    };
    /** The first index from `from` on whose UTxO holds at least `lovelace` */
    const atLeast = (
      sorted: readonly Utxo[],
      from: number,
      lovelace: bigint,
    ) => {
      let low = from;
      let high = sorted.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (sorted[middle]!.value.lovelace < lovelace) low = middle + 1;
        else high = middle;
      }
      return low;
    };
    const least = (sorted: readonly Utxo[]): Utxo[] | undefined => {
      let best: Utxo[] | undefined;
      const consider = (set: Utxo[]) => {
        if (!best || better(set, best)) best = set;
      };
      const firstCover = atLeast(sorted, 0, missing);
      if (firstCover < sorted.length) consider([sorted[firstCover]!]);
      const below = sorted.slice(
        Math.max(0, firstCover - COLLATERAL_SEARCH_LIMIT),
        firstCover,
      );
      const size = Math.min(room, 3);
      for (let i = 0; size >= 2 && i < below.length; i++) {
        const rest = missing - below[i]!.value.lovelace;
        const k = atLeast(below, i + 1, rest);
        if (k < below.length) consider([below[i]!, below[k]!]);
        for (let j = i + 1; size >= 3 && j < below.length; j++) {
          const last = rest - below[j]!.value.lovelace;
          // The pair covers: a third input only costs more
          if (last <= 0n) break;
          const third = atLeast(below, j + 1, last);
          if (third < below.length)
            consider([below[i]!, below[j]!, below[third]!]);
        }
      }
      if (best || room <= 3) return best;
      // More than three inputs: the largest ones until they cover
      const set: Utxo[] = [];
      for (const utxo of [...sorted].reverse()) {
        if (set.length >= room) break;
        set.push(utxo);
        if (lovelaceIn(set) >= missing) return set;
      }
      return undefined;
    };
    // A UTxO holding a reference script is put up last: the script goes with it
    const set = least(candidates.filter((u) => !u.script)) ?? least(candidates);
    if (!set) return undefined;
    // The largest first
    const ordered = [...set].sort((a, b) => {
      const diff = b.value.lovelace - a.value.lovelace;
      return diff !== 0n ? (diff > 0n ? 1 : -1) : byOutRef(a, b);
    });
    return cover([...given, ...ordered]);
  };

  /** What a shortfall without a return adds when UTxOs holding tokens were left out */
  const withoutAssets =
    withReturn || ctx.assetsLeftOut === 0
      ? ""
      : "; UTxOs holding native assets cannot be collateral without a collateral return: give collateral inputs without assets, or drop `collateralReturn: false`";
  /** How the shortfall names a key-locked UTxO it could not find */
  const keyLocked =
    withReturn || ctx.assetsLeftOut === 0
      ? "key-locked UTxO"
      : "key-locked UTxO without native assets";

  /** Names the UTxOs a choice tried when there were no more to try, for its error */
  const allOf = (count: number, may: string) =>
    count === 1
      ? `the only UTxO that can ${may} does not`
      : `the ${count} UTxOs that can ${may} do not`;

  /**
   * The given inputs, which do not cover the requirement, followed by inputs from the pool that
   * make them cover it: by the preference of the builder's own choice, judged with the given
   * inputs counted. Fails as a shortfall of the pool when no such inputs fit within
   * `maxCollateralInputs`.
   */
  const topUpGiven = (
    notCovered: string,
    atFault: TxPart | undefined,
  ): BalancedCollateral => {
    const { given } = ctx;
    const room = maxInputs - given.length;
    if (room <= 0)
      fail(
        `${notCovered}, and no input can be added to them: a transaction puts up at most ${maxInputs}`,
        { required, available: lovelaceIn(given) },
        atFault,
      );
    // Without a return, that choice is the whole choice; the other only names what it tried
    const atStake = withReturn ? undefined : chooseAtStake(given, room);
    if (atStake) return atStake;
    const choice = choose(given, room);
    if (choice.found) return choice.found;
    const { tried, usedUp } = choice;
    const shortfall = new TxBuildError(
      "INSUFFICIENT_COLLATERAL",
      (tried.length === 0
        ? `${notCovered}, and no ${keyLocked} is available to add to them`
        : usedUp
          ? `${notCovered}, and ${allOf(tried.length, "be added to them")} make them cover it`
          : `${notCovered}, and no ${tried.length} more UTxOs added to them cover it`) +
        withoutAssets,
      {
        ...(atFault && {
          part: atFault.kind,
          ...(atFault.label !== undefined && { label: atFault.label }),
        }),
        details: { required, available: lovelaceIn([...given, ...tried]) },
      },
    );
    poolShortfalls.add(shortfall);
    throw shortfall;
  };

  if (required < minimum)
    fail(
      `the total collateral ${required} is below the ${minimum} lovelace the fee calls for`,
      { required: minimum, available: required },
      ctx.returnPart,
    );

  if (ctx.given.length > 0) {
    const covered = cover(ctx.given);
    if (covered) return covered;
    // The inputs are at fault: the collateral part, when one part gives them all
    const atFault =
      ctx.givenParts?.length === 1 ? ctx.givenParts[0] : undefined;
    const notCovered = withReturn
      ? `the collateral inputs cannot cover ${required} lovelace and return the rest`
      : `the collateral inputs cannot cover ${required} lovelace`;
    if (!ctx.topUp)
      fail(notCovered, { required, available: lovelaceIn(ctx.given) }, atFault);
    return topUpGiven(notCovered, atFault);
  }

  const atStake = withReturn ? undefined : chooseAtStake([], maxInputs);
  if (atStake) return atStake;
  const choice = choose([], maxInputs);
  if (choice.found) return choice.found;
  const { tried, usedUp } = choice;
  const shortfall = new TxBuildError(
    "INSUFFICIENT_COLLATERAL",
    (tried.length === 0
      ? `no ${keyLocked} is available to put up as collateral`
      : usedUp
        ? `${allOf(tried.length, "be put up as collateral")} cover ${required} lovelace${withReturn ? " and return the rest" : ""}`
        : `no ${tried.length} UTxOs cover the ${required} lovelace collateral`) +
      withoutAssets,
    { details: { required, available: lovelaceIn(tried) } },
  );
  poolShortfalls.add(shortfall);
  throw shortfall;
};
