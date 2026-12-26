import { mConStr0 } from "@meshsdk/common";
import { Address } from "@meshsdk/core-cst";

import type {
  BuildOptions,
  PartsInput,
  SelectCollateral,
  Utxo,
} from "../../../src/tx-builder";
import {
  memoryPlanStore,
  metadata,
  mint,
  output,
  spend,
  withdrawal,
} from "../../../src/tx-builder";
import { alwaysSucceedCbor, alwaysSucceedHash } from "../../test-util";
import { asCbor } from "../utxo-util";
import { coins, consolidationsOf, fragmented, keyOf } from "./consolidate-util";
import { swallowing } from "./plan-emulator-util";
import {
  ADA,
  alice,
  bob,
  carol,
  paidTo,
  payTo,
  stepSetup,
  VALIDATORS,
} from "./run-util";

// Collateral chosen by the caller and withdrawals taken only when needed, on TxEmulator: in one
// build and through the steps of a plan.

const script = { code: alwaysSucceedCbor, version: "V3" as const };
const REWARDS = 7n * ADA;

const minting = (quantity = 1n) =>
  mint.plutus({
    script,
    assets: { "746f6b656e": quantity },
    redeemer: { data: mConStr0([]) },
  });
const unit = `${alwaysSucceedHash}746f6b656e`;

/** A UTxO that is no input */
const apart: SelectCollateral = ({ candidates, inputs }) =>
  candidates.filter((utxo) => !inputs.includes(utxo)).slice(0, 1);

