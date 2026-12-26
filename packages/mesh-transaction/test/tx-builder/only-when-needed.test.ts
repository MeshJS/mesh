import {
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  mConStr0,
  Protocol,
} from "@meshsdk/core";
import {
  Address,
  keyHashToRewardAddress,
  resolvePlutusScriptAddress,
} from "@meshsdk/core-cst";

import type {
  BuildOptions,
  BuiltTxData,
  PartsInput,
  RedeemerInput,
  SelectChange,
  SelectCollateral,
  TxBuildErrorCode,
  Utxo,
} from "../../src/tx-builder";
import {
  collateralReturn,
  output,
  spend,
  TxBuilder,
  TxBuildError,
  withdrawal,
} from "../../src/tx-builder";
import { alwaysSucceedCbor, baseAddress, keyHashHex } from "../test-util";
import { asCbor } from "./utxo-util";

// The UTxOs `canSelect` answers "last" for and the withdrawals with `when: "needed"` are taken only
// when a transaction cannot be made without them: they never make one fail that is made without
// them, and the error told stays what it is without them where they are no help.

const params: Protocol = { ...DEFAULT_PROTOCOL_PARAMETERS };
const wallet = baseAddress(1);
/** Another address of the same wallet, whose UTxOs take a signature of their own */
const other = baseAddress(3);
const recipient = baseAddress(2);
const plutusScript = { code: alwaysSucceedCbor, version: "V3" as const };
const token = `${"ab".repeat(28)}746f6b656e`;

const ada = (n: number) => BigInt(Math.round(n * 1_000_000));
let nextHash = 0x10000;
const utxo = (
  lovelace: bigint,
  tokens: Record<string, bigint> = {},
  address = wallet,
): Utxo => ({
  txHash: (++nextHash).toString(16).padStart(64, "e"),
  outputIndex: 0,
  address,
  value: { lovelace, ...tokens },
});
const keyOf = (u: Utxo) => `${u.txHash}#${u.outputIndex}`;
const keysOf = (utxos: readonly Utxo[]) => utxos.map(keyOf);
const pay = (n: number, tokens: Record<string, bigint> = {}) =>
  output({ address: recipient, value: { lovelace: ada(n), ...tokens } });
const needed = (n: number, account = 5) =>
  withdrawal.pubKey({
    rewardAddress: keyHashToRewardAddress(keyHashHex(account), 0),
    amount: ada(n),
    when: "needed",
  });
/** A spend of an always-succeeding script's output, its units stated */
const locked = (
  n: number,
  exUnits = { mem: 1_000_000, steps: 500_000_000 },
  data: RedeemerInput["data"] = mConStr0([]),
) =>
  spend.plutus({
    utxo: {
      ...utxo(ada(n), {}, resolvePlutusScriptAddress(plutusScript, 0)),
      datum: { type: "inline", data: { type: "CBOR", content: "d87980" } },
    },
    script: plutusScript,
    redeemer: { data, exUnits },
  });

type Options = Omit<BuildOptions, "payer">;
type Made = { built?: BuiltTxData; error?: unknown; asked: number };
/**
 * Built for a CIP-30 wallet, one without `getCollateral` for null, with how many times it was asked
 * for collateral
 */
const paid = async (
  parts: PartsInput,
  own: readonly Utxo[],
  options: Options,
  getCollateral: (() => Promise<Utxo[]>) | null = async () => [],
  maxTxSize = params.maxTxSize,
): Promise<Made> => {
  let asked = 0;
  const payer = {
    getNetworkId: async () => 0,
    getChangeAddress: async () =>
      Address.fromString(wallet)!.toBytes().toString(),
    getUtxos: async () => own.map(asCbor),
    ...(getCollateral && {
      getCollateral: async () => {
        asked += 1;
        return (await getCollateral()).map(asCbor);
      },
    }),
    signTx: async () => "a0",
  };
  const builder = new TxBuilder({
    network: "preprod",
    params: { ...params, maxTxSize },
    costModels: [
      DEFAULT_V1_COST_MODEL_LIST,
      DEFAULT_V2_COST_MODEL_LIST,
      DEFAULT_V3_COST_MODEL_LIST,
    ],
    evaluator: null,
  });
  try {
    return { built: await builder.build(parts, { payer, ...options }), asked };
  } catch (error) {
    return { error, asked };
  }
};
const spentBy = ({ built }: Made) => keysOf(built!.selectedInputs).sort();
const putUpBy = ({ built }: Made) => keysOf(built!.collateral!.inputs);
const withdrawnBy = ({ built }: Made) =>
  Object.values(built!.prototype.body.withdrawals ?? {});

