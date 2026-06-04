# RelayPay Protocol

**Trustless Fiat Payment Relay via zkTLS Attestation**

*Version 0.1 -- March 2026*

---

## 1. Abstract

RelayPay is a decentralized, non-custodial protocol that enables crypto holders to pay fiat-only merchants through a permissionless network of payment relayers. A depositor locks cryptocurrency in an on-chain escrow smart contract and specifies a fiat payment to be made. A relayer fulfills the fiat payment on the depositor's behalf, then proves the payment occurred by generating a cryptographic attestation of the payment processor's API response using TLSNotary, an MPC-based zkTLS protocol. The on-chain contract verifies the attestation and releases the escrowed crypto to the relayer. The protocol requires no custodians, no oracles, and no KYC. The same escrow and attestation architecture supports peer-to-peer fiat-to-crypto exchange with zero additional contract logic. PIX, Brazil's dominant instant payment system, serves as the first implementation.

---

## 2. Introduction

### 2.1 The Problem

Cryptocurrency adoption is constrained by a fundamental friction: the fiat-crypto boundary. A crypto holder who wants to pay a fiat-only merchant must first off-ramp through a centralized exchange, incur KYC requirements, wait for bank settlement, and then make the fiat payment separately. A fiat holder who wants to acquire crypto faces the inverse: centralized on-ramps with identity verification, custodial risk, and geographic restrictions.

Existing solutions fall into two categories, each with significant trade-offs:

**Centralized P2P platforms** (Binance P2P, NoOnes) provide custodial escrow and centralized arbitration. They require full KYC, hold user funds, and act as the ultimate arbiter of disputes. Users trust the platform operator with both their identity and their assets.

**Decentralized P2P protocols** (Bisq, Hodl Hodl) eliminate custodial risk through multisig escrow but rely on manual confirmation and human arbitration to verify fiat payments. There is no cryptographic proof that a fiat payment occurred; the system depends on reputation and economic incentives.

Neither category provides what is fundamentally needed: a **trustless, cryptographic proof that a fiat payment was made**, verifiable on-chain without human intervention.

### 2.2 The Opportunity

Recent advances in zkTLS (zero-knowledge Transport Layer Security) make it possible to generate cryptographic proofs of data served by any HTTPS endpoint. A user can prove that a payment processor's API returned `"status": "approved"` for a specific transaction without revealing authentication credentials or other sensitive data. This proof can be verified on-chain.

RelayPay combines this capability with a simple escrow mechanism to create a trustless payment relay: anyone can pay fiat on behalf of a crypto holder and cryptographically prove they did so, claiming escrowed crypto as compensation.

---

## 3. Protocol Overview

RelayPay connects three roles:

- **Depositor**: holds cryptocurrency, wants a fiat payment made on their behalf.
- **Relayer**: holds fiat liquidity, wants to earn cryptocurrency by fulfilling payment requests.
- **Recipient**: receives the fiat payment (a merchant, a service provider, or a P2P counterparty). The recipient is off-chain and has no interaction with the protocol.

The protocol lifecycle proceeds in four stages:

```
DEPOSIT ──► FULFILL ──► PROVE ──► SETTLE
```

1. **Deposit**: the depositor locks crypto in the escrow contract, specifying the fiat payment details (recipient, amount, payment method, deadline) and the relayer's compensation.
2. **Fulfill**: a relayer claims the order and executes the fiat payment to the recipient through a supported payment method.
3. **Prove**: the relayer generates a TLSNotary attestation of the payment processor's API response confirming the payment.
4. **Settle**: the relayer submits the attestation on-chain. The contract verifies the Notary's signature and checks that the attested payment details match the order. If valid, the escrowed crypto enters a short settlement delay (challengeable) before release to the relayer.

