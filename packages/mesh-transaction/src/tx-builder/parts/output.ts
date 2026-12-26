import type {
  AssetsPrototype,
  DataOptionPrototype,
  MultiAssetPrototype,
  NativeScript,
  PlutusDataVariant,
  PlutusScript,
} from "@meshsdk/common";
import { Script, toScriptRef } from "@meshsdk/core-cst";

import type { PartContext } from "./normalize";
import type {
  OutputDatumInput,
  OutputDatumOf,
  OutputPart,
  PartParams,
  ValueInput,
} from "./types";
import {
  addressText,
  errorText,
  fail,
  freeze,
  isHash28,
  isHash32,
  isHex,
  isObject,
  labelOf,
  nativeScriptOf,
  parseAddress,
  partContext,
  toPlutusData,
  toPlutusScriptCode,
} from "./normalize";
import { shownValue } from "./shape";

/** The largest quantity of a unit one output holds */
const MAX_QUANTITY = 2n ** 64n - 1n;

/** Asset names are at most 32 bytes */
const MAX_ASSET_NAME_HEX = 64;

/**
 * An asset unit for an error about its quantity: as given when it reads as one, else by its
 * shape, as it may be a key given by mistake
 */
const unitShown = (unit: unknown): string =>
  typeof unit === "string" &&
  (unit === "lovelace" ||
    unit === "" ||
    (isHash28(unit.slice(0, 56).toLowerCase()) &&
      isHex(unit.slice(56).toLowerCase()) &&
      unit.length <= 56 + MAX_ASSET_NAME_HEX))
    ? unit
    : shownValue(unit);

/** Lovelace and assets as an output holds them, checked; no lovelace when none is given */
export const toValue = (ctx: PartContext, value: ValueInput) => {
  if (typeof value !== "object" || value === null)
    fail(
      ctx,
      "INVALID_VALUE",
      `invalid value ${shownValue(value)}: expected a list of assets or { unit: quantity }`,
    );
  const entries: [string, bigint][] = Array.isArray(value)
    ? value.map((asset: unknown) => {
        if (typeof asset !== "object" || asset === null)
          fail(ctx, "INVALID_VALUE", `invalid asset ${shownValue(asset)}`);
        const { unit, quantity } = asset as {
          unit: unknown;
          quantity: unknown;
        };
        if (typeof quantity !== "string" || !/^\d+$/.test(quantity))
          fail(
            ctx,
            "INVALID_VALUE",
            `invalid quantity ${shownValue(quantity)} of ${unitShown(unit)}`,
          );
        return [unit as string, BigInt(quantity as string)];
      })
    : Object.entries(value);

  let coin: bigint | undefined;
  const multiasset: MultiAssetPrototype = {};
  /** A quantity a transaction holds: one output's quantity of a unit is at most 2^64 - 1 */
  const bounded = (quantity: bigint, unit: unknown) => {
    if (quantity > MAX_QUANTITY)
      fail(
        ctx,
        "INVALID_VALUE",
        `the quantity of ${unitShown(unit)} is ${quantity}, more than an output can hold (${MAX_QUANTITY})`,
      );
    return quantity;
  };
  for (const [rawUnit, quantity] of entries) {
    if (typeof quantity !== "bigint" || quantity <= 0n)
      fail(
        ctx,
        "INVALID_VALUE",
        `invalid quantity ${shownValue(quantity)} of ${unitShown(rawUnit)}`,
      );
    if (typeof rawUnit !== "string")
      fail(ctx, "INVALID_VALUE", `invalid asset unit ${shownValue(rawUnit)}`);
    if (rawUnit === "lovelace" || rawUnit === "") {
      coin = bounded((coin ?? 0n) + quantity, rawUnit);
      continue;
    }
    const unit = rawUnit.toLowerCase();
    const policyId = unit.slice(0, 56);
    const assetName = unit.slice(56);
    if (
      !isHash28(policyId) ||
      !isHex(assetName) ||
      assetName.length > MAX_ASSET_NAME_HEX
    )
      fail(
        ctx,
        "INVALID_VALUE",
        `invalid asset unit: expected lovelace or a policy id and an asset name in hex; got ${shownValue(rawUnit)}`,
      );
    const assets: AssetsPrototype = (multiasset[policyId] ??= {});
    assets[assetName] = bounded(
      BigInt(assets[assetName] ?? 0) + quantity,
      rawUnit,
    ).toString();
  }

  return {
    ...(coin !== undefined && { coin: coin.toString() }),
    ...(Object.keys(multiasset).length > 0 && { multiasset }),
  };
};

