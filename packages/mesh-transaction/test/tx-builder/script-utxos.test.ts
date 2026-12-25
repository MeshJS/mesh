import {
  Action,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  IEvaluator,
  IFetcher,
  mConStr0,
  NativeScript,
  Protocol,
  ScriptEvaluationError,
} from "@meshsdk/core";
import {
  keyHashToRewardAddress,
  resolveNativeScriptAddress,
  resolveNativeScriptHash,
  resolvePlutusScriptAddress,
  resolvePlutusScriptHash,
  toNativeScript,
  Transaction,
  TxCBOR,
} from "@meshsdk/core-cst";

import {
  BuildOptions,
  collateral,
  collateralReturn,
  mint,
  output,
  OutputDatum,
  OutputPart,
  OutputScript,
  PartsInput,
  PayerSnapshotInput,
  referenceInput,
  SelectInputs,
  SelectionContext,
  spend,
  SpendPart,
  TxBuilder,
  TxBuildError,
  TxBuildErrorCode,
  TxError,
  Utxo,
  validity,
  withdrawal,
} from "../../src/tx-builder";
import { setApart } from "../../src/tx-builder/payer";
import { alwaysSucceedCbor, baseAddress, keyHashHex } from "../test-util";
import { seeded } from "./plan/plan-util";
import { asCbor, asMesh } from "./utxo-util";

// UTxOs of a payer that scripts lock, given in its own list as the parts that spend them.

const network = "preprod";
const params: Protocol = { ...DEFAULT_PROTOCOL_PARAMETERS };
const costModels = [
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
];
const wallet = baseAddress(1);
const recipient = baseAddress(2);

const signers = [keyHashHex(11), keyHashHex(12), keyHashHex(13)].sort();
const vaultScript: NativeScript = {
  type: "all",
  scripts: signers.map((keyHash) => ({ type: "sig" as const, keyHash })),
};
const vault = resolveNativeScriptAddress(vaultScript, 0);
/** The vault's script as an output holds it for reference */
const vaultReference: OutputScript = {
  type: "native",
  cbor: toNativeScript(vaultScript).toCbor().toString(),
  hash: resolveNativeScriptHash(vaultScript),
};

const plutusScript = { code: alwaysSucceedCbor, version: "V3" as const };
const treasury = resolvePlutusScriptAddress(plutusScript, 0);
const redeemer = { data: mConStr0([]) };
const inline: OutputDatum = {
  type: "inline",
  data: { type: "CBOR", content: "d87980" },
};
const hashed: OutputDatum = {
  type: "hash",
  hash: "923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec",
};
const token = `${"ab".repeat(28)}746f6b656e`;

const ada = (n: number) => BigInt(Math.round(n * 1_000_000));
let nextHash = 0xc00;
const utxo = (
  lovelace: bigint,
  address = wallet,
  rest: Partial<Utxo> & { tokens?: Record<string, bigint> } = {},
): Utxo => {
  const { tokens, ...others } = rest;
  return {
    txHash: (++nextHash).toString(16).padStart(64, "a"),
    outputIndex: 0,
    address,
    value: { lovelace, ...tokens },
    ...others,
  };
};
const keyOf = (u: Utxo) => `${u.txHash}#${u.outputIndex}`;
const keysOf = (utxos: readonly Utxo[]) => utxos.map(keyOf);
const lovelaceIn = (utxos: readonly Utxo[]) =>
  utxos.reduce((total, u) => total + u.value.lovelace, 0n);
const pay = (lovelace: bigint) =>
  output({ address: recipient, value: { lovelace } });

/** The UTxOs of the vault and of the treasury as the parts that spend them, any other as it is */
const spendable = (
  utxos: readonly Utxo[],
  own: { redeemer?: Parameters<typeof spend.plutus>[0]["redeemer"] } = {},
) =>
  utxos.map((u) => {
    if (u.address === vault)
      return spend.native({ utxo: u, script: vaultScript });
    if (u.address === treasury)
      return spend.plutus({
        utxo: u,
        script: plutusScript,
        redeemer: own.redeemer ?? redeemer,
      });
    return u;
  });

/** Redeemer tags as `IEvaluator` reports them, by the ledger's tag number */
const TAGS: Action["tag"][] = [
  "SPEND",
  "MINT",
  "CERT",
  "REWARD",
  "VOTE",
  "PROPOSE",
];
const UNITS = { mem: 100_000, steps: 40_000_000 };
/** The same units as a built transaction states them */
const BUDGET = { mem: 100_000n, steps: 40_000_000n };

/** Prices every redeemer at the same units, telling how many of them each time */
const evaluatorOf = (
  units = UNITS,
  evaluated: (redeemers: number) => void = () => undefined,
): IEvaluator => ({
  evaluateTx: async (tx) => {
    const redeemers =
      Transaction.fromCbor(TxCBOR(tx)).witnessSet().redeemers()?.values() ?? [];
    evaluated(redeemers.length);
    return redeemers.map((r) => ({
      tag: TAGS[r.tag()]!,
      index: Number(r.index()),
      budget: units,
    }));
  },
});

/** Prices every redeemer as `evaluatorOf`, and refuses more scripts than `most` in one go */
const refusingOver = (
  most: number,
  evaluated: (redeemers: number) => void = () => undefined,
): IEvaluator => {
  const { evaluateTx } = evaluatorOf(UNITS, evaluated);
  return {
    evaluateTx: async (tx) => {
      const actions = await evaluateTx(tx);
      const spends = actions.filter(({ tag }) => tag === "SPEND");
      if (spends.length <= most) return actions;
      throw new ScriptEvaluationError(
        "the script failed",
        spends.map(({ tag, index }) => ({
          tag,
          index,
          message: "refused",
          logs: [],
        })),
      );
    },
  };
};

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

const build = (
  parts: PartsInput,
  utxos: PayerSnapshotInput["utxos"],
  options: Omit<BuildOptions, "payer"> & { changeAddress?: string } = {},
  builder = scripted(),
) => {
  const { changeAddress = wallet, ...rest } = options;
  return builder.build(parts, { payer: { changeAddress, utxos }, ...rest });
};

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

/** The units the script takes, as a part states them */
const stated = { redeemer: { ...redeemer, exUnits: UNITS } };
const minted = mint.plutus({
  script: plutusScript,
  assets: { aa: 1n },
  redeemer,
});

/** The rewards of an account a key of the payer holds, withdrawn when they are needed */
const rewards = (amount: bigint, key = 21) =>
  withdrawal.pubKey({
    rewardAddress: keyHashToRewardAddress(keyHashHex(key), 0),
    amount,
    when: "needed",
  });
const withdrawnIn = (built: { tx: string }) =>
  Array.from(
    Transaction.fromCbor(TxCBOR(built.tx)).body().withdrawals()?.values() ?? [],
  );

/** Of the candidates, the fewest from the largest that pay */
const largestFirst: SelectInputs = ({ candidates, price }) => {
  const sorted = [...candidates].sort((a, b) =>
    a.value.lovelace > b.value.lovelace ? -1 : 1,
  );
  let count = 1;
  while (count < sorted.length && !price(sorted.slice(0, count)).enough)
    count++;
  return sorted.slice(0, count);
};

/** Of the candidates, the fewest from the smallest that pay */
const smallestFirst: SelectInputs = ({ candidates, price }) => {
  const sorted = [...candidates].sort((a, b) =>
    a.value.lovelace < b.value.lovelace ? -1 : 1,
  );
  let count = 1;
  while (count < sorted.length && !price(sorted.slice(0, count)).enough)
    count++;
  return sorted.slice(0, count);
};

