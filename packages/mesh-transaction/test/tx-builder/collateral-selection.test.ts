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
  keyHashToRewardAddress,
  resolvePlutusScriptAddress,
  Transaction,
  TxCBOR,
} from "@meshsdk/core-cst";

import {
  BuildOptions,
  BuiltTxData,
  collateral,
  CollateralContext,
  collateralReturn,
  output,
  OutputDatum,
  PartsInput,
  referenceInput,
  SelectChange,
  SelectCollateral,
  SelectionUse,
  spend,
  TxBuilder,
  TxBuildError,
  TxBuildErrorCode,
  TxError,
  Utxo,
  withdrawal,
} from "../../src/tx-builder";
import {
  alwaysFailCbor,
  alwaysFailHash,
  alwaysSucceedCbor,
  baseAddress,
  keyHashHex,
} from "../test-util";
import { asCbor, asMesh } from "./utxo-util";

const network = "preprod";
const params: Protocol = { ...DEFAULT_PROTOCOL_PARAMETERS };
const costModels = [
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
];
const wallet = baseAddress(1);
const recipient = baseAddress(2);
const second = baseAddress(3);
const plutusScript = { code: alwaysSucceedCbor, version: "V3" as const };
const scriptAddress = resolvePlutusScriptAddress(plutusScript, 0);
const unitInline: OutputDatum = {
  type: "inline",
  data: { type: "CBOR", content: "d87980" },
};
const token = `${"ab".repeat(28)}746f6b656e`;

const ada = (n: number) => BigInt(Math.round(n * 1_000_000));
let nextHash = 0xc00;
/** A UTxO of the wallet */
const utxo = (
  lovelace: bigint,
  tokens: Record<string, bigint> = {},
  address = wallet,
): Utxo => ({
  txHash: (++nextHash).toString(16).padStart(64, "a"),
  outputIndex: 0,
  address,
  value: { lovelace, ...tokens },
});
const keyOf = (u: Utxo) => `${u.txHash}#${u.outputIndex}`;
const keysOf = (utxos: readonly Utxo[]) => utxos.map(keyOf);
const lovelaceIn = (utxos: readonly Utxo[]) =>
  utxos.reduce((total, u) => total + u.value.lovelace, 0n);
const pay = (lovelace: bigint) =>
  output({ address: recipient, value: { lovelace } });

const caught = async (run: () => unknown): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected an error");
};

const expectCode = async <C extends TxBuildErrorCode>(
  run: () => unknown,
  code: C,
): Promise<TxBuildError<C>> => {
  const error = await caught(run);
  expect(error).toBeInstanceOf(TxBuildError);
  expect((error as TxBuildError).code).toBe(code);
  expect(TxError.is(error, code)).toBe(true);
  return error as TxBuildError<C>;
};

/** Redeemer tags as `IEvaluator` reports them, by the ledger's tag number */
const TAGS: Action["tag"][] = [
  "SPEND",
  "MINT",
  "CERT",
  "REWARD",
  "VOTE",
  "PROPOSE",
];

/** Prices every redeemer at the same units, telling `evaluated` each time */
const evaluatorOf = (
  units = { mem: 1000, steps: 2000 },
  evaluated: () => void = () => undefined,
): IEvaluator => ({
  evaluateTx: async (tx) => {
    evaluated();
    return (
      Transaction.fromCbor(TxCBOR(tx)).witnessSet().redeemers()?.values() ?? []
    ).map((r) => ({
      tag: TAGS[r.tag()]!,
      index: Number(r.index()),
      budget: units,
    }));
  },
});

const scripted = (
  options: Partial<ConstructorParameters<typeof TxBuilder>[0]> = {},
) =>
  new TxBuilder({
    network,
    params,
    costModels,
    evaluator: evaluatorOf(),
    ...options,
  });

let nextLock = 0;
/** A spend of an always-succeeding script's output */
const scriptSpend = (lovelace = ada(10)) =>
  spend.plutus({
    utxo: {
      txHash: (++nextLock).toString(16).padStart(64, "d"),
      outputIndex: 0,
      address: scriptAddress,
      value: { lovelace },
      datum: unitInline,
    },
    script: plutusScript,
    redeemer: { data: mConStr0([]) },
  });

const build = (
  parts: PartsInput,
  utxos: Utxo[],
  options: Omit<BuildOptions, "payer"> = {},
  builder = scripted(),
) =>
  builder.build(parts, {
    payer: { changeAddress: wallet, utxos },
    ...options,
  });

/** A `collateralSelection` recording each call, answering with `answer` */
const recording = (
  answer: SelectCollateral = ({ candidates }) => candidates.slice(0, 1),
) => {
  const calls: CollateralContext[] = [];
  const collateralSelection: SelectCollateral = (context) => {
    calls.push(context);
    return answer(context);
  };
  return { collateralSelection, calls };
};

/** The same UTxOs as a CIP-30 wallet gives them, with what its getCollateral answers */
const asWallet = (
  own: readonly Utxo[],
  getCollateral: () => Promise<Utxo[]>,
) => ({
  getNetworkId: async () => 0,
  getChangeAddress: async () =>
    Address.fromString(wallet)!.toBytes().toString(),
  getUtxos: async () => own.map(asCbor),
  getCollateral: async () => (await getCollateral()).map(asCbor),
  signTx: async () => "a0",
});

/** A UTxO that is no input, the first one */
const apart: SelectCollateral = ({ candidates, inputs }) =>
  candidates.filter((u) => !inputs.includes(u)).slice(0, 1);

/** The collateral covers the ledger's share of the fee, and its inputs hold what it states */
const expectSound = (built: BuiltTxData) => {
  const { inputs, total, return: returned } = built.collateral!;
  expect(total * 100n).toBeGreaterThanOrEqual(
    built.fee * BigInt(params.collateralPercent),
  );
  expect(lovelaceIn(inputs)).toBe(total + (returned?.value.lovelace ?? 0n));
  expect(inputs.length).toBeGreaterThan(0);
  expect(inputs.length).toBeLessThanOrEqual(params.maxCollateralInputs);
  expect(new Set(keysOf(inputs)).size).toBe(inputs.length);
};

