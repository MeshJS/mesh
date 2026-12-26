import {
  Action,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  IEvaluator,
  IFetcher,
  ISubmitter,
  mConStr0,
  NativeScript,
  NetworkConfig,
  networkConfig,
  Protocol,
} from "@meshsdk/core";
import {
  CardanoSDKSerializer,
  keyHashToRewardAddress,
  OfflineEvaluatorScalus,
  resolvePlutusScriptAddress,
  Transaction,
  TxCBOR,
} from "@meshsdk/core-cst";

import type {
  CoinSelector,
  CollateralSelector,
  PartsInput,
  PayerSnapshotInput,
  SelectCollateral,
  SelectInputs,
  StrategyJSON,
  TxBuilderJSON,
  TxBuilderLiveOptions,
  TxBuilderOptions,
  TxPart,
  Utxo,
} from "../../src/tx-builder";
import type { ChangeSelector, SelectChange } from "../../src/tx-builder/change";
import {
  auxiliaryScript,
  certificate,
  collateral,
  collateralReturn,
  donation,
  guard,
  memoryPlanStore,
  message,
  metadata,
  mint,
  networkId,
  output,
  proposal,
  referenceInput,
  spend,
  treasuryValue,
  TxBuilder,
  TxBuildError,
  validity,
  vote,
  withdrawal,
} from "../../src/tx-builder";
import { encodeParts } from "../../src/tx-builder/plan/json";
import {
  alwaysSucceedCbor,
  baseAddress,
  drepBech32,
  keyHashHex,
} from "../test-util";

const params: Protocol = { ...DEFAULT_PROTOCOL_PARAMETERS };
const costModels = [
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
];
const wallet = baseAddress(1);
const recipient = baseAddress(2);
const plutus = { code: alwaysSucceedCbor, version: "V3" as const };
const scriptAddress = resolvePlutusScriptAddress(plutus, 0);
const stake = keyHashToRewardAddress(keyHashHex(5), 0);
const nativeAll: NativeScript = { type: "all", scripts: [] };
const anchor = { url: "https://example.com/a.json", dataHash: "ab".repeat(32) };
const action = { txHash: "a".repeat(64), index: 0 };
const redeemer = { data: mConStr0([]) };
const unitInline = {
  type: "inline",
  data: { type: "CBOR", content: "d87980" },
} as const;

const utxo = (
  outputIndex: number,
  address = wallet,
  lovelace = 5_000_000n,
  extra: Partial<Utxo> = {},
): Utxo => ({
  txHash: "a".repeat(64),
  outputIndex,
  address,
  value: { lovelace },
  ...extra,
});

const TAGS: Action["tag"][] = [
  "SPEND",
  "MINT",
  "CERT",
  "REWARD",
  "VOTE",
  "PROPOSE",
];
/** Prices every redeemer of a transaction at fixed units, with no look at the chain */
const fakeEvaluator: IEvaluator = {
  evaluateTx: async (tx) =>
    (
      Transaction.fromCbor(TxCBOR(tx)).witnessSet().redeemers()?.values() ?? []
    ).map((r) => ({
      tag: TAGS[r.tag()]!,
      index: Number(r.index()),
      budget: { mem: 1000, steps: 2000 },
    })),
};

/** A provider that counts its calls */
const countingProvider = (extra: Record<string, unknown> = {}) => {
  const calls: string[] = [];
  const provider = {
    fetchUTxOs: async () => (calls.push("fetchUTxOs"), []),
    fetchAddressUTxOs: async () => (calls.push("fetchAddressUTxOs"), []),
    fetchProtocolParameters: async () => (
      calls.push("fetchProtocolParameters"),
      params
    ),
    fetchCostModels: async () => (calls.push("fetchCostModels"), costModels),
    ...extra,
  } as unknown as IFetcher;
  return { provider, calls };
};

/** The parts the builder holds, which `add` keeps */
const partsOf = (builder: TxBuilder) =>
  (builder as unknown as { added: readonly TxPart[] }).added;

/** As a JSON travels between processes */
const travelled = (json: TxBuilderJSON): TxBuilderJSON =>
  JSON.parse(JSON.stringify(json));

const roundTrip = (builder: TxBuilder, live?: TxBuilderLiveOptions) =>
  TxBuilder.fromJSON(JSON.parse(JSON.stringify(builder)), live);

const thrown = (call: () => unknown): TxBuildError => {
  try {
    call();
  } catch (error) {
    expect(error).toBeInstanceOf(TxBuildError);
    return error as TxBuildError;
  }
  throw new Error("expected the call to throw");
};

