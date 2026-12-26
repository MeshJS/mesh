import type {
  Budget,
  ExUnitsPrototype,
  IEvaluator,
  IFetcher,
  IGovernanceFetcher,
  IMeshTxSerializer,
  ISubmitter,
  NativeScript,
  NetworkConfig,
  NetworkInput,
  PlutusDataVariant,
  PlutusScript,
  Protocol,
  RedeemerTagType,
  ScriptFailure,
  TransactionPrototype,
} from "@meshsdk/common";
import {
  CachedFetcher,
  ScriptEvaluationError,
  slotAt,
  timeAt,
} from "@meshsdk/common";
import {
  Address,
  CborReader,
  CborWriter,
  Crypto,
  HexBlob,
  OfflineEvaluatorScalus,
  plutusDataVariantToCardano,
  Serialization,
  Transaction,
  transactionPrototypeFromCardano,
  transactionPrototypeToHex,
  TxCBOR,
} from "@meshsdk/core-cst";

import type { AssembledRedeemer, AssembledTx, RedeemerPart } from "./assemble";
import type {
  BalanceContext,
  Balanced,
  BarredFor,
  LetIn,
  TxCollateral,
} from "./balance";
import type { BuiltTx, BuiltTxJSON } from "./built-tx";
import type { ChainedTx } from "./chain";
import type { ChangeSelector, SelectChange } from "./change";
import type { AnyTxBuildError, PartFailure } from "./errors";
import type { TxBuilderJSON, TxBuilderLiveOptions } from "./json";
import type { NetworkEntry } from "./network";
import type {
  CredentialInput,
  OutputPart,
  PlutusWitness,
  SpendPart,
  TxPart,
  Utxo,
  UtxoInput,
  ValidityPart,
} from "./parts/types";
import type { PlacedUtxos } from "./parts/utxo";
import type {
  GetCollateral,
  Payer,
  PayerRead,
  PayerSnapshot,
  PayerSource,
} from "./payer";
import type {
  PlanDeadlines,
  PlanOptions,
  PlanSteps,
  ResumeOptions,
  StepParts,
  TxPlanJSON,
  TxPlanStore,
} from "./plan/types";
import type { GovernanceDeposits } from "./resolve";
import type {
  CanSelect,
  CoinSelector,
  CollateralSelector,
  SelectCollateral,
  SelectInputs,
  SelectionUse,
} from "./selection";
import type { KeyWitness, RawItems, RawTx, Signer } from "./sign";
import type { TxSigners } from "./witnesses";
import { abortable, throwIfAborted } from "./abort";
import { checkPartRepeats, incomplete, unresolvedError } from "./assemble";
import {
  answerOf,
  balance,
  COLLATERAL_INPUT_BYTES,
  collateralCandidates,
  countedRefScripts,
  filteredBy,
  isConsolidable,
  isPoolShortfall,
  isTooManyPutUp,
  isWhenNeeded,
  lacksCollateral,
  lovelaceOnly,
  NOTHING_FILTERED,
  nothingLetIn,
  partsReadRefs,
  partsRefScripts,
  paymentPool,
  refusesChange,
  runsPlutus,
  tooManyUnits,
  totalExUnits,
} from "./balance";
import { BlindTx, makeBlindTx } from "./blind-tx";
import { invalidJson, makeBuiltTx, restoreBuiltTx } from "./built-tx";
import {
  bodyOutputs,
  foldTransactions,
  outputUtxo,
  outRefKey,
  refuseSpentOutRefs,
  spentByTransactions,
  toKnownUtxos,
} from "./chain";
import { withMinCoin } from "./change";
import { TxBuildError, TxPlanError } from "./errors";
import {
  checkProtocol,
  maxTxBytesOf,
  prototypeExUnits,
  withNumbers,
} from "./fee";
import { withDefaultGuardrails } from "./guardrails";
import { auxiliaryDataHashOf, scriptDataHashOf } from "./hashes";
import { encodeBuilder, readBuilder } from "./json";
import {
  checkNetworks,
  checkProviderNetwork,
  evaluatorNetwork,
  heldUtxos,
  partEntries,
  resolveNetwork,
  rewardAddressOn,
  scriptAddressOn,
  utxoEntry,
} from "./network";
import { givenAsSigner, optionsObject, typeOf } from "./options";
import {
  errorText,
  fail,
  freeze,
  isWholeNumber,
  outRefString,
  paymentCredential,
  toStepLink,
} from "./parts/normalize";
import { givenShape, heldValue, shownValue, textShape } from "./parts/shape";
import {
  outputAsUtxo,
  plainUtxo,
  readUtxo,
  toMeshUtxo,
  utxoKey,
  utxoText,
} from "./parts/utxo";
import {
  givenPayerEntries,
  readPayerSource,
  readPayerUtxos,
  refuseLostChange,
  setApart,
  spenderOf,
  toAddressText,
  toPayerSource,
} from "./payer";
import { checkPlanDefaults } from "./plan/deadlines";
import { unwrapProvider } from "./plan/observer";
import { planFor, resumePlan, standingSteps, TxPlan } from "./plan/plan";
import {
  fetchTxAnswer,
  inputsOf,
  placeTxAnswer,
  readTxAnswer,
  resolveParts,
  resolveValidity,
} from "./resolve";
import { strategyOf } from "./selection";
import {
  bodySigners,
  keyWitnessTags,
  namedOutRefs,
  newWitnesses,
  payerSigner,
  readTransaction,
  readTransactionItems,
  refScriptCounter,
  refScriptsBeyond,
  refScriptsRefused,
  spentAndRead,
  unreadTx,
  verifies,
  withoutKeyWitnesses,
} from "./sign";
import {
  MAX_REF_SCRIPT_BYTES,
  MAX_TX_BYTES,
  scanTransaction,
  TxScanError,
} from "./tx-scan";
import { countedKeys, signersOf, staysClosed, txSigners } from "./witnesses";

/**
 * What the builder reads the chain through: every read, the tip and the search; submits when it
 * can
 */
export type Provider = IFetcher &
  Partial<ISubmitter & Pick<IGovernanceFetcher, "fetchConstitution">>;

/**
 * Everything a build reads from the chain, as plain JSON-safe data. `builder.chain()` returns
 * it; spread into `TxBuilderOptions` it gives a builder that fetches no parameters, for
 * fixtures, deterministic tests and workers sharing one epoch's values.
 */
export type ChainSnapshot = {
  readonly network: NetworkConfig;
  readonly params: Protocol;
  /** Cost models by Plutus language number, V1 first */
  readonly costModels: number[][];
};

/** `new TxBuilder(options)` */
export type TxBuilderOptions = {
  /**
   * The network the builder builds for. It fixes the network id every address is checked
   * against, the slot clock time bounds are converted with, and what the evaluator is configured
   * with. `"testnet"`, or anything but `"mainnet"`, `"preprod"`, `"preview"` and a network
   * config, is refused with INVALID_OPTION: for a devnet give a `customNetwork(...)`.
   */
  network: NetworkInput;
  /**
   * Reads outputs, reward balances, protocol parameters and cost models, through the
   * `CachedFetcher` shared by everything using this provider. That cache keeps parameters and
   * cost models until the epoch ends, as far as it knows the network; on a custom network whose
   * parameters change, give a `CachedFetcher` made with `network: "testnet"`, which keeps none.
   */
  provider?: Provider;
  /** Submits in place of the provider; the builder itself never submits */
  submitter?: ISubmitter;
  /**
   * Works out execution units. By default a local evaluator made for this builder:
   * `OfflineEvaluatorScalus` over the provider, or one that looks nothing up when the builder
   * has no provider. Before each evaluation the builder configures it, and an evaluator given
   * here that has `configure`, with its network, slot clock and the build's cost models; it is
   * loaded only when a Plutus script runs. `null`: no evaluation; every redeemer then needs its
   * execution units, and they are taken unchecked. An evaluator given to builders of different
   * networks is reconfigured by each of them: give each its own.
   */
  evaluator?: IEvaluator | null;
  /**
   * Serializes the transaction; must implement `serializeTxPrototype`. The prototype encoder of
   * `@meshsdk/core-cst` when omitted.
   */
  serializer?: IMeshTxSerializer;
  /**
   * Protocol parameters, used whole instead of reading them from the provider. With neither a
   * provider nor `params` the builder reads and signs: `fromCbor`, `restore`, `resume` and the
   * objects they make work, and a call that needs parameters (`build`, `plan`, `chain`, a plan's
   * `add` and `replan`) throws MISSING_PARAMETER.
   */
  params?: Protocol;
  /**
   * Cost models by Plutus language number, V1 first, used instead of reading them from the
   * provider. With neither, a build that runs a Plutus script throws MISSING_PARAMETER.
   */
  costModels?: number[][];
  /** The governance deposits, which `Protocol` does not carry */
  deposits?: GovernanceDeposits;
  /** How every build chooses its inputs, unless its own options say: see `BuildOptions` */
  coinSelection?: CoinSelector | SelectInputs;
  /** How every build chooses its collateral, unless its own options say: see `BuildOptions` */
  collateralSelection?: CollateralSelector | SelectCollateral;
  /**
   * How every build divides its change, unless its own options say: see `BuildOptions`. Not asked
   * for the consolidation steps of a plan, nor with `sendAllTo`
   */
  changeSelection?: ChangeSelector | SelectChange;
  /**
   * The defaults of this builder's plans. The deadlines (`ttlMs`, `expiryMarginMs`,
   * `confirmations`) are copied into a plan when it is made, where its own options do not
   * give them, and never read again. `pollMs` (above 0; 5 000 when not given) is the pause
   * between two looks at the chain while a call waits, where the call gives none; `resendMs`
   * (at least `pollMs`; 120 000 when not given) how often the same bytes go again while a
   * plan is sent. Neither is written into a plan. Checked by the constructor.
   */
  planDefaults?: PlanDeadlines & {
    /**
     * The pause between two looks at the chain while a call waits, where the call gives none, in
     * ms; above 0; 5 000 when not given
     */
    pollMs?: number;
    /**
     * How often the same bytes go again while a plan is sent, in ms; at least `pollMs`;
     * 120 000 when not given
     */
    resendMs?: number;
  };
  /**
   * Where the records of this builder's plans are kept, so that they survive the process:
   * every change of a plan is written before the call returns, the first record before the plan
   * is returned, a delivery before the bytes leave. With a store every plan needs an `id`, its
   * parts must be data (no redeemer or datum function), and `resume(id)` restores it. Builders
   * made by `add` keep the same store. An object with `load` and `save` functions; checked by
   * the constructor.
   */
  store?: TxPlanStore;
};

/** One entry of a parts list: a part, a nested list of parts, or a value that is skipped */
export type PartEntry =
  TxPart | false | null | undefined | readonly PartEntry[];

/**
 * Parts as `build` takes them: one part, or a list. Nested lists (fragments) are flattened and
 * `false`, `null`, `undefined` dropped, keeping the order of outputs, certificates and proposals.
 */
export type PartsInput = TxPart | readonly PartEntry[];

/** One step of a build, for diagnostics; the builder never logs by itself */
export type BuildEvent =
  /** The payer as read: its change address, how many UTxOs it has, how many may be selected */
  | { type: "payer"; changeAddress: string; utxos: number; selectable: number }
  /** The outputs looked up through the provider, as `txHash#index` */
  | { type: "fetched"; outRefs: string[] }
  /**
   * A balancing round that priced a transaction: its fee, its size in bytes, its selected inputs
   */
  | {
      type: "round";
      round: number;
      fee: bigint;
      size: number;
      selected: number;
    }
  /** An evaluation, with the execution units it gave each redeemer */
  | { type: "evaluated"; round: number; redeemers: readonly BuiltRedeemer[] }
  /**
   * A submitter answered with another hash than the transaction's; sent by a plan, never by a build
   */
  | {
      type: "warning";
      code: "HASH_MISMATCH";
      txHash: string;
      reportedHash: string;
    }
  /**
   * A look found in a block a step of a plan that was called dead: what the chain shows wins, and
   * the step is included; sent by a plan, never by a build
   */
  | {
      type: "warning";
      code: "DEAD_STEP_FOUND";
      step: string;
      txHash: string;
      was: "expired" | "orphaned";
    }
  /**
   * The provider's tip is ahead of the local clock by more than two minutes: that look expires no
   * step of a plan; sent by a plan, never by a build
   */
  | {
      type: "warning";
      code: "TIP_AHEAD_OF_CLOCK";
      slot: number;
      aheadMs: number;
    }
  /**
   * A plan put consolidation steps before a step that did not fit a transaction: how many this
   * call put in, and their fees in all; sent when a plan builds its steps, never by a build
   */
  | {
      type: "warning";
      code: "CONSOLIDATION_STEPS";
      steps: number;
      fee: bigint;
    }
  /**
   * A step of a plan made by `replan`, or added to one, shares no input with this transaction of
   * the plans before it, which is called dead and no look ever found in a block: that it never
   * lands rests on its end of validity and on the provider's search. A search that hid it, or a
   * switch of the network to a fork deeper than the margin and less deep than final where it
   * landed in time, makes the plan pay twice; sent by a plan, never by a build
   */
  | {
      type: "warning";
      code: "NO_SHARED_INPUT";
      step: string;
      txHash: string;
      /**
       * How many addresses the dead and used-up transactions of the call pay that were not read:
       * past the 16 a call reads of them, in the order of the line, and past the first 16 an entry
       * of a plan before keeps of those its transaction pays (an address so counted may be one a
       * payer's read covered); absent when none
       */
      unread?: number;
    };

/** Per-build options */
export type BuildOptions = {
  /**
   * Who pays and gets the change; a build without one is MISSING_PAYER. UTxOs that scripts lock pay
   * as well when a snapshot gives them as the parts that spend them
   */
  payer?: Payer;
  /**
   * Which of the payer's UTxOs may be selected, asked about each for payment, and for collateral
   * when the transaction may put some up: `true`, `false`, or `"last"` for one to take only when
   * the transaction cannot be made without it. UTxOs the parts read (reference inputs, reference
   * scripts) are never selected; one that a script locks is, for payment alone, when the payer
   * gives the part that spends it.
   */
  canSelect?: CanSelect;
  /**
   * Chooses the inputs in place of the built-in selection (each token from its largest holders,
   * then lovelace): a function, or a strategy with a name. In place of the builder's own
   * `coinSelection`; `null`: the built-in selection
   */
  coinSelection?: CoinSelector | SelectInputs | null;
  /**
   * Chooses the collateral of a transaction that runs a Plutus script, or what `collateral` parts
   * leave to add: a function, or a strategy with a name. In place of the builder's own
   * `collateralSelection`; `null`: the built-in rule, the smallest UTxO without tokens that covers
   * it and leaves a return worth making, one whose key signs anyway first
   */
  collateralSelection?: CollateralSelector | SelectCollateral | null;
  /**
   * Divides the change: what to add to outputs of the parts, what outputs to make of it, and
   * where the rest goes. A function, or a strategy with a name. In place of the builder's own
   * `changeSelection`; `null`: the built-in rule, all of the change into the output with
   * `change: true`, else to the payer's change address. Not with `sendAllTo`
   */
  changeSelection?: ChangeSelector | SelectChange | null;
  /**
   * Spend every selectable UTxO of the payer, those `canSelect` answers `"last"` for among them,
   * and send all that is left over the outputs, deposits and fee to this address, in several
   * outputs when its tokens exceed `maxValSize`. Not with an output that has `change: true`; the
   * builder's own `changeSelection` is not asked
   */
  sendAllTo?: string;
  /**
   * A fee that goes into the body as given; FEE_TOO_LOW `{ fee, minFee }` when the final
   * transaction's minimum fee is higher
   */
  fee?: bigint;
  /** Operator key hashes of pools already registered (registering again is an update) */
  registeredPools?: readonly string[];
  /**
   * Key witnesses expected beyond those the parts call for. The transaction `build()` returns
   * keeps that many witnesses of keys it does not ask for, the first given
   */
  extraKeyWitnesses?: number;
  /**
   * `true`, the default: when the collateral inputs given by `collateral` parts do not cover the
   * collateral, the builder adds inputs from the payer's UTxOs, as it chooses collateral when
   * none is given. `false`: the given inputs are used as they are, and collateral they do not
   * cover is INSUFFICIENT_COLLATERAL. Without a `collateral` part the builder chooses all of it
   * either way
   */
  topUpCollateral?: boolean;
  /**
   * `true`, the default: the transaction states its total collateral and returns what is left of
   * the collateral inputs. `false`: it carries collateral inputs only, neither a collateral
   * return nor a total collateral, so all of their lovelace is at stake if a script fails; they
   * must hold lovelace only then. The builder puts up the least it can: it minimises the
   * lovelace at stake plus, for each input after the first, the fee of one more input with its
   * key witness, so it takes one input unless more inputs spare more than they cost; the search
   * is exact for one, two and three inputs, pairs and triples sought among the 64 largest UTxOs
   * below what is missing; ties go to fewer inputs, then to the smaller out refs. UTxOs holding a
   * reference script come only when the others do not cover
   */
  collateralReturn?: boolean;
  /**
   * Transactions built before this one and not yet seen by the provider: their inputs are not
   * selected again, their change is selectable, and all their outputs can be spent or read by
   * out ref without a lookup. Each is read from its own bytes, its `tx`: what it spends and the
   * outputs it makes are those of the bytes, never those the object states (an object restored
   * from a JSON another party wrote can state anything); of the object only the change marks are
   * taken, by position. A transaction is read up to the `maxTxSize` of the `params` the builder
   * was given, else up to 65 536 bytes; a larger one is INVALID_OPTION (`after`) before any is
   * read. An object whose bytes are not read, or that lists another number of outputs than they
   * hold, is INVALID_OPTION (`after`). Only change becomes selectable, never
   * an output paid to another: of their change, only the outputs at this build's change address
   * are selected. A part of the transaction that names an output they spend is refused with
   * UTXO_NOT_FOUND; one in the payer's `utxos` that reads its script from such an output is left
   * out. Their collateral inputs stay selectable, since a valid transaction does not spend them.
   * The build keeps nothing of them: a transaction not given here is not known to it. A plan given
   * here stands for its steps that are in a block, or may still land: the inputs they spend are not
   * selected, their change at this build's change address is selectable, and their outputs can be
   * named by out ref. A final step stands for its inputs alone: what it spent is never selected,
   * also from a read that still lists it, and what it left is taken from the payer's read. A step
   * that will not land stands for nothing. Their outputs and `knownUtxos`, not the payer's UTxOs,
   * are what an evaluator without `acceptsKnownUtxos` is handed.
   */
  after?: BuiltTxData | TxPlan | readonly (BuiltTxData | TxPlan)[];
  /**
   * Outputs the parts may name by out ref that the provider may not know yet; never selected.
   * Being listed here makes no UTxO selectable and takes none out of selection: one the payer
   * also holds is still selected. Only the entries for the out refs the parts name are read and
   * used as given; another is passed over, its out ref alone read. They reach every evaluator
   * with the transaction, as the outputs of `after` do, an out ref the build selects from the
   * payer as the payer lists it; the payer's UTxOs reach only one that sets `acceptsKnownUtxos`.
   * Each may be in any form the builder takes a UTxO in; two that name one output must hold the
   * same, and two texts of CBOR for one output be one text (INVALID_OPTION).
   */
  knownUtxos?: readonly UtxoInput[];
  /**
   * Aborts the build with ABORTED: a wallet read, a lookup, the collateral call or an evaluation
   * that is pending is no longer waited for
   */
  signal?: AbortSignal;
  /**
   * Receives the steps of the build, for diagnostics; whatever it throws or rejects with is ignored
   */
  trace?: (event: BuildEvent) => void;
};

/** The options of `fromCbor` that read the UTxOs of the transaction's inputs: a `BuiltTx` */
export type FromCborOptions = {
  /**
   * UTxOs the transaction spends, reads or puts up as collateral, used as given and not looked
   * up: the outputs of a transaction the provider has not seen yet, spent outputs a provider
   * does not list, or all of them on a builder without a provider. Each in any form the builder
   * takes a UTxO in. Only the entries for the out refs the body names are read, the others
   * passed over with their out ref alone read; two that name one output must hold the same, and
   * two texts of CBOR for one output be one text. They must be the caller's own data, never
   * taken from the party that made the transaction: the object's view of the inputs, and of who
   * must sign, is only as true as these UTxOs, and a wallet signs its own inputs whatever the
   * object shows. The same holds for the provider: the view is only as true as its answers
   */
  knownUtxos?: readonly UtxoInput[];
  /**
   * `false` or left out: the transaction is read with the UTxOs of its inputs, and `fromCbor`
   * returns a `BuiltTx`. `true` is `FromCborBlindOptions`
   */
  blind?: false;
};

/** The options of `fromCbor` that read the transaction from its bytes alone: a `BlindTx` */
export type FromCborBlindOptions = {
  /**
   * `true`: the transaction is read from its bytes alone, within the bounds and refusals of
   * `fromCbor`, no provider asked and no UTxO read, and `fromCbor` returns a `BlindTx`, which
   * signs without showing what the inputs hold or who must sign. It takes no `knownUtxos`
   */
  blind: true;
};

/**
 * What the old builder's calls declared about outputs a build has no data for. Not a build
 * option: only `MeshTxBuilder` passes it, under `DECLARED_OUTPUTS`, which the package does not
 * export.
 */
export type DeclaredOutputs = {
  /**
   * Out refs (`txHash#index`) not looked up: the reference inputs and scripts naming them stay as
   * given
   */
  readonly unread: ReadonlySet<string>;
  /**
   * Reference-script sizes declared for out refs whose UTxO the build does not know, for the fee
   */
  readonly scriptSizes: ReadonlyMap<string, number>;
};

/** The key `DeclaredOutputs` travels under in the options of a build */
export const DECLARED_OUTPUTS: unique symbol = Symbol("declared outputs");

/**
 * The out refs, as `txHash#index`, of the inputs among the parts that a plan put there and the
 * application did not name: the change of the step before, which a step spends to stand on it, and
 * an input that keeps a replaced step from being paid twice. They are the payer's, as what
 * selection takes is. A key of the options that only a plan passes, and the package does not export
 */