describe("TxBuilder: collateralSelection", () => {
  it("puts up what it answers, told the lovelace missing, the candidates and the inputs", async () => {
    const own = [utxo(ada(30)), utxo(ada(6)), utxo(ada(5), { [token]: 1n })];
    const script = scriptSpend();
    const { collateralSelection, calls } = recording(({ candidates }) => [
      {
        txHash: candidates[1]!.txHash,
        outputIndex: candidates[1]!.outputIndex,
      },
    ]);
    const built = await build([script, pay(ada(20))], [...own].reverse(), {
      collateralSelection,
    });
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(own[1]!)]);
    expectSound(built);

    const { need, candidates, inputs } = calls.at(-1)!;
    expect(need).toEqual({ lovelace: built.collateral!.total });
    // In the order of their out refs, tokens and all, the input among them
    expect(keysOf(candidates)).toEqual(keysOf(own));
    expect(keysOf(inputs).sort()).toEqual(keysOf(built.inputs).sort());
    expect(candidates.filter((u) => inputs.includes(u)).map(keyOf)).toEqual([
      keyOf(own[0]!),
    ]);
  });

  it("is asked only once the scripts are evaluated, and not when none runs", async () => {
    const events: string[] = [];
    const { collateralSelection, calls } = recording((context) => {
      events.push("asked");
      return context.candidates.slice(0, 1);
    });
    const builder = scripted({
      evaluator: evaluatorOf(undefined, () => events.push("evaluated")),
    });
    await build(
      scriptSpend(),
      [utxo(ada(5))],
      { collateralSelection },
      builder,
    );
    expect(events[0]).toBe("evaluated");
    expect(events).toContain("asked");

    calls.length = 0;
    await build(pay(ada(2)), [utxo(ada(5))], { collateralSelection }, builder);
    expect(calls).toEqual([]);
  });

  it("is never asked for nothing: the need is of a fee, and at least one lovelace", async () => {
    const { collateralSelection, calls } = recording();
    await build(scriptSpend(), [utxo(ada(5))], { collateralSelection });
    for (const { need } of calls)
      expect(need.lovelace).toBeGreaterThan(200_000n);

    // A given fee of none, on a network that asks for none
    calls.length = 0;
    const free = scripted({
      params: { ...params, minFeeA: 0, minFeeB: 0, priceMem: 0, priceStep: 0 },
    });
    const built = await build(
      scriptSpend(),
      [utxo(ada(5))],
      { collateralSelection },
      free,
    );
    expect(built.fee).toBe(0n);
    expect(calls.map(({ need }) => need)).toContainEqual({ lovelace: 1n });
    expect(built.collateral!.inputs).toHaveLength(1);
  });

  it("is asked again for what its answer leaves missing, the lovelace of a return included", async () => {
    // The first holds less than the collateral, the second leaves too little to return its token
    const own = [
      utxo(100_000n),
      utxo(1_200_000n, { [token]: 1n }),
      utxo(ada(40)),
    ];
    const { collateralSelection, calls } = recording();
    const built = await build(scriptSpend(), own, { collateralSelection });
    expect(keysOf(built.collateral!.inputs)).toEqual(keysOf(own));
    expect(built.collateral!.return!.value[token]).toBe(1n);
    expectSound(built);

    const [first, again, last] = calls.slice(-3);
    expect(keysOf(first!.candidates)).toEqual(keysOf(own));
    expect(keysOf(again!.candidates)).toEqual(keysOf(own.slice(1)));
    expect(again!.need.lovelace).toBe(first!.need.lovelace - 100_000n);
    expect(keysOf(last!.candidates)).toEqual([keyOf(own[2]!)]);
    // What is left of the second is short of the lovelace an output with the token holds
    const left = 100_000n + 1_200_000n - built.collateral!.total;
    expect(last!.need.lovelace).toBeGreaterThan(ada(1) - left);
    expect(last!.need.lovelace).toBeLessThan(ada(1.3) - left);
  });

  it("leaves the choice to the built-in rule with null, whatever the builder's own is", async () => {
    const own = [utxo(ada(9)), utxo(ada(30)), utxo(ada(7))];
    const parts = [scriptSpend(), pay(ada(20))];
    const plain = await build(parts, own);
    expect(keysOf(plain.collateral!.inputs)).toEqual([keyOf(own[2]!)]);
    const { collateralSelection, calls } = recording(() => null);
    expect((await build(parts, own, { collateralSelection })).tx).toBe(
      plain.tx,
    );
    expect(calls.length).toBeGreaterThan(0);

    const builder = scripted({
      collateralSelection: ({ candidates }) => candidates.slice(0, 1),
    });
    expect(
      keysOf((await build(parts, own, {}, builder)).collateral!.inputs),
    ).toEqual([keyOf(own[0]!)]);
    expect(
      (await build(parts, own, { collateralSelection: null }, builder)).tx,
    ).toBe(plain.tx);
    // One of the build comes before the builder's
    const last: SelectCollateral = ({ candidates }) => candidates.slice(1, 2);
    expect(
      keysOf(
        (await build(parts, own, { collateralSelection: last }, builder))
          .collateral!.inputs,
      ),
    ).toEqual([keyOf(own[1]!)]);
  });

  it("is INSUFFICIENT_COLLATERAL when it puts up nothing, with what is missing", async () => {
    const own = [utxo(100_000n), utxo(ada(40))];
    const none = await expectCode(
      () => build(scriptSpend(), own, { collateralSelection: () => [] }),
      "INSUFFICIENT_COLLATERAL",
    );
    expect(none.message).toContain("collateralSelection put up nothing");
    expect(none.details.available).toBe(0n);
    expect(none.details.required).toBeGreaterThan(200_000n);

    const short = await expectCode(
      () =>
        build(scriptSpend(), own, {
          collateralSelection: ({ candidates }) =>
            candidates.filter((u) => u.value.lovelace < ada(1)),
        }),
      "INSUFFICIENT_COLLATERAL",
    );
    expect(short.details.available).toBe(100_000n);
    expect(short.details.required).toBeGreaterThan(200_000n);
  });

  it("is INVALID_SELECTION for what is no candidate, and for more than a transaction takes", async () => {
    const own = [1, 2, 3, 4].map((n) => utxo(ada(n + 1)));
    const read = utxo(ada(50));
    const refused = await expectCode(
      () =>
        build([scriptSpend(), referenceInput({ utxo: read })], [...own, read], {
          collateralSelection: () => [read],
        }),
      "INVALID_SELECTION",
    );
    expect(refused.details).toEqual({
      reason: "notACandidate",
      utxo: { txHash: read.txHash, outputIndex: 0 },
    });
    expect(refused.message).toContain("collateralSelection");

    const many = await expectCode(
      () =>
        build(scriptSpend(), own, {
          collateralSelection: ({ candidates }) => candidates,
        }),
      "INVALID_SELECTION",
    );
    expect(many.details).toEqual({
      reason: "tooManyCollateral",
      count: 4,
      max: 3,
    });
    // Beside a given one: what it put up itself, and what is left for it
    const small = utxo(100_000n);
    const beside = await expectCode(
      () =>
        build([scriptSpend(), collateral({ utxo: small })], [small, ...own], {
          collateralSelection: ({ candidates }) => candidates.slice(0, 3),
        }),
      "INVALID_SELECTION",
    );
    expect(beside.details).toEqual({
      reason: "tooManyCollateral",
      count: 3,
      max: 2,
    });
    expect(beside.message).toMatch(/at most 2 beside the 1 given as parts/);
  });

  it("is not asked beside as many given ones as a transaction takes, and more are refused", async () => {
    const dust = [1, 2, 3, 4].map(() => utxo(50_000n));
    const given = dust.map((each, i) =>
      collateral({ utxo: each, label: `dust ${i}` }),
    );
    const { collateralSelection, calls } = recording();
    const options = { collateralSelection };
    const own = [...dust, utxo(ada(30))];
    const full = await expectCode(
      () => build([scriptSpend(), ...given.slice(0, 3)], own, options),
      "INSUFFICIENT_COLLATERAL",
    );
    expect(full.message).toMatch(/no input can be added to them/);
    expect(calls).toEqual([]);
    // The ledger takes no more of them, whether or not a script runs
    for (const parts of [
      [scriptSpend(), ...given],
      [pay(ada(5)), ...given],
    ])
      for (const topUpCollateral of [true, false]) {
        const error = await expectCode(
          () => build(parts, own, { topUpCollateral }),
          "INVALID_COLLATERAL",
        );
        expect(error).toMatchObject({ part: "collateral", label: "dust 3" });
        expect(error.message).toMatch(/4 collateral inputs .* at most 3/);
      }
  });

  it("is INVALID_OPTION when it answers with something else, and lets out what it throws", async () => {
    for (const answer of [undefined, "utxo", [{ txHash: 1 }], {}, true]) {
      const error = await expectCode(
        () =>
          build(scriptSpend(), [utxo(ada(5))], {
            collateralSelection: () => answer as never,
          }),
        "INVALID_OPTION",
      );
      expect(error.details.option).toBe("collateralSelection");
      expect(error.details.allowed).toContain("or null");
    }
    const own = new Error("its own");
    expect(
      await caught(() =>
        build(scriptSpend(), [utxo(ada(5))], {
          collateralSelection: () => {
            throw own;
          },
        }),
      ),
    ).toBe(own);
  });

  it("is a function of one argument or a strategy with a name, checked when it is given", async () => {
    const strategy = {
      name: "the last",
      options: { from: 1 },
      from: 1,
      selectCollateral(this: { from: number }, context: CollateralContext) {
        return context.candidates.slice(this.from);
      },
    };
    const own = [utxo(ada(9)), utxo(ada(30))];
    const builder = scripted({ collateralSelection: strategy });
    expect(builder.collateralSelection).toBe(strategy);
    expect(
      keysOf((await build(scriptSpend(), own, {}, builder)).collateral!.inputs),
    ).toEqual([keyOf(own[1]!)]);

    for (const bad of [
      "largest",
      { selectCollateral: () => [] },
      { name: "", selectCollateral: () => [] },
      { name: "inputs", selectInputs: () => [] },
      (need: unknown, candidates: unknown) => [need, candidates],
    ]) {
      const error = await expectCode(
        () => scripted({ collateralSelection: bad as never }),
        "INVALID_OPTION",
      );
      expect(error.details.option).toBe("collateralSelection");
      await expectCode(
        () => build(scriptSpend(), own, { collateralSelection: bad as never }),
        "INVALID_OPTION",
      );
    }
  });

  it("puts up beside given collateral what that lacks, and nothing with topUpCollateral: false", async () => {
    const small = utxo(100_000n);
    const own = [utxo(ada(9)), utxo(ada(30))];
    const parts = [scriptSpend(), collateral({ utxo: small, label: "own" })];
    const { collateralSelection, calls } = recording(({ candidates }) =>
      candidates.slice(1),
    );
    const built = await build(parts, [small, ...own], { collateralSelection });
    expect(keysOf(built.collateral!.inputs)).toEqual(keysOf([small, own[1]!]));
    expect(calls.at(-1)!.need.lovelace).toBe(
      built.collateral!.total - 100_000n,
    );
    expect(keysOf(calls.at(-1)!.candidates)).toEqual(keysOf(own));

    calls.length = 0;
    await expectCode(
      () =>
        build(parts, [small, ...own], {
          collateralSelection,
          topUpCollateral: false,
        }),
      "INSUFFICIENT_COLLATERAL",
    );
    // Given collateral that covers leaves it nothing to choose
    await build([scriptSpend(), collateral({ utxo: own[0]! })], own, {
      collateralSelection,
    });
    expect(calls).toEqual([]);
  });

  it("covers the total a collateral return part states, which must reach the minimum", async () => {
    const own = [utxo(ada(9)), utxo(ada(30))];
    const { collateralSelection, calls } = recording();
    const back = (totalCollateral: bigint) =>
      collateralReturn({ address: second, totalCollateral });
    const built = await build([scriptSpend(), back(ada(10))], own, {
      collateralSelection,
    });
    expect(calls.slice(-2).map(({ need }) => need.lovelace)).toEqual([
      ada(10),
      ada(1),
    ]);
    expect(keysOf(built.collateral!.inputs)).toEqual(keysOf(own));
    expect(built.collateral!.total).toBe(ada(10));
    expect(built.collateral!.return).toMatchObject({
      address: second,
      value: { lovelace: ada(29) },
    });

    calls.length = 0;
    const error = await expectCode(
      () => build([scriptSpend(), back(1000n)], own, { collateralSelection }),
      "INSUFFICIENT_COLLATERAL",
    );
    expect(error.details.available).toBe(1000n);
    expect(error.details.required).toBeGreaterThan(200_000n);
    expect(error.part).toBe("collateralReturn");
  });

  it("chooses among UTxOs with lovelace alone without a collateral return, all of it at stake", async () => {
    const own = [utxo(ada(9), { [token]: 1n }), utxo(ada(3)), utxo(ada(30))];
    const { collateralSelection, calls } = recording();
    const built = await build(scriptSpend(), own, {
      collateralSelection,
      collateralReturn: false,
    });
    expect(keysOf(calls.at(-1)!.candidates)).toEqual(keysOf(own.slice(1)));
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(own[1]!)]);
    expect(built.collateral!.total).toBe(ada(3));
    expect(built.collateral!.return).toBeUndefined();
  });

  it("is told what canSelect lets be put up, the last ones when nothing else will do", async () => {
    const own = [utxo(ada(9)), utxo(ada(8)), utxo(ada(7))];
    const [never, last, free] = own as [Utxo, Utxo, Utxo];
    const { collateralSelection, calls } = recording(({ candidates }) =>
      candidates.filter((u) => u.value.lovelace > ada(7)),
    );
    const built = await build(scriptSpend(), own, {
      collateralSelection,
      canSelect: (u, use) =>
        use === "payment" ||
        (keyOf(u) === keyOf(last) ? "last" : keyOf(u) !== keyOf(never)),
    });
    expect(keysOf(calls[0]!.candidates)).toEqual([keyOf(free)]);
    expect(keysOf(calls.at(-1)!.candidates)).toEqual(keysOf([last, free]));
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(last)]);
  });

  it("is asked of what a wallet's getCollateral gives, when it puts up none of the wallet's UTxOs", async () => {
    const own = utxo(ada(30));
    const reserve = [utxo(ada(5)), utxo(ada(6))];
    const { collateralSelection, calls } = recording(({ candidates }) =>
      candidates.filter((u) => u.value.lovelace === ada(6)),
    );
    const built = await scripted().build([scriptSpend(), pay(ada(20))], {
      payer: asWallet([own], async () => reserve),
      collateralSelection,
    });
    expect(keysOf(calls[0]!.candidates)).toEqual([keyOf(own)]);
    expect(keysOf(calls.at(-1)!.candidates)).toEqual(keysOf(reserve));
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(reserve[1]!)]);
  });

  it("reads UTxOs in any form the payer gives, and matches its answer whatever the case", async () => {
    const own = [utxo(ada(9)), utxo(ada(30))];
    const built = await scripted().build(scriptSpend(), {
      payer: { changeAddress: wallet, utxos: own.map(asMesh) },
      collateralSelection: ({ candidates }) => [
        { txHash: candidates[1]!.txHash.toUpperCase(), outputIndex: 0 },
      ],
    });
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(own[1]!)]);
  });
});

