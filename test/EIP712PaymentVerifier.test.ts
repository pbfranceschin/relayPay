import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { createEIP712Attestation, samplePaymentDetails } from "./helpers/attestation";

describe("EIP712PaymentVerifier", function () {
  async function deployVerifierFixture() {
    const [deployer] = await ethers.getSigners();
    const notaryWallet = ethers.Wallet.createRandom();

    const Factory = await ethers.getContractFactory("EIP712PaymentVerifier");
    const verifier = await Factory.deploy();

    const verifierAddress = await verifier.getAddress();
    const chainId = (await ethers.provider.getNetwork()).chainId;

    return { verifier, verifierAddress, chainId, notaryWallet, deployer };
  }

  it("should recover the correct notary address from a valid EIP-712 attestation", async function () {
    const { verifier, verifierAddress, chainId, notaryWallet } =
      await loadFixture(deployVerifierFixture);

    const details = samplePaymentDetails();
    const { attestation, signature } = await createEIP712Attestation(
      details, notaryWallet, verifierAddress, chainId
    );

    const [decoded, recoveredNotary] = await verifier.verifyAttestation(attestation, signature);

    expect(recoveredNotary).to.equal(notaryWallet.address);
    expect(decoded.serverIdentity).to.equal(details.serverIdentity);
    expect(decoded.paymentMethod).to.equal(details.paymentMethod);
    expect(decoded.fiatAmount).to.equal(details.fiatAmount);
    expect(decoded.fiatRecipient).to.equal(details.fiatRecipient);
    expect(decoded.transactionId).to.equal(details.transactionId);
  });

  it("should recover a different address when signed by a different wallet", async function () {
    const { verifier, verifierAddress, chainId, notaryWallet } =
      await loadFixture(deployVerifierFixture);
    const imposter = ethers.Wallet.createRandom();

    const details = samplePaymentDetails();
    const { attestation } = await createEIP712Attestation(
      details, notaryWallet, verifierAddress, chainId
    );
    const { signature: imposterSig } = await createEIP712Attestation(
      details, imposter, verifierAddress, chainId
    );

    const [, recoveredNotary] = await verifier.verifyAttestation(attestation, imposterSig);
    expect(recoveredNotary).to.not.equal(notaryWallet.address);
    expect(recoveredNotary).to.equal(imposter.address);
  });

  it("should revert on malformed attestation bytes", async function () {
    const { verifier, notaryWallet, verifierAddress, chainId } =
      await loadFixture(deployVerifierFixture);

    const details = samplePaymentDetails();
    const { signature } = await createEIP712Attestation(
      details, notaryWallet, verifierAddress, chainId
    );

    await expect(
      verifier.verifyAttestation("0xdeadbeef", signature)
    ).to.be.reverted;
  });

  it("should revert on invalid signature bytes", async function () {
    const { verifier, verifierAddress, chainId } =
      await loadFixture(deployVerifierFixture);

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

  it("should recover a wrong address when domain differs (cross-chain replay protection)", async function () {
    const { verifier, verifierAddress, chainId, notaryWallet } =
      await loadFixture(deployVerifierFixture);

    const details = samplePaymentDetails();

    // Sign for a different chain ID
    const wrongChainId = chainId + 999n;
    const { attestation, signature } = await createEIP712Attestation(
      details, notaryWallet, verifierAddress, wrongChainId
    );

    const [, recoveredNotary] = await verifier.verifyAttestation(attestation, signature);
    expect(recoveredNotary).to.not.equal(notaryWallet.address);
  });

  it("should recover a wrong address when verifying contract differs", async function () {
    const { verifier, chainId, notaryWallet } =
      await loadFixture(deployVerifierFixture);

    const details = samplePaymentDetails();

    // Sign for a different verifier address
    const wrongAddress = ethers.Wallet.createRandom().address;
    const { attestation, signature } = await createEIP712Attestation(
      details, notaryWallet, wrongAddress, chainId
    );

    const [, recoveredNotary] = await verifier.verifyAttestation(attestation, signature);
    expect(recoveredNotary).to.not.equal(notaryWallet.address);
  });
});