export const PAYER_INPUTS: unique symbol = Symbol("payer inputs");

/**
 * The key a plan gives `fromCbor` the UTxOs of its own transactions under, read already from
 * their bytes, beside the `knownUtxos` of the call: not an option of `fromCbor`, and not
 * enumerable, which the options refuse. The package does not export it
 */
export const PLAN_UTXOS: unique symbol = Symbol("plan's own UTxOs");

/** The options of `fromCbor` with the UTxOs of a plan's own transactions */
export type PlanOwnUtxos = { readonly [PLAN_UTXOS]?: readonly Utxo[] };

/** Every part kind, once: the compiler checks the list against `TxPart` */
const PART_KINDS: ReadonlySet<string> = new Set(
  Object.keys({
    spend: true,
    referenceInput: true,
    collateral: true,
    collateralReturn: true,
    output: true,
    mint: true,
    withdrawal: true,
    guard: true,
    validity: true,
    metadata: true,
    auxiliaryScript: true,
    donation: true,
    treasuryValue: true,
    networkId: true,
    certificate: true,
    vote: true,
    proposal: true,
  } satisfies Record<TxPart["kind"], true>),
);

/** Whether a value is the name of a part kind */
export const isPartKind = (value: unknown): boolean =>
  typeof value === "string" && PART_KINDS.has(value);

const isPart = (value: unknown): value is TxPart =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  PART_KINDS.has((value as { kind?: unknown }).kind as string);

/**
 * The members a part of each kind always has, as the part builders make it. A part put
 * together by hand is held as it is, but one without them cannot be read
 */
const PART_MEMBERS: Readonly<Record<TxPart["kind"], readonly string[]>> = {
  spend: ["input", "witness"],
  referenceInput: ["input"],
  collateral: ["input"],
  collateralReturn: ["address"],
  output: ["output"],
  mint: ["policyId", "assets", "witness"],
  withdrawal: ["witness"],
  guard: ["credential", "witness"],
  validity: [],
  metadata: ["metadataLabel", "value"],
  auxiliaryScript: ["script"],
  donation: ["amount"],
  treasuryValue: ["amount"],
  networkId: ["networkId"],
  certificate: ["certificate", "witness"],
  vote: ["voter", "votes", "witness"],
  proposal: ["proposal", "witness"],
};

/** The first member a part lacks of those its kind always has */
const missingMember = (part: TxPart): string | undefined =>
  PART_MEMBERS[part.kind].find((member) => {
    const value = (part as unknown as Record<string, unknown>)[member];
    return value === undefined || value === null;
  });

const PARTS_ALLOWED =
  "a part, or a list of parts, nested lists, false, null and undefined";

/** Refused parts; `details.value` holds a text, an object or a list by its JavaScript type */
const invalidParts = (entry: unknown, reason: string) =>
  new TxBuildError("INVALID_OPTION", `invalid parts: ${reason}`, {
    details: {
      option: "parts",
      value: heldValue(entry),
      allowed: PARTS_ALLOWED,
    },
  });

/** The members a part linked to an earlier step has beside kind, label and link, by its kind */
const LINKED_MEMBERS: Readonly<
  Partial<Record<TxPart["kind"], readonly string[]>>
> = { spend: ["witness"], referenceInput: [], collateral: [] };

/**
 * Refuses a part linked to an earlier step that the part builders could not have made: a kind
 * that takes no link, a member such a part does not have or lacks, and a link that is not
 * `{ step, output }`, or `{ step, change: true }` in a spend by key. A hand-made object and a
 * part read from JSON are read as strictly as the record reads a linked part
 * @throws TxBuildError INVALID_OPTION (`parts`) for the kind and the members; TxPartError
 *   INVALID_OUT_REF for the link, as the part builders give it
 */
const checkLinked = (part: TxPart & { link: unknown }) => {
  const members = LINKED_MEMBERS[part.kind];
  if (members === undefined)
    throw invalidParts(
      part,
      `a part of kind ${part.kind} linked to an earlier step: only spend, referenceInput and collateral take a link; give parts made by the part builders`,
    );
  const record = part as unknown as Record<string, unknown>;
  const allowed = ["kind", "label", "link", ...members];
  const extra = Object.keys(record).find((key) => !allowed.includes(key));
  const missing = members.find(
    (member) => record[member] === undefined || record[member] === null,
  );
  if (extra !== undefined || missing !== undefined)
    throw invalidParts(
      part,
      `a part of kind ${part.kind} linked to an earlier step ${extra !== undefined ? `with the member ${extra}` : `without ${missing}`}; give parts made by the part builders`,
    );
  const ctx = {
    part: part.kind,
    ...(typeof part.label === "string" && { label: part.label }),
  };
  const { link } = part;
  if (typeof link !== "object" || link === null || Array.isArray(link))
    fail(
      ctx,
      "INVALID_OUT_REF",
      `expected a link { step, output } to an output of an earlier step; got ${describe(link)}`,
    );
  const witness = record.witness as { type?: unknown } | undefined;
  toStepLink(
    ctx,
    link as Record<string, unknown>,
    part.kind === "spend" && witness?.type === "key",
  );
};

/** Refuses a part without a member its kind always has */
const checkMembers = (part: TxPart, links = false) => {
  // A part linked to an earlier step holds `link` in place of `input`: a plan reads it
  // strictly, and refuseLinked refuses it anywhere else
  if ("link" in part) {
    if (links) checkLinked(part as TxPart & { link: unknown });
    return;
  }
  const member = missingMember(part);
  if (member !== undefined)
    throw invalidParts(
      part,
      `a part of kind ${part.kind} without ${member}; give parts made by the part builders`,
    );
};

/** The parts, when none is linked to an earlier step: only a plan fills such a part in */
const refuseLinked = (parts: TxPart[]): TxPart[] => {
  const linked = incomplete(parts.filter((part) => "link" in part));
  if (linked.length > 0) throw unresolvedError(linked);
  return parts;
};

/**
 * The parts of a `PartsInput`, in order: nested lists flattened depth first, `false`, `null` and
 * `undefined` dropped
 * @param options.links Parts linked to an earlier step are kept, for a plan that fills them in,
 *   each read as strictly as a record reads it
 * @throws TxBuildError INVALID_OPTION for an entry that is none of these, and for a part that
 *   lacks a member its kind always has; UNRESOLVED (the gap `link`) for parts linked to an
 *   earlier step of a plan, unless `links` is set; with `links`, INVALID_OPTION for a linked
 *   part the part builders could not have made
 * @throws TxPartError INVALID_OUT_REF, with `links`, for a link that is not `{ step, output }`,
 *   or `{ step, change: true }` in a spend by key
 */
export const flattenParts = (
  input: unknown,
  options?: { links?: boolean },
): TxPart[] => {
  const linked = (parts: TxPart[]) =>
    options?.links === true ? parts : refuseLinked(parts);
  if (!Array.isArray(input)) {
    if (isPart(input)) {
      checkMembers(input, options?.links === true);
      return linked([input]);
    }
    throw invalidParts(
      input,
      `expected ${PARTS_ALLOWED}; got ${describe(input)}`,
    );
  }
  const parts: TxPart[] = [];
  const open = new Set<unknown>();
  const visit = (entry: unknown) => {
    if (entry === false || entry === null || entry === undefined) return;
    if (Array.isArray(entry)) {
      if (open.has(entry)) throw invalidParts(entry, "a list holds itself");
      open.add(entry);
      for (const nested of entry) visit(nested);
      open.delete(entry);
      return;
    }
    if (!isPart(entry))
      throw invalidParts(
        entry,
        `an entry is neither a part nor a list: ${describe(entry)}; give parts made by the part builders`,
      );
    checkMembers(entry, options?.links === true);
    parts.push(entry);
  };
  visit(input);
  return linked(parts);
};

/** The parts of a builder made by the constructor: none */
const EMPTY_PARTS: readonly TxPart[] = Object.freeze([]);

/**
 * A value given by mistake, as a message tells it: a text by its shape, as it may be a key given
 * by mistake
 */
const describe = (value: unknown): string => {
  if (typeof value === "string") return textShape(value);
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "object" && value !== null)
    return Array.isArray(value) ? "a list" : "an object";
  return String(value);
};

/**
 * An option of a call that is refused; `details.value` holds a text, an object or a list by its
 * JavaScript type, never the value
 */
const invalidOption = (
  option: string,
  value: unknown,
  allowed: string,
  cause?: unknown,
) =>
  new TxBuildError(
    "INVALID_OPTION",
    `invalid ${option}: expected ${allowed}; got ${describe(value)}`,
    {
      details: { option, value: heldValue(value), allowed },
      ...(cause !== undefined && { cause }),
    },
  );

/**
 * An option given as a payment address that is not one. A key may be given there by mistake, so
 * the message tells the shape of what was given and `details.value` its JavaScript type, never
 * the value, and the parser's error is not the `cause`
 */
const unreadableAddress = (option: string, value: unknown, allowed: string) =>
  new TxBuildError(
    "INVALID_OPTION",
    `invalid ${option}: expected ${allowed}; got ${givenShape(value)}${typeof value === "string" ? " that is not a payment address" : ""}`,
    { details: { option, value: kindOf(value), allowed } },
  );

/** A serializer that failed on a prototype, or answered with something that is no transaction */
const unsupportedSerializer = (reason: string, cause?: unknown) =>
  new TxBuildError(
    "UNSUPPORTED_SERIALIZER",
    `the serializer cannot serialize a TransactionPrototype: ${reason}`,
    cause === undefined ? undefined : { cause },
  );

const SEND_ALL_TO_ALLOWED = "a payment address, in bech32 or hex";
const PARAMS_ALLOWED = "a whole Protocol";
const AFTER_ALLOWED =
  "a transaction built by TxBuilder.build, fromCbor or restore (its tx and outputs), a plan, or a list of them";

/** What a transaction withdraws: lovelace by reward address, in bech32 */
type Withdrawals = Readonly<Record<string, string>>;

/**
 * A transaction of `after` as the build reads it: what it spends, its outputs, its change marked,
 * what it withdraws
 */
type AfterTx = ChainedTx & {
  txHash: string;
  outputs: BuiltOutput[];
  withdrawals: Withdrawals;
  /** What it spends and reads, whole where that is known: of a step of a plan alone */
  read: readonly Pick<Utxo, "script">[];
};

/**
 * What a transaction withdraws. An entry of `after` that was read from its bytes, and one that
 * stands for a final step, states it; a built transaction has it in its prototype
 */
export const withdrawalsOf = (tx: BuiltTxData): Withdrawals =>
  (tx as { withdrawals?: Withdrawals }).withdrawals ??
  tx.prototype.body.withdrawals ??
  {};

/** An entry of a list option that is not of its type, with why */
const invalidEntry = (
  option: string,
  entry: unknown,
  allowed: string,
  reason: string,
  cause?: unknown,
) =>
  new TxBuildError("INVALID_OPTION", `invalid ${option}: ${reason}`, {
    details: { option, value: entry, allowed },
    ...(cause !== undefined && { cause }),
  });

/** The JavaScript type of a value, which an error about `after` names in place of the value */
const kindOf = (value: unknown) => (value === null ? "null" : typeof value);

/**
 * The entries of `after` whose data is the library's own: those a plan makes for its own steps
 * and for the steps of a plan given in `after` (the entry of a final step holds its inputs alone,
 * on purpose), and those read from their bytes at the door. They are taken as they state, and
 * never read again
 */
const OWN_ENTRIES = new WeakSet<object>();

/**
 * Marks an entry of `after` as the library's own data: a plan's entry for one of its steps, or
 * an entry already read from its bytes
 */
export const ownAfterEntry = <T extends object>(entry: T): T => {
  OWN_ENTRIES.add(entry);
  return entry;
};

/**
 * The largest transaction of `after` read when the builder was not given protocol parameters, in
 * bytes: 65 536, four times the maximum transaction size of mainnet, preprod and preview. A
 * builder given parameters reads up to their `maxTxSize`. The time of reading a transaction's
 * outputs grows faster than its size: one of this size is read in about a fifth of a second, one
 * of a megabyte in seconds, all in one synchronous run
 */
export const MAX_AFTER_BYTES = 65_536;

/**
 * The largest transaction of `after` a builder with these parameters reads, in bytes: their
 * `maxTxSize` in any form the builder takes it, else `MAX_AFTER_BYTES`
 */
export const afterBound = (params?: { maxTxSize?: unknown }): number =>
  maxTxBytesOf(params, MAX_AFTER_BYTES);

/**
 * What a transaction's own bytes say of what it spends and makes: the hash of its body, the out
 * refs of its inputs in body order, what it withdraws, and its outputs as the UTxOs they
 * become, read as `fromCbor` reads the outputs of a body after the same walk, with its bounds on
 * nesting and work, and on size up to `maxBytes`: a transaction of `after` is the application's
 * own, and may be larger than the default maximum where the network allows it. Undefined for a
 * value no transaction is read from. It makes no request
 */
export const readTxBytes = (
  tx: unknown,
  maxBytes: number,
):
  | {
      readonly txHash: string;
      readonly inputs: { txHash: string; outputIndex: number }[];
      readonly outputs: Utxo[];
      readonly withdrawals: Withdrawals;
    }
  | undefined => {
  if (typeof tx !== "string") return undefined;
  try {
    const text = tx.toLowerCase();
    scanTransaction(text, maxBytes);
    const { txId, body } = readTransaction(text);
    return {
      txHash: txId.toLowerCase(),
      inputs: body
        .inputs()
        .values()
        .map((input) => ({
          txHash: input.transactionId().toLowerCase(),
          outputIndex: Number(input.index()),
        })),
      outputs: body.outputs().map((output, i) => outputAsUtxo(txId, i, output)),
      withdrawals: Object.fromEntries(
        Array.from(body.withdrawals() ?? [], ([address, amount]) => [
          address,
          amount.toString(),
        ]),
      ),
    };
  } catch {
    return undefined;
  }
};

/**
 * Refuses a transaction of `after` larger than `maxBytes`, and a `BlindTx`, before any of them is
 * read. The library's own entries are not read again, and not bound
 * @throws TxBuildError INVALID_OPTION (`after`) for a transaction larger than `maxBytes`, and for
 *   a `BlindTx`, which shows nothing of what its inputs hold
 */
export const checkAfterSize = (after: unknown, maxBytes: number): void => {
  if (typeof after !== "object" || after === null) return;
  const given: unknown[] = Array.isArray(after) ? after : [after];
  given.forEach((entry, i) => {
    if (typeof entry !== "object" || entry === null) return;
    if (entry instanceof TxPlan || OWN_ENTRIES.has(entry)) return;
    const where = Array.isArray(after) ? `entry ${i}` : "the transaction";
    if (entry instanceof BlindTx)
      throw invalidEntry(
        "after",
        kindOf(entry),
        AFTER_ALLOWED,
        `${where} is a BlindTx, read from its bytes alone, which after does not take: read the transaction with fromCbor and knownUtxos`,
      );
    const tx = (entry as { tx?: unknown }).tx;
    if (typeof tx !== "string" || tx.length <= 2 * maxBytes) return;
    throw invalidEntry(
      "after",
      kindOf(entry),
      AFTER_ALLOWED,
      `${where} is more than the ${maxBytes} bytes this library reads of a transaction of after: a builder given params reads up to their maxTxSize, else ${MAX_AFTER_BYTES}`,
    );
  });
};

/**
 * The transactions of `after` at the door, before anything is built on them. A plan stands for
 * its steps that are in a block and not final, or may still land. An entry that is the
 * library's own data is taken as it is. Any other is read from its own bytes, its `tx`: the out
 * refs it spends and the outputs it makes are those of the bytes, never those the object states,
 * which may come from a JSON another party wrote; of the object only the change marks are taken,
 * by position, since bytes cannot say them (selection takes only such an output at the payer's
 * own change address). Its labels are not taken: no build reads a label of `after`. The entry
 * read is marked as the library's own. A transaction larger than `maxBytes` (`afterBound` of the
 * builder's parameters) is refused before any entry is read. An error names the type of what was
 * given, never its value
 * @throws TxBuildError INVALID_OPTION (`after`) for a value that is no transaction, no plan and
 *   no list of them, a transaction larger than `maxBytes`, a transaction whose bytes this library
 *   does not read, and an object that lists another number of outputs than its bytes hold
 */
export const readAfter = (after: unknown, maxBytes: number): BuiltTxData[] => {
  if (after === undefined) return [];
  if (typeof after !== "object" || after === null)
    throw invalidEntry(
      "after",
      kindOf(after),
      AFTER_ALLOWED,
      `expected ${AFTER_ALLOWED}; got ${kindOf(after)}`,
    );
  const given: unknown[] = Array.isArray(after) ? after : [after];
  // A plan stands for its steps that are in a block and not final, or may still land
  const entries = given.flatMap((entry, i) =>
    entry instanceof TxPlan
      ? standingSteps(entry).map((step) => ({ entry: step as unknown, i }))
      : [{ entry, i }],
  );
  // The size first, for every entry: the time of reading a transaction grows faster than its size
  checkAfterSize(after, maxBytes);
  return entries.map(({ entry, i }) => {
    const where = Array.isArray(after) ? `entry ${i}` : "the transaction";
    const tx = entry as Record<string, unknown> | null;
    const notBuilt = () =>
      invalidEntry(
        "after",
        kindOf(entry),
        AFTER_ALLOWED,
        `${where} is not a built transaction: expected ${AFTER_ALLOWED}; got ${kindOf(entry)}`,
      );
    if (typeof tx !== "object" || tx === null) throw notBuilt();
    if (OWN_ENTRIES.has(tx)) {
      if (
        typeof tx.txHash !== "string" ||
        !Array.isArray(tx.inputs) ||
        !Array.isArray(tx.outputs) ||
        !Array.isArray(tx.change)
      )
        throw notBuilt();
      return tx as unknown as BuiltTxData;
    }
    if (!Array.isArray(tx.outputs)) throw notBuilt();
    const read = readTxBytes(tx.tx, maxBytes);
    if (read === undefined)
      throw invalidEntry(
        "after",
        kindOf(entry),
        AFTER_ALLOWED,
        `${where} holds no transaction this library reads in its tx: a transaction of after is read from its own bytes`,
      );
    const stated = tx.outputs as unknown[];
    if (stated.length !== read.outputs.length)
      throw invalidEntry(
        "after",
        kindOf(entry),
        AFTER_ALLOWED,
        `${where} lists ${stated.length} output(s), and its transaction has ${read.outputs.length}: give the object as it was made`,
      );
    const outputs = read.outputs.map((output, k): BuiltOutput => {
      const mark = stated[k];
      return typeof mark === "object" &&
        mark !== null &&
        (mark as { change?: unknown }).change === true
        ? { ...output, change: true as const }
        : output;
    });
    return ownAfterEntry({
      tx: tx.tx as string,
      txHash: read.txHash,
      inputs: read.inputs,
      outputs,
      change: outputs.filter((output) => output.change === true),
      withdrawals: read.withdrawals,
    }) as unknown as BuiltTxData;
  });
};

/**
 * The transactions of `after` as a build reads them (`readAfter`), copied: UTxOs in normal form,
 * with their own members only, transaction hashes in lower case, change outputs marked
 * @throws TxBuildError INVALID_OPTION (`after`) as `readAfter`, and for an entry that holds an
 *   output that is not a UTxO
 */
const toAfter = (after: unknown, maxBytes: number): AfterTx[] =>
  readAfter(after, maxBytes).map((tx, i) => {
    try {
      return {
        txHash: tx.txHash.toLowerCase(),
        inputs: tx.inputs.map(({ txHash, outputIndex }) => ({
          txHash: txHash.toLowerCase(),
          outputIndex,
        })),
        outputs: (tx.outputs as unknown[]).map((output): BuiltOutput => ({
          ...readUtxo(output),
          ...((output as BuiltOutput).change === true && {
            change: true as const,
          }),
        })),
        withdrawals: withdrawalsOf(tx),
        read: [...tx.inputs, ...(tx.referenceInputs ?? [])],
      };
    } catch (error) {
      throw invalidEntry(
        "after",
        "object",
        AFTER_ALLOWED,
        `${Array.isArray(after) ? `entry ${i}` : "the transaction"} holds an output that is not a UTxO: ${errorText(error)}`,
        error,
      );
    }
  });

/** An abort signal by its shape, whatever made it */
const isAbortSignal = (value: unknown): value is AbortSignal =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { aborted?: unknown }).aborted === "boolean" &&
  typeof (value as { addEventListener?: unknown }).addEventListener ===
    "function";

/**
 * Sends events to a `trace` callback. What it returns is not waited for, and what it throws or
 * rejects with is dropped: the build goes on as it would without it.
 */
const tracer =
  (trace: ((event: BuildEvent) => void) | undefined) => (event: BuildEvent) => {
    if (!trace) return;
    try {
      const answer: unknown = trace(event);
      if (
        typeof answer === "object" &&
        answer !== null &&
        typeof (answer as PromiseLike<unknown>).then === "function"
      )
        (answer as PromiseLike<unknown>).then(undefined, () => undefined);
    } catch {
      // Diagnostics never change a build
    }
  };

/**
 * The bytes collateral adds to a transaction at most, beyond what it has without: for each
 * input the ledger allows, the input and a key witness; and the fields of the return and the
 * total
 */
const collateralBytes = (params: Protocol) =>
  COLLATERAL_INPUT_BYTES * params.maxCollateralInputs + 100;

/** A coin as CIP-30 takes an amount: the CBOR of an unsigned integer, in hex */
const coinCbor = (lovelace: bigint) => {
  const writer = new CborWriter();
  writer.writeInt(lovelace);
  return writer.encodeAsHex();
};

/** How a build chooses its inputs and divides its change */
type Strategies = Pick<
  BuildOptions,
  "coinSelection" | "collateralSelection" | "changeSelection"
>;

/**
 * The functions of the strategies given as options, `null` and none alike
 * @throws TxBuildError INVALID_OPTION (`coinSelection`, `collateralSelection`, `changeSelection`)
 */
