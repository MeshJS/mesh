import {
  IEvaluator,
  mConStr0,
  ScriptEvaluationError,
  UTxO,
} from "@meshsdk/core";
import {
  OfflineEvaluatorScalus,
  resolvePlutusScriptAddress,
} from "@meshsdk/core-cst";
import { ScalusEmulator } from "@meshsdk/scalus-emulator";
import { MeshWallet } from "@meshsdk/wallet";

import {
  Assets,
  BuildEvent,
  BuiltTxData,
  mint,
  output,
  OutputDatum,
  OutputScript,
  spend,
  TxBuilder,
  TxBuildError,
  TxPart,
  validity,
} from "../../src/tx-builder";
import {
  alwaysFailCbor,
  alwaysSucceedCbor,
  alwaysSucceedHash,
  baseAddress,
} from "../test-util";
import { asMesh } from "./utxo-util";

/** The emulator's ledger is a preview one */
const network = "preview";
const plutusScript = { code: alwaysSucceedCbor, version: "V3" as const };
const failingScript = { code: alwaysFailCbor, version: "V3" as const };
/** Succeeds in a transaction whose fee is 500 000 lovelace at most */
const feeBoundScript = {
  code: "582a01010025333573466e24dd69aba1357446ae88d5d11aab9e37546ae84d55cf1baa0014830210f4526161",
  version: "V3" as const,
};
const lovelace = (quantity: bigint): Assets => ({ lovelace: quantity });
const unitInline: OutputDatum = {
  type: "inline",
  data: { type: "CBOR", content: "d87980" },
};
const plutusRef: OutputScript = {
  type: "plutus",
  version: "V3",
  code: alwaysSucceedCbor,
  hash: alwaysSucceedHash,
};
/** Execution units as a built redeemer reports them */
const bigUnits = (units: { mem: number; steps: number }) => ({
  mem: BigInt(units.mem),
  steps: BigInt(units.steps),
});
const fundsHash = "0".repeat(64);
const collateralHash = "1".repeat(64);
const lockedHash = "2".repeat(64);
const refScriptHash = "3".repeat(64);
const failingHash = "4".repeat(64);
const smallHash = "5".repeat(64);

const expectBuildError = async (build: Promise<unknown>, code: string) => {
  try {
    await build;
  } catch (error) {
    expect(error).toBeInstanceOf(TxBuildError);
    expect((error as TxBuildError).code).toBe(code);
    return error as TxBuildError;
  }
  throw new Error(`expected a ${code} error`);
};

/*
 * Script spends built with the builder's default evaluator and with each evaluator Mesh ships,
 * signed and submitted to the emulator, whose ledger rules check the execution units.
 */