```
  Depositor                    Escrow Contract                    Relayer
     │                              │                               │
     │── deposit(token, amount, ───►│                               │
     │    fiatDetails, deadline)    │  crypto locked                │
     │                              │                               │
     │                              │◄── claimOrder(orderId) ───────│
     │                              │    order assigned to relayer  │
     │                              │                               │
     │                              │              ┌────────────────│
     │                              │              │ relayer pays   │
     │                              │              │ fiat to        │
     │                              │              │ recipient      │
     │                              │              │ off-chain      │
     │                              │              └────────────────│
     │                              │                               │
     │                              │◄── submitProof(orderId, ──────│
     │                              │     attestation, signature)   │
     │                              │                               │
     │                              │  verify Notary signature      │
     │                              │  match attested fields        │
     │                              │  to order details             │
     │                              │                               │
     │                              │── release crypto ────────────►│
     │                              │                               │
```

If no relayer fulfills the order before the deadline, the depositor reclaims their crypto. If a relayer claims but fails to submit a valid proof within the fulfillment window, the order returns to the open pool (or the depositor reclaims after timeout).

---

## 4. Payment Relay

### 4.1 Detailed Flow

Consider a concrete example: Alice holds USDC and wants to pay a Brazilian merchant R$500 via PIX.

1. **Alice creates an order** on-chain:
   - Deposits 105 USDC into escrow.
   - Specifies: recipient PIX key `merchant@store.com`, amount R$500, payment method PIX, deadline 2 hours.
   - The 105 USDC includes the fiat equivalent (100 USDC at ~5 BRL/USD) plus a 5 USDC relayer fee.

2. **Bob (a relayer agent)** monitors the contract, sees the order, and evaluates profitability. The 5 USDC fee exceeds his cost of sending R$500 via MercadoPago. Bob calls `claimOrder(orderId)`.

3. **Bob pays R$500** to `merchant@store.com` via Asaas's PIX Transfer API.

4. **Bob queries Asaas** to confirm the payment: `GET /v3/transfers/{id}`. The response includes `"status": "DONE"`, `"value": 500.00`, and the recipient PIX key.

5. **Bob generates a TLSNotary attestation** of this API response. The Notary server co-operated the TLS session via MPC and signs an attestation binding the payment confirmation to Asaas's TLS certificate.

6. **Bob submits the attestation** on-chain. The contract verifies:
   - The attestation is signed by a trusted Notary.
   - The attested server is `api.asaas.com`.
   - The attested payment status is `DONE`.
   - The attested amount matches the order (R$500).
   - The attested recipient matches the order (`merchant@store.com`).

7. **After the settlement delay passes with no challenge, 105 USDC is released to Bob.** Alice's merchant received the fiat payment. Bob earned a profit on the spread. No party needed to trust the other.

### 4.2 Roles and Incentives

| Role | Provides | Receives | Incentive |
|---|---|---|---|
| Depositor | Crypto (escrow) + relayer fee | Fiat payment made to their specified recipient | Convenience: pay any fiat merchant using only crypto |
| Relayer | Fiat payment + TLSNotary proof | Escrowed crypto (including fee) | Profit: the relayer fee exceeds the cost of the fiat payment |
| Recipient | Goods/services to the depositor | Fiat payment | Normal commerce: unaware of the protocol |

### 4.3 Fee Model

Fees have two components:

- **Protocol fee**: a percentage of the escrowed amount, collected by the protocol treasury on settlement. Configurable by governance; initially set at a fixed rate (e.g., 0.3%).
- **Relayer spread**: determined by market dynamics. The depositor specifies how much crypto they will escrow for a given fiat amount. Relayers compete by accepting orders with tighter spreads. No minimum or maximum is enforced by the protocol.

Both fees are deducted from the escrowed amount at settlement. The protocol fee goes to the treasury contract; the remainder goes to the relayer.

### 4.4 Timeouts and Cancellation

Two time windows govern each order:

- **Claim deadline**: the maximum time an order can remain unclaimed in the open pool. If no relayer claims it within this window, the depositor can withdraw their escrowed funds via `cancelOrder(orderId)`.
- **Fulfillment window**: once a relayer claims an order, they have a fixed window to submit a valid proof. If the window expires without a valid proof, the claim lapses and the order returns to the open pool (allowing another relayer to attempt fulfillment) or the depositor may cancel.

These parameters are set by the depositor at order creation, within protocol-enforced bounds (e.g., minimum fulfillment window of 30 minutes, maximum of 24 hours).

---

## 5. P2P Exchange

The same escrow and attestation architecture supports direct peer-to-peer fiat-to-crypto exchange with no additional contract logic.

### 5.1 How It Works

In the P2P exchange use case, the roles map as follows:

| Payment Relay | P2P Exchange |
|---|---|
| Depositor (wants to pay a merchant) | Seller (wants to sell crypto for fiat) |
| Relayer (pays the merchant, earns crypto) | Buyer (pays fiat, receives crypto) |
| Recipient (the merchant) | Recipient (the seller themselves) |

The flow is identical:

1. Seller deposits crypto in escrow, specifying their own PIX key as the fiat recipient and the price.
2. Buyer claims the order and sends PIX to the seller's key.
3. Buyer generates a TLSNotary attestation of the payment.
4. Buyer submits the proof on-chain. Contract verifies and releases crypto to the buyer.

The contract does not distinguish between a "payment relay order" and a "P2P exchange order." In both cases, it escrows crypto, waits for an attestation that the specified fiat payment occurred, and releases funds. The difference is purely in the user's intent, not in the protocol mechanics.

### 5.2 Minimal Additional Cost

Supporting both use cases requires:
- Zero additional smart contract logic.
- Zero additional on-chain verification.
- A different frontend flow (order book UI for P2P exchange vs. payment request form for relay), but the same contract interactions.

This dual utility strengthens the protocol's value proposition: relayer agents that fulfill payment requests in quiet periods can also serve as market makers on the P2P exchange, and vice versa. Liquidity is shared across both use cases.

---

## 6. TLSNotary Integration

### 6.1 Why TLSNotary

Several zkTLS approaches were evaluated for the attestation layer. TLSNotary was selected for the following reasons:

**MPC-TLS model provides cryptographic participation, not mere observation.** TLSNotary's Notary co-computes the TLS handshake via two-party secure computation. It holds a share of the session keys and jointly verifies the server's certificate as part of the MPC protocol. The attestation is derived from the MPC transcript, cryptographically binding the Notary's participation to a real TLS session with a verified server. This is fundamentally stronger than proxy-based approaches (such as Reclaim Protocol) where the attestor observes encrypted traffic but does not participate in the handshake, making server identity verification a policy decision rather than a cryptographic guarantee.

**Strongest path to decentralized attestation.** The MPC transcript produces auditable cryptographic artifacts with internal mathematical consistency. This enables construction of fraud proofs: if a Notary fabricated an attestation without participating in a real TLS session, the inconsistency in the transcript is detectable by a third party. This property is essential for building a decentralized Notary network with slashing (see Section 7).

**No vendor dependency.** TLSNotary is open source under Apache 2.0 and MIT dual license. The Notary server is a self-hostable Rust binary. There is no per-proof pricing, no API key dependency, and no vendor approval process for adding new payment methods.

**Ethereum Foundation backing.** TLSNotary is developed by Privacy & Scaling Explorations (PSE), a research and development lab of the Ethereum Foundation. The project has been actively maintained for over a decade, with a full Rust rewrite incorporating modern cryptographic protocols completed in 2022.

**Alternative approaches considered:**

- *Reclaim Protocol*: proxy-based zkTLS, open-sourced under AGPL. Faster proof generation and TLS 1.3 support, but weaker server identity guarantees (the proxy cannot verify the server certificate in TLS 1.3 since it is encrypted) and less suitable for decentralized attestation due to the absence of auditable MPC transcripts for fraud proof construction.