const strategiesOf = (options: Strategies) => ({
  selectInputs: strategyOf<SelectInputs>(
    "coinSelection",
    "selectInputs",
    options.coinSelection ?? undefined,
  ),
  selectCollateral: strategyOf<SelectCollateral>(
    "collateralSelection",
    "selectCollateral",
    options.collateralSelection ?? undefined,
  ),
  selectChange: strategyOf<SelectChange>(
    "changeSelection",
    "selectChange",
    options.changeSelection ?? undefined,
  ),
});

/**
 * Checks the type of every option of a build but `payer`, converts `sendAllTo` to bech32
 * (base58 for Byron), and copies the transactions of `after` and the UTxOs of `knownUtxos` for
 * the out refs `named`, each other entry passed over
 * @throws TxBuildError INVALID_OPTION naming the first option that is not of its type
 */
const checkBuildOptions = (
  options: BuildOptions,
  strategies: Strategies,
  maxAfterBytes: number,
  named: ReadonlySet<string>,
  placed?: (placed: PlacedUtxos) => void,
): {
  sendAllTo?: string;
  after: AfterTx[];
  knownUtxos: Utxo[];
  selectInputs?: SelectInputs;
  selectCollateral?: SelectCollateral;
  selectChange?: SelectChange;
} => {
  const { canSelect, sendAllTo, signal, trace } = options;
  const { fee, registeredPools, extraKeyWitnesses } = options;
  if (canSelect !== undefined && typeof canSelect !== "function")
    throw invalidOption(
      "canSelect",
      canSelect,
      "a function telling whether a UTxO may be selected",
    );
  const { selectInputs, selectCollateral, selectChange } =
    strategiesOf(strategies);
  if (sendAllTo !== undefined && selectChange)
    throw invalidOption(
      "changeSelection",
      strategies.changeSelection,
      "none beside sendAllTo, which sends all that is left to one address",
    );
  if (trace !== undefined && typeof trace !== "function")
    throw invalidOption("trace", trace, "a function taking build events");
  if (signal !== undefined && !isAbortSignal(signal))
    throw invalidOption("signal", signal, "an AbortSignal");
  if (fee !== undefined && !(typeof fee === "bigint" && fee >= 0n))
    throw invalidOption("fee", fee, "a bigint of lovelace, 0 or more");
  if (
    registeredPools !== undefined &&
    !(
      Array.isArray(registeredPools) &&
      registeredPools.every((pool) => typeof pool === "string")
    )
  )
    throw invalidOption(
      "registeredPools",
      registeredPools,
      "a list of pool operator key hashes, as strings",
    );
  if (
    extraKeyWitnesses !== undefined &&
    !(Number.isInteger(extraKeyWitnesses) && extraKeyWitnesses >= 0)
  )
    throw invalidOption(
      "extraKeyWitnesses",
      extraKeyWitnesses,
      "a whole number, 0 or more",
    );
  if (
    options.topUpCollateral !== undefined &&
    typeof options.topUpCollateral !== "boolean"
  )
    throw invalidOption(
      "topUpCollateral",
      options.topUpCollateral,
      "a boolean",
    );
  if (
    options.collateralReturn !== undefined &&
    typeof options.collateralReturn !== "boolean"
  )
    throw invalidOption(
      "collateralReturn",
      options.collateralReturn,
      "a boolean",
    );
  const after = toAfter(options.after, maxAfterBytes);
  const knownUtxos = toKnownUtxos(options.knownUtxos, {
    named,
    ...(placed && { placed }),
  });
  const read = {
    after,
    knownUtxos,
    ...(selectInputs && { selectInputs }),
    ...(selectCollateral && { selectCollateral }),
    ...(selectChange && { selectChange }),
  };
  if (sendAllTo === undefined) return read;
  if (typeof sendAllTo !== "string")
    throw invalidOption("sendAllTo", sendAllTo, SEND_ALL_TO_ALLOWED);
  try {
    return { ...read, sendAllTo: toAddressText(sendAllTo) };
  } catch {
    throw unreadableAddress("sendAllTo", sendAllTo, SEND_ALL_TO_ALLOWED);
  }
};

/**
 * Refuses an output with `change: true` in a build with `sendAllTo`: each says where all that is
 * left goes
 * @throws TxBuildError INVALID_OPTION (`sendAllTo`)
 */
const refuseMarkedSweep = (parts: readonly TxPart[]) => {
  const marked = parts.find((part) => part.kind === "output" && part.change);
  if (marked === undefined) return;
  throw new TxBuildError(
    "INVALID_OPTION",
    "invalid sendAllTo: an output of the parts has change: true, and all that is left goes either there or to sendAllTo: drop one of them",
    {
      part: marked.kind,
      ...(marked.label !== undefined && { label: marked.label }),
      details: {
        option: "sendAllTo",
        value: "string",
        allowed: "none beside an output with change: true",
      },
    },
  );
};

/**
 * The strategies of a build: those of its options, else of the builder; `null` in the options is
 * the built-in one. The builder's own strategy for the change is not for a sweep, which has none
 */
export const selectionFor = (
  builder: Pick<TxBuilder, keyof Strategies>,
  options: BuildOptions | undefined,
): Strategies => {
  const own = options ?? {};
  const coinSelection =
    own.coinSelection === undefined ? builder.coinSelection : own.coinSelection;
  const collateralSelection =
    own.collateralSelection === undefined
      ? builder.collateralSelection
      : own.collateralSelection;
  const changeSelection =
    own.changeSelection === undefined && own.sendAllTo === undefined
      ? builder.changeSelection
      : own.changeSelection;
  return {
    // Anything else that is none is for the check of the options to refuse
    ...(coinSelection !== null &&
      coinSelection !== undefined && { coinSelection }),
    ...(collateralSelection !== null &&
      collateralSelection !== undefined && { collateralSelection }),
    ...(changeSelection !== null &&
      changeSelection !== undefined && { changeSelection }),
  };
};

/** A filter that keeps its answers: it is asked once in a build about each UTxO for each use */
const askedOnce = (canSelect: CanSelect): CanSelect => {
  const answers = {
    payment: new Map<string, boolean | "last">(),
    collateral: new Map<string, boolean | "last">(),
  };
  return (utxo, use) => {
    const key = utxoKey(utxo);
    let answer = answers[use].get(key);
    if (answer === undefined) {
      answer = answerOf(canSelect, utxo, use);
      answers[use].set(key, answer);
    }
    return answer;
  };
};

/**
 * Refuses a `collateralReturn` part in a build with `collateralReturn: false`: the part asks for
 * a return the option forbids
 * @throws TxBuildError INVALID_OPTION (`collateralReturn`), naming the part
 */
const refuseCollateralReturn = (parts: readonly TxPart[]): void => {
  const part = parts.find((p) => p.kind === "collateralReturn");
  if (!part) return;
  throw new TxBuildError(
    "INVALID_OPTION",
    "invalid collateralReturn: false leaves the collateral without a return, and a collateralReturn part asks for one; drop the part or the option",
    {
      part: part.kind,
      ...(part.label !== undefined && { label: part.label }),
      details: {
        option: "collateralReturn",
        value: false,
        allowed: "true or left out, with a collateralReturn part",
      },
    },
  );
};

/** A redeemer of a built transaction */
export type BuiltRedeemer = {
  tag: AssembledRedeemer["tag"];
  index: number;
  /** Execution units, as bigint like `BuiltTxData.exUnits` */
  exUnits: { mem: bigint; steps: bigint };
  /** The redeemer data, in CBOR hex, as the transaction carries it */
  data: string;
  /**
   * The part the redeemer belongs to; absent on a transaction made by `fromCbor`, which has no
   * parts
   */
  part?: AssembledRedeemer["part"];
  label?: string;
};

/** Something worth knowing that did not stop the build */
export type BuildWarning = {
  /**
   * - `VALID_FROM_FUTURE`: the slot of the transaction's lower bound starts after the current
   *   time of the local clock
   * - `COLLATERAL_FORFEITED`: the transaction puts up collateral and has no collateral return:
   *   all of the collateral is at stake. It comes with `collateralReturn: false`, when what is
   *   left of the collateral inputs is too small to be returned, and for a transaction made by
   *   `fromCbor` whose body has collateral inputs and no return
   * - `COLLATERAL_RETURN_ELSEWHERE`: a collateral input is held by another payment credential
   *   than the one the collateral return pays: if a script fails, every collateral input of
   *   such a holder leaves it, however small the total collateral the body states, and whoever
   *   submits the transaction can mark it as failing. The message names each holder that loses,
   *   by an address of its collateral inputs, with the lovelace it loses: those of its inputs,
   *   less what the return pays it. Only from `fromCbor`
   * - `FEE_ABOVE_MINIMUM`: the `fee` given is above the minimum fee of the transaction
   * - `NEVER_EXPIRES`: the transaction has no end of validity. Only on a step of a plan that was
   *   given built: the plan never calls such a step expired, and is not `stopped` while the step
   *   may still land. When the step was never sent and another transaction spends an input of
   *   it, the plan cannot tell, so it is never `stopped`: ask for a transaction with an end of
   *   validity, or let the plan build the step
   *
   * The list is open: later versions may add codes, so code that reads it keeps a default
   * branch.
   */
  code:
    | "VALID_FROM_FUTURE"
    | "COLLATERAL_FORFEITED"
    | "COLLATERAL_RETURN_ELSEWHERE"
    | "FEE_ABOVE_MINIMUM"
    | "NEVER_EXPIRES";
  message: string;
  /** The kind of the part it is about */
  part?: TxPart["kind"];
  /** The label of that part, when it has one */
  label?: string;
};

/** An output of a built transaction, as the UTxO it becomes, with the marks of its part */
export type BuiltOutput = Utxo & {
  /** The label of the output part it comes from */
  readonly label?: string;
  /**
   * Set on change outputs: those at the payer's change address that took change; on no output
   * of a transaction made by `fromCbor`
   */
  readonly change?: true;
};

/**
 * A transaction built and balanced, ready to sign. Plain data. `build()` returns it as a
 * `BuiltTx`; a step of a plan is this data with its place in the plan. `fromCbor()` returns the
 * same data of a transaction it did not build: read from its bytes and from the UTxOs of its
 * inputs.
 */
export type BuiltTxData = {
  /**
   * The unsigned transaction, in CBOR hex. From `fromCbor`, the transaction given without its
   * vkey and bootstrap witnesses, every other byte as given
   */
  tx: string;
  /** The hash of the body of `tx` */
  txHash: string;
  /**
   * The transaction as a value. Of a build, exactly what `tx` was serialized from. From
   * `fromCbor`, what `tx` reads as: serializing it again need not give the same bytes or the
   * same hash. It follows the transaction format of the current ledger era; code meant to
   * outlive an era reads the other members of `BuiltTxData`.
   */
  prototype: TransactionPrototype;
  fee: bigint;
  /** Total execution units of the transaction's redeemers */
  exUnits: { mem: bigint; steps: bigint };
  redeemers: BuiltRedeemer[];
  /** Every input spent, resolved, in the transaction's order */
  inputs: Utxo[];
  /** The inputs added to pay for the transaction; none from `fromCbor` */
  selectedInputs: Utxo[];
  /** The reference inputs, resolved, in the transaction's order */
  referenceInputs: Utxo[];
  /**
   * Every output as a UTxO of `txHash`, in body order, with its part's label. The collateral
   * return is not among them.
   */
  outputs: BuiltOutput[];
  /**
   * The change outputs, as UTxOs of `txHash`, in body order; each is also in `outputs`. A build
   * made before this transaction is seen by the provider passes it as `after`; when that build
   * has the same change address, it can then select this change. Empty from `fromCbor`: which
   * outputs of a transaction built elsewhere are change is not known.
   */
  change: BuiltOutput[];
  /**
   * The collateral, when the transaction runs Plutus scripts; of a transaction made by
   * `fromCbor`, whenever the body has collateral inputs, in the body's order. The inputs given
   * by `collateral` parts come first, in their order, then those the builder added to them or
   * chose. Built with `collateralReturn: false`, it has no `return`, and `total` is all the
   * lovelace of the inputs.
   */
  collateral?: TxCollateral;
  /** The keys that must sign, each with the roles it is needed in */
  signers: TxSigners;
  /**
   * The validity interval, with the bounds the transaction has: in slots, and the POSIX
   * milliseconds those slots start at on the builder's network
   */
  validity?: {
    invalidBefore?: number;
    invalidHereafter?: number;
    from?: number;
    until?: number;
  };
  /**
   * The network the transaction was built for; from `fromCbor`, the builder's network, which
   * the transaction was checked against
   */
  network: { name: string; networkId: 0 | 1 };
  /**
   * What is worth knowing about the transaction and did not stop the build; often empty. From
   * `fromCbor`, the codes that follow from the bytes and the UTxOs: VALID_FROM_FUTURE,
   * COLLATERAL_FORFEITED and COLLATERAL_RETURN_ELSEWHERE
   */
  warnings: BuildWarning[];
  /**
   * Every part of the transaction, resolved, the ones added by balancing included; empty on a
   * transaction made by `fromCbor`
   */
  parts: TxPart[];
};

/**
 * What the default evaluator of a builder without a provider looks UTxOs up through. It knows
 * none, so the evaluator's own error names an input the build did not hand it; the builder
 * hands it every UTxO it knows, and never reads through it.
 */
const NO_PROVIDER: IFetcher = (() => {
  const none = () => Promise.reject(new Error("the builder has no provider"));
  return {
    fetchUTxOs: async () => [],
    fetchAccountInfo: none,
    fetchAddressUTxOs: none,
    fetchAddressTxs: none,
    fetchAssetAddresses: none,
    fetchAssetMetadata: none,
    fetchBlockInfo: none,
    fetchCollectionAssets: none,
    fetchProtocolParameters: none,
    fetchCostModels: none,
    fetchTxInfo: none,
    fetchGovernanceProposal: none,
    get: none,
  };
})();

/** Calls a wallet method, its answer or its failure as a value, a synchronous throw included */
const attemptCall = async <T>(
  call: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> => {
  try {
    return { ok: true, value: await call() };
  } catch (error) {
    return { ok: false, error };
  }
};

/** Most evaluation rounds; the second one normally settles the execution units */
const MAX_EVALUATION_ROUNDS = 5;

/** Halved so many times, the placeholder units are none */
const NO_UNITS = 64;
/** How many times they are halved, try after try, once the fee of all of them is refused */
const PLACEHOLDER_HALVINGS: readonly number[] = [3, 6, 9];

const EVALUATOR_TAGS: Record<RedeemerTagType, AssembledRedeemer["tag"]> = {
  SPEND: "SPEND",
  MINT: "MINT",
  CERT: "CERT",
  REWARD: "REWARD",
  VOTE: "VOTE",
  PROPOSE: "VOTING_PROPOSAL",
};

/**
 * The script failures an evaluator reports, each joined to the part whose redeemer it ran, by
 * tag and index. A failure that points at no redeemer of the transaction is left out.
 */
const partFailures = (
  failures: readonly ScriptFailure[],
  redeemers: readonly AssembledRedeemer[],
): PartFailure[] =>
  failures.flatMap((failure) => {
    const redeemer = redeemers.find(
      (r) => r.tag === EVALUATOR_TAGS[failure.tag] && r.index === failure.index,
    );
    if (!redeemer) return [];
    return [
      {
        ...failure,
        part: redeemer.part.kind,
        ...(redeemer.label !== undefined && { label: redeemer.label }),
      },
    ];
  });

/**
 * What is wrong with an evaluator's answer, or undefined for a list of entries with an index of
 * 0 or more and a budget of whole `mem` and `steps`. Tags are not checked: an unknown tag matches
 * no redeemer, which is reported as such.
 */
const evaluationAnswerProblem = (answer: unknown): string | undefined => {
  if (!Array.isArray(answer))
    return `something that is not a list: ${answer === null ? "null" : typeof answer}`;
  for (const [i, entry] of (answer as unknown[]).entries()) {
    if (typeof entry !== "object" || entry === null)
      return `an entry ${i} that is not an object`;
    const { index, budget } = entry as { index?: unknown; budget?: unknown };
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)
      return `an entry ${i} with an invalid index ${String(index)}`;
    if (typeof budget !== "object" || budget === null)
      return `an entry ${i} without a budget`;
    const { mem, steps } = budget as { mem?: unknown; steps?: unknown };
    if (!isWholeNumber(mem) || !isWholeNumber(steps))
      return `an entry ${i} with an invalid budget: mem ${String(mem)}, steps ${String(steps)}`;
  }
  return undefined;
};

const toBudget = (units: ExUnitsPrototype): Budget => ({
  mem: Number(units.mem),
  steps: Number(units.steps),
});

/** Plutus data in CBOR hex, encoded as the serializer encodes it */
const dataCbor = (data: Readonly<PlutusDataVariant>): string =>
  data.type === "CBOR"
    ? data.hex
    : plutusDataVariantToCardano(data).toCbor().toString();

/**
 * The parts of an assembled transaction whose redeemer is a function, each with a frozen copy
 * that holds the data the function returned in that assembly: what a result reports in their
 * place, so that it stays plain data
 */
const computedParts = (assembled: AssembledTx): Map<TxPart, TxPart> => {
  // The witness set holds the redeemers in the same order
  const data = assembled.prototype.witness_set.redeemers ?? [];
  const computed = new Map<TxPart, TxPart>();
  assembled.redeemers.forEach((r, i) => {
    const { witness } = r.part as RedeemerPart & { witness: PlutusWitness };
    if (witness.redeemer.data.type !== "deferred") return;
    computed.set(
      r.part,
      freeze({
        ...r.part,
        witness: {
          ...witness,
          redeemer: {
            ...witness.redeemer,
            data: { type: "CBOR", hex: dataCbor(data[i]!.data) },
          },
        },
      } as TxPart),
    );
  });
  return computed;
};

/**
 * The redeemers of an assembled transaction as a result reports them, with the execution units
 * `unitsOf` gives each; one it gives none for is left out. A part with a redeemer function is
 * reported as its copy in `computed`.
 */
const builtRedeemers = (
  assembled: AssembledTx,
  unitsOf: (redeemer: AssembledRedeemer) => ExUnitsPrototype | undefined,
  computed: Map<TxPart, TxPart> = computedParts(assembled),
): BuiltRedeemer[] => {
  // The witness set holds the redeemers in the same order
  const data = assembled.prototype.witness_set.redeemers ?? [];
  return assembled.redeemers.flatMap((r, i) => {
    const units = unitsOf(r);
    if (!units) return [];
    return [
      {
        tag: r.tag,
        index: r.index,
        exUnits: { mem: BigInt(units.mem), steps: BigInt(units.steps) },
        data: dataCbor(data[i]!.data),
        part: (computed.get(r.part) ?? r.part) as RedeemerPart,
        ...(r.label !== undefined && { label: r.label }),
      },
    ];
  });
};

const withExUnits = <P extends TxPart>(
  part: P,
  exUnits: ExUnitsPrototype,
): P => {
  const { witness } = part as Extract<TxPart, { witness: unknown }>;
  if (witness.type !== "plutus") return part;
  return freeze({
    ...part,
    witness: { ...witness, redeemer: { ...witness.redeemer, exUnits } },
  });
};

/** Units halved `times` times, rounded down */
const halved = (units: ExUnitsPrototype, times: number): ExUnitsPrototype => ({
  mem: (BigInt(units.mem) >> BigInt(times)).toString(),
  steps: (BigInt(units.steps) >> BigInt(times)).toString(),
});

/**
 * Whether what a round refuses may pass at a lower fee: the payer has too little lovelace, and
 * enough of each token; what is selected for the fee does not fit a transaction or an output, or
 * leaves nothing to put up as collateral; or what becomes of the change left is refused
 */
const mayBeOverstated = (error: unknown): error is AnyTxBuildError =>
  TxBuildError.is(error, "INSUFFICIENT_FUNDS")
    ? error.details.unit === "lovelace"
    : TxBuildError.is(error, "TX_TOO_LARGE") ||
      TxBuildError.is(error, "VALUE_TOO_LARGE") ||
      TxBuildError.is(error, "INSUFFICIENT_COLLATERAL") ||
      refusesChange(error);

/**
 * Whether what a round is refused for with the payer's own collateral stands over what it is
 * refused for once the wallet is asked: a size that a plan mends with fewer inputs, before any
 * other; else what is more than UTxOs that do not cover the collateral, and the whole of a need
 * that is less without. An abort, and an error the application's functions throw, are no refusal
 */
const stands = (own: unknown, asked: unknown): boolean => {
  if (!TxBuildError.is(own) || !TxBuildError.is(asked)) return false;
  if (asked.code === "ABORTED") return false;
  if (isConsolidable(own) || isConsolidable(asked)) return isConsolidable(own);
  return (
    !isPoolShortfall(own) &&
    (asked.code === "INSUFFICIENT_COLLATERAL" || asked.code === own.code)
  );
};

const exceeds = (a: ExUnitsPrototype, b: ExUnitsPrototype) =>
  BigInt(a.mem) > BigInt(b.mem) || BigInt(a.steps) > BigInt(b.steps);

const maxUnits = (
  a: ExUnitsPrototype,
  b: ExUnitsPrototype,
): ExUnitsPrototype => ({
  mem: (BigInt(a.mem) > BigInt(b.mem) ? a.mem : b.mem).toString(),
  steps: (BigInt(a.steps) > BigInt(b.steps) ? a.steps : b.steps).toString(),
});

/**
 * EXUNITS_TOO_LOW for the first redeemer that took more than the units it states, if any
 * @param results What each redeemer took, by its tag and index
 * @param statedBy The units a part states for its redeemer
 */
const unitsTooLow = (
  redeemers: readonly AssembledRedeemer[],
  results: ReadonlyMap<string, ExUnitsPrototype>,
  statedBy: (part: TxPart) => ExUnitsPrototype | undefined,
): TxBuildError<"EXUNITS_TOO_LOW"> | undefined => {
  for (const { tag, index, part, label } of redeemers) {
    const needed = results.get(`${tag}:${index}`);
    const stated = statedBy(part);
    if (needed && stated && exceeds(needed, stated))
      return new TxBuildError(
        "EXUNITS_TOO_LOW",
        `the script needs ${needed.mem} memory and ${needed.steps} steps, more than the ${stated.mem} and ${stated.steps} its redeemer states`,
        {
          part: part.kind,
          label,
          details: { needed: toBudget(needed), given: toBudget(stated) },
        },
      );
  }
  return undefined;
};