/** "last" for these to pay, and for those as collateral */
const last = (
  payment: readonly Utxo[],
  collateral: readonly Utxo[] = [],
): Pick<BuildOptions, "canSelect"> => ({
  canSelect: (u, use) =>
    !keysOf(use === "payment" ? payment : collateral).includes(keyOf(u)) ||
    "last",
});
/** The first UTxO that is no input */
const apart: SelectCollateral = ({ candidates, inputs }) =>
  candidates.filter((u) => !inputs.includes(u)).slice(0, 1);
/** The same, of 5 ada at least */
const large: SelectCollateral = ({ candidates, ...rest }) =>
  apart({
    ...rest,
    candidates: candidates.filter((u) => u.value.lovelace >= ada(5)),
  });
/** The largest one that is no input */
const largest: SelectCollateral = ({ candidates, inputs }) =>
  candidates
    .filter((u) => !inputs.includes(u))
    .sort((a, b) => (a.value.lovelace > b.value.lovelace ? -1 : 1))
    .slice(0, 1);
/** Half of the change in an output of its own */
const half: SelectChange = ({ change }) => ({
  create: [{ value: { lovelace: change.lovelace / 2n } }],
});
/** Units whose fee asks for 2.6 ada of collateral */
const HEAVY = { mem: 14_000_000, steps: 9_900_000_000 };
/** UTxOs of 1.2 ada, three of which do not cover that */
const many = (count: number) =>
  Array.from({ length: count }, () => utxo(ada(1.2), { [token]: 1n }));

/** What a build ends in, without what is taken only when needed and with it */
type Pair = { without: Made; made: Made };
const code = ({ error }: Made) => (error as TxBuildError).code;

