# Swap

Swap contract facilitates the exchange of assets between two parties. This contract is designed to be used in a peer-to-peer exchange scenario where two parties agree to exchange assets. The contract ensures that the assets are locked up until it is accepted by the other party. At any point before it is accepted, one can cancel the swap to retrieve the assets.

There are 2 actions (or endpoints) available to interact with this smart contract:

- initiate swap
- accept asset
- cancel swap

[Read more and live demo](https://meshjs.dev/smart-contracts/swap)

## Usage

To initialize the swap, we need to initialize a provider, a TxBuilder on the contract's network and MeshSwapContract.

```typescript
import { MeshSwapContract } from "@meshsdk/contract";
import { BlockfrostProvider, TxBuilder } from "@meshsdk/core";
import { useWallet } from "@meshsdk/react";

const { connected, wallet } = useWallet();

const provider = new BlockfrostProvider(APIKEY);

const builder = new TxBuilder({ network: "preprod", provider });

const contract = new MeshSwapContract({
  builder,
  wallet: wallet,
});
```
