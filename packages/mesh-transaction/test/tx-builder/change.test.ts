import {
  Action,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  IEvaluator,
  mConStr0,
  Protocol,
} from "@meshsdk/core";
import {
  Address,
  resolvePlutusScriptAddress,
  Transaction,
  TxCBOR,
} from "@meshsdk/core-cst";

import {
  Assets,
  BuildOptions,
  BuiltTxData,
  ChangeAllocation,
  ChangeContext,
  minCoin,
  minFee,
  output,
  OutputParams,
  PartsInput,
  RedeemerInput,
  SelectChange,
  SelectInputs,
  SelectionPrice,
  spend,
  TxBuilder,
  TxBuildError,
  TxBuildErrorCode,
  TxPart,
  TxPartError,
  Utxo,
} from "../../src/tx-builder";
import { alwaysSucceedCbor, baseAddress, mockTokenUnit } from "../test-util";
import { asCbor } from "./utxo-util";

const network = "preprod";
const params: Protocol = { ...DEFAULT_PROTOCOL_PARAMETERS };
const costModels = [
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
];
const wallet = baseAddress(1);
const recipient = baseAddress(2);
const other = baseAddress(3);
const plutusScript = { code: alwaysSucceedCbor, version: "V3" as const };
const scriptAddress = resolvePlutusScriptAddress(plutusScript, 0);
const tokenA = mockTokenUnit(1);
const tokenB = mockTokenUnit(2);

const ada = (n: number) => BigInt(Math.round(n * 1_000_000));
let nextHash = 0xb00;
const utxo = (
  lovelace: bigint,
  tokens: Record<string, bigint> = {},
  address = wallet,
): Utxo => ({
  txHash: (++nextHash).toString(16).padStart(64, "d"),
  outputIndex: 0,
  address,
  value: { lovelace, ...tokens },
});
const keyOf = (u: { txHash: string; outputIndex: number }) =>
  `${u.txHash}#${u.outputIndex}`;
const keysOf = (utxos: readonly Utxo[]) => utxos.map(keyOf);

const pay = (
  value: Record<string, bigint>,
  extra: Partial<OutputParams> = {},
) => output({ address: recipient, value, ...extra });

const builder = (
  extra: Partial<ConstructorParameters<typeof TxBuilder>[0]> = {},
) => new TxBuilder({ network, params, ...extra });
const build = (
  parts: PartsInput,
  utxos: Utxo[],
  options: Omit<BuildOptions, "payer"> = {},
) =>
  builder().build(parts, {
    payer: { changeAddress: wallet, utxos },
    ...options,
  });

const expectCode = async <C extends TxBuildErrorCode>(
  run: () => unknown,
  code: C,
): Promise<TxBuildError<C>> => {
  let error: unknown;
  try {
    await run();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(TxBuildError);
  expect((error as TxBuildError).code).toBe(code);
  return error as TxBuildError<C>;
};

const TAGS: Action["tag"][] = [
  "SPEND",
  "MINT",
  "CERT",
  "REWARD",
  "VOTE",
  "PROPOSE",
];
/** Prices every redeemer at fixed units */
const fakeEvaluator = (): IEvaluator => ({
  evaluateTx: async (tx) =>
    (
      Transaction.fromCbor(TxCBOR(tx)).witnessSet().redeemers()?.values() ?? []
    ).map((r) => ({
      tag: TAGS[r.tag()]!,
      index: Number(r.index()),
      budget: { mem: 1000, steps: 2000 },
    })),
});
const scripted = () => builder({ costModels, evaluator: fakeEvaluator() });
let nextLock = 0;
const scriptSpend = (
  lovelace = ada(10),
  tokens: Record<string, bigint> = {},
  redeemer: Partial<RedeemerInput> = {},
) =>
  spend.plutus({
    utxo: {
      txHash: (0xf0000 + ++nextLock).toString(16).padStart(64, "e"),
      outputIndex: 0,
      address: scriptAddress,
      value: { lovelace, ...tokens },
      datum: { type: "inline", data: { type: "CBOR", content: "d87980" } },
    },
    script: plutusScript,
    redeemer: { data: mConStr0([]), ...redeemer },
  });

const totals = (values: readonly Assets[]) => {
  const total: Record<string, bigint> = {};
  for (const value of values)
    for (const [unit, n] of Object.entries(value))
      total[unit] = (total[unit] ?? 0n) + (n ?? 0n);
  return Object.fromEntries(Object.entries(total).filter(([, n]) => n !== 0n));
};

/** Checks what the ledger would: the value balances, and every bound of the outputs and the fee */
const expectSound = (built: BuiltTxData) => {
  const spent = totals(built.inputs.map((u) => u.value));
  const made = totals([
    ...built.outputs.map((u) => u.value),
    { lovelace: built.fee },
  ]);
  expect(made).toEqual(spent);
  expect(built.tx.length / 2).toBeLessThanOrEqual(params.maxTxSize);
  for (const each of built.outputs)
    expect(each.value.lovelace).toBeGreaterThanOrEqual(
      minCoin(
        output({
          address: each.address,
          value: { ...each.value } as Record<string, bigint>,
          ...(each.datum?.type === "inline" && {
            datum: { type: "inline", data: each.datum.data },
          }),
        }),
        params,
      ),
    );
  expect(built.fee).toBeGreaterThanOrEqual(
    minFee(built.prototype, {
      params,
      vkeyWitnesses: built.signers.keyHashes.length,
      inputs: [...built.inputs, ...built.referenceInputs],
    }),
  );
};

/** The integer of a datum given as `{ alternative: 0, fields: [n, ...] }`, in CBOR */
const datumOf = (u: { datum?: unknown }) =>
  JSON.stringify(u.datum, (_, v: unknown) =>
    typeof v === "bigint" ? v.toString() : v,
  );

describe("output with change: true", () => {
  it("takes all the change over its own value, where its part stands", async () => {
    const funds = utxo(ada(100), { [tokenA]: 7n });
    const built = await build(
      [
        output({
          address: wallet,
          value: { lovelace: ada(3) },
          label: "back",
          change: true,
        }),
        pay({ lovelace: ada(20) }),
      ],
      [funds],
    );
    expectSound(built);
    expect(built.outputs).toHaveLength(2);
    expect(built.outputs[0]).toMatchObject({ label: "back", change: true });
    expect(built.outputs[0]!.value).toEqual({
      lovelace: ada(80) - built.fee,
      [tokenA]: 7n,
    });
    expect(built.outputs[1]!.value).toEqual({ lovelace: ada(20) });
    expect(built.change).toEqual([built.outputs[0]]);
  });

  it("without lovelace holds what the rest needs, and inputs are selected for its minimum", async () => {
    const [first, second] = [utxo(ada(20.3)), utxo(ada(5))];
    const built = await build(
      [
        pay({ lovelace: ada(20) }),
        output({ address: wallet, value: {}, change: true }),
      ],
      [first, second],
    );
    expectSound(built);
    expect(keysOf(built.selectedInputs)).toEqual(keysOf([first, second]));
    expect(built.outputs).toHaveLength(2);
    expect(built.outputs[1]!.value.lovelace).toBe(ada(5.3) - built.fee);
  });

  it("at another address takes what the named inputs leave, the fee paid from it", async () => {
    const named = spend.pubKey({ utxo: utxo(ada(50), { [tokenA]: 3n }) });
    const rich = utxo(ada(1000));
    const built = await build(
      [
        named,
        pay({ lovelace: ada(10) }),
        output({ address: scriptAddress, value: {}, change: true }),
      ],
      [rich],
    );
    expectSound(built);
    expect(built.selectedInputs).toEqual([]);
    expect(built.outputs[1]!.value).toEqual({
      lovelace: ada(40) - built.fee,
      [tokenA]: 3n,
    });
    // It is not the payer's
    expect(built.change).toEqual([]);
  });

  it("at another address never takes a UTxO of the payer: INSUFFICIENT_FUNDS says why", async () => {
    const error = await expectCode(
      () =>
        build(
          [
            spend.pubKey({ utxo: utxo(ada(9)) }),
            pay({ lovelace: ada(10) }),
            output({ address: scriptAddress, value: {}, change: true }),
          ],
          [utxo(ada(1000))],
        ),
      "INSUFFICIENT_FUNDS",
    );
    expect(error.details.pool).toMatchObject({ given: 1, selectable: 0 });
    expect(error.details.reason).toBe("payment");
    expect(error.message).toContain(
      `the output with change: true is at ${scriptAddress}`,
    );
  });

  it("works its datum out from what it holds and the fee, both as they end up", async () => {
    const calls: { value: Assets; fee: bigint }[] = [];
    const built = await build(
      [
        spend.pubKey({ utxo: utxo(ada(50)) }),
        pay({ lovelace: ada(10) }),
        output({
          address: scriptAddress,
          value: {},
          change: true,
          datum: (held) => {
            calls.push(held);
            return {
              type: "inline",
              data: mConStr0([held.value.lovelace, held.fee]),
            };
          },
        }),
      ],
      [],
    );
    expectSound(built);
    const held = built.outputs[1]!;
    expect(calls.at(-1)).toEqual({ value: held.value, fee: built.fee });
    expect(held.value.lovelace).toBe(ada(40) - built.fee);
    const plain = await build(
      [
        spend.pubKey({ utxo: utxo(ada(50)) }),
        pay({ lovelace: ada(10) }),
        output({
          address: scriptAddress,
          value: {},
          change: true,
          datum: {
            type: "inline",
            data: mConStr0([held.value.lovelace, built.fee]),
          },
        }),
      ],
      [],
    );
    expect(datumOf(plain.outputs[1]!)).toBe(datumOf(held));
    expect(plain.fee).toBe(built.fee);
    // What it is given cannot be changed under the builder
    expect(Object.isFrozen(calls[0])).toBe(true);
    expect(Object.isFrozen(calls[0]!.value)).toBe(true);
  });

  it("is refused for a datum function that returns a promise, whose failure stays its own", async () => {
    const run = build(
      [
        pay({ lovelace: ada(5) }),
        output({
          address: wallet,
          value: {},
          change: true,
          label: "kept",
          datum: (() => Promise.reject(new Error("late"))) as never,
        }),
      ],
      [utxo(ada(50))],
    );
    await expect(run).rejects.toThrow(TxPartError);
    await expect(run).rejects.toMatchObject({
      code: "INVALID_DATA",
      label: "kept",
      message: expect.stringContaining("returned a promise") as string,
    });
  });

  it("gets its worked out datum, and the lovelace that takes, when the rest goes elsewhere", async () => {
    const built = await builder().build(
      [
        pay({ lovelace: ada(10) }),
        output({
          address: other,
          value: {},
          change: true,
          datum: () => ({
            type: "inline",
            data: mConStr0(["ab".repeat(60)]),
          }),
        }),
      ],
      {
        payer: { changeAddress: other, utxos: [utxo(ada(50), {}, other)] },
        changeSelection: () => ({ rest: { address: other } }),
      },
    );
    expectSound(built);
    expect(built.outputs).toHaveLength(3);
    expect(built.outputs[1]!.datum).toBeDefined();
    expect(built.outputs[1]!.value.lovelace).toBeLessThan(ada(2.5));
    expect(built.outputs[2]!.datum).toBeUndefined();
  });

  it("is VALUE_TOO_LARGE when the change does not fit in one output", async () => {
    const tokens = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [mockTokenUnit(1000 + i), 1n]),
    );
    const funds = [utxo(ada(500), tokens)];
    // Without the mark it is divided
    const divided = await build(pay({ lovelace: ada(10) }), funds);
    expect(divided.change.length).toBeGreaterThan(1);
    const error = await expectCode(
      () =>
        build(
          [
            pay({ lovelace: ada(10) }),
            output({ address: wallet, value: {}, change: true, label: "all" }),
          ],
          funds,
        ),
      "VALUE_TOO_LARGE",
    );
    expect(error.label).toBe("all");
    expect(error.message).toContain("divide it with changeSelection");
  });

  it("is refused twice, with sendAllTo, and as anything but a boolean", async () => {
    const marked = () => output({ address: wallet, value: {}, change: true });
    const funds = [utxo(ada(50))];
    await expectCode(
      () => build([marked(), marked()], funds),
      "DUPLICATE_PART",
    );
    const sweep = await expectCode(
      () => build(marked(), funds, { sendAllTo: other }),
      "INVALID_OPTION",
    );
    expect(sweep.details.option).toBe("sendAllTo");
    for (const change of ["yes", 1, null, {}])
      expect(() =>
        output({ address: wallet, value: {}, change: change as never }),
      ).toThrow(TxPartError);
    // false is no mark
    expect(
      output({ address: wallet, value: {}, change: false }),
    ).not.toHaveProperty("change");
    expect(() =>
      output({
        address: wallet,
        value: {},
        datum: () => ({ type: "inline", data: mConStr0([]) }),
      }),
    ).toThrow(/change: true/);
  });

  it("has no minCoin of its own while its datum is a function", () => {
    expect(() =>
      minCoin(
        output({
          address: wallet,
          value: {},
          change: true,
          datum: () => ({ type: "inline", data: mConStr0([]) }),
        }),
        params,
      ),
    ).toThrow(/whose datum is a value/);
  });

  it("goes through a script transaction, its collateral returned to the payer as ever", async () => {
    const built = await scripted().build(
      [
        scriptSpend(ada(30), { [tokenA]: 5n }),
        output({
          address: scriptAddress,
          value: { [tokenA]: 5n },
          change: true,
          datum: ({ value }) => ({
            type: "inline",
            data: mConStr0([value.lovelace]),
          }),
        }),
      ],
      { payer: { changeAddress: wallet, utxos: [utxo(ada(20))] } },
    );
    expectSound(built);
    expect(built.selectedInputs).toEqual([]);
    expect(built.outputs).toHaveLength(1);
    expect(built.outputs[0]!.value.lovelace).toBe(ada(30) - built.fee);
    expect(built.collateral!.return!.address).toBe(wallet);
  });
});

