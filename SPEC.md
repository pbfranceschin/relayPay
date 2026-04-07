# RelayPay -- Implementation Spec

> Reference: `whitepaper.md` in this repo for full protocol rationale, trust model, and roadmap.

---

## 1. Context

RelayPay is a decentralized, non-custodial protocol that lets crypto holders pay fiat-only merchants (or trade P2P) through a permissionless network of payment relayers. The relayer pays fiat on behalf of the depositor, proves it via a TLSNotary attestation of the payment processor's API response, and claims escrowed crypto on-chain.

**Current state of the repo:** the existing code (`contracts/PIXPaymentVerifier.sol`, `src/`) is an abandoned prototype based on email parsing and vlayer ZK proofs. It has no real verification logic and should be replaced entirely. The Hardhat + TypeScript toolchain and `package.json` can be reused as scaffolding.

---

## 2. Architecture Summary

```
DEPOSIT ──► FULFILL ──► PROVE ──► SETTLE

Depositor                Escrow Contract              Relayer
   │                          │                          │
   │── createOrder() ────────►│                          │
   │   (locks crypto)         │                          │
   │                          │◄── claimOrder() ─────────│
   │                          │                          │
   │                          │    [relayer pays fiat     │
   │                          │     off-chain]            │
   │                          │                          │
   │                          │◄── submitProof() ────────│
   │                          │    (TLSNotary attestation)│
   │                          │                          │
   │                          │── [settlement delay] ───►│
   │                          │                          │
   │                          │◄── finalizeSettlement() ─│
   │                          │── release crypto ───────►│
```

**On-chain contracts (Solidity):**
- `RelayPayEscrow` -- order lifecycle, escrow, proof verification, settlement.
- `NotaryRegistry` -- manages trusted Notary public keys (Phase 1: governance-only).
- `IPaymentVerifier` -- interface for attestation verification. Escrow delegates to this.

**Off-chain components (future, not in initial scope):**
- TLSNotary Notary server (self-hosted Rust binary).
- Relayer agent (monitors contract, pays fiat, generates attestation, submits proof).
- Frontend (depositor UI, relayer dashboard).

---

## 3. Scope -- What to Build Now

**In scope (Phase 1 contracts + tests):**
1. Smart contracts: `IPaymentVerifier`, `NotaryRegistry`, `RelayPayEscrow`.
2. Full Hardhat test suite covering the entire order lifecycle.
3. Deploy script for local Hardhat network.

**Out of scope (later phases):**
- TLSNotary integration (Rust agent, Notary server).
- Frontend.
- Optimistic Notarization (settlement delay is scaffolded but challenge/slashing logic is Phase 2).
- Relayer reputation.
- Multi-chain deployment.

---

## 4. Smart Contract Spec

### 4.1 `IPaymentVerifier` (Interface)

The escrow contract delegates attestation verification to a pluggable verifier. This decouples escrow logic from the specifics of how TLSNotary attestations are parsed and verified. The verifier can be upgraded/swapped without changing the escrow contract.

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

