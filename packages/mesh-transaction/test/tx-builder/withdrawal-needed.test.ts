import type { IFetcher, Protocol } from "@meshsdk/core";
import { DEFAULT_PROTOCOL_PARAMETERS } from "@meshsdk/core";
import { keyHashToRewardAddress } from "@meshsdk/core-cst";

import type {
  BuildOptions,
  BuiltTxData,
  OutputParams,
  PartsInput,
  TxBuildErrorCode,
  Utxo,
} from "../../src/tx-builder";
import {
  output,
  spend,
  TxBuilder,
  TxBuildError,
  TxPartError,
  withdrawal,
} from "../../src/tx-builder";
import { baseAddress, keyHashHex, mockTokenUnit } from "../test-util";

const network = "preprod";
const params: Protocol = { ...DEFAULT_PROTOCOL_PARAMETERS };
const wallet = baseAddress(1);
const recipient = baseAddress(2);
const stakeOf = (n: number) => keyHashToRewardAddress(keyHashHex(n), 0);
const stake = stakeOf(5);
const other = stakeOf(6);
const third = stakeOf(7);

const ada = (n: number) => BigInt(Math.round(n * 1_000_000));
let nextHash = 0xb00;
const utxo = (lovelace: bigint, tokens: Record<string, bigint> = {}): Utxo => ({
  txHash: (++nextHash).toString(16).padStart(64, "f"),
  outputIndex: 0,
  address: wallet,
  value: { lovelace, ...tokens },
});
const keyOf = (u: Utxo) => `${u.txHash}#${u.outputIndex}`;
const keysOf = (utxos: readonly Utxo[]) => utxos.map(keyOf);
const pay = (n: number, tokens: Record<string, bigint> = {}) =>
  output({ address: recipient, value: { lovelace: ada(n), ...tokens } });
const needed = (amount: bigint | "all", rewardAddress = stake) =>
  withdrawal.pubKey({ rewardAddress, amount, when: "needed" });

/** A builder; with rewards, one whose provider knows what each account holds */
const builderOf = (rewards?: Record<string, string>) =>
  new TxBuilder({
    network,
    params,
    ...(rewards && {
      provider: {
        fetchAccountInfo: async (address: string) => ({
          active: true,
          balance: "0",
          rewards: rewards[address] ?? "0",
          withdrawals: "0",
        }),
      } as unknown as IFetcher,
    }),
  });
const build = (
  parts: PartsInput,
  utxos: Utxo[],
  options: Omit<BuildOptions, "payer"> = {},
  builder = builderOf(),
) =>
  builder.build(parts, {
    payer: { changeAddress: wallet, utxos },
    ...options,
  });
const withdrawn = (built: BuiltTxData) => built.prototype.body.withdrawals;

const expectCode = async <C extends TxBuildErrorCode>(
  run: () => Promise<unknown>,
  code: C,
): Promise<TxBuildError<C>> => {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(TxBuildError);
    expect((error as TxBuildError).code).toBe(code);
    return error as TxBuildError<C>;
  }
  throw new Error("expected an error");
};

