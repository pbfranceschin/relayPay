# RelayPay Protocol

Decentralized, non-custodial protocol that lets crypto holders pay fiat-only merchants through a permissionless network of payment relayers. A relayer pays fiat on behalf of the depositor, proves it via a TLSNotary attestation, and claims escrowed crypto on-chain.

## Contracts

| Contract | Description |
|---|---|
| `RelayPayEscrow` | Core escrow: order creation, claiming, proof submission, settlement, cancellation |
| `NotaryRegistry` | Manages trusted Notary signing keys (Phase 1: governance-only) |
| `SimplePaymentVerifier` | Phase 1 attestation verifier (ABI-decode + ECDSA recovery) |
| `IPaymentVerifier` | Interface for pluggable attestation verification |

## Order Lifecycle

```
Depositor creates order (locks crypto)
        │
  Relayer claims order
        │
  Relayer pays fiat off-chain
        │
  Relayer submits TLSNotary proof
        │
  Settlement releases crypto to relayer (minus protocol fee)
```

## Quick Start

```bash
# Install dependencies
npm install

# Compile contracts
npm run compile

# Run tests
npm test

# Deploy to local Hardhat network
npx hardhat node                    # terminal 1
npm run deploy:local                # terminal 2
```

## Tech Stack

- **Solidity 0.8.24** -- smart contracts
- **Hardhat** -- development framework
- **OpenZeppelin Contracts v5** -- Ownable, ReentrancyGuard, SafeERC20, ECDSA
- **ethers.js v6** + **Chai** -- testing
- **TypeScript** -- tests and scripts

## Documentation

- [SPEC.md](SPEC.md) -- full implementation specification
- [whitepaper.md](whitepaper.md) -- protocol rationale, trust model, and roadmap

## License

MIT
