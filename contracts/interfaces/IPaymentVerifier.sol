// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

struct PaymentDetails {
    bytes32 serverIdentity;  // keccak256 of the attested server name (e.g., "api.mercadopago.com")
    bytes32 paymentMethod;   // keccak256 of payment method string (e.g., "mercadopago-pix")
    uint256 fiatAmount;      // fiat amount in smallest unit (centavos)
    bytes32 fiatRecipient;   // keccak256 of recipient identifier (PIX key)
    bytes32 transactionId;   // unique payment transaction ID from payment processor
}

interface IPaymentVerifier {
    /// @notice Verify attestation and extract payment details.
    /// @param attestation  Raw attestation bytes (format depends on implementation).
    /// @param notarySignature  ECDSA signature from the Notary over the attestation.
    /// @return details  Extracted and verified payment details.
    /// @return notary  Address recovered from the signature (caller checks registry).
    function verifyAttestation(
        bytes calldata attestation,
        bytes calldata notarySignature
    ) external view returns (PaymentDetails memory details, address notary);
}