describe("TxBuilder: collateral the inputs would take", () => {
  /** Every candidate, in one answer */
  const everything = ({ candidates }: { candidates: readonly Utxo[] }) =>
    candidates;
  /** The largest one that is no input and holds 5 ada at least */
  const largest: SelectCollateral = ({ candidates, inputs }) =>
    candidates
      .filter((u) => u.value.lovelace >= ada(5) && !inputs.includes(u))
      .sort((a, b) => (a.value.lovelace > b.value.lovelace ? -1 : 1))
      .slice(0, 1);

  it("is kept from paying when nothing else is left to put up", async () => {
    const own = [utxo(ada(9)), utxo(ada(30)), utxo(ada(7))];
    const built = await build([scriptSpend(), pay(ada(12))], own, {
      coinSelection: everything,
      collateralSelection: apart,
    });
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(own[0]!)]);
    expect(keysOf(built.selectedInputs).sort()).toEqual(
      keysOf(own.slice(1)).sort(),
    );
    expectSound(built);
  });

  it("is what it would put up in as many answers as it takes", async () => {
    // Neither of the small ones covers alone
    const own = [utxo(150_000n), utxo(160_000n), utxo(ada(30))];
    const built = await build([scriptSpend(ada(40)), pay(ada(50))], own, {
      coinSelection: everything,
      collateralSelection: apart,
    });
    expect(keysOf(built.collateral!.inputs)).toEqual(keysOf(own.slice(0, 2)));
    expect(keysOf(built.selectedInputs)).toEqual([keyOf(own[2]!)]);
  });

  it("is its next choice when the payment cannot do without the first", async () => {
    const own = [utxo(ada(30)), utxo(ada(5))];
    const built = await build([scriptSpend(), pay(ada(25))], own, {
      coinSelection: everything,
      collateralSelection: apart,
    });
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(own[1]!)]);
    expect(keysOf(built.selectedInputs)).toEqual([keyOf(own[0]!)]);
  });

  it("is INSUFFICIENT_COLLATERAL when the payment takes every UTxO", async () => {
    const own = [utxo(ada(9)), utxo(ada(9))];
    const error = await expectCode(
      () =>
        build([scriptSpend(ada(2)), pay(ada(15))], own, {
          collateralSelection: apart,
        }),
      "INSUFFICIENT_COLLATERAL",
    );
    expect(error.message).toContain("collateralSelection put up nothing");
    // The built-in rule puts up an input
    await build([scriptSpend(ada(2)), pay(ada(15))], own);
  });

  it("is spared by a withdrawal the transaction may have, and by UTxOs to take last", async () => {
    const rewardAddress = keyHashToRewardAddress(keyHashHex(5), 0);
    const own = [utxo(ada(9)), utxo(ada(9))];
    const parts = [scriptSpend(ada(2)), pay(ada(15))];
    const helped = await build(
      [
        ...parts,
        withdrawal.pubKey({ rewardAddress, amount: ada(9), when: "needed" }),
      ],
      own,
      { collateralSelection: apart },
    );
    expect(helped.prototype.body.withdrawals).toEqual({
      [rewardAddress]: ada(9).toString(),
    });
    expect(helped.selectedInputs).toHaveLength(1);
    expect(helped.collateral!.inputs).toHaveLength(1);
    expect(keysOf(helped.collateral!.inputs)).not.toEqual(
      keysOf(helped.selectedInputs),
    );

    const last = utxo(ada(50));
    const lasting = await build(parts, [...own, last], {
      collateralSelection: apart,
      canSelect: (u, use) =>
        keyOf(u) !== keyOf(last) || (use === "payment" ? "last" : false),
    });
    expect(keysOf(lasting.selectedInputs)).toContain(keyOf(last));
    expectSound(lasting);
  });

  it("is an input in a sweep, which spends all of them", async () => {
    const own = [utxo(ada(9)), utxo(ada(9))];
    const error = await expectCode(
      () =>
        build(scriptSpend(), own, {
          sendAllTo: recipient,
          collateralSelection: apart,
        }),
      "INSUFFICIENT_COLLATERAL",
    );
    expect(error.message).toContain("collateralSelection put up nothing");
    const built = await build(scriptSpend(), own, {
      sendAllTo: recipient,
      collateralSelection: ({ candidates }) => candidates.slice(0, 1),
    });
    expect(built.selectedInputs).toHaveLength(2);
  });

  it("is as much as the inputs taken in its place call for", async () => {
    // Two small ones pay before the third holder does. With one of them kept that one is spent
    // too, and its tokens raise the fee: one small UTxO is no longer enough
    const small = [utxo(ada(1.4)), utxo(ada(1.4)), utxo(ada(1.4))];
    const holders = [1, 2, 3].map((i) =>
      utxo(
        ada(14),
        Object.fromEntries(
          Array.from({ length: 40 }, (_, k) => [
            `${`0${i}`.repeat(28)}${k.toString(16).padStart(64, "0")}`,
            1n,
          ]),
        ),
      ),
    );
    const evaluator = evaluatorOf({ mem: 6_000_000, steps: 3_000_000_000 });
    for (let n = 17; n < 20; n += 0.2) {
      const built = await build(
        [scriptSpend(ada(1.2)), pay(ada(n))],
        [...small, ...holders],
        { collateralSelection: apart },
        scripted({ evaluator }),
      );
      expectSound(built);
      const spent = new Set(keysOf(built.selectedInputs));
      expect(
        keysOf(built.collateral!.inputs).filter((key) => spent.has(key)),
      ).toEqual([]);
    }
  });

  describe("beside a UTxO of many tokens, which raises the fee and what is to be put up", () => {
    const holding = (lovelace: bigint) =>
      utxo(
        lovelace,
        Object.fromEntries(
          Array.from({ length: 40 }, (_, k) => [
            `${"07".repeat(28)}${k.toString(16).padStart(64, "0")}`,
            1n,
          ]),
        ),
      );
    const isPlain = (u: Utxo) => Object.keys(u.value).length === 1;
    /** One that holds only ada and is no input */
    const plain: SelectCollateral = ({ candidates, inputs }) =>
      candidates.filter((u) => isPlain(u) && !inputs.includes(u)).slice(0, 1);
    const evaluator = evaluatorOf({ mem: 6_000_000, steps: 3_000_000_000 });

    it("is its next choice alone when the payment cannot do without both", async () => {
      // The small one is no longer enough once the tokens are spent, and with the big one kept
      // beside it too little is left to pay with
      const [small, big] = [utxo(ada(1.18)), utxo(ada(4))];
      const holder = holding(ada(9.6));
      const built = await build(
        [scriptSpend(ada(1.2)), pay(ada(3.8))],
        [small, big, holder],
        { collateralSelection: plain },
        scripted({ evaluator }),
      );
      expectSound(built);
      expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(big)]);
      expect(keysOf(built.selectedInputs).sort()).toEqual(
        keysOf([small, holder]).sort(),
      );
    });

    it.each<[string, (big: Utxo, small: Utxo[]) => Utxo[]]>([
      ["after the big one", (big, small) => [big, ...small]],
      ["before and after it", (big, [one, other]) => [one!, big, other!]],
    ])(
      "is both small ones, %s, when neither is enough and the payment takes the big one",
      async (_, listed) => {
        const small = [utxo(ada(1.18)), utxo(ada(1.18))];
        const [big, holder] = [utxo(ada(10)), holding(ada(10))];
        // The first candidate stays the first: its order is that of the out refs
        const own = listed(big, small).map((u, i) => ({
          ...u,
          txHash: [big, ...small].map((each) => each.txHash).sort()[i]!,
        }));
        const built = await build(
          [scriptSpend(ada(1.2)), pay(ada(11.5))],
          [...own, holder],
          { collateralSelection: plain },
          scripted({ evaluator }),
        );
        expectSound(built);
        const isBig = (u: Utxo) => u.value.lovelace === ada(10);
        expect(keysOf(built.collateral!.inputs)).toEqual(
          keysOf(own.filter((u) => !isBig(u))),
        );
        expect(keysOf(built.selectedInputs).sort()).toEqual(
          keysOf([...own.filter(isBig), holder]).sort(),
        );
      },
    );

    it("is its next choice when the first takes more UTxOs than one may put up", async () => {
      // Three small ones do before the tokens are spent, and four would after
      const small = Array.from({ length: 4 }, () => utxo(ada(0.39)));
      const [big, holder] = [utxo(ada(4)), holding(ada(14))];
      const built = await build(
        [scriptSpend(ada(1.2)), pay(ada(4.5))],
        [...small, big, holder],
        { collateralSelection: plain },
        scripted({ evaluator }),
      );
      expectSound(built);
      expect(keysOf(built.collateral!.inputs)).toEqual(
        keysOf([small[3]!, big]),
      );
      expect(keysOf(built.selectedInputs).sort()).toEqual(
        keysOf([...small.slice(0, 3), holder]).sort(),
      );
    });

    it("is its next choice when it puts up too many beside the inputs taken in place", async () => {
      const [small, big, holder] = [
        utxo(ada(1.18)),
        utxo(ada(4)),
        holding(ada(14)),
      ];
      const dust = Array.from({ length: 3 }, () => utxo(ada(0.005)));
      // Without the small one the dust is not spent either: the rule goes through it
      const built = await build(
        [scriptSpend(ada(1.2)), pay(ada(4))],
        [small, big, ...dust, holder],
        {
          collateralSelection: plain,
          coinSelection: ({ candidates }) =>
            candidates.some((u) => keyOf(u) === keyOf(small))
              ? candidates.filter(isPlain).length > 0
                ? candidates.filter(isPlain)
                : candidates
              : candidates.filter((u) => u.value.lovelace > ada(1)),
        },
        scripted({ evaluator }),
      );
      expectSound(built);
      expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(big)]);
      expect(keysOf(built.selectedInputs)).toContain(keyOf(holder));
    });
  });

  it("is its next choice when the transaction is too large without the first", async () => {
    const [big, medium] = [utxo(ada(1000)), utxo(ada(300))];
    const dust = Array.from({ length: 500 }, () => utxo(ada(1.5)));
    const built = await build(
      [scriptSpend(ada(2)), pay(ada(1006))],
      [big, medium, ...dust],
      { collateralSelection: largest },
    );
    expectSound(built);
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(medium)]);
    expect(keysOf(built.selectedInputs)).toContain(keyOf(big));
    expect(keysOf(built.selectedInputs)).not.toContain(keyOf(medium));
  });

  it("tells a transaction too large without it as such, which a plan makes fit", async () => {
    const [big, medium] = [utxo(ada(300)), utxo(ada(100))];
    const dust = Array.from({ length: 500 }, () => utxo(ada(1.5)));
    const refused = async (
      amount: number,
      own: Utxo[],
      options: Omit<BuildOptions, "payer">,
    ) => {
      const error = await expectCode(
        () => build([scriptSpend(ada(2)), pay(ada(amount))], own, options),
        "TX_TOO_LARGE",
      );
      expect(error.details).toMatchObject({ cause: "selection" });
    };
    await refused(702, [big, ...dust], { collateralSelection: largest });
    // The first choice is the smaller one, without which the change is refused
    await refused(776, [big, medium, ...dust], {
      collateralSelection: ({ candidates, inputs }) =>
        candidates
          .filter((u) => u.value.lovelace >= ada(5) && !inputs.includes(u))
          .sort((a, b) => (a.value.lovelace < b.value.lovelace ? -1 : 1))
          .slice(0, 1),
      changeSelection: ({ inputs }) =>
        inputs.some(({ utxo: u }) => keyOf(u) === keyOf(medium))
          ? {}
          : { create: [{ value: { lovelace: 1n } }] },
    });
  });

  it("is one UTxO of an answer of several, when the payment cannot do without all of them", async () => {
    // The small one does not cover alone, and is what the change lacks
    const [small, big] = [utxo(150_000n), utxo(ada(5))];
    for (const own of [
      [small, big],
      [big, small],
    ]) {
      const built = await build([scriptSpend(), pay(ada(8.9))], own, {
        coinSelection: everything,
        // The smaller ones first, one at a time
        collateralSelection: ({ candidates, inputs }) =>
          candidates
            .filter((u) => !inputs.includes(u))
            .sort((a, b) => (a.value.lovelace < b.value.lovelace ? -1 : 1))
            .slice(0, 1),
      });
      expectSound(built);
      expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(big)]);
      expect(keysOf(built.selectedInputs)).toEqual([keyOf(small)]);
    }
  });

  it("is one of an answer of three, when the payment cannot do without either of the others", async () => {
    // The two small ones do not cover together, and the change lacks both
    const small = [utxo(100_000n), utxo(100_000n)];
    const big = utxo(ada(5));
    const built = await build(
      [scriptSpend(), pay(ada(8.98))],
      [...small, big],
      { coinSelection: everything, collateralSelection: apart },
    );
    expectSound(built);
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(big)]);
    expect(keysOf(built.selectedInputs)).toEqual(keysOf(small));
  });

  describe("with its first choice kept, when another keeps enough", () => {
    const [big, small] = [ada(5), ada(1.9)];
    /** Pays with all it may, so what is put up is kept from paying */
    const paid = async (
      own: Utxo[],
      options: Omit<BuildOptions, "payer">,
      spending = scriptSpend(),
    ) => {
      const built = await build([spending, pay(ada(10.5))], own, {
        coinSelection: everything,
        collateralSelection: apart,
        ...options,
      });
      expectSound(built);
      expect(built.selectedInputs).toHaveLength(1);
      return {
        fee: built.fee,
        putUp: own.findIndex(
          (u) => keyOf(u) === keyOf(built.collateral!.inputs[0]!),
        ),
      };
    };

    it.each<[string, SelectChange, Record<string, bigint>]>([
      [
        "an output made of the change is short of the lovelace it takes",
        ({ change }) => ({
          create: [{ value: { lovelace: change.lovelace / 2n } }],
        }),
        {},
      ],
      [
        "changeSelection makes an output that cannot be",
        ({ change }) => ({
          create: [{ value: { lovelace: change.lovelace - ada(2) } }],
        }),
        {},
      ],
      [
        "changeSelection sends what the payer paid elsewhere",
        ({ change }) =>
          change.lovelace < ada(3) ? { rest: { address: recipient } } : {},
        {},
      ],
      [
        "changeSelection takes a token the change does not hold",
        () => ({ create: [{ value: { lovelace: ada(2), [token]: 1n } }] }),
        { [token]: 1n },
      ],
    ])("goes on when %s", async (_, changeSelection, tokens) => {
      const own = [utxo(big, tokens), utxo(small)];
      expect(await paid(own, { changeSelection })).toMatchObject({ putUp: 1 });
      expect(await paid(own, {})).toMatchObject({ putUp: 0 });
    });

    it("goes on when a redeemer asks for an output the change does not make", async () => {
      const { utxo: locked } = scriptSpend();
      const spending = spend.plutus({
        utxo: locked!,
        script: plutusScript,
        redeemer: { data: (tx) => mConStr0([tx.output("spare")]) },
      });
      expect(
        await paid(
          [utxo(big), utxo(small)],
          {
            changeSelection: ({ change }) =>
              change.lovelace < ada(3)
                ? {}
                : { create: [{ value: {}, label: "spare" }] },
          },
          spending,
        ),
      ).toMatchObject({ putUp: 1 });
    });

    it("goes on when the fee given is too low for the inputs taken in its place", async () => {
      // To spend a UTxO that holds a script costs a fee, and to put it up none
      const own: Utxo[] = [
        utxo(big),
        {
          ...utxo(small),
          script: {
            type: "plutus",
            version: "V3",
            code: alwaysFailCbor,
            hash: alwaysFailHash,
          },
        },
      ];
      const { fee, putUp } = await paid(own, {});
      expect(putUp).toBe(0);
      expect(await paid(own, { fee: fee - 100n })).toEqual({
        fee: fee - 100n,
        putUp: 1,
      });
    });
  });

  describe("with an answer kept, when what the application gives is refused", () => {
    // Its units are stated: evaluated, its label would be refused before collateral is asked for
    const sparing = spend.plutus({
      utxo: scriptSpend().utxo!,
      script: plutusScript,
      redeemer: {
        data: (tx) => mConStr0([tx.output("spare")]),
        exUnits: { mem: 1000, steps: 2000 },
      },
    });
    // The first one holds the token
    const own = [utxo(ada(1.95), { [token]: 1n }), utxo(ada(1.95))];
    const mistakes: [string, Omit<BuildOptions, "payer">, TxBuildErrorCode][] =
      [
        [
          "half of too little change",
          {
            changeSelection: ({ change }) => ({
              create: [{ value: { lovelace: change.lovelace / 2n } }],
            }),
          },
          "OUTPUT_BELOW_MIN_COIN",
        ],
        [
          "a negative amount",
          {
            changeSelection: ({ change }) => ({
              create: [{ value: { lovelace: change.lovelace - ada(2) } }],
            }),
          },
          "INVALID_OPTION",
        ],
        [
          "change sent elsewhere without payerFunds",
          {
            changeSelection: ({ change }) =>
              change.lovelace < ada(2) ? { rest: { address: recipient } } : {},
          },
          "INVALID_SELECTION",
        ],
        [
          "a token that is not in the change",
          {
            changeSelection: () => ({ create: [{ value: { [token]: 1n } }] }),
            canSelect: (u, use) => use === "payment" || token in u.value,
          },
          "INVALID_SELECTION",
        ],
        ["a label no output has", {}, "INVALID_REDEEMER"],
        ["a fee too low", { fee: 100n }, "FEE_TOO_LOW"],
      ];
    const parts = (spending = scriptSpend()) => [spending, pay(ada(10.5))];

    it.each(mistakes)("tells %s", async (_, options, code) => {
      const spending = code === "INVALID_REDEEMER" ? sparing : scriptSpend();
      const given = { collateralSelection: apart, ...options };
      const paying = {
        ...given,
        coinSelection: everything as BuildOptions["coinSelection"],
      };
      await expectCode(() => build(parts(spending), own, paying), code);
      // A wallet that has none is no more help than the lack of collateral it stands for
      const none = asWallet(own, async () => []);
      await expectCode(
        () => scripted().build(parts(spending), { payer: none, ...paying }),
        code,
      );
    });

    it("asks a wallet for collateral all the same", async () => {
      const five = utxo(ada(5));
      const built = await scripted().build(parts(), {
        payer: asWallet(own, async () => [five]),
        coinSelection: everything,
        collateralSelection: apart,
        changeSelection: ({ change }) => ({
          create: [{ value: { lovelace: change.lovelace / 2n } }],
        }),
      });
      expect(built.selectedInputs).toHaveLength(2);
      expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(five)]);
    });

    it("tells of an input a redeemer asks for, unless it is the one kept", async () => {
      const [large, some, more, left] = [10, 4, 4, 3].map((n) => utxo(ada(n)));
      const asking = (asked: Utxo) =>
        build(
          [
            spend.plutus({
              utxo: scriptSpend(ada(2)).utxo!,
              script: plutusScript,
              redeemer: {
                data: (tx) => mConStr0([tx.input(asked)]),
                exUnits: { mem: 1000, steps: 2000 },
              },
            }),
            pay(ada(8)),
          ],
          [large!, some!, more!, left!],
          {
            collateralSelection: (context) =>
              apart({
                ...context,
                candidates: context.candidates.filter(
                  (u) => u.value.lovelace >= ada(5),
                ),
              }),
            canSelect: (u) => keyOf(u) !== keyOf(left!),
          },
        );
      const error = await expectCode(() => asking(left!), "INVALID_REDEEMER");
      expect(error.details).toEqual({
        reason: "notAnInput",
        ref: keyOf(left!),
      });
      // Put up by the wallet, what is lacking lets it be spent
      await expectCode(() => asking(large!), "INSUFFICIENT_COLLATERAL");
    });

    it("tells the lack of collateral when the tokens of the inputs in its place do not fit", async () => {
      const tokens = Object.fromEntries(
        Array.from({ length: 20 }, (_, n) => [
          `${"ab".repeat(28)}${n.toString(16).padStart(64, "0")}`,
          1n,
        ]),
      );
      const own = [utxo(ada(100)), utxo(ada(60), tokens)];
      const builder = scripted({ params: { ...params, maxTxSize: 900 } });
      const options: Omit<BuildOptions, "payer"> = {
        collateralSelection: apart,
        canSelect: (u, use) =>
          use === "payment" || Object.keys(u.value).length === 1,
      };
      const parts = [scriptSpend(ada(2)), pay(ada(20))];
      await expectCode(
        () => build(parts, own, options, builder),
        "INSUFFICIENT_COLLATERAL",
      );
      const declined = new Error("the user declined");
      const payer = asWallet(own, () => Promise.reject(declined));
      const error = await expectCode(
        () => builder.build(parts, { payer, ...options }),
        "INSUFFICIENT_COLLATERAL",
      );
      expect(error.cause).toBe(declined);
      // What does not fit is not the parts: with one more to put up they do
      const built = await build(
        parts,
        [...own, utxo(ada(5))],
        options,
        builder,
      );
      expectSound(built);
    });

    it("tells the lack of collateral when nothing of the kind is refused", async () => {
      await expectCode(
        () =>
          build([scriptSpend(ada(2)), pay(ada(4))], own, {
            collateralSelection: apart,
          }),
        "INSUFFICIENT_COLLATERAL",
      );
    });
  });

  it("is spared by a UTxO to take last in place of many, when it is one too many beside them", async () => {
    const small = Array.from({ length: 6 }, () => utxo(ada(2)));
    const last = utxo(ada(50));
    const spentWithin = async (maxTxSize: number) => {
      const built = await build(
        [scriptSpend(ada(2)), pay(ada(11))],
        [...small, last],
        {
          collateralSelection: apart,
          canSelect: (u, use) =>
            keyOf(u) !== keyOf(last) || (use === "payment" ? "last" : false),
        },
        scripted({ params: { ...params, maxTxSize } }),
      );
      expectSound(built);
      expect(keysOf(small)).toContain(keyOf(built.collateral!.inputs[0]!));
      return keysOf(built.selectedInputs);
    };
    // Five of the small ones pay with it, and the sixth is put up
    const spent = await spentWithin(params.maxTxSize);
    expect(spent).toHaveLength(6);
    expect(spent).toContain(keyOf(last));
    // Where the six do not fit it pays alone
    expect(await spentWithin(640)).toEqual([keyOf(last)]);
    const error = await expectCode(() => spentWithin(500), "TX_TOO_LARGE");
    expect(error.message).toContain("more than the 500 allowed");
  });

  describe("and UTxOs to take last as collateral", () => {
    const rewardAddress = keyHashToRewardAddress(keyHashHex(5), 0);
    const reward = withdrawal.pubKey({
      rewardAddress,
      amount: ada(9),
      when: "needed",
    });
    /** Built with what more there is to pay with: rewards, or another UTxO to take last */
    const paidWith = async (
      parts: PartsInput[],
      own: Utxo[],
      kept: readonly Utxo[],
      more: "rewards" | "a UTxO to take last",
    ) => {
      const last = utxo(ada(50));
      const isRewards = more === "rewards";
      const built = await build(
        [...parts, ...(isRewards ? [reward] : [])],
        [...own, ...(isRewards ? [] : [last])],
        {
          collateralSelection: apart,
          canSelect: (u, use) =>
            keyOf(u) === keyOf(last)
              ? use === "payment" && "last"
              : use === "payment" || !keysOf(kept).includes(keyOf(u)) || "last",
        },
      );
      expectSound(built);
      return built;
    };
    const ways = ["rewards", "a UTxO to take last"] as const;

    it.each(ways)("are left alone when %s let the others do", async (more) => {
      const kept = utxo(ada(9), { [token]: 1n });
      const other = utxo(ada(9));
      const built = await paidWith(
        [scriptSpend(ada(2)), pay(ada(15))],
        [kept, other],
        [kept],
        more,
      );
      expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(other)]);
    });

    it.each(ways)(
      "are no reason to stop when too many of them are put up, and %s let the others do",
      async (more) => {
        const kept = Array.from({ length: 4 }, () =>
          utxo(ada(0.05), { [token]: 1n }),
        );
        const own = [utxo(ada(9)), utxo(ada(1))];
        const parts = [scriptSpend(ada(2)), pay(ada(10.5))];
        const built = await paidWith(parts, [...kept, ...own], kept, more);
        expect(built.collateral!.inputs).toHaveLength(1);
        expect(keysOf(own)).toContain(keyOf(built.collateral!.inputs[0]!));
        const error = await expectCode(
          () =>
            build(parts, [...kept, ...own], {
              collateralSelection: apart,
              canSelect: (u, use) =>
                use === "payment" ? !kept.includes(u) : "last",
            }),
          "INVALID_SELECTION",
        );
        expect(error.details.reason).toBe("tooManyCollateral");
      },
    );
  });

  describe("when the rule puts up too many of what the inputs leave", () => {
    // The script's fee asks for 2.6 ada of collateral: four of the small ones, or one other
    const evaluator = evaluatorOf({ mem: 14_000_000, steps: 9_900_000_000 });
    const small = Array.from({ length: 4 }, () =>
      utxo(ada(1.2), { [token]: 1n }),
    );
    const isSmall = (u: Utxo) => u.value.lovelace < ada(3);
    /** The largest one that is no input */
    const largestApart: SelectCollateral = ({ candidates, inputs }) =>
      candidates
        .filter((u) => !inputs.includes(u))
        .sort((a, b) => (a.value.lovelace > b.value.lovelace ? -1 : 1))
        .slice(0, 1);
    const reward = (amount: bigint) =>
      withdrawal.pubKey({
        rewardAddress: keyHashToRewardAddress(keyHashHex(5), 0),
        amount,
        when: "needed",
      });
    const reserve = utxo(ada(30));
    const canSelectReserve = (u: Utxo, use: SelectionUse) =>
      keyOf(u) !== keyOf(reserve) || (use === "payment" && "last");

    it("puts up the ones to take last as collateral", async () => {
      const [big, spare] = [utxo(ada(12)), utxo(ada(5))];
      const parts = [scriptSpend(ada(2)), pay(ada(5))];
      const paid = (collateralUse: boolean | "last") =>
        build(
          parts,
          [...small, big, spare],
          {
            collateralSelection: largestApart,
            canSelect: (u, use) =>
              use === "payment" || isSmall(u) || collateralUse,
          },
          scripted({ evaluator }),
        );
      const built = await paid("last");
      expectSound(built);
      expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(spare)]);
      expect((await paid(true)).txHash).toBe(built.txHash);
      const error = await expectCode(() => paid(false), "INVALID_SELECTION");
      expect(error.details.reason).toBe("tooManyCollateral");
    });

    it.each<[string, PartsInput[], Utxo[]]>([
      ["a reward", [reward(ada(8))], []],
      ["a UTxO to take last", [], [reserve]],
    ])(
      "puts up the ones to take last once %s pays, as it did before",
      async (_, more, last) => {
        // Before, the payment took both
        const [first, big] = [utxo(ada(3.5)), utxo(ada(6.1))];
        const own = [first, ...small, big].map((u, i, all) => ({
          ...u,
          txHash: all.map(({ txHash }) => txHash).sort()[i]!,
        }));
        const built = await build(
          [scriptSpend(ada(2)), pay(ada(11)), ...more],
          [...own, ...last],
          {
            collateralSelection: apart,
            canSelect: (u, use) =>
              canSelectReserve(u, use) &&
              (use === "payment"
                ? canSelectReserve(u, use)
                : isSmall(u) || "last"),
          },
          scripted({ evaluator }),
        );
        expectSound(built);
        expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(own[0]!)]);
      },
    );

    it.each<[string, PartsInput[]]>([
      ["", []],
      [" also after a reward that leaves too many", [reward(ada(4.6))]],
    ])("takes the ones to take last to pay%s", async (_, more) => {
      const built = await build(
        [scriptSpend(ada(2)), pay(ada(8.2)), ...more],
        [...small, utxo(ada(4.9)), reserve],
        {
          collateralSelection: largestApart,
          canSelect: canSelectReserve,
        },
        scripted({ evaluator }),
      );
      expectSound(built);
      expect(keysOf(built.selectedInputs)).toContain(keyOf(reserve));
      expect(built.prototype.body.withdrawals).toBeUndefined();
    });

    it("still tells a strategy what inputs would make", async () => {
      const [big, spare] = [utxo(ada(12)), utxo(ada(11))];
      const enough: boolean[] = [];
      const built = await build(
        [scriptSpend(ada(2)), pay(ada(5))],
        [...small, big, spare],
        {
          collateralSelection: largestApart,
          coinSelection: ({ candidates, price }) => {
            const [one, other] = candidates.filter((u) => !isSmall(u));
            for (const asked of [[one!, other!], [one!]])
              enough.push(price(asked).enough);
            return [one!];
          },
        },
        scripted({ evaluator }),
      );
      expectSound(built);
      expect(new Set(enough)).toEqual(new Set([true]));
      expect(built.selectedInputs).toHaveLength(1);
      expect(isSmall(built.collateral!.inputs[0]!)).toBe(false);
    });
  });

  it("is its answer alone: what a collateral part puts up may still pay", async () => {
    // The script's fee asks for a little more collateral than the part puts up
    const redeemer = {
      data: mConStr0([]),
      exUnits: { mem: 8_000_000, steps: 3_000_000_000 },
    };
    const locked = scriptSpend(ada(2)).utxo!;
    const [given, big] = [utxo(ada(1.2)), utxo(ada(100))];
    const medium = utxo(ada(60));
    const built = await build(
      [
        spend.plutus({ utxo: locked, script: plutusScript, redeemer }),
        pay(ada(101)),
        collateral({ utxo: given }),
      ],
      [given, big, medium],
      { collateralSelection: largest },
    );
    expectSound(built);
    expect(keysOf(built.selectedInputs).sort()).toEqual(
      keysOf([given, big]).sort(),
    );
    expect(keysOf(built.collateral!.inputs)).toEqual(keysOf([given, medium]));
  });
});

