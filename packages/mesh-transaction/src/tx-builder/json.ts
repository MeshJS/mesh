import type { NetworkConfig, Protocol } from "@meshsdk/common";
import { networkConfig } from "@meshsdk/common";

import type { TxBuilder, TxBuilderOptions } from "./builder";
import type { ChangeSelector, SelectChange } from "./change";
import type { TxPart } from "./parts/types";
import type { GovernanceDeposits } from "./resolve";
import type {
  CoinSelector,
  CollateralSelector,
  SelectCollateral,
  SelectInputs,
  StrategyOptions,
} from "./selection";
import { TxBuildError } from "./errors";
import { checkProtocol } from "./fee";
import { resolveNetwork } from "./network";
import {
  hasMethod,
  invalidOption,
  optionsObject,
  SUBMITTER_IN_PLACE,
  typeOf,
} from "./options";
import { errorText } from "./parts/normalize";
import {
  decodeParts,
  encodeParts,
  encodeValue,
  finite,
  integer,
  isPlainObject,
  known,
  list,
  object,
  sameJson,
  text,
  unquoted,
  UnreadContent,
} from "./plan/json";
import { strategyOf } from "./selection";

// A builder as data: what `toJSON()` of a `TxBuilder` returns and `TxBuilder.fromJSON()` reads.
// It holds the settings that are data and the parts added with `add`, in the encoding of a
// plan's record, every `bigint` as its decimal string. Live objects and functions are not
// written and are given again: the provider, the submitter, the store, the evaluator, the
// serializer and the strategies, of which the JSON keeps the name and the options. The reader
// is strict: content it does not know is refused. The writer reads what it has written, so that
// it returns nothing the reader refuses. Only the types are exported from the package.

/** The options that are live objects or functions, which no JSON holds: given again to fromJSON */
export type TxBuilderLiveOptions = Pick<
  TxBuilderOptions,
  | "provider"
  | "submitter"
  | "store"
  | "evaluator"
  | "serializer"
  | "coinSelection"
  | "collateralSelection"
  | "changeSelection"
>;

/** A strategy as the JSON names it */
export type StrategyJSON = {
  /** The name of the strategy; `"custom"` for a bare function */
  readonly name: string;
  /** What it was made with; left out when there is nothing */
  readonly options?: StrategyOptions;
};

/** A `TxBuilder` as `toJSON()` writes it: plain JSON data */
export type TxBuilderJSON = {
  /** Always `"TxBuilder"`: what kind of record this is */
  readonly kind: "TxBuilder";
  /** The record format; this release writes 1 */
  readonly version: number;
  /** The name of a public network, else the whole network config */
  readonly network: string | NetworkConfig;
  /** The `params` option; only when it was given to the builder */
  readonly params?: Protocol;
  /**
   * The `costModels` option; only when it was given to the builder. A language without a model
   * is an empty list
   */
  readonly costModels?: number[][];
  /** The `deposits` option, in lovelace as decimal strings; only when one of the two is given */
  readonly deposits?: {
    /** The `drepDeposit` protocol parameter */
    readonly drepDeposit?: string;
    /** The `govActionDeposit` protocol parameter */
    readonly govActionDeposit?: string;
  };
  /** The `planDefaults` option; only when it was given to the builder */
  readonly planDefaults?: TxBuilderOptions["planDefaults"];
  /** The builder's `coinSelection`, when it has one */
  readonly coinSelection?: StrategyJSON;
  /** The builder's `collateralSelection`, when it has one */
  readonly collateralSelection?: StrategyJSON;
  /** The builder's `changeSelection`, when it has one */
  readonly changeSelection?: StrategyJSON;
  /**
   * The library's: the parts added with `add`, in order, in the encoding of this library; `[]`
   * for none
   */
  readonly parts: readonly unknown[];
};

/** The record format of `TxBuilderJSON` this library writes and reads */
const BUILDER_VERSION = 1;

// Every option of a builder is in one of these two lists, so that a new one does not compile
// until it is in one
const DATA_OPTIONS = Object.keys({
  network: true,
  params: true,
  costModels: true,
  deposits: true,
  planDefaults: true,
} satisfies Record<
  Exclude<keyof TxBuilderOptions, keyof TxBuilderLiveOptions>,
  true
>);

const LIVE_OPTIONS = Object.keys({
  provider: true,
  submitter: true,
  store: true,
  evaluator: true,
  serializer: true,
  coinSelection: true,
  collateralSelection: true,
  changeSelection: true,
} satisfies Record<
  keyof TxBuilderLiveOptions,
  true
>) as (keyof TxBuilderLiveOptions)[];

/** The strategies among the live options, each with the method of a strategy object */
const STRATEGIES = [
  ["coinSelection", "selectInputs"],
  ["collateralSelection", "selectCollateral"],
  ["changeSelection", "selectChange"],
] as const;