describe("changeSelection", () => {
  it("is told the change, the inputs, the outputs and what stays unspent", async () => {
    const [named, big, small] = [
      utxo(ada(5)),
      utxo(ada(60)),
      utxo(ada(2), { [tokenA]: 1n }),
    ];
    const seen: ChangeContext[] = [];
    const built = await build(
      [
        spend.pubKey({ utxo: named, label: "mine" }),
        pay({ lovelace: ada(20) }, { label: "bill" }),
      ],
      [small, big],
      {
        changeSelection: (context) => {
          seen.push(context);
          return {};
        },
      },
    );
    expectSound(built);
    const last = seen.at(-1)!;
    expect(last).toMatchObject({
      change: { lovelace: ada(45) - built.fee },
      changeAddress: wallet,
      inputs: [
        { utxo: named, from: "part", label: "mine" },
        { utxo: big, from: "selection" },
      ],
      outputs: [
        {
          index: 0,
          address: recipient,
          value: { lovelace: ada(20) },
          label: "bill",
        },
      ],
      unspent: [small],
      fee: built.fee,
      feeIsEstimate: false,
    });
    expect(Object.isFrozen(last.params)).toBe(true);
    // Answered with nothing, the change is what it always was
    const usual = await build(
      [
        spend.pubKey({ utxo: named, label: "mine" }),
        pay({ lovelace: ada(20) }, { label: "bill" }),
      ],
      [small, big],
    );
    expect(usual.tx).toBe(built.tx);
  });

  it("makes outputs in the order given, then the rest", async () => {
    const built = await build(
      pay({ lovelace: ada(10) }),
      [utxo(ada(100), { [tokenA]: 5n, [tokenB]: 6n })],
      {
        changeSelection: () => ({
          create: [
            { value: { lovelace: ada(5) }, label: "wish", optional: true },
            { value: { [tokenA]: 5n }, label: "tokens" },
            { address: other, value: { lovelace: ada(7) } },
          ],
        }),
      },
    );
    expectSound(built);
    expect(built.outputs.map((o) => [o.address, o.label])).toEqual([
      [recipient, undefined],
      [wallet, "wish"],
      [wallet, "tokens"],
      [other, undefined],
      [wallet, undefined],
    ]);
    expect(built.outputs[4]!.value[tokenB]).toBe(6n);
    expect(built.change.map(keyOf)).toEqual(
      [built.outputs[1]!, built.outputs[2]!, built.outputs[4]!].map(keyOf),
    );
  });

  it("selects inputs for the lovelace of a required output, never for a wish", async () => {
    const [first, second] = [utxo(ada(14)), utxo(ada(13))];
    const of = (optional: boolean) =>
      build(pay({ lovelace: ada(10) }), [first, second], {
        changeSelection: () => ({
          create: [{ value: { lovelace: ada(5) }, label: "extra", optional }],
        }),
      });
    const required = await of(false);
    expectSound(required);
    expect(required.selectedInputs).toHaveLength(2);
    expect(required.outputs.map((o) => o.label)).toContain("extra");
    const wished = await of(true);
    expectSound(wished);
    expect(keysOf(wished.selectedInputs)).toEqual([keyOf(first)]);
    expect(wished.outputs).toHaveLength(2);
    expect(wished.outputs[1]!.label).toBeUndefined();
  });

  it("leaves out the wishes the transaction has no room for, from the end", async () => {
    // Each wish carries a datum of 2 kB: about seven fit
    const datum = {
      type: "inline" as const,
      data: Array.from({ length: 32 }, () => "ab".repeat(62)),
    };
    const built = await build(pay({ lovelace: ada(10) }), [utxo(ada(1000))], {
      changeSelection: () => ({
        create: Array.from({ length: 20 }, (_, i) => ({
          value: { lovelace: ada(12) },
          datum,
          label: `wish ${i}`,
          optional: true,
        })),
      }),
    });
    expectSound(built);
    const labels = built.outputs.flatMap((o) => (o.label ? [o.label] : []));
    expect(labels.length).toBeGreaterThan(4);
    expect(labels.length).toBeLessThan(9);
    expect(labels).toEqual(labels.map((_, i) => `wish ${i}`));
    // Required, they do not fit
    await expectCode(
      () =>
        build(pay({ lovelace: ada(10) }), [utxo(ada(1000))], {
          changeSelection: () => ({
            create: Array.from({ length: 20 }, () => ({
              value: { lovelace: ada(12) },
              datum,
            })),
          }),
        }),
      "TX_TOO_LARGE",
    );
  });

  it("adds to outputs of the parts, by label and by position, with the lovelace the tokens need", async () => {
    const least = minCoin(pay({ lovelace: 1n }), params);
    const built = await build(
      [pay({ lovelace: least }, { label: "bill" }), pay({ lovelace: ada(3) })],
      [utxo(ada(50), { [tokenA]: 5n })],
      {
        changeSelection: ({ change }) => ({
          add: [
            { output: "bill", value: { [tokenA]: change[tokenA]! } },
            { output: 1, value: { lovelace: ada(1) } },
          ],
        }),
      },
    );
    expectSound(built);
    expect(built.outputs[0]!.value[tokenA]).toBe(5n);
    expect(built.outputs[0]!.value.lovelace).toBe(
      minCoin(pay({ [tokenA]: 5n }), params),
    );
    expect(built.outputs[0]!.label).toBe("bill");
    expect(built.outputs[1]!.value).toEqual({ lovelace: ada(4) });
    expect(built.change).toEqual([built.outputs[2]]);
  });

  it("sends the rest to an output of the parts, or to an address with a datum", async () => {
    const named = () => spend.pubKey({ utxo: utxo(ada(50), { [tokenA]: 5n }) });
    const into = await build(
      [named(), pay({ lovelace: ada(10) }, { label: "payout" })],
      [utxo(ada(9))],
      { changeSelection: () => ({ rest: { output: "payout" } }) },
    );
    expectSound(into);
    expect(into.outputs).toHaveLength(1);
    expect(into.outputs[0]!.value).toEqual({
      lovelace: ada(50) - into.fee,
      [tokenA]: 5n,
    });
    expect(into.change).toEqual([]);
    const away = await build([named(), pay({ lovelace: ada(10) })], [], {
      changeSelection: () => ({
        rest: {
          address: scriptAddress,
          datum: { type: "inline", data: mConStr0([]) },
          label: "kept",
        },
      }),
    });
    expectSound(away);
    expect(away.outputs[1]).toMatchObject({
      address: scriptAddress,
      label: "kept",
    });
    expect(away.outputs[1]!.datum).toBeDefined();
  });

  it("refuses to send the payer's surplus away unasked", async () => {
    const parts = [pay({ lovelace: ada(10) }, { label: "payout" })];
    const rests: ChangeAllocation[] = [
      { rest: { address: scriptAddress } },
      { rest: { output: "payout" } },
      { rest: { output: 0 } },
    ];
    for (const allocation of rests) {
      const error = await expectCode(
        () =>
          build(parts, [utxo(ada(50))], { changeSelection: () => allocation }),
        "INVALID_SELECTION",
      );
      expect(error.details.reason).toBe("payerFunds");
      const allowed = await build(parts, [utxo(ada(50))], {
        changeSelection: () => ({
          rest: { ...allocation.rest!, payerFunds: true },
        }),
      });
      expectSound(allowed);
      expect(allowed.change).toEqual([]);
    }
  });

  it("goes to the marked output where it names no other place", async () => {
    const built = await build(
      [
        output({ address: wallet, value: {}, change: true, label: "back" }),
        pay({ lovelace: ada(10) }),
      ],
      [utxo(ada(50), { [tokenA]: 2n })],
      {
        changeSelection: () => ({ create: [{ value: { [tokenA]: 2n } }] }),
      },
    );
    expectSound(built);
    expect(built.outputs).toHaveLength(3);
    expect(built.outputs[0]!.value).not.toHaveProperty(tokenA);
    expect(built.outputs[0]!.value.lovelace).toBeGreaterThan(ada(35));
    expect(built.outputs[2]!.value[tokenA]).toBe(2n);
  });

  it("is INVALID_SELECTION for what the change does not hold and for no such output", async () => {
    const funds = [utxo(ada(50), { [tokenA]: 5n })];
    const beyond = await expectCode(
      () =>
        build(pay({ lovelace: ada(10) }), funds, {
          changeSelection: () => ({
            create: [{ value: { [tokenA]: 3n } }, { value: { [tokenA]: 4n } }],
          }),
        }),
      "INVALID_SELECTION",
    );
    expect(beyond.details).toEqual({
      reason: "beyondChange",
      unit: tokenA,
      missing: 2n,
    });
    for (const named of ["payout", 1, -1, 0.5]) {
      const none = await expectCode(
        () =>
          build(pay({ lovelace: ada(10) }), funds, {
            changeSelection: () => ({ rest: { output: named } }),
          }),
        "INVALID_SELECTION",
      );
      expect(none.details).toEqual({ reason: "noSuchOutput", output: named });
    }
  });

  it("is INVALID_OPTION for an answer that is not an allocation, naming what is wrong", async () => {
    const answers: [unknown, RegExp][] = [
      [undefined, /must return what to set apart as an object/],
      [[], /must return/],
      [Promise.resolve({}), /promise/],
      [{ creates: [] }, /the member "creates"/],
      [{ create: {} }, /its create must be a list/],
      [{ create: [{ value: {}, change: true }] }, /the member "change"/],
      [{ add: [{ output: 0, values: {} }] }, /the member "values"/],
      [{ rest: "wallet" }, /must return the rest as an object/],
      [{ rest: { output: 0, address: wallet } }, /not both/],
    ];
    for (const [answer, message] of answers) {
      const error = await expectCode(
        () =>
          build(pay({ lovelace: ada(10) }), [utxo(ada(50))], {
            changeSelection: () => answer as ChangeAllocation,
          }),
        "INVALID_OPTION",
      );
      expect(error.details.option).toBe("changeSelection");
      expect(error.message).toMatch(message);
    }
  });

  it("refuses outputs below their minimum, but leaves such wishes out", async () => {
    const tiny = (optional: boolean, lovelace = 5n) =>
      build(pay({ lovelace: ada(10) }), [utxo(ada(50))], {
        changeSelection: () => ({
          create: [{ value: { lovelace }, optional }],
        }),
      });
    for (const lovelace of [5n, 0n]) {
      await expectCode(() => tiny(false, lovelace), "OUTPUT_BELOW_MIN_COIN");
      expect((await tiny(true, lovelace)).outputs).toHaveLength(2);
    }
  });

  it("refuses an output whose value none can hold, but leaves such a wish out", async () => {
    // Past the 5000 bytes of one value: the rest takes them in two outputs
    const tokens = Object.fromEntries(
      Array.from({ length: 160 }, (_, i) => [mockTokenUnit(5000 + i), 1n]),
    );
    const funds = [utxo(ada(100), tokens)];
    const parts = pay({ lovelace: ada(10) });
    const apart = (optional: boolean) =>
      build(parts, funds, {
        changeSelection: () => ({ create: [{ value: tokens, optional }] }),
      });
    await expectCode(() => apart(false), "VALUE_TOO_LARGE");
    expect((await apart(true)).tx).toBe((await build(parts, funds)).tx);
  });

  it("refuses an output on another network", async () => {
    const mainnet =
      "addr1vx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzers66hrl8";
    for (const allocation of [
      { create: [{ address: mainnet, value: { lovelace: ada(2) } }] },
      { rest: { address: mainnet, payerFunds: true } },
    ])
      await expectCode(
        () =>
          build(pay({ lovelace: ada(10) }), [utxo(ada(50))], {
            changeSelection: () => allocation,
          }),
        "NETWORK_MISMATCH",
      );
  });

  it("is not called without change, and what it throws leaves the build as it is", async () => {
    const calls: unknown[] = [];
    const fee = ada(0.2);
    const built = await build(
      [spend.pubKey({ utxo: utxo(ada(10) + fee) }), pay({ lovelace: ada(10) })],
      [],
      {
        fee,
        changeSelection: (context) => {
          calls.push(context);
          return {};
        },
      },
    );
    expect(built.outputs).toHaveLength(1);
    expect(calls).toEqual([]);
    const thrown = new Error("of the application");
    await expect(
      build(pay({ lovelace: ada(10) }), [utxo(ada(50))], {
        changeSelection: () => {
          throw thrown;
        },
      }),
    ).rejects.toBe(thrown);
  });

  it("makes the output a redeemer asks for, though a round before it had no change", async () => {
    const data: RedeemerInput["data"] = (tx) => mConStr0([tx.output("fuel")]);
    const of = (pays: number, utxos: Utxo[], label = "fuel") =>
      scripted().build(
        [scriptSpend(ada(2), {}, { data }), pay({ lovelace: ada(pays) })],
        {
          payer: { changeAddress: wallet, utxos },
          changeSelection: () => ({
            create: [{ value: { lovelace: ada(3) }, label }],
          }),
        },
      );
    // The first UTxO is exactly what is missing while there is no fee
    const built = await of(10, [utxo(ada(8)), utxo(ada(7))]);
    expectSound(built);
    expect(built.outputs[1]!.label).toBe("fuel");
    const none = await expectCode(
      () => of(10, [utxo(ada(8)), utxo(ada(7))], "oil"),
      "INVALID_REDEEMER",
    );
    expect(none.details.reason).toBe("noSuchOutput");
    // Nor does it hide that what is selected is too large
    const dust = Array.from({ length: 500 }, () => utxo(ada(2)));
    const error = await expectCode(() => of(900, dust), "TX_TOO_LARGE");
    expect(error.details.cause).toBe("selection");
  });

  it("divides the change of a script transaction the same way", async () => {
    const seen: boolean[] = [];
    const built = await scripted().build(
      [scriptSpend(), pay({ lovelace: ada(12) })],
      {
        payer: { changeAddress: wallet, utxos: [utxo(ada(50)), utxo(ada(6))] },
        changeSelection: ({ feeIsEstimate }) => {
          seen.push(feeIsEstimate);
          return {
            create: [
              { value: { lovelace: ada(5) }, label: "reserve", optional: true },
            ],
          };
        },
      },
    );
    expectSound(built);
    expect(built.outputs.map((o) => o.label)).toContain("reserve");
    expect(seen[0]).toBe(true);
    expect(seen.at(-1)).toBe(false);
  });
});

