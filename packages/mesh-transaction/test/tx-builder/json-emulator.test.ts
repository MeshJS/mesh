import type { NativeScript, NetworkConfig, UTxO } from "@meshsdk/common";
import { mConStr0 } from "@meshsdk/common";
import {
  deserializeAddress,
  resolveScriptHash,
  resolveScriptRef,
} from "@meshsdk/core";
import {
  resolveNativeScriptAddress,
  resolvePlutusScriptAddress,
  scriptHashToRewardAddress,
} from "@meshsdk/core-cst";
import { TxEmulator } from "@meshsdk/tx-emulator";
import { MeshWallet } from "@meshsdk/wallet";

import type {
  BuiltTx,
  CoinSelector,
  TxBuilderLiveOptions,
  TxBuilderOptions,
} from "../../src/tx-builder";
import {
  certificate,
  collateral,
  collateralReturn,
  donation,
  memoryPlanStore,
  message,
  metadata,
  mint,
  output,
  proposal,
  spend,
  TxBuilder,
  validity,
  vote,
  withdrawal,
} from "../../src/tx-builder";
import {
  alwaysSucceedCbor,
  alwaysSucceedHash,
  baseAddress,
} from "../test-util";
import {
  emulatorOf,
  FAST,
  swallowing,
  VALIDATORS,
  walletOf,
} from "./plan/plan-emulator-util";
import { ADA, alice, bob, paidTo, payTo, stepSetup } from "./plan/run-util";

/*
 * A builder written as JSON and read back with the same live objects: the builder read builds the
 * same bytes, and the ledger of the emulator takes what it builds.
 */

const SLOT = 100_000_000;
const script = { code: alwaysSucceedCbor, version: "V3" as const };
const policyId = resolveScriptHash(alwaysSucceedCbor, "V3");
const scriptAddress = resolvePlutusScriptAddress(script, 0);
const scriptReward = scriptHashToRewardAddress(alwaysSucceedHash, 0);
const redeemer = { data: mConStr0([]) };
const witness = { plutus: script, redeemer };
const anchor = { url: "https://example.com/a.json", dataHash: "ab".repeat(32) };
const recipient = baseAddress(2);
const drepDeposit = 500_000_000n;
const govActionDeposit = 1_000_000_000n;

/** The builder another reader makes of the JSON text of this one */
const reread = (builder: TxBuilder, live: TxBuilderLiveOptions) =>
  TxBuilder.fromJSON(JSON.parse(JSON.stringify(builder)), live);

/**
 * A preprod emulator, a funded wallet, and the steps of each scenario: build with the builder and
 * with the one read from its JSON, then submit what the second built
 */
const scene = async (funds: bigint[] = [1_000n * ADA, 20n * ADA]) => {
  const emulator = await emulatorOf("cquisitor", SLOT);
  const wallet = await walletOf();
  const address = (await wallet.getChangeAddress())!;
  const stake = (await wallet.getRewardAddresses())[0]!;
  const funded = funds.map((lovelace) => emulator.fund(address, { lovelace }));
  const live = { provider: emulator };
  const builderOf = (options: Partial<TxBuilderOptions> = {}) =>
    new TxBuilder({ network: "preprod", provider: emulator, ...options });
  const payer = () => ({
    changeAddress: address,
    utxos: emulator.utxos({ address }),
  });

  /** The two builders agree on the bytes; the result is the one of the builder read */
  const build = async (
    builder: TxBuilder,
    given: TxBuilderLiveOptions = live,
  ) => {
    const read = reread(builder, given);
    expect(read.toJSON()).toEqual(builder.toJSON());
    const snapshot = payer();
    const original = await builder.build([], { payer: snapshot });
    const built = await read.build([], { payer: snapshot });
    expect(built.tx).toBe(original.tx);
    expect(built.txHash).toBe(original.txHash);
    return built;
  };

  /** Signs and submits, and checks that the ledger holds every output the build states */
  const submit = async (built: BuiltTx) => {
    await built.sign({ signers: wallet });
    expect(await emulator.submitTx(built.signedTx!)).toBe(built.txHash);
    const held = emulator.utxos({ txHash: built.txHash });
    expect(
      held
        .sort((a, b) => a.input.outputIndex - b.input.outputIndex)
        .map((u) => [
          u.output.address,
          BigInt(u.output.amount.find((a) => a.unit === "lovelace")!.quantity),
        ]),
    ).toEqual(
      [...built.outputs]
        .sort((a, b) => a.outputIndex - b.outputIndex)
        .map((o) => [o.address, o.value.lovelace]),
    );
    return built;
  };

  const run = async (builder: TxBuilder, given?: TxBuilderLiveOptions) =>
    submit(await build(builder, given));

  /** An output put on the ledger as it is given */
  let next = 0;
  const put = (held: UTxO["output"]): UTxO => {
    const txHash = (++next).toString(16).padStart(64, "c");
    emulator.addUtxos([{ input: { txHash, outputIndex: 0 }, output: held }]);
    return emulator.utxos({ txHash })[0]!;
  };

  return {
    emulator,
    wallet,
    address,
    stake,
    funded,
    live,
    builderOf,
    payer,
    build,
    submit,
    run,
    put,
  };
};

