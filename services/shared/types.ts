import { ethers, Wallet, HDNodeWallet } from "ethers";

// ── PaymentDetails ──────────────────────────────────────────────

export interface PaymentDetailsInput {
  serverIdentity: string;
  paymentMethod: string;
  fiatAmount: bigint;
  fiatRecipient: string;
  transactionId: string;
}

// ── EIP-712 constants ───────────────────────────────────────────

export const EIP712_DOMAIN_NAME = "RelayPayVerifier";
export const EIP712_DOMAIN_VERSION = "1";

export const EIP712_TYPES: Record<string, Array<{ name: string; type: string }>> = {
  PaymentDetails: [
    { name: "serverIdentity", type: "bytes32" },
    { name: "paymentMethod", type: "bytes32" },
    { name: "fiatAmount", type: "uint256" },
    { name: "fiatRecipient", type: "bytes32" },
    { name: "transactionId", type: "bytes32" },
  ],
};

// ── ABI encoding ────────────────────────────────────────────────

const PAYMENT_DETAILS_ABI = ["tuple(bytes32,bytes32,uint256,bytes32,bytes32)"];

export function encodePaymentDetails(details: PaymentDetailsInput): string {
  return ethers.AbiCoder.defaultAbiCoder().encode(PAYMENT_DETAILS_ABI, [[
    details.serverIdentity,
    details.paymentMethod,
    details.fiatAmount,
    details.fiatRecipient,
    details.transactionId,
  ]]);
}

// ── EIP-712 signing ─────────────────────────────────────────────

export async function signPaymentDetailsEIP712(
  details: PaymentDetailsInput,
  signer: Wallet | HDNodeWallet,
  verifierAddress: string,
  chainId: bigint
): Promise<{ attestation: string; signature: string }> {
  const attestation = encodePaymentDetails(details);

  const domain = {
    name: EIP712_DOMAIN_NAME,
    version: EIP712_DOMAIN_VERSION,
    chainId,
    verifyingContract: verifierAddress,
  };

  const value = {
    serverIdentity: details.serverIdentity,
    paymentMethod: details.paymentMethod,
    fiatAmount: details.fiatAmount,
    fiatRecipient: details.fiatRecipient,
    transactionId: details.transactionId,
  };

  const signature = await signer.signTypedData(domain, EIP712_TYPES, value);

  return { attestation, signature };
}
