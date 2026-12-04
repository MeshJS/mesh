import {
  BuildOptions,
  CachedFetcher,
  IFetcher,
  IWallet,
  LanguageVersion,
  MeshTxBuilder,
  PartsInput,
  serializePlutusScript,
  TxBuilder,
  UTxO,
} from "@meshsdk/core";

export type MeshTxInitiatorInput = {
  /**
   * The builder the contract builds its transactions with: their network, and the provider
   * that protocol parameters, cost models and UTxOs are read from. One builder serves any
   * number of contracts and transactions.
   */
  builder?: TxBuilder;
  /**
   * @deprecated Give `builder`. Taken when no `builder` is given: the contract then builds with
   * a `TxBuilder` on `fetcher` (else this builder's fetcher), on mainnet for `networkId` 1, on
   * preview when the provider says it serves preview, and on preprod otherwise, evaluating
   * with this builder's evaluator when it has one. Nothing is built on the `MeshTxBuilder`
   * itself.
   */
  mesh?: MeshTxBuilder;
  /** Where the contract looks UTxOs up; by default the provider of `builder` */
  fetcher?: IFetcher;
  wallet?: IWallet;
  /**
   * The network id of addresses: 1 for mainnet, 0 for a test network. Taken from `builder`
   * when one is given; a different value is an error.
   */
  networkId?: number;
  stakeCredential?: string;
  version?: number;
};

/**
 * The network of the builder made for the deprecated `mesh` input: mainnet for network id 1,
 * preview when the provider says it serves preview, preprod otherwise
 */
const legacyNetwork = (
  networkId: number,
  provider: IFetcher | undefined,
): "mainnet" | "preprod" | "preview" => {
  if (networkId === 1) return "mainnet";
  const stated = (provider as { network?: unknown } | undefined)?.network;
  return stated === "preview" ? "preview" : "preprod";
};

export class MeshTxInitiator {
  /** The builder every transaction of the contract is built with */
  builder: TxBuilder;
  /** @deprecated The `MeshTxBuilder` given as `mesh`, if any; the contract does not build on it */
  mesh?: MeshTxBuilder;
  fetcher?: IFetcher;
  wallet?: IWallet;
  stakeCredential?: string;
  networkId = 0;
  version = 2;
  languageVersion: LanguageVersion = "V2";

  constructor({
    builder,
    mesh,
    fetcher,
    wallet,
    networkId,
    stakeCredential = "c08f0294ead5ab7ae0ce5471dd487007919297ba95230af22f25e575",
    version = 2,
  }: MeshTxInitiatorInput) {
    if (builder) {
      const { name, networkId: builderNetworkId } = builder.network;
      if (networkId !== undefined && networkId !== builderNetworkId) {
        throw new Error(
          `networkId ${networkId} does not match the builder's network ${name}, whose network id is ${builderNetworkId}`,
        );
      }
      this.builder = builder;
      this.networkId = builderNetworkId;
    } else if (mesh) {
      this.networkId = networkId ?? 0;
      const provider = fetcher ?? mesh.fetcher;
      this.builder = new TxBuilder({
        network: legacyNetwork(this.networkId, provider),
        ...(provider && { provider }),
        ...(mesh.evaluator && { evaluator: mesh.evaluator }),
      });
    } else {
      throw new Error(
        "A contract needs a builder: give `builder`, a TxBuilder on the contract's network",
      );
    }
    this.mesh = mesh;

    const source = fetcher ?? builder?.provider ?? mesh?.fetcher;
    if (source) {
      // Shares one cache with the builder and wallet using the same fetcher
      this.fetcher = CachedFetcher.wrap(source);
    }
    if (wallet) {
      this.wallet = wallet;
    }

    this.version = version;
    switch (this.version) {
      case 1:
        this.languageVersion = "V2";
        break;
      default:
        this.languageVersion = "V3";
    }

    if (stakeCredential) {
      this.stakeCredential = stakeCredential;
    }
  }

  getScriptAddress = (scriptCbor: string) => {
    const { address } = serializePlutusScript(
      { code: scriptCbor, version: this.languageVersion },
      this.stakeCredential,
      this.networkId,
    );
    return address;
  };

  /**
   * Builds the parts with the contract's builder and returns the transaction, unsigned, in CBOR
   * hex. The parts and options are those of `TxBuilder.build`.
   */
  protected buildTx = async (
    parts: PartsInput,
    options: BuildOptions,
  ): Promise<string> => {
    const built = await this.builder.build(parts, options);
    return built.tx;
  };