describe("TxBuilder: the built-in rule for collateral", () => {
  it("prefers a UTxO whose key signs anyway to a smaller one", async () => {
    const own = [
      utxo(ada(30)),
      utxo(ada(6)),
      utxo(ada(5), {}, second),
      utxo(ada(7), {}, second),
    ];
    const parts = [scriptSpend(ada(2)), pay(ada(20))];
    const built = await build(parts, own);
    expect(keysOf(built.selectedInputs)).toEqual([keyOf(own[0]!)]);
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(own[1]!)]);
    expect(built.signers.keys).toHaveLength(1);
    const other = await build(parts, own, {
      collateralSelection: () => [own[2]!],
    });
    expect(other.signers.keys).toHaveLength(2);
    expect(other.fee).toBeGreaterThan(built.fee);

    // The key of an input of the parts signs too; with nobody signing, the smallest
    const paying = await build(
      [scriptSpend(ada(40)), spend.pubKey({ utxo: own[3]! })],
      [own[1]!, own[2]!],
    );
    expect(keysOf(paying.collateral!.inputs)).toEqual([keyOf(own[2]!)]);
    const alone = await build(scriptSpend(ada(40)), own.slice(1));
    expect(keysOf(alone.collateral!.inputs)).toEqual([keyOf(own[2]!)]);
  });

  it("puts up another signer's when only that covers with a return", async () => {
    const own = [utxo(ada(30)), utxo(ada(5), {}, second)];
    const built = await build([scriptSpend(), pay(ada(20))], own, {
      canSelect: (u, use) => use === "payment" || u.address === second,
    });
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(own[1]!)]);
  });

  it("asks canSelect only when some is put up, and tops none up with what it refuses", async () => {
    const own = [utxo(ada(20)), utxo(ada(6))];
    const uses = new Set<string>();
    const canSelect: BuildOptions["canSelect"] = (_, use) => {
      uses.add(use);
      return use === "payment";
    };
    await build(pay(ada(2)), own, { canSelect });
    expect([...uses]).toEqual(["payment"]);
    // No script runs: the part alone puts collateral up, less than an output holds
    const small = collateral({ utxo: utxo(ada(0.1)) });
    await expectCode(
      () => build([pay(ada(2)), small], own, { canSelect }),
      "INSUFFICIENT_COLLATERAL",
    );
    expect([...uses]).toEqual(["payment", "collateral"]);
  });

  it("leaves out a wish whose fee the collateral given does not cover", async () => {
    const exUnits = { mem: 8_000_000, steps: 3_000_000_000 };
    const locked = scriptSpend(ada(2)).utxo!;
    const redeemer = { data: mConStr0([]), exUnits };
    const [funds, given] = [utxo(ada(50)), utxo(0n)];
    const of = (
      put: bigint,
      changeSelection?: BuildOptions["changeSelection"],
    ) =>
      build(
        [
          spend.plutus({ utxo: locked, script: plutusScript, redeemer }),
          pay(ada(10)),
          collateral({ utxo: { ...given, value: { lovelace: put } } }),
        ],
        [funds],
        {
          topUpCollateral: false,
          collateralReturn: false,
          ...(changeSelection && { changeSelection }),
        },
      );
    // Just what the transaction without the wish takes
    const { fee } = await of(ada(5));
    const least = (fee * BigInt(params.collateralPercent) + 99n) / 100n;
    const plain = await of(least);
    const built = await of(least, () => ({
      create: [{ value: { lovelace: ada(5) }, optional: true }],
    }));
    expectSound(built);
    expect(built.tx).toBe(plain.tx);
  });
});