describe("changeSelection at its edges", () => {
  it("changes only the output it names when one part stands twice", async () => {
    const twice = pay({ lovelace: ada(5) });
    const funds = [utxo(ada(50), { [tokenA]: 5n })];
    const added = await build([twice, twice], funds, {
      changeSelection: () => ({
        add: [{ output: 0, value: { lovelace: ada(3) } }],
      }),
    });
    expectSound(added);
    expect(added.outputs.slice(0, 2).map((o) => o.value.lovelace)).toEqual([
      ada(8),
      ada(5),
    ]);
    const rest = await build([twice, twice], funds, {
      changeSelection: () => ({ rest: { output: 1, payerFunds: true } }),
    });
    expectSound(rest);
    expect(rest.outputs[0]!.value).toEqual({ lovelace: ada(5) });
    expect(rest.outputs[1]!.value[tokenA]).toBe(5n);
  });

  it("tops an output up until it covers a datum that grows with its lovelace", async () => {
    // The datum is the lovelace in decimal text: one digit more takes one byte more
    const datum: OutputParams["datum"] = ({ value }) => ({
      type: "inline",
      data: mConStr0([Buffer.from(value.lovelace.toString()).toString("hex")]),
    });
    const built = await build(
      [
        pay({ lovelace: ada(10) }),
        output({ address: wallet, value: {}, change: true, datum }),
      ],
      [utxo(ada(50))],
      { changeSelection: () => ({ rest: { address: wallet } }) },
    );
    expectSound(built);
    expect(built.outputs[1]!.value.lovelace).toBeGreaterThan(1_000_000n);
    // One that grows without an end is refused, not tried for ever
    await expectCode(
      () =>
        build(
          [
            pay({ lovelace: ada(10) }),
            output({
              address: wallet,
              value: {},
              change: true,
              datum: ({ value }) => ({
                type: "inline",
                data: mConStr0([
                  "ab".repeat(Number(value.lovelace / 4_000n) + 60),
                ]),
              }),
            }),
          ],
          [utxo(ada(5000))],
          { changeSelection: () => ({ rest: { address: wallet } }) },
        ),
      "OUTPUT_BELOW_MIN_COIN",
    );
  });

  it("never pays the fee of a wish it leaves out", async () => {
    const datum = {
      type: "inline" as const,
      data: Array.from({ length: 160 }, () => "ab".repeat(62)),
    };
    const least = minCoin(
      output({ address: wallet, value: {}, datum }),
      params,
    );
    const plain = await build(pay({ lovelace: ada(10) }), [
      utxo(ada(11.3) + least),
    ]);
    const built = await build(
      pay({ lovelace: ada(10) }),
      [utxo(ada(11.3) + least)],
      {
        changeSelection: () => ({
          create: [{ value: { lovelace: least }, datum, optional: true }],
        }),
      },
    );
    expectSound(built);
    expect(built.outputs).toHaveLength(2);
    expect(built.fee).toBe(plain.fee);
  });

  it("takes no input for the fee of a wish it leaves out, and does not fail for it", async () => {
    // An output needs less lovelace here than the fee: the wish is made while there is no fee yet
    const low: Protocol = { ...params, coinsPerUtxoSize: 400 };
    const parts = pay({ lovelace: ada(10) });
    const least = minCoin(output({ address: wallet, value: {} }), low);
    const of = (utxos: Utxo[], options: Partial<BuildOptions> = {}) =>
      builder({ params: low }).build(parts, {
        payer: { changeAddress: wallet, utxos },
        ...options,
      });
    const { fee } = await of([utxo(ada(20))]);
    const funds = utxo(ada(10) + fee + least + 1_000n);
    const plain = await of([funds]);
    const embedded = Array.from({ length: 64 }, () => "ab".repeat(62));
    const changeSelection: SelectChange = () => ({
      create: [
        {
          value: { lovelace: least + 20_000n },
          datum: { type: "hash", embed: true, data: embedded },
          optional: true,
        },
      ],
    });
    for (const utxos of [[funds], [funds, utxo(ada(1))]]) {
      expect((await of(utxos, { changeSelection })).tx).toBe(plain.tx);
      const noted: SelectionPrice[] = [];
      await of(utxos, {
        changeSelection,
        coinSelection: ({ price }) => {
          noted.push(price([funds]));
          return [funds];
        },
      });
      expect(noted).toMatchObject([{ enough: true, fee: plain.fee }]);
    }
  });

  it("counts an embedded datum for the room a wish takes", async () => {
    const big = (i: number) => ({
      value: { lovelace: ada(20) },
      label: `big ${i}`,
      optional: true,
      datum: {
        type: "hash" as const,
        embed: true,
        data: Array.from({ length: 48 }, () => `0${i}`.repeat(62)),
      },
    });
    const built = await build(pay({ lovelace: ada(10) }), [utxo(ada(5000))], {
      changeSelection: () => ({
        create: [
          ...Array.from({ length: 30 }, (_, i) => ({
            value: { lovelace: ada(2) },
            label: `small ${i}`,
            optional: true,
          })),
          ...Array.from({ length: 5 }, (_, i) => big(i)),
        ],
      }),
    });
    expectSound(built);
    const labels = built.outputs.flatMap((o) => (o.label ? [o.label] : []));
    expect(labels.filter((l) => l.startsWith("small"))).toHaveLength(30);
    expect(labels.filter((l) => l.startsWith("big"))).toHaveLength(4);
  });

  it("settles over many UTxOs that each bring a token of its own", async () => {
    const tokens = (lovelace: number) =>
      Array.from({ length: 100 }, (_, i) =>
        utxo(ada(lovelace), { [mockTokenUnit(5000 + i)]: 1n }),
      );
    const each: SelectChange = ({ change }) => ({
      create: Object.entries(change)
        .filter(([unit]) => unit !== "lovelace")
        .map(([unit, n]) => ({ value: { [unit]: n! } })),
    });
    const built = await build(pay({ lovelace: ada(3) }), tokens(1.21), {
      changeSelection: each,
    });
    expectSound(built);
    expect(built.inputs.length).toBeGreaterThan(50);
    await expectCode(
      () =>
        build(pay({ lovelace: ada(5) }), tokens(1.2), {
          changeSelection: each,
        }),
      "INSUFFICIENT_FUNDS",
    );
  });

  it("leaves a wish out for a given fee that does not pay for it", async () => {
    const funds = [utxo(ada(50))];
    const parts = pay({ lovelace: ada(10) });
    const { fee } = await build(parts, funds);
    const built = await build(parts, funds, {
      fee: fee + 200n,
      changeSelection: () => ({
        create: [{ value: { lovelace: ada(5) }, optional: true }],
      }),
    });
    expect(built.outputs).toHaveLength(2);
    await expectCode(
      () =>
        build(parts, funds, {
          fee: fee + 200n,
          changeSelection: () => ({
            create: [{ value: { lovelace: ada(5) } }],
          }),
        }),
      "FEE_TOO_LOW",
    );
  });

  it("keeps as many wishes as a given fee pays for", async () => {
    const wish = (label?: string) => ({
      value: { lovelace: ada(5) },
      ...(label && { label, optional: true }),
    });
    const [parts, funds] = [pay({ lovelace: ada(10) }), [utxo(ada(50))]];
    const { fee } = await build(parts, funds, {
      changeSelection: () => ({ create: [wish()] }),
    });
    const built = await build(parts, funds, {
      fee: fee + 200n,
      changeSelection: () => ({ create: [wish("one"), wish("two")] }),
    });
    expect(built.outputs.map((o) => o.label)).toEqual([
      undefined,
      "one",
      undefined,
    ]);
  });

  it("reads zeros in a list of assets as in an object", async () => {
    const built = await build(pay({ lovelace: ada(10) }), [utxo(ada(50))], {
      changeSelection: () => ({
        create: [
          { value: [{ unit: "lovelace", quantity: "0" }], optional: true },
          {
            value: [
              { unit: "lovelace", quantity: "3000000" },
              { unit: tokenA, quantity: "0" },
            ],
          },
        ],
        add: [{ output: 0, value: [{ unit: tokenA, quantity: "0" }] }],
      }),
    });
    expectSound(built);
    expect(built.outputs.map((o) => o.value)).toEqual([
      { lovelace: ada(10) },
      { lovelace: ada(3) },
      { lovelace: ada(37) - built.fee },
    ]);
  });

  it("refuses an output named by nothing, and names itself for what cannot be made", async () => {
    const parts = [
      pay({ lovelace: ada(5) }),
      pay({ lovelace: ada(5) }, { label: "bill" }),
    ];
    const answers: [unknown, RegExp][] = [
      [
        { add: [{ output: undefined, value: { lovelace: ada(5) } }] },
        /named by its label or by its position/,
      ],
      [{ add: [{ value: { lovelace: ada(5) } }] }, /named by its label/],
      [{ rest: { output: undefined } }, /named by its label/],
      [
        { create: [{ address: "nowhere", value: { lovelace: ada(5) } }] },
        /cannot be made: .*address/,
      ],
      [{ rest: { address: "nowhere" } }, /cannot be made: .*address/],
      [{ add: [{ output: 0, value: { zz: 1n } }] }, /cannot be made: .*unit/],
      [{ create: [{ value: { lovelace: 5 } }] }, /cannot be made: .*quantity/],
    ];
    for (const [answer, message] of answers) {
      const error = await expectCode(
        () =>
          build(parts, [utxo(ada(50))], {
            changeSelection: () => answer as ChangeAllocation,
          }),
        "INVALID_OPTION",
      );
      expect(error.details.option).toBe("changeSelection");
      expect(error.message).toMatch(message);
    }
  });

  it("tells what is missing with the outputs it requires", async () => {
    const create5: SelectChange = () => ({
      create: [{ value: { lovelace: ada(5) } }],
    });
    const marked = output({
      address: wallet,
      value: { lovelace: ada(2) },
      change: true,
    });
    const cases: [PartsInput, number][] = [
      [[pay({ lovelace: ada(10) }), marked], 15],
      [[pay({ lovelace: ada(10) }), marked], 13.5],
      [[pay({ lovelace: ada(10) }), marked], 9],
      [pay({ lovelace: ada(10) }), 10.1],
      [pay({ lovelace: ada(10) }), 10.3],
      [pay({ lovelace: ada(10) }), 4],
    ];
    for (const [parts, held] of cases) {
      const error = await expectCode(
        () => build(parts, [utxo(ada(held))], { changeSelection: create5 }),
        "INSUFFICIENT_FUNDS",
      );
      const { missing, required, available } = error.details;
      expect(required - available).toBe(missing);
      // What it says is missing makes the build pass, with a change output's minimum over it
      const enough = await build(parts, [utxo(ada(held) + missing + ada(1))], {
        changeSelection: create5,
      });
      expectSound(enough);
      await expectCode(
        () =>
          build(parts, [utxo(ada(held) + missing - 20_000n)], {
            changeSelection: create5,
          }),
        "INSUFFICIENT_FUNDS",
      );
    }
  });

  it("never takes what it sets apart from the value the marked output states", async () => {
    const kept = output({
      address: wallet,
      value: { lovelace: ada(10) },
      change: true,
    });
    const changeSelection: SelectChange = () => ({
      create: [{ value: { lovelace: ada(5) } }],
    });
    const [first, second] = [utxo(ada(12)), utxo(ada(4))];
    await expectCode(
      () => build(kept, [first], { changeSelection }),
      "INSUFFICIENT_FUNDS",
    );
    const built = await build(kept, [first, second], { changeSelection });
    expectSound(built);
    expect(keysOf(built.selectedInputs)).toEqual(keysOf([first, second]));
    expect(built.outputs[0]!.value.lovelace).toBeGreaterThanOrEqual(ada(10));
  });

  it("leaves out a wish the change does not cover, at no cost: no input, no refusal, no token", async () => {
    const parts = pay({ lovelace: ada(10) });
    const [first, second] = [utxo(ada(16), { [tokenA]: 5n }), utxo(ada(15))];
    // The first leaves too little lovelace for the rest, the second asks for tokens there are not
    for (const value of [
      { lovelace: ada(5.2) },
      { lovelace: ada(2), [tokenA]: 100n },
    ])
      for (const utxos of [[first], [first, second]]) {
        const plain = await build(parts, utxos);
        const wished = await build(parts, utxos, {
          changeSelection: () => ({ create: [{ value, optional: true }] }),
        });
        expect(wished.tx).toBe(plain.tx);
      }
  });

  it("makes a wish after all once an input was selected for what lacks without it", async () => {
    // At no fee the first input leaves enough for the wish, at its real one not even for the rest
    const exUnits = { mem: 10_000_000, steps: 7_000_000_000 };
    const [first, second] = [utxo(ada(10.1)), utxo(ada(9))];
    const built = await scripted().build(
      [scriptSpend(ada(2), {}, { exUnits }), pay({ lovelace: ada(10) })],
      {
        payer: { changeAddress: wallet, utxos: [first, second] },
        changeSelection: () => ({
          create: [
            { value: { lovelace: ada(1) }, label: "fuel", optional: true },
          ],
        }),
      },
    );
    expectSound(built);
    expect(keysOf(built.selectedInputs)).toEqual(keysOf([first, second]));
    expect(built.outputs.map((o) => o.label)).toContain("fuel");
  });

  it("sends nothing to the address of the rest when nothing is left", async () => {
    const built = await build(pay({ lovelace: ada(10) }), [utxo(ada(50))], {
      changeSelection: ({ change }) => ({
        create: [{ value: change }],
        rest: { address: other },
      }),
    });
    expectSound(built);
    expect(built.outputs.map((o) => o.address)).toEqual([recipient, wallet]);
  });

  it("does not tell as change a marked output that gets none of it", async () => {
    const kept = output({
      address: wallet,
      value: { lovelace: ada(20) },
      change: true,
      datum: ({ value }) => ({ type: "inline", data: value.lovelace }),
      label: "kept",
    });
    const built = await build(
      [pay({ lovelace: ada(10) }), kept],
      [utxo(ada(50))],
      {
        changeSelection: () => ({ rest: { address: wallet } }),
      },
    );
    expectSound(built);
    expect(built.outputs[1]).toMatchObject({
      label: "kept",
      value: { lovelace: ada(20) },
    });
    expect(built.change.map((o) => o.label)).toEqual([undefined]);
  });

  it("refuses to add less lovelace than an output needs", async () => {
    const least = minCoin(pay({ lovelace: 1n }), params);
    const error = await expectCode(
      () =>
        build(
          pay({ lovelace: least }, { label: "bill" }),
          [utxo(ada(50), { [tokenA]: 5n })],
          {
            changeSelection: () => ({
              add: [{ output: "bill", value: { lovelace: 1n, [tokenA]: 5n } }],
            }),
          },
        ),
      "OUTPUT_BELOW_MIN_COIN",
    );
    expect(error.details.coin).toBe(least + 1n);
  });
});