const pay = output({
  address: recipient,
  value: { lovelace: 2_000_000n },
  label: "pay",
});

/** One part of every kind: a new kind does not compile until it is here */
const everyKind: Record<TxPart["kind"], TxPart> = {
  spend: spend.plutus({
    utxo: utxo(0, scriptAddress, 5_000_000n, { datum: unitInline }),
    script: plutus,
    redeemer: {
      data: mConStr0([2n ** 70n]),
      exUnits: { mem: 1000, steps: 2000 },
    },
    label: "unlock",
  }),
  referenceInput: referenceInput({ utxo: utxo(1) }),
  collateral: collateral({ utxo: utxo(2) }),
  collateralReturn: collateralReturn({
    address: wallet,
    totalCollateral: 5_000_000n,
  }),
  output: pay,
  mint: mint.native({ script: nativeAll, assets: { abcd: -2n, "": 1n } }),
  withdrawal: withdrawal.pubKey({ rewardAddress: stake, amount: 0n }),
  guard: guard.pubKey({ keyHash: keyHashHex(1), label: "approver" }),
  validity: validity({ from: 1_700_000_000_000, until: 1_800_000_000_000 }),
  metadata: metadata({
    metadataLabel: 2n ** 63n,
    value: { big: 2n ** 60n, bytes: new Uint8Array([0, 1, 255]) },
  }),
  auxiliaryScript: auxiliaryScript({ script: nativeAll }),
  donation: donation({ amount: 1_000_000n }),
  treasuryValue: treasuryValue({ amount: 0n }),
  networkId: networkId({ network: "testnet" }),
  certificate: certificate.drepRegistration({
    drep: drepBech32(3),
    deposit: 500_000_000n,
    anchor,
  }),
  vote: vote({
    voter: { drep: drepBech32(3) },
    votes: [{ action, vote: "yes" }],
  }),
  proposal: proposal.info({ rewardAccount: stake, anchor }),
};

const changeOutput = output({ address: wallet, value: {}, change: true });
const neededWithdrawal = withdrawal.pubKey({
  rewardAddress: stake,
  amount: "all",
  when: "needed",
});

const largest: SelectInputs = ({ candidates }) => candidates;
const firstCollateral: SelectCollateral = ({ candidates }) => candidates;
const oneChange: SelectChange = () => ({}) as ReturnType<SelectChange>;

/** A strategy of each option, the method on its prototype */
class Coins {
  readonly name = "largest";
  readonly options = { min: 1, order: "down" };
  selectInputs(context: Parameters<SelectInputs>[0]) {
    return context.candidates;
  }
}
class Collateral {
  readonly name = "first";
  readonly options = { min: 1 };
  selectCollateral(context: Parameters<SelectCollateral>[0]) {
    return context.candidates;
  }
}
class Change {
  readonly name = "one";
  readonly options = { parts: 1 };
  selectChange(): ReturnType<SelectChange> {
    return {} as ReturnType<SelectChange>;
  }
}

const everyDataOption = (): TxBuilderOptions => ({
  network: "preprod",
  params,
  costModels,
  deposits: { drepDeposit: 500_000_000n, govActionDeposit: 1_000_000n },
  planDefaults: {
    ttlMs: 600_000,
    expiryMarginMs: 60_000,
    confirmations: 2,
    pollMs: 1_000,
    resendMs: 2_000,
  },
});

