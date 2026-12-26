import { mConStr0 } from "@meshsdk/common";

import type { BuildEvent, SelectChange, Utxo } from "../../../src/tx-builder";
import {
  memoryPlanStore,
  output,
  referenceInput,
  spend,
  toUtxo,
  TxBuildError,
} from "../../../src/tx-builder";
import { alwaysSucceedCbor } from "../../test-util";
import {
  coins,
  consolidationsOf,
  fragmented,
  keyOf,
  pay,
} from "./consolidate-util";
import { advance, caught, FAST, swallowing } from "./plan-emulator-util";
import {
  ADA,
  alice,
  bob,
  paidTo,
  payTo,
  stepSetup,
  VALIDATORS,
} from "./run-util";

// Change divided by the caller, outputs marked `change: true` and UTxOs to take last, on
// TxEmulator: in one build and through the steps of a plan.

const script = { code: alwaysSucceedCbor, version: "V3" as const };
const LONG = 60_000;

/** One plain output of 5 ada, when the change allows */
const reserveOf = () => ({
  create: [{ value: { lovelace: 5n * ADA }, label: "reserve", optional: true }],
});
const reserve: SelectChange = reserveOf;

/** The output of a script that pays the fee itself, its datum the lovelace it keeps */
const kept = (address: string, label = "state") =>
  output({
    address,
    value: {},
    change: true,
    label,
    datum: ({ value }) => ({
      type: "inline",
      data: mConStr0([value.lovelace]),
    }),
  });