describe("changeSelection while the fee is an estimate", () => {
  const units = { mem: 1000, steps: 2000 };
  /** The same transaction with the units of its script evaluated, and with them stated */
  const both = async (
    parts: (redeemer: Partial<RedeemerInput>) => TxPart[],
    utxos: Utxo[],
    changeSelection: SelectChange,
  ) => {
    const [evaluated, stated] = await Promise.all(
      [{}, { exUnits: units }].map((redeemer) =>
        scripted().build(parts(redeemer), {
          payer: { changeAddress: wallet, utxos },
          changeSelection,
        }),
      ),
    );
    expectSound(evaluated!);
    return { evaluated: evaluated!, stated: stated! };
  };
  let spends = 0;
  /** Parts that spend the same output of the script each time */
  const spending =
    (lovelace: bigint, pays: bigint, data?: RedeemerInput["data"]) =>
    (redeemer: Partial<RedeemerInput>): TxPart[] => {
      nextLock = 0x1000 + spends;
      return [
        scriptSpend(lovelace, {}, { ...redeemer, ...(data && { data }) }),
        pay({ lovelace: pays }),
      ];
    };
  beforeEach(() => void spends++);

  it("may send the rest back to the script that pays, though the estimate takes more", async () => {
    const datum = { type: "inline" as const, data: mConStr0([]) };
    const { evaluated, stated } = await both(
      spending(ada(10), ada(7.5)),
      [utxo(ada(20)), utxo(ada(7))],
      () => ({ rest: { address: scriptAddress, datum } }),
    );
    expect(evaluated.tx).toBe(stated.tx);
    expect(evaluated.selectedInputs).toEqual([]);
    expect(evaluated.outputs[1]!.address).toBe(scriptAddress);
  });

  it("may set apart what the change holds at the fee of the units alone", async () => {
    const funds = [utxo(ada(12.6))];
    const answers: SelectChange[] = [
      // All of it, less than an output needs at the estimate
      ({ change }) => ({ create: [{ value: change, label: "all" }] }),
      // Less than nothing at the estimate
      ({ change }) => ({
        create: [{ value: { lovelace: change.lovelace - ada(1) } }],
      }),
    ];
    for (const changeSelection of answers) {
      const { evaluated, stated } = await both(
        spending(ada(2), ada(12)),
        funds,
        changeSelection,
      );
      expect(evaluated.tx).toBe(stated.tx);
    }
  });

  it("may leave a redeemer the output of a wish the estimate has no room for", async () => {
    const { evaluated, stated } = await both(
      spending(ada(2), ada(11), (tx) => mConStr0([tx.output("fuel")])),
      [utxo(ada(12.6))],
      () => ({
        create: [
          { value: { lovelace: ada(2) }, label: "fuel", optional: true },
        ],
      }),
    );
    expect(evaluated.tx).toBe(stated.tx);
    expect(evaluated.outputs[1]!.label).toBe("fuel");
  });

  it("is refused for what no fee makes possible, as at the first estimate", async () => {
    const fees: bigint[] = [];
    const error = await expectCode(
      () =>
        scripted().build([scriptSpend(ada(2)), pay({ lovelace: ada(11) })], {
          payer: { changeAddress: wallet, utxos: [utxo(ada(12.6))] },
          changeSelection: ({ fee }) => {
            fees.push(fee);
            return { create: [{ value: { lovelace: 5n } }] };
          },
        }),
      "OUTPUT_BELOW_MIN_COIN",
    );
    expect(error.details.coin).toBe(5n);
    expect(fees.length).toBeGreaterThan(1);
  });
});