describe("TxBuilder.toJSON and TxBuilder.fromJSON", () => {
  it("writes a small builder in a fixed format", () => {
    const builder = new TxBuilder({
      network: "preprod",
      deposits: { drepDeposit: 500n },
      planDefaults: { ttlMs: 60_000 },
      coinSelection: new Coins() as CoinSelector,
      collateralSelection: firstCollateral,
    }).add(pay);
    const expected = {
      kind: "TxBuilder",
      version: 1,
      network: "preprod",
      deposits: { drepDeposit: "500" },
      planDefaults: { ttlMs: 60_000 },
      coinSelection: { name: "largest", options: { min: 1, order: "down" } },
      collateralSelection: { name: "custom" },
      parts: [
        {
          kind: "output",
          output: { address: recipient, amount: { coin: "2000000" } },
          label: "pay",
        },
      ],
    };
    expect(builder.toJSON()).toStrictEqual(expected);
    expect(JSON.parse(JSON.stringify(builder))).toStrictEqual(expected);
  });

  it("gives back a builder with every data option", () => {
    const builder = new TxBuilder(everyDataOption()).add(pay);
    const json = builder.toJSON();
    const read = roundTrip(builder);
    expect(read).toBeInstanceOf(TxBuilder);
    expect(read.toJSON()).toStrictEqual(json);
    expect(read.network).toEqual(builder.network);
    expect(read.params).toEqual(params);
    expect(read.costModels).toEqual(costModels);
    expect(read.deposits).toEqual(builder.deposits);
    expect(read.planDefaults).toEqual(builder.planDefaults);
    expect(partsOf(read)).toEqual([pay]);
    expect(json.deposits).toEqual({
      drepDeposit: "500000000",
      govActionDeposit: "1000000",
    });
  });

  it("gives back a builder with its network alone", () => {
    const builder = new TxBuilder({ network: "preview" });
    expect(builder.toJSON()).toStrictEqual({
      kind: "TxBuilder",
      version: 1,
      network: "preview",
      parts: [],
    });
    const read = roundTrip(builder);
    expect(read.toJSON()).toStrictEqual(builder.toJSON());
    expect(partsOf(read)).toEqual([]);
  });

  it("gives back a part of every kind, equal to the part given", () => {
    const parts = Object.values(everyKind);
    expect(parts.map((part) => part.kind).sort()).toEqual(
      Object.keys(everyKind).sort(),
    );
    const builder = new TxBuilder({ network: "preprod" }).add(parts);
    const read = roundTrip(builder);
    expect(partsOf(read)).toEqual(parts);
    expect(read.toJSON()).toStrictEqual(builder.toJSON());
    // One encoding for the JSON of a builder and the record of a plan
    expect(builder.toJSON().parts).toStrictEqual(encodeParts(parts));
  });

  it("keeps the change mark of an output and the needed mark of a withdrawal", () => {
    const builder = new TxBuilder({ network: "preprod" }).add(
      changeOutput,
      neededWithdrawal,
    );
    const json = builder.toJSON();
    expect(json.parts[0]).toMatchObject({ change: true });
    expect(json.parts[1]).toMatchObject({ when: "needed" });
    expect(partsOf(roundTrip(builder))).toEqual([
      changeOutput,
      neededWithdrawal,
    ]);
  });

  it.each(["mainnet", "preprod", "preview"] as const)(
    "writes the public network %s by its name",
    (name) => {
      const builder = new TxBuilder({ network: name });
      expect(builder.toJSON().network).toBe(name);
      expect(
        new TxBuilder({ network: networkConfig(name) }).toJSON().network,
      ).toBe(name);
      expect(roundTrip(builder).network).toEqual(networkConfig(name));
    },
  );

  it("writes a custom network as its whole config", () => {
    const network: NetworkConfig = {
      name: "devnet",
      networkId: 0,
      slotConfig: {
        zeroTime: 1_000,
        zeroSlot: 7,
        slotLength: 200,
        startEpoch: 0,
        epochLength: 500,
      },
      magic: 42,
    };
    const builder = new TxBuilder({ network });
    expect(builder.toJSON().network).toStrictEqual(network);
    const read = roundTrip(builder);
    expect(read.network).toEqual(network);
    expect(read.slotAt(100_000)).toBe(builder.slotAt(100_000));
  });

  it("keeps the slot clock of a config named preprod that is not the public one", () => {
    const real = networkConfig("preprod");
    const network: NetworkConfig = {
      ...real,
      slotConfig: {
        ...real.slotConfig,
        zeroTime: real.slotConfig.zeroTime + 5_000,
      },
    };
    const builder = new TxBuilder({ network });
    expect(builder.toJSON().network).toStrictEqual(network);
    const time = 1_800_000_000_000;
    const read = roundTrip(builder);
    expect(read.slotAt(time)).toBe(builder.slotAt(time));
    expect(read.slotAt(time)).not.toBe(
      new TxBuilder({ network: "preprod" }).slotAt(time),
    );
  });

  it("writes a config that differs from the public one in its magic only as a config", () => {
    const network = { ...networkConfig("preprod"), magic: 99 };
    expect(new TxBuilder({ network }).toJSON().network).toStrictEqual(network);
  });

  it("leaves out params and cost models that were only read from the provider", async () => {
    const { provider } = countingProvider();
    const builder = new TxBuilder({ network: "preprod", provider });
    await builder.chain();
    const json = builder.toJSON();
    expect(json).not.toHaveProperty("params");
    expect(json).not.toHaveProperty("costModels");
  });

  it("writes a language without a cost model as an empty list", () => {
    const models: number[][] = [];
    models[2] = DEFAULT_V3_COST_MODEL_LIST;
    const builder = new TxBuilder({ network: "preprod", costModels: models });
    expect(builder.toJSON().costModels).toStrictEqual([
      [],
      [],
      DEFAULT_V3_COST_MODEL_LIST,
    ]);
    const read = roundTrip(builder);
    expect(read.costModels).toEqual([[], [], DEFAULT_V3_COST_MODEL_LIST]);
    expect(read.toJSON()).toStrictEqual(builder.toJSON());
    // As a provider without the model gives it, and as that list is once read from a JSON text
    for (const none of [undefined, null])
      expect(
        new TxBuilder({
          network: "preprod",
          costModels: [none, DEFAULT_V2_COST_MODEL_LIST] as number[][],
        }).toJSON().costModels,
      ).toStrictEqual([[], DEFAULT_V2_COST_MODEL_LIST]);
  });

  it("writes the deposits a build reads, whatever form they were given in, and no other member", () => {
    const given = { drepDeposit: 500, govActionDeposit: "7", other: 1n };
    const builder = new TxBuilder({
      network: "preprod",
      deposits: given as unknown as TxBuilderOptions["deposits"],
    });
    const json = builder.toJSON();
    expect(json.deposits).toStrictEqual({
      drepDeposit: "500",
      govActionDeposit: "7",
    });
    expect(roundTrip(builder).deposits).toStrictEqual({
      drepDeposit: 500n,
      govActionDeposit: 7n,
    });
    expect(
      new TxBuilder({ network: "preprod", deposits: {} }).toJSON(),
    ).toEqual(new TxBuilder({ network: "preprod" }).toJSON());
  });

  it("writes params holding digits and bigints as decimal strings and digits", () => {
    const given = {
      ...params,
      minFeeA: "44",
      coinsPerUtxoSize: 4310n,
    } as unknown as Protocol;
    const builder = new TxBuilder({ network: "preprod", params: given });
    const json = builder.toJSON();
    expect(json.params).toMatchObject({
      minFeeA: "44",
      coinsPerUtxoSize: "4310",
    });
    expect(roundTrip(builder).toJSON()).toStrictEqual(json);
  });

  it("gives a JSON the caller may change all through, and the builder keeps its own", () => {
    const network: NetworkConfig = {
      ...networkConfig("preprod"),
      name: "devnet",
    };
    const options = everyDataOption();
    const builder = new TxBuilder({
      ...options,
      network,
      params: { ...params },
      costModels: costModels.map((model) => [...model]),
      coinSelection: new Coins() as CoinSelector,
    }).add(pay);
    const before = travelled(builder.toJSON());
    const json = builder.toJSON() as any;
    json.network.slotConfig.zeroTime = 0;
    json.params.minFeeA = 0;
    json.costModels[0][0] = -1;
    json.deposits.drepDeposit = "1";
    json.planDefaults.ttlMs = 1;
    json.coinSelection.options.min = 100;
    json.parts[0].output.amount.coin = "1";
    json.parts.push({});
    expect(builder.toJSON()).toStrictEqual(before);
  });

  it("gives a builder that shares nothing with the JSON given", () => {
    const json = travelled(
      new TxBuilder({
        ...everyDataOption(),
        network: { ...networkConfig("preprod"), name: "devnet" },
      })
        .add(pay)
        .toJSON(),
    ) as any;
    const before = JSON.parse(JSON.stringify(json));
    const read = TxBuilder.fromJSON(json);
    json.network.slotConfig.zeroTime = 0;
    json.params.minFeeA = 0;
    json.costModels[0][0] = -1;
    json.deposits.drepDeposit = "1";
    json.planDefaults.ttlMs = 1;
    json.parts[0].output.amount.coin = "1";
    json.parts.push({});
    expect(read.toJSON()).toStrictEqual(before);
  });

  it("puts the very live objects given on the builder read, and makes no request", () => {
    const { provider, calls } = countingProvider();
    const submitter: ISubmitter = { submitTx: async () => "" };
    const live = {
      provider,
      submitter,
      store: memoryPlanStore(),
      evaluator: fakeEvaluator,
      serializer: new CardanoSDKSerializer(),
      coinSelection: largest,
      collateralSelection: firstCollateral,
      changeSelection: oneChange,
    } satisfies Required<TxBuilderLiveOptions>;
    const written = new TxBuilder({ network: "preprod", ...live }).toJSON();
    const read = TxBuilder.fromJSON(travelled(written), live);
    for (const [name, value] of Object.entries(live))
      expect((read as unknown as Record<string, unknown>)[name]).toBe(value);
    expect(calls).toEqual([]);
  });

  it("writes nothing of the live objects", () => {
    const { provider } = countingProvider();
    const builder = new TxBuilder({
      network: "preprod",
      provider,
      submitter: { submitTx: async () => "" },
      store: memoryPlanStore(),
      evaluator: null,
      serializer: new CardanoSDKSerializer(),
    });
    expect(Object.keys(builder.toJSON())).toEqual([
      "kind",
      "version",
      "network",
      "parts",
    ]);
  });

  it("takes evaluator: null only when it is given again", () => {
    const json = new TxBuilder({
      network: "preprod",
      evaluator: null,
    }).toJSON();
    const again = TxBuilder.fromJSON(json, { evaluator: null });
    expect(
      (again as unknown as { evaluator?: unknown }).evaluator,
    ).toBeUndefined();
    const without = TxBuilder.fromJSON(json);
    expect(
      (without as unknown as { evaluator?: unknown }).evaluator,
    ).toBeInstanceOf(OfflineEvaluatorScalus);
  });

  it.each([
    "network",
    "params",
    "costModels",
    "deposits",
    "planDefaults",
    "parts",
  ])("refuses the data option %s given among the live objects", (name) => {
    const json = new TxBuilder({ network: "preprod" }).toJSON();
    const error = thrown(() =>
      TxBuilder.fromJSON(json, {
        [name]: "preprod",
      } as unknown as TxBuilderLiveOptions),
    );
    expect(error.code).toBe("INVALID_OPTION");
    expect(error.details).toMatchObject({ option: "options" });
    expect(error.message).toContain("in the JSON");
  });

  it("passes on the constructor's own errors", () => {
    const json = new TxBuilder({ network: "preprod" }).toJSON();
    const { provider } = countingProvider({ network: "mainnet" });
    expect(thrown(() => TxBuilder.fromJSON(json, { provider })).code).toBe(
      "NETWORK_MISMATCH",
    );
    expect(
      thrown(() => TxBuilder.fromJSON(json, { serializer: {} as never })).code,
    ).toBe("UNSUPPORTED_SERIALIZER");
    expect(
      thrown(() => TxBuilder.fromJSON(json, { store: {} as never })).details,
    ).toMatchObject({ option: "store" });
  });
});