describe("TxBuilder: UTxOs of a payer that a native script locks", () => {
  it("pays from them with their script, for the keys it asks, the change back to it", async () => {
    const own = [utxo(ada(4), vault), utxo(ada(9), vault)];
    const built = await build(pay(ada(5)), spendable(own), {
      changeAddress: vault,
    });
    expect(keysOf(built.inputs)).toEqual([keyOf(own[1]!)]);
    expect(built.selectedInputs).toEqual(built.inputs);
    // Which of its keys sign is the script's choice: the script is told, and all are priced
    expect(built.signers.keyHashes).toEqual([]);
    expect(built.signers.nativeScripts).toHaveLength(1);
    expect(built.change).toHaveLength(1);
    expect(built.change[0]!.address).toBe(vault);
    expect(built.collateral).toBeUndefined();
    const witnesses = Transaction.fromCbor(TxCBOR(built.tx)).witnessSet();
    expect(witnesses.nativeScripts()?.size()).toBe(1);

    // As if the part had been given in the transaction's own parts
    const named = await build(
      [spend.native({ utxo: own[1]!, script: vaultScript }), pay(ada(5))],
      [],
      { changeAddress: vault },
    );
    expect(named.tx).toBe(built.tx);
  });

  it("leaves out one given as a UTxO alone, and says so", async () => {
    const own = [utxo(ada(4)), utxo(ada(40), vault), utxo(ada(40), treasury)];
    const error = await expectCode(
      () => build(pay(ada(5)), own),
      "INSUFFICIENT_FUNDS",
    );
    expect(error.details.pool).toMatchObject({
      given: 3,
      selectable: 1,
      scriptLocked: 2,
    });
    expect(error.message).toContain(
      "2 of the payer's UTxOs that scripts lock are left out",
    );

    const built = await build(pay(ada(5)), [
      own[0]!,
      ...spendable([own[1]!]),
      own[2]!,
    ]);
    expect(keysOf(built.inputs).sort()).toEqual(
      keysOf([own[0]!, own[1]!]).sort(),
    );
  });

  it("leaves out one given alone also beside a part for another of its script", async () => {
    const own = [utxo(ada(5), vault), utxo(ada(40), vault), utxo(ada(8))];
    const list = [...spendable([own[0]!]), own[1]!, own[2]!];
    const asked: string[] = [];
    const candidates: string[] = [];
    const error = await expectCode(
      () =>
        build(pay(ada(20)), list, {
          canSelect: (u) => {
            asked.push(keyOf(u));
            return true;
          },
          coinSelection: (context) => {
            candidates.push(...keysOf(context.candidates));
            return context.candidates;
          },
        }),
      "INSUFFICIENT_FUNDS",
    );
    expect(error.details.pool).toMatchObject({
      given: 3,
      selectable: 2,
      scriptLocked: 1,
    });
    expect(asked).not.toContain(keyOf(own[1]!));
    expect(candidates).not.toContain(keyOf(own[1]!));
    const swept = await build([], list, { sendAllTo: recipient });
    expect(keysOf(swept.inputs)).toEqual(keysOf([own[0]!, own[2]!]));
  });

  it("leaves out one whose script does not hold in the transaction's interval, and says so", async () => {
    const lockedBy = (lock: "after" | "before", slot: number) => {
      const script: NativeScript = {
        type: "all",
        scripts: [
          { type: "sig", keyHash: signers[0]! },
          { type: lock, slot: String(slot) },
        ],
      };
      const held = utxo(ada(30), resolveNativeScriptAddress(script, 0));
      return { held, part: spend.native({ utxo: held, script }) };
    };
    const later = lockedBy("after", 5_000);
    const expired = lockedBy("before", 4_000);
    const open = utxo(ada(9), vault);
    const list = [later.part, expired.part, ...spendable([open])];
    const inputsAt = async (parts: PartsInput, lovelace = ada(5)) =>
      keysOf((await build([pay(lovelace), parts], list)).inputs);

    // The ledger holds a lock against the bounds a transaction states, and this one states none
    expect(await inputsAt([])).toEqual([keyOf(open)]);
    const error = await expectCode(
      () => build(pay(ada(20)), list),
      "INSUFFICIENT_FUNDS",
    );
    expect(error.details.pool).toMatchObject({
      given: 3,
      selectable: 1,
      scriptLocked: 0,
      timeLocked: 2,
    });
    expect(error.message).toContain(
      "2 of the payer's UTxOs are left out because their native scripts do not hold in the transaction's validity interval",
    );
    expect(
      await inputsAt(validity({ invalidBefore: 5_000n }), ada(35)),
    ).toEqual(expect.arrayContaining(keysOf([later.held, open])));
    expect(
      await inputsAt(validity({ invalidHereafter: 4_000n }), ada(35)),
    ).toEqual(expect.arrayContaining(keysOf([expired.held, open])));
    // A slot too early, and a slot too late
    for (const bound of [
      { invalidBefore: 4_999n },
      { invalidHereafter: 4_001n },
    ])
      expect(await inputsAt(validity(bound))).toEqual([keyOf(open)]);
    // One the transaction's own parts spend is the application's word
    const named = await build([later.part, pay(ada(20))], []);
    expect(keysOf(named.inputs)).toEqual([keyOf(later.held)]);
  });

  it("are taken after what keys lock, and before what a Plutus script locks", async () => {
    const own = [
      utxo(ada(50), treasury),
      utxo(ada(30), vault),
      utxo(ada(3)),
      utxo(ada(3)),
    ];
    const addressesOf = async (lovelace: bigint) =>
      (await build(pay(lovelace), spendable(own))).selectedInputs.map(
        (u) => u.address,
      );
    expect(await addressesOf(ada(1))).toEqual([wallet]);
    expect(await addressesOf(ada(4))).toEqual([wallet, wallet]);
    expect(await addressesOf(ada(20))).toEqual([wallet, wallet, vault]);
    expect(await addressesOf(ada(60))).toEqual([
      wallet,
      wallet,
      vault,
      treasury,
    ]);

    // Of a token too, whoever holds the most of it
    const holders = [
      utxo(ada(2), treasury, { tokens: { [token]: 90n } }),
      utxo(ada(2), vault, { tokens: { [token]: 50n } }),
      utxo(ada(2), wallet, { tokens: { [token]: 1n } }),
      utxo(ada(9)),
    ];
    const built = await build(
      output({ address: recipient, value: { lovelace: ada(2), [token]: 40n } }),
      spendable(holders),
    );
    expect(keysOf(built.selectedInputs).slice(0, 2)).toEqual(
      keysOf([holders[2]!, holders[1]!]),
    );
  });

  it("are taken before one that holds a reference script, for lovelace and for a token", async () => {
    const tokens = { [token]: 60n };
    const holder = utxo(ada(50), wallet, {
      script: vaultReference,
      tokens: { [token]: 100n },
    });
    const mine = utxo(ada(6));
    const paid = output({
      address: recipient,
      value: { lovelace: ada(3), [token]: 50n },
    });
    for (const address of [wallet, vault, treasury]) {
      const other = utxo(ada(20), address, { tokens });
      const list = spendable([holder, mine, other]);
      for (const parts of [pay(ada(10)), paid]) {
        const built = await build(parts, list);
        expect(keysOf(built.inputs)).toContain(keyOf(other));
        expect(keysOf(built.inputs)).not.toContain(keyOf(holder));
      }
    }
  });

  it("are taken after one that holds a reference script when they are kept for last", async () => {
    const tokens = { [token]: 5n };
    const holder = utxo(ada(2), wallet, { tokens, script: vaultReference });
    const last = [utxo(ada(1.5), vault, { tokens }), utxo(ada(10), vault)];
    const paid = output({
      address: recipient,
      value: { lovelace: ada(5), ...tokens },
    });
    const built = await build(paid, [holder, ...spendable(last)], {
      canSelect: (u) => (keyOf(u) === keyOf(holder) ? true : "last"),
    });
    expect(keysOf(built.inputs).sort()).toEqual(
      keysOf([holder, last[1]!]).sort(),
    );
  });

  it("are asked about for payment alone, and are candidates of coinSelection with their price", async () => {
    const own = [
      utxo(ada(6)),
      utxo(ada(7), vault),
      utxo(ada(8), treasury),
      utxo(ada(9), treasury),
    ];
    const asked: string[] = [];
    const calls: SelectionContext[] = [];
    const prices = new Map<string, bigint>();
    const built = await build(pay(ada(2)), spendable(own), {
      canSelect: (u, use) => {
        asked.push(`${use} ${keyOf(u)}`);
        return keyOf(u) !== keyOf(own[3]!);
      },
      coinSelection: (context) => {
        calls.push(context);
        for (const candidate of context.candidates)
          prices.set(keyOf(candidate), context.price([candidate]).fee);
        return context.candidates.filter((u) => u.address === vault);
      },
    });
    expect(asked.sort()).toEqual(
      [
        `collateral ${keyOf(own[0]!)}`,
        ...own.map((u) => `payment ${keyOf(u)}`),
      ].sort(),
    );
    expect(keysOf(calls[0]!.candidates)).toEqual(keysOf(own.slice(0, 3)));
    const [byKey, byKeys, byScript] = own.map((u) => prices.get(keyOf(u))!);
    // Three signatures and the script, against one signature; and a script to run
    expect(byKeys! - byKey!).toBeGreaterThan(BigInt(params.minFeeA) * 200n);
    expect(byScript).toBeGreaterThan(byKeys!);
    expect(keysOf(built.inputs)).toEqual([keyOf(own[1]!)]);
    expect(built.fee).toBe(byKeys);
  });

  it("are all spent by a sweep", async () => {
    const own = [utxo(ada(4)), utxo(ada(5), vault), utxo(ada(6), treasury)];
    const built = await build([], spendable(own), { sendAllTo: recipient });
    expect(keysOf(built.inputs)).toEqual(keysOf(own));
    expect(lovelaceIn(built.outputs) + built.fee).toBe(ada(15));
    expect(built.outputs.every((o) => o.address === recipient)).toBe(true);
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(own[0]!)]);
  });

  it("the change of an earlier transaction is spent with the witness given for another", async () => {
    const own = [utxo(ada(9), vault)];
    const payer = { changeAddress: vault, utxos: spendable(own) };
    const builder = scripted();
    const first = await builder.build(pay(ada(2)), { payer });
    const second = await builder.build(pay(ada(3)), { payer, after: first });
    expect(keysOf(second.inputs)).toEqual(keysOf(first.change));
    const third = await builder.build(pay(ada(1)), {
      payer,
      after: [first, second],
    });
    expect(keysOf(third.inputs)).toEqual(keysOf(second.change));
    expect(third.signers.nativeScripts).toEqual(first.signers.nativeScripts);

    // Without a part of that script in the list nothing says how to spend it
    const error = await expectCode(
      () =>
        builder.build(pay(ada(3)), {
          payer: { changeAddress: vault, utxos: own },
          after: first,
        }),
      "INSUFFICIENT_FUNDS",
    );
    expect(error.details.pool).toMatchObject({
      scriptLocked: 1,
      spentByAfter: 1,
    });
  });
});