struct PaymentDetails {
    bytes32 serverIdentity;   // keccak256 of the attested server name (e.g., "api.mercadopago.com")
    bytes32 paymentMethod;    // keccak256 of payment method string (e.g., "mercadopago-pix")
    uint256 fiatAmount;       // fiat amount in smallest unit (centavos)
    bytes32 fiatRecipient;    // keccak256 of recipient identifier (PIX key)
    bytes32 transactionId;    // unique payment transaction ID from payment processor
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
```

**Phase 1 implementation: `SimplePaymentVerifier`**

For Phase 1, the verifier:
1. ABI-decodes the attestation bytes into a `PaymentDetails` struct.
2. Recovers the signer address from `keccak256(attestation)` + signature via `ecrecover`.
3. Returns the decoded details and recovered address.

The escrow contract then checks `notaryRegistry.isNotary(notary)` and matches the details to the order.

> **TLSNotary research task (Track B):** once the actual TLSNotary attestation format is understood, a `TLSNotaryVerifier` implementation replaces `SimplePaymentVerifier`. The escrow contract does not change. See Section 6 for details.

### 4.2 `NotaryRegistry`

Manages the set of trusted Notary signing keys. Phase 1 is governance-only (owner/multisig). Phase 2 adds permissionless staking.

```
State:
  owner                          address
  notaries                       mapping(address => bool)
  notaryList                     address[]  (for enumeration)

Events:
  NotaryAdded(address indexed notary)
  NotaryRemoved(address indexed notary)
  OwnershipTransferred(address indexed previousOwner, address indexed newOwner)

Functions:
  addNotary(address notary)          onlyOwner
  removeNotary(address notary)       onlyOwner
  isNotary(address notary) → bool    view
  getNotaries() → address[]          view
  transferOwnership(address)         onlyOwner
```

### 4.3 `RelayPayEscrow`

The core contract. Manages order creation, claiming, proof submission, settlement, and cancellation.

#### Constants & Config

```
owner                   address     (governance)
verifier                IPaymentVerifier
notaryRegistry          NotaryRegistry
treasury                address     (receives protocol fees)
protocolFeeBps          uint256     (basis points, e.g. 30 = 0.3%)
settlementDelay         uint256     (seconds; Phase 1 can be 0, scaffolded for Phase 2)
minFulfillmentWindow    uint256     (e.g. 30 minutes)
maxFulfillmentWindow    uint256     (e.g. 24 hours)
nextOrderId             uint256     (counter)
```

#### Order Struct

```solidity
enum OrderStatus { Open, Claimed, Proven, Settled, Cancelled }

struct Order {
    address depositor;
    address token;              // ERC-20 address, or address(0) for native ETH
    uint256 amount;             // total escrowed (includes protocol fee)
    uint256 fiatAmount;         // fiat amount in smallest unit (centavos)
    bytes32 fiatRecipient;      // keccak256 of recipient identifier
    bytes32 paymentMethod;      // keccak256 of payment method string
    uint256 claimDeadline;      // timestamp: depositor can cancel if unclaimed by this time
    uint256 fulfillmentDeadline;// timestamp: relayer must submit proof by this time (set on claim)
    uint256 fulfillmentWindow;  // duration in seconds (set by depositor at creation)
    address relayer;            // assigned relayer (address(0) if unclaimed)
    uint256 attestationTimestamp;// block.timestamp of proof submission
    OrderStatus status;
    bytes32 transactionId;      // payment processor tx ID (set on proof, prevents replay)
}
```

#### State

```
orders                  mapping(uint256 => Order)
usedTransactionIds      mapping(bytes32 => bool)    (global replay protection)
```

#### Events

```
OrderCreated(uint256 indexed orderId, address indexed depositor, address token, uint256 amount, uint256 fiatAmount, bytes32 fiatRecipient, bytes32 paymentMethod, uint256 claimDeadline, uint256 fulfillmentWindow)
OrderClaimed(uint256 indexed orderId, address indexed relayer, uint256 fulfillmentDeadline)
OrderProven(uint256 indexed orderId, bytes32 transactionId, uint256 attestationTimestamp)
OrderSettled(uint256 indexed orderId, address indexed relayer, uint256 relayerPayout, uint256 protocolFee)
OrderCancelled(uint256 indexed orderId, address indexed depositor)
ClaimReleased(uint256 indexed orderId, address indexed relayer)
```

#### Functions

**`createOrder(address token, uint256 amount, uint256 fiatAmount, bytes32 fiatRecipient, bytes32 paymentMethod, uint256 claimDeadline, uint256 fulfillmentWindow) → uint256 orderId`**

- If `token == address(0)`: accept native ETH via `msg.value`, require `msg.value == amount`.
- If `token != address(0)`: call `IERC20(token).transferFrom(msg.sender, address(this), amount)`.
- Validate: `amount > 0`, `fiatAmount > 0`, `claimDeadline > block.timestamp`, `fulfillmentWindow >= minFulfillmentWindow && fulfillmentWindow <= maxFulfillmentWindow`.
- Store order with `status = Open`, `relayer = address(0)`.
- Emit `OrderCreated`.
- Return `nextOrderId++`.

**`claimOrder(uint256 orderId)`**

- Require: `status == Open`, `block.timestamp < claimDeadline`.
- Set `relayer = msg.sender`, `fulfillmentDeadline = block.timestamp + order.fulfillmentWindow`, `status = Claimed`.
- Emit `OrderClaimed`.

**`submitProof(uint256 orderId, bytes calldata attestation, bytes calldata notarySignature)`**

- Require: `status == Claimed`, `msg.sender == order.relayer`, `block.timestamp <= order.fulfillmentDeadline`.
- Call `verifier.verifyAttestation(attestation, notarySignature)` → `(details, notary)`.
- Require: `notaryRegistry.isNotary(notary)`.
- Require: `details.fiatAmount == order.fiatAmount`.
- Require: `details.fiatRecipient == order.fiatRecipient`.
- Require: `details.paymentMethod == order.paymentMethod`.
- Require: `!usedTransactionIds[details.transactionId]`.
- Set `usedTransactionIds[details.transactionId] = true`.
- Set `order.transactionId = details.transactionId`, `order.attestationTimestamp = block.timestamp`, `order.status = Proven`.
- Emit `OrderProven`.

**`finalizeSettlement(uint256 orderId)`**

- Require: `status == Proven`, `block.timestamp >= order.attestationTimestamp + settlementDelay`.
- Calculate `protocolFee = order.amount * protocolFeeBps / 10000`.
- Calculate `relayerPayout = order.amount - protocolFee`.
- Set `status = Settled`.
- Transfer `protocolFee` to `treasury`.
- Transfer `relayerPayout` to `order.relayer`.
- Emit `OrderSettled`.

> **Note on Phase 1:** `settlementDelay` can be set to `0`, making `finalizeSettlement` callable immediately after `submitProof`. This preserves the two-step flow for Phase 2 without adding delay in Phase 1. Alternatively, `submitProof` and `finalizeSettlement` could be combined into a single call via a convenience function.

**`cancelOrder(uint256 orderId)`**

- Require: `msg.sender == order.depositor`.
- If `status == Open`: require `block.timestamp >= order.claimDeadline`.
- If `status == Claimed`: require `block.timestamp > order.fulfillmentDeadline`.
- No cancel allowed if `status == Proven`, `Settled`, or `Cancelled`.
- Set `status = Cancelled`.
- Transfer `order.amount` back to `order.depositor`.
- Emit `OrderCancelled`.

**`releaseClaim(uint256 orderId)`**

- Require: `status == Claimed`, `msg.sender == order.relayer`.
- Set `relayer = address(0)`, `fulfillmentDeadline = 0`, `status = Open`.
- Emit `ClaimReleased`.

> **Question:** should releasing a claim reset the `claimDeadline`? Probably not -- the original depositor-set deadline stands. If it has already passed, the depositor can cancel.

**Admin functions (onlyOwner):**

- `setProtocolFeeBps(uint256 newFeeBps)` -- max 1000 (10%).
- `setSettlementDelay(uint256 newDelay)`.
- `setTreasury(address newTreasury)`.
- `setVerifier(IPaymentVerifier newVerifier)`.
- `setFulfillmentWindowBounds(uint256 min, uint256 max)`.
- `transferOwnership(address newOwner)`.

#### Security Considerations

- **Reentrancy:** use `ReentrancyGuard` (OpenZeppelin) on all functions that transfer tokens/ETH.
- **Integer overflow:** Solidity 0.8+ has built-in overflow checks; no SafeMath needed.
- **ERC-20 approvals:** use `SafeERC20` (OpenZeppelin) for `transferFrom` and `transfer` to handle non-standard return values.
- **Native ETH handling:** use `Address.sendValue` (OpenZeppelin) instead of raw `.transfer()` to avoid gas limit issues.

---

## 5. Project Structure

```
contracts/
  interfaces/
    IPaymentVerifier.sol
  NotaryRegistry.sol
  RelayPayEscrow.sol
  verifiers/
    SimplePaymentVerifier.sol       # Phase 1: ABI-decode + ecrecover
test/
  NotaryRegistry.test.ts
  RelayPayEscrow.test.ts
  SimplePaymentVerifier.test.ts
  helpers/
    fixtures.ts                     # shared deploy fixtures
    attestation.ts                  # helper to create mock attestations + signatures
scripts/
  deploy.ts
hardhat.config.ts
package.json
whitepaper.md
SPEC.md                             # this file
```

Old files to remove: `contracts/PIXPaymentVerifier.sol`, `src/client.ts`, `src/emailParser.ts`, `src/contractInteraction.ts`, `src/proofGenerator.ts`, `src/types/`, `dist/`, `proof_*.json`, `.env` (contains leaked private key).

---

## 6. TLSNotary Integration -- Research Track

The `SimplePaymentVerifier` is a stand-in. The real integration requires understanding TLSNotary's actual output format. This section documents what needs to be researched and where to look.

### 6.1 Key Questions

1. **What does a TLSNotary attestation look like?** Binary format? JSON? What fields are present?
2. **How does the Notary sign the attestation?** ECDSA over keccak256? Or a different hash/signing scheme?
3. **How does selective disclosure work?** Are hidden fields committed (Pedersen hash, Poseidon hash)? How are disclosed fields laid out?
4. **What does ZKP2P's on-chain verifier look like?** ZKP2P already verifies TLSNotary attestations on-chain. Their contracts are the best reference implementation.

### 6.2 Where to Look

- **TLSNotary repo:** https://github.com/tlsnotary/tlsn
  - Rust crate `tlsn-core` for attestation types.
  - `tlsn-verifier` for verification logic.
  - Examples in `tlsn/examples/`.
- **TLSNotary Notary server:** https://github.com/tlsnotary/notary-server
- **ZKP2P contracts:** https://github.com/zkp2p/zkp2p-v2-contracts
  - Look for their TLSNotary verifier implementation.
  - This is the most directly relevant reference for Solidity-side verification.
- **TLSNotary docs:** https://docs.tlsnotary.org/

### 6.3 Integration Path

Once the attestation format is understood:
1. Write `TLSNotaryVerifier.sol` implementing `IPaymentVerifier`.
2. Write a proof generation script (Rust or TS wrapper around TLSNotary Prover API) that:
   - Connects to the Notary server.
   - Makes an MPC-TLS request to `api.mercadopago.com/v1/payments/{id}`.
   - Applies selective disclosure (reveal: status, amount, recipient, txId; hide: auth headers, cookies).
   - Returns the attestation + Notary signature in the format expected by the Solidity verifier.
3. Update the deploy script to use `TLSNotaryVerifier` instead of `SimplePaymentVerifier`.

---

## 7. Test Plan

All tests use Hardhat's local network with ethers.js. Use `loadFixture` for shared setup.

### 7.1 `NotaryRegistry.test.ts`

- Owner can add a Notary.
- Owner can remove a Notary.
- Non-owner cannot add/remove.
- `isNotary` returns correct values.
- `getNotaries` returns the full list.
- Cannot add address(0).
- Cannot add duplicate.
- Ownership transfer works.

### 7.2 `SimplePaymentVerifier.test.ts`

- Valid attestation + signature recovers correct Notary address.
- Invalid signature reverts or returns wrong address.
- Malformed attestation reverts.

### 7.3 `RelayPayEscrow.test.ts`

**Order creation:**
- Creates order with ERC-20 token (use a mock ERC-20).
- Creates order with native ETH.
- Emits `OrderCreated` with correct params.
- Reverts if amount is 0.
- Reverts if `msg.value` doesn't match amount for ETH orders.
- Reverts if claimDeadline is in the past.
- Reverts if fulfillmentWindow is out of bounds.
- Token is transferred from depositor to contract.

**Claiming:**
- Relayer can claim an open order.
- Sets fulfillment deadline correctly.
- Reverts if order is not open.
- Reverts if claim deadline has passed.
- Emits `OrderClaimed`.

**Proof submission:**
- Relayer submits valid proof, order transitions to `Proven`.
- Reverts if caller is not the assigned relayer.
- Reverts if fulfillment deadline has passed.
- Reverts if order is not in `Claimed` status.
- Reverts if Notary is not registered.
- Reverts if fiat amount doesn't match.
- Reverts if fiat recipient doesn't match.
- Reverts if payment method doesn't match.
- Reverts if transaction ID has been used (replay).
- Emits `OrderProven`.

**Settlement:**
- `finalizeSettlement` releases funds after settlement delay.
- Protocol fee goes to treasury.
- Relayer payout goes to relayer.
- Reverts if settlement delay has not elapsed.
- Reverts if order is not in `Proven` status.
- Emits `OrderSettled`.
- Works for both ERC-20 and native ETH.

**Cancellation:**
- Depositor cancels an unclaimed order after claim deadline.
- Depositor cancels a claimed order after fulfillment deadline.
- Reverts if depositor tries to cancel before deadline.
- Reverts if non-depositor tries to cancel.
- Reverts if order is already settled or cancelled.
- Funds returned to depositor.
- Emits `OrderCancelled`.

**Claim release:**
- Relayer releases claim, order returns to Open.
- Reverts if caller is not the relayer.
- Reverts if order is not Claimed.
- Emits `ClaimReleased`.

**Replay protection:**
- Second order with same payment transaction ID is rejected.

**Admin:**
- Owner can update fee, delay, treasury, verifier, fulfillment bounds.
- Non-owner cannot.
- Fee cannot exceed max.

**End-to-end:**
- Full lifecycle: create → claim → prove → settle (ERC-20).
- Full lifecycle: create → claim → prove → settle (ETH).
- Create → claim deadline passes → cancel.
- Create → claim → fulfillment deadline passes → cancel.
- Create → claim → relayer releases → another relayer claims → proves → settles.

---

## 8. Implementation Order

Execute these tasks sequentially. Each task should produce a working, tested artifact.

### Task 1: Project cleanup and dependencies

- Delete old prototype files: `contracts/PIXPaymentVerifier.sol`, all `src/*.ts` files, `dist/`, `proof_*.json`.
- Keep: `hardhat.config.ts`, `package.json`, `tsconfig.json`, `node_modules/`, `whitepaper.md`, `SPEC.md`.
- Install OpenZeppelin contracts: `yarn add @openzeppelin/contracts`.
- Update `hardhat.config.ts`: bump solidity to `0.8.24`, remove sepolia network config, remove dotenv dependency.
- Update `package.json`: change name to `relaypay-protocol`, update description.
- Create the directory structure: `contracts/interfaces/`, `contracts/verifiers/`, `test/helpers/`.

### Task 2: `IPaymentVerifier` interface

- Write `contracts/interfaces/IPaymentVerifier.sol` with the `PaymentDetails` struct and `verifyAttestation` function as specified in Section 4.1.

### Task 3: `NotaryRegistry` contract + tests

- Write `contracts/NotaryRegistry.sol` as specified in Section 4.2.
- Use OpenZeppelin `Ownable` for access control.
- Write `test/NotaryRegistry.test.ts` covering all cases from Section 7.1.

### Task 4: `SimplePaymentVerifier` contract + tests

- Write `contracts/verifiers/SimplePaymentVerifier.sol`.
- Implementation: ABI-decode attestation into `PaymentDetails`, recover signer via `ECDSA.recover` (OpenZeppelin).
- Write `test/SimplePaymentVerifier.test.ts`.
- Write `test/helpers/attestation.ts` -- helper to encode a `PaymentDetails` struct into attestation bytes and sign with an ethers.js wallet. This helper is reused in escrow tests.

### Task 5: `RelayPayEscrow` contract + tests

- Write `contracts/RelayPayEscrow.sol` as specified in Section 4.3.
- Use OpenZeppelin: `ReentrancyGuard`, `SafeERC20`, `Ownable`.
- Write `test/helpers/fixtures.ts` -- shared `loadFixture` deploying all contracts, a mock ERC-20, and test wallets.
- Write `test/RelayPayEscrow.test.ts` covering all cases from Section 7.3.

### Task 6: Deploy script

- Write `scripts/deploy.ts` deploying `NotaryRegistry`, `SimplePaymentVerifier`, and `RelayPayEscrow` to local Hardhat network.
- Register one Notary key in the registry.
- Print deployed addresses.

---

## 9. Tech Stack

| Component | Choice |
|---|---|
| Smart contracts | Solidity 0.8.24 |
| Framework | Hardhat |
| Testing | Hardhat + Chai + ethers.js v6 |
| Libraries | OpenZeppelin Contracts v5 |
| Language | TypeScript (tests, scripts) |
| Target chain | Base (L2), but develop/test on Hardhat local |

---

## 10. Open Design Questions

These do not block Phase 1 implementation but should be resolved before mainnet:

1. **Should `submitProof` + `finalizeSettlement` be combinable?** A convenience function `submitProofAndSettle` that does both atomically when `settlementDelay == 0` would save gas in Phase 1. Alternatively, keep them separate for consistency.

2. **Order enumeration.** The current design uses a counter (`nextOrderId`). Should we add mappings for `depositorOrders[address][]` and `relayerOrders[address][]` for efficient querying? Or handle this off-chain via events?

3. **Partial fills.** The current design is all-or-nothing per order. Should we support partial fills (e.g., depositor wants R$1000 paid, two relayers each pay R$500)? This adds significant complexity and is likely not worth it for Phase 1.

4. **Token whitelist.** Should the protocol restrict which tokens can be escrowed, or allow any ERC-20? A whitelist reduces risk from malicious tokens but adds governance overhead.

5. **`claimDeadline` reset on claim release.** When a relayer releases a claim, should the `claimDeadline` be extended? Currently it is not, meaning the depositor might be able to cancel immediately after a claim release if the original deadline passed.
