# Giftcard

Giftcard contract allows users to create a transactions to lock assets into the smart contract, which can be redeemed by any user.

Creating a giftcard will mint a token and send the assets to the contract. While redeeming will burn the token and send the assets to the redeemer.

There are 2 actions (or endpoints) available to interact with this smart contract:

- create giftcard
- redeem giftcard

[Read more and live demo](https://meshjs.dev/smart-contracts/giftcard)

## Usage

To initialize the gift card contract, we need to initialize a provider, a TxBuilder on the contract's network and MeshGiftCardContract.

```
import { BlockfrostProvider, TxBuilder } from '@meshsdk/core';
import { MeshGiftCardContract } from '@meshsdk/contract';
import { useWallet } from '@meshsdk/react';

const { connected, wallet } = useWallet();

const provider = new BlockfrostProvider(APIKEY);

const builder = new TxBuilder({ network: 'preprod', provider });

const contract = new MeshGiftCardContract({
  builder,
  wallet: wallet,
});
```