describe("TxBuilder: UTxOs of a payer that a Plutus script locks", () => {
  it("costs nothing until one is selected, and then runs its script over collateral", async () => {
    const own = [
      utxo(ada(6)),
      utxo(ada(20), treasury, { datum: inline }),
      utxo(ada(30), treasury),
    ];
    const evaluated: number[] = [];
    const builder = scripted({
      evaluator: evaluatorOf(UNITS, (redeemers) => evaluated.push(redeemers)),
    });
    const small = await build(pay(ada(2)), spendable(own), {}, builder);
    expect(evaluated).toEqual([]);
    const plain = await build(pay(ada(2)), [own[0]!], {}, builder);
    expect(small.tx).toBe(plain.tx);
    expect(small.collateral).toBeUndefined();

    const large = await build(pay(ada(30)), spendable(own), {}, builder);
    expect(keysOf(large.selectedInputs)).toEqual(keysOf([own[0]!, own[2]!]));
    expect(large.redeemers).toEqual([
      expect.objectContaining({ tag: "SPEND", exUnits: BUDGET }),
    ]);
    expect(large.exUnits).toEqual(BUDGET);
    expect(keysOf(large.collateral!.inputs)).toEqual([keyOf(own[0]!)]);

    // As if the part had been given in the transaction's own parts
    const named = await build(
      [...(spendable([own[2]!]) as SpendPart[]), pay(ada(30))],
      [own[0]!],
      {},
      builder,
    );
    expect(named.tx).toBe(large.tx);
  });

  it("evaluates those a later round selects, however many", async () => {
    const own = [
      utxo(ada(6)),
      ...Array.from({ length: 12 }, () => utxo(ada(5), treasury)),
    ];
    let evaluations = 0;
    const builder = scripted({
      evaluator: evaluatorOf(UNITS, () => evaluations++),
    });
    // Another UTxO after each evaluation, until there is no other
    const built = await build(
      pay(ada(2)),
      spendable(own),
      {
        coinSelection: ({ candidates }) => {
          const locked = candidates.filter((u) => u.address === treasury);
          return [locked[Math.min(evaluations, locked.length - 1)]!];
        },
      },
      builder,
    );
    expect(evaluations).toBeGreaterThan(12);
    expect(keysOf(built.inputs)).toEqual([keyOf(own.at(-1)!)]);
    expect(built.redeemers[0]!.exUnits).toEqual(BUDGET);
    const [locked] = spendable([own.at(-1)!]) as SpendPart[];
    const named = await build([locked!, pay(ada(2))], [own[0]!], {}, builder);
    expect(named.tx).toBe(built.tx);
  });

  it("does not call a payer short that the placeholder units alone leave short", async () => {
    // Before evaluation the fee is taken to be ten times what it is
    const own = [utxo(ada(1.1)), utxo(ada(3), treasury)];
    const built = await build(pay(ada(2.8)), spendable(own));
    expect(built.inputs).toHaveLength(2);
    expect(built.fee).toBeLessThan(ada(0.3));

    // One short even when they take nothing is told the first estimate, as an upper bound
    const error = await expectCode(
      () => build(pay(ada(3.5)), spendable(own)),
      "INSUFFICIENT_FUNDS",
    );
    expect(error.message).toContain("the fee is an upper bound");
    // Of what may be selected alone: others in the list take no share of what one may use
    const others = Array.from({ length: 9 }, () => utxo(ada(50), treasury));
    const among = await expectCode(
      () =>
        build(pay(ada(3.5)), spendable([...own, ...others]), {
          canSelect: (u) => !others.some((other) => keyOf(other) === keyOf(u)),
        }),
      "INSUFFICIENT_FUNDS",
    );
    expect(among.details.missing).toBe(error.details.missing);
    expect(among.message).toContain("the fee is an upper bound");
  });

  it("calls the fee an estimate where the scripts evaluated may take more than was counted", async () => {
    // Two in the list: the first is counted as half of what a transaction may use, and takes more
    const own = [utxo(ada(3.1), treasury), utxo(ada(0.5), treasury)];
    const error = await expectCode(
      () =>
        build(
          [pay(ada(1)), collateral({ utxo: utxo(ada(10)) })],
          spendable(own),
          {},
          scripted({
            evaluator: evaluatorOf({
              mem: Number(params.maxTxExMem) * 0.9,
              steps: Number(params.maxTxExSteps) * 0.9,
            }),
          }),
        ),
      "INSUFFICIENT_FUNDS",
    );
    expect(error.message).toContain(
      "the fee is an estimate, taken before the scripts were evaluated",
    );
  });

  it("an estimate of its fee lets in nothing that the script does not call for", async () => {
    // At the share of the budget taken for the script they leave too little, evaluated enough
    const own = [utxo(ada(5)), utxo(ada(5.1), treasury)];
    const plain = await build(pay(ada(8)), spendable(own));
    expect(keysOf(plain.inputs)).toEqual(keysOf(own));
    const spared = await build([pay(ada(8)), rewards(ada(5))], spendable(own));
    expect(spared.tx).toBe(plain.tx);
    const reserve = utxo(ada(100));
    const list = spendable([...own, reserve]);
    const canSelect: BuildOptions["canSelect"] = (u) =>
      keyOf(u) === keyOf(reserve) ? "last" : true;
    for (const coinSelection of [undefined, largestFirst])
      expect(
        (
          await build(pay(ada(8)), list, {
            canSelect,
            ...(coinSelection && { coinSelection }),
          })
        ).tx,
      ).toBe(plain.tx);

    // What the scripts do call for is let in
    const short = [pay(ada(9.5)), rewards(ada(5))];
    expect(withdrawnIn(await build(short, spendable(own)))).toEqual([ada(5)]);
    const reached = await build(pay(ada(9.5)), list, { canSelect });
    expect(keysOf(reached.inputs)).toContain(keyOf(reserve));
  });

  it("an estimate of its fee lets in no more either when something is needed", async () => {
    const own = [utxo(ada(5)), utxo(ada(5.1), treasury)];
    const known = await build(
      [pay(ada(11)), rewards(ada(3)), rewards(ada(50), 22)],
      spendable(own, stated),
    );
    expect(withdrawnIn(known)).toEqual([ada(3)]);
    const built = await build(
      [pay(ada(11)), rewards(ada(3)), rewards(ada(50), 22)],
      spendable(own),
    );
    expect(built.tx).toBe(known.tx);

    // A token of a UTxO kept for last calls for that UTxO alone
    const reserve = utxo(ada(2), wallet, { tokens: { [token]: 5n } });
    const tokens = output({
      address: recipient,
      value: { lovelace: ada(10), [token]: 5n },
    });
    const reached = await build(
      [tokens, rewards(ada(5))],
      spendable([...own, reserve]),
      { canSelect: (u) => (keyOf(u) === keyOf(reserve) ? "last" : true) },
    );
    expect(keysOf(reached.inputs).sort()).toEqual(
      keysOf([...own, reserve]).sort(),
    );
    expect(withdrawnIn(reached)).toEqual([]);
  });

  it("an estimate lets in no UTxO kept for last for payment alone", async () => {
    const own = [utxo(ada(5)), utxo(ada(5.1), treasury)];
    const reserve = utxo(ada(100));
    const plain = await build(pay(ada(8)), spendable(own));
    for (const coinSelection of [undefined, largestFirst]) {
      const built = await build(pay(ada(8)), spendable([...own, reserve]), {
        canSelect: (u, use) =>
          use === "payment" && keyOf(u) === keyOf(reserve) ? "last" : true,
        ...(coinSelection && { coinSelection }),
      });
      expect(keysOf(built.inputs)).toEqual(keysOf(plain.inputs));
    }
  });

  it("an estimate still reaches a token of a UTxO kept for last for payment alone", async () => {
    const reserve = utxo(ada(2), wallet, { tokens: { [token]: 5n } });
    const paid = output({
      address: recipient,
      value: { lovelace: ada(3), [token]: 5n },
    });
    const built = await build([minted, paid], [utxo(ada(20)), reserve], {
      canSelect: (u, use) =>
        use === "payment" && keyOf(u) === keyOf(reserve) ? "last" : true,
    });
    expect(keysOf(built.inputs)).toContain(keyOf(reserve));
  });

  it("a payer that is short with all let in is told of all it has, its script evaluated or not", async () => {
    const own = [utxo(ada(5)), utxo(ada(5.1), treasury)];
    const reserve = utxo(ada(7));
    for (const units of [stated, {}]) {
      const error = await expectCode(
        () =>
          build(
            [pay(ada(100)), rewards(ada(3))],
            spendable([...own, reserve], units),
            { canSelect: (u) => (keyOf(u) === keyOf(reserve) ? "last" : true) },
          ),
        "INSUFFICIENT_FUNDS",
      );
      expect(error.details.available).toBe(ada(20.1));
      expect(error.details.pool).toMatchObject({
        selectable: 3,
        excludedByFilter: 0,
      });
    }
  });

  it("a refusal is not sought at every estimate", async () => {
    const own = [utxo(ada(5)), utxo(ada(5.1), treasury)];
    const last = [utxo(ada(2)), utxo(ada(3))];
    const asked = async (
      list: PayerSnapshotInput["utxos"],
      lovelace: bigint,
    ) => {
      let count = 0;
      await expectCode(
        () =>
          build([pay(lovelace), rewards(ada(3)), rewards(ada(4), 22)], list, {
            canSelect: (u) =>
              last.some((each) => keyOf(each) === keyOf(u)) ? "last" : true,
            coinSelection: (context) => {
              count++;
              return largestFirst(context);
            },
          }),
        "INSUFFICIENT_FUNDS",
      );
      return count;
    };
    // Nothing of what the payer has will do, and the round without units tells it at once
    const known = await asked(spendable([...own, ...last], stated), ada(100));
    const estimated = await asked(spendable([...own, ...last]), ada(100));
    expect(estimated).toBeLessThanOrEqual(3 * known);
  });

  it("is left out again when only the estimate selected it, also when its script fails", async () => {
    const own = [utxo(ada(10)), utxo(ada(10), treasury)];
    const evaluations: number[] = [];
    const builder = scripted({
      evaluator: refusingOver(0, (redeemers) => evaluations.push(redeemers)),
    });
    const built = await build(
      [minted, pay(ada(8.5))],
      spendable(own),
      {},
      builder,
    );
    expect(keysOf(built.inputs)).toEqual([keyOf(own[0]!)]);
    // Run with it for the estimate, then without
    expect(evaluations[0]).toBe(2);
    expect(evaluations.at(-1)).toBe(1);
    // One the transaction cannot do without fails it
    await expectCode(
      () => build([minted, pay(ada(15))], spendable(own), {}, builder),
      "EVALUATION_FAILED",
    );
  });

  it("is taken as often as its script allows, not as the estimate would have it", async () => {
    const own = [
      utxo(ada(5)),
      utxo(ada(10), treasury),
      utxo(ada(10), treasury),
    ];
    const builder = scripted({ evaluator: refusingOver(1) });
    const evaluated = await build(pay(ada(13.5)), spendable(own), {}, builder);
    expect(evaluated.redeemers).toHaveLength(1);
    const known = await build(
      pay(ada(13.5)),
      spendable(own, stated),
      {},
      builder,
    );
    expect(evaluated.tx).toBe(known.tx);
    const error = await expectCode(
      () => build(pay(ada(16)), spendable(own), {}, builder),
      "EVALUATION_FAILED",
    );
    expect(error.details.failures).toHaveLength(2);
  });

  it("gives way to what is kept for when needed where its scripts pass what one may use", async () => {
    const units = { mem: 1_000_000, steps: 100_000_000 };
    const most = Math.floor(Number(params.maxTxExMem) / units.mem);
    const own = [
      utxo(ada(3)),
      ...Array.from({ length: 2 * most }, () => utxo(ada(5), treasury)),
    ];
    const paid = pay(ada(5) * BigInt(most + 2));
    const builder = scripted({ evaluator: evaluatorOf(units) });
    const error = await expectCode(
      () => build(paid, spendable(own), {}, builder),
      "EXUNITS_EXCEEDED",
    );
    expect(error.details.mem).toBeGreaterThan(BigInt(params.maxTxExMem));
    const withdrawn = await build(
      [paid, rewards(ada(60))],
      spendable(own),
      {},
      builder,
    );
    expect(withdrawnIn(withdrawn)).toEqual([ada(60)]);
    expect(withdrawn.redeemers.length).toBeLessThanOrEqual(most);
    const reserve = utxo(ada(500));
    const reached = await build(
      paid,
      spendable([...own, reserve]),
      { canSelect: (u) => (keyOf(u) === keyOf(reserve) ? "last" : true) },
      builder,
    );
    expect(keysOf(reached.inputs)).toEqual([keyOf(reserve)]);
    // Those the parts run are no matter of selection
    await expectCode(
      () =>
        build(
          [...(spendable(own.slice(1)) as SpendPart[]), rewards(ada(60))],
          [reserve],
          {},
          builder,
        ),
      "EXUNITS_EXCEEDED",
    );
  });

  it("gives way to it also where its scripts call for more collateral than there is", async () => {
    // Seven of them run up a fee that asks for more than the payer and a lender put up
    const builder = scripted({
      evaluator: evaluatorOf({ mem: 1_700_000, steps: 1_200_000_000 }),
    });
    const heavy = Array.from({ length: 8 }, () => utxo(ada(4), treasury));
    const mine = utxo(ada(1.2));
    const lent = collateral({ utxo: utxo(ada(1), baseAddress(6)) });
    const reserve = utxo(ada(60));
    const canSelect: BuildOptions["canSelect"] = (u, use) =>
      keyOf(u) !== keyOf(reserve) || (use === "payment" && "last");
    for (const beside of [[], [minted], [lent], [lent, minted]]) {
      const parts = [pay(ada(25.5)), ...beside];
      const own = spendable([mine, ...heavy]);
      await expectCode(
        () => build(parts, own, {}, builder),
        "INSUFFICIENT_COLLATERAL",
      );
      const withdrawn = await build(
        [...parts, rewards(ada(40))],
        own,
        {},
        builder,
      );
      expect(withdrawnIn(withdrawn)).toEqual([ada(40)]);
      expect(keysOf(withdrawn.inputs)).toEqual([keyOf(mine)]);
      const reached = await build(
        parts,
        [...own, reserve],
        { canSelect },
        builder,
      );
      expect(keysOf(reached.inputs)).toEqual([keyOf(reserve)]);
    }
    // Where the inputs are the transaction's own, nothing of the payer changes what they call for
    await expectCode(
      () =>
        build(
          [...(spendable(heavy) as SpendPart[]), rewards(ada(40))],
          [mine],
          {},
          builder,
        ),
      "INSUFFICIENT_COLLATERAL",
    );
  });

  it("gives way to it also where collateral given to be used as it is does not cover its script", async () => {
    const heavy = { mem: 5_000_000, steps: 2_000_000_000 };
    const [own, reserve] = [utxo(ada(2.5)), utxo(ada(40))];
    const list = [own, ...spendable([utxo(ada(12), treasury)])];
    const loan = (lovelace: bigint) =>
      collateral({ utxo: utxo(lovelace, recipient) });
    const totalCollateral = ada(1);
    // Enough for the mint alone, and not for the script of the treasury beside it
    for (const { lent, options } of [
      { lent: [loan(ada(1.1))], options: { topUpCollateral: false } },
      {
        lent: [
          loan(ada(5)),
          collateralReturn({ address: recipient, totalCollateral }),
        ],
        options: {},
      },
    ]) {
      const run = (
        more: PartsInput,
        utxos: PayerSnapshotInput["utxos"] = list,
      ) =>
        build(
          [minted, pay(ada(7)), ...lent, more],
          utxos,
          {
            ...options,
            canSelect: (u) => (keyOf(u) === keyOf(reserve) ? "last" : true),
          },
          scripted({ evaluator: evaluatorOf(heavy) }),
        );
      await expectCode(() => run([]), "INSUFFICIENT_COLLATERAL");
      const withdrawn = await run(rewards(ada(30)));
      expect(keysOf(withdrawn.inputs)).toEqual([keyOf(own)]);
      expect(withdrawnIn(withdrawn)).toEqual([ada(30)]);
      const spent = await run([], [...list, reserve]);
      expect(spent.redeemers).toHaveLength(1);
      expect(keysOf(spent.inputs)).toContain(keyOf(reserve));
    }

    // It is told so too when what is let in then does not even pay for itself
    const known = { redeemer: { ...redeemer, exUnits: heavy } };
    const paid = (lovelace: bigint, lent: bigint, more: PartsInput = []) =>
      build(
        [
          mint.plutus({ script: plutusScript, assets: { aa: 1n }, ...known }),
          pay(lovelace),
          loan(lent),
          more,
        ],
        [own, ...spendable([utxo(ada(12), treasury)], known)],
        { topUpCollateral: false },
      );
    const short = await expectCode(
      () => paid(ada(14), ada(5)),
      "INSUFFICIENT_FUNDS",
    );
    const most = ada(14) - short.details.missing;
    expect((await paid(most, ada(5))).redeemers).toHaveLength(2);
    for (const more of [[], rewards(1n)])
      await expectCode(
        () => paid(most, ada(1.1), more),
        "INSUFFICIENT_COLLATERAL",
      );
  });

  it("what is kept for last is not put up once the script it was let in for is gone", async () => {
    const own = utxo(ada(2.4), wallet, { tokens: { [token]: 1n } });
    const reserve = utxo(ada(8));
    const held = [9, 9, 9].map((n) => utxo(ada(n), treasury));
    const built = await build(
      [minted, pay(ada(25)), rewards(ada(40))],
      [own, reserve, ...spendable(held)],
      { canSelect: (u) => (keyOf(u) === keyOf(reserve) ? "last" : true) },
      scripted({ evaluator: evaluatorOf({ mem: 5e6, steps: 2e9 }) }),
    );
    expect(withdrawnIn(built)).toEqual([ada(40)]);
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(own)]);
  });

  it("puts up what is kept for last before it withdraws rewards", async () => {
    const own = [utxo(ada(8), vault), utxo(ada(4), treasury)];
    const held = utxo(ada(5));
    const built = await build(
      [pay(ada(9)), rewards(ada(3))],
      [...spendable(own), held],
      {
        changeAddress: vault,
        canSelect: (u, use) =>
          keyOf(u) !== keyOf(held) || (use === "collateral" && "last"),
      },
    );
    expect(withdrawnIn(built)).toEqual([]);
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(held)]);
  });

  it("is told short of lovelace, not of the collateral that what is kept for last puts up", async () => {
    const own = [utxo(ada(4.8)), utxo(ada(18.2), treasury)];
    for (const units of [undefined, stated])
      for (const lovelace of [21.9, 22, 22.4, 23]) {
        const error = await expectCode(
          () =>
            build(pay(ada(lovelace)), spendable(own, units), {
              canSelect: (u) => (keyOf(u) === keyOf(own[0]!) ? "last" : true),
            }),
          "INSUFFICIENT_FUNDS",
        );
        expect(error.details.missing).toBeGreaterThan(0n);
      }
  });

  it("gives way to it also where nothing can be put up for its script", async () => {
    const own = [utxo(ada(8), vault), utxo(ada(4), treasury)];
    await expectCode(
      () => build(pay(ada(9)), spendable(own), { changeAddress: vault }),
      "INSUFFICIENT_COLLATERAL",
    );
    const withdrawn = await build(
      [pay(ada(9)), rewards(ada(3))],
      spendable(own),
      { changeAddress: vault },
    );
    expect(keysOf(withdrawn.inputs)).toEqual([keyOf(own[0]!)]);
    expect(withdrawnIn(withdrawn)).toEqual([ada(3)]);
    expect(withdrawn.collateral).toBeUndefined();
    const reserve = utxo(ada(20), vault);
    const reached = await build(pay(ada(9)), spendable([...own, reserve]), {
      changeAddress: vault,
      canSelect: (u) => (keyOf(u) === keyOf(reserve) ? "last" : true),
    });
    expect(keysOf(reached.inputs)).toContain(keyOf(reserve));
    expect(reached.redeemers).toEqual([]);
  });

  it("is taken with the choice of collateralSelection kept from paying whose scripts fit", async () => {
    // Two scripts fit in a transaction, three do not
    const builder = scripted({
      evaluator: evaluatorOf({ mem: 6_000_000, steps: 1_000_000 }),
    });
    const theirs = () => utxo(ada(10), treasury, { datum: inline });
    const apart: BuildOptions["collateralSelection"] = ({
      candidates,
      inputs,
    }) => candidates.filter((u) => !inputs.includes(u)).slice(0, 1);
    // Without the first of its own a third of the treasury's has to pay, without the second not
    const [six, three] = [utxo(ada(6)), utxo(ada(3))];
    const built = await build(
      pay(ada(23)),
      [six, three, ...spendable([theirs(), theirs(), theirs()])],
      { collateralSelection: apart },
      builder,
    );
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(three)]);
    expect(built.redeemers).toHaveLength(2);

    // Nor is what is kept to be put up last forgotten, once the rewards are let in
    const [reserve, eight] = [utxo(ada(5)), utxo(ada(8))];
    const paid = await build(
      [pay(ada(29)), rewards(ada(4))],
      [reserve, eight, ...spendable([theirs(), theirs(), theirs()])],
      {
        collateralSelection: apart,
        canSelect: (u, use) =>
          keyOf(u) !== keyOf(reserve) || (use === "collateral" && "last"),
      },
      builder,
    );
    expect(keysOf(paid.collateral!.inputs)).toEqual([keyOf(reserve)]);
    expect(paid.redeemers).toHaveLength(2);
    expect(withdrawnIn(paid)).toEqual([ada(4)]);
  });

  it("is spared by a UTxO to take last when the choice of collateralSelection takes too many of it", async () => {
    // Beside the mint one script fits in a transaction, two do not
    const builder = scripted({
      evaluator: evaluatorOf({ mem: 6_000_000, steps: 1_000_000 }),
    });
    const reserve = utxo(ada(20));
    const theirs = [1, 1, 1].map((n) =>
      utxo(ada(n), treasury, { datum: inline }),
    );
    // Its own pay by themselves, one of them with two of the treasury's at least
    const own = [utxo(ada(3)), utxo(ada(3))];
    const built = await build(
      [pay(ada(4.1)), minted],
      [...own, ...spendable(theirs), reserve],
      {
        collateralSelection: ({ candidates, inputs }) =>
          candidates.filter((u) => !inputs.includes(u)).slice(0, 1),
        canSelect: (u, use) =>
          keyOf(u) !== keyOf(reserve) || (use === "payment" && "last"),
      },
      builder,
    );
    expect(keysOf(built.inputs)).toEqual([keyOf(reserve)]);
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(own[0]!)]);
  });

  it("keeps nothing out that is taken only when needed where too many are put up, its script evaluated or not", async () => {
    const heavy = mint.plutus({
      script: plutusScript,
      assets: { aa: 1n },
      redeemer: {
        ...redeemer,
        exUnits: { mem: 14_000_000, steps: 9_900_000_000 },
      },
    });
    // Three of the small ones do not cover its collateral, and four are too many
    const small = [1, 2, 3, 4].map(() =>
      utxo(ada(1.2), wallet, { tokens: { [token]: 1n } }),
    );
    const largest: BuildOptions["collateralSelection"] = ({
      candidates,
      inputs,
    }) =>
      candidates
        .filter((u) => !inputs.includes(u))
        .sort((a, b) => (a.value.lovelace > b.value.lovelace ? -1 : 1))
        .slice(0, 1);
    const [twelve, spare, reserve] = [12, 5, 30].map((n) => utxo(ada(n)));
    const pair = [utxo(ada(5)), utxo(ada(4.9))];
    const locked = utxo(ada(7), treasury);
    const cases: [PartsInput, Utxo[], BuildOptions["canSelect"]?][] = [
      [
        pay(ada(5)),
        [twelve!, spare!],
        (u, use) =>
          use === "payment" ||
          (keyOf(u) === keyOf(spare!) ? "last" : keyOf(u) !== keyOf(twelve!)),
      ],
      [[pay(ada(7)), rewards(ada(8))], pair],
      [
        pay(ada(7)),
        [...pair, reserve!],
        (u, use) =>
          keyOf(u) !== keyOf(reserve!) || (use === "payment" && "last"),
      ],
    ];
    for (const [parts, own, canSelect] of cases) {
      const run = (theirs: PayerSnapshotInput["utxos"]) =>
        build([heavy, parts], [...small, ...own, ...theirs], {
          collateralSelection: largest,
          ...(canSelect && { canSelect }),
        });
      const { tx } = await run([]);
      expect((await run(spendable([locked], stated))).tx).toBe(tx);
      expect((await run(spendable([locked]))).tx).toBe(tx);
    }
  });

  it("tells a selector of an estimate only while the transaction runs a script not evaluated", async () => {
    const own = [
      utxo(ada(3)),
      utxo(ada(3), treasury),
      utxo(ada(3), vault),
      utxo(ada(3), vault),
    ];
    const told: string[] = [];
    let evaluations = 0;
    const note = (count: number, feeIsEstimate: boolean) =>
      told.push(`${evaluations} ${count} ${feeIsEstimate}`);
    await build(
      pay(ada(7)),
      spendable(own),
      {
        // One after another, as the payer lists them
        coinSelection: ({ candidates, selected, feeIsEstimate }) => {
          note(selected.length, feeIsEstimate);
          return candidates.filter((u) => !selected.includes(u)).slice(0, 1);
        },
        changeSelection: ({ inputs, feeIsEstimate }) => {
          note(inputs.length, feeIsEstimate);
          return {};
        },
      },
      scripted({ evaluator: evaluatorOf(UNITS, () => evaluations++) }),
    );
    expect([...new Set(told)]).toEqual([
      "0 0 false",
      "0 1 false",
      "0 2 true",
      "0 3 true",
      "0 4 true",
      "1 0 false",
      "1 1 false",
      "1 2 false",
      "1 3 false",
    ]);
  });

  it("is not short of collateral for units nobody evaluated yet", async () => {
    // Enough for the script it selects; a share of the budget for the other would ask for more
    const own = [
      utxo(ada(1.3)),
      utxo(ada(4), treasury),
      utxo(ada(5), treasury),
    ];
    const built = await build(pay(ada(4)), spendable(own), {
      coinSelection: ({ candidates, selected, feeIsEstimate }) =>
        candidates.filter(
          (u) =>
            !selected.includes(u) &&
            (feeIsEstimate
              ? u.value.lovelace !== ada(4)
              : u.value.lovelace !== ada(5)),
        ),
      collateralSelection: ({ candidates }) => candidates,
    });
    expect(keysOf(built.inputs)).toEqual(keysOf(own.slice(0, 2)));
    expect(built.redeemers[0]!.exUnits).toEqual(BUDGET);
  });

  it("collateral is found for it at a lower fee where an estimate leaves nothing to put up", async () => {
    // One UTxO is enough beside the other, but not at the share of the budget taken for its script
    const own = [utxo(ada(5)), utxo(ada(10), treasury), utxo(ada(4), treasury)];
    const collateralSelection: BuildOptions["collateralSelection"] = ({
      candidates,
      inputs,
    }) => candidates.filter((u) => !inputs.includes(u)).slice(0, 1);
    for (const parts of [
      [pay(ada(12.5))],
      [pay(ada(12.5)), rewards(ada(20))],
    ]) {
      const known = await build(parts, spendable(own, stated), {
        collateralSelection,
      });
      expect(keysOf(known.inputs).sort()).toEqual(keysOf(own.slice(1)).sort());
      const built = await build(parts, spendable(own), {
        collateralSelection,
      });
      expect(built.tx).toBe(known.tx);
    }
  });

  it("collateralSelection is asked for it when no part of the transaction runs a script", async () => {
    const [small, large] = [utxo(ada(6)), utxo(ada(7))];
    const locked = utxo(ada(30), treasury);
    const built = await build(pay(ada(20)), spendable([small, large, locked]), {
      collateralSelection: ({ candidates }) =>
        candidates.filter((u) => keyOf(u) === keyOf(large)),
    });
    expect(keysOf(built.inputs)).toContain(keyOf(locked));
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(large)]);
  });

  it("price tells of a set whose script nothing can be put up for", async () => {
    const [locked, mine] = [utxo(ada(30), treasury), utxo(ada(20))];
    const told: string[] = [];
    const built = await build(pay(ada(5)), spendable([locked, mine], stated), {
      canSelect: (_, use) => use === "payment",
      coinSelection: ({ candidates, price }) => {
        const enough = candidates.filter((u) => price([u]).enough);
        told.push(...keysOf(enough));
        return enough.filter((u) => u.address === wallet);
      },
    });
    expect(keysOf(built.inputs)).toEqual([keyOf(mine)]);
    expect(told.sort()).toEqual(keysOf([locked, mine]).sort());
  });

  it("takes the units a part states, and refuses those too low", async () => {
    const own = [utxo(ada(6)), utxo(ada(30), treasury)];
    const exUnits = { mem: 200_000, steps: 90_000_000 };
    const built = await build(
      pay(ada(20)),
      spendable(own, { redeemer: { ...redeemer, exUnits } }),
    );
    expect(built.redeemers[0]!.exUnits).toEqual({
      mem: 200_000n,
      steps: 90_000_000n,
    });
    // A part's own too when nothing evaluates
    const unchecked = await build(
      pay(ada(20)),
      spendable(own, { redeemer: { ...redeemer, exUnits } }),
      {},
      scripted({ evaluator: null }),
    );
    expect(unchecked.tx).toBe(built.tx);
    await expectCode(
      () =>
        build(pay(ada(20)), spendable(own), {}, scripted({ evaluator: null })),
      "MISSING_EVALUATOR",
    );
    const error = await expectCode(
      () =>
        build(
          pay(ada(20)),
          spendable(own, {
            redeemer: { ...redeemer, exUnits: { mem: 1, steps: 1 } },
          }),
        ),
      "EXUNITS_TOO_LOW",
    );
    expect(error.part).toBe("spend");
    // Many that state theirs are more than one transaction may use, and one is what it takes
    const half = {
      mem: Number(params.maxTxExMem) / 2,
      steps: Number(params.maxTxExSteps) / 2,
    };
    const many = [
      utxo(ada(6)),
      ...[1, 2, 3].map(() => utxo(ada(30), treasury)),
    ];
    const one = await build(
      [pay(ada(20)), minted],
      spendable(many, { redeemer: { ...redeemer, exUnits: half } }),
    );
    expect(one.redeemers).toHaveLength(2);
  });

  it("asks a given fee only for what the scripts take", async () => {
    const own = [utxo(ada(6)), utxo(ada(30), treasury)];
    const free = await build(pay(ada(20)), spendable(own));
    const built = await build(pay(ada(20)), spendable(own), { fee: free.fee });
    expect(built.fee).toBe(free.fee);
    await expectCode(
      () => build(pay(ada(20)), spendable(own), { fee: free.fee - 100n }),
      "FEE_TOO_LOW",
    );
  });

  it("is never collateral, nor is one a native script locks", async () => {
    const error = await expectCode(
      () =>
        build(
          pay(ada(20)),
          spendable([utxo(ada(30), treasury), utxo(ada(5), vault)]),
        ),
      "INSUFFICIENT_COLLATERAL",
    );
    expect(error.details.available).toBe(0n);
    // Given apart, it is put up, and pays for nothing
    const lent = utxo(ada(5));
    const own = [utxo(ada(30), treasury)];
    const built = await build(
      [pay(ada(20)), collateral({ utxo: lent })],
      spendable(own),
      { changeAddress: treasury },
    );
    expect(keysOf(built.inputs)).toEqual(keysOf(own));
    expect(keysOf(built.collateral!.inputs)).toEqual([keyOf(lent)]);
  });

  it("its change is not left at the script without the datum a V1 or V2 script asks for", async () => {
    const payerOf = (version: "V2" | "V3") => {
      const script = { ...plutusScript, version };
      const address = resolvePlutusScriptAddress(script, 0);
      const locked = utxo(ada(30), address, { datum: inline });
      return {
        address,
        payer: {
          changeAddress: address,
          utxos: [
            utxo(ada(5)),
            spend.plutus({ utxo: locked, script, redeemer }),
          ],
        },
        coinSelection: (({ candidates }) =>
          candidates.filter((u) => u.address === address)) as SelectInputs,
      };
    };
    const builder = scripted();
    const { address, ...v2 } = payerOf("V2");
    const error = await expectCode(
      () => builder.build(pay(ada(2)), v2),
      "INVALID_OPTION",
    );
    expect(error.details.option).toBe("payer");
    expect(error.message).toContain("a Plutus V2 script in an output without");
    const dated = await builder.build(
      [
        pay(ada(2)),
        output({ address, value: {}, change: true, datum: inline }),
      ],
      v2,
    );
    expect(dated.change.map((u) => u.datum)).toEqual([inline]);
    // Change to a key, and none at all, lose nothing; a V3 script needs no datum
    const elsewhere = { ...v2, payer: { ...v2.payer, changeAddress: wallet } };
    expect(
      (await builder.build(pay(ada(2)), elsewhere)).change[0]!.address,
    ).toBe(wallet);
    const swept = await builder.build([], {
      payer: v2.payer,
      sendAllTo: recipient,
    });
    expect(swept.change).toEqual([]);
    const { address: _, ...v3 } = payerOf("V3");
    expect((await builder.build(pay(ada(2)), v3)).change).toHaveLength(1);

    // The transaction's own parts tell the script as well: one that spends a UTxO of it, and one
    // that mints by it
    const script = { ...plutusScript, version: "V2" as const };
    const held = utxo(ada(30), address, { datum: inline });
    const keyPayer = { changeAddress: address, utxos: [utxo(ada(50))] };
    for (const part of [
      spend.plutus({ utxo: held, script, redeemer }),
      mint.plutus({ script, assets: { aa: 1n }, redeemer }),
    ])
      expect(
        (
          await expectCode(
            () =>
              builder.build([part, pay(ada(2))], {
                payer: keyPayer,
              }),
            "INVALID_OPTION",
          )
        ).message,
      ).toContain("a Plutus V2 script in an output without");
  });

  it("change such a script could never spend is refused there whichever output it is in, and whatever sends it", async () => {
    for (const version of ["V1", "V2", "V3"] as const) {
      const script = { ...plutusScript, version };
      const address = resolvePlutusScriptAddress(script, 0);
      const parts = [
        mint.plutus({ script, assets: { aa: 1n }, redeemer }),
        pay(ada(2)),
      ];
      const mine = [utxo(ada(50))];
      const own = { payer: { changeAddress: address, utxos: mine } };
      const keyed = { payer: { changeAddress: wallet, utxos: mine } };
      const vaulted = { value: { lovelace: ada(5) }, address };
      const kept = (datum?: OutputDatum) =>
        output({ ...vaulted, ...(datum && { datum }), label: "kept" });
      // How the change gets there, with a datum and without, and the option and the label told
      const ways: {
        option: string;
        label?: string;
        send: (datum?: OutputDatum) => [PartsInput, BuildOptions];
      }[] = [
        {
          option: "payer",
          send: (datum) => [
            datum
              ? [...parts, output({ address, value: {}, change: true, datum })]
              : parts,
            own,
          ],
        },
        {
          // The rest beside an output that has its datum
          option: "payer",
          send: (datum) => [
            datum
              ? [...parts, output({ address, value: {}, change: true, datum })]
              : parts,
            {
              ...own,
              changeSelection: () => ({
                create: [{ ...vaulted, datum: hashed }],
              }),
            },
          ],
        },
        {
          option: "changeSelection",
          send: (datum) => [
            parts,
            {
              ...own,
              changeSelection: () => ({
                rest: { address, ...(datum && { datum }) },
              }),
            },
          ],
        },
        {
          // An output beside the rest that has its datum, made, or added to
          option: "changeSelection",
          send: (datum) => [
            parts,
            {
              ...own,
              changeSelection: () => ({
                create: [{ ...vaulted, ...(datum && { datum }) }],
                rest: { address, datum: hashed },
              }),
            },
          ],
        },
        {
          option: "changeSelection",
          label: "kept",
          send: (datum) => [
            [...parts, kept(datum)],
            {
              ...own,
              changeSelection: () => ({
                add: [{ output: "kept", value: { lovelace: ada(1) } }],
                rest: { address, datum: hashed },
              }),
            },
          ],
        },
        {
          option: "changeSelection",
          label: "kept",
          send: (datum) => [
            [...parts, kept(datum)],
            { ...own, changeSelection: () => ({ rest: { output: "kept" } }) },
          ],
        },
        {
          option: "changeSelection",
          send: (datum) => [
            parts,
            {
              ...keyed,
              changeSelection: () => ({
                create: [{ ...vaulted, ...(datum && { datum }) }],
              }),
            },
          ],
        },
        {
          option: "changeSelection",
          send: (datum) => [
            parts,
            {
              ...keyed,
              changeSelection: () => ({
                rest: { address, payerFunds: true, ...(datum && { datum }) },
              }),
            },
          ],
        },
        {
          option: "change",
          label: "vault",
          send: (datum) => [
            [
              ...parts,
              spend.pubKey({ utxo: utxo(ada(30)) }),
              output({
                address,
                value: {},
                change: true,
                ...(datum && { datum }),
                label: "vault",
              }),
            ],
            keyed,
          ],
        },
      ];
      for (const { option, send, label } of ways) {
        const dated = await scripted().build(...send(hashed));
        expect(
          dated.outputs.filter((u) => u.address === address && !u.datum),
        ).toEqual([]);
        // A V1 script spends no output with an inline datum either
        for (const [datum, lost] of [
          [undefined, version !== "V3"],
          [inline, version === "V1"],
        ] as const) {
          const [bare, options] = send(datum);
          if (!lost) {
            await scripted().build(bare, options);
            continue;
          }
          const error = await expectCode(
            () => scripted().build(bare, options),
            "INVALID_OPTION",
          );
          expect(error.details.option).toBe(option);
          expect(error.message).toContain(`a Plutus ${version} script`);
          expect(error.message).toContain(
            datum ? "an output with an inline datum" : "without a datum",
          );
          expect(error.message.includes('{ type: "hash", data }')).toBe(
            version === "V1",
          );
          expect(error.label).toBe(label);
        }
      }
      // A sweep has no datum to give
      const swept = () =>
        scripted().build(parts[0]!, { ...keyed, sendAllTo: address });
      if (version === "V3") expect((await swept()).change).toEqual([]);
      else
        expect(
          (await expectCode(swept, "INVALID_OPTION")).details,
        ).toMatchObject({ option: "sendAllTo", value: address });
    }
  });

  it("change is not left there either when the output that holds the script is gone", async () => {
    const builder = scripted();
    for (const version of ["V1", "V2", "V3"] as const) {
      const script = { ...plutusScript, version };
      const address = resolvePlutusScriptAddress(script, 0);
      const hash = resolvePlutusScriptHash(address);
      const holder = utxo(ada(9), wallet, {
        script: { type: "plutus", ...script, hash },
      });
      const { txHash, outputIndex } = holder;
      const gone = await builder.build(
        [spend.pubKey({ utxo: holder }), pay(ada(2))],
        { payer: { changeAddress: wallet, utxos: [] } },
      );
      const bare = { reference: { txHash, outputIndex } };
      const own = utxo(ada(40));
      const locked = utxo(ada(30), address, { datum: inline });
      const after = (
        source: Parameters<typeof spend.plutus>[0]["script"],
        listed: Utxo[] = [],
        parts: PartsInput = [],
      ) =>
        builder.build([pay(ada(3)), parts], {
          payer: {
            changeAddress: address,
            utxos: [
              own,
              ...listed,
              spend.plutus({ utxo: locked, script: source, redeemer }),
            ],
          },
          after: gone,
        });
      const dated = output({
        address,
        value: {},
        change: true,
        datum: hashed,
      });
      for (const [source, listed] of [
        [{ reference: holder }],
        [{ ...bare, version }],
        // The output is one the build knows, though it is spent
        [bare, [holder]],
      ] as const) {
        const made = () => after(source, listed && [...listed]);
        if (version === "V3") expect((await made()).change).toHaveLength(1);
        else
          expect((await expectCode(made, "INVALID_OPTION")).message).toContain(
            `a Plutus ${version} script in an output without a datum`,
          );
        await after(source, listed && [...listed], dated);
      }
      // Nothing tells the version: whatever it is, the change needs its datum
      const unknown = await expectCode(() => after(bare), "INVALID_OPTION");
      expect(unknown.details.option).toBe("payer");
      expect(unknown.message).toContain(
        "the version of this one is not known, as the output its part reads it from is not there",
      );
      expect((await after(bare, [], dated)).change).toHaveLength(1);
    }
  });

  it("the version of a script is told by any output that holds it, or by the part that runs it, over what a part states", async () => {
    const builder = scripted();
    for (const [version, wrong] of [
      ["V2", "V3"],
      ["V3", "V2"],
    ] as const) {
      const script = { ...plutusScript, version };
      const address = resolvePlutusScriptAddress(script, 0);
      const hash = resolvePlutusScriptHash(address);
      const holding = () =>
        utxo(ada(9), wallet, { script: { type: "plutus", ...script, hash } });
      const holder = holding();
      const other = holding();
      const { script: _, ...bare } = holder;
      const gone = await builder.build(
        [
          spend.pubKey({ utxo: holder }),
          spend.pubKey({ utxo: other }),
          pay(ada(2)),
        ],
        { payer: { changeAddress: wallet, utxos: [] } },
      );
      const locked = () => utxo(ada(30), address, { datum: inline });
      const reads = ({ txHash, outputIndex }: Utxo, version?: "V2" | "V3") =>
        spend.plutus({
          utxo: locked(),
          script: {
            reference: { txHash, outputIndex },
            ...(version && { version }),
          },
          redeemer,
        });
      const leftOut = reads(holder, wrong);
      const runs = spend.plutus({ utxo: locked(), script, redeemer });
      const cases: [bigint, PayerSnapshotInput["utxos"], Utxo[]?][] = [
        [ada(3), [holder, leftOut]],
        [ada(3), [holder, reads(holder), reads(other, wrong)]],
        [ada(3), [holder, reads(other, wrong), reads(holder)]],
        [ada(3), [bare, leftOut], [holder]],
        [ada(50), [runs, leftOut]],
        [ada(50), [leftOut, runs]],
      ];
      for (const [lovelace, listed, knownUtxos] of cases) {
        const made = () =>
          builder.build(pay(lovelace), {
            payer: {
              changeAddress: address,
              utxos: [utxo(ada(40)), ...listed],
            },
            after: gone,
            ...(knownUtxos && { knownUtxos }),
          });
        if (version === "V3") expect((await made()).change).toHaveLength(1);
        else
          expect((await expectCode(made, "INVALID_OPTION")).message).toContain(
            "a Plutus V2 script in an output without a datum",
          );
      }
    }
  });

  it.each([
    "a UTxO a part spends",
    "a UTxO a part spends by its out ref",
    "a UTxO a part reads",
    "a UTxO a part puts up as collateral",
    "an output a part makes",
    "the UTxO another part of the payer reads it from",
    "the holder itself, in another part of the payer",
  ])(
    "the version of a script whose holder is gone is told by %s, over what its part states",
    async (told) => {
      for (const [version, wrong] of [
        ["V2", "V3"],
        ["V3", "V2"],
      ] as const) {
        const script = { ...plutusScript, version };
        const address = resolvePlutusScriptAddress(script, 0);
        const hash = resolvePlutusScriptHash(address);
        const holding = () =>
          utxo(ada(9), wallet, { script: { type: "plutus", ...script, hash } });
        const holder = holding();
        const other = holding();
        const locked = (source: Parameters<typeof spend.plutus>[0]["script"]) =>
          spend.plutus({
            utxo: utxo(ada(30), address, { datum: inline }),
            script: source,
            redeemer,
          });
        const refOf = ({ txHash, outputIndex }: Utxo) => ({
          txHash,
          outputIndex,
        });
        const provider = {
          fetchUTxOs: async (txHash: string) =>
            txHash === other.txHash ? [asMesh(other)] : [],
          fetchProtocolParameters: async () => params,
        } as unknown as IFetcher;
        const builder = scripted({ provider });
        const gone = await builder.build(
          [spend.pubKey({ utxo: holder }), pay(ada(2))],
          { payer: { changeAddress: wallet, utxos: [] } },
        );
        const shows: Record<string, PartsInput> = {
          "a UTxO a part spends": spend.pubKey({ utxo: other }),
          "a UTxO a part spends by its out ref": spend.pubKey({
            utxo: refOf(other),
          }),
          "a UTxO a part reads": referenceInput({ utxo: other }),
          "a UTxO a part puts up as collateral": collateral({ utxo: other }),
          "an output a part makes": output({
            address: wallet,
            value: { lovelace: ada(9) },
            scriptRef: script,
          }),
        };
        const lists: Record<string, SpendPart> = {
          "the UTxO another part of the payer reads it from": locked({
            reference: other,
          }),
          "the holder itself, in another part of the payer": locked({
            reference: holder,
          }),
        };
        const made = (shown: boolean) =>
          builder.build([pay(ada(3)), (shown && shows[told]) || []], {
            payer: {
              changeAddress: address,
              utxos: [
                utxo(ada(40)),
                ...(shown && lists[told] ? [lists[told]] : []),
                locked({ reference: refOf(holder), version: wrong }),
              ],
            },
            after: gone,
          });
        // What the part states is taken when nothing tells more
        for (const [shown, taken] of [
          [true, version],
          [false, wrong],
        ] as const) {
          if (taken === "V3") {
            expect((await made(shown)).change).toHaveLength(1);
            continue;
          }
          const error = await expectCode(() => made(shown), "INVALID_OPTION");
          expect(error.message).toContain(
            "a Plutus V2 script in an output without a datum",
          );
        }
      }
    },
  );

  it("an output part put together by hand whose script is null or empty holds none", async () => {
    for (const scriptRef of [null, ""]) {
      const part = {
        kind: "output",
        output: {
          address: recipient,
          amount: { coin: "3000000" },
          script_ref: scriptRef,
        },
      } as unknown as OutputPart;
      const built = await build([part, minted], [utxo(ada(40))]);
      expect(built.outputs[0]!.value.lovelace).toBe(ada(3));
      expect(built.outputs[0]!.script).toBeUndefined();
    }
  });

  it("a V1 script that fails for the inline datum of its change is told of the change", async () => {
    const script = { ...plutusScript, version: "V1" as const };
    const address = resolvePlutusScriptAddress(script, 0);
    const locked = spend.plutus({
      utxo: utxo(ada(30), address, { datum: hashed }),
      script,
      datum: { data: mConStr0([]) },
      redeemer,
    });
    const failing = scripted({ evaluator: refusingOver(0) });
    const payer = { changeAddress: address, utxos: [utxo(ada(9)), locked] };
    const back = (datum: OutputDatum) =>
      output({ address, value: {}, change: true, datum });
    const error = await expectCode(
      () => failing.build([pay(ada(20)), back(inline)], { payer }),
      "INVALID_OPTION",
    );
    expect(error.message).toContain(
      "a Plutus V1 script in an output with an inline datum",
    );
    expect(TxBuildError.is(error.cause, "EVALUATION_FAILED")).toBe(true);
    // Any other failure is the script's own
    await expectCode(
      () => failing.build([pay(ada(20)), back(hashed)], { payer }),
      "EVALUATION_FAILED",
    );
    // Beside change that is lost it is the cause, whatever sends the change there
    const lost = await expectCode(
      () =>
        failing.build([pay(ada(20)), back(hashed)], {
          payer,
          changeSelection: () => ({
            create: [{ address, value: { lovelace: ada(3) } }],
          }),
        }),
      "INVALID_OPTION",
    );
    expect(lost.details.option).toBe("changeSelection");
    expect(TxBuildError.is(lost.cause, "EVALUATION_FAILED")).toBe(true);
  });

  it("change added to an output of the parts is told as change, and refused where it would be lost", async () => {
    const script = { ...plutusScript, version: "V2" as const };
    const address = resolvePlutusScriptAddress(script, 0);
    const added = (to: string, datum?: OutputDatum) =>
      build(
        [
          mint.plutus({ script, assets: { aa: 1n }, redeemer }),
          output({
            address: to,
            value: { lovelace: ada(5) },
            ...(datum && { datum }),
            label: "kept",
          }),
        ],
        [utxo(ada(50))],
        {
          changeSelection: () => ({
            add: [{ output: "kept", value: { lovelace: ada(10) } }],
          }),
        },
      );
    const error = await expectCode(() => added(address), "INVALID_OPTION");
    expect(error.details.option).toBe("changeSelection");
    expect(error.label).toBe("kept");
    expect((await added(address, inline)).change).toHaveLength(1);
    const own = await added(wallet);
    expect(own.change.map((o) => o.label)).toEqual(["kept", undefined]);
  });

  it("a sweep to the payer's own address of such a script is told as sendAllTo", async () => {
    const script = { ...plutusScript, version: "V2" as const };
    const address = resolvePlutusScriptAddress(script, 0);
    const error = await expectCode(
      () =>
        build(
          mint.plutus({ script, assets: { aa: 1n }, redeemer }),
          [utxo(ada(50))],
          { changeAddress: address, sendAllTo: address },
        ),
      "INVALID_OPTION",
    );
    expect(error.details.option).toBe("sendAllTo");
  });

  it("the rest of the collateral goes back to its holder when a script takes the change", async () => {
    const script = { ...plutusScript, version: "V2" as const };
    const address = resolvePlutusScriptAddress(script, 0);
    const held = utxo(ada(40), address, { datum: inline });
    const mine = utxo(ada(100), baseAddress(5));
    const payer = {
      changeAddress: address,
      utxos: [spend.plutus({ utxo: held, script, redeemer }), mine],
    };
    const change = output({
      address,
      value: {},
      change: true,
      datum: inline,
    });
    const coinSelection: SelectInputs = ({ candidates }) =>
      candidates.filter((u) => u.address === address);
    const returned = async (parts: PartsInput, options: BuildOptions = {}) => {
      const built = await scripted().build([pay(ada(3)), change, parts], {
        payer,
        coinSelection,
        ...options,
      });
      expect(keysOf(built.inputs)).toEqual([keyOf(held)]);
      const { inputs, total, return: back } = built.collateral!;
      expect(back!.value.lovelace).toBe(lovelaceIn(inputs) - total);
      return back!.address;
    };
    expect(await returned([])).toBe(mine.address);
    // Of a lender's UTxO, to the lender; else where the parts say
    const lent = utxo(ada(50), baseAddress(6));
    expect(await returned(collateral({ utxo: lent }))).toBe(lent.address);
    expect(await returned(collateralReturn({ address: recipient }))).toBe(
      recipient,
    );
    // And with the change when a key takes it
    const toKey = await scripted().build(pay(ada(3)), {
      payer: { ...payer, changeAddress: wallet },
      coinSelection,
    });
    expect(toKey.collateral!.return!.address).toBe(wallet);
  });

  it("the change of an earlier transaction at its address is not spent for it", async () => {
    const own = [utxo(ada(30), treasury)];
    const payer = {
      changeAddress: treasury,
      utxos: [utxo(ada(5)), ...spendable(own)],
    };
    const options = {
      payer,
      coinSelection: (({ candidates }) =>
        candidates.filter((u) => u.address === treasury)) as SelectInputs,
    };
    const builder = scripted();
    const first = await builder.build(pay(ada(2)), options);
    expect(keysOf(first.inputs)).toEqual(keysOf(own));
    const error = await expectCode(
      () => builder.build(pay(ada(2)), { ...options, after: first }),
      "INSUFFICIENT_FUNDS",
    );
    expect(error.details.pool).toMatchObject({ scriptLocked: 1 });
  });

  it("a script that fails is told by the label of its part", async () => {
    const [plain, own] = [utxo(ada(6)), utxo(ada(30), treasury)];
    const evaluator: IEvaluator = {
      evaluateTx: async () => {
        throw new ScriptEvaluationError("the script failed", [
          { tag: "SPEND", index: 1, message: "refused", logs: [] },
        ]);
      },
    };
    const error = await expectCode(
      () =>
        build(
          pay(ada(20)),
          [
            plain,
            spend.plutus({
              utxo: own,
              script: plutusScript,
              redeemer,
              label: keyOf(own),
            }),
          ],
          {},
          scripted({ evaluator }),
        ),
      "EVALUATION_FAILED",
    );
    expect(error.label).toBe(keyOf(own));
  });
});