/**
 * MISSING_PARAMETER (`params`) of a call that needs protocol parameters on a builder given neither
 * a provider nor `params`
 * @param call The call, as the message names it
 */
const noParams = (call: string) =>
  new TxBuildError(
    "MISSING_PARAMETER",
    `${call} needs protocol parameters, and the builder has neither a provider to read them from nor params: give it one of them`,
    { details: { parameter: "params" } },
  );

/**
 * Refuses a call that needs protocol parameters on a builder given neither a provider nor
 * `params`, which reads and signs and builds nothing
 * @param call The call, as the message names it
 * @throws TxBuildError MISSING_PARAMETER (`params`)
 */
export const refuseWithoutParams = (builder: TxBuilder, call: string) => {
  if (builder.params === undefined && builder.provider === undefined)
    throw noParams(call);
};

/**
 * Builds transactions from parts: looks up what they leave open, balances them, works out the
 * execution units of their scripts, and serializes the result.
 *
 * A builder holds its network, providers and settings, and the parts added with `add`, which
 * returns a new builder and leaves this one as it is. `build` changes nothing in the builder, so
 * one builder can build any number of transactions, concurrently included. It reads through the
 * `CachedFetcher` of its provider, shared with every builder, wallet and evaluator over the same
 * provider, and evaluates scripts locally unless given another evaluator.
 *
 * ```ts
 * const builder = new TxBuilder({ network: "preprod", provider });
 * const { tx, fee } = await builder.build(
 *   output({ address, value: { lovelace: 5_000_000n } }),
 *   { payer: wallet },
 * );
 *
 * // Parts held by the builder go first; its own parts are the first argument of `build`
 * const unlock = builder.add(spend.plutus({ utxo, script, redeemer }));
 * const built = await unlock.build([], { payer: wallet });
 * ```
 */
export class TxBuilder {
  /** The network the builder builds for, resolved from the `network` option */
  readonly network: NetworkConfig;
  /** The provider as given; reads go through its shared cache */
  readonly provider?: Provider;
  /** The submitter as given */
  readonly submitter?: ISubmitter;
  /**
   * The evaluator in effect: the one given, or the default made for this builder; none after
   * `evaluator: null`
   */
  readonly evaluator?: IEvaluator;
  readonly serializer?: IMeshTxSerializer;
  /** The `params` option; never what was read from the provider */
  readonly params?: Protocol;
  /** The `costModels` option; never what was read from the provider */
  readonly costModels?: number[][];
  readonly deposits: GovernanceDeposits;
  /** The `planDefaults` option, checked; only the members it knows, as given */
  readonly planDefaults?: Readonly<
    PlanDeadlines & { pollMs?: number; resendMs?: number }
  >;
  /** The `store` option: where the records of this builder's plans are kept */
  readonly store?: TxPlanStore;
  /** The `coinSelection` option, as given */
  readonly coinSelection?: CoinSelector | SelectInputs;
  /** The `collateralSelection` option, as given */
  readonly collateralSelection?: CollateralSelector | SelectCollateral;
  /** The `changeSelection` option, as given */
  readonly changeSelection?: ChangeSelector | SelectChange;
  /** The shared cache of the provider; every read goes through it */
  private readonly cache?: CachedFetcher;
  /** The parts added with `add`, flat and in order, as they were given; `build` takes them first */
  private readonly added: readonly TxPart[] = EMPTY_PARTS;

  /**
   * Reads nothing, and checks every option it is given. `network` alone makes a builder that
   * reads and signs, as a cold machine does: `fromCbor` (with the UTxOs of the inputs in
   * `knownUtxos`, or `blind`), `restore`, `resume`, and the calls of the objects they make that
   * need no chain; `submit` of such an object goes through a `submitter`. A call that needs
   * protocol parameters throws MISSING_PARAMETER (`params`) there: `build`, `plan`, `chain`, and
   * `add` and `replan` of a plan.
   * @throws TxBuildError INVALID_OPTION for a missing or unacceptable `network`;
   *   UNSUPPORTED_SERIALIZER for a serializer without `serializeTxPrototype`;
   *   INVALID_OPTION for `params` that lack a field a build reads, or hold one that is not a
   *   number (`keyDeposit` and `poolDeposit` may be missing);
   *   NETWORK_MISMATCH when the provider states another network;
   *   INVALID_OPTION for a `planDefaults` that is not an object, or names the first of its
   *   members out of range: `ttlMs` or `pollMs` not above 0, `expiryMarginMs` below 0,
   *   `confirmations` not a whole number 0 or more, `resendMs` below the builder's `pollMs`;
   *   INVALID_OPTION for a `store` without `load` and `save` functions;
   *   INVALID_OPTION for a `coinSelection`, `collateralSelection` or `changeSelection` that is
   *   neither a function of one argument nor a strategy with a name
   */
  constructor(options: TxBuilderOptions) {
    this.network = resolveNetwork(options?.network);
    const planDefaults = checkPlanDefaults(options.planDefaults);
    if (planDefaults) this.planDefaults = planDefaults;
    if (options.store !== undefined) {
      const store = options.store as unknown;
      const has = (name: string) =>
        typeof store === "object" &&
        store !== null &&
        typeof (store as Record<string, unknown>)[name] === "function";
      if (!has("load") || !has("save"))
        throw new TxBuildError(
          "INVALID_OPTION",
          "invalid store: expected an object with load and save functions",
          {
            details: {
              option: "store",
              // The type only: a store may hold a database handle, and errors get logged
              value:
                store === null
                  ? "null"
                  : Array.isArray(store)
                    ? "a list"
                    : typeof store === "object"
                      ? "an object without load and save functions"
                      : typeof store,
              allowed: "an object with load and save functions",
            },
          },
        );
      this.store = options.store;
    }
    if (options.serializer) {
      if (!options.serializer.serializeTxPrototype)
        throw new TxBuildError(
          "UNSUPPORTED_SERIALIZER",
          "the serializer does not implement serializeTxPrototype",
        );
      this.serializer = options.serializer;
    }
    if (options.params)
      try {
        checkProtocol(options.params);
      } catch (error) {
        throw new TxBuildError(
          "INVALID_OPTION",
          `invalid params: ${errorText(error)}`,
          {
            details: {
              option: "params",
              value: options.params,
              allowed: PARAMS_ALLOWED,
            },
            cause: error,
          },
        );
      }
    if (options.provider) {
      checkProviderNetwork(this.network, options.provider);
      this.provider = options.provider;
      this.cache = CachedFetcher.wrap(options.provider);
    }
    if (options.submitter) this.submitter = options.submitter;
    if (options.evaluator) this.evaluator = options.evaluator;
    // The default: local evaluation with Scalus, which reads the same shared cache
    else if (options.evaluator === undefined)
      this.evaluator = new OfflineEvaluatorScalus(
        options.provider ?? NO_PROVIDER,
      );
    if (options.params) this.params = options.params;
    if (options.costModels) this.costModels = options.costModels;
    this.deposits = { ...options.deposits };
    strategiesOf(options);
    if (options.coinSelection) this.coinSelection = options.coinSelection;
    if (options.collateralSelection)
      this.collateralSelection = options.collateralSelection;
    if (options.changeSelection) this.changeSelection = options.changeSelection;
  }

  /**
   * The network, parameters and cost models this builder builds on now, as data: the options
   * where given, else read from the provider. The constitution is not part of it: a builder made
   * from it has no provider, and gives a proposal the guardrail of its network
   * @throws TxBuildError MISSING_PARAMETER when the parameters or the cost models cannot be had:
   *   (`params`) at once on a builder given neither a provider nor `params`
   */
  async chain(): Promise<ChainSnapshot> {
    refuseWithoutParams(this, "chain()");
    const [params, costModels] = await Promise.all([
      this.loadParams(),
      this.loadCostModels(),
    ]);
    if (!costModels)
      throw new TxBuildError(
        "MISSING_PARAMETER",
        this.cache
          ? "the provider gave no cost models; give the builder costModels"
          : "the builder has no cost models: give it costModels, or a provider to read them from",
        { details: { parameter: "costModels" } },
      );
    // A copy, so that changing it changes neither the builder nor the provider's cache
    return structuredClone({ network: this.network, params, costModels });
  }

  /**
   * The slot containing a POSIX time on the builder's network (`"down"`, the default), or the
   * first slot starting at or after it (`"up"`)
   * @param time POSIX time in milliseconds, as a number or a bigint (e.g. a deadline decoded from
   *   a datum), or a Date
   * @throws TxBuildError INVALID_OPTION for a time that is not finite, a bigint that is not a safe
   *   integer, or another `round`
   */
  slotAt(time: number | bigint | Date, round?: "down" | "up"): number {
    const ms = time instanceof Date ? time.getTime() : time;
    if (!(
      typeof ms === "bigint" ||
      (typeof ms === "number" && Number.isFinite(ms))
    ))
      throw new TxBuildError(
        "INVALID_OPTION",
        `invalid time ${time instanceof Date ? String(time) : shownValue(time)}: expected POSIX milliseconds as a finite number or a bigint, or a valid Date`,
        {
          details: {
            option: "time",
            value: time instanceof Date ? time : heldValue(time),
            allowed:
              "a finite number or a bigint of POSIX milliseconds, or a valid Date",
          },
        },
      );
    if (round !== undefined && round !== "down" && round !== "up")
      throw new TxBuildError(
        "INVALID_OPTION",
        `invalid round: expected "down" or "up"; got ${shownValue(round)}`,
        {
          details: {
            option: "round",
            value: heldValue(round),
            allowed: '"down" or "up"',
          },
        },
      );
    try {
      return slotAt(this.network, ms, round);
    } catch (error) {
      // The network is resolved, so only a bigint out of range is refused
      throw invalidOption(
        "time",
        time,
        `a bigint from -${Number.MAX_SAFE_INTEGER} to ${Number.MAX_SAFE_INTEGER}`,
        error,
      );
    }
  }

  /**
   * The POSIX time in milliseconds at which a slot starts on the builder's network
   * @throws TxBuildError INVALID_OPTION for a slot that is not a finite number
   */
  timeAt(slot: number | bigint): number {
    if (!(
      (typeof slot === "number" || typeof slot === "bigint") &&
      Number.isFinite(Number(slot))
    ))
      throw new TxBuildError(
        "INVALID_OPTION",
        `invalid slot ${shownValue(slot)}: expected a finite number or a bigint`,
        {
          details: {
            option: "slot",
            value: heldValue(slot),
            allowed: "a finite number, or a bigint",
          },
        },
      );
    return timeAt(this.network, slot);
  }

  /**
   * The address of a script on the builder's network; Plutus `code` in any CBOR wrapping,
   * normalised as the parts normalise it, so lock address and unlock witness always agree
   * @param stake The stake credential of a base address: a bech32 reward address (only its
   *   credential is taken), or `{ type: "KEY" | "SCRIPT", value: <hash> }`; without it, an
   *   enterprise address
   * @throws TxBuildError INVALID_OPTION for a script or a stake credential that cannot be read
   */
  scriptAddress(
    script: PlutusScript | NativeScript,
    stake?: CredentialInput,
  ): string {
    return scriptAddressOn(this.network, script, stake);
  }

  /**
   * The reward address of a script, or of a key or script credential, on the builder's network
   * @param credential A `PlutusScript` or `NativeScript`; a bech32 reward address (only its
   *   credential is taken); or `{ type: "KEY" | "SCRIPT", value: <hash> }`
   * @throws TxBuildError INVALID_OPTION for a script or credential that cannot be read
   */
  rewardAddress(
    credential: PlutusScript | NativeScript | CredentialInput,
  ): string {
    return rewardAddressOn(this.network, credential);
  }

  /**
   * Serializes a transaction prototype as this builder does: with its serializer, or the
   * `@meshsdk/core-cst` prototype encoder
   * @throws TxBuildError UNSUPPORTED_SERIALIZER when the serializer throws, with its error as
   *   `cause`, or answers with something that is not CBOR in hex
   */
  private serialize(prototype: TransactionPrototype): string {
    if (!this.serializer) return transactionPrototypeToHex(prototype);
    let tx: unknown;
    try {
      tx = this.serializer.serializeTxPrototype!(prototype);
    } catch (error) {
      throw unsupportedSerializer(errorText(error), error);
    }
    if (typeof tx !== "string" || !/^(?:[0-9a-fA-F]{2})+$/.test(tx))
      throw unsupportedSerializer(
        `it answered with ${typeof tx === "string" ? `${JSON.stringify(tx.slice(0, 64))}, which is not CBOR in hex` : `a ${tx === null ? "null" : typeof tx}, not CBOR in hex`}`,
      );
    return tx;
  }

  /**
   * The hash of a transaction this builder serialized; for one its serializer made that does not
   * decode, UNSUPPORTED_SERIALIZER
   */
  private txHashOf(tx: string): string {
    try {
      return Transaction.fromCbor(TxCBOR(tx)).getId().toString();
    } catch (error) {
      if (!this.serializer) throw error;
      throw unsupportedSerializer(
        `it answered with CBOR that is not a transaction: ${errorText(error)}`,
        error,
      );
    }
  }

  /**
   * Builds a balanced, unsigned transaction from the parts added with `add`, followed by `parts`
   * (none when omitted), and returns it as a `BuiltTx`: the data of the build, with the
   * calls that sign, submit and look for that one transaction. The builder is not changed: the
   * parts it holds are never replaced by what the build makes of them. A part of a kind a
   * transaction holds once, given both here and among the held parts, is DUPLICATE_PART, as
   * within one list.
   *
   * Before anything is selected the builder reads the payer once (a wallet's change address,
   * UTxOs and network id, concurrently) and checks the network of every address it is given or
   * finds.
   *
   * With a payer given as a snapshot, explicit `params` and `costModels`, and a local evaluator,
   * the build does no I/O but the lookups its parts ask for, and the same arguments give the
   * same bytes and `txHash`.
   *
   * 1. Checks that every address it is given is of the builder's network, and converts time
   *    bounds to slots on its slot clock: `from` to the first slot starting at or after it,
   *    `until` to the slot containing it. A lower bound whose slot starts after the current time
   *    of the local clock is reported in `warnings` as VALID_FROM_FUTURE. Refuses a part that
   *    names an output a transaction of `after` spends, and a second part of what a transaction
   *    holds once (DUPLICATE_PART). For a parameter change or a treasury withdrawal that names
   *    no guardrail, first reads the constitution, past the cache, when the provider has
   *    `fetchConstitution`. Then reads the payer and looks up, all at
   *    once and once each, the outputs the parts reference that neither `knownUtxos` nor the
   *    outputs of `after` hold, the reward balances they withdraw in full, the protocol
   *    parameters and (when Plutus scripts run) the cost models. Lookups go through the
   *    provider's shared cache, which answers from what it holds. The UTxOs the builder reads
   *    for the payer through the provider (an address, or a wallet that cannot read its own)
   *    are always read past it; a wallet's own `getUtxos` is used as it answers, so a
   *    MeshWallet's list may come from its fetcher's short-lived cache. Submitting with the
   *    wallet's `submitTx`, or calling `clearVolatile()` on `CachedFetcher.wrap(provider)` after
   *    a submit, makes its next read fresh. What is read and looked up is checked for its
   *    network too.
   * 2. Fills in what the parts leave open: reference scripts, datums, deposits, output lovelace,
   *    and the guardrail of a parameter change or a treasury withdrawal that names none, which
   *    then runs as a Plutus script: the constitution's when this library holds it, else
   *    UNRESOLVED; without an answer, the one of mainnet, preprod and preview on those networks
   *    and none on another. `guardrail: null` refuses it.
   * 3. Balances: selects inputs from the payer's UTxOs, less those `after` spends and with
   *    its change at the payer's change address, that `canSelect` lets it, with `coinSelection`
   *    when given. Those of keys are selected, and those of scripts that a snapshot gives as the
   *    parts that spend them. Returns change to its change address (or where an output with
   *    `change: true`, `changeSelection` or `sendAllTo` says), puts up collateral with a collateral
   *    return, chosen by `collateralSelection`
   *    when given, and settles the fee. A withdrawal marked `when: "needed"` is taken only when
   *    the transaction cannot be made without it. Collateral inputs given by parts that do not
   *    cover the collateral are topped up from the payer's UTxOs, unless `topUpCollateral` is
   *    false. With `collateralReturn: false` the collateral
   *    has neither a return nor a total, and is chosen and topped up from UTxOs holding lovelace
   *    alone, at the least cost (see `collateralReturn`). When the payer's UTxOs cannot cover the
   *    collateral and the payer is a CIP-30 api with `getCollateral`, that is called once, and
   *    the collateral is taken from its answer alone, less what `after` spends, after the given
   *    inputs when there are any.
   * 4. Evaluates the scripts with the builder's evaluator, configured with its network, slot
   *    clock and the cost models of step 1, and balances again with their execution units,
   *    until they settle. The script of a payer's UTxO runs only once that UTxO is selected. A
   *    local evaluator gets every UTxO the build knows for the
   *    transaction's inputs; any other resolves them from its chain, and gets only those of
   *    `knownUtxos` and the outputs of `after`. Units stated on a redeemer are checked, not
   *    replaced, when the builder has an evaluator; after `evaluator: null` they are taken as
   *    stated.
   *
   * `signal` aborts the build between and during these steps; `trace` is told of each of them.
   *
   * Redeemer indices follow from where each item ends up in the ledger's order, assigned once
   * by `assembleTxPrototype`; evaluation results are matched back to their parts through them.
   *
   * @throws TxBuildError with a `code`, among them MISSING_PARAMETER (`params`) at once, before
   *   the payer is read, on a builder given neither a provider nor `params`; UNRESOLVED (the gap
   *   `link`) for a part linked to an earlier step of a plan, which only that plan fills in;
   *   UNSUPPORTED_SERIALIZER when the builder's serializer throws, or answers with something
   *   that is not a transaction in CBOR hex, and
   *   MISSING_PARAMETER when the provider's protocol parameters lack a field a build reads, or
   *   hold one that is not a number, and before any input is selected for a certificate whose
   *   amount the parameters give when they lack it (`keyDeposit` of a legacy stake registration
   *   or deregistration, `poolDeposit` of a pool's first registration); TxPartError when what is
   *   looked up does not fit a part
   *   (e.g. a reference output holding a different script), and INVALID_DATA for a validity
   *   part whose time bound is before the network's slot clock starts, or whose interval holds
   *   no slot once converted; TX_TOO_LARGE (`cause: "referenceScripts"`) when the UTxOs it would
   *   spend and read hold more than `MAX_REF_SCRIPT_BYTES` of reference scripts: those of its
   *   parts alone before any input is selected, so that no fee is sought for them, counted from
   *   `knownUtxos` and the provider's answers before these are read whole
   */
  async build(
    parts: PartsInput = [],
    options?: BuildOptions,
  ): Promise<BuiltTx> {
    // A builder without parameters builds nothing: no payer is read
    refuseWithoutParams(this, "build");
    // Nothing can be read without a payer: that comes first, then the parts, then the options'
    // types, then the network of what the build is given, all before any request
    // The payer is read once: what is built from is what signs
    const given = options?.payer;
    const source = toPayerSource(given);
    // A plan builds through buildList and keeps plain data; only this call makes the object.
    // The object keeps the witnesses of as many other keys as the fee was priced for
    const built = await this.buildList(
      source,
      this.withAdded(parts),
      options,
      selectionFor(this, options),
    );
    // The payer, when it can sign, as a plan's rule takes it: the object's signer when none is
    // named. One whose methods cannot be read is not kept
    let payer: Signer | undefined;
    try {
      payer = payerSigner(given);
    } catch {
      payer = undefined;
    }
    return makeBuiltTx(
      this,
      built,
      options?.extraKeyWitnesses ?? 0,
      undefined,
      payer,
    );
  }

  /**
   * A `BuiltTx` from its JSON: the transaction another process built, or this one before a
   * restart, with the witnesses it held. It makes no request. The record is believed as a
   * `BuiltTxData` the application kept is: give it what the application wrote itself. Its
   * transaction is read again, within the bounds `fromCbor` reads one within (size, depth and
   * the decoder's work), and so are its `witnesses`, checked before any of it is decoded, as a
   * JSON may come from another party: the transaction must be the unsigned one, `txHash` must be
   * the hash of its body, and every witness the record holds is verified against that body. A
   * transaction made by `fromCbor` is written and restored the same way.
   *
   * ```ts
   * await db.put(orderId, JSON.stringify(built));
   * const again = await builder.restore(JSON.parse(await db.get(orderId)));
   * ```
   *
   * The object restored is on this builder: it submits through its submitter or provider, and
   * looks through its provider. It holds the witnesses of the JSON, and a delivery the JSON marks
   * as taken or of unknown outcome counts as on its way, as it did for the object that wrote it.
   * An error quotes nothing of the JSON but its network, in the `details` of NETWORK_MISMATCH. A
   * plan's JSON is not read here: `resume` reads it. A `BlindTx` has no JSON, and is refused.
   * @throws TxPlanError INVALID_STATE (`recordVersion`) for a record of another kind, a newer
   *   version, or with content this library does not read
   * @throws TxBuildError INVALID_OPTION (`json`) for a `BlindTx`, a value that is no record, a
   *   record whose
   *   transaction or witnesses are past those bounds, whose transaction holds a vkey or bootstrap
   *   witness (signatures go in its `witnesses`), whose `txHash` is not the hash of its
   *   transaction, or that holds a witness that is not of its body; `details.value` is only the
   *   JavaScript type of what was given; NETWORK_MISMATCH for a transaction built for another
   *   network
   */
  restore(json: BuiltTxJSON): Promise<BuiltTx> {
    if ((json as unknown) instanceof BlindTx)
      return Promise.reject(
        invalidJson(
          json,
          "a BlindTx has no JSON and is not restored: read its partialTx again with fromCbor",
        ),
      );
    return restoreBuiltTx(this, json);
  }

