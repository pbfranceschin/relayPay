import { Wallet, HDNodeWallet } from "ethers";
import {
  PaymentDetailsInput,
  signPaymentDetailsEIP712,
} from "../shared/types";

/**
 * Mock TLSNotary verification. In production this would parse and verify
 * a TLSNotary Presentation using the `tlsn` crate. For now it always
 * returns true -- the single function boundary to replace later.
 */
export function verifyPresentation(_presentation: unknown): boolean {
  return true;
}

/**
 * Sign payment details as an EIP-712 typed-data attestation.
 * Returns ABI-encoded attestation bytes and the EIP-712 signature.
 */
export async function signPaymentDetails(
  details: PaymentDetailsInput,
  signerWallet: Wallet | HDNodeWallet,
  verifierAddress: string,
  chainId: bigint
): Promise<{ attestation: string; signature: string }> {
  return signPaymentDetailsEIP712(details, signerWallet, verifierAddress, chainId);
}