describe("TxBuilder: random transactions with a rule for collateral", () => {
  /** A generator of the same numbers for the same seed, each below 1 */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const RULES: Record<string, SelectCollateral> = {
    "no input": apart,
    first: ({ candidates }) => candidates.slice(0, 1),
    smallest: ({ candidates }) =>
      [...candidates]
        .sort((a, b) => (a.value.lovelace < b.value.lovelace ? -1 : 1))
        .slice(0, 1),
    "no tokens": ({ candidates, need }) =>
      candidates
        .filter(
          (u) =>
            Object.keys(u.value).length === 1 &&
            u.value.lovelace >= need.lovelace!,
        )
        .slice(0, 1),
    "the builder's": () => null,
  };
  const STOPS = new Set([
    "INSUFFICIENT_FUNDS",
    "INSUFFICIENT_COLLATERAL",
    "INVALID_SELECTION",
  ]);

  it("are sound or refused for lack of funds or collateral", async () => {
    const next = random(20261224);
    const upTo = (n: number) => Math.floor(next() * n);
    const outcomes = new Map<string, number>();
    for (let i = 0; i < 150; i++) {
      const own = Array.from({ length: 1 + upTo(6) }, () =>
        utxo(
          BigInt(1_000_000 + upTo(12_000_000)),
          upTo(3) === 0 ? { [token]: BigInt(1 + upTo(9)) } : {},
          upTo(3) === 0 ? second : wallet,
        ),
      );
      const names = Object.keys(RULES);
      const rule = names[upTo(names.length)]!;
      const rewardAddress = keyHashToRewardAddress(keyHashHex(5), 0);
      try {
        const built = await build(
          [
            scriptSpend(BigInt(1_000_000 + upTo(3_000_000))),
            pay(BigInt(1_000_000 + upTo(20_000_000))),
            upTo(2) === 0 &&
              withdrawal.pubKey({
                rewardAddress,
                amount: BigInt(upTo(9_000_000)),
                when: "needed",
              }),
          ],
          own,
          { collateralSelection: RULES[rule]! },
        );
        expectSound(built);
        const taken = Object.values(built.prototype.body.withdrawals ?? {});
        expect(
          lovelaceIn(built.inputs) +
            taken.reduce((total, n) => total + BigInt(n), 0n),
        ).toBe(
          built.fee +
            built.prototype.body.outputs.reduce(
              (total, o) => total + BigInt(o.amount.coin),
              0n,
            ),
        );
        if (rule === "no input")
          expect(
            built.collateral!.inputs.filter((u) =>
              keysOf(built.inputs).includes(keyOf(u)),
            ),
          ).toEqual([]);
        outcomes.set(rule, (outcomes.get(rule) ?? 0) + 1);
      } catch (error) {
        if (!TxBuildError.is(error) || !STOPS.has(error.code)) throw error;
        outcomes.set(error.code, (outcomes.get(error.code) ?? 0) + 1);
      }
    }
    for (const rule of Object.keys(RULES))
      expect(outcomes.get(rule) ?? 0).toBeGreaterThan(5);
  });
});