type StrategyName = (typeof STRATEGIES)[number][0];

type Strategy =
  | CoinSelector
  | SelectInputs
  | CollateralSelector
  | SelectCollateral
  | ChangeSelector
  | SelectChange;

const RECORD_MEMBERS: readonly string[] = [
  "kind",
  "version",
  ...DATA_OPTIONS,
  ...STRATEGIES.map(([option]) => option),
  "parts",
];

const DEPOSIT_MEMBERS = ["drepDeposit", "govActionDeposit"] as const;

const PLAN_DEFAULT_MEMBERS = [
  "ttlMs",
  "expiryMarginMs",
  "confirmations",
  "pollMs",
  "resendMs",
] as const;

const JSON_ALLOWED = "the JSON of a TxBuilder, as its toJSON() writes it";

const STRATEGY_ALLOWED = "the strategy the JSON names, with its options";

/** What each member of the JSON holds, as a refusal says it */
const ALLOWED = {
  params: "a whole Protocol",
  costModels: "a list of cost models, each a list of finite numbers",
  deposits: "an object of drepDeposit and govActionDeposit, decimal strings",
  planDefaults: `an object of ${PLAN_DEFAULT_MEMBERS.join(", ")}, numbers`,
  coinSelection: STRATEGY_ALLOWED,
  collateralSelection: STRATEGY_ALLOWED,
  changeSelection: STRATEGY_ALLOWED,
  parts: "the parts, as toJSON() writes them",
} as const;

const LIVE_ALLOWED = `an object of ${LIVE_OPTIONS.join(", ")}; the rest is in the JSON`;

/* ---------------------------------------------------------------------------------------------
 * Writing
 * ------------------------------------------------------------------------------------------- */

const notSerializable = (option: string, why: string) =>
  new TxBuildError(
    "NOT_SERIALIZABLE",
    `the ${option} option cannot be written as data: ${why}`,
  );

/** The error of a part, with its kind and label when the reason names its place */
const unwritablePart = (parts: readonly TxPart[], why: string) => {
  const place = /parts\[(\d+)\]/.exec(why);
  const part = place ? parts[Number(place[1])] : undefined;
  return new TxBuildError(
    "NOT_SERIALIZABLE",
    `a part cannot be written as data: ${why}`,
    part && {
      part: part.kind,
      ...(part.label !== undefined && { label: part.label }),
    },
  );
};

/** Writes what an option holds; whatever fails there is NOT_SERIALIZABLE */
const written = <T>(option: string, write: () => T): T => {
  try {
    return write();
  } catch (error) {
    if (TxBuildError.is(error, "NOT_SERIALIZABLE")) throw error;
    throw notSerializable(option, errorText(error).replace(/^value/, option));
  }
};

/** A strategy as the JSON names it */
const strategyJSON = (strategy: Strategy): StrategyJSON => {
  if (typeof strategy === "function") return { name: "custom" };
  const { name, options } = strategy;
  return {
    name,
    ...(options !== undefined &&
      Object.keys(options).length > 0 && {
        options: encodeValue(options) as StrategyOptions,
      }),
  };
};

/** The name of the public network the config is in every member, else the config */
const networkJSON = (network: NetworkConfig): unknown => {
  const { name } = network;
  const data = encodeValue(network);
  return (name === "mainnet" || name === "preprod" || name === "preview") &&
    sameJson(data, encodeValue(networkConfig(name)))
    ? name
    : data;
};

const costModelsJSON = (models: unknown): unknown => {
  if (!Array.isArray(models))
    throw notSerializable("costModels", "it is not a list");
  // A language without a model is an empty list: a hole of the list, undefined and the null a list
  // read from a JSON text has in their place, which a build takes alike
  return encodeValue(Array.from(models as unknown[], (model) => model ?? []));
};

/** The deposits that are given, each as a build reads it; undefined when neither is */
const depositsJSON = (deposits: GovernanceDeposits) => {
  const given = DEPOSIT_MEMBERS.flatMap((member) => {
    const value = deposits[member];
    if (value === undefined || value === null) return [];
    try {
      return [[member, BigInt(value).toString()] as const];
    } catch {
      throw notSerializable("deposits", `${member} is not a whole number`);
    }
  });
  return given.length > 0 ? Object.fromEntries(given) : undefined;
};

/**
 * A builder's settings and the parts added to it, as plain JSON data that shares nothing with
 * them
 * @throws TxBuildError NOT_SERIALIZABLE for a part that holds a redeemer or datum function, and
 *   for a part or an option that holds a value the reader would not read back
 */
