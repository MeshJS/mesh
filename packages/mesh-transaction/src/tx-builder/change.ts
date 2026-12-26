import type {
  PlutusDataVariant,
  Protocol,
  TransactionOutputPrototype,
} from "@meshsdk/common";
import { plutusDataVariantToCardano } from "@meshsdk/core-cst";

import type { OutputParams } from "./parts/output";
import type {
  Assets,
  OutputDatumInput,
  OutputPart,
  Utxo,
  ValueInput,
} from "./parts/types";
import type { PartOutput, StrategyOptions } from "./selection";
import type { Value } from "./value";
import { TxBuildError } from "./errors";
import { coversMinCoin, outputMinCoin, outputSize, valueSize } from "./fee";
import { TxPartError } from "./parts/errors";
import { freeze } from "./parts/normalize";
import { output, toDatum, toValue } from "./parts/output";
import { isPromise } from "./parts/shape";
import {
  addValues,
  coinValue,
  emptyValue,
  fromMultiAsset,
  subtractValues,
  toAssets,
  toMultiAsset,
  toValuePrototype,
} from "./value";

/** What `changeSelection` is called with */
export type ChangeContext = {
  /** All the change: what is left over the outputs of the parts, deposits and the fee */
  readonly change: Assets;
  /** The payer's change address, where the rest goes when nothing says otherwise */
  readonly changeAddress: string;
  /** Every input, and whether a part names it or selection took it from the payer */
  readonly inputs: readonly {
    readonly utxo: Utxo;
    readonly from: "part" | "selection";
    readonly label?: string;
  }[];
  /** Outputs of the parts, in order */
  readonly outputs: readonly PartOutput[];
  /**
   * The payer's UTxOs this transaction leaves unspent, in the order of their out refs: what the
   * wallet keeps beside the change
   */
  readonly unspent: readonly Utxo[];
  /** The round of balancing, from 0 */
  readonly round: number;
  /** The fee of this round, which `change` is less of already */
  readonly fee: bigint;
  /**
   * A script of the transaction is not evaluated yet: the fee is an estimate, most often far too
   * high, and `change` is less by the difference. When the answer cannot be made of it, the
   * function is asked again at a lower fee
   */
  readonly feeIsEstimate: boolean;
  /** The build's protocol parameters, as a frozen copy */
  readonly params: Protocol;
};

/** An output made from the change, written as `output()` takes one */
export type ChangeOutput = Omit<
  OutputParams,
  "address" | "change" | "datum"
> & {
  /** Without one, the payer's change address */
  address?: string;
  datum?: OutputDatumInput;
  /**
   * `true`: a wish. The output is left out when the change does not cover it and what the rest
   * needs, when its lovelace is below what an output must hold or its value larger than one can
   * hold, or when the transaction has no room for it; no input is ever selected for it. Without the
   * mark inputs are selected for the lovelace it lacks, and an output that cannot be made fails the
   * build
   */
  optional?: boolean;
};

/** Where the rest of the change goes */
export type ChangeRest = (
  | {
      /** An output of the parts, by its label or its position */
      output: string | number;
      address?: never;
      datum?: never;
      label?: never;
    }
  | {
      output?: never;
      /** Without one, the payer's change address */
      address?: string;
      datum?: OutputDatumInput;
      /** Of the first output, when the tokens take several */
      label?: string;
    }
) & {
  /**
   * `true`: what the builder took from the payer may go there too. Without it a rest that goes to
   * another address than the payer's change address is INVALID_SELECTION as soon as selection has
   * added an input, or a withdrawal with `when: "needed"` was made: the payer's surplus would leave
   * the payer unseen
   */
  payerFunds?: boolean;
};

/** What to set apart from the change; all that is not named here is the rest */
export type ChangeAllocation = {
  /**
   * Added to outputs of the parts, each named by its label or its position. Without lovelace, an
   * output gets as much more as the tokens make it need
   */
  add?: readonly { output: string | number; value: ValueInput }[];
  /** New outputs, after those of the parts, in this order */
  create?: readonly ChangeOutput[];
  /**
   * Where the rest goes: into an output of the parts, or into outputs of its own, the last of the
   * transaction, as many as its tokens take. Without it, into the output with `change: true`, else
   * to the payer's change address
   */
  rest?: ChangeRest;
};

/**
 * Divides the change. Called in every round that leaves some, so it keeps no state. The fee is
 * taken from the rest, so the answer never has to add up to the change.
 */