const strategyCases = [
  {
    option: "coinSelection",
    bare: largest,
    instance: () => new Coins() as CoinSelector,
    named: (name: string, options?: Record<string, string | number>) =>
      ({ name, options, selectInputs: largest }) as CoinSelector,
  },
  {
    option: "collateralSelection",
    bare: firstCollateral,
    instance: () => new Collateral() as CollateralSelector,
    named: (name: string, options?: Record<string, string | number>) =>
      ({
        name,
        options,
        selectCollateral: firstCollateral,
      }) as CollateralSelector,
  },
  {
    option: "changeSelection",
    bare: oneChange,
    instance: () => new Change() as ChangeSelector,
    named: (name: string, options?: Record<string, string | number>) =>
      ({ name, options, selectChange: oneChange }) as ChangeSelector,
  },
] as const;

describe.each(strategyCases)(
  "the strategy $option in the JSON of a builder",
  ({ option, bare, instance, named }) => {
    const builderWith = (value: unknown) =>
      new TxBuilder({ network: "preprod", [option]: value });
    const read = (json: TxBuilderJSON, value: unknown) =>
      TxBuilder.fromJSON(
        json,
        value === undefined ? {} : { [option]: value },
      ) as unknown as Record<string, unknown>;
    const refusal = (json: TxBuilderJSON, value: unknown) => {
      const error = thrown(() => read(json, value));
      expect(error.code).toBe("INVALID_OPTION");
      expect(error.details).toMatchObject({ option });
      return error.message;
    };

    it("writes a bare function as custom, and takes a function again", () => {
      const json = builderWith(bare).toJSON();
      expect(json[option]).toStrictEqual({ name: "custom" });
      const other = ((context: never) => context) as unknown;
      expect(read(json, other)[option]).toBe(other);
      expect(read(json, named("custom"))[option]).toMatchObject({
        name: "custom",
      });
    });

    it("writes the name and options of a named strategy", () => {
      const strategy = named("mine", { min: 1, order: "up" });
      const json = builderWith(strategy).toJSON();
      expect(json[option]).toStrictEqual({
        name: "mine",
        options: { min: 1, order: "up" },
      });
      const same = named("mine", { order: "up", min: 1 });
      expect(read(json, same)[option]).toBe(same);
    });

    it("leaves out empty options, which are the same as none", () => {
      const json = builderWith(named("mine", {})).toJSON();
      expect(json[option]).toStrictEqual({ name: "mine" });
      expect(() => read(json, named("mine"))).not.toThrow();
      expect(() => read(json, named("mine", {}))).not.toThrow();
    });

    it("takes a class instance with the method on its prototype", () => {
      const json = builderWith(instance()).toJSON();
      const again = instance();
      expect(json[option]).toStrictEqual({
        name: again.name,
        options: { ...again.options },
      });
      expect(read(json, again)[option]).toBe(again);
    });

    it("refuses when the named strategy is not given again", () => {
      const json = builderWith(named("mine")).toJSON();
      const text = refusal(json, undefined);
      expect(text).toContain('"mine"');
      expect(text).toContain("give it to fromJSON again");
    });

    it("refuses a strategy when the JSON names none", () => {
      const json = new TxBuilder({ network: "preprod" }).toJSON();
      expect(refusal(json, bare)).toContain("the JSON names no strategy");
    });

    it("refuses a strategy of another name, saying that the name differs", () => {
      const json = builderWith(named("mine")).toJSON();
      expect(refusal(json, named("yours"))).toContain("differs in its name");
      expect(refusal(json, bare)).toContain("differs in its name");
    });

    it("refuses other options, saying that the options differ", () => {
      const json = builderWith(named("mine", { min: 1 })).toJSON();
      for (const value of [
        named("mine", { min: 2 }),
        named("mine"),
        named("mine", { min: 1, max: 2 }),
      ])
        expect(refusal(json, value)).toContain("differs in its options");
    });

    it("refuses a value that is no strategy", () => {
      const json = builderWith(bare).toJSON();
      refusal(json, 5);
      refusal(json, { name: "custom" });
    });
  },
);