  /**
   * A `BlindTx` of a transaction read from its bytes alone, to be signed without looking at the
   * UTxOs of its inputs: no provider is asked and no UTxO is read, so a builder given its
   * network alone reads it. The bytes are walked and read within the bounds of `fromCbor`
   * without `blind`, and refused the same, a signature that is not of the body among them; what
   * needs the UTxOs is not checked: the reference scripts they hold, the native scripts they run.
   *
   * ```ts
   * const unseen = await cold.fromCbor(tx, { blind: true });
   * await unseen.sign({ signers: keySigner(key) });
   * ```
   *
   * The object shows what the bytes show (`tx`, `txHash`, `network`, `fee`, `outputs`,
   * `validity`, `redeemers`) and the witnesses it holds (`signedKeyHashes`, `partialTx`), and
   * none of what the inputs hold, who must sign or what collateral is at stake. Its `sign()`
   * keeps every witness of the body it is given, of a key the transaction does not need too: a
   * witness the fee was not priced for can make the node refuse the transaction. It is not a
   * `BuiltTx`: it has no `toJSON`, `restore` does not read it, and neither `after` nor a plan
   * takes it.
   * @param txCbor The transaction, in CBOR hex
   * @throws TxBuildError INVALID_OPTION (`tx`) for a value that is not a transaction in CBOR hex
   *   that this library reads, as without `blind`; INVALID_OPTION (`options`) for options with a
   *   member other than `knownUtxos` and `blind`, and for `knownUtxos` beside `blind: true`,
   *   with the JavaScript type alone; NETWORK_MISMATCH for a transaction of another network than
   *   the builder's: its addresses, or the network id its body states
   * @throws TxPlanError INVALID_WITNESS (`wrongBody`) `{ argument: 0, keyHash }` for a
   *   transaction that holds a signature that is not of its body
   */
  fromCbor(txCbor: string, options: FromCborBlindOptions): Promise<BlindTx>;
  /**
   * A `BuiltTx` of a transaction that exists only as CBOR: one built elsewhere, or built here
   * and kept as its bytes alone. Nothing is built or balanced: the object is that transaction,
   * with the calls that sign it, take witnesses made elsewhere, submit it and look for it.
   *
   * ```ts
   * const tx = await builder.fromCbor(txCbor);
   * await tx.sign({ signers: wallet });
   * await tx.submit();
   * await tx.awaitInclusion();
   * ```
   *
   * What is signed is the body as given, byte for byte, and `txHash` is the hash of those
   * bytes. Before any of them is decoded, the bytes are walked once, and a transaction is
   * refused that this library's process could not read safely and in reasonable time:
   * - larger than the protocol's maximum transaction size: the `maxTxSize` of the `params` the
   *   builder was given, else 16 384 bytes, the value of mainnet, preprod and preview (no
   *   parameters are asked for);
   * - not an array of four items: the forms of the eras before Alonzo are not read;
   * - nested deeper than 1 024 levels, the CBOR inside a byte string under tag 24 counted on;
   * - carrying more nested data (Plutus data, metadata, scripts) than the value decoder reads
   *   in about a second.
   *
   * A map that repeats a key is read as the value decoder reads it: the last value, both output
   * lists joined; a node refuses such a transaction since protocol version 9. A key the Conway
   * ledger does not read, of the body, an output or the witness set, is refused before any of it
   * is decoded: a field of a later era (sub-transactions, direct deposits, balance intervals),
   * which the decoder reads, and any other, which it passes over with its value.
   *
   * Once decoded, a transaction a ledger does not take is refused as well: a negative fee, a
   * token quantity of zero in an output or the mint, an out ref named twice among the inputs,
   * the collateral inputs or the reference inputs, an output address with bytes after the
   * address they hold, and required signers written as credentials, the guards of an era after
   * Conway, which the decoder reads into no signer. So is one whose spent and reference inputs
   * hold more than `MAX_REF_SCRIPT_BYTES` (204 800) of reference scripts, as a node bounds them,
   * counted from the UTxOs given and the provider's answers before any of them is read whole.
   * Reading takes a time that grows with the data the transaction carries: within these limits
   * up to about a second on a laptop, on the thread that calls it, which runs nothing else
   * meanwhile. The UTxOs it names add the time of their bytes: their data is not decoded (an
   * inline datum is kept as the bytes hold it, never judged, and a reference script is never
   * decoded: a native one is read from its bytes on the token reader, whose time grows with the
   * square of its size, and the keys it names only where the transaction runs it), and of each
   * transaction the provider lists, only the outputs the body names are read. A server
   * that reads transactions of strangers reads them off its request path, in a worker of its
   * own.
   *
   * The members are read from the same bytes and from the UTxOs of the
   * transaction's inputs, collateral inputs and reference inputs: those of `knownUtxos` as
   * given, the rest through the provider's shared cache, one request for each transaction they
   * come from, at most eight at a time. The call waits for the provider as long as it takes to
   * answer, and takes no signal. A UTxO is taken only under the out ref the body names, and is
   * believed as the provider or the caller gives it. `inputs`, `referenceInputs` and
   * `collateral` are those UTxOs; `signers` is worked out from them and the body: the keys that
   * must sign, each with its roles, the Byron addresses spent from and the native scripts that
   * run. These members are only as true as the provider's answers and as `knownUtxos`.
   *
   * `tx` is the transaction without its vkey and bootstrap witnesses, every other byte as
   * given: an entry of them that holds none stays, and the witnesses added later go into it in
   * its form, as the wallets of this library write them. A witness set that repeats a key stays
   * as given, and no witness is written into it, as the wallets refuse to. The witnesses it came
   * with are verified against the body and held: every vkey witness, each key once, and as many
   * bootstrap witnesses as it spends from Byron addresses.
   * What is added later is kept as `sign()` keeps it: of the keys the transaction needs or its
   * native scripts name. A transaction that came with every signature it needs has nothing in
   * `missing`, and `submit()` sends it at once. `partialTx` and `signedTx` are the transaction as
   * given, every byte of it kept, each vkey and bootstrap entry in its place and as written, a
   * witness that stands twice or one past those held included; a witness added later goes after
   * those of its entry, which keeps its set tag as written and its kind of length, a count
   * written again in its shortest form. They are the bytes a wallet of this library writes into
   * the same transaction, also after `restore` and in a step of a plan: the record holds the
   * witness set as it came when the witnesses held would not give those bytes again.
   *
   * It is someone else's transaction, and the ledger judges it: its fee, its balance, its
   * scripts, its validity interval and whether its inputs are unspent are not checked.
   * `selectedInputs`, `change` and `parts` are empty, outputs carry no `label` and redeemers no
   * `part`; `prototype` is the transaction read as a value, and serializing it again need not
   * give the same bytes; `warnings` holds VALID_FROM_FUTURE, COLLATERAL_FORFEITED and
   * COLLATERAL_RETURN_ELSEWHERE when they apply. The object has no payer: `sign()` is given
   * `signers`. It does not know whether the transaction was sent already: `awaitInclusion()`
   * looks for it, and `submit()` returns when the ledger refuses bytes the provider already
   * finds. The parts this builder holds from `add` are not read. `{ blind: true }` reads the
   * bytes alone and gives a `BlindTx`, which shows none of what needs the UTxOs (see that form).
   *
   * The validity flag is outside the signed body: whoever submits the transaction can mark it
   * as failing, and a node that takes it so spends its collateral inputs and pays only the
   * collateral return. A key whose UTxO the transaction puts up as collateral is in `missing`
   * with the role `collateral`; read it, and `warnings`, before signing. COLLATERAL_FORFEITED
   * says there is no collateral return, and COLLATERAL_RETURN_ELSEWHERE that a collateral input
   * is held by another payment credential than the one the return pays, with the lovelace each
   * holder loses, the return's own holder too, however small the total collateral the body
   * states.
   * @param txCbor The transaction, in CBOR hex
   * @throws TxBuildError INVALID_OPTION (`tx`) for a value that is not a transaction in CBOR hex
   *   that this library reads: one the walk or the checks above refuse, or proposing a protocol
   *   parameter change, which this library does not read from CBOR. `details.value` is only the
   *   JavaScript type of what was given. INVALID_OPTION (`options`) for options that are not
   *   an object or hold a member other than `knownUtxos` and `blind`, with the JavaScript type
   *   alone; (`blind`) for one that is not a boolean, with its type alone;
   *   (`knownUtxos`) for what is not a list of UTxOs, and for two entries that name one output
   *   and differ. NETWORK_MISMATCH for a transaction, or a UTxO, of another network than the
   *   builder's. UTXO_NOT_FOUND `{ input }` for an input, collateral input or reference input
   *   whose UTxO is neither given nor found, or could not be read (the provider's error is the
   *   `cause`), or that the provider answers in two entries that differ; MISSING_FETCHER when one
   *   has to be read and the builder has no provider. NATIVE_SCRIPT_UNREAD `{ scriptHash, outRef,
   *   reason }` for a transaction that runs a native script, held by a UTxO it spends or reads,
   *   whose keys this library does not read, so that `signers` would be short of them: nested
   *   deeper than `MAX_NATIVE_DEPTH` (`"depth"`), longer than `MAX_TX_BYTES` (`"size"`), or in a
   *   form it does not read (`"form"`); and (`"form"`) for one that runs a script found nowhere
   *   this library reads, while such a UTxO holds a reference script this library does not read
   * @throws TxPlanError INVALID_WITNESS (`wrongBody`) `{ argument: 0, keyHash }` for a
   *   transaction that holds a signature that is not of its body
   */
  fromCbor(txCbor: string, options?: FromCborOptions): Promise<BuiltTx>;
  async fromCbor(
    txCbor: string,
    options?: FromCborOptions | FromCborBlindOptions,
  ): Promise<BuiltTx | BlindTx> {
    // What is given in place of the options may be or hold a key: only its type is named
    const { knownUtxos, blind } = optionsObject(
      options,
      ["knownUtxos", "blind"],
      FROM_CBOR_OPTIONS_ALLOWED,
      [SIGNER_IN_PLACE],
    );
    if (blind !== undefined && typeof blind !== "boolean")
      throw new TxBuildError(
        "INVALID_OPTION",
        `invalid blind: expected a boolean; got a value of type ${typeOf(blind)}`,
        {
          details: {
            option: "blind",
            value: typeOf(blind),
            allowed: "a boolean",
          },
        },
      );
    // The bytes alone, or the bytes with the UTxOs of the inputs: one or the other
    if (blind === true && knownUtxos !== undefined)
      throw new TxBuildError(
        "INVALID_OPTION",
        `invalid options: expected ${FROM_CBOR_OPTIONS_ALLOWED}; got knownUtxos beside blind: true, which reads the bytes alone: give one or the other`,
        {
          details: {
            option: "options",
            value: typeOf(options),
            allowed: FROM_CBOR_OPTIONS_ALLOWED,
          },
        },
      );
    // The bytes are walked once before any of them is decoded into a value: their size, their
    // depth and the decoder's work are bounded. The size is the protocol's maximum where the
    // builder holds parameters; none are asked for
    const text = typeof txCbor === "string" ? txCbor.toLowerCase() : txCbor;
    try {
      scanTransaction(text, maxTxBytesOf(this.params, MAX_TX_BYTES));
    } catch (error) {
      if (!(error instanceof TxScanError)) throw error;
      throw refusedTx(txCbor, `invalid tx: ${error.message}`);
    }
    // The bytes given are read as raw items only; hex stands in lower case, as everywhere
    const given = readTransactionItems(text);
    // The unsigned transaction: the same bytes without the vkey and bootstrap witnesses, an entry
    // that holds none kept in its form. It is the one transaction decoded into values; every
    // member below is read from it, and the object signs it
    const tx = withoutKeyWitnesses(given);
    const raw = readTransaction(tx);
    const txHash = raw.txId;
    if (txHash !== given.txId)
      throw new Error("the body changed while its witnesses were taken out");

    const decodedBody = raw.body;
    const proposals = decodedBody.proposalProcedures()?.values() ?? [];
    if (
      proposals.some(
        (proposal) =>
          proposal.kind() ===
          Serialization.GovernanceActionKind.ParameterChange,
      )
    )
      throw refusedTx(
        txCbor,
        "the transaction proposes a protocol parameter change, which this library does not read from CBOR; the transaction itself may be valid",
      );
    // What the decoder takes and a ledger does not: no member could show it as a ledger reads it
    const unread = unreadForm(decodedBody);
    if (unread) throw refusedTx(txCbor, `invalid tx: ${unread}`);
    let prototype: TransactionPrototype;
    let outputs: Utxo[];
    let collateralReturn: Utxo | undefined;
    try {
      ({ prototype, outputs, collateralReturn } = readTxValue(raw));
    } catch (error) {
      // In the words `requiredSigners` refuses it in; `txCbor` is a text here
      throw unreadTx(error);
    }
    const { body } = prototype;
    // Read from the decoded body: the prototype holds every id but 1 as the same value
    const networkId = decodedBody.networkId();
    const addresses = bodyEntries(
      body,
      outputs,
      collateralReturn,
      networkId === undefined ? undefined : Number(networkId),
    );
    const network = {
      name: this.network.name,
      networkId: this.network.networkId,
    };
    if (blind === true) {
      // The bytes alone: what needs the UTxOs of the inputs is neither read nor shown
      checkNetworks(this.network, addresses);
      const validity = validityOf(body, this.network);
      return makeBlindTx(
        this,
        {
          tx,
          txHash,
          network,
          fee: BigInt(body.fee),
          outputs,
          ...(validity && { validity }),
          redeemers: redeemersOf(prototype, raw),
        },
        {
          raw,
          held: await verifiedWitnesses(given),
          tags: keyWitnessTags(given.witnessSet),
          host: given,
        },
      );
    }
    // The reference scripts are bounded as a node bounds them, before a UTxO is read whole: those
    // of knownUtxos here, those of the provider's answers once all are in. Of knownUtxos only the
    // entries for the out refs the body names are read
    const counter = refScriptCounter(spentAndRead(decodedBody));
    const refuseScripts = () => {
      const past = counter.past();
      if (past) throw refScriptsRefused(txCbor, past.why);
    };
    // A plan's own UTxOs come first, read already: an entry of knownUtxos for one of their out refs
    // is passed over
    const unheld = namedOutRefs(decodedBody);
    const known = new Map<string, Utxo>();
    for (const utxo of (options as PlanOwnUtxos | undefined)?.[PLAN_UTXOS] ??
      [])
      if (unheld.delete(utxoKey(utxo))) {
        known.set(utxoKey(utxo), utxo);
        counter.add(utxoKey(utxo), utxo);
      }
    refuseScripts();
    for (const utxo of toKnownUtxos(knownUtxos, {
      named: unheld,
      placed: (placed) => {
        counter.addPlaced(placed);
        refuseScripts();
      },
    }))
      known.set(utxoKey(utxo), utxo);
    checkNetworks(this.network, [
      ...addresses,
      ...Array.from(known.values(), (utxo) => utxoEntry(utxo)),
    ]);

    // The witnesses the transaction came with, before any request, as everything that needs none
    const held = await verifiedWitnesses(given);

    // The UTxO of every out ref the body names: given, else read through the shared cache,
    // which answers from what it holds, once per transaction hash and all at once
    const named: { input: BodyOutRef; role: string }[][] = [
      body.inputs.map((input) => ({ input, role: "spends" })),
      (body.collateral ?? []).map((input) => ({
        input,
        role: "puts up as collateral",
      })),
      (body.reference_inputs ?? []).map((input) => ({ input, role: "reads" })),
    ];
    const unknown = named
      .flat()
      .filter(({ input }) => !known.has(bodyOutRefKey(input)));
    const read = new Map<string, Utxo>();
    if (unknown.length > 0) {
      const { cache } = this;
      if (!cache)
        throw new TxBuildError(
          "MISSING_FETCHER",
          `the UTxOs of ${unknown.map(({ input }) => outRefString(input)).join(", ")} have to be read, and the builder has no provider: give them in knownUtxos`,
        );
      // The first out ref of each transaction, which an error of its read is about, and the
      // indices the body names of it: only those outputs are read
      const first = new Map<string, BodyOutRef>();
      const indices = new Map<string, Set<number>>();
      for (const { input } of unknown) {
        const hash = input.transaction_id.toLowerCase();
        if (!first.has(hash)) first.set(hash, input);
        const named = indices.get(hash) ?? new Set<number>();
        named.add(input.index);
        indices.set(hash, named);
      }
      // A few reads at a time: a transaction that names many others is not a burst of requests
      const queue = Array.from(first);
      const notFound =
        (hash: string, input: BodyOutRef) => (reason: string, cause: unknown) =>
          new TxBuildError(
            "UTXO_NOT_FOUND",
            `fetching the outputs of ${hash} failed: ${reason}`,
            {
              details: {
                input: {
                  txHash: input.transaction_id,
                  outputIndex: input.index,
                },
              },
              cause,
            },
          );
      const wanted = (hash: string) =>
        new Set(Array.from(indices.get(hash)!, (index) => `${hash}#${index}`));
      const answers: [string, BodyOutRef, readonly unknown[]][] = [];
      const reader = async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          const [hash, input] = next;
          answers.push([
            hash,
            input,
            await fetchTxAnswer(cache, hash, notFound(hash, input)),
          ]);
        }
      };
      try {
        await Promise.all(
          Array.from({ length: Math.min(READS_AT_ONCE, queue.length) }, reader),
        );
      } finally {
        // After a failed read no other is started
        queue.length = 0;
      }
      // The reference scripts of every answer are counted before any of it is read whole. Only an
      // output of the transaction asked for is taken, under its own out ref
      const placed = answers.map(
        ([hash, input, answer]) =>
          [
            input,
            hash,
            placeTxAnswer(answer, notFound(hash, input), wanted(hash)),
          ] as const,
      );
      for (const [, , each] of placed) counter.addPlaced(each);
      refuseScripts();
      for (const [input, hash, each] of placed)
        for (const utxo of readTxAnswer(each, notFound(hash, input)))
          read.set(utxoKey(utxo), utxo);
    }
    const [spent, collateral, references] = named.map((list) =>
      list.map(({ input, role }): Utxo => {
        const key = bodyOutRefKey(input);
        const utxo = known.get(key) ?? read.get(key);
        if (utxo) return utxo;
        throw new TxBuildError(
          "UTXO_NOT_FOUND",
          `the UTxO of ${outRefString(input)}, which the transaction ${role}, is not found: it does not exist, is spent already, or the provider has not seen it yet; give it in knownUtxos`,
          {
            details: {
              input: { txHash: input.transaction_id, outputIndex: input.index },
            },
          },
        );
      }),
    ) as [Utxo[], Utxo[], Utxo[]];
    // What was read is checked for its network once found
    checkNetworks(
      this.network,
      [...spent, ...collateral, ...references]
        .filter((utxo) => !known.has(utxoKey(utxo)))
        .map((utxo) => utxoEntry(utxo)),
    );

    // Who must sign, from the body and those UTxOs
    const { collected } = bodySigners(
      raw,
      [...spent, ...collateral, ...references],
      body,
    );
    const signers = signersOf(collected);
    // The witnesses of other keys the transaction came with stay in it: what its maker put in
    // is not taken out. They use up what the object keeps of keys it does not ask for
    const counted = new Set(countedKeys(signers));
    const extraKeys = held.filter(
      (w) => w.kind === "vkey" && !counted.has(w.keyHash),
    ).length;

    const validity = validityOf(body, this.network);
    const future =
      validity?.invalidBefore === undefined
        ? undefined
        : validFromFuture(validity.invalidBefore, this.network, Date.now());
    const forfeited = collateralForfeited(body);
    const elsewhere = collateralElsewhere(collateral, collateralReturn);
    return makeBuiltTx(
      this,
      {
        tx,
        txHash,
        prototype,
        fee: BigInt(body.fee),
        exUnits: prototypeExUnits(prototype),
        redeemers: redeemersOf(prototype, raw),
        inputs: spent,
        selectedInputs: [],
        referenceInputs: references,
        outputs,
        change: [],
        ...(collateral.length > 0 && {
          collateral: {
            inputs: collateral,
            total: collateralTotal(body, collateral),
            ...(collateralReturn && { return: collateralReturn }),
          },
        }),
        signers,
        ...(validity && { validity }),
        network,
        warnings: [
          ...(future ? [future] : []),
          ...(forfeited ? [forfeited] : []),
          ...(elsewhere ? [elsewhere] : []),
        ],
        parts: [],
      },
      extraKeys,
      {
        raw,
        held,
        delivered: false,
        tags: keyWitnessTags(given.witnessSet),
        host: given,
      },
    );
  }

  /**
   * Builds a plan: a group of transactions that are sent in order. One list of parts is a plan
   * of one step, `main`, with the parts this builder holds from `add` first; an object of named
   * steps is a plan of several, in the order of its keys. Every transaction is built by this
   * call, one after another, each on the payer's UTxOs as the steps before it leave them, read
   * once. Nothing is signed and nothing is sent: the plan it returns shows every transaction, its
   * fee and what it spends, before anyone signs.
   *
   * ```ts
   * const plan = await builder.plan(
   *   {
   *     lock: output({ address: vault, value, datum, label: "vault" }),
   *     unlock: [
   *       spend.plutus({ utxo: { step: "lock", output: "vault" }, script, redeemer }),
   *       output({ address: bob, value: { lovelace: 4_000_000n } }),
   *     ],
   *   },
   *   { payer: wallet },
   * );
   * await plan.run();
   * ```
   *
   * - A step built from parts ends at the plan's deadline, the tip's time plus `ttlMs`, unless
   *   its parts give it an end. It spends the change that the step before it of the same payer
   *   leaves, unless it already spends an output of that step.
   * - Selection takes, of the outputs of earlier steps, their change only; any other output of
   *   an earlier step is spent by the part that names it.
   * - A plan given in `after` stands for its steps that are in a block, or may still land; a
   *   final step for what it spent alone.
   * - A step that does not fit a transaction because of the inputs its selection needs gets
   *   consolidation steps before it (`consolidate-1`, … with `kind: "consolidation"`), which
   *   pay the payer alone, unless `consolidate` is `false`; `trace` is told how many, and their
   *   fees.
   * - A step may be a transaction built before: a `BuiltTx`, or its CBOR hex. It is taken as it
   *   is, read from its own bytes by `fromCbor`, with the UTxOs it names from the steps before
   *   it, `after`, `knownUtxos` or the provider; `kind: "prebuilt"`. The call's signers, else
   *   the plan's payer, sign it as any step, for the keys that have not signed it yet; a witness
   *   it needs from a party that is no signer of the call comes through `plan.addWitnesses`.
   *   What it spends no other step spends or selects. A link names its outputs by position, and
   *   by label only on an object `build` made in this process. One without an end
   *   of validity never expires (`NEVER_EXPIRES` in its `warnings`), so `until` is undefined.
   *
   * The plan's deadlines are its own options, else this builder's `planDefaults`, else the
   * built-in values, written into it now and never read from the builder again. On a builder with
   * a store the plan needs an `id`, and the store is read first: an id it holds with the same
   * steps and options (those it was made with, or all it has after `plan.add`) is the recorded
   * plan, returned as recorded, and nothing is built, so a repeated request handler is safe;
   * other steps or options are PLAN_EXISTS. A new plan is recorded before it is returned.
   * @throws TxBuildError MISSING_PARAMETER (`params`) at once, before the steps are read, on a
   *   builder given neither a provider nor `params`; every error of building a transaction, with
   *   the step's name at the start of its message; INVALID_OPTION (`steps`) for a step that is
   *   none of the forms (a `BlindTx` among them, and as the steps), a
   *   name that is taken, empty, a whole number or starts with `consolidate-`, more than 32
   *   steps, a link to a step that is not before it, named steps on a builder that holds parts
   *   from `add`, and a step that stands on the step before it of its payer neither by its change
   *   nor by an output its parts name; UNKNOWN_LABEL for a link to a label that no output of the
   *   step has; INVALID_OPTION (`id`) for an id that is not a string; INVALID_OPTION
   *   (`consolidate`); INVALID_OPTION (`steps`) for a transaction built before that spends an
   *   output another step or a transaction of `after` spends, or one another such transaction
   *   reads or puts up as collateral; that reads or puts up as collateral an output another step
   *   spends; that is given under two names; whose object lists another number of outputs than
   *   its transaction has; or that a plan's record cannot hold; for a step that spends what such
   *   a transaction reads or puts up, and for a link to the change of one with no output marked
   *   change; the errors of `fromCbor` for such a transaction, with the step's name at the start
   *   of their message: INVALID_OPTION (`tx`), before any request for a text no transaction is
   *   read from, NETWORK_MISMATCH, UTXO_NOT_FOUND, MISSING_FETCHER and PROVIDER_FAILED;
   *   TX_TOO_LARGE (`cause: "selection"`) for a step that needs more
   *   consolidation steps than the plan allows, whose consolidation step cannot be built, or
   *   leaves no change the step can stand on;
   *   NOT_SERIALIZABLE on a builder with a store, for a part that holds a function, for its
   *   redeemer or its datum
   * @throws TxPlanError CANNOT_OBSERVE (`noTip`, `noSearch`, `noDepth`, `noValidity`) for a
   *   provider that cannot follow the plan; INVALID_STATE (`pastHorizon`); INVALID_WITNESS
   *   (`wrongBody`) of `fromCbor`, for a transaction built before that holds a signature that
   *   is not of its body, the step's name first; on a builder with a
   *   store MISSING_ID, PLAN_EXISTS, STORE_FAILED, VERSION_CONFLICT, INVALID_STATE
   *   (`recordVersion`) for a stored record this library does not read
   */
  plan(steps: StepParts | PlanSteps, options?: PlanOptions): Promise<TxPlan> {
    return planFor(this, steps, options ?? {});
  }

  /**
   * A recorded plan, with the live objects given again: by its id from the builder's store, or
   * from its JSON. It makes no request to the chain and does not call the payer; the provider is
   * probed before the first delivery. The transactions are those of the record, each read again
   * and its witnesses verified against its body; the out refs of what each spends, reads and
   * puts up, its outputs, its collateral return and its total collateral are checked against its
   * bytes, and a record that states others is INVALID_STATE (`recordVersion`). Not checked: the
   * UTxOs the record states for the inputs (the bytes hold their out refs alone) and the members
   * of `prototype` the record writes (the transaction read as a value). The rest of the record is
   * the store's word, which is trusted: a step's kind and `given`, its labels and change marks,
   * its statuses. A record is
   * the application's own data: never resume a JSON another party wrote. The reconcile step
   * after a restart is `resume(id, { payer })`, then `run()`.
   *
   * ```ts
   * const plan = await builder.resume(orderId, { payer: wallet });
   * await plan.run();
   * ```
   *
   * On a builder with a store the store holds the plan: a JSON whose id the store holds gives the
   * stored record when the stored revision is the same or later; a JSON ahead of the stored one
   * is VERSION_CONFLICT, and nothing is written.
   * @throws TxPlanError MISSING_STORE for an id on a builder without a store; MISSING_ID for an
   *   id that is not a non-empty string, and for a record without one on a builder with a store;
   *   PLAN_NOT_FOUND; VERSION_CONFLICT; STORE_FAILED; INVALID_STATE (`recordVersion`) for a
   *   record this library does not read
   * @throws TxBuildError NETWORK_MISMATCH for a record of another network
   */
  resume(id: string, options?: ResumeOptions): Promise<TxPlan>;
  resume(json: TxPlanJSON, options?: ResumeOptions): Promise<TxPlan>;
  resume(
    source: string | TxPlanJSON,
    options?: ResumeOptions,
  ): Promise<TxPlan> {
    return resumePlan(this, source, options ?? {});
  }

  /**
   * A new builder with this builder's settings, providers and cache, and these parts added after
   * the ones it already holds. This builder is not changed, so keep the builder that is
   * returned: a call whose result is dropped adds nothing.
   *
   * Takes what `build` takes: parts, nested lists of parts, and `false`, `null` or `undefined`,
   * which are skipped. `build` takes the held parts first, then the parts it is given.
   *
   * ```ts
   * const withFee = builder.add(output({ label: "fee", address, value }));
   * const built = await withFee.build(output({ address: to, value }), { payer: wallet });
   * ```
   * @throws TxBuildError INVALID_OPTION for an entry that is none of these; UNRESOLVED for a
   *   part linked to an earlier step of a plan
   */
  add(...parts: PartEntry[]): TxBuilder {
    const added = flattenParts(parts);
    // Every member is carried as it is (the evaluator, the provider and its cache included), so
    // nothing is made, checked or read again; only the list of parts is new
    const next = Object.create(
      Object.getPrototypeOf(this),
      Object.getOwnPropertyDescriptors(this),
    ) as TxBuilder;
    Object.defineProperty(next, "added", {
      ...Object.getOwnPropertyDescriptor(this, "added"),
      value: Object.freeze([...this.added, ...added]),
    });
    return next;
  }

  /**
   * This builder as plain JSON data: its settings that are data and the parts added with `add`.
   * `JSON.stringify(builder)` calls it, and `TxBuilder.fromJSON` reads it. It describes a
   * transaction and holds nothing built: a built one has `BuiltTx.toJSON()`, a plan
   * `TxPlan.toJSON()`.
   *
   * ```ts
   * const text = JSON.stringify(builder.add(output({ address: to, value })));
   * ```
   *
   * Not in it: the provider, the submitter, the store, the evaluator (nor `evaluator: null`) and
   * the serializer. A strategy is in it by its name and options alone. `params` and
   * `costModels` are in it only when the builder was given them.
   * @throws TxBuildError NOT_SERIALIZABLE for a part that holds a redeemer or datum function, and
   *   for a part or an option that holds a value `fromJSON` would not read back
   */
  toJSON(): TxBuilderJSON {
    return encodeBuilder(this, this.added);
  }

  /**
   * The builder `toJSON()` was called on, made again from its JSON and the live objects, which
   * are given here. Nothing is requested.
   *
   * ```ts
   * const builder = TxBuilder.fromJSON(JSON.parse(text), { provider });
   * const plan = await builder.plan([], { payer: wallet });
   * ```
   *
   * Not in the JSON, and so given again where the builder written had one: `provider`,
   * `submitter`, `store`, `evaluator` (`null` too), `serializer`, and each strategy, with the
   * name and options the JSON holds.
   * @throws TxBuildError INVALID_OPTION (`json`) for a value that is not the JSON of a
   *   `TxBuilder` or holds a member this library does not read; (`version`) for another
   *   version; (`params`, `costModels`, `deposits`, `planDefaults`, `parts`) for content this
   *   library does not read; (`coinSelection`, `collateralSelection`, `changeSelection`) for a
   *   strategy that is missing, not named by the JSON, of another name or of other options;
   *   (`options`) for options with another member
   * @throws TxBuildError what the constructor throws: INVALID_OPTION, UNSUPPORTED_SERIALIZER,
   *   NETWORK_MISMATCH
   */
  static fromJSON(
    json: TxBuilderJSON,
    options?: TxBuilderLiveOptions,
  ): TxBuilder {
    const read = readBuilder(json, options);
    return new TxBuilder(read.options).add(read.parts);
  }

  /**
   * The parts a build of this builder works on: the parts added with `add`, then the given ones
   * @throws TxBuildError INVALID_OPTION for an entry that is not a part
   */
  private withAdded(parts: PartsInput): TxPart[] {
    return [...this.added, ...flattenParts(parts)];
  }

  /**
   * `build` over a final list of parts: the parts added with `add` are not put in front of it
   * again
   */
  private async buildList(
    source: PayerSource,
    flat: readonly TxPart[],
    options: BuildOptions | undefined,
    strategies: Strategies = options ?? {},
  ): Promise<BuiltTxData> {
    // The reference scripts the parts spend and read are counted from the UTxOs they hold, then
    // from knownUtxos and from the provider's answers, each before it is read whole: past the
    // bound, nothing more is read
    const counter = refScriptCounter(partsReadRefs(flat));
    const refuseScripts = (placed: readonly PlacedUtxos[] = []) => {
      for (const each of placed) counter.addPlaced(each);
      const past = counter.past();
      if (past)
        throw refScriptsTooLarge(
          past.size,
          past.why,
          "the UTxOs its parts spend and read",
        );
    };
    for (const part of flat)
      for (const utxo of heldUtxos(part)) counter.add(utxoKey(utxo), utxo);
    refuseScripts();
    // Of knownUtxos only the entries for the out refs the parts name are read, those the payer
    // gives for its UTxOs included; every evaluator is handed the UTxO the build knows of each out
    // ref given there that the transaction names
    const named = [
      ...flat,
      ...((source.form === "snapshot" && source.spends) || []),
    ];
    const handed = new Set<string>();
    const checked = checkBuildOptions(
      options ?? {},
      strategies,
      afterBound(this.params),
      new Set(
        named
          .flatMap(inputsOf)
          .map((input) => outRefString(input).toLowerCase()),
      ),
      (placed) => {
        for (const key of placed.passed) handed.add(key);
        refuseScripts([placed]);
      },
    );
    const {
      sendAllTo,
      after,
      knownUtxos,
      selectInputs,
      selectCollateral,
      selectChange,
    } = checked;
    if (sendAllTo !== undefined) refuseMarkedSweep(flat);
    const declared = (
      options as { [DECLARED_OUTPUTS]?: DeclaredOutputs } | undefined
    )?.[DECLARED_OUTPUTS];
    const payerInputs = (
      options as { [PAYER_INPUTS]?: ReadonlySet<string> } | undefined
    )?.[PAYER_INPUTS];
    // What is read and looked up is checked once found
    checkNetworks(this.network, [
      ...givenPayerEntries(source),
      ...(sendAllTo === undefined
        ? []
        : [{ role: "output" as const, address: sendAllTo }]),
      ...flat.flatMap(partEntries),
      ...knownUtxos.map((utxo) => utxoEntry(utxo)),
      ...after.flatMap((tx) => tx.outputs.map((utxo) => utxoEntry(utxo))),
    ]);
    // An output the transactions of `after` spend is gone after them
    const spentByAfter = spentByTransactions(after);
    refuseSpentOutRefs(flat, spentByAfter);
    // Time bounds become slots before any request, so a wrong interval costs no I/O
    const { parts: timed, warnings } = this.convertTimes(flat);
    // So is a second part of what a transaction holds once
    checkPartRepeats(timed);
    // And a collateral return asked for by a part and forbidden by the options
    if (options?.collateralReturn === false) refuseCollateralReturn(timed);
    const { fee, registeredPools, extraKeyWitnesses } = options ?? {};
    const { signal } = options ?? {};
    const canSelect = options?.canSelect && askedOnce(options.canSelect);
    throwIfAborted(signal);
    const emit = tracer(options?.trace);
    const known = new Map<string, Utxo>();
    // A snapshot's UTxOs are known before the lookups start, so a part may name one by out ref
    if (source.form === "snapshot")
      for (const utxo of source.snapshot.utxos) known.set(utxoKey(utxo), utxo);
    // So are the outputs of `after` and the UTxOs of `knownUtxos`, which the provider may not
    // know yet: every evaluator is handed those the transaction names
    for (const utxo of [
      ...after.flatMap((tx) => tx.outputs.map((output) => plainUtxo(output))),
      ...knownUtxos,
    ]) {
      const key = utxoKey(utxo);
      handed.add(key);
      if (!known.has(key)) known.set(key, utxo);
    }
    const governanceProvider =
      this.provider && (unwrapProvider(this.provider) as Provider);
    const prepared = await abortable(
      withDefaultGuardrails(timed, this.network, governanceProvider),
      signal,
    );
    // What spends those of the payer's UTxOs scripts lock is looked up with the parts, but for a
    // part that reads its script from an output `after` spends: what it would spend is left out
    const { spends = [], scriptMissing }: Partial<PayerRead> =
      source.form === "snapshot"
        ? setApart(
            source,
            (outRef) => spentByAfter.has(outRef),
            () => [
              ...source.snapshot.utxos,
              ...after.flatMap((tx) => [...tx.outputs, ...tx.read]),
              ...knownUtxos,
            ],
          )
        : {};
    const plutus = [...prepared, ...spends].some(runsPlutus);

    // The remaining reads start together.
    const paramsRead = this.loadParams();
    let fetched: string[] = [];
    const [params, costModels, payerRead, resolved] = await abortable(
      Promise.all([
        paramsRead,
        plutus
          ? this.loadCostModels().then((models) => models ?? [])
          : Promise.resolve([]),
        this.readSource(source, signal),
        resolveParts([...prepared, ...spends], {
          network: this.network,
          ...(this.cache && { provider: this.cache }),
          params: paramsRead,
          deposits: this.deposits,
          known,
          onFetch: (outRefs) => {
            fetched = outRefs;
          },
          onPlaced: refuseScripts,
          withdrawn: after.flatMap((tx) => Object.entries(tx.withdrawals)),
          ...(declared && { unread: declared.unread }),
        }),
      ]),
      signal,
    );
    const payer = payerRead.snapshot;
    // The copy a part was checked against stays the one the build knows
    for (const utxo of payer.utxos)
      if (!known.has(utxoKey(utxo))) known.set(utxoKey(utxo), utxo);
    // The caller's functions are handed these very objects, and the build goes on with them
    freeze([...payer.utxos, ...known.values()]);
    const ofParts = resolved.slice(0, prepared.length);
    const ofPayer = resolved.slice(prepared.length) as SpendPart[];
    const filled = ofParts.map((part) =>
      part.kind === "output" ? withMinCoin(part, params) : part,
    );
    // A deposit the parameters give is in them before anything is selected or priced
    refuseMissingDeposits(
      filled,
      params,
      new Set(registeredPools ?? []),
      this.params === undefined,
    );
    // The reference scripts the UTxOs of the parts hold are bounded before any input is selected:
    // past the bound, no balance is sought for a transaction no node takes
    const refScripts = partsRefScripts(ofParts, known, declared?.scriptSizes);
    if (refScriptsBeyond(refScripts))
      throw refScriptsTooLarge(
        refScripts,
        undefined,
        "the UTxOs its parts spend and read",
      );
    // Each out ref once, as the payer first lists it: a repeated entry is not selected twice
    const listed = new Set<string>();
    const payerUtxos = payer.utxos.filter((utxo) => {
      const key = utxoKey(utxo);
      if (listed.has(key)) return false;
      listed.add(key);
      return true;
    });
    // The payer's UTxOs after the transactions of `after`: their inputs gone, their change at
    // this build's change address added, as `utxosAfter` folds them
    const { kept, added } = foldTransactions(
      payerUtxos,
      after,
      (output) =>
        output.change === true && output.address === payer.changeAddress,
    );
    const selectable = [
      ...kept,
      ...added.map((output) => known.get(utxoKey(output))!),
    ];
    const spentCount = payerUtxos.length - kept.length;
    // How those of them that scripts lock are spent. One without a part for it is not selected, nor
    // one whose native script stays closed in the transaction's validity interval, whoever signs
    const unlocked = new Map<string, SpendPart>();
    const barred = new Map<string, BarredFor>();
    if (spends.length > 0 || scriptMissing !== undefined) {
      const changeOfAfter = new Set(
        after.flatMap((tx) =>
          tx.outputs.filter((output) => output.change).map(utxoKey),
        ),
      );
      const isChange = (utxo: Utxo) => changeOfAfter.has(utxoKey(utxo));
      const spendOf = spenderOf(ofPayer, isChange);
      const missingOf = spenderOf(scriptMissing, isChange);
      const interval = filled.find(
        (part): part is ValidityPart => part.kind === "validity",
      );
      for (const utxo of selectable) {
        const key = utxoKey(utxo);
        const part = spendOf(utxo);
        if (part?.witness.type === "key") continue;
        if (part === undefined) {
          if (missingOf(utxo)) barred.set(key, "scriptMissing");
        } else if (
          part.witness.type === "native" &&
          staysClosed(part.witness, interval)
        )
          barred.set(key, "timeLocked");
        else unlocked.set(key, part);
      }
    }
    // The filter is asked once per build and use, about collateral only when some may be put up;
    // its answers serve every balancing round
    const filteredFor = (use: SelectionUse) =>
      filteredBy(canSelect!, filled, selectable, use, unlocked);
    const payment = canSelect && filteredFor("payment");
    const filtered = payment && {
      payment,
      collateral:
        plutus || filled.some((part) => part.kind === "collateral")
          ? filteredFor("collateral")
          : NOTHING_FILTERED,
    };
    const { pool } = paymentPool(filled, selectable, {
      ...(payment && { refused: payment.refused }),
      unlocked,
      barred,
    });
    emit({
      type: "payer",
      changeAddress: payer.changeAddress,
      utxos: payerUtxos.length,
      selectable: pool.length,
    });
    if (fetched.length > 0) emit({ type: "fetched", outRefs: fetched });

    // Execution units: as given, or placeholders until evaluation fills them in. A Plutus script
    // is told by the position of its part, or by the out ref of the payer's UTxO it locks
    type ScriptKey = number | string;
    const given = new Map<ScriptKey, ExUnitsPrototype>();
    const open: ScriptKey[] = [];
    const mayRun = [
      ...filled.entries(),
      ...pool.map(
        (utxo) => [utxoKey(utxo), unlocked.get(utxoKey(utxo))] as const,
      ),
    ];
    for (const [key, part] of mayRun) {
      if (!part || !runsPlutus(part)) continue;
      const { redeemer } = (part as { witness: PlutusWitness }).witness;
      if (redeemer.exUnits) given.set(key, redeemer.exUnits);
      else open.push(key);
    }
    if (open.length > 0 && !this.evaluator)
      throw new TxBuildError(
        "MISSING_EVALUATOR",
        `${open.length} redeemer(s) have no execution units, and the builder has no evaluator`,
      );
    // The scripts of the parts share what a transaction may use among them; each of the payer's
    // UTxOs, few of which are selected, is priced at a share among all
    const isPart = (key: ScriptKey): key is number => typeof key === "number";
    const openParts = open.filter(isPart).length;
    const givenToParts = Array.from(given).flatMap(([key, each]) =>
      isPart(key) ? [each] : [],
    );
    const units = new Map(
      open.map((key) => [
        key,
        placeholderUnits(
          params,
          givenToParts,
          isPart(key) ? openParts : open.length,
        ),
      ]),
    );
    const evaluated = new Set<ScriptKey>();

    const context: BalanceContext = {
      params,
      costModels,
      changeAddress: payer.changeAddress,
      utxos: selectable,
      ...(filtered && { filtered }),
      ...(spentCount > 0 && { spentByAfter: spentCount }),
      ...(selectInputs && { coinSelection: selectInputs }),
      ...(selectCollateral && { collateralSelection: selectCollateral }),
      ...(selectChange && { changeSelection: selectChange }),
      ...(payerInputs !== undefined && { payerInputs }),
      ...(barred.size > 0 && { barred }),
      checkOutput: (part) => checkNetworks(this.network, partEntries(part)),
      ...(sendAllTo !== undefined && { sendAllTo }),
      known,
      ...(declared && { scriptSizes: declared.scriptSizes }),
      ...(fee !== undefined && { fee }),
      registeredPools: new Set(registeredPools ?? []),
      extraKeyWitnesses: extraKeyWitnesses ?? 0,
      ...(options?.topUpCollateral === false && { topUpCollateral: false }),
      ...(options?.collateralReturn === false && { collateralReturn: false }),
      serialize: (prototype: TransactionPrototype) => this.serialize(prototype),
      onRound: (priced) => emit({ type: "round", ...priced }),
    };

    // The collateral fallback of a CIP-30 payer is asked once per build, and only when no try to
    // balance does and the payer's own UTxOs did not cover the collateral of one whose units are
    // settled, alone or added to the given collateral inputs, which stay; and not while a lower fee
    // may do without it. An error that says more than a lack of collateral stands when it has none,
    // or too little
    let collateralAsked = false;
    const balanceRound = async (
      roundParts: TxPart[],
      own: Pick<BalanceContext, "unevaluated" | "unlocked" | "letIn">,
      mayAsk: boolean,
    ) => {
      try {
        return balance(roundParts, { ...context, ...own });
      } catch (error) {
        const { getCollateral } = payerRead;
        if (
          collateralAsked ||
          !mayAsk ||
          !getCollateral ||
          !lacksCollateral(error)
        )
          throw error;
        collateralAsked = true;
        try {
          context.collateralPool = await this.collateralFromWallet(
            getCollateral,
            roundParts,
            context,
            {
              known,
              payer: payer.utxos,
              canSelect,
              signal,
              spent: spentByAfter,
            },
          );
          return balance(roundParts, { ...context, ...own });
        } catch (asked) {
          throw stands(error, asked) ? error : asked;
        }
      }
    };

    const isEvaluated = (key: ScriptKey) =>
      given.has(key) || evaluated.has(key);
    /**
     * Balances a round, the units of the scripts not evaluated yet halved `halvings` times
     * @param letIn What is let in, and no more, of what is to be taken only when needed; left out:
     *   as much as the round needs
     * @returns with it the script each part of the round runs, and whether its fee is of
     *   placeholder units that may be made smaller
     */
    const roundAt = async (halvings = 0, letIn?: LetIn) => {
      const scriptOf = new Map<TxPart, ScriptKey>();
      const priced = <P extends TxPart>(part: P, key: ScriptKey): P => {
        const exUnits = units.get(key);
        const own = exUnits
          ? withExUnits(
              part,
              evaluated.has(key) ? exUnits : halved(exUnits, halvings),
            )
          : part;
        scriptOf.set(own, key);
        return own;
      };
      const left = open.filter((key) => !evaluated.has(key));
      /** Whether the units, and so the fee, may be made smaller */
      const reducible =
        left.length > 0 && halvings < NO_UNITS && fee === undefined;
      const balanced = await balanceRound(
        filled.map((part, i) => priced(part, i)),
        {
          ...(letIn && { letIn }),
          ...(left.length > 0 && {
            unevaluated: {
              parts: left.some(isPart),
              utxos: new Set(left.filter((key) => !isPart(key)) as string[]),
              whole: halvings === 0 && evaluated.size === 0,
            },
          }),
          ...(unlocked.size > 0 && {
            unlocked: new Map(
              Array.from(unlocked, ([key, part]) => [key, priced(part, key)]),
            ),
          }),
        },
        !reducible,
      );
      return {
        balanced,
        scriptOf,
        overstated:
          reducible &&
          balanced.assembled.redeemers.some(
            ({ part }) => !isEvaluated(scriptOf.get(part)!),
          ),
      };
    };
    /**
     * Whether the payer has something a transaction takes only when it cannot be made without it
     */
    const spares =
      filled.some(isWhenNeeded) ||
      (filtered !== undefined &&
        filtered.payment.last.size + filtered.collateral.last.size > 0);
    /** Whether another round may do what this one refuses: at a lower fee, or with more let in */
    const mayPass = (error: unknown) =>
      mayBeOverstated(error) ||
      (spares &&
        (TxBuildError.is(error, "INSUFFICIENT_FUNDS") ||
          TxBuildError.is(error, "EXUNITS_EXCEEDED") ||
          isTooManyPutUp(error)));
    /**
     * How the scripts failed at a fee of placeholder units. A script may refuse what only the
     * estimate makes, a fee past its own bound or an input selected for that fee, or take more
     * there than the units stated for it: they are run once more, at the fee without their units
     */
    let failed: unknown;
    /**
     * The next round. While some scripts have placeholder units, which overstate the fee, the first
     * try is at the highest ones, and lets in nothing of what is to be taken only when needed. When
     * that is refused, the round without any units says what the transaction needs for certain:
     * just that is let in at the estimates tried next, from the highest down, for the evaluator to
     * say what the scripts take. What is refused without any units is refused for certain: with the
     * error of the highest estimate when that is of the same kind, as its need is an upper bound
     */
    const nextRound = async () => {
      // A fee the caller gave does not depend on the units
      if (evaluated.size === open.length || fee !== undefined) return roundAt();
      let refused: unknown;
      if (failed === undefined)
        try {
          return await roundAt(0, nothingLetIn(filled));
        } catch (error) {
          if (!mayPass(error)) throw error;
          refused = error;
        }
      let least: Awaited<ReturnType<typeof roundAt>>;
      try {
        least = await roundAt(NO_UNITS);
      } catch (error) {
        if (!mayBeOverstated(error)) throw error;
        if (failed !== undefined) throw failed;
        if (spares)
          try {
            return await roundAt(0);
          } catch (first) {
            refused = first;
          }
        // What a wallet answered, asked for collateral in that round alone, is told by its error
        throw TxBuildError.is(refused, error.code) &&
          error.code !== "INSUFFICIENT_COLLATERAL"
          ? refused
          : error;
      }
      if (failed === undefined)
        for (const halvings of spares
          ? [0, ...PLACEHOLDER_HALVINGS]
          : PLACEHOLDER_HALVINGS)
          try {
            return await roundAt(halvings, least.balanced.letIn);
          } catch (error) {
            if (!mayPass(error)) throw error;
          }
      return least;
    };
    const refuseLost = (balanced: Balanced, cause?: unknown) =>
      refuseLostChange(
        balanced,
        // The version of a script the transaction runs is known for certain: it is read last
        [...(scriptMissing ?? []), ...resolved],
        {
          changeAddress: payer.changeAddress,
          ...(sendAllTo !== undefined && { sendAllTo }),
        },
        cause,
      );
    const finished = (balanced: Balanced) => {
      const built = this.finish(balanced, params, costModels, warnings, fee, {
        known,
        ...(declared && { stated: declared.scriptSizes }),
      });
      refuseLost(balanced);
      return built;
    };

    // The scripts of the parts are all evaluated in the first round, one of the payer's UTxOs in
    // the round that selects it first: such rounds are as many as those UTxOs at most, and not
    // counted
    let counted = 0;
    for (let round = 0; counted < MAX_EVALUATION_ROUNDS; round++) {
      const { balanced, scriptOf, overstated } = await nextRound();
      if (balanced.assembled.redeemers.length === 0 || !this.evaluator)
        return finished(balanced);

      const tx = this.serialize(balanced.assembled.prototype);
      // A serializer's answer that is no transaction is its own fault, not the scripts'
      if (this.serializer) this.txHashOf(tx);
      throwIfAborted(signal);
      let results: Map<string, ExUnitsPrototype>;
      try {
        results = await abortable(
          this.evaluate(tx, balanced, known, handed, costModels),
          signal,
        );
      } catch (error) {
        if (!TxBuildError.is(error, "EVALUATION_FAILED")) throw error;
        if (!overstated) {
          // Change that would be lost is told first, whatever the scripts fail for: a V1 script
          // fails for the inline datum of that very change
          refuseLost(balanced, failed ?? error);
          throw failed ?? error;
        }
        failed = error;
        continue;
      }
      emit({
        type: "evaluated",
        round,
        redeemers: builtRedeemers(balanced.assembled, (r) =>
          results.get(`${r.tag}:${r.index}`),
        ),
      });
      // Redeemers belong to the very part objects given to balancing
      const tooLow = unitsTooLow(
        balanced.assembled.redeemers,
        results,
        (part) => given.get(scriptOf.get(part)!),
      );
      if (tooLow && !overstated) throw tooLow;
      failed = tooLow;
      if (tooLow) continue;

      let settled = true;
      let selected = false;
      for (const redeemer of balanced.assembled.redeemers) {
        const key = scriptOf.get(redeemer.part)!;
        const result = results.get(`${redeemer.tag}:${redeemer.index}`);
        if (!result)
          throw new TxBuildError(
            "EVALUATION_FAILED",
            `the evaluator returned no execution units for ${redeemer.tag} redeemer ${redeemer.index}`,
            {
              part: redeemer.part.kind,
              label: redeemer.label,
              details: { tx, failures: [] },
            },
          );
        if (given.has(key)) continue;
        const current = units.get(key)!;
        if (!evaluated.has(key)) {
          units.set(key, result);
          evaluated.add(key);
          settled = false;
          if (!isPart(key)) selected = true;
        } else if (exceeds(result, current)) {
          units.set(key, maxUnits(result, current));
          settled = false;
        }
      }
      if (settled) return finished(balanced);
      if (!selected) counted++;
    }
    throw new TxBuildError(
      "EVALUATION_NOT_CONVERGED",
      `execution units did not settle within ${MAX_EVALUATION_ROUNDS} evaluation rounds`,
    );
  }

  /**
   * Reads a payer once, checking its network, and returns it as data: a wallet, an address (its
   * UTxOs through the provider), or a snapshot, which is converted without any request. For many
   * builds on one read. Each out ref is listed once: two entries for one out ref must hold the
   * same, and the same UTxO listed again is one.
   *
   * What it returns are UTxOs alone: for a build to select those a script locks, each is given back
   * as the part that spends it, `spend.native({ utxo, script })` or `spend.plutus(...)`. A snapshot
   * that holds such parts is a payer already, and is refused here rather than returned without
   * them.
   * @throws TxBuildError NETWORK_MISMATCH, MISSING_PAYER, INVALID_OPTION, WALLET_FAILED,
   *   PROVIDER_FAILED (the last three also for two entries that name one output and differ);
   *   MISSING_FETCHER when the UTxOs have to be read through a provider and there is none
   */
  async readPayer(payer: Payer): Promise<PayerSnapshot> {
    const { snapshot, spends } = await this.readGivenPayer(payer);
    if (spends)
      throw new TxBuildError(
        "INVALID_OPTION",
        "invalid payer: its utxos hold parts that spend them; such a snapshot has nothing to read, and is given to a build as it is",
        {
          details: {
            option: "payer",
            value: "spend",
            allowed: "a payer whose utxos are UTxOs alone",
          },
        },
      );
    return snapshot;
  }

  /**
   * `readPayer` with all a read gives: the snapshot, and for a CIP-30 api its collateral
   * fallback, which a build from that snapshot keeps
   */
  private async readGivenPayer(
    payer: Payer,
    signal?: AbortSignal,
  ): Promise<PayerRead> {
    const source = toPayerSource(payer);
    checkNetworks(this.network, givenPayerEntries(source));
    return this.readSource(source, signal);
  }

  /** Reads a payer whose given data was checked; its UTxOs from the provider past the cache */
  private readSource(
    source: PayerSource,
    signal?: AbortSignal,
  ): Promise<PayerRead> {
    return readPayerSource(source, {
      network: this.network,
      ...(this.cache && { provider: this.cache.fetcher }),
      ...(signal && { signal }),
    });
  }

  /**
   * Asks a CIP-30 payer for collateral, once: for the whole collateral the transaction calls
   * for, an upper estimate, also when given collateral inputs are topped up from the answer, and
   * returns the UTxOs of the answer that may be put up. Those become known to the build; without
   * a collateral return, only those holding lovelace alone, and the others are returned for the
   * build to leave out and to count in its error. The answer and the payer's UTxOs are one list
   * of the payer: an out ref both name must hold the same in both.
   * @throws TxBuildError INSUFFICIENT_COLLATERAL when the call fails or gives nothing usable, and
   *   for an answer that names an output the payer's UTxOs hold with other contents, the out ref
   *   named; NETWORK_MISMATCH for a UTxO of another network; ABORTED
   */
  private async collateralFromWallet(
    getCollateral: GetCollateral,
    parts: TxPart[],
    ctx: BalanceContext,
    options: {
      /** Every UTxO the build knows, which the usable ones join */
      known: Map<string, Utxo>;
      /** The payer's UTxOs, as the build read them */
      payer: readonly Utxo[];
      canSelect?: CanSelect;
      signal?: AbortSignal;
      /** The out refs the transactions of `after` spend, which are never put up */
      spent: ReadonlyMap<string, string>;
    },
  ): Promise<Utxo[]> {
    const { params } = ctx;
    // Priced without collateral: what is refused so, the wallet's does not mend, and it is not
    // asked
    const { fee } = balance(parts, {
      ...ctx,
      onRound: undefined,
      withoutCollateral: true,
    });
    const stated = parts.find(
      (p): p is Extract<TxPart, { kind: "collateralReturn" }> =>
        p.kind === "collateralReturn",
    )?.totalCollateral;
    let amount: bigint;
    if (stated !== undefined) amount = BigInt(stated);
    else {
      // With the bytes that collateral adds
      const most =
        ctx.fee ??
        fee + BigInt(params.minFeeA) * BigInt(collateralBytes(params));
      amount = (most * BigInt(params.collateralPercent) + 99n) / 100n;
      if (amount < 1n) amount = 1n;
    }
    // Collateral inputs given by parts stay, and count as available
    const given = parts.flatMap((p) =>
      p.kind === "collateral" ? [p.utxo!.value.lovelace] : [],
    );
    const refused = (message: string, cause?: unknown) =>
      new TxBuildError(
        "INSUFFICIENT_COLLATERAL",
        `${given.length > 0 ? "the given collateral inputs and " : ""}the payer's UTxOs cannot cover the collateral, and the wallet's getCollateral ${message}`,
        {
          details: {
            required: amount,
            available: given.reduce((total, coin) => total + coin, 0n),
          },
          ...(cause !== undefined && { cause }),
        },
      );

    throwIfAborted(options.signal);
    const answer = await abortable(
      attemptCall(() => getCollateral({ amount: coinCbor(amount) })),
      options.signal,
    );
    if (!answer.ok)
      throw refused(`failed: ${errorText(answer.error)}`, answer.error);
    let utxos: Utxo[];
    try {
      const { value } = answer;
      if (value === undefined || value === null) utxos = [];
      else if (!Array.isArray(value))
        throw new Error("the answer is not a list");
      else utxos = freeze(readPayerUtxos(value));
    } catch (error) {
      throw refused(
        `answered with what is not a list of UTxOs: ${errorText(error)}`,
        error,
      );
    }
    // The payer's lists are one list: an output its UTxOs hold is the same in the answer
    const listed = new Map(options.payer.map((utxo) => [utxoKey(utxo), utxo]));
    for (const utxo of utxos) {
      const held = listed.get(utxoKey(utxo));
      if (held !== undefined && utxoText(held) !== utxoText(utxo))
        throw refused(
          `names the output ${utxoKey(utxo)} as the payer's UTxOs do, and they differ`,
        );
    }
    checkNetworks(
      this.network,
      utxos.map((utxo) => utxoEntry(utxo)),
    );
    const { candidates, last } = collateralCandidates(
      parts,
      utxos.filter((utxo) => !options.spent.has(utxoKey(utxo))),
      options.canSelect,
    );
    // Without a collateral return a UTxO holding tokens cannot be put up
    const withoutReturn = ctx.collateralReturn === false;
    const usable = withoutReturn
      ? candidates.filter((utxo) => lovelaceOnly(utxo))
      : candidates;
    if (usable.length === 0)
      throw refused(
        utxos.length === 0
          ? `gave no UTxO for ${amount} lovelace`
          : candidates.length > 0
            ? `gave no UTxO that may be put up for ${amount} lovelace without a collateral return; UTxOs holding native assets cannot be collateral without a collateral return: give collateral inputs without assets, or drop \`collateralReturn: false\``
            : `gave no UTxO that may be put up for ${amount} lovelace`,
      );
    for (const utxo of usable)
      if (!options.known.has(utxoKey(utxo)))
        options.known.set(utxoKey(utxo), utxo);
    // Those to take last are left out at first, as those of the payer's own UTxOs are
    if (ctx.filtered && last.size > 0) {
      const { refused, last: listed } = ctx.filtered.collateral;
      ctx.filtered = {
        ...ctx.filtered,
        collateral: { refused, last: new Set([...listed, ...last]) },
      };
    }
    // Those holding tokens go along, for the build to leave out and name in its error
    return candidates;
  }

  /** The `params` option, else the provider's parameters, their numbers as numbers */
  private async loadParams(): Promise<Protocol> {
    if (this.params) return withNumbers(this.params);
    const { cache } = this;
    if (!cache) throw noParams("a build");
    let params: Protocol | null | undefined;
    try {
      // NaN asks providers for the latest epoch's parameters
      params = await cache.fetchProtocolParameters(Number.NaN);
    } catch (error) {
      throw new TxBuildError(
        "MISSING_PARAMETER",
        `fetching the protocol parameters failed: ${errorText(error)}`,
        { details: { parameter: "params" }, cause: error },
      );
    }
    if (params === undefined || params === null)
      throw new TxBuildError(
        "MISSING_PARAMETER",
        "the provider gave no protocol parameters; give the builder params",
        { details: { parameter: "params" } },
      );
    try {
      checkProtocol(params);
    } catch (error) {
      throw new TxBuildError(
        "MISSING_PARAMETER",
        `the provider gave protocol parameters that cannot be used: ${errorText(error)}; give the builder params`,
        { details: { parameter: "params" }, cause: error },
      );
    }
    return withNumbers(params);
  }

  /**
   * The `costModels` option, else the provider's cost models; undefined when there is no
   * provider or it gave none. A build then fails only if a Plutus script runs, where the script
   * data hash is taken.
   */
  private async loadCostModels(): Promise<number[][] | undefined> {
    if (this.costModels) return this.costModels;
    if (!this.cache) return undefined;
    try {
      return (await this.cache.fetchCostModels()) ?? undefined;
    } catch (error) {
      throw new TxBuildError(
        "MISSING_PARAMETER",
        `fetching the cost models failed: ${errorText(error)}`,
        { details: { parameter: "costModels" }, cause: error },
      );
    }
  }

  /**
   * Evaluates a transaction, keyed by redeemer pointer. The evaluator is first given the
   * builder's network and slot clock, and the cost models the script data hash is made from.
   * @param handed Out refs of the UTxOs given as data (`knownUtxos`, the outputs of `after`),
   *   which every evaluator gets
   */
  private async evaluate(
    tx: string,
    balanced: Balanced,
    known: ReadonlyMap<string, Utxo>,
    handed: ReadonlySet<string>,
    costModels: number[][],
  ): Promise<Map<string, ExUnitsPrototype>> {
    const evaluator = this.evaluator!;
    // A local evaluator takes every UTxO the build knows; any other resolves the inputs from
    // its chain, since a remote one may reject UTxOs that also exist there, and gets only those
    // given as data, which its chain may not have yet. It takes them as Mesh UTxOs
    const utxos = new Map<string, Utxo>();
    const { body } = balanced.assembled.prototype;
    for (const input of [
      ...body.inputs,
      ...(body.reference_inputs ?? []),
      ...(body.collateral ?? []),
    ]) {
      const key = `${input.transaction_id}#${input.index}`;
      const utxo = known.get(key);
      if (utxo && (evaluator.acceptsKnownUtxos || handed.has(key)))
        utxos.set(key, utxo);
    }
    let actions;
    try {
      evaluator.configure?.({
        network: evaluatorNetwork(this.network),
        slotConfig: this.network.slotConfig,
        costModels,
      });
      actions = await evaluator.evaluateTx(
        tx,
        Array.from(utxos.values(), (utxo) => toMeshUtxo(utxo)),
        [],
      );
    } catch (error) {
      const failures = ScriptEvaluationError.is(error)
        ? partFailures(error.failures, balanced.assembled.redeemers)
        : [];
      const [only] = failures.length === 1 ? failures : [];
      throw new TxBuildError(
        "EVALUATION_FAILED",
        `script evaluation failed: ${errorText(error)}`,
        {
          ...(only && { part: only.part, label: only.label }),
          details: { tx, failures },
          cause: error,
        },
      );
    }
    // The answer is checked before it is read: an evaluator from elsewhere may answer anything
    const problem = evaluationAnswerProblem(actions);
    if (problem !== undefined)
      throw new TxBuildError(
        "EVALUATION_FAILED",
        `script evaluation failed: the evaluator returned ${problem}`,
        {
          details: { tx, failures: [] },
          cause: new TypeError(`the evaluator returned ${problem}`),
        },
      );
    const results = new Map<string, ExUnitsPrototype>();
    for (const action of actions) {
      results.set(`${EVALUATOR_TAGS[action.tag]}:${action.index}`, {
        mem: BigInt(action.budget.mem).toString(),
        steps: BigInt(action.budget.steps).toString(),
      });
    }
    return results;
  }

  /**
   * The parts with the time bounds of validity parts converted to slots on the builder's
   * network, and the warning for a lower bound whose slot starts after the current time of the
   * local clock, which is read once, here, and only when there is a lower bound
   */
  private convertTimes(parts: readonly TxPart[]): {
    parts: TxPart[];
    warnings: BuildWarning[];
  } {
    const warnings: BuildWarning[] = [];
    let now: number | undefined;
    const converted = parts.map((part) => {
      if (part.kind !== "validity") return part;
      const resolved = resolveValidity(part, this.network);
      if (resolved.invalidBefore === undefined) return resolved;
      now ??= Date.now();
      const warning = validFromFuture(
        resolved.invalidBefore,
        this.network,
        now,
      );
      if (warning)
        warnings.push({
          ...warning,
          part: "validity",
          ...(part.label !== undefined && { label: part.label }),
        });
      return resolved;
    });
    return { parts: converted, warnings };
  }

  /**
   * The result of a build from its last balancing round: the transaction serialized, and what
   * the build decided as data
   * @param fee The fee the caller gave, if any
   */
  private finish(
    balanced: Balanced,
    params: Protocol,
    costModels: number[][],
    warnings: BuildWarning[],
    fee: bigint | undefined,
    scripts: {
      known: ReadonlyMap<string, Utxo>;
      stated?: ReadonlyMap<string, number>;
    },
  ): BuiltTxData {
    const { assembled } = balanced;
    const refScripts = countedRefScripts(
      assembled,
      scripts.known,
      scripts.stated,
    );
    if (refScriptsBeyond(refScripts)) throw refScriptsTooLarge(refScripts);
    const beyond = tooManyUnits(assembled, params);
    if (beyond) throw beyond;

    const prototype = assembled.prototype;
    let tx = this.serialize(prototype);
    if (this.serializer) {
      // Decoded first, so that an answer that is no transaction is UNSUPPORTED_SERIALIZER
      this.txHashOf(tx);
      // The hashes are taken from the prototype encoder's bytes; another serializer may lay out
      // the witness set or auxiliary data differently, so take them again from its own bytes
      const scriptDataHash = prototype.body.script_data_hash
        ? scriptDataHashOf(tx, assembled.languages, costModels)
        : undefined;
      const auxiliaryDataHash = prototype.body.auxiliary_data_hash
        ? auxiliaryDataHashOf(tx)
        : undefined;
      if (
        scriptDataHash !== prototype.body.script_data_hash ||
        auxiliaryDataHash !== prototype.body.auxiliary_data_hash
      ) {
        if (scriptDataHash) prototype.body.script_data_hash = scriptDataHash;
        if (auxiliaryDataHash)
          prototype.body.auxiliary_data_hash = auxiliaryDataHash;
        tx = this.serialize(prototype);
      }
    }

    const { body } = prototype;
    const txHash = this.txHashOf(tx);
    const inputs = new Map(
      balanced.parts.flatMap((p) =>
        p.kind === "spend" ? [[utxoKey(p.utxo!), p.utxo!] as const] : [],
      ),
    );
    const references = referencedUtxos(balanced.parts);

    // Output parts become the body's outputs in their order, so the body's i-th output is made
    // from the i-th output part
    const outputParts = balanced.parts.filter(
      (p): p is OutputPart => p.kind === "output",
    );
    const changeParts = new Set<TxPart>(balanced.change);
    const outputs = bodyOutputs(txHash, body).map((utxo, i): BuiltOutput => {
      const part = outputParts[i]!;
      return {
        ...utxo,
        ...(part.label !== undefined && { label: part.label }),
        ...(changeParts.has(part) && { change: true as const }),
      };
    });

    const validity = validityOf(body, this.network);
    // Parts with a redeemer function are reported with the data it returned for this transaction
    const computed = computedParts(assembled);
    // Collateral without a return is forfeited whole if a script fails
    const forfeited = collateralForfeited(body);
    return {
      tx,
      txHash,
      prototype,
      fee: balanced.fee,
      exUnits: totalExUnits(assembled),
      redeemers: builtRedeemers(assembled, (r) => r.exUnits, computed),
      inputs: body.inputs.map((i) =>
        inputs.get(`${i.transaction_id}#${i.index}`)!,
      ),
      selectedInputs: balanced.selected,
      // A reference input left unread by declared data has no UTxO to report
      referenceInputs: (body.reference_inputs ?? []).flatMap((i) => {
        const utxo = references.get(outRefString(i));
        return utxo ? [utxo] : [];
      }),
      outputs,
      change: outputs.filter((o) => o.change),
      ...(balanced.collateral && {
        collateral: {
          inputs: balanced.collateral.inputs,
          total: balanced.collateral.total,
          // The UTxO the return becomes if a script fails: the output after the body's own
          ...(body.collateral_return && {
            return: outputUtxo(
              txHash,
              body.outputs.length,
              body.collateral_return,
            ),
          }),
        },
      }),
      signers: txSigners(balanced.parts),
      ...(validity && { validity }),
      network: { name: this.network.name, networkId: this.network.networkId },
      warnings: [
        ...warnings,
        ...(forfeited ? [forfeited] : []),
        ...(fee !== undefined && balanced.minFee < balanced.fee
          ? [
              {
                code: "FEE_ABOVE_MINIMUM" as const,
                message: `the fee ${balanced.fee} is above the transaction's minimum fee ${balanced.minFee}; the difference is paid as fee`,
              },
            ]
          : []),
      ],
      parts: balanced.parts.map((part) => computed.get(part) ?? part),
    };
  }
}