export type SelectChange = (context: ChangeContext) => ChangeAllocation;

/** A strategy for the change with a name */
export type ChangeSelector = {
  /** With its options, what the JSON of a builder knows the strategy by */
  readonly name: string;
  readonly options?: StrategyOptions;
  readonly selectChange: SelectChange;
};

/** The largest quantity of lovelace or of a token one output can hold */
const MAX_QUANTITY = 2n ** 64n - 1n;

/** The largest lovelace quantity, to size values whatever lovelace they end up holding */
const MAX_COIN = MAX_QUANTITY.toString();

const isEmpty = (value: Value) => value.coin === 0n && value.assets.size === 0;

/** Bytes of a CBOR head carrying a number: an integer's value, or a string's or a map's length */
const headBytes = (n: bigint): number =>
  n < 24n ? 1 : n < 0x100n ? 2 : n < 0x10000n ? 3 : n < 0x100000000n ? 5 : 9;

/** Bytes of a CBOR byte string written from hex: its head and its bytes */
const hexStringBytes = (hex: string): number => {
  const length = Math.ceil(hex.length / 2);
  return headBytes(BigInt(length)) + length;
};

/** Bytes of a value's array head and of its lovelace, the most an output can hold */
const VALUE_HEAD_BYTES = 1 + headBytes(BigInt(MAX_COIN));

/** Hex characters of a policy id at the start of a unit */
const POLICY_HEX = 56;

/**
 * What a bundle's size is worked out from: how many policies it holds, its last policy and how
 * many of its tokens that one has, and the bytes of everything else but the value's heads: the
 * policy ids, the names, the quantities, and the heads of the maps of names of the policies
 * before the last
 */
type BundleBytes = {
  policies: number;
  policy: string;
  inPolicy: number;
  bytes: number;
};

const NO_BYTES: BundleBytes = {
  policies: 0,
  policy: "",
  inPolicy: 0,
  bytes: 0,
};

/** A bundle's figures with one more token, which sorts after all of its own */
const withToken = (
  bundle: BundleBytes,
  unit: string,
  quantity: bigint,
): BundleBytes => {
  const policy = unit.slice(0, POLICY_HEX);
  // A negative quantity is written as -1 - n, which takes no more bytes than its magnitude
  const token =
    hexStringBytes(unit.slice(POLICY_HEX)) +
    headBytes(quantity < 0n ? -quantity : quantity);
  if (bundle.policies > 0 && policy === bundle.policy)
    return {
      ...bundle,
      inPolicy: bundle.inPolicy + 1,
      bytes: bundle.bytes + token,
    };
  return {
    policies: bundle.policies + 1,
    policy,
    inPolicy: 1,
    bytes:
      bundle.bytes +
      (bundle.policies > 0 ? headBytes(BigInt(bundle.inPolicy)) : 0) +
      hexStringBytes(policy) +
      token,
  };
};

/**
 * A bundle's size, never below the size of its value serialized with the most lovelace: the
 * array head, the lovelace, the head of the map of policies, and the head of the last policy's
 * map of names, beside the bytes counted as tokens are added. Each head is the size its count
 * takes; quantities at the size of their magnitude, names and ids rounded up to whole bytes.
 */
const bundleBytes = (bundle: BundleBytes): number =>
  VALUE_HEAD_BYTES +
  headBytes(BigInt(bundle.policies)) +
  bundle.bytes +
  headBytes(BigInt(bundle.inPolicy));

/**
 * VALUE_TOO_LARGE for a token the inputs bring more of than one output can hold: no output can
 * take it, however the tokens are split. Its size is that of a value holding the token alone,
 * the quantity written as a CBOR big number
 */
const tooMuchOf = (unit: string, quantity: bigint, maxValSize: number) =>
  new TxBuildError(
    "VALUE_TOO_LARGE",
    `token ${unit} comes to ${quantity} over the transaction's inputs, more than one output can hold (${MAX_QUANTITY}); spend fewer of the UTxOs that hold it: leave some out with canSelect, or name the inputs to spend`,
    {
      details: {
        size:
          bundleBytes(withToken(NO_BYTES, unit, 0n)) +
          hexStringBytes(quantity.toString(16)),
        maxValSize,
      },
    },
  );