describe("strategies of a builder", () => {
  const reserve =
    (label: string): SelectChange =>
    () => ({
      create: [{ value: { lovelace: ada(5) }, label }],
    });
  const labelsOf = (built: BuiltTxData) =>
    built.outputs.flatMap((o) => (o.label ? [o.label] : []));

  it("serve every build that names none, and null is the built-in one", async () => {
    const asked: string[] = [];
    const own = builder({
      changeSelection: { name: "reserve", selectChange: reserve("own") },
      coinSelection: ({ candidates }) => {
        asked.push("own");
        return candidates;
      },
    });
    const payer = {
      changeAddress: wallet,
      utxos: [utxo(ada(50)), utxo(ada(40))],
    };
    const parts = pay({ lovelace: ada(10) });
    const usual = await own.build(parts, { payer });
    expect(labelsOf(usual)).toEqual(["own"]);
    expect(usual.inputs).toHaveLength(2);
    expect(asked).toEqual(["own"]);

    const given = await own.build(parts, {
      payer,
      changeSelection: reserve("given"),
      coinSelection: ({ candidates }) => candidates.slice(0, 1),
    });
    expect(labelsOf(given)).toEqual(["given"]);
    expect(given.inputs).toHaveLength(1);

    const builtIn = await own.build(parts, {
      payer,
      changeSelection: null,
      coinSelection: null,
    });
    expect(asked).toEqual(["own"]);
    expect(builtIn.tx).toBe((await builder().build(parts, { payer })).tx);

    // The parts added to a builder keep its strategies
    const added = await own.add(parts).build([], { payer });
    expect(labelsOf(added)).toEqual(["own"]);
  });

  it("are not asked in a sweep, where one given with it is refused", async () => {
    const own = builder({ changeSelection: reserve("own") });
    const payer = { changeAddress: wallet, utxos: [utxo(ada(50))] };
    const swept = await own.build([], { payer, sendAllTo: other });
    expect(swept.outputs).toHaveLength(1);
    const error = await expectCode(
      () =>
        own.build([], {
          payer,
          sendAllTo: other,
          changeSelection: reserve("given"),
        }),
      "INVALID_OPTION",
    );
    expect(error.details.option).toBe("changeSelection");
  });

  it("are called on their object, and refused at once when they are none", async () => {
    class Reserve {
      readonly name = "reserve";
      constructor(private readonly lovelace: bigint) {}
      selectChange() {
        return { create: [{ value: { lovelace: this.lovelace } }] };
      }
    }
    const built = await builder({
      changeSelection: new Reserve(ada(9)),
    }).build(pay({ lovelace: ada(10) }), {
      payer: { changeAddress: wallet, utxos: [utxo(ada(50))] },
    });
    expect(built.outputs[1]!.value.lovelace).toBe(ada(9));
    for (const extra of [
      { coinSelection: {} },
      { coinSelection: false },
      { changeSelection: "" },
      { changeSelection: "largest" },
      { changeSelection: { name: "x", selectInputs: () => [] } },
    ]) {
      expect(() => builder(extra as never)).toThrow(TxBuildError);
      await expectCode(
        () => build(pay({ lovelace: ada(5) }), [utxo(ada(50))], extra as never),
        "INVALID_OPTION",
      );
    }
  });
});