  /**
   * @deprecated Signs, submits and resets the `MeshTxBuilder` given as `mesh`. The contract
   * builds with `builder` and puts nothing in it.
   */
  protected signSubmitReset = async () => {
    if (!this.mesh) {
      throw new Error(
        "signSubmitReset works on the deprecated `mesh` input, and none was given",
      );
    }
    const signedTx = this.mesh.completeSigning();
    const txHash = await this.mesh.submitTx(signedTx);
    this.mesh.reset();
    return txHash;
  };

  protected queryUtxos = async (walletAddress: string): Promise<UTxO[]> => {
    if (this.fetcher) {
      const utxos = await this.fetcher.fetchAddressUTxOs(walletAddress);
      return utxos;
    }
    return [];
  };

  protected getWalletDappAddress = async () => {
    if (this.wallet) {
      const usedAddresses = await this.wallet.getUsedAddresses();
      if (usedAddresses.length > 0) {
        return usedAddresses[0];
      }
      const unusedAddresses = await this.wallet.getUnusedAddresses();
      if (unusedAddresses.length > 0) {
        return unusedAddresses[0];
      }
    }
    return "";
  };

  protected getWalletCollateral = async (): Promise<UTxO | undefined> => {
    if (this.wallet) {
      const utxos = await this.wallet.getCollateral();
      return utxos[0];
    }
    return undefined;
  };

  protected getWalletUtxosWithMinLovelace = async (
    lovelace: number,
    providedUtxos: UTxO[] = [],
  ) => {
    let utxos: UTxO[] = providedUtxos;
    if (this.wallet && (!providedUtxos || providedUtxos.length === 0)) {
      utxos = await this.wallet.getUtxos();
    }
    return utxos.filter((u) => {
      const lovelaceAmount = u.output.amount.find(
        (a: any) => a.unit === "lovelace",
      )?.quantity;
      return Number(lovelaceAmount) > lovelace;
    });
  };

  protected getWalletUtxosWithToken = async (
    assetHex: string,
    userUtxos: UTxO[] = [],
  ) => {
    let utxos: UTxO[] = userUtxos;
    if (this.wallet && userUtxos.length === 0) {
      utxos = await this.wallet.getUtxos();
    }
    return utxos.filter((u) => {
      const assetAmount = u.output.amount.find(
        (a: any) => a.unit === assetHex,
      )?.quantity;
      return Number(assetAmount) >= 1;
    });
  };

  protected getAddressUtxosWithMinLovelace = async (
    walletAddress: string,
    lovelace: number,
    providedUtxos: UTxO[] = [],
  ) => {
    let utxos: UTxO[] = providedUtxos;
    if (this.fetcher && (!providedUtxos || providedUtxos.length === 0)) {
      utxos = await this.fetcher.fetchAddressUTxOs(walletAddress);
    }
    return utxos.filter((u) => {
      const lovelaceAmount = u.output.amount.find(
        (a: any) => a.unit === "lovelace",
      )?.quantity;
      return Number(lovelaceAmount) > lovelace;
    });
  };

  protected getAddressUtxosWithToken = async (
    walletAddress: string,
    assetHex: string,
    userUtxos: UTxO[] = [],
  ) => {
    let utxos: UTxO[] = userUtxos;
    if (this.fetcher && userUtxos.length === 0) {
      utxos = await this.fetcher.fetchAddressUTxOs(walletAddress);
    }
    return utxos.filter((u) => {
      const assetAmount = u.output.amount.find(
        (a: any) => a.unit === assetHex,
      )?.quantity;
      return Number(assetAmount) >= 1;
    });
  };

  protected getWalletInfoForTx = async () => {
    const utxos = await this.wallet?.getUtxos();
    const collateral = await this.getWalletCollateral();
    const walletAddress = await this.getWalletDappAddress();
    if (!utxos || utxos?.length === 0) {
      throw new Error("No utxos found");
    }
    if (!collateral) {
      throw new Error("No collateral found");
    }
    if (!walletAddress) {
      throw new Error("No wallet address found");
    }
    return { utxos, collateral, walletAddress };
  };

  protected _getUtxoByTxHash = async (
    txHash: string,
    scriptCbor?: string,
  ): Promise<UTxO | undefined> => {
    if (this.fetcher) {
      const utxos = await this.fetcher?.fetchUTxOs(txHash);
      let scriptUtxo = utxos[0];

      if (scriptCbor) {
        const scriptAddr = serializePlutusScript(
          { code: scriptCbor, version: this.languageVersion },
          this.stakeCredential,
          this.networkId,
        ).address;
        scriptUtxo =
          utxos.filter((utxo) => utxo.output.address === scriptAddr)[0] ||
          utxos[0];
      }

      return scriptUtxo;
    }

    return undefined;
  };
}