/**
 * The lovelace a transaction's collateral forfeits: its stated total, else the lovelace of its
 * collateral inputs less that of its collateral return
 */
const collateralTotal = (
  body: TransactionPrototype["body"],
  collateral: readonly Utxo[],
): bigint => {
  if (body.total_collateral !== undefined && body.total_collateral !== null)
    return BigInt(body.total_collateral);
  const held = collateral.reduce(
    (total, utxo) => total + utxo.value.lovelace,
    0n,
  );
  return held - BigInt(body.collateral_return?.amount.coin ?? 0);
};

/**
 * Execution units to price a redeemer at before evaluation: an even share of what a
 * transaction may use beyond the given units, so the first balancing round over-provisions the
 * fee rather than falls short
 */
const placeholderUnits = (
  params: Protocol,
  given: readonly ExUnitsPrototype[],
  count: number,
): ExUnitsPrototype => {
  let mem = BigInt(params.maxTxExMem);
  let steps = BigInt(params.maxTxExSteps);
  for (const units of given) {
    mem -= BigInt(units.mem);
    steps -= BigInt(units.steps);
  }
  if (mem < 0n || steps < 0n)
    throw new TxBuildError(
      "EXUNITS_EXCEEDED",
      "the given execution units are more than a transaction may use",
      // The totals of the given units: the limits less what is left of them
      {
        details: {
          mem: BigInt(params.maxTxExMem) - mem,
          steps: BigInt(params.maxTxExSteps) - steps,
        },
      },
    );
  return {
    mem: (mem / BigInt(count)).toString(),
    steps: (steps / BigInt(count)).toString(),
  };
};