describe('canSelect answering "last"', () => {
  const lastOf =
    (...held: Utxo[]) =>
    (u: Utxo) =>
      keysOf(held).includes(keyOf(u)) ? ("last" as const) : true;

  it("is taken only when the others do not do, and after them", async () => {
    const reserve = utxo(ada(100));
    const [a, b] = [utxo(ada(20)), utxo(ada(15))];
    const canSelect = lastOf(reserve);
    const without = await build(pay({ lovelace: ada(30) }), [reserve, a, b], {
      canSelect,
    });
    expect(keysOf(without.selectedInputs)).toEqual(keysOf([a, b]));
    const withIt = await build(pay({ lovelace: ada(50) }), [reserve, a, b], {
      canSelect,
    });
    expect(keysOf(withIt.selectedInputs)).toEqual(keysOf([a, b, reserve]));
    const short = await expectCode(
      () => build(pay({ lovelace: ada(500) }), [reserve, a, b], { canSelect }),
      "INSUFFICIENT_FUNDS",
    );
    // What it counts as available holds them too
    expect(short.details.available).toBe(ada(135));
  });

  it("is taken for a token after the others that hold it", async () => {
    const [reserve, own] = [
      utxo(ada(20), { [tokenA]: 10n }),
      utxo(ada(20), { [tokenA]: 5n }),
    ];
    const built = await build(
      pay({ lovelace: ada(2), [tokenA]: 7n }),
      [reserve, own],
      { canSelect: (u) => (keyOf(u) === keyOf(reserve) ? "last" : true) },
    );
    expect(keysOf(built.selectedInputs)).toEqual(keysOf([own, reserve]));
  });

  it("is told to coinSelection, which is asked again with them", async () => {
    const reserve = utxo(ada(100));
    const a = utxo(ada(20));
    const seen: string[][] = [];
    const coinSelection: SelectInputs = ({ candidates, last }) => {
      seen.push(keysOf(last));
      return candidates;
    };
    await build(pay({ lovelace: ada(50) }), [reserve, a], {
      canSelect: lastOf(reserve),
      coinSelection,
    });
    expect(seen).toEqual([[], [keyOf(reserve)]]);
  });

  it("is told of each use, and collateral takes them only when the others do not cover it", async () => {
    const reserve = utxo(ada(5));
    const funds = utxo(ada(50));
    const parts = [scriptSpend(), pay({ lovelace: ada(20) })];
    const kept = await scripted().build(parts, {
      payer: { changeAddress: wallet, utxos: [reserve, funds] },
      canSelect: (u, use) =>
        use === "collateral" || keyOf(u) !== keyOf(reserve) ? true : "last",
    });
    expectSound(kept);
    expect(keysOf(kept.collateral!.inputs)).toEqual([keyOf(reserve)]);
    expect(keysOf(kept.selectedInputs)).toEqual([keyOf(funds)]);
    const only = await scripted().build(parts, {
      payer: { changeAddress: wallet, utxos: [reserve, funds] },
      canSelect: (u, use) => (use === "payment" ? true : "last"),
    });
    expect(only.collateral!.inputs).toHaveLength(1);
  });

  it("is taken when the others make the transaction too large", async () => {
    const reserve = utxo(ada(100_000));
    const dust = Array.from({ length: 500 }, () => utxo(ada(2)));
    const built = await build(pay({ lovelace: ada(900) }), [reserve, ...dust], {
      canSelect: lastOf(reserve),
    });
    expectSound(built);
    expect(keysOf(built.selectedInputs)).toEqual([keyOf(reserve)]);
    // They do not make it fit either: the error is the one without them
    const error = await expectCode(
      () =>
        build(pay({ lovelace: ada(900) }), [utxo(ada(3)), ...dust], {
          canSelect: (u) => (u.value.lovelace === ada(3) ? "last" : true),
        }),
      "TX_TOO_LARGE",
    );
    expect(error.details.cause).toBe("selection");
  });

  it("is taken as any other when the others and it together are too large", async () => {
    // The small ones lack the funds; after them the transaction would not fit
    const reserve = utxo(ada(10_000));
    const small = Array.from({ length: 450 }, () => utxo(ada(2)));
    const built = await build(
      pay({ lovelace: ada(1000) }),
      [reserve, ...small],
      {
        canSelect: lastOf(reserve),
      },
    );
    expectSound(built);
    expect(keysOf(built.selectedInputs)).toEqual([keyOf(reserve)]);
  });

  it("is taken when the tokens of the other one make the transaction too large", async () => {
    const heavy = utxo(
      ada(500),
      Object.fromEntries(
        Array.from({ length: 110 }, (_, i) => [mockTokenUnit(1000 + i), 1n]),
      ),
    );
    const plain = utxo(ada(400));
    const parts = Array.from({ length: 190 }, () => pay({ lovelace: ada(1) }));
    const built = await build(parts, [heavy, plain], {
      canSelect: lastOf(plain),
    });
    expectSound(built);
    expect(keysOf(built.selectedInputs)).toEqual([keyOf(plain)]);
  });

  it("is put up last of what a wallet's getCollateral gives, asked about once", async () => {
    const [dust, late, free] = [utxo(ada(1.1)), utxo(ada(5)), utxo(ada(6))];
    const asked: string[] = [];
    const wallets = (answer: Utxo[]) => ({
      getNetworkId: async () => 0,
      getChangeAddress: async () =>
        Address.fromString(wallet)!.toBytes().toString(),
      getUtxos: async () => [asCbor(dust)],
      getCollateral: async () => answer.map(asCbor),
      signTx: async () => "",
    });
    const of = (answer: Utxo[]) =>
      scripted().build([scriptSpend()], {
        payer: wallets(answer),
        canSelect: (u, use) => {
          asked.push(`${use} ${keyOf(u)}`);
          return keyOf(u) === keyOf(late) ? "last" : keyOf(u) !== keyOf(dust);
        },
      });
    expect(keysOf((await of([late, free])).collateral!.inputs)).toEqual([
      keyOf(free),
    ]);
    expect(new Set(asked).size).toBe(asked.length);
    asked.length = 0;
    expect(keysOf((await of([late])).collateral!.inputs)).toEqual([
      keyOf(late),
    ]);
  });

  it("is spent by a sweep, and any other text or a promise is INVALID_OPTION", async () => {
    const reserve = utxo(ada(100));
    const built = await build([], [reserve, utxo(ada(5))], {
      sendAllTo: other,
      canSelect: lastOf(reserve),
    });
    expect(built.inputs).toHaveLength(2);
    for (const answer of ["never", "", Promise.resolve(false)]) {
      const error = await expectCode(
        () =>
          build(pay({ lovelace: ada(5) }), [reserve], {
            canSelect: () => answer as never,
          }),
        "INVALID_OPTION",
      );
      expect(error.details.option).toBe("canSelect");
    }
  });
});