/**
 * Splits tokens into bundles each fitting in an output, in unit order so that a policy's tokens
 * stay together as far as possible. A bundle fits when its value, with the most lovelace an
 * output can hold, takes at most `maxValSize` bytes; a token that does not fit on its own, or
 * whose quantity is more than an output can hold, is VALUE_TOO_LARGE.
 *
 * In one pass: the bundle's size is estimated as tokens are added, never below its serialized
 * size, and the bundle is serialized to be measured only when the estimate is above
 * `maxValSize`.
 */
export const bundleTokens = (
  assets: ReadonlyMap<string, bigint>,
  maxValSize: number,
): Map<string, bigint>[] => {
  const bundles: Map<string, bigint>[] = [];
  let current = new Map<string, bigint>();
  let figures = NO_BYTES;
  const sizeOf = (multiasset: ReturnType<typeof toMultiAsset>) =>
    valueSize({ coin: MAX_COIN, multiasset });
  // The serialized size of the current bundle with one more token, which sorts after its own
  const sizeWith = (unit: string, quantity: bigint) => {
    const multiasset = toMultiAsset(current) ?? {};
    (multiasset[unit.slice(0, POLICY_HEX)] ??= {})[unit.slice(POLICY_HEX)] =
      quantity.toString();
    return sizeOf(multiasset);
  };
  for (const unit of Array.from(assets.keys()).sort()) {
    const quantity = assets.get(unit)!;
    // Quantities are sums over inputs: this is where one first has to fit an output
    if (quantity > MAX_QUANTITY) throw tooMuchOf(unit, quantity, maxValSize);
    const grown = withToken(figures, unit, quantity);
    if (
      current.size > 0 &&
      bundleBytes(grown) > maxValSize &&
      sizeWith(unit, quantity) > maxValSize
    ) {
      bundles.push(current);
      current = new Map([[unit, quantity]]);
      figures = withToken(NO_BYTES, unit, quantity);
    } else {
      current.set(unit, quantity);
      figures = grown;
    }
    if (current.size === 1 && bundleBytes(figures) > maxValSize) {
      const size = sizeOf(toMultiAsset(current));
      if (size > maxValSize)
        throw new TxBuildError(
          "VALUE_TOO_LARGE",
          `token ${unit} does not fit in an output on its own`,
          { details: { size, maxValSize } },
        );
    }
  }
  if (current.size > 0) bundles.push(current);
  return bundles;
};

/** What an output part holds, its lovelace filled in */
const heldBy = (part: OutputPart): Value =>
  fromMultiAsset(
    part.output.amount.multiasset,
    BigInt(part.output.amount.coin!),
  );

/** The outputs of the parts, in order, as `coinSelection` and `changeSelection` see them */
export const partOutputsOf = (outputs: readonly OutputPart[]): PartOutput[] =>
  outputs.map((part, index) => ({
    index,
    address: part.output.address,
    value: toAssets(heldBy(part)),
    ...(part.label !== undefined && { label: part.label }),
    ...(part.change && { change: true as const }),
  }));

/** An output part holding a value, with its datum worked out when it is a function */
const holding = (part: OutputPart, value: Value, fee: bigint): OutputPart => {
  const { datum, ...kept } = part;
  const given = datum?.build(
    Object.freeze({ value: Object.freeze(toAssets(value)), fee }),
  );
  if (isPromise(given))
    throw new TxPartError(
      "INVALID_DATA",
      part.kind,
      "the datum function returned a promise: it must be synchronous",
      part.label,
    );
  const worked = datum && toDatum(about(part), given!);
  return freeze({
    ...kept,
    output: {
      ...part.output,
      amount: toValuePrototype(value),
      ...(worked && { plutus_data: worked.plutus_data }),
    },
    ...(worked?.embeddedDatum && { embeddedDatum: worked.embeddedDatum }),
  });
};

/** How often an output is given more lovelace for a datum that grows with it */
const MAX_TOP_UPS = 20;

/** Whether an output holds more than its part gave it */
const holdsMore = (part: OutputPart, held: OutputPart) =>
  !isEmpty(subtractValues(heldBy(held), heldBy(part)));

/** Bytes of a datum the transaction publishes among its witnesses */
const embeddedBytes = (data: PlutusDataVariant): number =>
  (data.type === "CBOR" ? data.hex : plutusDataVariantToCardano(data).toCbor())
    .length / 2;

const prototypeOf = (part: OutputPart) =>
  part.output as TransactionOutputPrototype;

const about = (part: OutputPart) => ({
  part: part.kind,
  ...(part.label !== undefined && { label: part.label }),
});