export const encodeBuilder = (
  builder: TxBuilder,
  parts: readonly TxPart[],
): TxBuilderJSON => {
  const { params, costModels, deposits, planDefaults } = builder;
  const out: Record<string, unknown> = {
    kind: "TxBuilder",
    version: BUILDER_VERSION,
    network: written("network", () => networkJSON(builder.network)),
  };
  if (params) out.params = written("params", () => encodeValue(params));
  if (costModels)
    out.costModels = written("costModels", () => costModelsJSON(costModels));
  const given = written("deposits", () => depositsJSON(deposits));
  if (given) out.deposits = given;
  if (planDefaults)
    out.planDefaults = written("planDefaults", () => encodeValue(planDefaults));
  for (const [option] of STRATEGIES) {
    const strategy = builder[option];
    if (strategy)
      out[option] = written(option, () => strategyJSON(strategy as Strategy));
  }
  try {
    out.parts = encodeParts(parts, "this builder");
  } catch (error) {
    if (error instanceof TxBuildError) throw error;
    throw unwritablePart(parts, errorText(error));
  }
  // A hole of a list becomes `null` here, which the reader then judges
  const data = JSON.stringify(out);
  // Read back, so that nothing is returned that fromJSON() would refuse; from a copy of its own,
  // as the parts read are frozen and what is returned is the caller's to change
  try {
    const copy = JSON.parse(data) as Record<string, unknown>;
    readData(copy);
    written("network", () => resolveNetwork(copy.network));
    if (copy.params !== undefined)
      written("params", () => checkProtocol(copy.params));
  } catch (error) {
    if (!TxBuildError.is(error, "INVALID_OPTION")) throw error;
    const { option } = error.details as { option: string };
    // The reason the reader gave, without the words of a refused option
    const why = error.message.replace(`invalid ${option}: `, "");
    if (option === "parts") throw unwritablePart(parts, why);
    throw notSerializable(option, why);
  }
  return JSON.parse(data) as TxBuilderJSON;
};

/* ---------------------------------------------------------------------------------------------
 * Reading
 * ------------------------------------------------------------------------------------------- */

const refused = (
  option: string,
  value: unknown,
  allowed: string,
  reason: string,
) =>
  new TxBuildError("INVALID_OPTION", `invalid ${option}: ${reason}`, {
    details: { option, value: typeOf(value), allowed },
  });

/**
 * Reads what a member of the JSON holds. A refusal quotes no value, and whatever fails there is
 * INVALID_OPTION naming the member
 */
const readMember = <T>(
  option: keyof typeof ALLOWED,
  value: unknown,
  read: () => T,
): T => {
  try {
    return unquoted(read);
  } catch (error) {
    if (error instanceof TxBuildError) throw error;
    throw refused(
      option,
      value,
      ALLOWED[option],
      error instanceof UnreadContent ? error.message : `${option} is not read`,
    );
  }
};

const readCostModels = (value: unknown): number[][] =>
  list(value, "costModels").map((model, i) =>
    list(model, `costModels[${i}]`).map((cost, j) =>
      finite(cost, `costModels[${i}][${j}]`),
    ),
  );

const readDeposits = (value: unknown): GovernanceDeposits => {
  const json = object(value, "deposits");
  known(json, DEPOSIT_MEMBERS, "deposits");
  const deposits: GovernanceDeposits = {};
  for (const member of DEPOSIT_MEMBERS)
    if (json[member] !== undefined)
      deposits[member] = integer(json[member], `deposits.${member}`);
  return deposits;
};

const readPlanDefaults = (value: unknown) => {
  const json = object(value, "planDefaults");
  known(json, PLAN_DEFAULT_MEMBERS, "planDefaults");
  for (const [member, each] of Object.entries(json))
    finite(each, `planDefaults.${member}`);
  return json as TxBuilderOptions["planDefaults"];
};

const readStrategy = (value: unknown, path: string): StrategyJSON => {
  const json = object(value, path);
  known(json, ["name", "options"], path);
  const name = text(json.name, `${path}.name`);
  if (name === "") throw new UnreadContent(`${path}.name is empty`);
  if (json.options === undefined) return { name };
  const options = object(json.options, `${path}.options`);
  Object.values(options).forEach((each, i) => {
    if (typeof each !== "string") finite(each, `${path}.options[${i}]`);
  });
  return { name, options: options as StrategyOptions };
};