/** What `toJSON()` of a builder throws */
const unserializable = (builder: TxBuilder) => {
  const error = thrown(() => builder.toJSON());
  expect(error.code).toBe("NOT_SERIALIZABLE");
  return error;
};

describe("NOT_SERIALIZABLE from TxBuilder.toJSON", () => {
  const network = "preprod";

  it("names the part and label of a redeemer function, and speaks of the builder", () => {
    const error = unserializable(
      new TxBuilder({ network }).add(
        pay,
        spend.plutus({
          utxo: utxo(0, scriptAddress, 5_000_000n, { datum: unitInline }),
          script: plutus,
          redeemer: { data: (tx) => tx.self },
          label: "unlock",
        }),
      ),
    );
    expect(error.part).toBe("spend");
    expect(error.label).toBe("unlock");
    expect(error.message).toContain("to write this builder");
    expect(error.message).not.toContain("plan");
  });

  it("names the part and label of a datum function", () => {
    const error = unserializable(
      new TxBuilder({ network }).add(
        output({
          address: scriptAddress,
          value: {},
          change: true,
          datum: () => ({ type: "inline", data: mConStr0([]) }),
          label: "state",
        }),
      ),
    );
    expect(error.part).toBe("output");
    expect(error.label).toBe("state");
    expect(error.message).toContain("to write this builder");
    expect(error.message).not.toContain("plan");
  });

  it("refuses a hand-made part that fromJSON would not read", () => {
    const hand = { kind: "donation", amount: 5 } as unknown as TxPart;
    const error = unserializable(new TxBuilder({ network }).add(hand));
    expect(error.part).toBe("donation");
  });

  it.each([
    ["params", { ...params, extra: Number.NaN }],
    ["params", { ...params, extra: () => 1 }],
    ["params", { ...params, extra: new Map() }],
    ["costModels", [[1, Number.NaN]]],
    ["costModels", [[() => 1]]],
    ["costModels", [["1"]]],
    ["deposits", { drepDeposit: "one" }],
  ])(
    "names the option %s that holds a value that is not data",
    (name, value) => {
      const builder = new TxBuilder({
        network,
        [name]: value,
      } as unknown as TxBuilderOptions);
      const error = unserializable(builder);
      expect(error.message).toContain(name);
    },
  );
});