const belowMinCoin = (part: OutputPart, coin: bigint, minCoin: bigint) =>
  new TxBuildError(
    "OUTPUT_BELOW_MIN_COIN",
    `the output holds ${coin} lovelace, less than the ${minCoin} it needs`,
    { ...about(part), details: { coin, minCoin } },
  );

/** VALUE_TOO_LARGE for an output whose value no output can hold; undefined when one can */
const tooLargeValue = (
  part: OutputPart,
  maxValSize: number,
  hint = "",
): TxBuildError<"VALUE_TOO_LARGE"> | undefined => {
  for (const [unit, quantity] of heldBy(part).assets)
    if (quantity > MAX_QUANTITY) return tooMuchOf(unit, quantity, maxValSize);
  const size = valueSize(prototypeOf(part).amount);
  return size > maxValSize
    ? new TxBuildError(
        "VALUE_TOO_LARGE",
        `the output's value is larger than the ${maxValSize} bytes allowed${hint}`,
        { ...about(part), details: { size, maxValSize } },
      )
    : undefined;
};

const refuseTooLarge = (...value: Parameters<typeof tooLargeValue>) => {
  const error = tooLargeValue(...value);
  if (error) throw error;
};

/**
 * An output part with its lovelace: the least it needs when it states none
 * @throws TxBuildError OUTPUT_BELOW_MIN_COIN, VALUE_TOO_LARGE
 */
export const withMinCoin = (part: OutputPart, params: Protocol): OutputPart => {
  const given = part.output.amount.coin;
  // An output fragment differs from an output only in its optional lovelace
  const filled = structuredClone(part.output) as TransactionOutputPrototype;
  filled.amount.coin = given ?? "0";
  const required = outputMinCoin(filled, params.coinsPerUtxoSize);
  if (given === undefined) filled.amount.coin = required.toString();
  else if (!coversMinCoin(filled, params.coinsPerUtxoSize))
    throw belowMinCoin(part, BigInt(given), required);
  const sized =
    given === undefined
      ? freeze({ ...part, output: filled as OutputPart["output"] })
      : part;
  refuseTooLarge(sized, params.maxValSize);
  return sized;
};

/**
 * The outputs change holding these tokens takes, made like `like`, each holding the least
 * lovelace it needs: one output per bundle of tokens that fits, or one without tokens when there
 * are none; its label is of the first alone
 */
const leastChange = (
  assets: Map<string, bigint>,
  like: OutputPart,
  params: Protocol,
) => {
  const bundles =
    assets.size > 0 ? bundleTokens(assets, params.maxValSize) : [];
  const { label, ...unlabelled } = like;
  const outputs = (
    bundles.length > 0 ? bundles : [new Map<string, bigint>()]
  ).map((bundle, i) => {
    const multiasset = toMultiAsset(bundle);
    return {
      ...unlabelled,
      output: {
        ...like.output,
        amount: { coin: "0", ...(multiasset && { multiasset }) },
      },
      ...(i === 0 && label !== undefined && { label }),
    };
  });
  const mins = outputs.map((o) =>
    outputMinCoin(prototypeOf(o), params.coinsPerUtxoSize),
  );
  outputs.forEach((o, i) => {
    o.output.amount.coin = mins[i]!.toString();
  });
  return { outputs, mins, needed: mins.reduce((a, b) => a + b, 0n) };
};

/**
 * Outputs returning the change, made like `like`: one, or more when its tokens do not fit in one.
 * Each holds the least lovelace it needs, the first one the rest. Returns the lovelace missing
 * when the change cannot cover that.
 */
const makeChange = (
  change: Value,
  like: OutputPart,
  params: Protocol,
): OutputPart[] | { missing: bigint } => {
  if (isEmpty(change)) return [];
  const { outputs, mins, needed } = leastChange(change.assets, like, params);
  if (change.coin < needed) return { missing: needed - change.coin };
  outputs[0]!.output.amount.coin = (mins[0]! + change.coin - needed).toString();
  // The extra lovelace can only lengthen the first output's encoding by a few bytes
  const first = prototypeOf(outputs[0]!);
  if (!coversMinCoin(first, params.coinsPerUtxoSize))
    return { missing: outputMinCoin(first, params.coinsPerUtxoSize) };
  return outputs;
};