/** The members of the JSON of a builder, checked, from a copy of it that is JSON data */
const readData = (json: Record<string, unknown>) => {
  if (json.kind !== "TxBuilder")
    throw invalidOption(
      "json",
      json,
      JSON_ALLOWED,
      "; the JSON of a built transaction goes to builder.restore, that of a plan to builder.resume",
    );
  const { version } = json;
  if (version !== BUILDER_VERSION)
    throw refused(
      "version",
      version,
      String(BUILDER_VERSION),
      `this library reads version ${BUILDER_VERSION} of the JSON of a TxBuilder${
        Number.isSafeInteger(version) && (version as number) > BUILDER_VERSION
          ? ", and this one is newer: use a version of the library that reads it"
          : ""
      }`,
    );
  if (Object.keys(json).some((key) => !RECORD_MEMBERS.includes(key)))
    throw invalidOption(
      "json",
      json,
      JSON_ALLOWED,
      " that holds a member this library does not know",
    );
  const { params, costModels, deposits, planDefaults, parts } = json;
  // The constructor takes a falsy value for an option that is not given, so each is checked here
  if (params !== undefined && !isPlainObject(params))
    throw refused(
      "params",
      params,
      ALLOWED.params,
      "params is not an object of protocol parameters",
    );
  const strategies: { [K in StrategyName]?: StrategyJSON } = {};
  for (const [option] of STRATEGIES) {
    const value = json[option];
    if (value !== undefined)
      strategies[option] = readMember(option, value, () =>
        readStrategy(value, option),
      );
  }
  return {
    network: json.network as TxBuilderOptions["network"],
    options: {
      ...(params !== undefined && { params: params as Protocol }),
      ...(costModels !== undefined && {
        costModels: readMember("costModels", costModels, () =>
          readCostModels(costModels),
        ),
      }),
      ...(deposits !== undefined && {
        deposits: readMember("deposits", deposits, () =>
          readDeposits(deposits),
        ),
      }),
      ...(planDefaults !== undefined && {
        planDefaults: readMember("planDefaults", planDefaults, () =>
          readPlanDefaults(planDefaults),
        ),
      }),
    },
    strategies,
    parts: readMember("parts", parts, () => decodeParts(parts as unknown[])),
  };
};

/** A copy of the value given, which has to be the JSON data of an object */
const copyOf = (json: unknown): Record<string, unknown> => {
  const refusal = () =>
    invalidOption(
      "json",
      json,
      JSON_ALLOWED,
      typeof json === "string"
        ? "; parse a text first: JSON.parse(text)"
        : undefined,
    );
  let copy: unknown;
  try {
    copy = JSON.parse(JSON.stringify(json));
  } catch {
    throw refusal();
  }
  if (!isPlainObject(copy)) throw refusal();
  return copy;
};

/**
 * Refuses a strategy that is not the one the JSON names: missing, not wanted, or of another
 * name or other options
 */
const checkStrategy = (
  option: StrategyName,
  method: (typeof STRATEGIES)[number][1],
  given: unknown,
  named: StrategyJSON | undefined,
) => {
  strategyOf(option, method, given);
  if (named === undefined) {
    if (given === undefined) return;
    throw refused(
      option,
      given,
      "none, as the JSON names no strategy",
      "the JSON names no strategy, as the builder written had the built-in rule; give a strategy in the options of the builds that take it",
    );
  }
  const name = JSON.stringify(named.name.slice(0, 64));
  if (given === undefined)
    throw refused(
      option,
      given,
      STRATEGY_ALLOWED,
      `the JSON names the strategy ${name}; a strategy is code, give it to fromJSON again`,
    );
  const own = readMember(option, given, () => strategyJSON(given as Strategy));
  const differs =
    own.name !== named.name
      ? "name"
      : !sameJson(own.options ?? {}, named.options ?? {})
        ? "options"
        : undefined;
  if (differs !== undefined)
    throw refused(
      option,
      given,
      STRATEGY_ALLOWED,
      `the strategy given differs in its ${differs} from the strategy ${name} the JSON names`,
    );
};

/**
 * What the constructor and `add` take to make the builder of a JSON again: its data with the
 * live options given here. Nothing is requested, and nothing is shared with the JSON
 * @throws TxBuildError INVALID_OPTION naming the member of the JSON that is not read, the live
 *   option that is not accepted, or `options`
 */
export const readBuilder = (
  json: unknown,
  options: unknown,
): { options: TxBuilderOptions; parts: TxPart[] } => {
  const data = readData(copyOf(json));
  const given = optionsObject(options, LIVE_OPTIONS, LIVE_ALLOWED, [
    {
      is: (value) => hasMethod(value, "fetchUTxOs"),
      hint: "a provider is given as { provider }",
    },
    SUBMITTER_IN_PLACE,
  ]) as TxBuilderLiveOptions;
  const live = Object.fromEntries(
    LIVE_OPTIONS.flatMap((key) =>
      given[key] === undefined ? [] : [[key, given[key]]],
    ),
  ) as TxBuilderLiveOptions;
  for (const [option, method] of STRATEGIES)
    checkStrategy(
      option,
      method,
      live[option] ?? undefined,
      data.strategies[option],
    );
  return {
    options: { ...live, ...data.options, network: data.network },
    parts: data.parts,
  };
};
