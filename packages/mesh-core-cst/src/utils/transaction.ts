import { UTxO } from "@meshsdk/common";

import { TransactionInput, TransactionUnspentOutput } from "../types";
import { fromTxUnspentOutput } from "./converter";
import { deserializeTx } from "./deserializer";

export const getTransactionInputs = (
  txHex: string,
): {
  txHash: string;
  outputIndex: number;
}[] => {
  const inputs: {
    txHash: string;
    outputIndex: number;
  }[] = [];

  const deserializedTx = deserializeTx(txHex);

  deserializedTx
    .body()
    .inputs()
    .values()
    .forEach((input) => {
      inputs.push({
        txHash: input.transactionId().toString(),
        outputIndex: Number(input.index()),
      });
    });

  deserializedTx
    .body()
    .collateral()
    ?.values()
    .forEach((input) => {
      inputs.push({
        txHash: input.transactionId().toString(),
        outputIndex: Number(input.index()),
      });
    });

  deserializedTx
    .body()
    .referenceInputs()
    ?.values()
    .forEach((input) => {
      inputs.push({
        txHash: input.transactionId().toString(),
        outputIndex: Number(input.index()),
      });
    });
  return inputs;
};

/** The validity interval of a transaction, in slots; a bound it does not set is left out */
export const getTransactionValidityInterval = (
  txHex: string,
): { invalidBefore?: number; invalidHereafter?: number } => {
  const body = deserializeTx(txHex).body();
  const invalidBefore = body.validityStartInterval();
  const invalidHereafter = body.ttl();
  return {
    ...(invalidBefore !== undefined && {
      invalidBefore: Number(invalidBefore),
    }),
    ...(invalidHereafter !== undefined && {
      invalidHereafter: Number(invalidHereafter),
    }),
  };
};

/** The outputs of a transaction as UTxOs, each taken as it is decoded: a datum keeps its bytes,
 * and with them its hash */
export const getTransactionOutputs = (txHex: string): UTxO[] => {
  const outputs: UTxO[] = [];

  const deserializedTx = deserializeTx(txHex);
  const txId = deserializedTx.body().hash();
  deserializedTx
    .body()
    .outputs()
    .forEach((output, index) => {
      outputs.push(
        fromTxUnspentOutput(
          new TransactionUnspentOutput(
            new TransactionInput(txId, BigInt(index)),
            output,
          ),
        ),
      );
    });
  return outputs;
};