/**
 * Refuses a certificate whose amount the protocol parameters give when they lack it: a stake
 * registration or deregistration that states no amount (`legacyStakeRegistration`,
 * `legacyStakeDeregistration`) takes `keyDeposit`, the first registration of a pool `poolDeposit`
 * @param registeredPools The operators of pools already registered, which owe no deposit
 * @param read Whether the parameters were read from the provider, not given as `params`
 * @throws TxBuildError MISSING_PARAMETER (`params`), the field named in the message
 */
const refuseMissingDeposits = (
  parts: readonly TxPart[],
  params: Protocol,
  registeredPools: ReadonlySet<string>,
  read: boolean,
): void => {
  for (const part of parts) {
    if (part.kind !== "certificate") continue;
    const { certificate } = part;
    let field: "keyDeposit" | "poolDeposit";
    let what: string;
    if (
      (certificate.type === "STAKE_REGISTRATION" ||
        certificate.type === "STAKE_DEREGISTRATION") &&
      (certificate.value.coin === undefined || certificate.value.coin === null)
    ) {
      field = "keyDeposit";
      what =
        certificate.type === "STAKE_REGISTRATION"
          ? "a stake registration that states no deposit"
          : "a stake deregistration that states no refund";
    } else if (
      certificate.type === "POOL_REGISTRATION" &&
      !registeredPools.has(certificate.value.pool_params.operator)
    ) {
      field = "poolDeposit";
      what = `the first registration of pool ${certificate.value.pool_params.operator}`;
    } else continue;
    const value: unknown = params[field];
    if (value !== undefined && value !== null) continue;
    throw new TxBuildError(
      "MISSING_PARAMETER",
      `the ${field} protocol parameter is needed for ${what}, and ${
        read
          ? "the provider's protocol parameters have none: give the builder params that have it"
          : "the builder's params have none: give it there"
      }`,
      {
        part: part.kind,
        ...(part.label !== undefined && { label: part.label }),
        details: { parameter: "params" },
      },
    );
  }
};