describe.each(VALIDATORS)("selection on TxEmulator (%s)", (v) => {
  /** A wallet with these funds, and rewards in its account */
  const setup = async (
    funds: bigint[],
    options: Parameters<typeof stepSetup>[1] = {},
  ) => {
    const context = await stepSetup(v, { ...options, funds });
    const rewardAddress = (await context.wallet.getRewardAddresses())[0]!;
    context.emulator.setAccount({
      rewardAddress,
      rewards: REWARDS.toString(),
      drep: "alwaysAbstain",
    });
    const rewards = () =>
      withdrawal.pubKey({ rewardAddress, amount: "all", when: "needed" });
    const left = async () =>
      (await context.emulator.fetchAccountInfo(rewardAddress)).rewards;
    return { ...context, rewardAddress, rewards, left };
  };

  it("pays with one UTxO, puts up another, and withdraws rewards only when they are needed", async () => {
    const { emulator, builder, wallet, rewardAddress, rewards, left } =
      await setup([9n * ADA, 9n * ADA]);
    const parts = (lovelace: bigint) => [
      minting(),
      payTo(alice, lovelace),
      rewards(),
    ];
    const options = { payer: wallet, collateralSelection: apart };

    const small = await builder.build(parts(3n * ADA), options);
    expect(small.prototype.body.withdrawals).toBeUndefined();

    const built = await builder.build(parts(13n * ADA), options);
    expect(built.prototype.body.withdrawals).toEqual({
      [rewardAddress]: REWARDS.toString(),
    });
    expect(built.selectedInputs).toHaveLength(1);
    expect(built.collateral!.inputs).toHaveLength(1);
    expect(built.collateral!.inputs.map(keyOf)).not.toEqual(
      built.selectedInputs.map(keyOf),
    );
    await built.sign();
    await built.submit();
    expect(paidTo(emulator, alice)).toEqual([13n * ADA]);
    expect(await left()).toBe("0");
  });

  it("the steps of a plan withdraw them once, and each puts up what it does not spend", async () => {
    const { emulator, builder, wallet, rewards, left } = await setup([
      9n * ADA,
      9n * ADA,
      5n * ADA,
    ]);
    const plan = await builder.plan(
      {
        a: [minting(), payTo(alice, 12n * ADA), rewards()],
        b: [minting(2n), payTo(bob, 9n * ADA), rewards()],
        c: { parts: [minting(3n), rewards()], collateralSelection: null },
      },
      { payer: wallet, collateralSelection: apart },
    );
    const withdrawn = plan.steps.map(
      (step) => Object.values(step.prototype.body.withdrawals ?? {}).length,
    );
    expect(withdrawn.reduce((n, count) => n + count, 0)).toBe(1);
    for (const name of ["a", "b"]) {
      const { inputs, collateral } = plan.step(name);
      const spent = new Set(inputs.map(keyOf));
      expect(collateral!.inputs.length).toBeGreaterThan(0);
      expect(collateral!.inputs.filter((u) => spent.has(keyOf(u)))).toEqual([]);
    }
    await plan.run();
    expect(plan.status).toBe("final");
    expect(await left()).toBe("0");
    expect(paidTo(emulator, bob)).toEqual([9n * ADA]);
    expect(
      emulator
        .utxos({ address: (await wallet.getChangeAddress())! })
        .flatMap((u) => u.output.amount)
        .filter((a) => a.unit === unit)
        .reduce((n, a) => n + BigInt(a.quantity), 0n),
    ).toBe(6n);
  });

  it("a step leaves them to one given built after it, which withdraws them", async () => {
    const { emulator, builder, wallet, rewards, left } = await setup([
      9n * ADA,
      9n * ADA,
    ]);
    const [first, second] = (await builder.readPayer(wallet)).utxos;
    const changeAddress = (await wallet.getChangeAddress())!;
    const harvest = await builder.build(
      [payTo(bob, 12n * ADA), spend.pubKey({ utxo: second! }), rewards()],
      { payer: { changeAddress, utxos: [] } },
    );
    expect(harvest.prototype.body.withdrawals).toBeDefined();
    const payer = { changeAddress, utxos: [first!] };
    const plan = await builder.plan(
      { a: [payTo(alice, 3n * ADA), rewards()], harvest },
      { payer },
    );
    expect(plan.step("a").prototype.body.withdrawals).toBeUndefined();
    await plan.run({ signers: wallet });
    expect(plan.status).toBe("final");
    expect(await left()).toBe("0");
    expect(paidTo(emulator, bob)).toEqual([12n * ADA]);
    // What it is short of without them is said when the plan is made, not when half of it is sent
    await expect(
      builder.plan(
        { a: [payTo(alice, 12n * ADA), rewards()], harvest },
        { payer },
      ),
    ).rejects.toMatchObject({
      code: "INSUFFICIENT_FUNDS",
      details: { unit: "lovelace" },
    });
  });

  it("a step that cannot be paid with them either names what is missing", async () => {
    const { builder, wallet, rewards } = await setup([9n * ADA]);
    await expect(
      builder.plan(
        {
          a: [payTo(alice, 10n * ADA), rewards()],
          b: [payTo(bob, 8n * ADA), rewards()],
        },
        { payer: wallet },
      ),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_FUNDS" });
  });

  it("a plan is recorded with the mark and without the rule, and goes on after a restart", async () => {
    const store = memoryPlanStore();
    const { builder, wallet, rewards, left } = await setup([9n * ADA], {
      builder: { store },
    });
    const steps = () => ({
      a: [payTo(alice, 3n * ADA), rewards()],
      b: [payTo(bob, 9n * ADA), rewards()],
    });
    const plan = await builder.plan(steps(), {
      id: "rewards",
      payer: wallet,
      collateralSelection: apart,
    });
    const json = JSON.stringify(plan);
    expect(json).toContain('"when":"needed"');
    expect(json).not.toContain("collateralSelection");
    // The same call again is the same plan
    const again = await builder.plan(steps(), { id: "rewards", payer: wallet });
    expect(again.steps.map((step) => step.txHash)).toEqual(
      plan.steps.map((step) => step.txHash),
    );
    const resumed = await builder.resume("rewards", { payer: wallet });
    await resumed.add({ c: [payTo(carol, 1n * ADA), rewards()] });
    await resumed.run();
    expect(resumed.status).toBe("final");
    expect(
      resumed.steps.map(
        (step) => Object.keys(step.prototype.body.withdrawals ?? {}).length,
      ),
    ).toEqual([0, 1, 0]);
    expect(await left()).toBe("0");
  });

  it("a step added takes a rule of its own, and one given to replan serves the new steps", async () => {
    const { builder, wallet } = await setup([20n * ADA, 6n * ADA, 5n * ADA]);
    const smallest: SelectCollateral = ({ candidates }) =>
      [...candidates]
        .sort((a, b) => (a.value.lovelace < b.value.lovelace ? -1 : 1))
        .slice(0, 1);
    const largest: SelectCollateral = ({ candidates }) =>
      [...candidates]
        .sort((a, b) => (a.value.lovelace < b.value.lovelace ? 1 : -1))
        .slice(0, 1);
    const putUp = (step: { collateral?: { inputs: readonly Utxo[] } }) =>
      step.collateral!.inputs.map((u) => u.value.lovelace);
    const plan = await builder.plan(
      { a: [minting(), payTo(alice, 3n * ADA)] },
      { payer: wallet, collateralSelection: largest },
    );
    expect(putUp(plan.step("a"))).toEqual([20n * ADA]);
    await plan.add({
      b: {
        parts: [minting(), payTo(bob, 3n * ADA)],
        collateralSelection: smallest,
      },
    });
    expect(putUp(plan.step("b"))).toEqual([5n * ADA]);
    await expect(
      plan.add({
        c: { parts: minting(), collateralSelection: "largest" as never },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_OPTION",
      details: { option: "collateralSelection" },
    });

    // Sent and seen by nobody, then replaced
    await plan.run({ submitter: swallowing(), waitFor: "sent" });
    const next = await plan.replan({
      id: "again",
      collateralSelection: smallest,
    });
    expect(putUp(next.step("a"))).toEqual([5n * ADA]);
  });

  describe("a step whose inputs are too many", () => {
    const [reserve, spare] = [500n * ADA, 5n * ADA];
    const holdsTokens = ({ value }: Utxo) => Object.keys(value).length > 1;
    const spareApart: SelectCollateral = ({ candidates, inputs }) =>
      candidates
        .filter((utxo) => !inputs.includes(utxo))
        .filter((utxo) => utxo.value.lovelace >= spare)
        .slice(0, 1);
    // What it is, what the wallet holds beside its small UTxOs, whether rewards are there when
    // needed, and how many times the wallet, which has none, is asked for collateral
    const rows: [
      string,
      Record<string, bigint>,
      Omit<BuildOptions, "payer">,
      boolean,
      number,
    ][] = [
      [
        "leaves nothing to put up with the UTxO to take last in their place",
        { lovelace: reserve },
        {
          canSelect: ({ value }, use) =>
            use === "collateral" || value.lovelace !== reserve || "last",
          collateralSelection: spareApart,
        },
        false,
        1,
      ],
      [
        "fits only with the one UTxO to put up among its inputs",
        { lovelace: 100n * ADA },
        { collateralSelection: spareApart },
        false,
        1,
      ],
      [
        "has a UTxO to take last alone for collateral",
        { lovelace: spare },
        {
          canSelect: ({ value }, use) =>
            use === "payment" || (value.lovelace === spare && "last"),
        },
        false,
        0,
      ],
      [
        "has one alone whose tokens leave no room for any input",
        {
          lovelace: 50n * ADA,
          ...Object.fromEntries(
            Array.from({ length: 110 }, (_, n) => [
              "ab".repeat(28) + n.toString(16).padStart(64, "0"),
              1n,
            ]),
          ),
        },
        {
          canSelect: (utxo, use) =>
            holdsTokens(utxo)
              ? use === "collateral" && "last"
              : use === "payment" || utxo.value.lovelace > spare,
        },
        false,
        0,
      ],
      [
        "is refused for the fee given with a withdrawal that is not needed",
        { lovelace: spare },
        { fee: 350_000n },
        true,
        0,
      ],
    ];

    it.each(rows)(
      "is served by a consolidation when it %s",
      async (_, more, options, rewarded, asks) => {
        const { emulator, builder, wallet, address } = await fragmented(
          v,
          [...coins(150, 2n * ADA), more],
          { maxTxSize: 4096, plutus: true },
        );
        const { utxos } = await builder.readPayer(wallet);
        let asked = 0;
        const parts = [
          // Its units stated, the first round chooses collateral
          mint.plutus({
            script,
            assets: { "746f6b656e": 1n },
            redeemer: {
              data: mConStr0([]),
              exUnits: { mem: 1_000_000, steps: 500_000_000 },
            },
          }),
          payTo(alice, 250n * ADA),
        ];
        const rewardAddress = (await wallet.getRewardAddresses())[0]!;
        const reward = withdrawal.pubKey({
          rewardAddress,
          amount: 100n * ADA,
          when: "needed",
        });
        const plan = await builder.plan(
          {
            pay: {
              parts: [...parts, ...(rewarded ? [reward] : [])],
              ...options,
            },
          },
          {
            payer: {
              getNetworkId: async () => 0,
              getChangeAddress: async () =>
                Address.fromString(address)!.toBytes().toString(),
              getUtxos: async () => utxos.map(asCbor),
              signTx: async () => "",
              getCollateral: async () => {
                asked += 1;
                return [];
              },
            },
          },
        );
        expect(asked).toBe(asks);
        expect(consolidationsOf(plan).length).toBeGreaterThan(0);
        await plan.run({ signers: wallet });
        expect(plan.status).toBe("final");
        expect(paidTo(emulator, alice)).toEqual([250n * ADA]);
      },
    );

    const wanted = `${"cd".repeat(28)}aa`;
    const others = (count: number, from: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, n) => [
          "ab".repeat(28) + (from + n).toString(16).padStart(64, "0"),
          1n,
        ]),
      );
    /** The units of a mint, to state what it costs */
    const mintAt = (mem: number, steps: number) =>
      mint.plutus({
        script,
        assets: { "746f6b656e": 1n },
        redeemer: { data: mConStr0([]), exUnits: { mem, steps } },
      });
    // What the inputs in place of the UTxO kept for collateral would be, what the wallet holds, how
    // large a transaction may be, the step and which UTxOs it may select
    const keptRows: [
      string,
      Record<string, bigint>[],
      number,
      PartsInput,
      NonNullable<BuildOptions["canSelect"]>,
    ][] = [
      [
        "hold tokens that do not fit",
        [
          { lovelace: 100n * ADA, [wanted]: 9n },
          { lovelace: 150n * ADA, [wanted]: 1n, ...others(40, 0) },
          { lovelace: 20n * ADA, ...others(20, 100) },
          ...coins(60, 2n * ADA),
        ],
        4096,
        [
          mintAt(200_000, 100_000_000),
          output({
            address: alice,
            value: { lovelace: 144n * ADA, [wanted]: 1n },
          }),
          metadata({
            metadataLabel: 674,
            value: Array.from({ length: 34 }, () => "m".repeat(64)),
          }),
        ],
        ({ value }, use) => {
          if (use === "payment") return true;
          if (value.lovelace < spare) return false;
          return Object.keys(value).length > 10 ? "last" : true;
        },
      ],
      [
        "are what is to be put up",
        [
          { lovelace: 6n * ADA },
          { lovelace: 4n * ADA, ...others(5, 0) },
          { lovelace: (5n * ADA) / 2n },
          ...coins(90, 2n * ADA),
        ],
        4080,
        [mintAt(13_500_000, 9_500_000_000), payTo(alice, 182n * ADA)],
        ({ value }, use) => {
          if (value.lovelace === 2n * ADA) return use === "payment";
          return use === "payment" || value.lovelace < spare ? "last" : true;
        },
      ],
    ];

    it.each(keptRows)(
      "is consolidated as it is when the inputs in place of its collateral %s",
      async (_, values, maxTxSize, parts, canSelect) => {
        const { builder, wallet } = await fragmented(v, values, {
          maxTxSize,
          plutus: true,
        });
        const { utxos, changeAddress } = await builder.readPayer(wallet);
        const plan = await builder.plan(
          { pay: { parts, canSelect, collateralSelection: apart } },
          { payer: { changeAddress, utxos } },
        );
        expect(consolidationsOf(plan)).toHaveLength(1);
        await plan.run({ signers: wallet });
        expect(plan.status).toBe("final");
      },
    );
  });
});