- *VEFAS*: zkVM-based approach (RISC0/SP1) that eliminates the third party entirely. However, TLS does not provide non-repudiation of application data. The client possesses the full symmetric session key and can fabricate server responses that produce valid ZK proofs. Without a third party constraining the client's key access, the security model breaks for adversarial provers, which is the relevant threat model for a financial protocol.

### 6.2 Proof Generation

TLSNotary supports two proof generation paths, both relevant to RelayPay:

**Programmatic (Rust API)** -- for automated relayer agents. The agent establishes an MPC-TLS session with the Notary, sends an API request to the payment processor (e.g., `GET api.mercadopago.com/v1/payments/{id}`), and receives a signed attestation. No browser, no human interaction. The full flow completes in 4-15 seconds depending on network conditions.

```
Relayer Agent              Notary Server            Payment API
     │                         │                        │
     │── MPC-TLS setup  ──────►│                        │
     │◄─────────────────────── │                        │
     │                         │                        │
     │── API request (via MPC-TLS tunnel)  ────────────►│
     │◄── API response (encrypted, co-held keys)  ──────│
     │                         │                        │
     │── selective disclosure─►│                        │
     │◄── signed attestation ──│                        │
     │                         │                        │
     │── submit on-chain                                │
```

**Browser plugin (JavaScript)** -- for human users in the P2P exchange flow. The user installs the TLSNotary browser extension with a RelayPay plugin. The plugin opens the user's bank portal in a managed window, intercepts the HTTP request for the PIX receipt, and generates a TLSNotary proof with selective disclosure of relevant fields. One plugin is required per supported bank, but multiple banks can be supported simultaneously.

### 6.3 Attestation Contents

A TLSNotary attestation submitted to the escrow contract contains:

| Field | Description |
|---|---|
| Server identity | TLS certificate fingerprint, binding the attestation to a specific payment processor (e.g., `api.mercadopago.com`) |
| Payment status | Selectively disclosed from the API response (e.g., `"approved"`) |
| Amount | Selectively disclosed fiat amount (e.g., `500.00`) |
| Recipient | Selectively disclosed recipient identifier (e.g., PIX key) |
| Transaction ID | Selectively disclosed unique payment identifier (prevents replay) |
| Notary signature | ECDSA signature over the above fields by the Notary's key |

Sensitive fields (authentication headers, cookies, payer identity) are committed via Pedersen hashing and never revealed.

---

## 7. Trust Model and Security

### 7.1 Progressive Decentralization

The protocol's trust assumptions evolve through three phases, each strictly reducing the trust required:

**Phase 1 -- Single Notary.** At launch, the protocol operator runs a single Notary server. The on-chain contract stores the Notary's public key. Proof verification is a single ECDSA signature check (`ecrecover`). The trust assumption is equivalent to a single oracle: users trust that the Notary honestly participated in the MPC-TLS session and did not collude with a Prover to fabricate an attestation. This is the simplest deployment and sufficient for a testnet launch and early mainnet.

**Phase 2 -- Optimistic Notarization.** Multiple independent parties operate Notary servers and stake collateral in the Notary registry contract. A single Notary attests to each payment (fast path). Settlement proceeds through two stages:

- *Settlement delay*: after an attestation is submitted, the escrowed crypto enters a short hold period (e.g., 30 minutes) before release. During this window, any party can challenge the attestation by re-running the same API query through a different registered Notary. If the two attestations conflict (one says "approved," the other says "not found"), the original Notary is slashed and the escrowed funds are not released, protecting the depositor.

- *Retroactive slashing*: after settlement (funds released), the Notary remains accountable indefinitely. If evidence of a fraudulent attestation surfaces at any point, a challenger can submit a conflicting attestation and trigger slashing of the original Notary's staked collateral. The challenger receives a bounty from the slashed stake. While funds already released cannot be clawed back from the relayer, retroactive slashing serves as a permanent economic deterrent: a Notary knows that fraud can be discovered and punished at any time, not only during the settlement delay.