describe.each(VALIDATORS)("change on TxEmulator (%s)", (v) => {
  it("a script pays its own fee: the ledger takes the output that keeps the rest, its datum true", async () => {
    const { emulator, builder, wallet } = await stepSetup(v);
    const address = builder.scriptAddress(script);
    const locked = emulator.fund(address, { lovelace: 50n * ADA });
    const built = await builder.build(
      [
        spend.plutus({
          utxo: locked,
          script,
          redeemer: { data: mConStr0([]) },
        }),
        kept(address),
        payTo(alice, 10n * ADA),
      ],
      { payer: wallet },
    );
    expect(built.selectedInputs).toEqual([]);
    expect(built.change).toEqual([]);
    const result = await emulator.submit(await wallet.signTx(built.tx));
    expect(result.accepted ? [] : result.errors).toEqual([]);
    const lovelace = 40n * ADA - built.fee;
    expect(paidTo(emulator, address)).toEqual([lovelace]);
    expect(built.outputs[0]!.datum).toEqual({
      type: "inline",
      data: expect.anything() as never,
    });
    const again = await builder.build(
      output({
        address,
        value: { lovelace },
        datum: { type: "inline", data: mConStr0([lovelace]) },
      }),
      { payer: wallet },
    );
    expect(built.outputs[0]!.datum).toEqual(again.outputs[0]!.datum);
  });

  it("the steps of a plan divide their change, and stand on it", async () => {
    const { emulator, builder, wallet, address } = await stepSetup(v);
    const plan = await builder.plan(
      { a: payTo(alice, 10n * ADA), b: payTo(bob, 20n * ADA) },
      { payer: wallet, changeSelection: reserve },
    );
    for (const step of plan.steps)
      expect(step.change.map((o) => o.label)).toEqual(["reserve", undefined]);
    expect(plan.step("b").standsOn).toEqual(["a"]);
    // On the rest of the change, not on what the step before set apart
    expect(plan.step("b").inputs.map(keyOf)).toEqual([
      keyOf(plan.step("a").change[1]!),
    ]);
    await plan.run();
    expect(plan.status).toBe("final");
    expect(
      paidTo(emulator, address).filter((n) => n === 5n * ADA),
    ).toHaveLength(2);
    // A step's own strategy comes before the plan's, null for the built-in rule
    const own = await builder.plan(
      {
        a: payTo(alice, 10n * ADA),
        b: { parts: payTo(bob, 20n * ADA), changeSelection: null },
      },
      { payer: wallet, changeSelection: reserve },
    );
    expect(own.step("a").change).toHaveLength(2);
    expect(own.step("b").change).toHaveLength(1);
  });

  it("a step that sends everything away does not divide its change", async () => {
    const { emulator, builder, wallet, address } = await stepSetup(v);
    const plan = await builder.plan(
      { a: payTo(alice, 10n * ADA), b: { parts: [], sendAllTo: bob } },
      { payer: wallet, changeSelection: reserve },
    );
    expect(plan.step("a").change).toHaveLength(2);
    await plan.run();
    expect(plan.status).toBe("final");
    expect(paidTo(emulator, address)).toEqual([]);
    expect(paidTo(emulator, bob)).toHaveLength(1);
  });

  it("a replan divides the change as it is told", async () => {
    const { emulator, builder, wallet } = await stepSetup(v);
    const lost = await builder.plan(
      { pay: payTo(bob, 12n * ADA) },
      { id: "order", payer: wallet },
    );
    await caught(lost.run({ submitter: swallowing(), timeoutMs: 200 }));
    advance(emulator, 1);
    const next = await lost.replan({ id: "order:2", changeSelection: reserve });
    expect(next.step("pay").change.map((o) => o.label)).toEqual([
      "reserve",
      undefined,
    ]);
  });

  it("a step leaves alone the reference script the step before it set apart", async () => {
    const { emulator, builder, wallet } = await stepSetup(v);
    const deploying = (count: number) => ({
      parts: payTo(alice, 10n * ADA),
      changeSelection: () => ({
        create: Array.from({ length: count }, (_, i) => ({
          // More than the rest of the change holds
          value: { lovelace: i === 0 ? 900n * ADA : 2n * ADA },
          scriptRef: script,
          label: i === 0 ? "validator" : `copy ${i}`,
        })),
      }),
    });
    const reading = (index: number) =>
      referenceInput({ utxo: { step: "deploy", output: index } });
    const plan = await builder.plan(
      {
        deploy: deploying(1),
        one: [reading(1), payTo(bob, 20n * ADA)],
        two: [
          referenceInput({ utxo: { step: "deploy", output: "validator" } }),
          payTo(bob, 21n * ADA),
        ],
      },
      { payer: wallet },
    );
    const [validator, rest] = plan.step("deploy").change;
    expect(validator!.label).toBe("validator");
    expect(plan.step("one").inputs.map(keyOf)).toEqual([keyOf(rest!)]);
    for (const name of ["one", "two"])
      expect(plan.step(name).referenceInputs.map(keyOf)).toEqual([
        keyOf(validator!),
      ]);
    await plan.run();
    expect(plan.status).toBe("final");
    expect(paidTo(emulator, bob)).toEqual([20n * ADA, 21n * ADA]);
  });

  it("a step that reads the only change of the step before it is paid from another UTxO", async () => {
    const { builder, wallet } = await stepSetup(v, {
      funds: [100n * ADA, 50n * ADA],
    });
    const plan = await builder.plan(
      {
        a: payTo(alice, 10n * ADA),
        b: [
          referenceInput({ utxo: { step: "a", output: 1 } }),
          payTo(bob, 20n * ADA),
        ],
      },
      { payer: wallet },
    );
    const [a, b] = plan.steps;
    expect(a!.change).toHaveLength(1);
    expect(b!.standsOn).toEqual(["a"]);
    expect(b!.referenceInputs.map(keyOf)).toEqual([keyOf(a!.change[0]!)]);
    expect(b!.inputs).toHaveLength(1);
    expect(b!.inputs.map(keyOf)).not.toEqual([keyOf(a!.change[0]!)]);
    await plan.run();
    expect(plan.status).toBe("final");
  });

  it("a step takes its change into a marked output of the payer, which the next step spends", async () => {
    const { builder, wallet, address } = await stepSetup(v);
    const back = () =>
      output({ address, value: {}, change: true, label: "back" });
    const plan = await builder.plan(
      {
        a: [back(), payTo(alice, 10n * ADA)],
        b: [payTo(bob, 20n * ADA), back()],
      },
      { payer: wallet },
    );
    expect(plan.step("a").outputs.map((o) => o.label)).toEqual([
      "back",
      undefined,
    ]);
    expect(plan.step("b").inputs.map(keyOf)).toEqual([
      keyOf(plan.step("a").outputs[0]!),
    ]);
    await plan.run();
    expect(plan.status).toBe("final");
  });

  it("a script's state goes through the steps of a plan, each paid from it", async () => {
    const { emulator, builder, wallet } = await stepSetup(v);
    const address = builder.scriptAddress(script);
    const locked = emulator.fund(address, { lovelace: 50n * ADA });
    const redeemer = { data: mConStr0([]) };
    const plan = await builder.plan(
      {
        a: [
          spend.plutus({ utxo: locked, script, redeemer }),
          kept(address),
          payTo(alice, 10n * ADA),
        ],
        b: [
          spend.plutus({
            utxo: { step: "a", output: "state" },
            script,
            redeemer,
          }),
          kept(address),
          payTo(bob, 10n * ADA),
        ],
      },
      { payer: wallet },
    );
    await plan.run();
    expect(plan.status).toBe("final");
    const fees = plan.step("a").fee + plan.step("b").fee;
    expect(paidTo(emulator, address)).toEqual([30n * ADA - fees]);
    // The payer put up collateral and paid nothing
    expect(paidTo(emulator, (await wallet.getChangeAddress())!)).toEqual([
      1000n * ADA,
    ]);
  });

  it("a step never sends the change of the payer's step before to a marked output of another", async () => {
    const { emulator, builder, wallet } = await stepSetup(v);
    const other = emulator.fund(bob, { lovelace: 30n * ADA });
    const address = builder.scriptAddress(script);
    const locked = emulator.fund(address, { lovelace: 50n * ADA });
    const error = await caught(
      builder.plan(
        {
          a: payTo(alice, 10n * ADA),
          b: [
            spend.plutus({
              utxo: locked,
              script,
              redeemer: { data: mConStr0([]) },
            }),
            output({ address, value: {}, change: true }),
          ],
        },
        { payer: wallet },
      ),
    );
    expect(TxBuildError.is(error, "INVALID_OPTION")).toBe(true);
    expect(error.details.option).toBe("steps");
    expect(error.message).toContain("change: true is at another address");
    // Nor by the rest of a changeSelection
    const rest = await caught(
      builder.plan(
        {
          a: payTo(alice, 10n * ADA),
          b: {
            parts: payTo(alice, 10n * ADA),
            changeSelection: () => ({ rest: { address: bob } }),
          },
        },
        { payer: wallet },
      ),
    );
    expect(TxBuildError.is(rest, "INVALID_SELECTION")).toBe(true);
    expect(rest.details.reason).toBe("payerFunds");
    expect(other).toBeDefined();
  });

  it(
    "consolidation steps ask no strategy of the builder, and leave the UTxOs to take last",
    async () => {
      const { emulator, builderFor, wallet, address } = await fragmented(
        v,
        coins(120, 3n * ADA),
        { maxTxSize: 2048 },
      );
      const held = emulator.fund(address, { lovelace: 40n * ADA }).input;
      let asked = 0;
      const builder = builderFor({
        changeSelection: () => {
          asked++;
          return {
            create: [{ value: { lovelace: 5n * ADA }, label: "reserve" }],
          };
        },
        planDefaults: FAST,
      });
      const plan = await builder.plan(pay({ lovelace: 200n * ADA }), {
        payer: wallet,
        canSelect: (u: Utxo) => (keyOf(u) === keyOf(held) ? "last" : true),
      });
      const extra = consolidationsOf(plan);
      expect(extra.length).toBeGreaterThan(0);
      expect(asked).toBeGreaterThan(0);
      for (const step of extra) {
        expect(step.outputs.map((o) => o.label)).not.toContain("reserve");
        expect(step.inputs.map(keyOf)).not.toContain(keyOf(held));
      }
      expect(plan.step("main").inputs.map(keyOf)).not.toContain(keyOf(held));
      expect(plan.step("main").outputs.map((o) => o.label)).toContain(
        "reserve",
      );
      await plan.run();
      expect(plan.status).toBe("final");
    },
    LONG,
  );

  it("a step stands on the change it may take before one to take last", async () => {
    const { builder, wallet } = await stepSetup(v);
    const five = (u: Utxo) => u.value.lovelace === 5n * ADA;
    const plan = await builder.plan(
      { a: payTo(alice, 10n * ADA), b: payTo(bob, 20n * ADA) },
      {
        payer: wallet,
        changeSelection: ({ unspent }) =>
          unspent.some(five) ? {} : reserveOf(),
        canSelect: (u, use) => (use === "payment" && five(u) ? "last" : true),
      },
    );
    const [kept5, rest] = plan.step("a").change;
    expect(five(kept5!)).toBe(true);
    expect(plan.step("b").inputs.map(keyOf)).toEqual([keyOf(rest!)]);
    expect(plan.step("b").change).toHaveLength(1);
  });

  it("a step stands on the change without a reference script, though that one holds more lovelace", async () => {
    const { builder, wallet } = await stepSetup(v);
    const plan = await builder.plan(
      {
        deploy: {
          parts: payTo(alice, 10n * ADA),
          changeSelection: () => ({
            create: [
              {
                value: { lovelace: 900n * ADA },
                scriptRef: script,
                label: "validator",
              },
            ],
          }),
        },
        one: payTo(bob, 20n * ADA),
        two: [
          referenceInput({ utxo: { step: "deploy", output: "validator" } }),
          payTo(bob, 21n * ADA),
        ],
      },
      { payer: wallet },
    );
    const [validator, rest] = plan.step("deploy").change;
    expect(plan.step("one").inputs.map(keyOf)).toEqual([keyOf(rest!)]);
    expect(plan.step("two").referenceInputs.map(keyOf)).toEqual([
      keyOf(validator!),
    ]);
    await plan.run();
    expect(plan.status).toBe("final");
  });

  it("a step stands on change to take last when there is no other, whatever that holds", async () => {
    const { builder, wallet } = await stepSetup(v);
    const steps = { a: payTo(alice, 10n * ADA), b: payTo(bob, 20n * ADA) };
    const held = (u: Utxo) => u.value.lovelace === 900n * ADA;
    const plan = await builder.plan(steps, {
      payer: wallet,
      changeSelection: ({ change }) =>
        change.lovelace > 950n * ADA
          ? { create: [{ value: { lovelace: 900n * ADA } }] }
          : {},
      canSelect: (u, use) => (use === "payment" && held(u) ? "last" : true),
    });
    const [reserved, rest] = plan.step("a").change;
    expect(held(reserved!)).toBe(true);
    expect(plan.step("b").inputs.map(keyOf)).toEqual([keyOf(rest!)]);

    const last = await stepSetup(v);
    const all = await last.builder.plan(steps, {
      payer: last.wallet,
      canSelect: () => "last",
    });
    expect(all.step("b").inputs.map(keyOf)).toEqual(
      all.step("a").change.map(keyOf),
    );
    await all.run();
    expect(all.status).toBe("final");
  });

  it("a replan never sends the UTxO that keeps a step from being paid twice to another address", async () => {
    // The first plan's step was sent and may still land: the one in its place spends its input
    const replaced = async (changeSelection?: SelectChange) => {
      const s = await stepSetup(v, {
        funds: [1000n * ADA, 20n * ADA],
        ...(changeSelection && { builder: { changeSelection } }),
      });
      const old = await s.builder.plan(
        { pay: payTo(bob, 12n * ADA) },
        { id: "order", payer: s.wallet },
      );
      await caught(old.run({ submitter: swallowing(), timeoutMs: 200 }));
      advance(s.emulator, 1);
      return { ...s, old };
    };
    const marked = await replaced();
    const treasury = marked.builder.scriptAddress(script);
    const locked = marked.emulator.fund(treasury, { lovelace: 50n * ADA });
    const parts = [
      spend.plutus({ utxo: locked, script, redeemer: { data: mConStr0([]) } }),
      payTo(bob, 12n * ADA),
    ];
    const refused = await caught(
      marked.old.replan({
        id: "order:2",
        steps: {
          pay: [
            ...parts,
            output({ address: treasury, value: {}, change: true }),
          ],
        },
      }),
    );
    expect(TxBuildError.is(refused, "INVALID_OPTION")).toBe(true);
    expect(refused.message).toContain("would take a UTxO of the payer");
    const [guard] = marked.old.step("pay").inputs;
    expect(refused.message).toContain(keyOf(guard!));
    // The same by a rest
    const away = await caught(
      marked.old.replan({
        id: "order:2",
        steps: {
          pay: {
            parts,
            changeSelection: () => ({ rest: { address: treasury } }),
          },
        },
      }),
    );
    expect(TxBuildError.is(away, "INVALID_SELECTION")).toBe(true);
    expect(away.details.reason).toBe("payerFunds");
    // The one it names, spent by the parts, is the application's word that it may go there
    const named = await marked.old.replan({
      id: "order:2",
      steps: {
        pay: [
          ...parts,
          spend.pubKey({ utxo: guard! }),
          output({ address: treasury, value: {}, change: true }),
        ],
      },
    });
    expect(named.step("pay").inputs.map(keyOf).sort()).toEqual(
      [keyOf(guard!), keyOf(toUtxo(locked))].sort(),
    );
    // Once the old step can no longer land, it asks for no input, as the refusal says
    const waited = await replaced();
    const vault = waited.emulator.fund(treasury, { lovelace: 50n * ADA });
    advance(waited.emulator, 700);
    const events: BuildEvent[] = [];
    const moved = await waited.old.replan({
      id: "order:2",
      trace: (event) => void events.push(event),
      steps: {
        pay: [
          spend.plutus({
            utxo: vault,
            script,
            redeemer: { data: mConStr0([]) },
          }),
          payTo(bob, 12n * ADA),
          output({ address: treasury, value: {}, change: true }),
        ],
      },
    });
    expect(moved.step("pay").inputs.map(keyOf)).toEqual([keyOf(toUtxo(vault))]);
    expect(events).toContainEqual(
      expect.objectContaining({ code: "NO_SHARED_INPUT", step: "pay" }),
    );
    await moved.run();
    expect(moved.status).toBe("final");
    expect(paidTo(waited.emulator, bob)).toEqual([12n * ADA]);
    // Beside an ordinary change the plan is made, and the input is told as the payer's
    const from: string[][] = [];
    const usual = await replaced(({ inputs }) => {
      from.push(inputs.map((input) => input.from));
      return inputs.every((input) => input.from === "part")
        ? { rest: { address: alice } }
        : {};
    });
    from.length = 0;
    const next = await usual.old.replan({ id: "order:2" });
    expect(from.flat()).not.toContain("part");
    await next.run();
    expect(next.status).toBe("final");
    expect(paidTo(usual.emulator, alice)).toEqual([]);
    expect(paidTo(usual.emulator, bob)).toEqual([12n * ADA]);
  });

  it("the record of a plan keeps the mark, and is refused for a datum function", async () => {
    const store = memoryPlanStore();
    const { emulator, builder, wallet, address } = await stepSetup(v, {
      builder: { store },
    });
    const plan = await builder.plan(
      [
        output({ address, value: {}, change: true, label: "back" }),
        payTo(alice, 10n * ADA),
      ],
      { id: "marked", payer: wallet },
    );
    const json = JSON.parse(JSON.stringify(plan.toJSON())) as {
      steps: { given: { parts: { change?: boolean }[] } }[];
    };
    expect(json.steps[0]!.given.parts.map((part) => part.change)).toEqual([
      true,
      undefined,
    ]);
    const resumed = await builder.resume("marked", { payer: wallet });
    expect(resumed!.toJSON()).toStrictEqual(plan.toJSON());
    expect(resumed!.step("main").tx).toBe(plan.step("main").tx);

    const script1 = builder.scriptAddress(script);
    const locked = emulator.fund(script1, { lovelace: 50n * ADA });
    const error = await caught(
      builder.plan(
        [
          spend.plutus({
            utxo: locked,
            script,
            redeemer: { data: mConStr0([]) },
          }),
          kept(script1),
        ],
        { id: "function", payer: wallet },
      ),
    );
    expect(TxBuildError.is(error, "NOT_SERIALIZABLE")).toBe(true);
    expect(error).toMatchObject({ part: "output", label: "state" });
    expect(error.message).toContain("datum is a function");
  });
});
