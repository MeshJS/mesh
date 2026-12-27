# Proposal: a Lucid interface on Mesh

**Status:** draft for discussion. Nothing here is built. Package names are suggestions. Figures checked 27 December 2026.

## Summary

Publish `@meshsdk/lucid`, a package with the same API as SpaceBudz Lucid that uses Mesh underneath.
A developer swaps the import, keeps the rest of their code, and gets an SDK that supports the latest
Cardano protocol.

**Goal:** no changes to application code. The developer does one find and replace on the package name,
and still imports `Lucid` and everything else by the same names.

- **Phase 1:** SpaceBudz Lucid (`lucid-cardano`).
- **Phase 2:** Lucid Evolution (`@lucid-evolution/lucid`), only if phase 1 goes well.

## Why

Many Cardano apps are built on Lucid, and developers know its API well. `lucid-cardano` was downloaded
about 11,500 times in the past month. Downloads include CI and bots, so this shows continued use, not a
number of apps.

Its script types stop at Plutus V2, so these apps need another SDK to use Plutus V3 and newer protocol
features. Moving to Mesh today means rewriting their transaction code. That is costly and risky for an
app that holds user funds, so many teams will put it off.

## The change for a developer

Find `"lucid-cardano"` across the project and replace it with `"@meshsdk/lucid"`, then install the package:

```diff
- import { Lucid, Blockfrost, Data } from "lucid-cardano";
+ import { Lucid, Blockfrost, Data } from "@meshsdk/lucid";
```

An npm alias does the same with one line in `package.json` and no edits to source files:

```json
"lucid-cardano": "npm:@meshsdk/lucid@^1.0.0"
```

Everything after the import stays the same:

```ts
const lucid = await Lucid.new(new Blockfrost(url, projectId), "Mainnet");
lucid.selectWallet(api);

const tx = await lucid
  .newTx()
  .collectFrom(utxos, redeemer)
  .attachSpendingValidator(validator)
  .payToAddress(address, { lovelace: 5_000_000n })
  .complete();

const signed = await tx.sign().complete();
const txHash = await signed.submit();
```

Protocol support then arrives through Mesh releases. Features Lucid never had, such as Plutus V3 scripts
or governance, still need new code in the app.

## How it works

The package translates Lucid calls into Mesh and holds no ledger logic of its own.

| Lucid | Mesh 2 |
| --- | --- |
| `newTx()`, `payToAddress`, `mintAssets`, `collectFrom`, ... | `TxBuilder` parts: outputs, mints, spends |
| `complete()`, `sign()`, `submit()` | `build()`, then the built transaction's `sign()` and `submit()` |
| `selectWallet`, `selectWalletFromSeed` | CIP-30 wallet or `MeshWallet` as payer |
| `Blockfrost`, `Maestro`, custom providers | Mesh providers, or an adapter around the app's own |
| `Emulator` | `@meshsdk/tx-emulator` |
| `Data`, `Constr`, `applyParamsToScript` | Lucid's schema API kept, with Mesh serialization beneath |

## Size of the work

The swap is small for the developer, but the work behind it is more than writing an interface. Matching
the function names is the easy part. Most of the effort is in:

- **Behaviour.** Each call has to do what Lucid did, including defaults, errors and edge cases.
- **Exact encoding.** Datums, script hashes and addresses must match Lucid byte for byte.
- **Coverage.** Lucid also ships providers, wallets, an emulator, message signing and many helpers.

There is no time or cost estimate yet. Steps 1 and 2 of the plan are there to produce one.

## What public apps use

A first look at 299 TypeScript files that import `lucid-cardano`, from 114 public GitHub repositories:

| Feature | Repositories | Share |
| --- | --- | --- |
| `Data` (datums and redeemers) | 51 | 45% |
| `Blockfrost` provider | 35 | 31% |
| `payToAddress`, `payToContract`, `collectFrom` | 24 each | 21% |
| `C` imported directly | 23 | 20% |
| `mintAssets` | 19 | 17% |
| `Emulator` | 6 | 5% |
| `Maestro` provider | 1 | 1% |

About one repository in five imports `C`, so the goal cannot be met for them unless the package covers `C`
too. The true share may be higher: this looked only at the files the search returned, not at whole repositories. It also includes
courses, demos and old projects. No file in the sample created a `Kupmios` provider.

## What stands in the way of the goal

- **Direct use of `C`.** Lucid exposes its serialization library as `C`, along with fields such as
  `txBuilder`. Mesh uses a different library. To meet the goal, the package has to export a working `C`.
  One option is to ship Lucid's own `C` alongside Mesh and pass data between them as CBOR. This is
  untested, adds to the download size, and `C` itself would stay at Plutus V2. The prototype should
  settle whether it works. Any call we cannot cover should fail with a clear message.
- **`Kupmios`.** Kupo support is an open request in Mesh
  ([MeshJS/mesh#617](https://github.com/MeshJS/mesh/issues/617)), so this provider needs work first.
- **Different transaction bytes.** Coin selection and fees may differ, so tests that compare exact
  transactions will need updating.

## Main risk

If a datum, script hash or address came out differently, funds could be locked or become unspendable.
We would run Lucid and the Mesh interface on the same inputs and compare the results before every release.

## Plan for phase 1

1. **Survey.** Extend the first look above to whole repositories, and find what each app uses `C` for.
   This shows how much of `C` has to work.
2. **Prototype.** Payments, minting and a Plutus V2 spend, with matching datums, hashes and addresses.
   Move two real open-source apps across on preprod, one of which uses `C`.
3. **Full API.** The remaining methods, providers and emulator, plus a command that reports what an
   app uses that the package does not cover.
4. **Release.** Beta with a few teams, then 1.0 with a migration page.

**Go or no-go after step 2:** continue if both apps run after only the find and replace. If just the app
without `C` does, decide whether covering the remaining apps is enough.

## Phase 2: Lucid Evolution

Start only if phase 1 works: 1.0 is out, real apps run on it in production, and the upkeep is manageable.

Lucid Evolution had about 37,000 npm downloads in the past month, three times as many as SpaceBudz Lucid.
It would be a second package, `@meshsdk/lucid-evolution`, because the API differs: `Lucid(...)` instead of
`Lucid.new(...)`, and `pay.ToAddress(...)` instead of `payToAddress(...)`. It would reuse the internals
from phase 1 and add Plutus V3, governance and the Effect-based API.

## Decisions needed

1. Who maintains the package after 1.0, and for how long do we commit to it?
2. Is phase 1 funded from Mesh's existing budget or through a separate grant?

## Sources

- [SpaceBudz Lucid repository](https://github.com/spacebudz/lucid)
- [Lucid Evolution repository](https://github.com/Anastasia-Labs/lucid-evolution)
- [Mesh 2.0.0 release notes](https://github.com/MeshJS/mesh/releases/tag/v2.0.0)
- Downloads: npm registry API, 27 November to 26 December 2026
- Usage sample: GitHub code search, 27 December 2026, first 300 results
