// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../interfaces/IPaymentVerifier.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @title EIP712PaymentVerifier
/// @notice Production verifier using EIP-712 typed structured data signing.
///         An off-chain witness verifies a TLSNotary proof, extracts payment
///         details, and signs them as EIP-712 typed data bound to this contract
///         and chain. The escrow contract then checks the recovered signer
///         against the NotaryRegistry.
contract EIP712PaymentVerifier is IPaymentVerifier {
    using ECDSA for bytes32;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    bytes32 private constant PAYMENT_DETAILS_TYPEHASH =
        keccak256(
            "PaymentDetails(bytes32 serverIdentity,bytes32 paymentMethod,uint256 fiatAmount,bytes32 fiatRecipient,bytes32 transactionId)"
        );

    bytes32 public immutable DOMAIN_SEPARATOR;

    constructor() {
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH,
                keccak256(bytes("RelayPayVerifier")),
                keccak256(bytes("1")),
                block.chainid,
                address(this)
            )
        );
    }

    function verifyAttestation(
        bytes calldata attestation,
        bytes calldata notarySignature
    ) external view returns (PaymentDetails memory details, address notary) {
        details = abi.decode(attestation, (PaymentDetails));

        bytes32 structHash = keccak256(
            abi.encode(
                PAYMENT_DETAILS_TYPEHASH,
                details.serverIdentity,
                details.paymentMethod,
                details.fiatAmount,
                details.fiatRecipient,
                details.transactionId
            )
        );

        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash)
        );

        notary = digest.recover(notarySignature);
    }
}