describe("price of a selection", () => {
  /** Answers with the first candidate `price` calls enough, noting its price */
  const single = () => {
    const noted: SelectionPrice[] = [];
    const coinSelection: SelectInputs = ({ candidates, price }) => {
      for (const each of candidates) {
        const priced = price([each]);
        if (!priced.enough) continue;
        noted.push(priced);
        return [each];
      }
      return [];
    };
    return { noted, coinSelection };
  };

  it("is what the build then comes to", async () => {
    const utxos = [utxo(ada(9)), utxo(ada(10.5)), utxo(ada(12)), utxo(ada(90))];
    const { noted, coinSelection } = single();
    const built = await build(pay({ lovelace: ada(10) }), utxos, {
      coinSelection,
    });
    expectSound(built);
    expect(keysOf(built.selectedInputs)).toEqual([keyOf(utxos[2]!)]);
    expect(noted).toHaveLength(1);
    expect(noted[0]).toEqual({
      enough: true,
      fits: true,
      need: { lovelace: 0n },
      change: { lovelace: ada(2) - built.fee },
      fee: built.fee,
      size: noted[0]!.size,
    });
    const signed = noted[0]!.size;
    expect(built.fee).toBe(
      BigInt(Math.ceil(signed * params.minFeeA + params.minFeeB)),
    );
  });

  it("is what the build comes to when a wish does not survive the fee", async () => {
    const funds = utxo(ada(13));
    const noted: SelectionPrice[] = [];
    const built = await build(pay({ lovelace: ada(10) }), [funds], {
      changeSelection: () => ({
        create: [{ value: { lovelace: ada(2.02) }, optional: true }],
      }),
      coinSelection: ({ candidates, price }) => {
        noted.push(price(candidates));
        return candidates;
      },
    });
    expectSound(built);
    expect(built.outputs).toHaveLength(2);
    expect(noted[0]).toMatchObject({
      enough: true,
      fee: built.fee,
      change: { lovelace: ada(3) - built.fee },
    });
  });

  it("may be asked for one UTxO at a time, however many it takes", async () => {
    const built = await build(
      pay({ lovelace: ada(110) }),
      Array.from({ length: 100 }, () => utxo(ada(2))),
      { coinSelection: ({ candidates }) => candidates.slice(0, 1) },
    );
    expectSound(built);
    expect(built.inputs).toHaveLength(56);
  });

  it("counts the division of the change, and says what is missing", async () => {
    const seen: SelectionPrice[] = [];
    await build(pay({ lovelace: ada(10) }), [utxo(ada(16)), utxo(ada(30))], {
      changeSelection: () => ({
        create: [{ value: { lovelace: ada(8) } }],
      }),
      coinSelection: ({ candidates, price }) => {
        seen.push(price(), price([candidates[0]!]), price(candidates));
        return candidates;
      },
    });
    expect(seen.map(({ enough }) => enough)).toEqual([false, false, true]);
    expect(seen[0]!.need.lovelace).toBeGreaterThan(ada(10));
    expect(seen[1]!.need.lovelace).toBeGreaterThan(ada(2));
    expect(seen[1]!.need.lovelace).toBeLessThan(ada(4));
    expect(seen[2]!.need).toEqual({ lovelace: 0n });
  });

  it("does not fit when no output holds the change, whatever its datum is made of", async () => {
    const tokens = Object.fromEntries(
      Array.from({ length: 160 }, (_, i) => [mockTokenUnit(5000 + i), 1n]),
    );
    const [heavy, plain] = [utxo(ada(50), tokens), utxo(ada(40))];
    const datums: OutputParams["datum"][] = [
      undefined,
      { type: "inline", data: 1n },
      ({ value }) => ({ type: "inline", data: value.lovelace }),
    ];
    for (const datum of datums) {
      const noted: SelectionPrice[] = [];
      const built = await build(
        [
          pay({ lovelace: ada(10) }),
          output({ address: wallet, value: {}, change: true, datum }),
        ],
        [heavy, plain],
        {
          coinSelection: ({ price }) => {
            noted.push(price([heavy]));
            return [plain];
          },
        },
      );
      expect(noted).toMatchObject([{ enough: true, fits: false }]);
      expect(keysOf(built.selectedInputs)).toEqual([keyOf(plain)]);
    }
  });

  it("is told of a short set though a redeemer asks for an output changeSelection makes", async () => {
    const [small, enough] = [utxo(ada(1.5)), utxo(ada(30))];
    const data: RedeemerInput["data"] = (tx) => mConStr0([tx.output("fuel")]);
    const parts = [
      scriptSpend(ada(2), {}, { data }),
      pay({ lovelace: ada(8) }),
    ];
    const of = (coinSelection?: SelectInputs) =>
      scripted().build(parts, {
        payer: { changeAddress: wallet, utxos: [small, enough] },
        changeSelection: () => ({
          create: [{ value: { lovelace: ada(3) }, label: "fuel" }],
        }),
        ...(coinSelection && { coinSelection }),
      });
    const told: boolean[] = [];
    const built = await of(({ candidates, price }) => {
      const sets = candidates.map((each) => ({
        each,
        enough: price([each]).enough,
      }));
      told.push(...sets.map((set) => set.enough));
      return sets.filter((set) => set.enough).map(({ each }) => each);
    });
    expectSound(built);
    expect(new Set(told)).toEqual(new Set([true, false]));
    expect(built.tx).toBe((await of()).tx);
    expect(built.outputs[1]!.label).toBe("fuel");
  });

  it("does not fit past the size of a transaction, and refuses what is no candidate", async () => {
    const dust = Array.from({ length: 500 }, () => utxo(ada(2)));
    const big = utxo(ada(5000));
    const fits: boolean[] = [];
    await build(pay({ lovelace: ada(900) }), [...dust, big], {
      coinSelection: ({ candidates, price }) => {
        const plain = candidates.filter((u) => u.value.lovelace === ada(2));
        fits.push(price(plain).fits, price([big]).fits);
        return [big];
      },
    });
    expect(fits).toEqual([false, true]);
    const error = await expectCode(
      () =>
        build(pay({ lovelace: ada(900) }), [big], {
          coinSelection: ({ price }) => {
            price([utxo(ada(1))]);
            return [big];
          },
        }),
      "INVALID_SELECTION",
    );
    expect(error.details.reason).toBe("notACandidate");
  });

  it("is told of a set without the input a redeemer asks for", async () => {
    const [mine, another] = [utxo(ada(30)), utxo(ada(40))];
    const data: RedeemerInput["data"] = (tx) => mConStr0([tx.input(mine)]);
    const told: boolean[] = [];
    const built = await scripted().build(
      [scriptSpend(ada(2), {}, { data }), pay({ lovelace: ada(8) })],
      {
        payer: { changeAddress: wallet, utxos: [another, mine] },
        coinSelection: ({ price }) => {
          told.push(price([another]).enough);
          return [mine];
        },
      },
    );
    expectSound(built);
    expect(new Set(told)).toEqual(new Set([true]));
  });

  it("leaves out the wishes the transaction has no room for", async () => {
    const wish = (_: unknown, i: number) => ({
      value: { lovelace: ada(20) },
      optional: true,
      datum: {
        type: "hash" as const,
        embed: true,
        data: Array.from({ length: 48 }, () => `0${i}`.repeat(62)),
      },
    });
    const noted: SelectionPrice[] = [];
    const built = await build(pay({ lovelace: ada(10) }), [utxo(ada(500))], {
      changeSelection: () => ({ create: Array.from({ length: 7 }, wish) }),
      coinSelection: ({ candidates, price }) => {
        noted.push(price(candidates));
        return candidates;
      },
    });
    expectSound(built);
    expect(built.outputs.length).toBeLessThan(9);
    expect(noted[0]).toMatchObject({
      enough: true,
      fits: true,
      fee: built.fee,
    });
  });
});

