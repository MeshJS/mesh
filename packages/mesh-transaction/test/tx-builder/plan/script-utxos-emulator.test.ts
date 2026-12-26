import { randomBytes } from "node:crypto";

import type { NativeScript } from "@meshsdk/common";
import type { TxEmulator } from "@meshsdk/tx-emulator";
import { mConStr0 } from "@meshsdk/common";
import {
  Crypto,
  resolveNativeScriptAddress,
  resolveNativeScriptHash,
  resolvePlutusScriptAddress,
  resolvePlutusScriptHash,
  toNativeScript,
} from "@meshsdk/core-cst";

import type {
  PayerSnapshotInput,
  PlanSteps,
  RunOptions,
  SelectInputs,
  SpendPart,
  TxPlan,
  Utxo,
} from "../../../src/tx-builder";
import type { Validator } from "./run-util";
import {
  keySigner,
  memoryPlanStore,
  output,
  referenceInput,
  spend,
  toMeshUtxo,
  toUtxo,
  TxBuildError,
  TxPlanError,
  validity,
} from "../../../src/tx-builder";
import { alwaysSucceedCbor } from "../../test-util";
import { coins, consolidationsOf, fragmented, keyOf } from "./consolidate-util";
import {
  advance,
  caught,
  FAST,
  hashOf,
  swallowing,
} from "./plan-emulator-util";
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

// UTxOs that scripts lock, in a payer's list as the parts that spend them, on TxEmulator with the
// signatures checked: a multisig paying by itself and through a plan, a Plutus treasury beside a
// wallet, a multisig with a time lock.

const SLOT = 100_000_000;
const LONG = 60_000;
const plutusScript = { code: alwaysSucceedCbor, version: "V3" as const };
const treasury = resolvePlutusScriptAddress(plutusScript, 0);
const redeemer = { data: mConStr0([]) };
/** The hash of the same data, as the datum of an output */
const hashOfRedeemer =
  "923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec";

/** Two keys made for the test, and scripts that ask for both of them */
const twoKeys = async () => {
  await Crypto.ready();
  const keys = [randomBytes(32), randomBytes(32)];
  const sigs = keys.map((key) => ({
    type: "sig" as const,
    keyHash: Crypto.Ed25519PrivateKey.fromNormalBytes(key)
      .toPublic()
      .hash()
      .hex() as string,
  }));
  const signers = keys.map((key) => keySigner(key.toString("hex")));
  const both: NativeScript = { type: "all", scripts: sigs };
  /** Both keys, and only from a slot on */
  const later = (slot: number): NativeScript => ({
    type: "all",
    scripts: [...sigs, { type: "after", slot: String(slot) }],
  });
  return { signers, both, later };
};

const addressOf = (script: NativeScript) =>
  resolveNativeScriptAddress(script, 0);

/** A UTxO on the emulator that holds this script for reference, of someone else unless told */
const holderOf = (
  emulator: TxEmulator,
  script: NativeScript,
  { address = bob, lovelace = 30n * ADA } = {},
): Utxo => {
  const holder: Utxo = {
    txHash: randomBytes(32).toString("hex"),
    outputIndex: 0,
    address,
    value: { lovelace },
    script: {
      type: "native",
      cbor: toNativeScript(script).toCbor().toString(),
      hash: resolveNativeScriptHash(script),
    },
  };
  emulator.addUtxos([toMeshUtxo(holder)]);
  return holder;
};

/** The same of a Plutus script */
const plutusHolderOf = (
  emulator: TxEmulator,
  script: { code: string; version: "V1" | "V2" | "V3" },
  address: string,
): Utxo => {
  const hash = resolvePlutusScriptHash(resolvePlutusScriptAddress(script, 0));
  const holder: Utxo = {
    txHash: randomBytes(32).toString("hex"),
    outputIndex: 0,
    address,
    value: { lovelace: 9n * ADA },
    script: { type: "plutus", ...script, hash },
  };
  emulator.addUtxos([toMeshUtxo(holder)]);
  return holder;
};

/** Selects these UTxOs alone */
const only =
  (...chosen: readonly Utxo[]): SelectInputs =>
  ({ candidates }) => {
    const keys = chosen.map(keyOf);
    return candidates.filter((utxo) => keys.includes(keyOf(utxo)));
  };