describe('withdrawal.pubKey with when: "needed"', () => {
  it("is left out of a transaction the payer's UTxOs pay for", async () => {
    const own = [utxo(ada(10))];
    const built = await build([pay(5), needed(ada(3))], own);
    expect(withdrawn(built)).toBeUndefined();
    expect(built.parts.map((part) => part.kind)).not.toContain("withdrawal");
    expect(built.signers.keys.map(({ roles }) => roles)).toEqual([["input"]]);
    // As if the part was not there
    expect(built.tx).toBe((await build(pay(5), own)).tx);
    // Without `when` the transaction always has it
    const always = withdrawal.pubKey({
      rewardAddress: stake,
      amount: ada(3),
    });
    expect(withdrawn(await build([pay(5), always], own))).toEqual({
      [stake]: "3000000",
    });
  });

  it("is in the transaction when they do not, with the key that signs for it", async () => {
    const built = await build([pay(11), needed(ada(3))], [utxo(ada(10))]);
    expect(withdrawn(built)).toEqual({ [stake]: "3000000" });
    expect(built.signers.keys).toContainEqual({
      keyHash: keyHashHex(5),
      roles: ["withdrawal"],
    });
    const change = built.change.reduce((n, u) => n + u.value.lovelace, 0n);
    expect(change).toBe(ada(2) - built.fee);
  });

  it("looks the balance up, and leaves an empty account out", async () => {
    const own = [utxo(ada(10))];
    const builder = builderOf({ [stake]: "3000000" });
    expect(
      withdrawn(await build([pay(11), needed("all")], own, {}, builder)),
    ).toEqual({ [stake]: "3000000" });
    const parts = [pay(11), needed("all", other), needed(0n, third)];
    await expectCode(
      () => build(parts, own, {}, builder),
      "INSUFFICIENT_FUNDS",
    );
    expect(
      withdrawn(await build([...parts, needed("all")], own, {}, builder)),
    ).toEqual({ [stake]: "3000000" });
  });

  it("is taken one after another, in the order of the parts, as many as it takes", async () => {
    const three = [
      needed(ada(3), third),
      needed(ada(2), other),
      needed(ada(9)),
    ];
    const taken = async (n: number) =>
      Object.keys(
        withdrawn(await build([...three, pay(n)], [utxo(ada(10))])) ?? {},
      ).sort();
    expect(await taken(8)).toEqual([]);
    expect(await taken(11)).toEqual([third]);
    expect(await taken(13.5)).toEqual([third, other].sort());
    expect(await taken(20)).toEqual([third, other, stake].sort());
    const short = await expectCode(
      () => build([...three, pay(30)], [utxo(ada(10))]),
      "INSUFFICIENT_FUNDS",
    );
    // What is missing with all of them
    expect(short.details.unit).toBe("lovelace");
    expect(short.details.missing).toBeLessThan(ada(8));
  });

  it("comes before the UTxOs to take last, and goes with them only when they need it", async () => {
    const [own, reserve] = [utxo(ada(10)), utxo(ada(20))];
    const canSelect = (u: Utxo) =>
      keyOf(u) === keyOf(reserve) ? "last" : true;
    const parts = (n: number) => [pay(n), needed(ada(3))];
    const of = async (n: number) => {
      const built = await build(parts(n), [own, reserve], { canSelect });
      return [keysOf(built.selectedInputs).length, withdrawn(built)];
    };
    expect(await of(5)).toEqual([1, undefined]);
    expect(await of(11)).toEqual([1, { [stake]: "3000000" }]);
    expect(await of(25)).toEqual([2, undefined]);
    expect(await of(31)).toEqual([2, { [stake]: "3000000" }]);
  });

  it("is taken when as many UTxOs as it takes do not fit", async () => {
    const own = Array.from({ length: 60 }, () => utxo(ada(1)));
    const small = new TxBuilder({
      network,
      params: { ...params, maxTxSize: 1_200 },
    });
    const parts = [pay(45), needed(ada(30))];
    const error = await expectCode(
      () => build(parts[0]!, own, {}, small),
      "TX_TOO_LARGE",
    );
    expect(error.details.cause).toBe("selection");
    const built = await build(parts, own, {}, small);
    expect(withdrawn(built)).toEqual({ [stake]: "30000000" });
    expect(built.selectedInputs.length).toBeLessThan(20);
    // The size error stands when it does not do either
    const still = await expectCode(
      () => build([pay(58), needed(ada(1.5))], own, {}, small),
      "TX_TOO_LARGE",
    );
    expect(still.details.cause).toBe("selection");
  });

  it("is taken when the tokens of the inputs do not fit in the change output, and so are UTxOs to take last", async () => {
    const holders = Array.from({ length: 3 }, (_, i) =>
      utxo(
        ada(40),
        Object.fromEntries(
          Array.from({ length: 80 }, (_, k) => [
            mockTokenUnit(1_000 * (i + 1) + k),
            1n,
          ]),
        ),
      ),
    );
    const own = utxo(ada(5));
    const parts = [
      pay(50),
      output({ address: wallet, value: {}, change: true }),
    ];
    await expectCode(() => build(parts, [own, ...holders]), "VALUE_TOO_LARGE");
    const helped = await build([...parts, needed(ada(48))], [own, ...holders]);
    expect(withdrawn(helped)).toEqual({ [stake]: "48000000" });
    expect(keysOf(helped.selectedInputs)).toEqual([keyOf(own)]);

    const last = utxo(ada(60));
    const lasting = await build(parts, [own, ...holders, last], {
      canSelect: (u) => (keyOf(u) === keyOf(last) ? "last" : true),
    });
    expect(keysOf(lasting.selectedInputs)).toContain(keyOf(last));
    expect(lasting.change).toHaveLength(1);
  });

  it("is of no use for a token that is missing", async () => {
    const token = mockTokenUnit(1);
    const error = await expectCode(
      () => build([pay(2, { [token]: 5n }), needed(ada(9))], [utxo(ada(10))]),
      "INSUFFICIENT_FUNDS",
    );
    expect(error.details).toMatchObject({ unit: token, missing: 5n });
  });

  it("is asked of coinSelection only in the tries that have it", async () => {
    const needs: bigint[] = [];
    const built = await build(
      [pay(11), needed(ada(3))],
      [utxo(ada(10)), utxo(ada(1), { [mockTokenUnit(2)]: 1n })],
      {
        coinSelection: ({ need, candidates }) => {
          needs.push(need.lovelace!);
          return candidates.filter((u) => u.value.lovelace === ada(10));
        },
      },
    );
    expect(withdrawn(built)).toEqual({ [stake]: "3000000" });
    expect(built.selectedInputs).toHaveLength(1);
    expect(needs[0]).toBeGreaterThanOrEqual(ada(11));
    expect(needs.at(-1)).toBeLessThan(ada(10));
  });

  it("is not made for change that goes to another address", async () => {
    const theirs = spend.pubKey({
      utxo: { ...utxo(ada(3)), address: recipient },
    });
    const shop = (n: number, extra: Partial<OutputParams> = {}) =>
      output({ address: recipient, value: { lovelace: ada(n) }, ...extra });
    const own = [utxo(ada(20))];
    const error = await expectCode(
      () => build([theirs, shop(2.9, { change: true }), needed(ada(700))], own),
      "INSUFFICIENT_FUNDS",
    );
    expect(error.details.missing).toBeLessThan(ada(1));
    expect(error.message).toMatch(/no withdrawal with when: "needed" is made/);
    // Nor when it is for the size of the transaction, and never missed where it is not needed
    const built = await build(
      [theirs, shop(2, { change: true }), needed(ada(700))],
      own,
    );
    expect(withdrawn(built)).toBeUndefined();
    expect(built.outputs[0]!.value.lovelace).toBe(ada(3) - built.fee);
    // Without the mark, or to an output of the payer's, it comes back to the payer
    for (const back of [
      [],
      [output({ address: wallet, value: {}, change: true })],
    ]) {
      const paid = await build(
        [theirs, shop(2.9), ...back, needed(ada(700))],
        [],
      );
      expect(withdrawn(paid)).toEqual({ [stake]: "700000000" });
      const change = paid.change.reduce((n, u) => n + u.value.lovelace, 0n);
      expect(change).toBe(ada(700.1) - paid.fee);
    }
  });

  it("goes with the rest of the change to another address only as the payer's funds may", async () => {
    const theirs = spend.pubKey({
      utxo: { ...utxo(ada(3)), address: recipient },
    });
    const send = (payerFunds: boolean, amount = needed(ada(700))) =>
      build([theirs, pay(2.9), amount], [], {
        changeSelection: () => ({ rest: { address: recipient, payerFunds } }),
      });
    const error = await expectCode(() => send(false), "INVALID_SELECTION");
    expect(error.details).toEqual({ reason: "payerFunds", address: recipient });
    expect(error.message).toMatch(/rewards were withdrawn because/);
    for (const built of [
      await send(true),
      // Asked for outright it is the application's to send
      await send(
        false,
        withdrawal.pubKey({ rewardAddress: stake, amount: ada(700) }),
      ),
    ]) {
      expect(withdrawn(built)).toEqual({ [stake]: "700000000" });
      expect(built.change).toEqual([]);
    }
  });

  it("counts an account that a transaction of after withdraws from as empty", async () => {
    const builder = builderOf({ [stake]: "3000000", [other]: "3000000" });
    const first = await build(
      [pay(11), needed("all")],
      [utxo(ada(10))],
      {},
      builder,
    );
    expect(withdrawn(first)).toEqual({ [stake]: "3000000" });
    for (const amount of ["all", ada(3)] as const) {
      const parts = [pay(11), needed(amount)];
      await expectCode(
        () => build(parts, [utxo(ada(10))], { after: first }, builder),
        "INSUFFICIENT_FUNDS",
      );
      const second = await build(
        [...parts, needed(amount, other)],
        [utxo(ada(10))],
        { after: first },
        builder,
      );
      expect(withdrawn(second)).toEqual({ [other]: "3000000" });
    }
    // Another amount was received since
    const later = await build(
      [pay(11), needed(ada(4))],
      [utxo(ada(10))],
      { after: first },
      builder,
    );
    expect(withdrawn(later)).toEqual({ [stake]: "4000000" });
  });

  it("is left out of a sweep that pays for itself", async () => {
    const built = await build(needed(ada(3)), [utxo(ada(10))], {
      sendAllTo: recipient,
    });
    expect(withdrawn(built)).toBeUndefined();
  });

  it("is INVALID_VALUE for anything else, and only a key's withdrawal has it", () => {
    for (const when of ["always", "", true, null]) {
      expect(() =>
        withdrawal.pubKey({
          rewardAddress: stake,
          amount: "all",
          label: "rewards",
          when: when as never,
        }),
      ).toThrow(TxPartError);
      try {
        withdrawal.pubKey({
          rewardAddress: stake,
          amount: "all",
          label: "rewards",
          when: when as never,
        });
      } catch (error) {
        expect(error).toMatchObject({
          code: "INVALID_VALUE",
          part: "withdrawal",
          label: "rewards",
        });
      }
    }
    const part = needed("all");
    expect(Object.isFrozen(part)).toBe(true);
    expect(part.when).toBe("needed");
    expect(
      "when" in
        withdrawal.pubKey({
          rewardAddress: stake,
          amount: "all",
          when: undefined,
        }),
    ).toBe(false);
  });
});