describe("random transactions", () => {
  /** A generator of numbers below n, the same for a seed */
  const randomOf = (seed: number) => {
    let state = seed >>> 0;
    return (n: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * n);
    };
  };
  const units = [tokenA, tokenB, mockTokenUnit(3)];
  const valueOfPart = (part: Extract<TxPart, { kind: "output" }>): Assets => ({
    lovelace: BigInt(part.output.amount.coin ?? 0),
    ...Object.fromEntries(
      Object.entries(part.output.amount.multiasset ?? {}).flatMap(
        ([policy, assets]) =>
          Object.entries(assets).map(([name, n]) => [policy + name, BigInt(n)]),
      ),
    ),
  });

  const changeOf = (random: (n: number) => number): SelectChange => {
    const [kind, percent, optional] = [random(6), random(100), random(2) === 0];
    return ({ change }) => {
      const tokens = Object.entries(change).filter(
        ([unit, n]) => unit !== "lovelace" && n! > 0n,
      ) as [string, bigint][];
      const share = (change.lovelace * BigInt(percent)) / 100n;
      switch (kind) {
        case 0:
          return {};
        case 1:
          return {
            create: tokens.map(([unit, n]) => ({
              value: { [unit]: n },
              optional,
            })),
          };
        case 2:
          return {
            create: [
              { value: { lovelace: share }, address: other, optional: true },
            ],
          };
        case 3:
          return {
            add: tokens.map(([unit, n]) => ({
              output: 0,
              value: { [unit]: n },
            })),
          };
        case 4:
          return { rest: { output: 0, payerFunds: true } };
        default:
          return {
            create: [{ value: { lovelace: ada(3) }, optional }],
            rest: { address: other, payerFunds: true },
          };
      }
    };
  };

  it("are sound or refused for lack of funds, however their inputs and change are chosen", async () => {
    const outcomes = { built: 0, refused: 0 };
    for (let seed = 1; seed <= 400; seed++) {
      const random = randomOf(seed);
      const value = (least: number, most: number) => ({
        lovelace: ada(least) + BigInt(random(most * 1_000_000)),
        ...Object.fromEntries(
          units
            .filter(() => random(3) === 0)
            .map((unit) => [unit, BigInt(1 + random(20))]),
        ),
      });
      const utxos = Array.from({ length: 2 + random(12) }, () => {
        const { lovelace, ...tokens } = value(1.5, 20);
        return utxo(lovelace, tokens);
      });
      const parts: TxPart[] = Array.from({ length: 1 + random(3) }, () =>
        pay(value(2, 8)),
      );
      if (random(3) === 0)
        parts.push(
          output({
            address: wallet,
            value: {},
            change: true,
            ...(random(2) === 0 && {
              datum: ({ value: held, fee }) => ({
                type: "inline" as const,
                data: mConStr0([held.lovelace, fee]),
              }),
            }),
          }),
        );
      const lateOnes = new Set(utxos.filter(() => random(3) === 0).map(keyOf));
      const options: Omit<BuildOptions, "payer"> = {
        canSelect: (u) => (lateOnes.has(keyOf(u)) ? "last" : true),
        ...(random(2) === 0 && {
          coinSelection: ({ candidates, price }) => {
            const taken: Utxo[] = [];
            for (const each of candidates) {
              taken.push(each);
              if (price(taken).enough) break;
            }
            return taken;
          },
        }),
        ...(random(3) > 0 && { changeSelection: changeOf(random) }),
      };
      let built: BuiltTxData;
      try {
        built = await build(parts, utxos, options);
      } catch (error) {
        if (!TxBuildError.is(error, "INSUFFICIENT_FUNDS"))
          throw new Error(`seed ${seed}: ${String(error)}`, { cause: error });
        outcomes.refused++;
        // Refused only when the wallet is short of a token, or close to it in lovelace
        const paid = totals(
          parts.flatMap((part) =>
            part.kind === "output" && !part.change ? [valueOfPart(part)] : [],
          ),
        );
        const held = totals(utxos.map((u) => u.value));
        const short = Object.entries(paid).some(
          ([unit, n]) =>
            (held[unit] ?? 0n) < n + (unit === "lovelace" ? ada(12) : 0n),
        );
        if (!short)
          throw new Error(`seed ${seed} is refused`, { cause: error });
        continue;
      }
      expectSound(built);
      outcomes.built++;
    }
    expect(outcomes.built).toBeGreaterThan(200);
    expect(outcomes.refused).toBeGreaterThan(20);
  });
});