/** The datum of an output as the output holds it, with the datum to publish when it is embedded */
export const toDatum = (
  ctx: PartContext,
  datum: OutputDatumInput,
): { plutus_data: DataOptionPrototype; embeddedDatum?: PlutusDataVariant } => {
  if (typeof datum !== "object" || datum === null)
    fail(
      ctx,
      "INVALID_DATA",
      `invalid datum ${shownValue(datum)}: expected { type: "inline" | "hash", ... }`,
    );
  if (datum.type === "inline") {
    // The output's UTxO holds these bytes, one item of data (`encodePlutusData`)
    const { data } = toPlutusData(ctx, datum.data);
    return { plutus_data: { type: "DATA", value: data } };
  }
  if ("hash" in datum) {
    const hash =
      typeof datum.hash === "string" ? datum.hash.toLowerCase() : datum.hash;
    if (typeof hash !== "string" || !isHash32(hash))
      fail(
        ctx,
        "INVALID_DATA",
        `invalid datum hash: expected a 32-byte hash in hex; got ${shownValue(datum.hash)}`,
      );
    return { plutus_data: { type: "DATA_HASH", value: hash } };
  }
  const { data, hash } = toPlutusData(ctx, datum.data);
  return {
    plutus_data: { type: "DATA_HASH", value: hash },
    ...(datum.embed && { embeddedDatum: data }),
  };
};

/**
 * The bytes of a reference script given as a `PlutusScript` or a `NativeScript`; a text, its
 * CBOR among them, or any other value that is not an object is refused, its JavaScript type alone
 * named
 */
const toScriptReference = (
  ctx: PartContext,
  script: PlutusScript | NativeScript,
): string => {
  const what = "invalid reference script";
  if (!isObject(script))
    fail(
      ctx,
      "INVALID_SCRIPT",
      `${what}: expected a PlutusScript { code, version } or a NativeScript object, not the CBOR of a script; got a value of type ${script === null ? "null" : typeof script}`,
    );
  const plutus =
    "code" in script
      ? { ...script, code: toPlutusScriptCode(ctx, script.code, what) }
      : undefined;
  try {
    // A native script written from its structure, its slots exact
    return (
      plutus
        ? toScriptRef(plutus)
        : Script.newNativeScript(nativeScriptOf(script as NativeScript).native)
    )
      .toCbor()
      .toString();
  } catch (error) {
    return fail(ctx, "INVALID_SCRIPT", `${what}: ${errorText(error)}`, error);
  }
};

/** What `output` takes */
export interface OutputParams extends PartParams {
  /** The address receiving the output, in bech32, base58 (Byron) or hex */
  address: string;
  /** Lovelace and assets; without lovelace, the output holds the minimum it needs */
  value: ValueInput;
  /**
   * A datum held inline, or as a hash; an inline datum given as CBOR is one item of Plutus
   * data, with no bytes after it. With `change: true` also a function of all the output holds
   * and of the fee, for a contract whose state counts them
   */
  datum?: OutputDatumInput | OutputDatumOf;
  /**
   * `true`: the transaction's change goes into this output, over the `value` stated here, and no
   * other change output is made. One output of a transaction may have it (DUPLICATE_PART). Change
   * that does not fit one output is VALUE_TOO_LARGE: `changeSelection` divides it. The payer's
   * UTxOs are selected, and withdrawals with `when: "needed"` made, only when the output is at the
   * payer's change address; at any other address the inputs the parts name pay, so that nothing of
   * the payer goes there unseen
   */
  change?: boolean;
  /**
   * A Plutus or native script made available as a reference script; a Plutus script's code
   * flat or in one or two CBOR wrappings. An object: the CBOR of a script given as a text, or
   * any other value, is INVALID_SCRIPT
   */
  scriptRef?: PlutusScript | NativeScript;
  /**
   * Free-form name, echoed in errors about this part; a redeemer function (`tx.output(label)`)
   * and a later step of a plan (`{ step, output: label }`) find the output by it
   */
  label?: string;
}

/** Create an output. */
export const output = (params: OutputParams): OutputPart => {
  const ctx = partContext("output", params);
  const address = parseAddress(ctx, params.address);
  if (address.asReward())
    fail(
      ctx,
      "INVALID_ADDRESS",
      `reward address ${params.address} cannot receive transaction outputs`,
    );
  if (params.change !== undefined && typeof params.change !== "boolean")
    fail(
      ctx,
      "INVALID_DATA",
      `invalid change ${shownValue(params.change)}: expected a boolean`,
    );
  const build = typeof params.datum === "function" ? params.datum : undefined;
  if (build && !params.change)
    fail(
      ctx,
      "INVALID_DATA",
      "a datum given as a function is for the output that takes the change: give change: true, or the datum as a value",
    );
  const datum =
    params.datum && !build
      ? toDatum(ctx, params.datum as OutputDatumInput)
      : undefined;
  return freeze({
    kind: "output",
    output: {
      address: addressText(address),
      amount: toValue(ctx, params.value),
      ...(datum && { plutus_data: datum.plutus_data }),
      // Left out only when it is not given: an empty text, 0, false or null is refused
      ...(params.scriptRef !== undefined && {
        script_ref: toScriptReference(ctx, params.scriptRef),
      }),
    },
    ...(datum?.embeddedDatum && { embeddedDatum: datum.embeddedDatum }),
    ...(params.change && { change: true as const }),
    ...(build && { datum: { type: "deferred" as const, build } }),
    ...labelOf(params.label),
  });
};