/** A marker that no message may quote; long and with spaces, so that it is no plain name */
const MARKER = "MARKER secret value that must stay unquoted";

const base = travelled(
  new TxBuilder({ network: "preprod", params }).add(pay).toJSON(),
) as unknown as Record<string, unknown>;
const part = (base.parts as Record<string, unknown>[])[0]!;
const circular: Record<string, unknown> = {};
circular.self = circular;

/** What is given to fromJSON, and the option its refusal names */
const refusals: [string, unknown, string][] = [
  ["nothing", undefined, "json"],
  ["null", null, "json"],
  ["a number", 5, "json"],
  ["a list", [], "json"],
  ["a text", MARKER, "json"],
  ["a circular value", circular, "json"],
  ["a value holding a bigint", { ...base, big: 1n }, "json"],
  ["another kind", { ...base, kind: MARKER }, "json"],
  ["the JSON of a built transaction", { ...base, kind: "BuiltTx" }, "json"],
  ["a member it does not know", { ...base, [MARKER]: MARKER }, "json"],
  ["no version", { ...base, version: undefined }, "version"],
  ["version 0", { ...base, version: 0 }, "version"],
  ["a newer version", { ...base, version: 2 }, "version"],
  ["a fraction as version", { ...base, version: 1.5 }, "version"],
  ["a text as version", { ...base, version: MARKER }, "version"],
  ...[null, 0, "", false, MARKER, []].map(
    (value): [string, unknown, string] => [
      `params ${JSON.stringify(value)}`,
      { ...base, params: value },
      "params",
    ],
  ),
  ...[null, 0, "", false, {}, [1], [[MARKER]], [[null]]].map(
    (value): [string, unknown, string] => [
      `costModels ${JSON.stringify(value)}`,
      { ...base, costModels: value },
      "costModels",
    ],
  ),
  ...[
    null,
    0,
    "",
    false,
    [],
    { [MARKER]: "1" },
    { drepDeposit: 5 },
    { drepDeposit: "1.5" },
    { govActionDeposit: MARKER },
  ].map((value): [string, unknown, string] => [
    `deposits ${JSON.stringify(value)}`,
    { ...base, deposits: value },
    "deposits",
  ]),
  ...[null, 0, "", false, [], { [MARKER]: 1 }, { ttlMs: MARKER }].map(
    (value): [string, unknown, string] => [
      `planDefaults ${JSON.stringify(value)}`,
      { ...base, planDefaults: value },
      "planDefaults",
    ],
  ),
  ...[
    null,
    MARKER,
    {},
    { name: "" },
    { name: 5 },
    { name: "a", [MARKER]: 1 },
    { name: "a", options: MARKER },
    { name: "a", options: { min: true } },
  ].map((value): [string, unknown, string] => [
    `coinSelection ${JSON.stringify(value)}`,
    { ...base, coinSelection: value },
    "coinSelection",
  ]),
  [
    "collateralSelection 5",
    { ...base, collateralSelection: 5 },
    "collateralSelection",
  ],
  ["changeSelection 5", { ...base, changeSelection: 5 }, "changeSelection"],
  ["no parts", { ...base, parts: undefined }, "parts"],
  ["parts null", { ...base, parts: null }, "parts"],
  ["parts that are no list", { ...base, parts: { [MARKER]: 1 } }, "parts"],
  ["a part that is no object", { ...base, parts: [MARKER] }, "parts"],
  [
    "a part of an unknown kind",
    { ...base, parts: [{ ...part, kind: MARKER }] },
    "parts",
  ],
  [
    "a part with an unknown member",
    { ...base, parts: [{ ...part, [MARKER]: 1 }] },
    "parts",
  ],
  [
    "a part with a broken value",
    { ...base, parts: [{ ...part, change: MARKER }] },
    "parts",
  ],
  [
    "a part linked to a step of a plan",
    {
      ...base,
      parts: [{ kind: "referenceInput", link: { step: MARKER, change: true } }],
    },
    "parts",
  ],
];