/** The change as the outputs of a transaction hold it */
export type PlacedChange = {
  /** Outputs of the parts as they are with the change, by position among those outputs */
  readonly replaced: ReadonlyMap<number, OutputPart>;
  /** Outputs made from the change, after those of the parts */
  readonly created: readonly OutputPart[];
  /** Of both, those that hold some of the change, wherever they are */
  readonly holders: readonly OutputPart[];
  /** Of these, those `changeSelection` put it in itself: it makes, adds to, or sends the rest to */
  readonly chosen: ReadonlySet<OutputPart>;
  /** Of these, those that return change to the payer's change address */
  readonly own: readonly OutputPart[];
  /** Of each output made as a wish, its position in `create` and the bytes it takes, in order */
  readonly optional: readonly {
    readonly position: number;
    readonly size: number;
  }[];
};

/** What placing the change needs to know of a round */
export type ChangeRound = {
  readonly round: number;
  readonly fee: bigint;
  /** Inputs selection took from the payer */
  readonly selected: readonly Utxo[];
  /** Whether the wish at this position of `create` may be made; without it, each may */
  readonly mayMake?: (position: number) => boolean;
};

/** An answer of `changeSelection` that is not an allocation */
const notAnAllocation = (value: unknown, why: string) =>
  new TxBuildError("INVALID_OPTION", `invalid changeSelection: ${why}`, {
    details: {
      option: "changeSelection",
      value:
        value === null
          ? "null"
          : Array.isArray(value)
            ? "a list"
            : typeof value,
      allowed:
        "a function returning { add?, create?, rest? }: what to set apart from the change, and where the rest goes",
    },
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An object of the answer with no member but these */
const membersOf = (value: unknown, known: readonly string[], what: string) => {
  if (!isRecord(value))
    throw notAnAllocation(value, `it must return ${what} as an object`);
  if (isPromise(value))
    throw notAnAllocation(
      value,
      "it returned a promise: it must be synchronous",
    );
  const other = Object.keys(value).find((key) => !known.includes(key));
  if (other !== undefined)
    throw notAnAllocation(
      value,
      `it returned ${what} with the member ${JSON.stringify(other)}; its members are ${known.join(", ")}`,
    );
  return value;
};

/** Refuses a member `output` that is no name: a lookup that found nothing, say */
const namesOutput = (entry: Record<string, unknown>) => {
  if (typeof entry.output !== "string" && typeof entry.output !== "number")
    throw notAnAllocation(
      entry.output,
      "an output of the parts is named by its label or by its position",
    );
};

const CREATE_MEMBERS = [
  "address",
  "value",
  "datum",
  "scriptRef",
  "label",
  "optional",
];

/** What `changeSelection` answered, checked for its shape; the values are checked where used */
const readAllocation = (answer: unknown): ChangeAllocation => {
  const allocation = membersOf(
    answer,
    ["add", "create", "rest"],
    "what to set apart",
  );
  for (const list of ["add", "create"] as const)
    if (allocation[list] !== undefined && !Array.isArray(allocation[list]))
      throw notAnAllocation(allocation[list], `its ${list} must be a list`);
  for (const each of (allocation.add ?? []) as unknown[])
    namesOutput(membersOf(each, ["output", "value"], "an entry of add"));
  for (const each of (allocation.create ?? []) as unknown[])
    membersOf(each, CREATE_MEMBERS, "an entry of create");
  if (allocation.rest !== undefined) {
    const rest = membersOf(
      allocation.rest,
      ["output", "address", "datum", "label", "payerFunds"],
      "the rest",
    );
    if ("output" in rest) namesOutput(rest);
    if (
      rest.output !== undefined &&
      ["address", "datum", "label"].some((key) => rest[key] !== undefined)
    )
      throw notAnAllocation(
        rest,
        "its rest goes into an output of the parts, or to an address: not both",
      );
  }
  return allocation as ChangeAllocation;
};

/**
 * A value an allocation sets apart without its zeros, which no output holds; `noLovelace` when it
 * states a lovelace of zero
 */
const withoutZeros = (
  value: ValueInput,
): { value: ValueInput; noLovelace: boolean } => {
  if (Array.isArray(value)) {
    const isZero = (asset: unknown) =>
      isRecord(asset) &&
      typeof asset.quantity === "string" &&
      /^0+$/.test(asset.quantity);
    const isLovelace = ({ unit }: { unit: string }) =>
      unit === "lovelace" || unit === "";
    const kept = value.filter((asset) => !isZero(asset));
    return {
      value: kept,
      noLovelace:
        value.some((asset) => isZero(asset) && isLovelace(asset)) &&
        !kept.some((asset) => isRecord(asset) && isLovelace(asset as never)),
    };
  }
  if (!isRecord(value)) return { value, noLovelace: false };
  return {
    value: Object.fromEntries(
      Object.entries(value).filter(([, quantity]) => quantity !== 0n),
    ),
    noLovelace: value.lovelace === 0n,
  };
};

/**
 * Places the change of a transaction in its outputs, in one way for every round: what
 * `changeSelection` sets apart, then the rest, into the output of the parts that takes it or into
 * outputs of its own.
 */
export const changeMaker = (ctx: {
  /** The outputs of the parts, in order, each with its lovelace */
  readonly outputs: readonly OutputPart[];
  readonly params: Protocol;
  /** The payer's change address */
  readonly changeAddress: string;
  /**
   * What the builder took from the payer beside the inputs selection added, in the words of an
   * error: an input a plan put among the parts, rewards withdrawn because they were needed
   */
  readonly payerPays?: string;
  /** Everything left goes to this address in place of the change address */
  readonly sendAllTo?: string;
  readonly selectChange?: SelectChange;
  /** What `selectChange` is told of a round beside the change */
  readonly contextOf: (round: ChangeRound) => Omit<ChangeContext, "change">;
  /** Refuses an output of another network */
  readonly check: (part: OutputPart) => void;
}) => {
  const { outputs, params, changeAddress } = ctx;
  const marked = outputs.findIndex((part) => part.change);
  /** The outputs of the change where nothing says otherwise */
  const usual: OutputPart = {
    kind: "output",
    output: { address: ctx.sendAllTo ?? changeAddress, amount: {} },
  };
  const minOf = (part: OutputPart) =>
    outputMinCoin(prototypeOf(part), params.coinsPerUtxoSize);

  /**
   * An output with as much more lovelace as makes it cover its minimum. The datum of `made` may
   * be worked out from that lovelace, and take more room for it: it is asked again until it does.
   * @throws TxBuildError OUTPUT_BELOW_MIN_COIN when nothing may be added, or no amount does
   */
  const covering = (
    made: (more: bigint) => OutputPart,
    fixed = false,
  ): { part: OutputPart; more: bigint } => {
    let more = 0n;
    for (let tries = 1; ; tries++) {
      const part = made(more);
      const minCoin = minOf(part);
      const { coin } = heldBy(part);
      if (coin >= minCoin) return { part, more };
      if (fixed || tries === MAX_TOP_UPS)
        throw belowMinCoin(part, coin, minCoin);
      more += minCoin - coin;
    }
  };

  /** What an output takes of a transaction: its own bytes, and those of a datum it publishes */
  const bytesOf = (part: OutputPart) =>
    outputSize(prototypeOf(part)) +
    (part.embeddedDatum ? embeddedBytes(part.embeddedDatum) : 0);

  /** What a part builder refuses in the answer of `changeSelection`, as an error of the option */
  const answered = <T>(build: () => T): T => {
    try {
      return build();
    } catch (error) {
      if (!(error instanceof TxPartError)) throw error;
      throw new TxBuildError(
        "INVALID_OPTION",
        `invalid changeSelection: it returned an output or a value that cannot be made: ${error.message}`,
        {
          details: {
            option: "changeSelection",
            value: "object",
            allowed: "outputs and values as output() takes them",
          },
          cause: error,
        },
      );
    }
  };

  const indexOf = (named: string | number): number => {
    const index =
      typeof named === "number"
        ? named
        : outputs.findIndex((part) => part.label === named);
    if (outputs[index] !== undefined) return index;
    throw new TxBuildError(
      "INVALID_SELECTION",
      `changeSelection names the output ${JSON.stringify(named)}, and the parts make no such output`,
      { details: { reason: "noSuchOutput", output: named } },
    );
  };

  /**
   * An output of the change with its lovelace, whether that is less than it needs, and the error
   * of a value no output can hold
   */
  const made = (wanted: ChangeOutput) => {
    const { value, noLovelace } = withoutZeros(wanted.value);
    const part = answered(() =>
      output({
        address: wanted.address ?? changeAddress,
        value,
        ...(wanted.datum !== undefined && { datum: wanted.datum }),
        ...(wanted.scriptRef !== undefined && { scriptRef: wanted.scriptRef }),
        ...(wanted.label !== undefined && { label: wanted.label }),
      }),
    );
    ctx.check(part);
    const stated = noLovelace ? "0" : part.output.amount.coin;
    const at = (coin: string): OutputPart =>
      freeze({
        ...part,
        output: { ...part.output, amount: { ...part.output.amount, coin } },
      });
    const minCoin = minOf(at("0"));
    const filled = at(stated ?? minCoin.toString());
    return {
      part: filled,
      value: heldBy(filled),
      minCoin,
      below: !coversMinCoin(prototypeOf(filled), params.coinsPerUtxoSize),
      tooLarge: tooLargeValue(filled, params.maxValSize),
    };
  };

  /**
   * The outputs with the change in them, or the lovelace missing for them
   * @param rest What is left over the outputs of the parts, deposits and the fee: nothing negative
   * @throws TxBuildError VALUE_TOO_LARGE for a value no output can hold; INVALID_SELECTION,
   *   INVALID_OPTION and OUTPUT_BELOW_MIN_COIN for an allocation that cannot be made; what
   *   `changeSelection` or a datum function throws
   */
  const place = (
    rest: Value,
    round: ChangeRound,
  ): PlacedChange | { missing: bigint } => {
    const { fee } = round;
    const allocation: ChangeAllocation =
      ctx.selectChange && !isEmpty(rest)
        ? readAllocation(
            ctx.selectChange({
              ...ctx.contextOf(round),
              change: toAssets(rest),
            }),
          )
        : {};

    // Where the rest goes: an output of the parts, or outputs made like `like`
    const to = allocation.rest;
    let target = -1;
    let like = usual;
    if (to === undefined) target = ctx.sendAllTo === undefined ? marked : -1;
    else if (to.output !== undefined) target = indexOf(to.output);
    else {
      const { address, datum, label } = to;
      like = answered(() =>
        output({
          address: address ?? changeAddress,
          value: {},
          ...(datum !== undefined && { datum }),
          ...(label !== undefined && { label }),
        }),
      );
      ctx.check(like);
    }

    let left = rest;
    const setApart = (value: Value) => {
      left = subtractValues(left, value);
      for (const [unit, n] of left.assets)
        if (n < 0n)
          throw new TxBuildError(
            "INVALID_SELECTION",
            `changeSelection sets apart more of ${unit} than the change holds: ${-n} more`,
            { details: { reason: "beyondChange", unit, missing: -n } },
          );
    };

    // What is added to outputs of the parts, by position
    const added = new Map<number, { value: Value; stated: boolean }>();
    for (const entry of allocation.add ?? []) {
      const index = indexOf(entry.output);
      const { label } = outputs[index]!;
      const amount = answered(() =>
        toValue(
          { part: "output", ...(label !== undefined && { label }) },
          withoutZeros(entry.value).value,
        ),
      );
      const value = fromMultiAsset(amount.multiasset, BigInt(amount.coin ?? 0));
      setApart(value);
      const before = added.get(index);
      added.set(index, {
        value: addValues(before?.value ?? emptyValue(), value),
        stated: before?.stated === true || amount.coin !== undefined,
      });
    }
    /** An output of the parts with what is added to it, and `more` */
    const grown = (index: number, more: Value) =>
      holding(
        outputs[index]!,
        addValues(
          heldBy(outputs[index]!),
          added.get(index)?.value ?? emptyValue(),
          more,
        ),
        fee,
      );
    // The output with a datum worked out gets it also when the change goes elsewhere
    if (marked >= 0 && outputs[marked]!.datum && !added.has(marked))
      added.set(marked, { value: emptyValue(), stated: false });
    const replaced = new Map<number, OutputPart>();
    for (const [index, { value, stated }] of added) {
      if (index === target || (isEmpty(value) && !outputs[index]!.datum))
        continue;
      const { part, more } = covering(
        (more) => grown(index, coinValue(more)),
        stated,
      );
      setApart(coinValue(more));
      refuseTooLarge(part, params.maxValSize);
      replaced.set(index, part);
    }

    /** The lovelace the rest is short of, with this much left; none when it is not above zero */
    const shortOf = (value: Value): bigint => {
      if (target >= 0) {
        const least = value.coin > 0n ? value : { ...value, coin: 0n };
        const part = grown(target, least);
        const short =
          minOf(part) - heldBy(part).coin - (value.coin - least.coin);
        return short > -value.coin ? short : -value.coin;
      }
      if (value.assets.size === 0 && value.coin <= 0n) return -value.coin;
      return leastChange(value.assets, like, params).needed - value.coin;
    };

    // Outputs made from the change: the required ones first, then the wishes they leave room for
    const wanted = allocation.create ?? [];
    const slots = new Array<OutputPart | undefined>(wanted.length);
    wanted.forEach((each, i) => {
      if (each.optional) return;
      const { part, value, below, minCoin, tooLarge } = made(each);
      if (tooLarge) throw tooLarge;
      if (below) throw belowMinCoin(part, value.coin, minCoin);
      setApart(value);
      slots[i] = part;
    });
    const missing = shortOf(left);
    if (missing > 0n) return { missing };
    const optional: { position: number; size: number }[] = [];
    wanted.forEach((each, i) => {
      if (!each.optional || round.mayMake?.(i) === false) return;
      const { part, value, below, tooLarge } = made(each);
      if (tooLarge || below) return;
      const after = subtractValues(left, value);
      if (after.coin < 0n || [...after.assets.values()].some((n) => n < 0n))
        return;
      if (shortOf(after) > 0n) return;
      left = after;
      slots[i] = part;
      optional.push({ position: i, size: bytesOf(part) });
    });

    // The rest. What selection took from the payer never leaves the payer unasked
    const goesTo =
      target >= 0 ? outputs[target]!.output.address : like.output.address;
    if (
      goesTo !== changeAddress &&
      ctx.sendAllTo === undefined &&
      (round.selected.length > 0 || ctx.payerPays !== undefined) &&
      !isEmpty(left) &&
      to?.payerFunds !== true
    )
      throw new TxBuildError(
        "INVALID_SELECTION",
        `changeSelection sends the rest of the change to ${goesTo}, which is not the payer's change address, and ${round.selected.length > 0 ? "inputs of the payer were selected to pay" : ctx.payerPays}: name the inputs that pay in the parts, or give payerFunds: true to send what is left of the payer's there too`,
        { details: { reason: "payerFunds", address: goesTo } },
      );
    const created = slots.filter((part) => part !== undefined);
    let restIn: readonly OutputPart[];
    if (target >= 0) {
      const part = grown(target, left);
      refuseTooLarge(
        part,
        params.maxValSize,
        ": the change does not fit in one output; divide it with changeSelection",
      );
      if (!coversMinCoin(prototypeOf(part), params.coinsPerUtxoSize))
        return { missing: minOf(part) };
      replaced.set(target, part);
      restIn = [part];
    } else {
      const change = makeChange(left, like, params);
      if (!Array.isArray(change)) return change;
      created.push(...change);
      restIn = change;
    }
    const holders = [
      ...Array.from(replaced)
        .filter(
          ([index, held]) =>
            index === target || holdsMore(outputs[index]!, held),
        )
        .map(([, held]) => held),
      ...created,
    ];
    // Without a `rest` stated, the rest goes where it does without `changeSelection`
    const chosen = new Set(
      to ? holders : holders.filter((part) => !restIn.includes(part)),
    );
    const own = holders.filter((part) => part.output.address === changeAddress);
    return { replaced, created, holders, chosen, own, optional };
  };

  /**
   * The outputs of a change that holds these tokens and the least lovelace, where the change goes
   * without `changeSelection`, and the lovelace it takes over what the parts state
   */
  const least = (
    assets: Map<string, bigint>,
    fee: bigint,
  ): { placed: PlacedChange; needed: bigint } => {
    if (marked < 0 || ctx.sendAllTo !== undefined) {
      const { outputs: created, needed } = leastChange(assets, usual, params);
      return {
        placed: {
          replaced: new Map(),
          created,
          holders: created,
          chosen: new Set(),
          own: created,
          optional: [],
        },
        needed,
      };
    }
    const part = outputs[marked]!;
    const stated = heldBy(part);
    const { part: filled, more } = covering((more) =>
      holding(part, addValues(stated, { coin: more, assets }), fee),
    );
    return {
      placed: {
        replaced: new Map([[marked, filled]]),
        created: [],
        holders: [filled],
        chosen: new Set(),
        own: [filled],
        optional: [],
      },
      needed: more,
    };
  };

  return {
    place,
    least,
    /** The output of the parts that takes the change is at another address than the payer's */
    elsewhere:
      marked >= 0 && outputs[marked]!.output.address !== changeAddress
        ? outputs[marked]!
        : undefined,
  };
};
