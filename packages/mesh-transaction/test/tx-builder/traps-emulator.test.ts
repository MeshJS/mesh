import { mConStr0 } from "@meshsdk/core";
import { resolvePlutusScriptAddress } from "@meshsdk/core-cst";
import { ScalusEmulator } from "@meshsdk/scalus-emulator";
import { MeshWallet } from "@meshsdk/wallet";

import {
  Assets,
  BuiltTxData,
  collateral,
  output,
  OutputDatum,
  OutputScript,
  referenceInput,
  spend,
  TxBuilder,
  TxPart,
  Utxo,
} from "../../src/tx-builder";
import { alwaysSucceedCbor, alwaysSucceedHash } from "../test-util";
import { asMesh } from "./utxo-util";

// The always-succeeding validator in each form its code may take
const double = alwaysSucceedCbor;
const single = double.slice(4);
const flat = single.slice(4);
/** The emulator's ledger is a preview one */
const network = "preview";
const plutusScript = { code: double, version: "V3" as const };
const scriptAddress = resolvePlutusScriptAddress(plutusScript, 0);
const lovelace = (n: number): Assets => ({ lovelace: BigInt(n) * 1_000_000n });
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

/*
 * Transactions the builder used to get wrong without an error of its own, built against the
 * emulator, signed and submitted to it: its ledger rules check what the builder made of them.
 */
describe("TxBuilder's input traps on the emulator", () => {
  let wallet: MeshWallet;
  let address: string;

  beforeAll(async () => {
    wallet = new MeshWallet({
      networkId: 0,
      key: { type: "mnemonic", words: Array(24).fill("solution") },
    });
    await wallet.init();
    address = (await wallet.getChangeAddress())!;
  });

  let next = 0;
  const at = (addr: string, ada: number, extra: Partial<Utxo> = {}): Utxo => ({
    txHash: (++next).toString(16).padStart(64, "0"),
    outputIndex: 0,
    address: addr,
    value: lovelace(ada),
    ...extra,
  });
  const locked = (ada = 10) => at(scriptAddress, ada, { datum: unitInline });
  const keyOf = (u: Utxo) => `${u.txHash}#${u.outputIndex}`;
  const outRefs = (
    inputs?: { transaction_id: string; index: number }[] | null,
  ) => (inputs ?? []).map((i) => `${i.transaction_id}#${i.index}`);

  const emulatorWith = (utxos: Utxo[]) =>
    ScalusEmulator.create(utxos.map(asMesh));
  const build = async (
    emulator: ScalusEmulator,
    parts: TxPart[],
    fee?: bigint,
  ) =>
    new TxBuilder({ network, provider: emulator, evaluator: emulator }).build(
      parts,
      {
        payer: {
          changeAddress: address,
          utxos: await emulator.fetchAddressUTxOs(address),
        },
        ...(fee !== undefined && { fee }),
      },
    );
  // The ledger accepts the signed transaction under the hash the builder gave it
  const submit = async (emulator: ScalusEmulator, built: BuiltTxData) =>
    expect(await emulator.submitTx(await wallet.signTx(built.tx))).toBe(
      built.txHash,
    );
  const unlock = (
    utxo: Utxo,
    script: Parameters<typeof spend.plutus>[0]["script"],
  ) => spend.plutus({ utxo, script, redeemer: { data: mConStr0([]) } });

  it.each([
    ["its single CBOR wrapping", single],
    ["the flat program", flat],
  ])(
    "spends an output locked by a blueprint's script given as %s",
    async (_, code) => {
      const lock = locked();
      const emulator = await emulatorWith([at(address, 100), lock]);
      const built = await build(emulator, [
        unlock(lock, { code, version: "V3" }),
      ]);

      await submit(emulator, built);
    },
  );

  it("neither spends nor puts up the UTxOs the parts read", async () => {
    const oracle = at(address, 1000);
    const holder = at(address, 20, { script: plutusRef });
    const lock = locked();
    const emulator = await emulatorWith([
      oracle,
      holder,
      at(address, 50),
      at(address, 5),
      lock,
    ]);
    const built = await build(emulator, [
      unlock(lock, { reference: holder }),
      referenceInput({ utxo: oracle }),
      output({ address, value: { lovelace: 30_000_000n } }),
    ]);

    const { body } = built.prototype;
    expect(outRefs(body.reference_inputs).sort()).toEqual(
      [keyOf(oracle), keyOf(holder)].sort(),
    );
    for (const read of [oracle, holder]) {
      expect(outRefs(body.inputs)).not.toContain(keyOf(read));
      expect(outRefs(body.collateral)).not.toContain(keyOf(read));
    }
    await submit(emulator, built);
  });

  it("selects a collateral part's UTxO for payment unless the payer leaves it out", async () => {
    const putUp = at(address, 50);
    const [first, second] = [locked(), locked()];
    const emulator = await emulatorWith([
      putUp,
      at(address, 40),
      first,
      second,
    ]);
    const parts = (lock: Utxo): TxPart[] => [
      unlock(lock, plutusScript),
      collateral({ utxo: putUp }),
      output({ address, value: { lovelace: 30_000_000n } }),
    ];
    const builder = new TxBuilder({
      network,
      provider: emulator,
      evaluator: emulator,
    });
    const utxos = await emulator.fetchAddressUTxOs(address);

    // Refused by the filter, or left out of the payer's UTxOs: the other UTxO pays
    const refused = await builder.build(parts(first), {
      payer: { changeAddress: address, utxos },
      canSelect: (utxo) => keyOf(utxo) !== keyOf(putUp),
    });
    const leftOut = await builder.build(parts(first), {
      payer: {
        changeAddress: address,
        utxos: utxos.filter(({ input }) => input.txHash !== putUp.txHash),
      },
    });
    for (const { prototype } of [refused, leftOut]) {
      expect(outRefs(prototype.body.collateral)).toEqual([keyOf(putUp)]);
      expect(outRefs(prototype.body.inputs)).not.toContain(keyOf(putUp));
    }
    await submit(emulator, refused);

    // Among the payer's UTxOs it is selected as any other, here as the largest
    const spent = await build(emulator, parts(second));
    expect(outRefs(spent.prototype.body.collateral)).toEqual([keyOf(putUp)]);
    expect(outRefs(spent.prototype.body.inputs)).toContain(keyOf(putUp));
    await submit(emulator, spent);
  });

  it("builds a script spend with a given fee the final transaction allows", async () => {
    const lock = locked();
    const emulator = await emulatorWith([at(address, 100), lock]);
    const built = await build(
      emulator,
      [unlock(lock, plutusScript)],
      1_000_000n,
    );

    expect(built.fee).toBe(1_000_000n);
    expect(built.prototype.body.fee).toBe("1000000");
    await submit(emulator, built);
  });
});