/**
 * The UTxOs the parts read, by `txHash#index`: those of reference inputs and those reference
 * scripts are held in
 */
const referencedUtxos = (parts: readonly TxPart[]): Map<string, Utxo> => {
  const read = new Map<string, Utxo>();
  for (const part of parts) {
    if (part.kind === "referenceInput" && part.utxo)
      read.set(outRefString(part.input), part.utxo);
    if (!("witness" in part)) continue;
    const { witness } = part;
    if (
      (witness.type === "native" || witness.type === "plutus") &&
      witness.script.type === "reference" &&
      witness.script.utxo
    )
      read.set(outRefString(witness.script.input), witness.script.utxo);
  }
  return read;
};

/**
 * The warning for a lower bound whose slot starts after `now`, the time of the local clock;
 * undefined for one that has started
 */
const validFromFuture = (
  invalidBefore: string | number,
  network: NetworkConfig,
  now: number,
): BuildWarning | undefined => {
  const start = timeAt(network, BigInt(invalidBefore));
  return start > now
    ? {
        code: "VALID_FROM_FUTURE",
        message: `the transaction is valid from slot ${invalidBefore}, which starts in ${start - now} ms by the local clock; nodes refuse it until their tip reaches that slot`,
      }
    : undefined;
};

/** The holder of an address: its payment credential, or a Byron address itself */
const holderOf = (address: string) => {
  const parsed = Address.fromString(address);
  const credential = parsed ? paymentCredential(parsed) : undefined;
  return credential ? `${credential.type} ${credential.hash}` : address;
};

/**
 * The warning for collateral inputs of more than one holder, or of holders the collateral return
 * does not pay. The validity flag is outside the signed body, so whoever submits the transaction
 * can mark it as failing: the collateral inputs are then spent, and their holders get back only
 * what the return pays them. Each holder that loses is named by the address of its first
 * collateral input, with the lovelace it loses: those of its inputs, less what the return pays
 * it. Holders are told apart by payment credential, a Byron address by its text. One holder
 * whose return comes back to it is not warned: `collateral.total` is what it loses
 */
const collateralElsewhere = (
  inputs: readonly Utxo[],
  returned: Utxo | undefined,
): BuildWarning | undefined => {
  if (!returned || inputs.length === 0) return undefined;
  const to = holderOf(returned.address);
  const holders = new Map<
    string,
    { address: string; lovelace: bigint; tokens: boolean }
  >();
  for (const utxo of inputs) {
    const holder = holderOf(utxo.address);
    const held = holders.get(holder) ?? {
      address: utxo.address,
      lovelace: 0n,
      tokens: false,
    };
    held.lovelace += utxo.value.lovelace;
    held.tokens ||= Object.keys(utxo.value).length > 1;
    holders.set(holder, held);
  }
  if (holders.size === 1 && holders.has(to)) return undefined;
  const losses: string[] = [];
  for (const [holder, held] of holders) {
    const paid = holder === to;
    const lost = held.lovelace - (paid ? returned.value.lovelace : 0n);
    // The tokens of the inputs all go to the return, so only a holder it does not pay loses them
    const tokens = !paid && held.tokens;
    if (lost > 0n || tokens)
      losses.push(
        `${held.address} loses ${lost > 0n ? lost : 0n} lovelace${tokens ? " and the tokens of its inputs" : ""}`,
      );
  }
  if (losses.length === 0) return undefined;
  const listed =
    losses.length === 1
      ? losses[0]
      : `${losses.slice(0, -1).join(", ")} and ${losses[losses.length - 1]}`;
  return {
    code: "COLLATERAL_RETURN_ELSEWHERE",
    message: `the collateral return pays a payment credential that holds ${holders.has(to) ? "only some" : "none"} of the collateral inputs: if a script fails, ${listed}, however small the total collateral the body states; the validity flag is not signed, so whoever submits the transaction can mark it as failing`,
  };
};

/** The warning for a body that puts up collateral and has no collateral return */
const collateralForfeited = (
  body: TransactionPrototype["body"],
): BuildWarning | undefined =>
  (body.collateral?.length ?? 0) > 0 && !body.collateral_return
    ? {
        code: "COLLATERAL_FORFEITED",
        message: `the transaction has no collateral return: all of its collateral${body.total_collateral ? `, ${body.total_collateral} lovelace,` : ""} is forfeited if a script fails`,
      }
    : undefined;

/** The address bytes an output is written with, in hex, read from its CBOR as given */
const writtenAddress = (output: Serialization.TransactionOutput) => {
  const reader = new CborReader(output.toCbor());
  if (reader.peekState() === Serialization.CborReaderState.StartArray) {
    reader.readStartArray();
    return Buffer.from(reader.readByteString()).toString("hex");
  }
  const length = reader.readStartMap();
  for (let i = 0; length === null || i < length; i++) {
    if (reader.readInt() === 0n)
      return Buffer.from(reader.readByteString()).toString("hex");
    reader.skipValue();
  }
  return undefined;
};

/**
 * What a decoded body holds that the value decoder takes and a ledger does not, in words that
 * quote nothing of it; undefined for none: a negative fee, a token quantity of zero in an output
 * or the mint, an out ref named twice in one set, an output address with bytes after the
 * address they hold
 */
const unreadForm = (
  body: Serialization.TransactionBody,
): string | undefined => {
  if (body.fee() < 0n) return "its fee is negative";
  const returned = body.collateralReturn();
  const outputs: [string, Serialization.TransactionOutput][] = [
    ...body
      .outputs()
      .map((output, i): [string, typeof output] => [`output ${i}`, output]),
    ...(returned
      ? [["its collateral return", returned] as [string, typeof returned]]
      : []),
  ];
  for (const [name, output] of outputs) {
    for (const quantity of output.amount().multiasset()?.values() ?? [])
      if (quantity === 0n) return `${name} holds a token in a quantity of zero`;
    if (writtenAddress(output) !== output.address().toBytes().toLowerCase())
      return `the address of ${name} has bytes after the address they hold`;
  }
  for (const quantity of body.mint()?.values() ?? [])
    if (quantity === 0n) return "its mint holds a token in a quantity of zero";
  const sets: [
    string,
    readonly Serialization.TransactionInput[] | undefined,
  ][] = [
    ["inputs", body.inputs().values()],
    ["collateral inputs", body.collateral()?.values()],
    ["reference inputs", body.referenceInputs()?.values()],
  ];
  for (const [name, inputs] of sets) {
    const seen = new Set<string>();
    for (const input of inputs ?? []) {
      const ref = `${input.transactionId()}#${input.index()}`;
      if (seen.has(ref)) return `its ${name} name one output twice`;
      seen.add(ref);
    }
  }
  return undefined;
};

const FROM_CBOR_OPTIONS_ALLOWED = "an object { knownUtxos?, blind? }";

/** The reads of `fromCbor` that run at the same time, at most */
const READS_AT_ONCE = 8;

/** The error for a witness inside a transaction that is not of its body */
const notOfBody = (keyHash: string | undefined) =>
  new TxPlanError(
    "INVALID_WITNESS",
    `the transaction holds a signature of key ${keyHash} that is not of its body: it was made for another transaction, or the body was changed after it`,
    {
      details: {
        reason: "wrongBody",
        argument: 0,
        ...(keyHash !== undefined && { keyHash }),
      },
    },
  );

/**
 * The vkey and bootstrap witnesses a transaction came with, each verified against its body, a key
 * whose witness stands twice held once: every copy verifies, whatever its place
 * @throws TxPlanError INVALID_WITNESS (`wrongBody`) for one that is not of the body
 */
const verifiedWitnesses = async (given: RawItems): Promise<KeyWitness[]> => {
  await Crypto.ready();
  const came = [
    ...(given.witnessSet.vkeys?.witnesses ?? []),
    ...(given.witnessSet.bootstraps?.witnesses ?? []),
  ];
  for (const witness of came)
    if (!verifies(witness, given.txId)) throw notOfBody(witness.keyHash);
  return newWitnesses(came);
};

/**
 * The redeemers of a transaction read from its bytes, the data of each as the transaction carries
 * it; the prototype lists them in the order of the decoded witness set
 */
const redeemersOf = (
  prototype: TransactionPrototype,
  raw: RawTx,
): BuiltRedeemer[] => {
  const decoded = raw.witnesses.redeemers()?.values() ?? [];
  return (prototype.witness_set.redeemers ?? []).map((r, i) => ({
    tag: r.tag.type,
    index: Number(r.index),
    exUnits: {
      mem: BigInt(r.ex_units.mem),
      steps: BigInt(r.ex_units.steps),
    },
    data: decoded[i]!.data().toCbor().toString(),
  }));
};

/** An address the value decoder reads, standing in for a Byron address while it reads an output */
const STAND_IN = Address.fromBytes(HexBlob(`60${"00".repeat(28)}`));

/**
 * The transaction as a value, from its parts decoded once. The value decoder writes every output
 * address in bech32, which a Byron address has no form in: such an output is read with a
 * stand-in address, and its address is then the base58 text `outputs` shows
 * @param outputs The outputs, read from the same body
 */
const prototypeOf = (
  raw: RawTx,
  outputs: readonly Utxo[],
  collateralReturn: Utxo | undefined,
): TransactionPrototype => {
  const decoded = raw.body.outputs();
  const returned = raw.body.collateralReturn();
  const isByron = (output: Serialization.TransactionOutput) =>
    output.address().asByron() !== undefined;
  const byron = decoded.some(isByron) || (returned && isByron(returned));
  const standIn = (output: Serialization.TransactionOutput) => {
    if (!isByron(output)) return output;
    const copy = new Serialization.TransactionOutput(STAND_IN, output.amount());
    const datum = output.datum();
    if (datum) copy.setDatum(datum);
    const scriptRef = output.scriptRef();
    if (scriptRef) copy.setScriptRef(scriptRef);
    return copy;
  };
  // With a Byron output, the body is read through a view whose outputs stand in for those at
  // Byron addresses; every other member is the decoded body's, which is not changed
  const read = byron
    ? new Proxy(raw.body, {
        get: (target, name) => {
          if (name === "outputs") {
            const shown = decoded.map(standIn);
            return () => shown;
          }
          if (name === "collateralReturn") {
            const shown = returned && standIn(returned);
            return () => shown;
          }
          const member: unknown = Reflect.get(target, name, target);
          return typeof member === "function" ? member.bind(target) : member;
        },
      })
    : raw.body;
  // The converter reads these four members of a transaction: each gives a part decoded once,
  // where the transaction's own would decode it again
  const prototype = transactionPrototypeFromCardano({
    body: () => read,
    witnessSet: () => raw.witnesses,
    auxiliaryData: () => raw.auxiliaryData,
    isValid: () => raw.isValid,
  } as unknown as Transaction);
  if (!byron) return prototype;
  prototype.body.outputs.forEach((output, i) => {
    output.address = outputs[i]!.address;
  });
  if (prototype.body.collateral_return && collateralReturn)
    prototype.body.collateral_return.address = collateralReturn.address;
  return prototype;
};

/**
 * The outputs of a decoded transaction, its collateral return and the transaction as a value,
 * as `fromCbor` shows them: an inline datum and a reference script keep their bytes. A plan's
 * record works out a step's prototype again from its bytes with it
 */
export const readTxValue = (
  raw: RawTx,
): {
  prototype: TransactionPrototype;
  outputs: Utxo[];
  collateralReturn: Utxo | undefined;
} => {
  const decoded = raw.body.outputs();
  const outputs = decoded.map((output, i) => outputAsUtxo(raw.txId, i, output));
  const returned = raw.body.collateralReturn();
  const collateralReturn =
    returned && outputAsUtxo(raw.txId, decoded.length, returned);
  return {
    prototype: prototypeOf(raw, outputs, collateralReturn),
    outputs,
    collateralReturn,
  };
};

/** A signer given in place of the options of `fromCbor` */
const SIGNER_IN_PLACE = {
  is: givenAsSigner,
  hint: "a signer is given to sign() of the object it returns",
};

/**
 * TX_TOO_LARGE for a transaction whose spent and reference inputs hold more reference scripts than
 * a node takes in one, of `size` bytes, or more where not every UTxO is known
 * @param why As `refScriptsBeyond` gives it of `size`
 * @param whose What holds them, in place of the spent and reference inputs `why` names
 */
const refScriptsTooLarge = (
  size: number,
  why = refScriptsBeyond(size)!,
  whose = "the transaction's spent and reference inputs",
) =>
  new TxBuildError(
    "TX_TOO_LARGE",
    why.replace(/^its spent and reference inputs/, whose),
    {
      details: {
        size,
        maxTxSize: MAX_REF_SCRIPT_BYTES,
        cause: "referenceScripts",
      },
    },
  );

/**
 * A transaction `fromCbor` does not take. A private key may be given there by mistake, so the
 * message and `details.value` name only its JavaScript type, never the value
 * @param message Why, in words that quote nothing of what was given
 */
const refusedTx = (txCbor: unknown, message: string, cause?: unknown) =>
  new TxBuildError("INVALID_OPTION", message, {
    details: {
      option: "tx",
      value: typeOf(txCbor),
      allowed: "a transaction in CBOR hex",
    },
    ...(cause !== undefined && { cause }),
  });

/** An out ref of a transaction body */
type BodyOutRef = { transaction_id: string; index: number };

/** The key of an out ref of a body, as `utxoKey` writes the out ref of a UTxO */
const bodyOutRefKey = (input: BodyOutRef) =>
  `${input.transaction_id.toLowerCase()}#${input.index}`;

/**
 * Every address the body of a transaction names beside its inputs, and the network id it states,
 * as entries of the network check
 * @param networkId The network id the body states, if it states one
 */
const bodyEntries = (
  body: TransactionPrototype["body"],
  outputs: readonly Utxo[],
  collateralReturn: Utxo | undefined,
  networkId: number | undefined,
): NetworkEntry[] => [
  ...(networkId === undefined ? [] : [{ role: "body" as const, networkId }]),
  ...outputs.map((utxo) => ({
    role: "output" as const,
    address: utxo.address,
  })),
  ...(collateralReturn
    ? [
        {
          role: "collateralReturn" as const,
          address: collateralReturn.address,
        },
      ]
    : []),
  ...Object.keys(body.withdrawals ?? {}).map((address) => ({
    role: "withdrawal" as const,
    address,
  })),
  ...(body.certs ?? []).flatMap((certificate) =>
    certificate.type === "POOL_REGISTRATION"
      ? [
          {
            role: "rewardAccount" as const,
            address: certificate.value.pool_params.reward_account,
          },
        ]
      : [],
  ),
  ...(body.voting_proposals ?? []).flatMap((proposal) => [
    { role: "rewardAccount" as const, address: proposal.reward_account },
    ...(proposal.governance_action.type === "TREASURY_WITHDRAWALS_ACTION"
      ? Object.keys(proposal.governance_action.value.withdrawals).map(
          (address) => ({ role: "rewardAccount" as const, address }),
        )
      : []),
  ]),
];

/**
 * The validity interval of a transaction body, with the bounds it has, in slots and in the POSIX
 * milliseconds those slots start at; undefined without either bound
 */
const validityOf = (
  body: TransactionPrototype["body"],
  network: NetworkConfig,
): BuiltTxData["validity"] => {
  const before = body.validity_start_interval;
  const hereafter = body.ttl;
  if (
    (before === undefined || before === null) &&
    (hereafter === undefined || hereafter === null)
  )
    return undefined;
  const validity: NonNullable<BuiltTxData["validity"]> = {};
  if (before !== undefined && before !== null) {
    validity.invalidBefore = Number(before);
    validity.from = timeAt(network, BigInt(before));
  }
  if (hereafter !== undefined && hereafter !== null) {
    validity.invalidHereafter = Number(hereafter);
    validity.until = timeAt(network, BigInt(hereafter));
  }
  return validity;
};