describe.each(VALIDATORS)("UTxOs that scripts lock on TxEmulator (%s)", (v) => {
  /** An emulator with a vault of two keys that holds these, and the vault as a payer */
  const vaultSetup = async (
    values: readonly Record<string, bigint>[],
    options: Parameters<typeof stepSetup>[1] & {
      script?: (keys: Awaited<ReturnType<typeof twoKeys>>) => NativeScript;
    } = {},
  ) => {
    const { script: scriptOf, ...rest } = options;
    const context = await stepSetup(v, rest);
    const keys = await twoKeys();
    const script = scriptOf ? scriptOf(keys) : keys.both;
    const vault = addressOf(script);
    const held = values.map((value) =>
      toUtxo(context.emulator.fund(vault, value)),
    );
    const payerOf = (utxos: readonly Utxo[]): PayerSnapshotInput => ({
      changeAddress: vault,
      utxos: utxos.map((utxo) => spend.native({ utxo, script })),
    });
    const now = async () =>
      payerOf((await context.builder.readPayer(vault)).utxos);
    return {
      ...context,
      signers: keys.signers,
      script,
      vault,
      held,
      payer: payerOf(held),
      now,
    };
  };

  it("a multisig pays out of what it holds, signed by its keys", async () => {
    const { emulator, builder, payer, signers, vault } = await vaultSetup(
      [4n, 7n, 9n, 30n].map((n) => ({ lovelace: n * ADA })),
    );
    const built = await builder.build(payTo(alice, 8n * ADA), { payer });
    expect(built.inputs).toHaveLength(1);
    expect(built.change.map((u) => u.address)).toEqual([vault]);
    // One key alone does not open it
    await built.sign({ signers: signers[0]! });
    await expect(built.submit()).rejects.toMatchObject({
      code: "REJECTED",
    });
    await built.sign({ signers: signers[1]! });
    await built.submit();
    expect(paidTo(emulator, alice)).toEqual([8n * ADA]);
    // It paid the fee out of its own
    expect(paidTo(emulator, vault).reduce((n, coin) => n + coin, 0n)).toBe(
      42n * ADA - built.fee,
    );
  });

  it("a treasury of a Plutus script pays beside a wallet, which puts up the collateral", async () => {
    const { emulator, builder, wallet, address } = await stepSetup(v, {
      funds: [3n * ADA, 5n * ADA],
    });
    const held = [4n, 7n, 30n].map((n) =>
      toUtxo(emulator.fund(treasury, { lovelace: n * ADA })),
    );
    const own = await builder.readPayer(wallet);
    const payer = {
      changeAddress: own.changeAddress,
      utxos: [
        ...own.utxos,
        ...held.map((utxo) =>
          spend.plutus({ utxo, script: plutusScript, redeemer }),
        ),
      ],
    };
    // Its own ada suffices: no script runs
    const small = await builder.build(payTo(alice, 2n * ADA), { payer });
    expect(small.redeemers).toEqual([]);
    expect(small.collateral).toBeUndefined();

    const treasuryFirst: SelectInputs = ({ candidates, price }) => {
      const sorted = [
        ...candidates.filter((u) => u.address === treasury),
        ...candidates.filter((u) => u.address !== treasury),
      ];
      const count = sorted.findIndex(
        (_, i) => price(sorted.slice(0, i + 1)).enough,
      );
      return sorted.slice(0, count + 1);
    };
    const built = await builder.build(payTo(alice, 10n * ADA), {
      payer,
      coinSelection: treasuryFirst,
    });
    expect(built.inputs.every((u) => u.address === treasury)).toBe(true);
    expect(built.redeemers).toHaveLength(built.inputs.length);
    expect(built.redeemers.every((r) => r.exUnits!.mem > 0n)).toBe(true);
    expect(built.collateral!.inputs.every((u) => u.address === address)).toBe(
      true,
    );
    await built.sign({ signers: wallet });
    await built.submit();
    expect(paidTo(emulator, alice)).toEqual([10n * ADA]);
  });

  it("a wallet, a multisig and a treasury are emptied by one transaction", async () => {
    const { emulator, builder, wallet, payer, signers, vault } =
      await vaultSetup([{ lovelace: 7n * ADA }], { funds: [6n * ADA] });
    emulator.fund(treasury, { lovelace: 9n * ADA });
    const own = await builder.readPayer(wallet);
    const locked = await builder.readPayer(treasury);
    const built = await builder.build([], {
      payer: {
        changeAddress: own.changeAddress,
        utxos: [
          ...own.utxos,
          ...payer.utxos,
          ...locked.utxos.map((utxo) =>
            spend.plutus({ utxo, script: plutusScript, redeemer }),
          ),
        ],
      },
      sendAllTo: carol,
    });
    expect(built.inputs).toHaveLength(3);
    await built.sign({ signers: [wallet, ...signers] });
    await built.submit();
    expect(paidTo(emulator, carol)).toEqual([22n * ADA - built.fee]);
    expect(paidTo(emulator, vault)).toEqual([]);
  });

  it("a script that a UTxO of the vault holds is read from it, and that UTxO is left", async () => {
    const { emulator, builder, wallet, held, signers, vault, script } =
      await vaultSetup([{ lovelace: 20n * ADA }, { lovelace: 20n * ADA }], {
        funds: [50n * ADA],
      });
    const publish = await builder.build(
      output({
        address: vault,
        value: { lovelace: 30n * ADA },
        scriptRef: script,
      }),
      { payer: wallet },
    );
    await publish.sign();
    await publish.submit();
    const holder = publish.outputs[0]!;
    const reference = {
      txHash: holder.txHash,
      outputIndex: holder.outputIndex,
    };
    const { utxos } = await builder.readPayer(vault);
    expect(utxos).toHaveLength(3);
    const built = await builder.build(payTo(alice, 35n * ADA), {
      payer: {
        changeAddress: vault,
        utxos: utxos.map((utxo) =>
          spend.native({ utxo, script: { reference } }),
        ),
      },
    });
    expect(built.inputs.map(keyOf).sort()).toEqual(held.map(keyOf).sort());
    expect(built.referenceInputs.map(keyOf)).toEqual([keyOf(holder)]);
    await built.sign({ signers });
    await built.submit();
    expect(paidTo(emulator, alice)).toEqual([35n * ADA]);
    expect(paidTo(emulator, vault)).toContain(30n * ADA);
  });

  it("a part whose script a step spends the holder of is left out of the steps after it", async () => {
    const { emulator, builder, wallet, address, held, script, signers, vault } =
      await vaultSetup([{ lovelace: 30n * ADA }], { funds: [10n * ADA] });
    const [own] = (await builder.readPayer(wallet)).utxos;
    // The wallet holds the script of the vault itself, in a UTxO it pays with last
    const holder = holderOf(emulator, script, {
      address,
      lovelace: 12n * ADA,
    });
    const { txHash, outputIndex } = holder;
    const list = (changeAddress: string): PayerSnapshotInput => ({
      changeAddress,
      utxos: [
        own!,
        holder,
        ...held.map((utxo) =>
          spend.native({
            utxo,
            script: { reference: { txHash, outputIndex } },
          }),
        ),
      ],
    });
    // Nothing of the vault is left to spend by the time it is needed
    const plan = await builder.plan(
      {
        a: payTo(alice, 30n * ADA),
        b: payTo(bob, 10n * ADA),
        c: payTo(carol, 3n * ADA),
      },
      { payer: list(address) },
    );
    expect(plan.step("a").inputs.map(keyOf)).toContain(keyOf(held[0]!));
    expect(plan.step("b").inputs.map(keyOf)).toContain(keyOf(holder));

    const holderFirst = {
      a: [spend.pubKey({ utxo: holder }), payTo(alice, 3n * ADA)],
      b: payTo(bob, 25n * ADA),
    };
    // The vault is needed, and its script is gone
    const short = await caught(
      builder.plan(holderFirst, { payer: list(address) }),
    );
    expect(TxBuildError.is(short, "INSUFFICIENT_FUNDS")).toBe(true);
    expect(short.message).toContain('step "b"');
    expect(short.details.pool).toMatchObject({ scriptMissing: 1 });
    // Nor does its part spend the change of a step at the vault
    const apart = await caught(
      builder.plan(holderFirst, { payer: list(vault) }),
    );
    expect(TxBuildError.is(apart, "INVALID_OPTION")).toBe(true);
    expect(apart.message).toContain(
      "reads the script from an output that is not there for this one",
    );

    await plan.run({ signers: [wallet, ...signers] });
    expect(plan.status).toBe("final");
    expect(paidTo(emulator, carol)).toEqual([3n * ADA]);
  });

  it("change is not lost at a script whose holder the step before spends", async () => {
    for (const version of ["V2", "V3"] as const) {
      const { emulator, builder, wallet, address } = await stepSetup(v, {
        funds: [20n * ADA],
      });
      const script = { ...plutusScript, version };
      const at = resolvePlutusScriptAddress(script, 0);
      const holder = plutusHolderOf(emulator, script, address);
      const { txHash, outputIndex } = holder;
      const [own] = (await builder.readPayer(wallet)).utxos.filter(
        (utxo) => utxo.txHash !== txHash,
      );
      const locked = toUtxo(emulator.fund(at, { lovelace: 30n * ADA }));
      const made = builder.plan(
        {
          a: [spend.pubKey({ utxo: holder }), payTo(alice, 3n * ADA)],
          b: {
            parts: payTo(bob, 4n * ADA),
            payer: {
              changeAddress: at,
              utxos: [
                own!,
                spend.plutus({
                  utxo: locked,
                  script: { reference: { txHash, outputIndex } },
                  redeemer,
                }),
              ],
            },
          },
        },
        { payer: { changeAddress: address, utxos: [] } },
      );
      if (version === "V3") {
        const plan = await made;
        await plan.run({ signers: wallet });
        expect(plan.status).toBe("final");
        continue;
      }
      const error = await caught(made);
      expect(TxBuildError.is(error, "INVALID_OPTION")).toBe(true);
      expect(error.message).toMatch(
        /step "b".* a Plutus V2 script in an output without a datum/,
      );
    }
  });

  it.each([
    "the payer's list",
    "knownUtxos",
    "the transaction that made it",
    "the plan that spends it",
    "that plan, given after its transaction",
    "a plan that reads it",
    "the list of another step's payer",
    "a part of another step's payer",
    "a UTxO a later step spends",
    "an output a later step makes",
  ])(
    "the version of a script whose holder is spent before is told by %s",
    async (told) => {
      for (const version of ["V1", "V2", "V3"] as const) {
        const { emulator, builder, address, funded } = await stepSetup(v, {
          funds: [20n * ADA, 20n * ADA],
        });
        const [first, own] = funded.map((utxo) => toUtxo(utxo));
        const script = { ...plutusScript, version };
        const at = resolvePlutusScriptAddress(script, 0);
        const made =
          told === "the transaction that made it"
            ? await builder.build(
                output({
                  address,
                  value: { lovelace: 9n * ADA },
                  scriptRef: script,
                }),
                { payer: { changeAddress: address, utxos: [first!] } },
              )
            : undefined;
        const holder =
          made?.outputs[0] ?? plutusHolderOf(emulator, script, address);
        const { txHash, outputIndex } = holder;
        const spent = [spend.pubKey({ utxo: holder }), payTo(alice, 3n * ADA)];
        const nobody = { payer: { changeAddress: address, utxos: [] } };
        const gone = await builder.build(spent, nobody);
        const after = [
          ...(told === "a plan that reads it"
            ? [
                await builder.plan(
                  {
                    reads: [
                      spend.pubKey({ utxo: first! }),
                      referenceInput({ utxo: holder }),
                    ],
                  },
                  nobody,
                ),
              ]
            : []),
          ...(told === "the plan that spends it" ? [] : [gone]),
          ...(told.startsWith("the plan") || told.startsWith("that plan")
            ? [await builder.plan({ gone }, nobody)]
            : []),
          ...(made ? [made] : []),
        ];
        const locked = toUtxo(emulator.fund(at, { lovelace: 30n * ADA }));
        const options = {
          payer: {
            changeAddress: at,
            utxos: [
              own!,
              ...(told === "the payer's list" ? [holder] : []),
              spend.plutus({
                utxo: locked,
                script: { reference: { txHash, outputIndex } },
                redeemer,
              }),
            ],
          },
          after,
          ...(told === "knownUtxos" && { knownUtxos: [holder] }),
        };
        const parts = [
          payTo(bob, 4n * ADA),
          // Only a V1 script cannot spend it
          ...(version === "V1"
            ? [
                output({
                  address: at,
                  value: {},
                  change: true,
                  datum: { type: "inline", ...redeemer },
                }),
              ]
            : []),
        ];
        const others: PlanSteps = {
          "the list of another step's payer": {
            parts: payTo(carol, 3n * ADA),
            payer: { changeAddress: address, utxos: [first!, holder] },
          },
          "a part of another step's payer": {
            parts: payTo(carol, 3n * ADA),
            payer: {
              changeAddress: address,
              utxos: [
                first!,
                spend.plutus({
                  utxo: {
                    ...toUtxo(emulator.fund(at, { lovelace: 9n * ADA })),
                    datum: { type: "hash", hash: hashOfRedeemer },
                  },
                  script: {
                    reference: plutusHolderOf(emulator, script, address),
                  },
                  redeemer,
                  datum: redeemer,
                }),
              ],
            },
          },
          "a UTxO a later step spends": {
            parts: spend.pubKey({
              utxo: plutusHolderOf(emulator, script, address),
            }),
            payer: { changeAddress: address, utxos: [first!] },
          },
          "an output a later step makes": {
            parts: output({
              address: carol,
              value: { lovelace: 9n * ADA },
              scriptRef: script,
            }),
            payer: { changeAddress: address, utxos: [first!] },
          },
        };
        for (const make of told in others
          ? [() => builder.plan({ pays: parts, other: others[told]! }, options)]
          : [
              () => builder.build(parts, options),
              () => builder.plan({ pays: parts }, options),
            ]) {
          if (version === "V3") {
            await make();
            continue;
          }
          const error = await caught(make());
          expect(TxBuildError.is(error, "INVALID_OPTION")).toBe(true);
          expect(error.message).toContain(
            version === "V1"
              ? "a Plutus V1 script in an output with an inline datum"
              : "a Plutus V2 script in an output without a datum",
          );
        }
      }
    },
  );

  it("a part whose script only a later step makes the holder of is left out, and is no shared input", async () => {
    const { emulator, builder, wallet, address, held, script, signers } =
      await vaultSetup([{ lovelace: 40n * ADA }], { funds: [50n * ADA] });
    const signing = [wallet, ...signers];
    const mine = (await builder.readPayer(wallet)).utxos;
    const publish = await builder.build(
      output({ address, value: { lovelace: 5n * ADA }, scriptRef: script }),
      { payer: wallet },
    );
    const { txHash } = publish;
    const payOf = (own: readonly Utxo[], lovelace: bigint) => ({
      parts: payTo(bob, lovelace),
      payer: {
        changeAddress: carol,
        utxos: [
          ...own,
          ...held.map((utxo) =>
            spend.native({
              utxo,
              script: { reference: { txHash, outputIndex: 0 } },
            }),
          ),
        ],
      },
    });
    const short = await caught(
      builder.plan({ pay: payOf([], 7n * ADA), publish }, { payer: wallet }),
    );
    expect(TxBuildError.is(short, "INSUFFICIENT_FUNDS")).toBe(true);
    expect(short.details.pool).toMatchObject({ given: 1, scriptMissing: 1 });
    // Not needed, it is not in the way
    const spare = [toUtxo(emulator.fund(bob, { lovelace: 60n * ADA }))];
    const made = await builder.plan(
      { pay: payOf(spare, 7n * ADA), publish },
      { payer: wallet },
    );
    expect(made.step("pay").inputs.map(keyOf)).toEqual(spare.map(keyOf));

    // The transaction the plan is made in place of spent the vault's, and what publish spends
    const lost = await builder.plan(
      { pay: payTo(alice, 80n * ADA) },
      {
        payer: {
          changeAddress: address,
          utxos: [
            ...mine,
            ...held.map((utxo) => spend.native({ utxo, script })),
          ],
        },
      },
    );
    await lost.run({
      signers: signing,
      submitter: swallowing(),
      waitFor: "sent",
    });
    const pay = payOf(spare, 7n * ADA);
    const early = await caught(
      lost.replan({ id: "p", payer: wallet, steps: { pay, publish } }),
    );
    expect(TxPlanError.is(early, "STILL_LIVE")).toBe(true);
    const next = await lost.replan({
      id: "p",
      payer: wallet,
      steps: { publish, pay },
    });
    expect(next.step("pay").inputs.map(keyOf)).toContain(keyOf(held[0]!));
    await next.run({ signers: signing });
    expect(next.status).toBe("final");
    expect(paidTo(emulator, bob)).toContain(7n * ADA);
  });

  it("a script is not read from an output of a final step that is spent since", async () => {
    const { emulator, builder, wallet, held, script, vault } = await vaultSetup(
      [{ lovelace: 40n * ADA }],
      { funds: [50n * ADA, 60n * ADA] },
    );
    const holding = output({
      address: bob,
      value: { lovelace: 30n * ADA },
      scriptRef: script,
    });
    const plan = await builder.plan(
      { holder: holding, other: payTo(carol, 55n * ADA) },
      { payer: wallet },
    );
    const { txHash } = plan.step("holder");
    const lost = swallowing();
    await plan.run({
      signers: wallet,
      submitter: {
        submitTx: async (tx) =>
          (await hashOf(tx)) === txHash
            ? emulator.submitTx(tx)
            : lost.submitTx(tx),
      },
      waitFor: "sent",
    });
    advance(emulator, 120);
    await plan.refresh();
    expect(plan.steps.map((step) => step.status)).toEqual(["final", "built"]);
    emulator.removeUtxos([{ txHash, outputIndex: 0 }]);
    const a = {
      parts: payTo(alice, 3n * ADA),
      payer: {
        changeAddress: vault,
        utxos: held.map((utxo) =>
          spend.native({
            utxo,
            script: { reference: { txHash, outputIndex: 0 } },
          }),
        ),
      },
    };
    const error = await caught(plan.add({ a }));
    expect(error.message).toContain(
      `step "a": spend: output ${txHash}#0 does not exist or is already spent`,
    );
  });

  it("replan leaves out a part whose script a step that landed spent the holder of", async () => {
    const { emulator, builder, wallet, address, held, script } =
      await vaultSetup([{ lovelace: 30n * ADA }], {
        funds: [20n * ADA, 20n * ADA],
      });
    const holder = holderOf(emulator, script, { address });
    const { txHash, outputIndex } = holder;
    const plan = await builder.plan(
      {
        a: [spend.pubKey({ utxo: holder }), payTo(carol, 3n * ADA)],
        b: payTo(alice, 4n * ADA),
      },
      { payer: wallet },
    );
    const first = plan.step("a").txHash;
    const lost = swallowing();
    await plan.run({
      signers: wallet,
      submitter: {
        submitTx: async (tx) =>
          (await hashOf(tx)) === first
            ? emulator.submitTx(tx)
            : lost.submitTx(tx),
      },
      waitFor: "sent",
    });
    advance(emulator, 120);
    await plan.refresh();
    expect(plan.step("a").status).toBe("final");
    // The list is of before: the part still names the output, which is spent
    const list = async (): Promise<PayerSnapshotInput> => ({
      changeAddress: address,
      utxos: [
        ...(await builder.readPayer(wallet)).utxos,
        ...held.map((utxo) =>
          spend.native({
            utxo,
            script: { reference: { txHash, outputIndex } },
          }),
        ),
      ],
    });
    const next = await plan.replan({ id: "next", payer: await list() });
    await next.run({ signers: wallet });
    expect(next.status).toBe("final");
    expect(paidTo(emulator, alice)).toEqual([4n * ADA]);
  });

  it("replan reads a script from an output of a step it takes over, without a request", async () => {
    const { provider, builder, wallet, held, script, vault, signers } =
      await vaultSetup([{ lovelace: 40n * ADA }], {
        funds: [50n * ADA],
        builder: { planDefaults: { ...FAST, confirmations: 5 } },
      });
    const holding = output({
      address: vault,
      value: { lovelace: 30n * ADA },
      scriptRef: script,
    });
    const plan = await builder.plan(
      { holder: holding, other: payTo(carol, 5n * ADA) },
      { payer: wallet },
    );
    const { txHash } = plan.step("holder");
    const lost = swallowing();
    await plan.run({
      signers: wallet,
      submitter: {
        submitTx: async (tx) =>
          (await hashOf(tx)) === txHash
            ? provider.submitTx(tx)
            : lost.submitTx(tx),
      },
      waitFor: "sent",
    });
    await plan.refresh();
    expect(plan.step("holder").status).toBe("included");
    const calls = provider.control.count("fetchUTxOs");
    const next = await plan.replan({
      id: "next",
      payer: wallet,
      steps: {
        other: payTo(carol, 5n * ADA),
        a: {
          parts: payTo(alice, 3n * ADA),
          payer: {
            changeAddress: vault,
            utxos: held.map((utxo) =>
              spend.native({
                utxo,
                script: { reference: { txHash, outputIndex: 0 } },
              }),
            ),
          },
        },
      },
    });
    expect(provider.control.count("fetchUTxOs")).toBe(calls);
    expect(next.toJSON().steps[0]).toMatchObject({
      name: "holder",
      taken: true,
    });
    expect(next.step("a").inputs.map(keyOf)).toEqual(held.map(keyOf));
    await next.run({ signers: [wallet, ...signers], waitFor: "included" });
    expect(next.step("a").status).toBe("included");
  });

  it.each(["the payer", "knownUtxos", "after", "a step before"])(
    "a script the payer's parts name at an output of %s is read there, before it is on chain",
    async (where) => {
      const { emulator, builder, wallet, held, script, vault, signers } =
        await vaultSetup([{ lovelace: 40n * ADA }], { funds: [50n * ADA] });
      const signing = { signers: [wallet, ...signers] };
      const stepBefore = where === "a step before";
      const payer = (given: Parameters<typeof spend.native>[0]["script"]) => ({
        changeAddress: vault,
        utxos: held.map((utxo) => spend.native({ utxo, script: given })),
      });
      // The payment the plan is made in place of spends what its step does, or what the holder does
      const lost = await builder.plan(
        { a: payTo(alice, 3n * ADA) },
        { payer: stepBefore ? wallet : payer(script) },
      );
      await lost.run({
        ...signing,
        submitter: swallowing(),
        waitFor: "sent",
      });
      const holder = await builder.build(
        output({
          address: vault,
          value: { lovelace: 30n * ADA },
          scriptRef: script,
        }),
        { payer: wallet },
      );
      const { txHash, outputs } = holder;
      const { changeAddress, utxos } = payer({
        reference: { txHash, outputIndex: 0 },
      });
      const own = where === "the payer" ? [...utxos, outputs[0]!] : utxos;
      const a = {
        parts: payTo(alice, 3n * ADA),
        payer: { changeAddress, utxos: own },
      };
      const given = {
        payer: wallet,
        ...(where === "knownUtxos" && { knownUtxos: outputs }),
        ...(where === "after" && { after: [holder] }),
      };
      const plan = await builder.plan(stepBefore ? { holder } : { a }, given);
      if (stepBefore) await plan.add({ a });
      expect(plan.step("a").inputs.map(keyOf)).toEqual(held.map(keyOf));

      const next = await lost.replan({
        id: "next",
        steps: stepBefore ? { holder, a } : { a },
        ...given,
      });
      expect(next.step("a").inputs.map(keyOf)).toEqual(held.map(keyOf));
      if (!stepBefore) {
        await holder.sign();
        await holder.submit();
      }
      await next.run(signing);
      expect(next.status).toBe("final");
      expect(paidTo(emulator, alice)).toEqual([3n * ADA]);
    },
  );

  it("a script that a part of the step, or of the payer, holds in full is not looked up", async () => {
    const { emulator, provider, builder, held, script, vault } =
      await vaultSetup([{ lovelace: 20n * ADA }, { lovelace: 25n * ADA }]);
    const holder = holderOf(emulator, script);
    const { txHash, outputIndex } = holder;
    const listed = (whole: boolean) => ({
      changeAddress: vault,
      utxos: held.map((utxo, i) =>
        spend.native({
          utxo,
          script: {
            reference: whole && i === 0 ? holder : { txHash, outputIndex },
          },
        }),
      ),
    });
    const calls = provider.control.count("fetchUTxOs");
    const reading = [payTo(alice, 3n * ADA), referenceInput({ utxo: holder })];
    const plan = await builder.plan({ a: reading }, { payer: listed(false) });
    await builder.plan({ a: payTo(alice, 3n * ADA) }, { payer: listed(true) });
    await plan.replan({ id: "again", payer: listed(false) });
    expect(provider.control.count("fetchUTxOs")).toBe(calls);
  });

  it("replan names the step whose payer names a script that is nowhere", async () => {
    const { builder, payer, held, vault } = await vaultSetup([
      { lovelace: 20n * ADA },
    ]);
    const made = await builder.plan({ a: payTo(alice, 3n * ADA) }, { payer });
    const reference = { txHash: "ff".repeat(32), outputIndex: 0 };
    const utxos = held.map((utxo) =>
      spend.native({ utxo, script: { reference } }),
    );
    const error = await caught(
      made.replan({ id: "next", payer: { changeAddress: vault, utxos } }),
    );
    expect(error.message).toContain('step "a": spend: output ffff');
  });

  it("the steps of a plan a multisig pays stand on its change, each signed by its keys", async () => {
    const { emulator, provider, builder, payer, signers, vault } =
      await vaultSetup([{ lovelace: 20n * ADA }]);
    const plan = await builder.plan(
      {
        a: payTo(alice, 3n * ADA),
        b: payTo(bob, 4n * ADA),
        c: payTo(carol, 5n * ADA),
      },
      { payer },
    );
    const [a, b, c] = plan.steps;
    expect(b!.inputs.map(keyOf)).toEqual(a!.change.map(keyOf));
    expect(c!.inputs.map(keyOf)).toEqual(b!.change.map(keyOf));
    // A step added is paid by the same payer, out of the change of the last one
    await plan.add({ d: payTo(alice, 2n * ADA) });
    expect(plan.step("d").inputs.map(keyOf)).toEqual(c!.change.map(keyOf));

    // No key has to sign but those the script names, and `missing` lists none of these: what lacks
    // their signatures is not sent all the same, as a step sent takes no more of them
    expect(a!.missing).toEqual([]);
    const lacking = async (step: string, options: RunOptions) => {
      const error = await caught(plan.run(options));
      expect(TxPlanError.is(error, "MISSING_SIGNATURES")).toBe(true);
      expect(error.step).toBe(step);
      expect(error.message).toContain("a native script of the step");
    };
    await lacking("a", {});
    await lacking("a", { signers: signers[0]! });
    expect(provider.control.count("submitTx")).toBe(0);
    // The other key adds its signature to the first one's, and has the next step for itself
    await lacking("b", { signers: signers[1]! });
    expect(provider.control.count("submitTx")).toBe(1);
    await plan.run({ signers });
    expect(plan.status).toBe("final");
    const totalOf = (address: string) =>
      paidTo(emulator, address).reduce((n, coin) => n + coin, 0n);
    expect([alice, bob, carol].map(totalOf)).toEqual(
      [5n, 4n, 5n].map((n) => n * ADA),
    );
    expect(paidTo(emulator, vault)).toHaveLength(1);
  });

  it("a step takes no change of a vault that does not open in its own interval", async () => {
    const from = validity({ invalidBefore: BigInt(SLOT - 500) });
    const { emulator, builder, held, script, vault, signers, provider } =
      await vaultSetup([{ lovelace: 40n * ADA }], {
        script: ({ later }) => later(SLOT - 1000),
      });
    const { txHash, outputIndex } = holderOf(emulator, script);
    const reference = { reference: { txHash, outputIndex } };
    for (const given of [script, reference]) {
      const payer = {
        changeAddress: vault,
        utxos: held.map((utxo) => spend.native({ utxo, script: given })),
      };
      const error = await caught(
        builder.plan(
          { a: [payTo(alice, 3n * ADA), from], b: payTo(bob, 4n * ADA) },
          { payer },
        ),
      );
      expect(TxBuildError.is(error, "INVALID_OPTION")).toBe(true);
      expect(error.details.option).toBe("steps");
      expect(error.message).toContain('step "b" cannot stand on step "a"');
      expect(error.message).toContain(
        "does not hold in the validity interval of this one, whoever signs",
      );
    }
    expect(provider.control.count("submitTx")).toBe(0);
    const plan = await builder.plan(
      { a: [payTo(alice, 3n * ADA), from], b: [payTo(bob, 4n * ADA), from] },
      {
        payer: {
          changeAddress: vault,
          utxos: held.map((utxo) => spend.native({ utxo, script: reference })),
        },
      },
    );
    await plan.run({ signers });
    expect(plan.status).toBe("final");
    expect(paidTo(emulator, alice)).toEqual([3n * ADA]);
  });

  it("a step that states only its start is judged by the plan's deadline too, in a replan as well", async () => {
    const from = validity({ invalidBefore: BigInt(SLOT - 500) });
    // The vault opens for a step that states its start, and closes long after the plan's deadline
    const { emulator, builder, held, payer, signers } = await vaultSetup(
      [{ lovelace: 20n * ADA }, { lovelace: 30n * ADA }],
      {
        script: ({ later }) => ({
          type: "all",
          scripts: [
            later(SLOT - 1000),
            { type: "before", slot: String(SLOT + 100_000) },
          ],
        }),
      },
    );
    const lost = await builder.plan(
      { a: [payTo(alice, 3n * ADA), from], b: [payTo(bob, 4n * ADA), from] },
      { payer, coinSelection: only(held[0]!) },
    );
    expect(lost.step("b").inputs.map(keyOf)).toEqual(
      lost.step("a").change.map(keyOf),
    );
    await lost.run({ signers, submitter: swallowing(), waitFor: "sent" });
    const next = await lost.replan({
      id: "again",
      coinSelection: only(held[1]!),
    });
    expect(next.step("a").inputs.map(keyOf)).toContain(keyOf(held[0]!));
    await next.run({ signers });
    expect(next.status).toBe("final");
    expect(paidTo(emulator, bob)).toEqual([4n * ADA]);
  });

  it("a plan goes on after a restart, given the payer again", async () => {
    const store = memoryPlanStore();
    const { emulator, builder, payer, signers, now, vault } = await vaultSetup(
      [{ lovelace: 20n * ADA }],
      { builder: { store } },
    );
    const made = await builder.plan(
      { a: payTo(alice, 3n * ADA), b: payTo(bob, 4n * ADA) },
      { payer, id: "vault" },
    );
    const plan = await builder.resume("vault", { payer: await now() });
    expect(plan.steps.map((step) => step.txHash)).toEqual(
      made.steps.map((step) => step.txHash),
    );
    await plan.add({ c: payTo(carol, 5n * ADA) });
    await plan.run({ signers });
    expect(plan.status).toBe("final");
    expect(paidTo(emulator, carol)).toEqual([5n * ADA]);
    // Given its address alone, nothing says how to spend what it holds
    const error = await caught(
      builder.plan(payTo(alice, 2n * ADA), { payer: vault, id: "address" }),
    );
    expect(TxBuildError.is(error, "INSUFFICIENT_FUNDS")).toBe(true);
    expect(error.details.pool).toMatchObject({ given: 1, scriptLocked: 1 });
  });

  it("a plan made in place of one that was not seen spends an input it does", async () => {
    const { builder, payer, signers } = await vaultSetup([
      { lovelace: 20n * ADA },
      { lovelace: 30n * ADA },
    ]);
    const smallest: SelectInputs = ({ candidates }) =>
      [...candidates]
        .sort((x, y) => (x.value.lovelace < y.value.lovelace ? -1 : 1))
        .slice(0, 1);
    const plan = await builder.plan(
      { a: payTo(alice, 3n * ADA) },
      { payer, coinSelection: smallest },
    );
    expect(plan.step("a").inputs.map((u) => u.value.lovelace)).toEqual([
      20n * ADA,
    ]);
    // Sent, and seen by nobody: it may land yet
    await plan.run({ signers, submitter: swallowing(), waitFor: "sent" });
    const largest: SelectInputs = ({ candidates }) =>
      [...candidates]
        .sort((x, y) => (x.value.lovelace < y.value.lovelace ? 1 : -1))
        .slice(0, 1);
    const next = await plan.replan({ id: "again", coinSelection: largest });
    expect(next.step("a").inputs.map(keyOf)).toContain(
      keyOf(plan.step("a").inputs[0]!),
    );
    await next.run({ signers });
    expect(next.status).toBe("final");
  });

  it.each(["holds before a slot", "stands in another UTxO"])(
    "a plan made in place of one that was not seen shares an input whose script %s",
    async (kind) => {
      const far = { type: "before" as const, slot: String(SLOT + 100_000) };
      const { emulator, builder, held, script, vault, signers } =
        await vaultSetup([{ lovelace: 20n * ADA }, { lovelace: 30n * ADA }], {
          script: ({ both }) =>
            kind === "holds before a slot"
              ? { type: "all", scripts: [both, far] }
              : both,
        });
      const { txHash, outputIndex } = holderOf(emulator, script);
      const reference = { reference: { txHash, outputIndex } };
      const payer = {
        changeAddress: vault,
        utxos: held.map((utxo) =>
          spend.native({
            utxo,
            script: kind === "holds before a slot" ? script : reference,
          }),
        ),
      };
      const lost = await builder.plan(
        { a: payTo(alice, 3n * ADA) },
        { payer, coinSelection: only(held[0]!) },
      );
      await lost.run({ signers, submitter: swallowing(), waitFor: "sent" });
      const next = await lost.replan({
        id: "again",
        coinSelection: only(held[1]!),
      });
      expect(next.step("a").inputs.map(keyOf)).toContain(keyOf(held[0]!));
      await next.run({ signers });
      expect(next.status).toBe("final");
      expect(paidTo(emulator, alice)).toEqual([3n * ADA]);
    },
  );

  it("a step that gave the multisig as its own payer is built again with the parts at hand", async () => {
    const store = memoryPlanStore();
    const { emulator, builder, signers, now } = await vaultSetup(
      [{ lovelace: 20n * ADA }],
      { builder: { store } },
    );
    for (const [i, given] of ["the plan's", "the call's"].entries()) {
      const id = `order-${i}`;
      const steps = {
        only: { parts: payTo(alice, 3n * ADA), payer: await now() },
      };
      const made = await builder.plan(steps, { id, ttlMs: 60_000 });
      advance(emulator, 120);
      await made.refresh();
      expect(made.step("only").status).toBe("expired");
      // Its record holds the vault's address, and none of the parts that spend what it holds
      const plan = await builder.resume(
        id,
        given === "the plan's" ? { payer: await now() } : {},
      );
      const next = await plan.replan({
        id: `${id}:2`,
        ...(given === "the call's" && { payer: await now() }),
      });
      await next.run({ signers });
      expect(next.status).toBe("final");
      expect(paidTo(emulator, alice)).toHaveLength(i + 1);
      const refused = await caught(
        (await builder.resume(id)).replan({ id: `${id}:3` }),
      );
      expect(TxPlanError.is(refused, "INVALID_STATE")).toBe(true);
    }
  });

  it("replan takes the parts of the payer it is given before those of the payer of resume", async () => {
    const store = memoryPlanStore();
    const { emulator, builder, held, signers, now, vault } = await vaultSetup(
      [{ lovelace: 20n * ADA }],
      { builder: { store } },
    );
    const before = await now();
    const steps = { only: { parts: payTo(alice, 3n * ADA), payer: before } };
    const made = await builder.plan(steps, { id: "order", ttlMs: LONG });
    advance(emulator, 120);
    await made.refresh();
    // What the vault held is spent since, and it received more
    const { txHash, outputIndex } = held[0]!;
    emulator.removeUtxos([{ txHash, outputIndex }]);
    const received = toUtxo(emulator.fund(vault, { lovelace: 25n * ADA }));
    const plan = await builder.resume("order", { payer: before });
    const next = await plan.replan({ id: "order:2", payer: await now() });
    expect(next.step("only").inputs.map(keyOf)).toEqual([keyOf(received)]);
    await next.run({ signers });
    expect(next.status).toBe("final");
    expect(paidTo(emulator, alice)).toEqual([3n * ADA]);
  });

  it("steps with lists of their own for one vault: an input any of the lists can spend is shared", async () => {
    // The place of the list that holds what the lost transaction spent
    for (const whole of [0, 1, 2]) {
      const { emulator, builder, payer, held, script, signers, vault } =
        await vaultSetup([{ lovelace: 30n * ADA }]);
      const lost = await builder.plan({ a: payTo(alice, 3n * ADA) }, { payer });
      await lost.run({ signers, submitter: swallowing(), waitFor: "sent" });
      const received = spend.native({
        utxo: toUtxo(emulator.fund(vault, { lovelace: 50n * ADA })),
        script,
      });
      const payers = [0, 1, 2].map((place) => ({
        changeAddress: vault,
        utxos: place === whole ? [...payer.utxos, received] : [received],
      }));
      const next = await lost.replan({
        id: "next",
        steps: {
          a: { parts: payTo(alice, 3n * ADA), payer: payers[0]! },
          b: { parts: payTo(bob, 4n * ADA), payer: payers[1]! },
          c: { parts: payTo(carol, 5n * ADA), payer: payers[2]! },
        },
      });
      expect(next.step("a").inputs.map(keyOf)).toContain(keyOf(held[0]!));
      await next.run({ signers });
      expect(next.status).toBe("final");
      expect(paidTo(emulator, alice)).toEqual([3n * ADA]);
    }
  });

  it("a shared input of a native script is spent as the list of its own step says", async () => {
    const { emulator, builder, payer, held, script, vault, signers } =
      await vaultSetup([{ lovelace: 30n * ADA }]);
    const { txHash, outputIndex } = holderOf(emulator, script);
    const read = {
      changeAddress: vault,
      utxos: held.map((utxo) =>
        spend.native({ utxo, script: { reference: { txHash, outputIndex } } }),
      ),
    };
    const holder = `${txHash}#${outputIndex}`;
    let plan = await builder.plan({ a: payTo(alice, 3n * ADA) }, { payer });
    await plan.run({ signers, submitter: swallowing(), waitFor: "sent" });
    for (const [i, [first, second]] of [
      [payer, read],
      [read, payer],
    ].entries()) {
      const steps = {
        a: { parts: payTo(alice, 3n * ADA), payer: first! },
        b: { parts: payTo(bob, 4n * ADA), payer: second! },
      };
      plan = await plan.replan({ id: `next-${i}`, steps });
      const { inputs, referenceInputs } = plan.step("a");
      expect(inputs.map(keyOf)).toEqual(held.map(keyOf));
      expect(referenceInputs.map(keyOf)).toEqual(
        first === read ? [holder] : [],
      );
      await plan.stop();
    }
  });

  it("a shared input of a Plutus script is spent as the list of its own step says", async () => {
    const { emulator, builder, wallet, address } = await stepSetup(v, {
      funds: [5n * ADA],
    });
    const [large, small] = [40n, 30n].map((n) =>
      toUtxo(emulator.fund(treasury, { lovelace: n * ADA })),
    );
    const own = (await builder.readPayer(wallet)).utxos;
    /** The wallet and these of the treasury, spent with this redeemer */
    const list = (data: number, held: readonly Utxo[]): PayerSnapshotInput => ({
      changeAddress: address,
      utxos: [
        ...own,
        ...held.map((utxo) =>
          spend.plutus({ utxo, script: plutusScript, redeemer: { data } }),
        ),
      ],
    });
    const a = payTo(alice, 20n * ADA);
    const b = payTo(bob, 25n * ADA);
    const lost = await builder.plan(
      { a: { parts: a, payer: list(7, [large!, small!]) } },
      { coinSelection: only(large!) },
    );
    await lost.run({
      signers: wallet,
      submitter: swallowing(),
      waitFor: "sent",
    });
    const redeemersIn = (plan: TxPlan, step: string) =>
      plan.step(step).redeemers.map((each) => each.data);
    // Both lists hold it, with a redeemer for each payment: the first step spends it with its own
    const both = await lost.replan({
      id: "both",
      steps: {
        a: { parts: a, payer: list(7, [large!, small!]) },
        b: { parts: b, payer: list(9, [large!, small!]) },
      },
    });
    expect(redeemersIn(both, "a")).toEqual(redeemersIn(lost, "a"));
    expect(redeemersIn(both, "b")).not.toEqual(redeemersIn(lost, "a"));
    await both.stop();
    // A list without it takes no redeemer of another step's: the step whose list holds it shares it
    const second = await both.replan({
      id: "second",
      steps: {
        a: { parts: a, payer: list(7, [large!, small!]) },
        b: { parts: b, payer: list(9, [small!]) },
      },
    });
    expect(second.step("a").inputs.map(keyOf)).toContain(keyOf(large!));
    await second.stop();
    const error = await caught(
      second.replan({
        id: "third",
        steps: {
          b: { parts: b, payer: list(9, [small!]) },
          a: { parts: a, payer: list(7, [large!, small!]) },
        },
      }),
    );
    expect(TxPlanError.is(error, "STILL_LIVE")).toBe(true);
  });

  it("a plan made in place of another shares what a key locks, not what a vault closed since holds", async () => {
    // Both orders of the inputs in the lost transaction, which the ledger sorts by their hashes
    for (const vaultFirst of [true, false]) {
      const { emulator, builder, wallet, address, script, vault, signers } =
        await vaultSetup([], {
          funds: [6n * ADA],
          script: ({ both }) => ({
            type: "all",
            scripts: [both, { type: "before", slot: String(SLOT + 300) }],
          }),
        });
      const [mine] = (await builder.readPayer(wallet)).utxos;
      const fundVault = () =>
        toUtxo(emulator.fund(vault, { lovelace: 30n * ADA }));
      let held = fundVault();
      while (held.txHash < mine!.txHash !== vaultFirst) {
        const { txHash, outputIndex } = held;
        emulator.removeUtxos([{ txHash, outputIndex }]);
        held = fundVault();
      }
      const payer = async () => ({
        changeAddress: address,
        utxos: [
          ...(await builder.readPayer(wallet)).utxos,
          spend.native({ utxo: held, script }),
        ],
      });
      const plan = await builder.plan(payTo(alice, 20n * ADA), {
        payer: await payer(),
        ttlMs: 200_000,
      });
      expect(plan.step("main").inputs.map(keyOf)).toEqual(
        (vaultFirst ? [held, mine!] : [mine!, held]).map(keyOf),
      );
      const signing = [wallet, ...signers];
      await plan.run({
        signers: signing,
        submitter: swallowing(),
        waitFor: "sent",
      });
      emulator.fund(address, { lovelace: 100n * ADA });
      advance(emulator, 400);
      const next = await plan.replan({ id: "next", payer: await payer() });
      const inputs = next.step("main").inputs.map(keyOf);
      expect(inputs).toContain(keyOf(mine!));
      expect(inputs).not.toContain(keyOf(held));
      await next.run({ signers: wallet });
      expect(next.status).toBe("final");
      expect(paidTo(emulator, alice)).toEqual([20n * ADA]);
    }
  });

  it.each(["attached", "at an out ref", "at an out ref known"])(
    "a plan made in place of another leaves alone what a vault closed since holds, its script %s",
    async (how) => {
      const { emulator, builder, wallet, address, script, held, signers } =
        await vaultSetup([{ lovelace: 30n * ADA }], {
          funds: [6n * ADA],
          script: ({ both }) => ({
            type: "all",
            scripts: [both, { type: "before", slot: String(SLOT + 300) }],
          }),
        });
      const holder = holderOf(emulator, script);
      const { txHash, outputIndex } = holder;
      const given =
        how === "attached" ? script : { reference: { txHash, outputIndex } };
      const known = how.endsWith("known") && { knownUtxos: [holder] };
      const payer = async () => ({
        changeAddress: address,
        utxos: [
          ...(await builder.readPayer(wallet)).utxos,
          ...held.map((utxo) => spend.native({ utxo, script: given })),
        ],
      });
      const lost = await builder.plan(payTo(alice, 20n * ADA), {
        payer: await payer(),
        ttlMs: 200_000,
        canSelect: (u) => u.address !== address,
        ...known,
      });
      expect(lost.step("main").inputs.map(keyOf)).toEqual(held.map(keyOf));
      await lost.run({ signers, submitter: swallowing(), waitFor: "sent" });
      // Past its end, and past the vault's slot: the wallet, funded since, pays by itself
      emulator.fund(address, { lovelace: 100n * ADA });
      advance(emulator, 400);
      const next = await lost.replan({
        id: "next",
        payer: await payer(),
        ...known,
      });
      expect(next.step("main").inputs.every((u) => u.address === address)).toBe(
        true,
      );
      await next.run({ signers: wallet });
      expect(next.status).toBe("final");
      expect(paidTo(emulator, alice)).toEqual([20n * ADA]);
    },
  );

  it("the input shared with a lost step goes to the first step whose payer holds one", async () => {
    // Both orders of the inputs in the lost transaction, which the ledger sorts by their hashes
    for (const vaultFirst of [true, false]) {
      const { emulator, builder, wallet, address, script, vault, signers } =
        await vaultSetup([], { funds: [20n * ADA] });
      const [mine] = (await builder.readPayer(wallet)).utxos;
      const fundVault = () =>
        toUtxo(emulator.fund(vault, { lovelace: 20n * ADA }));
      let held = fundVault();
      while (held.txHash < mine!.txHash !== vaultFirst) {
        const { txHash, outputIndex } = held;
        emulator.removeUtxos([{ txHash, outputIndex }]);
        held = fundVault();
      }
      const theirs = async (changeAddress: string) => ({
        changeAddress,
        utxos: (await builder.readPayer(vault)).utxos.map((utxo) =>
          spend.native({ utxo, script }),
        ),
      });
      const signing = [wallet, ...signers];
      const lost = await builder.plan(payTo(alice, 30n * ADA), {
        payer: {
          changeAddress: address,
          utxos: [mine!, ...(await theirs(vault)).utxos],
        },
      });
      expect(lost.step("main").inputs).toHaveLength(2);
      await lost.run({
        signers: signing,
        submitter: swallowing(),
        waitFor: "sent",
      });
      emulator.fund(vault, { lovelace: 60n * ADA });
      emulator.fund(address, { lovelace: 60n * ADA });
      // The second step stands on the first, and neither can land beside the lost one
      const float = output({
        address,
        value: { lovelace: 5n * ADA },
        label: "float",
      });
      const next = await lost.replan({
        id: "next",
        payer: wallet,
        steps: {
          main: {
            parts: [payTo(alice, 30n * ADA), float],
            payer: await theirs(vault),
          },
          more: [
            spend.pubKey({ utxo: { step: "main", output: "float" } }),
            payTo(bob, 3n * ADA),
          ],
        },
      });
      expect(next.step("main").inputs.map(keyOf)).toContain(keyOf(held));
      expect(next.step("more").inputs.map(keyOf)).not.toContain(keyOf(mine!));
      await next.run({ signers: signing });
      expect(next.status).toBe("final");
      expect(paidTo(emulator, alice)).toEqual([30n * ADA]);
    }
  });

  it("a step that a second multisig paid is paid by it again, given to resume or to replan", async () => {
    const store = memoryPlanStore();
    const { emulator, builder, signers, now, vault } = await vaultSetup(
      [{ lovelace: 30n * ADA }],
      { builder: { store, planDefaults: { ...FAST, ttlMs: LONG } } },
    );
    const other = await twoKeys();
    const second = addressOf(other.both);
    emulator.fund(second, { lovelace: 30n * ADA });
    const theirs = async () => ({
      changeAddress: second,
      utxos: (await builder.readPayer(second)).utxos.map((utxo) =>
        spend.native({ utxo, script: other.both }),
      ),
    });
    for (const [i, { resumed, replanned, first }] of [
      { resumed: theirs, replanned: now, first: vault },
      // The payer of the call pays the steps that gave none of their own
      { resumed: now, replanned: theirs, first: second },
    ].entries()) {
      const id = `order-${i}`;
      const made = await builder.plan(
        {
          a: payTo(alice, 3n * ADA),
          b: { parts: payTo(bob, 5n * ADA), payer: await theirs() },
        },
        { payer: await now(), id },
      );
      advance(emulator, 120);
      await made.refresh();
      const plan = await builder.resume(id, { payer: await resumed() });
      const next = await plan.replan({
        id: `${id}:2`,
        payer: await replanned(),
      });
      expect(
        next.steps.map((step) => step.inputs.map((u) => u.address)),
      ).toEqual([[first], [second]]);
      await next.run({ signers: [...signers, ...other.signers] });
      expect(next.status).toBe("final");
    }
    expect(paidTo(emulator, alice)).toEqual([3n * ADA, 3n * ADA]);
    expect(paidTo(emulator, bob)).toEqual([5n * ADA, 5n * ADA]);
  });

  it("add called again adds nothing, though the list of the payer holds no part any more", async () => {
    const { builder, payer, vault } = await vaultSetup([
      { lovelace: 30n * ADA },
    ]);
    const plan = await builder.plan({ a: payTo(alice, 3n * ADA) }, { payer });
    const parts = payTo(bob, 4n * ADA);
    await plan.add({ b: { parts, payer } });
    const { txHash } = plan.step("b");
    await plan.add({ b: { parts, payer: vault } });
    expect(plan.steps.map((step) => step.name)).toEqual(["a", "b"]);
    expect(plan.step("b").txHash).toBe(txHash);
  });

  it("replan builds a step on the payer of the call, and on no more than the step's own payer had", async () => {
    const store = memoryPlanStore();
    const { emulator, builder, wallet, address } = await stepSetup(v, {
      funds: [20n * ADA, 20n * ADA],
      builder: { store, planDefaults: { ...FAST, ttlMs: LONG } },
    });
    emulator.fund(treasury, { lovelace: 30n * ADA });
    // At the wallet's address, and in no list given; too little to pay by itself
    const kept = toUtxo(emulator.fund(address, { lovelace: 15n * ADA }));
    const own = async (): Promise<PayerSnapshotInput> => ({
      changeAddress: address,
      utxos: (await builder.readPayer(wallet)).utxos.filter(
        (utxo) => keyOf(utxo) !== keyOf(kept),
      ),
    });
    const both = async (): Promise<PayerSnapshotInput> => ({
      changeAddress: address,
      utxos: [
        ...(await own()).utxos,
        ...(await builder.readPayer(treasury)).utxos.map((utxo) =>
          spend.plutus({ utxo, script: plutusScript, redeemer }),
        ),
      ],
    });
    // The step's own payer, that of the call, whether the treasury may pay, and whether what no
    // list holds may
    for (const [i, [step, call, pays, whole]] of (
      [
        [both, () => address, false, true],
        [both, () => wallet, false, true],
        [both, own, false, false],
        [both, both, true, false],
        [both, () => bob, true, false],
        [both, undefined, true, false],
        [() => address, undefined, false, true],
        [() => address, both, false, true],
        [own, both, false, true],
      ] as const
    ).entries()) {
      const id = `order-${i}`;
      // More than the input of the lost transaction the step spends again: the rest is selected
      const parts = payTo(carol, 25n * ADA);
      const payer = await both();
      const made = await builder.plan(
        { a: { parts, payer: await step() } },
        { payer, id },
      );
      // The same order, though the list its payer gives now holds no part any more
      const again = await builder.plan(
        { a: { parts, payer: address } },
        { payer: address, id },
      );
      expect(again.step("a").txHash).toBe(made.step("a").txHash);
      advance(emulator, 120);
      await made.refresh();
      // On the object that made the plan, and on one that read its record
      for (const plan of [made, await builder.resume(id, { payer })]) {
        let offered: Record<string, boolean> = {};
        const error = await caught(
          plan.replan({
            id: `${id}:2`,
            ...(call && { payer: await call() }),
            coinSelection: ({ candidates }) => {
              offered = {
                pays: candidates.some((u) => u.address === treasury),
                whole: candidates.some((u) => keyOf(u) === keyOf(kept)),
              };
              throw new Error("seen");
            },
          }),
        );
        expect(error.message).toBe("seen");
        expect({ i, ...offered }).toEqual({ i, pays, whole });
      }
    }
  });

  it.each(["the plan's payer", "its own payer"])(
    "a step a list with parts paid, as %s, is paid by it again when its block is rolled back",
    async (whose) => {
      const { emulator, provider, builder, wallet, address, vault, ...rest } =
        await vaultSetup([{ lovelace: 40n * ADA }, { lovelace: 20n * ADA }], {
          funds: [50n * ADA],
          builder: {
            planDefaults: { ...FAST, confirmations: 1000, ttlMs: LONG },
          },
        });
      const { now, signers } = rest;
      const steps = {
        rent: payTo(alice, 30n * ADA),
        pay: payTo(bob, ADA * 3n),
      };
      const own = whose === "its own payer";
      const payer = await now();
      const before = emulator.fork();
      const plan = await builder.plan(
        own
          ? {
              rent: { parts: steps.rent, payer },
              pay: { parts: steps.pay, payer },
            }
          : steps,
        { payer: own ? wallet : payer },
      );
      const lost = plan.step("pay").txHash;
      const answer = swallowing();
      await plan.run({
        signers,
        submitter: {
          submitTx: async (tx) =>
            (await hashOf(tx)) === lost
              ? answer.submitTx(tx)
              : provider.submitTx(tx),
        },
        waitFor: "sent",
      });
      advance(emulator, 120);
      await plan.refresh();
      expect(plan.steps.map((step) => step.status)).toEqual([
        "included",
        "expired",
      ]);

      // Another payer makes the plan, which takes the step that landed
      const next = await plan.replan({
        id: "next",
        payer: own ? await now() : wallet,
      });
      expect(next.toJSON().steps).toMatchObject([
        { name: "rent", taken: true, given: { payerParts: true } },
        { name: "pay", given: { payerParts: true } },
      ]);

      // It is on no chain any more, and its end has passed
      before.advanceTo({ slot: emulator.slot + 120 });
      provider.control.target = before;
      await next.refresh();
      const again = await next.replan({ id: "again", payer: await now() });
      expect(again.step("rent").inputs.every((u) => u.address === vault)).toBe(
        true,
      );
      await again.run({ signers: [wallet, ...signers], waitFor: "included" });
      expect(paidTo(before, alice)).toEqual([30n * ADA]);
      expect(paidTo(before, address)).toEqual([50n * ADA]);
    },
  );

  it("a step built again while its payer's list holds no part is paid by that list the next time", async () => {
    const { emulator, builder, wallet, address, script, vault, held, signers } =
      await vaultSetup([{ lovelace: 30n * ADA }], {
        funds: [7n * ADA, 100n * ADA],
        builder: { planDefaults: { ...FAST, ttlMs: LONG } },
      });
    const [small, kept] = [...(await builder.readPayer(wallet)).utxos].sort(
      (a, b) => Number(a.value.lovelace - b.value.lovelace),
    );
    /** What the wallet holds but one UTxO, and the vault's */
    const list = async (): Promise<PayerSnapshotInput> => ({
      changeAddress: address,
      utxos: [
        ...(await builder.readPayer(wallet)).utxos.filter(
          (utxo) => keyOf(utxo) !== keyOf(kept!),
        ),
        ...(await builder.readPayer(vault)).utxos.map((utxo) =>
          spend.native({ utxo, script }),
        ),
      ],
    });
    const drop = (utxo: Utxo) =>
      emulator.removeUtxos([
        { txHash: utxo.txHash, outputIndex: utxo.outputIndex },
      ]);
    const plan = await builder.plan(
      { pay: { parts: payTo(bob, 3n * ADA), payer: await list() } },
      { payer: wallet },
    );
    advance(emulator, 120);
    drop(held[0]!);
    await plan.refresh();
    const next = await plan.replan({ id: "next", payer: await list() });
    expect(next.step("pay").inputs.map(keyOf)).toEqual([keyOf(small!)]);

    advance(emulator, 120);
    drop(small!);
    emulator.fund(vault, { lovelace: 40n * ADA });
    await next.refresh();
    const last = await next.replan({ id: "last", payer: await list() });
    expect(last.step("pay").inputs.map((u) => u.address)).toEqual([vault]);
    await last.run({ signers: [wallet, ...signers] });
    expect(last.status).toBe("final");
  });

  it("the change of a treasury carries no step, and the refusal says what does", async () => {
    const { emulator, builder, wallet, address } = await stepSetup(v, {
      funds: [10n * ADA],
    });
    const utxos = [30n, 40n].map((n) =>
      toUtxo(emulator.fund(treasury, { lovelace: n * ADA })),
    );
    const unlock = (utxo: Utxo) =>
      spend.plutus({ utxo, script: plutusScript, redeemer });
    const own = await builder.readPayer(wallet);
    const onlyTreasury: SelectInputs = ({ candidates }) => {
      const locked = candidates.filter((u) => u.address === treasury);
      return locked.length > 0 ? locked.slice(0, 1) : candidates;
    };
    const steps = {
      a: payTo(alice, 3n * ADA),
      b: payTo(bob, 4n * ADA),
    };
    const list = [...own.utxos, ...utxos.map(unlock)];
    const error = await caught(
      builder.plan(steps, {
        payer: { changeAddress: treasury, utxos: list },
        coinSelection: onlyTreasury,
      }),
    );
    expect(TxBuildError.is(error, "INVALID_OPTION")).toBe(true);
    expect(error.message).toContain("a script locks its change");

    // With the change at the wallet each step takes one of the treasury, and stands on the other
    const plan = await builder.plan(steps, {
      payer: { changeAddress: address, utxos: list },
      coinSelection: onlyTreasury,
    });
    await plan.run({ signers: wallet });
    expect(plan.status).toBe("final");
    expect(paidTo(emulator, bob)).toEqual([4n * ADA]);
  });

  it("a treasury carries a plan by itself, each step linked to the change before it", async () => {
    const { emulator, builder, wallet, address } = await stepSetup(v, {
      funds: [10n * ADA],
    });
    const locked = toUtxo(emulator.fund(treasury, { lovelace: 40n * ADA }));
    const own = await builder.readPayer(wallet);
    const rest = output({
      address: treasury,
      value: {},
      change: true,
      datum: { type: "inline", data: mConStr0([]) },
      label: "rest",
    });
    const restOf = (step: string) =>
      spend.plutus({
        utxo: { step, output: "rest" },
        script: plutusScript,
        redeemer,
      });
    const plan = await builder.plan(
      {
        a: [payTo(alice, 3n * ADA), rest],
        b: [restOf("a"), payTo(bob, 4n * ADA), rest],
        c: [restOf("b"), payTo(carol, 5n * ADA), rest],
      },
      {
        payer: {
          changeAddress: treasury,
          utxos: [
            ...own.utxos,
            spend.plutus({ utxo: locked, script: plutusScript, redeemer }),
          ],
        },
        canSelect: (utxo, use) =>
          use === "collateral" || utxo.address === treasury,
      },
    );
    const [a, b, c] = plan.steps;
    expect(a!.inputs.map(keyOf)).toEqual([keyOf(locked)]);
    expect(b!.inputs.map(keyOf)).toEqual(a!.change.map(keyOf));
    expect(c!.inputs.map(keyOf)).toEqual(b!.change.map(keyOf));
    // The wallet puts up the collateral, and what is left of it would come back to the wallet
    for (const { collateral } of plan.steps)
      expect(collateral!.return!.address).toBe(address);
    await plan.run({ signers: wallet });
    expect(plan.status).toBe("final");
    expect(paidTo(emulator, carol)).toEqual([5n * ADA]);
    const fees = plan.steps.reduce((sum, { fee }) => sum + fee, 0n);
    expect(paidTo(emulator, treasury)).toEqual([28n * ADA - fees]);
    expect(paidTo(emulator, address)).toEqual([10n * ADA]);
  });

  it("a consolidation step takes nothing of a Plutus script: that is left for the step", async () => {
    const { emulator, builder, wallet, address } = await fragmented(
      v,
      coins(41, 2n * ADA),
      { maxTxSize: 2048, plutus: true },
    );
    const locked = Array.from({ length: 10 }, () =>
      toUtxo(emulator.fund(treasury, { lovelace: 20n * ADA })),
    );
    const own = await builder.readPayer(wallet);
    const plan = await builder.plan(payTo(alice, 270n * ADA), {
      payer: {
        changeAddress: address,
        utxos: [
          ...own.utxos,
          ...locked.map((utxo) =>
            spend.plutus({ utxo, script: plutusScript, redeemer }),
          ),
        ],
      },
    });
    const extra = consolidationsOf(plan);
    expect(extra.length).toBeGreaterThan(0);
    for (const step of extra)
      expect(step.inputs.every((u) => u.address === address)).toBe(true);
    expect(
      plan.step("main").inputs.filter((u) => u.address === treasury),
    ).toHaveLength(10);
    await plan.run({ signers: wallet });
    expect(plan.status).toBe("final");
  });

  it("a consolidation step takes what is kept for last, and states no lower bound that only the step asks for", async () => {
    const { emulator, builder, wallet } = await fragmented(
      v,
      coins(100, 2n * ADA),
      { maxTxSize: 2048 },
    );
    const from = validity({ invalidBefore: BigInt(SLOT - 500) });
    const plan = await builder.plan([payTo(alice, 150n * ADA), from], {
      payer: wallet,
      canSelect: () => "last",
    });
    const extra = consolidationsOf(plan);
    expect(extra.length).toBeGreaterThan(0);
    for (const step of extra)
      expect(step.prototype.body.validity_start_interval).toBeUndefined();
    await plan.run({ signers: wallet });
    expect(plan.status).toBe("final");
    expect(paidTo(emulator, alice)).toEqual([150n * ADA]);
  });

  it(
    "a vault of many UTxOs is consolidated, also when its script asks for a lower bound",
    async () => {
      const values = coins(250, 2n * ADA);
      const context = await vaultSetup(values, {
        script: (keys) => keys.later(SLOT - 1000),
      });
      const { emulator, provider, payer, signers, vault } = context;
      const params = await emulator.fetchProtocolParameters();
      const builder = new (
        context.builder.constructor as new (
          options: object,
        ) => typeof context.builder
      )({
        network: "preprod",
        provider,
        planDefaults: FAST,
        params: { ...params, maxTxSize: 4096 },
      });
      const from = validity({ invalidBefore: BigInt(SLOT - 500) });
      const plan: TxPlan = await builder.plan(
        { main: [payTo(alice, 400n * ADA), from] },
        { payer },
      );
      expect(consolidationsOf(plan).length).toBeGreaterThan(0);
      for (const step of plan.steps)
        expect(step.prototype.body.validity_start_interval).toBe(
          String(SLOT - 500),
        );
      await plan.run({ signers });
      expect(plan.status).toBe("final");
      expect(paidTo(emulator, alice)).toEqual([400n * ADA]);
      expect(paidTo(emulator, vault).length).toBeLessThan(80);
    },
    LONG,
  );
});