describe("TxBuilder's evaluators on the emulator", () => {
  let provider: ScalusEmulator;
  let wallet: MeshWallet;
  let address: string;
  let walletUtxos: UTxO[];

  const submit = async (built: BuiltTxData) =>
    provider.submitTx(await wallet.signTx(built.tx));
  const unlock = (exUnits?: { mem: number; steps: number }) =>
    spend.plutus({
      utxo: { txHash: lockedHash, outputIndex: 0 },
      script: { reference: { txHash: refScriptHash, outputIndex: 0 } },
      redeemer: { data: mConStr0([]), ...(exUnits && { exUnits }) },
      label: "unlock",
    });
  const unlockFailing = (exUnits?: { mem: number; steps: number }) =>
    spend.plutus({
      utxo: { txHash: failingHash, outputIndex: 0 },
      script: failingScript,
      redeemer: { data: mConStr0([]), ...(exUnits && { exUnits }) },
      label: "fails",
    });
  const build = (builder: TxBuilder, parts: TxPart[]) =>
    builder.build(parts, {
      payer: { changeAddress: address, utxos: walletUtxos },
    });

  beforeEach(async () => {
    wallet = new MeshWallet({
      networkId: 0,
      key: { type: "mnemonic", words: Array(24).fill("solution") },
    });
    await wallet.init();
    address = (await wallet.getChangeAddress())!;
    provider = await ScalusEmulator.create(
      [
        {
          txHash: fundsHash,
          outputIndex: 0,
          address,
          value: lovelace(10_000_000_000n),
        },
        {
          txHash: collateralHash,
          outputIndex: 0,
          address,
          value: lovelace(5_000_000n),
        },
        {
          txHash: lockedHash,
          outputIndex: 0,
          address: resolvePlutusScriptAddress(plutusScript, 0),
          value: lovelace(20_000_000n),
          datum: unitInline,
        },
        {
          txHash: refScriptHash,
          outputIndex: 0,
          address,
          value: lovelace(20_000_000n),
          script: plutusRef,
        },
        {
          txHash: failingHash,
          outputIndex: 0,
          address: resolvePlutusScriptAddress(failingScript, 0),
          value: lovelace(20_000_000n),
          datum: unitInline,
        },
        {
          txHash: smallHash,
          outputIndex: 0,
          address,
          value: lovelace(1_500_000n),
        },
      ].map(asMesh),
    );
    // The wallet's UTxOs to pay from, without the reference script output
    walletUtxos = (await provider.fetchAddressUTxOs(address)).filter(
      (utxo) => !utxo.output.scriptRef && utxo.input.txHash !== smallHash,
    );
  });

  const evaluators: [
    string,
    (provider: ScalusEmulator) => IEvaluator,
    boolean,
  ][] = [
    [
      "OfflineEvaluatorScalus",
      (p) => new OfflineEvaluatorScalus(p, "preview"),
      true,
    ],
    ["ScalusEmulator", (p) => p, false],
  ];

  it.each(evaluators)(
    "builds for a payer that cannot cover the fee estimated before evaluation with %s",
    async (_, make) => {
      const [small] = (await provider.fetchAddressUTxOs(address)).filter(
        (utxo) => utxo.input.txHash === smallHash,
      );
      const built = await new TxBuilder({
        network,
        provider,
        evaluator: make(provider),
      }).build(
        [
          unlock(),
          output({ address: baseAddress(2), value: lovelace(20_000_000n) }),
        ],
        { payer: { changeAddress: address, utxos: [small!] } },
      );
      expect(built.fee).toBeLessThan(400_000n);
      expect(await submit(built)).toBe(built.txHash);
    },
  );

  it.each(evaluators)(
    "builds with a script that refuses the fee estimated before evaluation with %s",
    async (_, make) => {
      const events: BuildEvent[] = [];
      const built = await new TxBuilder({
        network,
        provider,
        evaluator: make(provider),
      }).build(
        mint.plutus({
          script: feeBoundScript,
          assets: { aa: 1n },
          redeemer: { data: mConStr0([]) },
        }),
        {
          payer: { changeAddress: address, utxos: walletUtxos },
          trace: (event) => events.push(event),
        },
      );
      const fees = events.flatMap((each) =>
        each.type === "round" ? [each.fee] : [],
      );
      expect(fees.some((fee) => fee > 500_000n)).toBe(true);
      expect(built.fee).toBeLessThan(500_000n);
      expect(await submit(built)).toBe(built.txHash);
    },
  );

  it.each(evaluators)(
    "builds a script spend the ledger accepts with %s",
    async (_, make, local) => {
      const evaluator = make(provider);
      const evaluateTx = jest.spyOn(evaluator, "evaluateTx");
      const built = await build(
        new TxBuilder({ network, provider, evaluator }),
        [unlock()],
      );
      expect(built.redeemers[0]!.exUnits.mem).toBeGreaterThan(0n);
      expect(evaluateTx).toHaveBeenCalled();
      // One that does not take the builder's UTxOs resolves the inputs from the emulator
      for (const [, utxos, txs] of evaluateTx.mock.calls) {
        expect(txs).toEqual([]);
        if (local) expect(utxos!.length).toBeGreaterThan(0);
        else expect(utxos).toEqual([]);
      }
      expect(await submit(built)).toBe(built.txHash);
    },
  );

  it("evaluates with the UTxOs it holds, the provider asked only for the outputs parts name", async () => {
    const fetchUTxOs = jest.spyOn(provider, "fetchUTxOs");
    const builder = new TxBuilder({ network, provider });
    expect(builder.evaluator).toBeInstanceOf(OfflineEvaluatorScalus);
    const built = await build(builder, [unlock()]);

    expect(built.collateral!.inputs.length).toBeGreaterThan(0);
    // Once each for the script input and the reference script; never for the wallet's UTxOs
    expect(fetchUTxOs.mock.calls.map(([hash]) => hash).sort()).toEqual(
      [lockedHash, refScriptHash].sort(),
    );
    expect(await submit(built)).toBe(built.txHash);
  });

  it("reports a failing script, and takes stated units without evaluation after `evaluator: null`", async () => {
    const error = (await expectBuildError(
      build(new TxBuilder({ network, provider }), [unlockFailing()]),
      "EVALUATION_FAILED",
    )) as TxBuildError<"EVALUATION_FAILED">;
    // The one failed script names the part; the evaluator's error is the cause
    expect(error).toMatchObject({ part: "spend", label: "fails" });
    const { cause } = error;
    expect(ScriptEvaluationError.is(cause)).toBe(true);
    expect(error.message).toBe(
      `spend "fails": script evaluation failed: ${(cause as Error).message}`,
    );
    expect((cause as Error).message).toContain("failed");
    expect(error.details.failures).toHaveLength(1);
    expect(error.details.failures[0]).toMatchObject({
      tag: "SPEND",
      part: "spend",
      label: "fails",
    });

    const stated = { mem: 100_000, steps: 100_000_000 };
    const built = await build(
      new TxBuilder({ network, provider, evaluator: null }),
      [unlockFailing(stated)],
    );
    expect(built.redeemers[0]!.exUnits).toEqual(bigUnits(stated));
  });

  it("evaluates a transaction with a validity interval on the builder's network clock", async () => {
    const parts = [
      unlock(),
      validity({
        // An hour after the emulator's slot
        invalidHereafter: provider.emulator.getSlot() + 3600,
      }),
    ];
    const builder = new TxBuilder({ network, provider });
    expect(builder.evaluator).toBeInstanceOf(OfflineEvaluatorScalus);
    const built = await build(builder, parts);
    expect(built.redeemers[0]!.exUnits.mem).toBeGreaterThan(0n);
    expect(await submit(built)).toBe(built.txHash);
  });

  it("checks units stated on a redeemer with the default evaluator", async () => {
    const tooLow = { mem: 7, steps: 7 };
    const error = await expectBuildError(
      build(new TxBuilder({ network, provider }), [unlock(tooLow)]),
      "EXUNITS_TOO_LOW",
    );
    const { needed, given } = (error as TxBuildError<"EXUNITS_TOO_LOW">)
      .details;
    expect(given).toEqual({ mem: 7, steps: 7 });
    expect(needed.mem).toBeGreaterThan(7);

    const enough = {
      mem: Number(needed.mem) + 1000,
      steps: Number(needed.steps) + 1000,
    };
    const built = await build(new TxBuilder({ network, provider }), [
      unlock(enough),
    ]);
    expect(built.redeemers[0]!.exUnits).toEqual(bigUnits(enough));

    const unchecked = await build(
      new TxBuilder({ network, provider, evaluator: null }),
      [unlock(tooLow)],
    );
    expect(unchecked.redeemers[0]!.exUnits).toEqual(bigUnits(tooLow));
    expect(await submit(built)).toBe(built.txHash);
  });
});