const TYPE_NAMES = [
  "undefined",
  "null",
  "object",
  "boolean",
  "number",
  "string",
];

describe("the refusals of TxBuilder.fromJSON", () => {
  it.each(refusals)("refuses %s with INVALID_OPTION", (_, value, option) => {
    const error = thrown(() => TxBuilder.fromJSON(value as TxBuilderJSON));
    expect(error.code).toBe("INVALID_OPTION");
    const details = error.details as { option: string; value: unknown };
    expect(details.option).toBe(option);
    expect(TYPE_NAMES).toContain(details.value);
    expect(error.message).not.toContain("MARKER");
    expect(JSON.stringify(error.details)).not.toContain("MARKER");
  });

  it("says how to read a text, and where the other JSONs go", () => {
    const json = new TxBuilder({ network: "preprod" }).toJSON();
    expect(
      thrown(() => TxBuilder.fromJSON(JSON.stringify(json) as never)).message,
    ).toContain("JSON.parse(text)");
    const other = thrown(() =>
      TxBuilder.fromJSON({ ...json, kind: "TxPlan" } as never),
    ).message;
    expect(other).toContain("builder.restore");
    expect(other).toContain("builder.resume");
  });

  it("says which version it reads, and of a newer one that the library is older", () => {
    const json = new TxBuilder({ network: "preprod" }).toJSON();
    const told = (version: number) =>
      thrown(() => TxBuilder.fromJSON({ ...json, version })).message;
    expect(told(2)).toContain("reads version 1");
    expect(told(2)).toContain("newer");
    expect(told(0)).toContain("reads version 1");
    expect(told(0)).not.toContain("newer");
  });

  it("names the place of a part it does not read", () => {
    const error = thrown(() =>
      TxBuilder.fromJSON({
        ...base,
        parts: [part, { ...part, kind: "split" }],
      } as unknown as TxBuilderJSON),
    );
    expect(error.message).toContain(
      "parts[1] is of a part kind this library does not know",
    );
  });

  it.each([
    ["a config without a slot clock", { name: "x", networkId: 0 }],
    ["an unknown name", "testnet"],
    ["nothing", undefined],
  ])("refuses a network that is %s, as the constructor does", (_, network) => {
    const error = thrown(() =>
      TxBuilder.fromJSON({ ...base, network } as unknown as TxBuilderJSON),
    );
    expect(error.code).toBe("INVALID_OPTION");
    expect(error.details).toMatchObject({ option: "network" });
  });

  it("refuses params with a wrong field and plan defaults out of range, as the constructor does", () => {
    for (const [name, value, told] of [
      ["params", { ...params, minFeeA: "x" }, "minFeeA"],
      ["planDefaults", { ttlMs: 0 }, "ttlMs"],
    ] as const) {
      const error = thrown(() =>
        TxBuilder.fromJSON({
          ...base,
          [name]: value,
        } as unknown as TxBuilderJSON),
      );
      expect(error.code).toBe("INVALID_OPTION");
      expect(error.message).toContain(told);
    }
  });

  it.each([
    ["a number", 5],
    ["null", null],
    ["a list", []],
    ["a provider itself", countingProvider().provider],
    ["a submitter itself", { submitTx: async () => "" }],
    ["a member it does not know", { [MARKER]: 1 }],
  ])("refuses options that are %s", (_, options) => {
    const error = thrown(() =>
      TxBuilder.fromJSON(
        base as unknown as TxBuilderJSON,
        options as unknown as TxBuilderLiveOptions,
      ),
    );
    expect(error.code).toBe("INVALID_OPTION");
    expect(error.details).toMatchObject({ option: "options" });
    expect(error.message).not.toContain("MARKER");
  });
});

