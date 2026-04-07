# TLSNotary Integration -- Research Findings & Architecture

This document answers the research questions from SPEC.md Section 6.1 and describes the off-chain attestation service architecture needed to complete the TLSNotary integration.

---

## 1. Research Findings

### Q1: What does a TLSNotary attestation look like?

A TLSNotary attestation is a complex Rust data structure (defined in the `tlsn-core` and `tlsn-attestation` crates). It is **not** a simple JSON blob or flat binary. It contains:

- **Merkle tree commitments** to TLS transcript data (sent/received byte ranges).
- **Server identity**: domain name and ephemeral TLS public key.
- **Connection metadata**: TLS version, cipher suite.
- **Optional custom extensions**: arbitrary `(id, value)` byte pairs (e.g., prover public key, TEE attestation, nullifier).
- **Notary signature** over the above.

The Prover builds a **Presentation** from the attestation, selectively revealing specific byte ranges of the transcript while keeping others hidden. The Presentation is the shareable proof artifact.

**Key takeaway:** This format cannot be verified directly in Solidity. TLSNotary's FAQ states: *"the most practical way to verify data on-chain is to prove the data directly to an off-chain application-specific verifier."* Direct on-chain verification is on the roadmap but not yet available (as of alpha.14, January 2026).

### Q2: How does the Notary sign the attestation?

As of TLSNotary v0.1.0-alpha.14:

- **ECDSA secp256k1** signing is supported (Ethereum-compatible, added in alpha.9).
- **KECCAK256** transcript commitments are supported (added in alpha.14), alongside SHA-256 and BLAKE3.
- The Notary signs over the Merkle root of transcript commitments combined with server identity and connection info.

The signing is Ethereum-compatible, but the signed payload is the complex attestation structure, not a simple hash of application-level payment details. This is why an intermediary step (off-chain witness service) is necessary.

### Q3: How does selective disclosure work?

During the MPC-TLS session, the Prover commits to transcript byte ranges using hash-based commitments (SHA-256, BLAKE3, or KECCAK256). Later, the Prover chooses which ranges to reveal in a Presentation:

- **Revealed ranges**: plaintext bytes are disclosed.
- **Hidden ranges**: only the hash commitment is included; the verifier can confirm Merkle tree integrity without seeing the data.

This allows hiding sensitive data (auth headers, cookies, personal info) while proving the relevant payload (payment status, amount, recipient).

The `TranscriptProofBuilder` API in the `tlsn` crate handles the construction of selective disclosure proofs.

### Q4: What does ZKP2P's on-chain verifier look like?

