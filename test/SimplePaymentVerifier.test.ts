import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { SimplePaymentVerifier } from "../typechain-types";
import { createAttestation, samplePaymentDetails } from "./helpers/attestation";

describe("SimplePaymentVerifier", function () {
  async function deployVerifierFixture() {
    const [deployer] = await ethers.getSigners();
    const notaryWallet = ethers.Wallet.createRandom();

    const Factory = await ethers.getContractFactory("SimplePaymentVerifier");
    const verifier = await Factory.deploy();

    return { verifier, notaryWallet, deployer };
  }

  it("should recover the correct notary address from a valid attestation", async function () {
    const { verifier, notaryWallet } = await loadFixture(deployVerifierFixture);

    const details = samplePaymentDetails();
    const { attestation, signature } = await createAttestation(details, notaryWallet);

    const [decoded, recoveredNotary] = await verifier.verifyAttestation(attestation, signature);

    expect(recoveredNotary).to.equal(notaryWallet.address);
    expect(decoded.serverIdentity).to.equal(details.serverIdentity);
    expect(decoded.paymentMethod).to.equal(details.paymentMethod);
    expect(decoded.fiatAmount).to.equal(details.fiatAmount);
    expect(decoded.fiatRecipient).to.equal(details.fiatRecipient);
    expect(decoded.transactionId).to.equal(details.transactionId);
  });

  it("should recover a different address for an invalid signature", async function () {
    const { verifier, notaryWallet } = await loadFixture(deployVerifierFixture);
    const imposter = ethers.Wallet.createRandom();

    const details = samplePaymentDetails();
    const { attestation } = await createAttestation(details, notaryWallet);
    // Sign with a different wallet
    const { signature: badSig } = await createAttestation(details, imposter);

    // Tamper the signature: still valid ECDSA, but wrong signer.
    // Actually re-create with imposter so it's valid but wrong address.
    const [, recoveredNotary] = await verifier.verifyAttestation(attestation, badSig);
    expect(recoveredNotary).to.not.equal(notaryWallet.address);
    expect(recoveredNotary).to.equal(imposter.address);
  });

  it("should revert on malformed attestation bytes", async function () {
    const { verifier, notaryWallet } = await loadFixture(deployVerifierFixture);

    const malformed = "0xdeadbeef";
    const hash = ethers.keccak256(malformed);
    const signature = await notaryWallet.signMessage(ethers.getBytes(hash));

    await expect(
      verifier.verifyAttestation(malformed, signature)
    ).to.be.reverted;
  });

  it("should revert on invalid signature bytes", async function () {
    const { verifier } = await loadFixture(deployVerifierFixture);

    const details = samplePaymentDetails();
    const attestation = ethers.AbiCoder.defaultAbiCoder().encode(
      ["tuple(bytes32,bytes32,uint256,bytes32,bytes32)"],
      [[
        details.serverIdentity,
        details.paymentMethod,
        details.fiatAmount,
        details.fiatRecipient,
        details.transactionId,
      ]]
    );

    await expect(
      verifier.verifyAttestation(attestation, "0x0000")
    ).to.be.reverted;
  });
});