describe("TxBuilder: a payer's list with parts", () => {
  it("the parts whose script is not there are set apart beside those set apart before", () => {
    const parts = ["aa", "bb", "cc"].map((byte) =>
      spend.native({
        utxo: utxo(ada(5), vault),
        script: { reference: { txHash: byte.repeat(32), outputIndex: 1 } },
      }),
    );
    const isGone =
      (...bytes: string[]) =>
      (outRef: string) =>
        bytes.some((byte) => outRef === `${byte.repeat(32)}#1`);
    const once = setApart({ spends: parts }, isGone("aa"));
    expect(once).toEqual({
      spends: parts.slice(1),
      scriptMissing: parts.slice(0, 1),
    });
    expect(setApart(once, isGone("aa", "bb"))).toEqual({
      spends: parts.slice(2),
      scriptMissing: parts.slice(0, 2),
    });
    // The very payer when nothing more is gone
    expect(setApart(once, isGone("aa"))).toBe(once);
    // The outputs known, which may be many, are asked for once
    const known = jest.fn(() => []);
    setApart({ spends: parts }, isGone("aa", "bb"), known);
    expect(known.mock.calls).toEqual([
      [new Set(["aa", "bb"].map((byte) => `${byte.repeat(32)}#1`))],
    ]);
    setApart({ spends: parts }, isGone(), known);
    expect(known).toHaveBeenCalledTimes(1);
  });

  const own = [utxo(ada(4)), utxo(ada(30), vault)];

  it("takes a key's part as its UTxO, and a UTxO listed beside its part once", async () => {
    const plain = await build(pay(ada(10)), spendable(own));
    for (const utxos of [
      [spend.pubKey({ utxo: own[0]! }), ...spendable([own[1]!])],
      [...own, ...spendable(own)],
      [...spendable(own), ...own.map(asCbor)],
      own.map((u) =>
        u.address === vault
          ? spend.native({ utxo: asMesh(u), script: vaultScript })
          : asMesh(u),
      ),
    ])
      expect((await build(pay(ada(10)), utxos)).tx).toBe(plain.tx);
    const twice = spendable([own[1]!]);
    expect((await build(pay(ada(10)), [own[0]!, ...twice, ...twice])).tx).toBe(
      plain.tx,
    );
  });

  it("refuses what is no UTxO in full, and two parts for one", async () => {
    const { txHash, outputIndex } = own[1]!;
    const refused = async (entry: unknown, words: string) => {
      const error = await expectCode(
        () => build(pay(ada(1)), [own[0]!, entry as never]),
        "INVALID_OPTION",
      );
      expect(error.details.option).toBe("payer");
      expect(error.message).toContain(words);
    };
    await refused(
      spend.native({ utxo: { txHash, outputIndex }, script: vaultScript }),
      "the snapshot's entry 1 is a part that spends an output given by reference",
    );
    await refused(
      spend.native({
        utxo: { step: "first", output: 0 },
        script: vaultScript,
      }),
      "as a link to a step",
    );
    await refused(collateral({ utxo: own[0]! }), "the snapshot's UTxO 1");
    await refused(undefined, "the snapshot's UTxO 1");
    const error = await expectCode(
      () =>
        build(pay(ada(1)), [...spendable([own[1]!]), ...spendable([own[1]!])]),
      "INVALID_OPTION",
    );
    expect(error.message).toContain(
      `the snapshot's entries 0 and 1 are two parts that spend ${keyOf(own[1]!)}`,
    );
  });

  it("refuses a UTxO, and the holder of a script, of another network", async () => {
    const mainnet = resolveNativeScriptAddress(vaultScript, 1);
    await expectCode(
      () =>
        build(pay(ada(1)), [
          own[0]!,
          spend.native({ utxo: utxo(ada(5), mainnet), script: vaultScript }),
        ]),
      "NETWORK_MISMATCH",
    );
    const holder = utxo(ada(5), mainnet, { script: vaultReference });
    await expectCode(
      () =>
        build(pay(ada(1)), [
          own[0]!,
          spend.native({ utxo: own[1]!, script: { reference: holder } }),
        ]),
      "NETWORK_MISMATCH",
    );
  });

  it("reads a reference script with the parts, and never spends the UTxO that holds it", async () => {
    // The vault holds its own script, in the largest UTxO there is
    const holder = utxo(ada(90), vault, { script: vaultReference });
    const asked: string[] = [];
    const provider = {
      fetchUTxOs: async (hash: string) => {
        asked.push(hash);
        return [asMesh(holder)].filter((u) => u.input.txHash === hash);
      },
    } as unknown as IFetcher;
    const script = {
      reference: { txHash: holder.txHash, outputIndex: holder.outputIndex },
    };
    const vaults = [utxo(ada(30), vault), utxo(ada(20), vault)];
    const built = await build(
      pay(ada(40)),
      [holder, ...vaults].map((u) => spend.native({ utxo: u, script })),
      { changeAddress: vault },
      scripted({ provider }),
    );
    expect(asked).toEqual([]);
    expect(keysOf(built.inputs).sort()).toEqual(keysOf(vaults).sort());
    expect(keysOf(built.referenceInputs)).toEqual([keyOf(holder)]);
    const short = await expectCode(
      () =>
        build(
          pay(ada(60)),
          [holder, ...vaults].map((u) => spend.native({ utxo: u, script })),
          { changeAddress: vault },
          scripted({ provider }),
        ),
      "INSUFFICIENT_FUNDS",
    );
    expect(short.details.pool).toMatchObject({ selectable: 2, readByParts: 1 });

    // Held by nobody of the payer: asked for once
    const read = await build(
      pay(ada(40)),
      vaults.map((u) => spend.native({ utxo: u, script })),
      { changeAddress: vault },
      scripted({ provider }),
    );
    expect(asked).toEqual([holder.txHash]);
    expect(read.tx).toBe(built.tx);
  });

  it("finds the holder of a reference script in knownUtxos, without a provider", async () => {
    const holder = utxo(ada(9), recipient, { script: vaultReference });
    const script = {
      reference: { txHash: holder.txHash, outputIndex: holder.outputIndex },
    };
    const list = [spend.native({ utxo: own[1]!, script })];
    const options = { changeAddress: vault };
    const built = await build(pay(ada(10)), list, {
      ...options,
      knownUtxos: [holder],
    });
    expect(keysOf(built.referenceInputs)).toEqual([keyOf(holder)]);
    await expectCode(
      () => build(pay(ada(10)), list, options),
      "MISSING_FETCHER",
    );
  });

  it("leaves out one whose script an earlier transaction spends the holder of, and says so", async () => {
    const holder = utxo(ada(9), wallet, { script: vaultReference });
    const builder = scripted();
    const first = await builder.build(
      [spend.pubKey({ utxo: holder }), pay(ada(2))],
      { payer: { changeAddress: wallet, utxos: [] } },
    );
    const { txHash, outputIndex } = holder;
    // Named in full, and by an out ref nothing looks up any more
    for (const reference of [holder, { txHash, outputIndex }]) {
      const locked = spend.native({ utxo: own[1]!, script: { reference } });
      const after = (parts: PartsInput) =>
        builder.build(parts, {
          payer: { changeAddress: wallet, utxos: [locked] },
          after: first,
        });
      // The change of the earlier transaction pays by itself
      expect(keysOf((await after(pay(ada(1)))).inputs)).toEqual(
        keysOf(first.change),
      );
      const error = await expectCode(
        () => after(pay(ada(8))),
        "INSUFFICIENT_FUNDS",
      );
      expect(error.details.pool).toMatchObject({
        given: 2,
        selectable: 1,
        scriptMissing: 1,
        scriptLocked: 0,
      });
      expect(error.message).toContain(
        "1 of the payer's UTxOs are left out because the output their parts read the script from is not there",
      );
    }
    // Nor does the witness serve for the change of a later transaction at the script's address
    const second = await builder.build(pay(ada(1)), {
      payer: {
        changeAddress: vault,
        utxos: [utxo(ada(9)), ...spendable([own[1]!])],
      },
    });
    const error = await expectCode(
      () =>
        builder.build(pay(ada(1)), {
          payer: {
            changeAddress: vault,
            utxos: [
              spend.native({ utxo: own[1]!, script: { reference: holder } }),
            ],
          },
          after: [first, second],
        }),
      "INSUFFICIENT_FUNDS",
    );
    expect(error.details.pool).toMatchObject({ given: 2, scriptMissing: 2 });
  });

  it("the holder of a script pays, after the others, while the part that reads it is locked by time", async () => {
    const script: NativeScript = {
      type: "all",
      scripts: [
        { type: "sig", keyHash: signers[0]! },
        { type: "after", slot: "5000" },
      ],
    };
    const holder = utxo(ada(20), wallet, {
      script: {
        type: "native",
        cbor: toNativeScript(script).toCbor().toString(),
        hash: resolveNativeScriptHash(script),
      },
    });
    const mine = utxo(ada(6));
    const later = utxo(ada(30), resolveNativeScriptAddress(script, 0));
    const list = [
      holder,
      mine,
      spend.native({ utxo: later, script: { reference: holder } }),
    ];
    const inputsAt = async (lovelace: bigint, parts: PartsInput = []) =>
      keysOf((await build([pay(lovelace), parts], list)).selectedInputs).sort();
    expect(await inputsAt(ada(3))).toEqual([keyOf(mine)]);
    expect(await inputsAt(ada(15))).toEqual(keysOf([holder, mine]).sort());
    // Open, the part reads it: the holder is left
    const open = validity({ invalidBefore: 5_000n });
    expect(await inputsAt(ada(15), open)).toEqual(keysOf([mine, later]).sort());
    const short = await expectCode(
      () => inputsAt(ada(45), open),
      "INSUFFICIENT_FUNDS",
    );
    expect(short.details.pool).toMatchObject({ selectable: 2, readByParts: 1 });
  });

  it("is no payer for readPayer, which would return it without what spends its UTxOs", async () => {
    const builder = scripted();
    const error = await expectCode(
      () => builder.readPayer({ changeAddress: vault, utxos: spendable(own) }),
      "INVALID_OPTION",
    );
    expect(error.message).toContain("given to a build as it is");
    // A key's part says nothing the UTxO does not
    const read = await builder.readPayer({
      changeAddress: wallet,
      utxos: [spend.pubKey({ utxo: own[0]! })],
    });
    expect(read.utxos).toEqual([own[0]]);
  });
});