describe("a builder read from JSON", () => {
  it("builds the same bytes and txHash as the builder written", async () => {
    const funds: Utxo[] = [
      utxo(10, wallet, 100_000_000n),
      utxo(11, wallet, 20_000_000n),
    ];
    const payer: PayerSnapshotInput = { changeAddress: wallet, utxos: funds };
    const parts: PartsInput = [
      everyKind.spend,
      everyKind.output,
      mint.native({ script: nativeAll, assets: { abcd: 2n } }),
      everyKind.metadata,
      validity({ until: 1_900_000_000_000 }),
    ];
    const builder = new TxBuilder({
      network: "preprod",
      params,
      costModels,
      evaluator: fakeEvaluator,
    }).add(parts);
    const before = await builder.build([], { payer });
    const after = await roundTrip(builder, {
      evaluator: fakeEvaluator,
    }).build([], { payer });
    expect(after.tx).toBe(before.tx);
    expect(after.txHash).toBe(before.txHash);
  });

  it("adds parts and writes them again", () => {
    const read = roundTrip(new TxBuilder({ network: "preprod" }).add(pay));
    const json = read.add(everyKind.donation).toJSON();
    expect(json.parts).toHaveLength(2);
  });
});

/** Checked by the compiler only: the types of the JSON */
export const jsonTypeCases = (builder: TxBuilder) => {
  const json: TxBuilderJSON = builder.toJSON();
  const strategy: StrategyJSON | undefined = json.coinSelection;
  const network: string | NetworkConfig = json.network;
  // @ts-expect-error a data option is not a live option
  const live: TxBuilderLiveOptions = { network: "preprod" };
  void strategy;
  void network;
  void live;
};