describe("TxBuilder: what is taken only when needed", () => {
  describe("is passed over when it is refused for what the application gives", () => {
    it("for the next withdrawal", async () => {
      const own = [utxo(ada(3))];
      const parts = [pay(7), needed(5, 5), needed(9, 6)];
      const made = await paid(parts, own, { changeSelection: half });
      expect(withdrawnBy(made)).toEqual(["5000000", "9000000"]);
      const first = await paid(parts.slice(0, 2), own, {
        changeSelection: half,
      });
      expect(code(first)).toBe("OUTPUT_BELOW_MIN_COIN");
    });

    it("for the UTxOs to take last", async () => {
      const own = [utxo(ada(3)), utxo(ada(20))];
      const options = { changeSelection: half, ...last(own.slice(1)) };
      const without = await paid([pay(7)], own, options);
      const made = await paid([pay(7), needed(5)], own, options);
      expect(made.built!.tx).toBe(without.built!.tx);
      expect(spentBy(made)).toEqual(keysOf(own).sort());
    });

    it("for one of those in place of UTxOs that do not fit", async () => {
      const own = [
        ...Array.from({ length: 40 }, () => utxo(ada(1.5))),
        utxo(ada(100)),
      ];
      const options = { fee: 200_000n, ...last(own.slice(40)) };
      const parts = [pay(50), needed(20)];
      const made = await paid(parts, own, options, undefined, 1500);
      expect(spentBy(made)).toEqual([keyOf(own[40]!)]);
      expect(withdrawnBy(made)).toEqual([]);
    });

    it("for one of those that a redeemer asks for", async () => {
      const own = [utxo(ada(3)), utxo(ada(9))];
      const asks = locked(2, undefined, (tx) => mConStr0([tx.input(own[1]!)]));
      const parts = [asks, pay(6)];
      const without = await paid(parts, own, last(own.slice(1)));
      const made = await paid(
        [...parts, needed(4)],
        own,
        last(own.slice(1)),
        null,
      );
      expect(made.built!.tx).toBe(without.built!.tx);
      const mistaken = await paid([asks, pay(3), needed(4)], own, {
        canSelect: (u) => keyOf(u) !== keyOf(own[1]!),
      });
      expect(code(mistaken)).toBe("INVALID_REDEEMER");
    });
  });

  it("is tried in turn when a withdrawal makes the transaction too large with nothing selected", async () => {
    const named = utxo(ada(5));
    const own = [utxo(ada(15))];
    const made = await paid(
      [spend.pubKey({ utxo: named }), pay(6), needed(4)],
      own,
      last(own),
      null,
      380,
    );
    expect(spentBy(made)).toEqual(keysOf(own));
    expect(withdrawnBy(made)).toEqual([]);
  });

  it("is taken as any other when taken after the others it makes the fee given too low", async () => {
    // The two small ones take a signature each
    const own = [utxo(ada(2), {}, other), utxo(ada(2)), utxo(ada(9))];
    const alone = await paid(pay(5), own.slice(2), {});
    const { fee } = alone.built!;
    const made = await paid(pay(5), own, { fee, ...last(own.slice(2)) });
    expect(made.built!.tx).toBe(alone.built!.tx);
  });

  it.each([
    ["and it selects an input", 2, 600],
    ["and it selects none", 9, 560],
  ])(
    "is put up when the collateral of the others makes the transaction too large, %s",
    async (_, named, maxTxSize) => {
      const own = [
        utxo(ada(9)),
        ...[1, 2, 3].map(() => utxo(ada(2.2), { [token]: 1n })),
        utxo(ada(6)),
      ];
      const parts = [locked(named, HEAVY), pay(5)];
      const paidWith = (reserve: true | "last", limit?: number) =>
        paid(
          parts,
          own,
          {
            canSelect: (u, use) =>
              use === "payment"
                ? keyOf(u) === keyOf(own[0]!)
                : keyOf(u) === keyOf(own[4]!)
                  ? reserve
                  : keyOf(u) !== keyOf(own[0]!),
          },
          null,
          limit,
        );
      const free = await paidWith("last");
      expect(putUpBy(free)).toHaveLength(2);
      expect(spentBy(free)).toHaveLength(named > 5 ? 0 : 1);
      const made = await paidWith("last", maxTxSize);
      expect(putUpBy(made)).toEqual([keyOf(own[4]!)]);
      expect(made.built!.tx).toBe((await paidWith(true, maxTxSize)).built!.tx);
    },
  );

  describe("never keeps a wallet's getCollateral from being asked", () => {
    const five = utxo(ada(5));
    const gives = async () => [five];
    const rows: [string, () => Promise<Pair>][] = [
      [
        "a withdrawal makes the fee given too low",
        async () => {
          const own = [utxo(ada(5)), utxo(ada(3))];
          const parts = [locked(2), pay(8)];
          const options = { collateralSelection: apart };
          const { fee } = (await paid(parts, own, options, gives)).built!;
          return {
            without: await paid(parts, own, { ...options, fee }, gives),
            made: await paid(
              [...parts, needed(3)],
              own,
              { ...options, fee },
              gives,
            ),
          };
        },
      ],
      [
        "a withdrawal is the payer's, and the rest of the change goes elsewhere",
        async () => {
          const own = [utxo(ada(9))];
          const parts = [locked(2), spend.pubKey({ utxo: own[0]! }), pay(3)];
          const options = {
            collateralSelection: apart,
            changeSelection: () => ({ rest: { address: recipient } }),
          };
          return {
            without: await paid(parts, own, options, gives),
            made: await paid([...parts, needed(1)], own, options, gives),
          };
        },
      ],
      [
        "a withdrawal makes the transaction too large",
        async () => {
          const own = [utxo(ada(4)), utxo(ada(30))];
          const parts = [locked(2), pay(9)];
          const options = {
            collateralSelection: large,
            ...last(own.slice(1)),
          };
          return {
            without: await paid(parts, own, options, gives, 640),
            made: await paid([...parts, needed(8)], own, options, gives, 640),
          };
        },
      ],
      [
        "the UTxOs to take last make the transaction too large",
        async () => {
          const own = [utxo(ada(30)), ...many(16)];
          const parts = [locked(2, HEAVY), pay(15)];
          const options: Options = {
            collateralSelection: large,
            coinSelection: ({ candidates }) => candidates,
          };
          const none: Options = {
            ...options,
            canSelect: (u) => !keysOf(own.slice(1)).includes(keyOf(u)),
          };
          const both = { ...options, ...last(own.slice(1), own.slice(1)) };
          return {
            without: await paid(parts, own, none, gives, 680),
            made: await paid(parts, own, both, gives, 680),
          };
        },
      ],
    ];

    // One that covers the collateral at another address: it takes one more signature
    const reserve = (tokens: Record<string, bigint> = {}) => [
      utxo(ada(6)),
      utxo(ada(6), tokens, other),
    ];
    const putUp = (own: readonly Utxo[], answer: false | "last"): Options => ({
      canSelect: (u, use) =>
        keyOf(u) === keyOf(own[1]!)
          ? use === "collateral" && answer
          : use === "payment" || keyOf(u) !== keyOf(own[0]!),
    });
    rows.push(
      [
        "the collateral to take last makes the fee given too low",
        async () => {
          const own = reserve();
          const parts = [locked(2), pay(5)];
          const { fee } = (await paid(parts, own, putUp(own, false), gives))
            .built!;
          const run = (answer: false | "last") =>
            paid(parts, own, { fee, ...putUp(own, answer) }, gives);
          return { without: await run(false), made: await run("last") };
        },
      ],
      [
        "the collateral to take last costs more than the funds left",
        async () => {
          const own = reserve();
          const guarded = locked(2);
          const run = (n: number, answer: false | "last") =>
            paid([guarded, pay(n)], own, putUp(own, answer), gives);
          // As much as the UTxO pays for, to the last lovelace
          let most = 7.5;
          let without = await run(most, false);
          while (without.error) {
            const error = without.error as TxBuildError<"INSUFFICIENT_FUNDS">;
            most -= Number(error.details.missing) / 1e6;
            without = await run(most, false);
          }
          return { without, made: await run(most, "last") };
        },
      ],
      [
        "the collateral to take last makes the transaction too large",
        async () => {
          const own = reserve({ [token]: 1n });
          const parts = [locked(2), pay(5)];
          const run = (answer: false | "last") =>
            paid(parts, own, putUp(own, answer), gives, 600);
          return { without: await run(false), made: await run("last") };
        },
      ],
      [
        "the UTxO to take last pays in place of those too many to fit",
        async () => {
          const own = [...many(16), utxo(ada(50))];
          const parts = [locked(2, HEAVY), pay(15)];
          const run = (list: readonly Utxo[], answer: true | "last") =>
            paid(
              parts,
              list,
              {
                canSelect: (u, use) =>
                  keyOf(u) !== keyOf(own[16]!) || (use === "payment" && answer),
              },
              gives,
              680,
            );
          return {
            without: await run(own.slice(16), true),
            made: await run(own, "last"),
          };
        },
      ],
    );

    it.each(rows)("%s", async (_, run) => {
      const { without, made } = await run();
      expect([without.asked, made.asked]).toEqual([1, 1]);
      expect(putUpBy(without)).toEqual([keyOf(five)]);
      expect(made.built!.tx).toBe(without.built!.tx);
    });
  });

  describe("does not change the error told when it is no help", () => {
    const declined = async () => {
      throw new Error("the user declined");
    };
    const rows: [string, TxBuildErrorCode, () => Promise<Pair>][] = [
      [
        "too many put up, also when a withdrawal keeps the change from going elsewhere",
        "INVALID_SELECTION",
        async () => {
          const own = [1, 2, 3, 4].map(() => utxo(ada(6)));
          const options: Options = {
            collateralSelection: ({ candidates }) => candidates,
            changeSelection: () => ({ rest: { address: recipient } }),
          };
          return {
            without: await paid(locked(40), own, options),
            made: await paid([locked(40), needed(2)], own, options),
          };
        },
      ],
      [
        "how large a transaction is, also when one withdrawal still leaves it so and another makes the fee given too low",
        "TX_TOO_LARGE",
        async () => {
          const own = Array.from({ length: 40 }, () => utxo(ada(1.5)));
          const options = { fee: 200_000n };
          return {
            without: await paid(pay(50), own, options, declined, 1500),
            made: await paid(
              [pay(50), needed(5, 5), needed(15, 6)],
              own,
              options,
              declined,
              1500,
            ),
          };
        },
      ],
      [
        "a transaction too large, also when the fee given is too low for UTxOs to take last",
        "TX_TOO_LARGE",
        async () => {
          const own = [
            ...Array.from({ length: 40 }, () => utxo(ada(1.5))),
            utxo(ada(100)),
            utxo(ada(60)),
          ];
          const isLarge = (u: Utxo) => u.value.lovelace > ada(2);
          const paidWith = (reserve: false | "last") =>
            paid(
              [locked(2), pay(50)],
              own,
              {
                fee: 100_000n,
                // The large ones when there are some, and then one of them is kept as collateral
                coinSelection: ({ candidates }) => {
                  const some = candidates.filter(isLarge);
                  return some.length > 0 ? some : candidates;
                },
                collateralSelection: large,
                canSelect: (u, use) =>
                  use === "collateral" || !isLarge(u) || reserve,
              },
              declined,
              1500,
            );
          return {
            without: await paidWith(false),
            made: await paidWith("last"),
          };
        },
      ],
      [
        "how much collateral is missing, also when a withdrawal does not spare it",
        "INSUFFICIENT_COLLATERAL",
        async () => {
          const own = [utxo(ada(5)), utxo(ada(3))];
          const parts = [locked(2), pay(8)];
          const options = { collateralSelection: apart };
          return {
            without: await paid(parts, own, options, null),
            made: await paid([...parts, needed(1)], own, options, null),
          };
        },
      ],
      [
        "a lack of collateral, also when a withdrawal costs more than it brings",
        "INSUFFICIENT_COLLATERAL",
        async () => {
          const own = [utxo(ada(5))];
          const options = { collateralSelection: apart };
          const parts = (n: number) => [locked(2), pay(n)];
          // As much as the UTxO pays for, to the last lovelace
          const { error } = await paid(parts(6.5), own, options, async () => [
            utxo(ada(5)),
          ]);
          const { missing } = (error as TxBuildError<"INSUFFICIENT_FUNDS">)
            .details;
          const most = 6.5 - Number(missing) / 1e6;
          return {
            without: await paid(parts(most), own, options, declined),
            made: await paid(
              [...parts(most), needed(0.0001)],
              own,
              options,
              declined,
            ),
          };
        },
      ],
      [
        "a fee too low with the collateral kept from paying, also when a UTxO to take last pays",
        "FEE_TOO_LOW",
        async () => {
          const own = [utxo(ada(2)), utxo(ada(3)), utxo(ada(30))];
          const parts = [locked(12), pay(13)];
          const paidWith = (reserve: false | "last") =>
            paid(
              parts,
              own,
              {
                fee: 100_000n,
                coinSelection: ({ candidates }) => candidates,
                collateralSelection: apart,
                canSelect: (u, use) =>
                  keyOf(u) !== keyOf(own[2]!) || (use === "payment" && reserve),
              },
              declined,
            );
          return {
            without: await paidWith(false),
            made: await paidWith("last"),
          };
        },
      ],
    ];

    it.each(rows)("%s", async (_, expected, run) => {
      const { without, made } = await run();
      expect([code(without), code(made)]).toEqual([expected, expected]);
      expect((made.error as Error).message).toBe(
        (without.error as Error).message,
      );
      expect((made.error as Error).cause).toEqual(
        (without.error as Error).cause,
      );
    });
  });

  it("tells what alone refuses the try it lets in, not the collateral lacking without it", async () => {
    const own = [utxo(ada(5)), utxo(ada(3))];
    const options = { collateralSelection: apart };
    const parts = [locked(2), pay(8), needed(3)];
    const made = await paid(parts, own, options);
    const tooLow = await paid(parts, own, { ...options, fee: 200_000n });
    expect(code(tooLow)).toBe("FEE_TOO_LOW");
    // With the fee it asks for it is made
    const { minFee } = (tooLow.error as TxBuildError<"FEE_TOO_LOW">).details;
    const mended = await paid(parts, own, { ...options, fee: minFee });
    expect(mended.built!.tx).toBe(made.built!.tx);
    expect(withdrawnBy(mended)).toEqual(["3000000"]);

    const typo = locked(2, undefined, (tx) => mConStr0([tx.output("shpo")]));
    const mistaken = await paid([typo, pay(8), needed(3)], own, options, null);
    expect(code(mistaken)).toBe("INVALID_REDEEMER");
  });

  describe("and a wallet's getCollateral", () => {
    const five = utxo(ada(5));
    const gives = async () => [five];

    it("is not asked for what is refused without collateral as well", async () => {
      const own = [utxo(ada(5)), utxo(ada(3))];
      const parts = [locked(2), pay(9)];
      const free = await paid(parts, own, {}, gives);
      const made = await paid(parts, own, last([], own), gives);
      expect([free.asked, made.asked]).toEqual([0, 0]);
      expect(code(made)).toBe("INSUFFICIENT_FUNDS");
      expect((made.error as Error).message).toBe((free.error as Error).message);
    });

    it("is asked when what the rule puts up does not fit, with a fee given", async () => {
      const tokens = Object.fromEntries(
        Array.from({ length: 20 }, (_, n) => [
          `${"ab".repeat(28)}${n.toString(16).padStart(64, "0")}`,
          1n,
        ]),
      );
      const [holder, saved] = [utxo(ada(40), tokens), utxo(ada(500))];
      const { built, asked } = await paid(
        [locked(2), pay(20)],
        [holder, saved],
        {
          fee: ada(1),
          collateralSelection: apart,
          canSelect: (u, use) =>
            keyOf(u) !== keyOf(saved) || (use === "payment" && "last"),
        },
        gives,
        900,
      );
      expect(asked).toBe(1);
      expect(keysOf(built!.selectedInputs)).toEqual([keyOf(saved)]);
      expect(keysOf(built!.collateral!.inputs)).toEqual([keyOf(five)]);
    });

    it.each([true, "last"] as const)(
      "is asked when the rule puts up too many (as collateral: %s)",
      async (use) => {
        const own = [utxo(ada(20)), ...many(4)];
        const { built, asked } = await paid(
          [locked(2, HEAVY), pay(5)],
          own,
          {
            collateralSelection: largest,
            canSelect: (u, as) =>
              as === "payment" ? u.value.lovelace > ada(2) : use,
          },
          gives,
        );
        expect(keysOf(built!.collateral!.inputs)).toEqual([keyOf(five)]);
        expect(asked).toBe(1);
      },
    );

    it.each<[string, () => Promise<Utxo[]>]>([
      ["gives none", async () => []],
      ["gives too little", async () => [utxo(ada(2))]],
      ["fails", () => Promise.reject(new Error("the user declined"))],
    ])(
      "is no reason to tell of when it %s: the size stands, or too many put up",
      async (_, getCollateral) => {
        const own = [utxo(ada(30)), ...many(16)];
        const parts = [locked(2, HEAVY), pay(15)];
        const tooLarge = await paid(
          parts,
          own,
          {
            collateralSelection: large,
            coinSelection: ({ candidates }) => candidates,
            ...last(own.slice(1), own.slice(1)),
          },
          getCollateral,
          680,
        );
        const tooMany = await paid(
          parts,
          own,
          { collateralSelection: ({ candidates }) => candidates },
          getCollateral,
        );
        expect([code(tooLarge), code(tooMany)]).toEqual([
          "TX_TOO_LARGE",
          "INVALID_SELECTION",
        ]);
        expect([tooLarge.asked, tooMany.asked]).toEqual([1, 1]);
      },
    );

    it("is no reason to tell of when the total stated is too low", async () => {
      const [pays, reserve] = [utxo(ada(9)), utxo(ada(6))];
      const { error, asked } = await paid(
        [
          locked(2, HEAVY),
          pay(3),
          collateralReturn({ address: wallet, totalCollateral: ada(0.3) }),
        ],
        [pays, reserve],
        {
          canSelect: (u, use) =>
            (keyOf(u) === keyOf(pays)) === (use === "payment") &&
            (use === "payment" || "last"),
        },
        () => Promise.reject(new Error("the user declined")),
      );
      expect(asked).toBe(1);
      expect((error as Error).message).toMatch(
        /^collateralReturn: the total collateral 300000 is below /,
      );
    });

    it("hides neither an abort nor what the application throws then", async () => {
      const own = [utxo(ada(30)), ...many(16)];
      const run = (options: Options, getCollateral: () => Promise<Utxo[]>) =>
        paid(
          [locked(2, HEAVY), pay(15)],
          own,
          {
            collateralSelection: large,
            coinSelection: ({ candidates }) => candidates,
            ...last(own.slice(1), own.slice(1)),
            ...options,
          },
          getCollateral,
          680,
        );
      const controller = new AbortController();
      const aborted = await run({ signal: controller.signal }, async () => {
        controller.abort();
        return [five];
      });
      expect(code(aborted)).toBe("ABORTED");
      const refuses: SelectCollateral = (context) => {
        if (keysOf(context.candidates).includes(keyOf(five)))
          throw new Error("not this one");
        return large(context);
      };
      const thrown = await run({ collateralSelection: refuses }, gives);
      expect((thrown.error as Error).message).toBe("not this one");
    });
  });

  it("starts anew once for each of them, and not for collateral that is not put up", async () => {
    const own = [
      ...Array.from({ length: 40 }, () => utxo(ada(1.5))),
      utxo(ada(100)),
    ];
    const starts: number[] = [];
    const made = await paid(
      [pay(50), needed(5)],
      own,
      {
        ...last(own.slice(40)),
        coinSelection: ({ candidates, selected }) => {
          if (selected.length === 0) starts.push(candidates.length);
          return candidates;
        },
      },
      null,
      1500,
    );
    expect(TxBuildError.is(made.error, "TX_TOO_LARGE")).toBe(true);
    // Without any, with the withdrawal, and both again with the UTxO to take last
    expect(starts).toEqual([40, 40, 41, 41]);
  });

  it("is no hindrance to random transactions", async () => {
    // Mulberry32: the same transactions in every run
    let state = 12;
    const random = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const chance = (p: number) => random() < p;
    const pick = <T>(list: readonly T[]) =>
      list[Math.floor(random() * list.length)]!;
    const rules: Options["collateralSelection"][] = [
      undefined,
      apart,
      largest,
      ({ candidates, inputs }) => candidates.filter((u) => !inputs.includes(u)),
    ];
    const changes: Options["changeSelection"][] = [
      undefined,
      undefined,
      half,
      () => ({ rest: { address: recipient } }),
      () => ({ create: [{ value: { lovelace: ada(3) } }] }),
    ];
    const counts = { made: 0, refused: 0 };
    for (let i = 0; i < 120; i++) {
      const own = Array.from({ length: 1 + Math.floor(random() * 7) }, () =>
        utxo(ada(pick([1.3, 2, 3, 5, 5, 8, 12, 20])), {
          ...(chance(0.2) && { [token]: 2n }),
        }),
      );
      const parts = [
        locked(pick([2, 6, 12, 30]), pick([undefined, HEAVY])),
        pay(pick([2, 4, 7, 10, 15, 22, 30, 41])),
        ...(chance(0.4) ? [spend.pubKey({ utxo: own[0]! })] : []),
      ];
      const rewards = Array.from({ length: Math.floor(random() * 3) }, (_, n) =>
        needed(pick([0.5, 2, 5, 9, 25]), 5 + n),
      );
      const reserve = keysOf(own.filter(() => chance(0.35)));
      const spare = keysOf(own.filter(() => chance(0.35)));
      const gives = pick([[], [], [utxo(ada(5))]]);
      const maxTxSize = pick([params.maxTxSize, 700, 900]);
      const options: Options = {
        collateralSelection: pick(rules),
        changeSelection: pick(changes),
        ...(chance(0.15) && { fee: pick([210_000n, 400_000n, 1_700_000n]) }),
        ...(chance(0.3) && { coinSelection: ({ candidates }) => candidates }),
      };
      const run = (
        withRewards: boolean,
        reserved: false | "last",
        spared: false | "last",
      ) =>
        paid(
          [...parts, ...(withRewards ? rewards : [])],
          own,
          {
            ...options,
            canSelect: (u, use) =>
              use === "payment"
                ? !reserve.includes(keyOf(u)) || reserved
                : !spare.includes(keyOf(u)) || spared,
          },
          async () => gives,
          maxTxSize,
        );
      const all = await run(true, "last", "last");
      counts[all.built ? "made" : "refused"] += 1;
      if (all.built) continue;
      expect(all.error).toBeInstanceOf(TxBuildError);
      const without = [
        await run(false, "last", "last"),
        await run(true, false, "last"),
        await run(true, "last", false),
        await run(false, false, false),
      ];
      expect([i, ...without.map(({ built }) => built === undefined)]).toEqual([
        i,
        true,
        true,
        true,
        true,
      ]);
    }
    expect(Math.min(counts.made, counts.refused)).toBeGreaterThan(40);
  });
});
