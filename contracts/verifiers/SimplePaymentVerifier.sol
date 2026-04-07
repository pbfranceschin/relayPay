// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../interfaces/IPaymentVerifier.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

/// @title SimplePaymentVerifier
/// @notice Phase 1 verifier: ABI-decodes attestation bytes into PaymentDetails
///         and recovers the Notary signer via ECDSA. Will be replaced by a
///         TLSNotary-aware verifier in Phase 2.
contract SimplePaymentVerifier is IPaymentVerifier {
    using ECDSA for bytes32;
    using MessageHashUtils for bytes32;

    function verifyAttestation(
        bytes calldata attestation,
        bytes calldata notarySignature
    ) external pure returns (PaymentDetails memory details, address notary) {
        details = abi.decode(attestation, (PaymentDetails));

        bytes32 digest = keccak256(attestation).toEthSignedMessageHash();
        notary = digest.recover(notarySignature);
    }
}