const lovelaceOf = (utxo: UTxO) =>
  BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity);

describe("A TxBuilder read from its JSON, on TxEmulator", () => {
  it("pays with metadata, a message and a validity interval", async () => {
    const s = await scene();
    const builder = s.builderOf().add(
      output({ address: recipient, value: { lovelace: 5n * ADA } }),
      metadata({ metadataLabel: 1234, value: { order: 7, note: "paid" } }),
      message({ text: "thank you" }),
      validity({
        from: s.emulator.time - 60_000,
        until: s.emulator.time + 600_000,
      }),
    );

    const built = await s.run(builder);

    expect(built.prototype.body.ttl).toBeDefined();
    expect(built.prototype.body.validity_start_interval).toBeDefined();
    expect(built.prototype.auxiliary_data).toBeDefined();
    expect(paidTo(s.emulator, recipient)).toEqual([5n * ADA]);
  });

  it("locks with an inline datum, then spends with the script attached and through a reference script", async () => {
    const s = await scene();
    const lock = s.builderOf().add(
      output({
        label: "attached",
        address: scriptAddress,
        value: { lovelace: 10n * ADA },
        datum: { type: "inline", data: mConStr0([]) },
      }),
      output({
        label: "referenced",
        address: scriptAddress,
        value: { lovelace: 11n * ADA },
        datum: { type: "inline", data: mConStr0([]) },
      }),
    );
    await s.run(lock);
    const [first, second] = s.emulator
      .utxos({ address: scriptAddress })
      .sort((a, b) => (lovelaceOf(a) < lovelaceOf(b) ? -1 : 1));

    const attached = await s.run(
      s.builderOf().add(spend.plutus({ utxo: first!, script, redeemer })),
    );
    expect(attached.prototype.witness_set.plutus_v3_scripts).toHaveLength(1);

    const holder = s.put({
      address: recipient,
      amount: [{ unit: "lovelace", quantity: String(30n * ADA) }],
      scriptRef: resolveScriptRef(script),
    });
    const referenced = await s.run(
      s.builderOf().add(
        spend.plutus({
          utxo: second!,
          script: { reference: holder },
          redeemer,
        }),
      ),
    );
    expect(referenced.prototype.witness_set.plutus_v3_scripts).toBeUndefined();
    expect(referenced.prototype.body.reference_inputs).toHaveLength(1);
    expect(s.emulator.utxos({ address: scriptAddress })).toEqual([]);
  });

  it("mints under a Plutus policy and burns", async () => {
    const s = await scene();
    const unit = `${policyId}01`;
    await s.run(
      s
        .builderOf()
        .add(mint.plutus({ script, redeemer, assets: { "01": 5n } })),
    );
    expect(s.emulator.utxos({ unit })).toHaveLength(1);

    await s.run(
      s
        .builderOf()
        .add(mint.plutus({ script, redeemer, assets: { "01": -5n } })),
    );
    expect(s.emulator.utxos({ unit })).toEqual([]);
  });

  it("spends from a native script", async () => {
    const s = await scene();
    const native: NativeScript = {
      type: "sig",
      keyHash: deserializeAddress(s.address).pubKeyHash,
    };
    const locked = s.emulator.fund(resolveNativeScriptAddress(native, 0), {
      lovelace: 10n * ADA,
    });

    const built = await s.run(
      s
        .builderOf()
        .add(
          spend.native({ utxo: locked, script: native }),
          output({ address: recipient, value: { lovelace: 8n * ADA } }),
        ),
    );

    expect(built.prototype.witness_set.native_scripts).toHaveLength(1);
    expect(
      s.emulator.utxos({ address: resolveNativeScriptAddress(native, 0) }),
    ).toEqual([]);
  });

  it("registers and delegates stake, then withdraws a script's rewards, and a key's only when needed", async () => {
    const s = await scene([30n * ADA, 20n * ADA]);
    await s.run(
      s
        .builderOf()
        .add(
          certificate.stakeRegistration({ stake: s.stake }),
          certificate.voteDelegation({ stake: s.stake, drep: "alwaysAbstain" }),
          certificate.stakeRegistration({ stake: scriptReward, witness }),
        ),
    );

    s.emulator.setAccount({
      rewardAddress: scriptReward,
      rewards: String(3n * ADA),
    });
    const scripted = await s.run(
      s.builderOf().add(
        withdrawal.plutus({
          rewardAddress: scriptReward,
          amount: "all",
          script,
          redeemer,
        }),
      ),
    );
    expect(scripted.prototype.body.withdrawals).toEqual({
      [scriptReward]: String(3n * ADA),
    });

    // More than the wallet's UTxOs hold, so the withdrawal is needed
    s.emulator.setAccount({
      rewardAddress: s.stake,
      rewards: String(9n * ADA),
    });
    const held = s.payer().utxos.reduce((sum, u) => sum + lovelaceOf(u), 0n);
    const needed = await s.run(
      s.builderOf().add(
        withdrawal.pubKey({
          rewardAddress: s.stake,
          amount: "all",
          when: "needed",
        }),
        output({ address: recipient, value: { lovelace: held + 2n * ADA } }),
      ),
    );
    expect(needed.prototype.body.withdrawals).toEqual({
      [s.stake]: String(9n * ADA),
    });
    expect(paidTo(s.emulator, recipient)).toEqual([held + 2n * ADA]);
  });

  it("registers a DRep with the deposit of the deposits option", async () => {
    const s = await scene();
    const drep = (await s.wallet.getDRep())!.dRepIDCip105;
    const builder = s
      .builderOf({ deposits: { drepDeposit } })
      .add(certificate.drepRegistration({ drep }));
    expect(builder.toJSON().deposits).toEqual({
      drepDeposit: String(drepDeposit),
    });

    const built = await s.run(builder);

    expect(JSON.stringify(built.prototype.body.certs)).toContain(
      String(drepDeposit),
    );
  });

  it("proposes and votes", async () => {
    const s = await scene([govActionDeposit + 1_000n * ADA, 20n * ADA]);
    const drep = (await s.wallet.getDRep())!.dRepIDCip105;
    const deposits = { drepDeposit, govActionDeposit };
    s.emulator.setAccount({ rewardAddress: s.stake });
    s.emulator.setDRep({ drepId: drep });

    const proposed = await s.run(
      s
        .builderOf({ deposits })
        .add(proposal.info({ rewardAccount: s.stake, anchor })),
    );
    expect(proposed.prototype.body.voting_proposals).toHaveLength(1);

    const voted = await s.run(
      s.builderOf({ deposits }).add(
        vote({
          voter: { drep },
          votes: [
            { action: { txHash: proposed.txHash, index: 0 }, vote: "yes" },
          ],
        }),
      ),
    );
    expect(voted.prototype.body.voting_procedures).toHaveLength(1);
  });

  it("donates to the treasury", async () => {
    const s = await scene();
    const built = await s.run(s.builderOf().add(donation({ amount: ADA })));
    expect(built.prototype.body.donation).toBe(String(ADA));
  });

  it("puts up the collateral given, with its return", async () => {
    const s = await scene([1_000n * ADA, 20n * ADA]);
    const [, small] = s.funded;
    const builder = s
      .builderOf()
      .add(
        mint.plutus({ script, redeemer, assets: { "01": 1n } }),
        collateral({ utxo: small! }),
        collateralReturn({ address: recipient }),
      );

    const built = await s.run(builder);

    expect(built.collateral!.inputs.map((u) => u.txHash)).toEqual([
      small!.input.txHash,
    ]);
    expect(built.collateral!.return!.address).toBe(recipient);
  });

  it("sends the change to the output marked for it", async () => {
    const s = await scene();
    const builder = s.builderOf().add(
      spend.pubKey({ utxo: s.funded[0]! }),
      output({ address: alice, value: { lovelace: 3n * ADA } }),
      output({
        label: "rest",
        address: bob,
        value: { lovelace: 2n * ADA },
        change: true,
      }),
    );

    const built = await s.run(builder);

    expect(paidTo(s.emulator, alice)).toEqual([3n * ADA]);
    const [rest] = paidTo(s.emulator, bob);
    expect(rest).toBeGreaterThan(2n * ADA);
    expect(built.outputs.map((o) => o.address)).toContain(bob);
  });

  it("takes the three named strategies given again", async () => {
    const s = await scene([1_000n * ADA, 50n * ADA, 20n * ADA]);
    const coinSelection: CoinSelector = {
      name: "everything",
      options: { order: "as given" },
      selectInputs: ({ candidates }) => candidates,
    };
    const collateralSelection = {
      name: "smallest-that-covers",
      selectCollateral: ({ candidates }) =>
        [...candidates]
          .sort((a, b) => (a.value.lovelace < b.value.lovelace ? -1 : 1))
          .slice(0, 1),
    } satisfies TxBuilderOptions["collateralSelection"];
    const changeSelection = {
      name: "set-aside",
      options: { lovelace: 2_000_000 },
      selectChange: () => ({
        create: [{ address: bob, value: { lovelace: 2n * ADA } }],
      }),
    } satisfies TxBuilderOptions["changeSelection"];
    const strategies = {
      coinSelection,
      collateralSelection,
      changeSelection,
    };
    const builder = s
      .builderOf(strategies)
      .add(
        mint.plutus({ script, redeemer, assets: { "01": 1n } }),
        output({ address: alice, value: { lovelace: 3n * ADA } }),
      );
    expect(builder.toJSON()).toMatchObject({
      coinSelection: { name: "everything", options: { order: "as given" } },
      collateralSelection: { name: "smallest-that-covers" },
      changeSelection: {
        name: "set-aside",
        options: { lovelace: 2_000_000 },
      },
    });

    const built = await s.run(builder, { ...s.live, ...strategies });

    expect(built.selectedInputs).toHaveLength(3);
    expect(built.collateral!.inputs.map((u) => u.txHash)).toEqual([
      s.funded[2]!.input.txHash,
    ]);
    expect(paidTo(s.emulator, bob)).toEqual([2n * ADA]);
  });

  it("builds the same without a provider when it was made with what chain() read", async () => {
    const s = await scene();
    const chain = await s.builderOf().chain();
    const builder = s
      .builderOf(chain)
      .add(
        mint.plutus({ script, redeemer, assets: { "01": 1n } }),
        output({ address: alice, value: { lovelace: 3n * ADA } }),
      );
    expect(builder.toJSON()).toMatchObject({
      network: "preprod",
      params: chain.params,
      costModels: chain.costModels,
    });

    // The JSON alone: no provider to read anything from
    const built = await s.run(builder, {});

    expect(built.prototype.body.script_data_hash).toBeDefined();
    expect(paidTo(s.emulator, alice)).toEqual([3n * ADA]);
  });

  it("keeps a network config with the emulator's slot clock", async () => {
    const s = await scene();
    const clock = s.emulator.slotConfig;
    // The emulator's clock from another anchor: the same slots, not the public network's config
    const network: NetworkConfig = {
      name: "preprod",
      networkId: 0,
      slotConfig: {
        ...clock,
        zeroSlot: clock.zeroSlot + 1_000,
        zeroTime: clock.zeroTime + 1_000 * clock.slotLength,
      },
    };
    const builder = s
      .builderOf({ network })
      .add(
        output({ address: recipient, value: { lovelace: 5n * ADA } }),
        validity({ until: s.emulator.time + 600_000 }),
      );
    expect(builder.toJSON().network).toEqual(network);

    const built = await s.run(builder);

    expect(built.prototype.body.ttl).toBe(String(SLOT + 600));
    expect(paidTo(s.emulator, recipient)).toEqual([5n * ADA]);
  });
});