This dual-layer design separates two concerns: the settlement delay protects depositor funds (pre-release), while retroactive slashing protects network integrity (post-release). The trust assumption reduces to: at least one honest challenger exists in the network. This is analogous to the security model of optimistic rollups.

**Notary economics.** Notary operators earn a notarization fee (a portion of the protocol fee) for each attestation they produce. They must stake collateral that exceeds the expected value at risk across their active attestations. When a Notary wishes to exit the network, they initiate a withdrawal request subject to a cooldown period (e.g., 7 days), during which past attestations can still be challenged. This ensures that a Notary cannot slash-and-run by withdrawing stake immediately after producing a fraudulent attestation.

```
Attestation submitted
         │
         ▼
┌──────────────────────┐
│  Settlement delay     │  Funds still in escrow.
│  (~30 min)            │  Challenge → funds not released,
│                       │  depositor protected, Notary slashed.
└──────────┬────────────┘
           │  No challenge
           ▼
  Funds released to relayer
           │
           ▼
┌──────────────────────┐
│  Retroactive slashing │  Funds already released.
│  (indefinite, bounded │  Challenge → Notary slashed from stake,
│   by withdrawal       │  bounty to challenger.
│   cooldown)           │  Depositor not automatically compensated,
│                       │  but Notary is punished and ejected.
└───────────────────────┘
```