describe("TxBuilder: payers of a wallet, a vault and a treasury together", () => {
  it("random ones pay the minimum fee, over collateral when a script runs", async () => {
    const random = seeded(20);
    const rules: (SelectInputs | undefined)[] = [
      undefined,
      smallestFirst,
      ({ candidates }) => candidates,
      ({ candidates }) => [random.pick(candidates)],
    ];
    const seen = { built: 0, short: 0, native: 0, plutus: 0, collateral: 0 };
    for (let i = 0; i < 200; i++) {
      const own = Array.from({ length: 1 + random.int(8) }, () =>
        utxo(
          BigInt(1_300_000 + random.int(9_000_000)),
          random.pick([wallet, vault, treasury]),
          random.chance(0.25) ? { tokens: { [token]: 5n } } : {},
        ),
      );
      const paid = BigInt(1_000_000 + random.int(20_000_000));
      const rule = random.pick(rules);
      let built;
      try {
        built = await build(pay(paid), spendable(own), {
          ...(rule && { coinSelection: rule }),
        });
      } catch (error) {
        // Funds alone may be missing: all it has does not pay with its change, or nothing of it
        // can be put up for a script
        const { code } = error as TxBuildError;
        if (code === "INSUFFICIENT_COLLATERAL") {
          expect(
            lovelaceIn(own.filter((u) => u.address === wallet)),
          ).toBeLessThan(ada(3));
          seen.collateral++;
        } else {
          expect(code).toBe("INSUFFICIENT_FUNDS");
          expect(lovelaceIn(own) - paid).toBeLessThan(ada(2.5));
          seen.short++;
        }
        continue;
      }
      seen.built++;
      const spent = built.inputs.map((u) => u.address);
      if (spent.includes(vault)) seen.native++;
      if (spent.includes(treasury)) seen.plutus++;
      expect(lovelaceIn(built.inputs)).toBe(
        lovelaceIn(built.outputs) + built.fee,
      );
      expect(built.redeemers).toHaveLength(
        spent.filter((address) => address === treasury).length,
      );
      for (const { exUnits } of built.redeemers)
        expect(exUnits).toEqual(BUDGET);
      expect(built.collateral === undefined).toBe(!spent.includes(treasury));
      for (const u of built.collateral?.inputs ?? [])
        expect(u.address).toBe(wallet);
      // The same inputs given by the transaction's own parts pay the same fee
      const named = await build(
        [
          ...spendable(built.inputs).map((entry) =>
            "kind" in entry ? entry : spend.pubKey({ utxo: entry }),
          ),
          pay(paid),
          ...(built.collateral?.inputs ?? []).map((u) =>
            collateral({ utxo: u }),
          ),
        ],
        [],
      );
      expect(named.fee).toBe(built.fee);
    }
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(5);
  });
});