describe.each(VALIDATORS)("A plan of a builder read from JSON (%s)", (v) => {
  it("runs to its end", async () => {
    const { builder, provider, emulator, wallet } = await stepSetup(v);
    const read = reread(builder.add(payTo(alice, 5n * ADA)), {
      provider,
      evaluator: emulator,
    });
    expect(read.toJSON().planDefaults).toEqual(FAST);

    const plan = await read.plan([], { payer: wallet });
    await plan.run();

    expect(plan.status).toBe("final");
    expect(paidTo(emulator, alice)).toEqual([5n * ADA]);
  });

  it("resumes its record from the store and the id given again", async () => {
    const { builder, provider, emulator, wallet } = await stepSetup(v);
    const store = memoryPlanStore();
    const live = { provider, evaluator: emulator, store };
    const text = JSON.stringify(builder.add(payTo(alice, 5n * ADA)));
    const read = () => TxBuilder.fromJSON(JSON.parse(text), live);
    const id = "order-1";

    const first = await read().plan([], { id, payer: wallet });
    await first.run({ waitFor: "sent", submitter: swallowing() });
    const { txHash } = first.step("main");

    const again = await read().plan([], { id, payer: wallet });
    expect(again.step("main").txHash).toBe(txHash);
    const resumed = await read().resume(id, { payer: wallet });
    await resumed.run();

    expect(resumed.status).toBe("final");
    expect(resumed.step("main").txHash).toBe(txHash);
    expect(paidTo(emulator, alice)).toEqual([5n * ADA]);
  });
});