**Phase 3 -- Trustless.** The Prover generates a full zero-knowledge proof of the TLS session (including the MPC-TLS transcript) that can be verified directly on-chain by a smart contract. No Notary is required. The trust assumption is purely mathematical: the soundness of the zero-knowledge proof system. This phase depends on the development of a native EVM-compatible ZK verifier (this is on TLSNotary's development roadmap).

### 7.2 Threat Analysis

**Notary-Prover collusion.** A dishonest Notary could collude with a Prover to fabricate an attestation for a payment that never occurred, allowing the Prover to claim escrowed crypto without paying fiat. This is the primary trust assumption in Phase 1. Mitigation: in Phase 2, collusion is detectable during the settlement delay (challenger submits a conflicting attestation, funds are not released) and punishable retroactively via slashing at any time after settlement.

**Replay attacks.** A relayer could attempt to reuse a valid attestation from a previous payment to claim a new order. Mitigation: each attestation includes the payment processor's unique transaction ID. The contract maps transaction IDs to orders and rejects any ID that has already been used.

**Front-running.** An attacker observing a relayer's proof submission in the mempool could attempt to front-run the transaction and claim the escrowed crypto. Mitigation: the `claimOrder` function assigns an order to a specific relayer address. Only the assigned relayer can submit a proof and receive funds for that order. A front-runner cannot redirect the settlement.

**Timeout griefing.** A relayer could claim an order with no intention of fulfilling it, locking the depositor's funds for the duration of the fulfillment window. Mitigation: the fulfillment window is bounded (protocol-enforced maximum). Repeated griefing damages the relayer's on-chain reputation, reducing their ability to claim future orders. A staking requirement for relayers (optional, governance-configurable) can further deter griefing by making it economically costly.

**Payment processor API manipulation.** If a payment processor's API is compromised or returns incorrect data, the attestation would reflect that incorrect data. Mitigation: this is an inherent limitation of any system that relies on external data sources. The TLSNotary attestation guarantees the data came from the payment processor's server; it does not guarantee the data is correct. In practice, major payment processors (MercadoPago, Stripe, PayPal) have strong incentives to maintain API accuracy. Requiring attestation from multiple payment APIs for the same underlying transaction (e.g., both the sender's and receiver's APIs) can further reduce this risk.

---

## 8. Smart Contract Architecture

The on-chain component consists of two primary contracts deployed on an EVM-compatible chain:

### 8.1 Escrow Contract

The escrow contract manages the order lifecycle.

**State per order:**

| Field | Type | Description |
|---|---|---|
| `depositor` | `address` | Address that deposited crypto |
| `token` | `address` | ERC-20 token address (address(0) for native ETH) |
| `amount` | `uint256` | Escrowed amount (wei/smallest unit) |
| `protocolFee` | `uint256` | Fee collected by the protocol on settlement |
| `fiatAmount` | `uint256` | Fiat amount to be paid (in smallest fiat unit, e.g., centavos) |
| `fiatRecipient` | `string` | Recipient identifier (PIX key, email, phone, etc.) |
| `paymentMethod` | `bytes32` | Identifier for the payment method (e.g., `keccak256("mercadopago-pix")`) |
| `claimDeadline` | `uint256` | Timestamp after which depositor can cancel if unclaimed |
| `fulfillmentDeadline` | `uint256` | Timestamp by which the relayer must submit proof |
| `relayer` | `address` | Address of the relayer who claimed the order (zero if unclaimed) |
| `attestationTimestamp` | `uint256` | Timestamp when attestation was submitted (settlement delay starts) |
| `status` | `enum` | `Open`, `Claimed`, `Proven`, `Settled`, `Cancelled` |
| `usedTxId` | `bytes32` | Payment transaction ID (prevents replay) |

**Core functions:**

- `createOrder(...)` -- depositor locks tokens and specifies fiat payment details.
- `claimOrder(orderId)` -- relayer commits to fulfilling the order.
- `submitProof(orderId, attestation, notarySignature)` -- relayer submits TLSNotary attestation. Contract verifies signature, matches attested fields to order, prevents replay, and transitions the order to `Proven` status. Settlement delay begins.
- `finalizeSettlement(orderId)` -- anyone can call after the settlement delay has elapsed with no successful challenge. Releases escrowed crypto to the relayer and transitions the order to `Settled`.
- `cancelOrder(orderId)` -- depositor reclaims funds if order is unclaimed past the claim deadline, or if the fulfillment window expired without a valid proof.
- `releaseClaim(orderId)` -- relayer voluntarily releases a claimed order back to the open pool.

### 8.2 Notary Registry

The Notary registry maintains the set of trusted Notary public keys and their staked collateral.

**Phase 1 functions (governance-managed):**

- `addNotary(address notaryKey)` -- adds a Notary (governance-only).
- `removeNotary(address notaryKey)` -- removes a Notary (governance-only).
- `isNotary(address notaryKey) → bool` -- used by the escrow contract during proof verification.

**Phase 2 additions (permissionless with staking):**

- `registerNotary(address notaryKey)` -- Notary registers by depositing stake (minimum stake enforced by protocol).
- `challengeAttestation(uint256 orderId, Attestation conflictingAttestation, bytes notarySignature)` -- challenger submits a conflicting attestation from a different Notary. If valid, the original Notary is slashed and the challenger receives a bounty.
- `initiateWithdrawal(address notaryKey)` -- Notary begins the withdrawal cooldown period.
- `completeWithdrawal(address notaryKey)` -- Notary reclaims stake after cooldown expires with no successful challenges.

In Phase 1, governance is a simple owner/multisig. In Phase 2, Notary registration becomes permissionless (anyone who meets the stake requirement can operate a Notary), while governance retains authority over protocol parameters (minimum stake, cooldown period, bounty percentage, settlement delay).

### 8.3 Supported Tokens

The escrow contract supports any ERC-20 token and native ETH. Initial focus is on stablecoins (USDC, USDT, DAI) and ETH.

**Pricing is oracle-free.** The depositor specifies the exact crypto amount and fiat amount in the order. The implicit exchange rate is embedded in the order terms. Relayers evaluate profitability based on current market rates and decide whether to claim. This is analogous to a limit order on a decentralized exchange: the maker sets the price, the taker decides whether to fill.

For volatile assets (ETH), the depositor bears slippage risk between order creation and fulfillment. Oracle-based pricing (e.g., Chainlink price feeds) can be integrated as an optional module for volatile assets in future versions.

### 8.4 Deployment

The protocol is designed to be chain-agnostic and deployable on any EVM-compatible network. The current testnet deployment runs on **Ethereum Sepolia** with Circle's USDC (`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`). The target mainnet deployment is **Base** (Coinbase L2) for its low transaction costs, fast finality, native USDC support, and alignment with crypto on/off-ramp use cases.

---

## 9. Relayer Network

### 9.1 Relayers as Automated Agents

The relayer role is designed for automation. A relayer agent is a bot that:

1. **Monitors** the escrow contract for open orders via event listeners.
2. **Evaluates** each order's profitability: is the relayer fee sufficient given the fiat amount, payment processing costs, and current exchange rates?
3. **Claims** profitable orders by calling `claimOrder`.
4. **Executes** the fiat payment via a payment processor API (MercadoPago, Stripe, PayPal, etc.).
5. **Generates** a TLSNotary attestation of the payment confirmation.
6. **Submits** the attestation on-chain to claim the escrowed crypto.

The entire loop, from monitoring to settlement, is fully automatable with no human interaction. Relayer agents funded with fiat balances on supported payment platforms can operate 24/7 as autonomous economic actors.

### 9.2 Competitive Dynamics

Relayers compete on:

- **Speed**: first to claim and fulfill wins the order.
- **Fee tolerance**: relayers willing to accept tighter spreads capture more orders.
- **Coverage**: agents supporting more payment methods and fiat currencies serve a larger order pool.
- **Capital efficiency**: relayers with larger fiat balances can fulfill higher-value orders.

This naturally creates a competitive market that drives fees down and fulfillment speed up, similar to the dynamics observed in keeper networks (Chainlink Automation, Gelato) and intent-based protocols (UniswapX, CoW Protocol), where the "execution" is a fiat payment rather than an on-chain swap.

### 9.3 Reputation

An on-chain reputation system tracks each relayer's performance:

- Total orders fulfilled.
- Dispute and failure rate.
- Average fulfillment time.

Reputation is used for **UX optimization** (frontend sorting, trust indicators) and optionally for **order access** (high-value orders may require minimum reputation thresholds). Reputation is not a security mechanism; the protocol's security rests entirely on the escrow + attestation stack.

---

## 10. PIX as First Implementation

### 10.1 Why PIX

PIX is Brazil's instant payment system, operated by the Central Bank of Brazil (BACEN). Launched in November 2020, it has become the country's dominant payment method:

- **150+ million active users** (over 70% of Brazil's population).
- **R$2.5 trillion in monthly transaction volume** as of 2024.
- **24/7 instant settlement**, including weekends and holidays.
- **Multiple key types**: CPF, email, phone number, and random UUID.

Brazil also has one of the largest cryptocurrency-interested populations globally, yet is underserved by decentralized on/off-ramp solutions. No existing decentralized protocol offers trustless PIX payment verification. ZKP2P, the closest comparable protocol, supports Venmo, Revolut, and MercadoPago in other regions but does not currently support PIX.

### 10.2 Asaas as Initial Payment Rail

Asaas is a Brazilian fintech platform purpose-built for programmable payments, and the first supported payment method in RelayPay:

- **Transfer API**: programmatic `POST /v3/transfers` enables relayer agents to send PIX payments via API, fully automatable.
- **Transfer Query API**: `GET /v3/transfers/{id}` returns structured JSON with transfer status, amount, recipient PIX key, and transaction ID, ideal for TLSNotary attestation.
- **TLS 1.2 compatibility**: Asaas's API supports TLS 1.2, compatible with TLSNotary's current implementation.
- **Business and individual access**: API credentials are available to verified Asaas account holders.
- **Withdrawal webhook**: Asaas requires a webhook confirmation (Evento Crítico) before executing each transfer, providing an additional authorization layer that the relayer agent handles automatically.

MercadoPago is also supported as an alternative payment rail, using `POST /v1/payouts/pix` for payouts and `GET /v1/payments/{id}` for attestation. Both providers share the same on-chain escrow and TLSNotary proof format; the payment method identifier in the order (`keccak256("asaas-pix")` vs `keccak256("mercadopago-pix")`) determines which provider the relayer uses.

### 10.3 Expansion Path

The protocol currently supports two payment rails and can expand further:

| Payment Method | Region | API Automatable | TLSNotary Compatible | Status |
|---|---|---|---|---|
| Asaas PIX | Brazil | Yes | Yes (TLS 1.2) | **Live (production-tested)** |
| MercadoPago PIX | Brazil | Yes | Yes (TLS 1.2) | Supported |
| Stripe | Global | Yes | Yes (TLS 1.2) | Planned |
| PayPal | Global | Yes | Yes (TLS 1.2) | Planned |
| Wise | Global | Yes | Yes (TLS 1.2) | Planned |
| Bank web portals | Brazil | No (browser plugin) | Yes (per-bank plugin) | Planned |

Each new payment method requires: (1) a TLSNotary proof configuration (API endpoint, fields to disclose) and (2) a corresponding payment method identifier registered in the escrow contract. No contract upgrades are needed.

---

## 11. Roadmap

### Phase 1 -- Foundation (Testnet) ✓ Complete

- Escrow smart contract with single-Notary verification.
- In-process TLSNotary Notary (co-located with the relayer agent for Phase 1 simplicity).
- Asaas PIX relayer agent (Rust, fully automated). MercadoPago also supported.
- End-to-end production demonstration on Ethereum Sepolia: real PIX payment via Asaas → TLSNotary proof → on-chain settlement with Circle USDC.

### Phase 2 -- Mainnet Launch

- Deploy on Base mainnet.
- Optimistic Notarization: Notary staking, settlement delay, challenge mechanism, retroactive slashing.
- Relayer reputation system.
- Frontend: depositor order creation UI, relayer dashboard.
- P2P exchange frontend (order book for direct fiat-to-crypto trades).

### Phase 3 -- Expansion and Decentralization

- Additional payment methods (Stripe, PayPal, Wise).
- TLSNotary browser plugins for bank web portals (Itau, Bradesco, Banco do Brasil).
- Multi-chain deployment (Arbitrum, Polygon).
- Decentralized governance for Notary registry and protocol parameters.
- Trustless on-chain ZK verification (when TLSNotary ships EVM ZK verifier).

---

## 12. Conclusion

RelayPay presents a new primitive for the fiat-crypto boundary: a permissionless payment relay secured by cryptographic proofs of fiat payment. By combining on-chain escrow with TLSNotary's MPC-based zkTLS attestations, the protocol eliminates the need for custodians, oracles, KYC, and human arbitration.

The architecture is deliberately minimal. A single escrow contract and a Notary signature check are sufficient to support both the payment relay use case (paying fiat merchants with crypto) and the P2P exchange use case (buying and selling crypto for fiat). New payment methods and fiat currencies can be added without contract modifications.

The trust model starts pragmatic (single self-hosted Notary) and evolves toward full trustlessness through optimistic notarization with staking and retroactive slashing, and eventual on-chain ZK verification. Each phase strictly reduces the trust required without changing the core protocol.

PIX and Brazil represent the ideal launch market: a massive instant payment system, a crypto-engaged population, and an underserved gap in decentralized infrastructure. Asaas's API-driven PIX support enables fully automated relayer agents from day one, with MercadoPago supported as an additional rail.

The fiat-crypto boundary is the last major friction point in cryptocurrency adoption. RelayPay makes crossing it trustless.