[ZKP2P](https://github.com/zkp2p/zkp2p-v2-contracts) is a production fiat-to-crypto protocol deployed on Base. Their verification pattern:

1. **Off-chain**: A witness service receives TLSNotary presentations, verifies them, extracts payment details, and signs an EIP-712 `PaymentAttestation`.
2. **On-chain**: `SimpleAttestationVerifier` checks the EIP-712 signature against a registered witness address. `UnifiedPaymentVerifier` decodes the attestation, validates payment details against the intent, and nullifies the payment ID (replay protection).

**Contracts of interest:**
- `contracts/unifiedVerifier/SimpleAttestationVerifier.sol` -- EIP-712 signature verification
- `contracts/unifiedVerifier/UnifiedPaymentVerifier.sol` -- payment detail decoding + validation
- `contracts/lib/ThresholdSigVerifierUtils.sol` -- multi-witness threshold verification

**Pattern summary:** TLSNotary verification happens entirely off-chain. On-chain contracts only verify an EIP-712 signature from a trusted witness/notary over the extracted payment details.

---

## 2. On-chain Implementation (Done)

We implemented `EIP712PaymentVerifier.sol` following the ZKP2P pattern:

- Implements `IPaymentVerifier` (same interface as `SimplePaymentVerifier`).
- Uses EIP-712 domain separator bound to contract address + chain ID.
- Defines `PAYMENT_DETAILS_TYPEHASH` matching the `PaymentDetails` struct.
- Recovers the signer address via `ECDSA.recover` on the EIP-712 digest.
- The escrow contract checks the recovered address against `NotaryRegistry`.

No changes were needed to `RelayPayEscrow.sol` or `IPaymentVerifier` -- the pluggable verifier design works as intended.

**Advantages of EIP-712 over the Phase 1 `eth_sign` approach:**
- Domain separation prevents cross-chain and cross-contract replay.
- Wallets display human-readable typed data when signing.
- Industry-standard pattern (Uniswap Permit, ZKP2P, etc.).

---

## 3. Off-chain Attestation Service Architecture

This is the remaining piece to complete the TLSNotary integration. The attestation service is an off-chain process that bridges TLSNotary proofs to on-chain EIP-712 attestations.

### Flow

```
Relayer Agent                  Attestation Service              Escrow Contract
     │                                │                              │
     │── MPC-TLS with Notary ────────►│                              │
     │   (TLSNotary session with      │                              │
     │    api.mercadopago.com)        │                              │
     │                                │                              │
     │── Send Presentation ──────────►│                              │
     │   (selective disclosure:       │                              │
     │    reveal status, amount,      │                              │
     │    recipient, txId)            │                              │
     │                                │                              │
     │                                │── Verify TLSNotary proof     │
     │                                │── Parse transcript for       │
     │                                │   payment details            │
     │                                │── Sign EIP-712 attestation   │
     │                                │                              │
     │◄── EIP-712 attestation ────────│                              │
     │    + signature                 │                              │
     │                                                               │
     │── submitProof(attestation, sig) ─────────────────────────────►│
     │                                                               │
     │                                            verify EIP-712 sig │
     │                                            check NotaryRegistry│
     │                                            match payment details│
```

### What the attestation service must do

1. **Receive** a TLSNotary Presentation from the relayer.
2. **Verify** the presentation using the `tlsn` Rust crate (`presentation.verify(&crypto_provider)`).
3. **Validate server identity**: confirm the attested server is `api.mercadopago.com`.
4. **Parse the revealed transcript**: extract the MercadoPago `/v1/payments/{id}` JSON response. Pull out:
   - `status` (must be "approved")
   - `transaction_amount` (fiat amount in centavos)
   - `point_of_interaction.transaction_data.qr_code` or recipient identifier
   - `id` (payment transaction ID)
5. **Construct `PaymentDetails`**:
   - `serverIdentity = keccak256("api.mercadopago.com")`
   - `paymentMethod = keccak256("mercadopago-pix")`
   - `fiatAmount = transaction_amount` (in centavos)
   - `fiatRecipient = keccak256(recipient_pix_key)`
   - `transactionId = keccak256(payment_id_string)`
6. **Sign** the `PaymentDetails` as EIP-712 typed data using the service's private key (which must be registered in `NotaryRegistry` on-chain).
7. **Return** the ABI-encoded attestation bytes + EIP-712 signature to the relayer.

### Technology choices

- **Language**: Rust (the `tlsn` crate is Rust-native; wrapping in Node.js adds complexity).
- **Dependencies**: `tlsn` (verification), `ethers-rs` or `alloy` (EIP-712 signing), `serde_json` (transcript parsing).
- **Deployment**: the service can be a standalone HTTP server, or integrated into the relayer agent itself.

### Trust model

The attestation service is the trust anchor. Anyone who trusts its signing key trusts the payment proofs. To decentralize:

- **Phase 2**: Run the service inside a TEE (e.g., Intel SGX via Gramine) and include a TEE attestation as a TLSNotary custom extension. This lets verifiers confirm the code integrity of the service.
- **Phase 3**: Multiple independent attestation services with threshold signatures (matching ZKP2P's `ThresholdSigVerifierUtils` pattern).

---

## 4. References

| Resource | URL |
|---|---|
| TLSNotary repo (latest: alpha.14) | https://github.com/tlsnotary/tlsn |
| TLSNotary docs | https://tlsnotary.org/docs/ |
| `tlsn-core` Rust docs | https://tlsnotary.github.io/tlsn/tlsn_core/ |
| Attestation example | https://github.com/tlsnotary/tlsn/tree/main/crates/examples/attestation |
| Custom extensions docs | https://tlsnotary.org/docs/protocol/custom_extension |
| ZKP2P v2 contracts | https://github.com/zkp2p/zkp2p-v2-contracts |
| ZKP2P attestation verifier docs | https://mintlify.com/zkp2p/zkp2p-contracts/contracts/attestation-verifier |
| EIP-712 specification | https://eips.ethereum.org/EIPS/eip-712 |