/** One process: it describes the transaction and hands on the text alone */
const writeOrder = () =>
  JSON.stringify(
    new TxBuilder({ network: "preprod" }).add(
      output({ address: recipient, value: { lovelace: 5n * ADA } }),
    ),
  );

/** Another: its own chain, provider and wallet, and nothing but the text */
const payOrder = async (text: string) => {
  const provider = await TxEmulator.create({
    validator: "cquisitor",
    network: "preprod",
  });
  const wallet = new MeshWallet({
    networkId: 0,
    key: { type: "mnemonic", words: Array(24).fill("solution") },
  });
  await wallet.init();
  provider.fund((await wallet.getChangeAddress())!, { lovelace: 100n * ADA });
  const builder = TxBuilder.fromJSON(JSON.parse(text), { provider });
  const plan = await builder.plan([], { payer: wallet });
  await plan.run({ pollMs: 10 });
  return { provider, plan };
};

describe("A TxBuilder's JSON in another process", () => {
  it("is built, signed and paid from the text alone", async () => {
    const { provider, plan } = await payOrder(writeOrder());

    // The default depth is not reached on a chain that stands still: in a block is where run ends
    expect(plan.step("main").status).toBe("included");
    expect(paidTo(provider, recipient)).toEqual([5n * ADA]);
  });
});
