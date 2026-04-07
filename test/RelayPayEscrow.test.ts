import { expect } from "chai";
import { ethers } from "hardhat";
import {
  loadFixture,
  time,
} from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { deployProtocolFixture } from "./helpers/fixtures";
import { createEIP712Attestation, samplePaymentDetails } from "./helpers/attestation";

const ONE_HOUR = 3600;
const ONE_DAY = 86400;

describe("RelayPayEscrow", function () {
  // ─── Helpers ──────────────────────────────────────────────────

  async function createERC20Order(
    fixture: Awaited<ReturnType<typeof deployProtocolFixture>>,
    overrides?: { amount?: bigint; fiatAmount?: bigint; fulfillmentWindow?: number; claimDeadline?: number }
  ) {
    const { escrow, token, depositor } = fixture;
    const amount = overrides?.amount ?? ethers.parseEther("100");
    const fiatAmount = overrides?.fiatAmount ?? 100_00n;
    const now = await time.latest();
    const claimDeadline = overrides?.claimDeadline ?? now + ONE_DAY;
    const fulfillmentWindow = overrides?.fulfillmentWindow ?? ONE_HOUR;
    const details = samplePaymentDetails({ fiatAmount });

    await token.connect(depositor).approve(await escrow.getAddress(), amount);

    const tx = await escrow.connect(depositor).createOrder(
      await token.getAddress(),
      amount,
      fiatAmount,
      details.fiatRecipient,
      details.paymentMethod,
      claimDeadline,
      fulfillmentWindow
    );

    return { tx, amount, fiatAmount, details, claimDeadline, fulfillmentWindow };
  }

  async function createETHOrder(
    fixture: Awaited<ReturnType<typeof deployProtocolFixture>>,
    overrides?: { amount?: bigint; fiatAmount?: bigint; fulfillmentWindow?: number; claimDeadline?: number }
  ) {
    const { escrow, depositor } = fixture;
    const amount = overrides?.amount ?? ethers.parseEther("1");
    const fiatAmount = overrides?.fiatAmount ?? 100_00n;
    const now = await time.latest();
    const claimDeadline = overrides?.claimDeadline ?? now + ONE_DAY;
    const fulfillmentWindow = overrides?.fulfillmentWindow ?? ONE_HOUR;
    const details = samplePaymentDetails({ fiatAmount });

    const tx = await escrow.connect(depositor).createOrder(
      ethers.ZeroAddress,
      amount,
      fiatAmount,
      details.fiatRecipient,
      details.paymentMethod,
      claimDeadline,
      fulfillmentWindow,
      { value: amount }
    );

    return { tx, amount, fiatAmount, details, claimDeadline, fulfillmentWindow };
  }

  // ─── Order Creation ───────────────────────────────────────────

  describe("Order Creation", function () {
    it("should create an ERC-20 order and transfer tokens to escrow", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { amount } = await createERC20Order(f);

      const escrowAddr = await f.escrow.getAddress();
      expect(await f.token.balanceOf(escrowAddr)).to.equal(amount);

      const order = await f.escrow.orders(0);
      expect(order.depositor).to.equal(f.depositor.address);
      expect(order.status).to.equal(0); // Open
    });

    it("should create a native ETH order", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { amount } = await createETHOrder(f);

      const escrowAddr = await f.escrow.getAddress();
      expect(await ethers.provider.getBalance(escrowAddr)).to.equal(amount);
    });

    it("should emit OrderCreated with correct params", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const amount = ethers.parseEther("50");
      const fiatAmount = 250_00n;
      const details = samplePaymentDetails({ fiatAmount });
      const now = await time.latest();
      const claimDeadline = now + ONE_DAY;
      const fulfillmentWindow = ONE_HOUR;

      await f.token.connect(f.depositor).approve(await f.escrow.getAddress(), amount);

      await expect(
        f.escrow.connect(f.depositor).createOrder(
          await f.token.getAddress(), amount, fiatAmount,
          details.fiatRecipient, details.paymentMethod,
          claimDeadline, fulfillmentWindow
        )
      )
        .to.emit(f.escrow, "OrderCreated")
        .withArgs(
          0, f.depositor.address, await f.token.getAddress(), amount, fiatAmount,
          details.fiatRecipient, details.paymentMethod,
          claimDeadline, fulfillmentWindow
        );
    });

    it("should revert if amount is 0", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const now = await time.latest();
      const details = samplePaymentDetails();

      await expect(
        f.escrow.connect(f.depositor).createOrder(
          await f.token.getAddress(), 0, 100_00n,
          details.fiatRecipient, details.paymentMethod,
          now + ONE_DAY, ONE_HOUR
        )
      ).to.be.revertedWith("Escrow: zero amount");
    });

    it("should revert if msg.value doesn't match amount for ETH orders", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const now = await time.latest();
      const details = samplePaymentDetails();

      await expect(
        f.escrow.connect(f.depositor).createOrder(
          ethers.ZeroAddress, ethers.parseEther("1"), 100_00n,
          details.fiatRecipient, details.paymentMethod,
          now + ONE_DAY, ONE_HOUR,
          { value: ethers.parseEther("0.5") }
        )
      ).to.be.revertedWith("Escrow: ETH value mismatch");
    });

    it("should revert if claimDeadline is in the past", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const now = await time.latest();
      const details = samplePaymentDetails();

      await expect(
        f.escrow.connect(f.depositor).createOrder(
          ethers.ZeroAddress, ethers.parseEther("1"), 100_00n,
          details.fiatRecipient, details.paymentMethod,
          now - 1, ONE_HOUR,
          { value: ethers.parseEther("1") }
        )
      ).to.be.revertedWith("Escrow: deadline in past");
    });

    it("should revert if fulfillmentWindow is out of bounds", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const now = await time.latest();
      const details = samplePaymentDetails();

      // Too short
      await expect(
        f.escrow.connect(f.depositor).createOrder(
          ethers.ZeroAddress, ethers.parseEther("1"), 100_00n,
          details.fiatRecipient, details.paymentMethod,
          now + ONE_DAY, 60, // 1 minute, below 30-min minimum
          { value: ethers.parseEther("1") }
        )
      ).to.be.revertedWith("Escrow: window out of bounds");

      // Too long
      await expect(
        f.escrow.connect(f.depositor).createOrder(
          ethers.ZeroAddress, ethers.parseEther("1"), 100_00n,
          details.fiatRecipient, details.paymentMethod,
          now + ONE_DAY, ONE_DAY + 1,
          { value: ethers.parseEther("1") }
        )
      ).to.be.revertedWith("Escrow: window out of bounds");
    });
  });

  // ─── Claiming ─────────────────────────────────────────────────

  describe("Claiming", function () {
    it("should allow relayer to claim an open order", async function () {
      const f = await loadFixture(deployProtocolFixture);
      await createERC20Order(f);

      await expect(f.escrow.connect(f.relayer).claimOrder(0))
        .to.emit(f.escrow, "OrderClaimed");

      const order = await f.escrow.orders(0);
      expect(order.relayer).to.equal(f.relayer.address);
      expect(order.status).to.equal(1); // Claimed
    });

    it("should set fulfillment deadline correctly", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { fulfillmentWindow } = await createERC20Order(f);

      await f.escrow.connect(f.relayer).claimOrder(0);
      const claimTimestamp = await time.latest();

      const order = await f.escrow.orders(0);
      expect(order.fulfillmentDeadline).to.equal(claimTimestamp + fulfillmentWindow);
    });

    it("should revert if order is not open", async function () {
      const f = await loadFixture(deployProtocolFixture);
      await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      await expect(
        f.escrow.connect(f.relayer2).claimOrder(0)
      ).to.be.revertedWith("Escrow: not open");
    });

    it("should revert if claim deadline has passed", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { claimDeadline } = await createERC20Order(f);

      await time.increaseTo(claimDeadline + 1);

      await expect(
        f.escrow.connect(f.relayer).claimOrder(0)
      ).to.be.revertedWith("Escrow: claim deadline passed");
    });
  });

  // ─── Proof Submission ─────────────────────────────────────────

  describe("Proof Submission", function () {
    it("should accept a valid proof and transition to Proven", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { details } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      const { attestation, signature } = await createEIP712Attestation(details, f.notaryWallet, f.verifierAddress, f.chainId);

      await expect(
        f.escrow.connect(f.relayer).submitProof(0, attestation, signature)
      ).to.emit(f.escrow, "OrderProven");

      const order = await f.escrow.orders(0);
      expect(order.status).to.equal(2); // Proven
      expect(order.transactionId).to.equal(details.transactionId);
    });

    it("should revert if caller is not the assigned relayer", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { details } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      const { attestation, signature } = await createEIP712Attestation(details, f.notaryWallet, f.verifierAddress, f.chainId);

      await expect(
        f.escrow.connect(f.relayer2).submitProof(0, attestation, signature)
      ).to.be.revertedWith("Escrow: not relayer");
    });

    it("should revert if fulfillment deadline has passed", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { details } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      const order = await f.escrow.orders(0);
      await time.increaseTo(Number(order.fulfillmentDeadline) + 1);

      const { attestation, signature } = await createEIP712Attestation(details, f.notaryWallet, f.verifierAddress, f.chainId);

      await expect(
        f.escrow.connect(f.relayer).submitProof(0, attestation, signature)
      ).to.be.revertedWith("Escrow: deadline passed");
    });

    it("should revert if order is not in Claimed status", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { details } = await createERC20Order(f);

      const { attestation, signature } = await createEIP712Attestation(details, f.notaryWallet, f.verifierAddress, f.chainId);

      await expect(
        f.escrow.connect(f.relayer).submitProof(0, attestation, signature)
      ).to.be.revertedWith("Escrow: not claimed");
    });

    it("should revert if notary is not registered", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { details } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      const fakeNotary = ethers.Wallet.createRandom();
      const { attestation, signature } = await createEIP712Attestation(details, fakeNotary, f.verifierAddress, f.chainId);

      await expect(
        f.escrow.connect(f.relayer).submitProof(0, attestation, signature)
      ).to.be.revertedWith("Escrow: notary not registered");
    });

    it("should revert if fiat amount doesn't match", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { details } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      const wrongDetails = { ...details, fiatAmount: 999_99n };
      const { attestation, signature } = await createEIP712Attestation(wrongDetails, f.notaryWallet, f.verifierAddress, f.chainId);

      await expect(
        f.escrow.connect(f.relayer).submitProof(0, attestation, signature)
      ).to.be.revertedWith("Escrow: fiat amount mismatch");
    });

    it("should revert if fiat recipient doesn't match", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { details } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      const wrongDetails = {
        ...details,
        fiatRecipient: ethers.keccak256(ethers.toUtf8Bytes("wrong@pix.com")),
      };
      const { attestation, signature } = await createEIP712Attestation(wrongDetails, f.notaryWallet, f.verifierAddress, f.chainId);

      await expect(
        f.escrow.connect(f.relayer).submitProof(0, attestation, signature)
      ).to.be.revertedWith("Escrow: recipient mismatch");
    });

    it("should revert if payment method doesn't match", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { details } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      const wrongDetails = {
        ...details,
        paymentMethod: ethers.keccak256(ethers.toUtf8Bytes("wrong-method")),
      };
      const { attestation, signature } = await createEIP712Attestation(wrongDetails, f.notaryWallet, f.verifierAddress, f.chainId);

      await expect(
        f.escrow.connect(f.relayer).submitProof(0, attestation, signature)
      ).to.be.revertedWith("Escrow: payment method mismatch");
    });

    it("should revert if transaction ID has been used (replay)", async function () {
      const f = await loadFixture(deployProtocolFixture);

      // First order: create, claim, prove
      const { details: d1 } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);
      const { attestation: a1, signature: s1 } = await createEIP712Attestation(d1, f.notaryWallet, f.verifierAddress, f.chainId);
      await f.escrow.connect(f.relayer).submitProof(0, a1, s1);

      // Second order with same transactionId
      const { details: d2 } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(1);
      const { attestation: a2, signature: s2 } = await createEIP712Attestation(d2, f.notaryWallet, f.verifierAddress, f.chainId);

      await expect(
        f.escrow.connect(f.relayer).submitProof(1, a2, s2)
      ).to.be.revertedWith("Escrow: tx already used");
    });
  });

  // ─── Settlement ───────────────────────────────────────────────

  describe("Settlement", function () {
    it("should release funds after settlement delay (delay=0)", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { details, amount } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      const { attestation, signature } = await createEIP712Attestation(details, f.notaryWallet, f.verifierAddress, f.chainId);
      await f.escrow.connect(f.relayer).submitProof(0, attestation, signature);

      await f.escrow.finalizeSettlement(0);

      const order = await f.escrow.orders(0);
      expect(order.status).to.equal(3); // Settled
    });

    it("should send protocol fee to treasury and payout to relayer (ERC-20)", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const amount = ethers.parseEther("1000");
      const { details } = await createERC20Order(f, { amount });
      await f.escrow.connect(f.relayer).claimOrder(0);

      const { attestation, signature } = await createEIP712Attestation(details, f.notaryWallet, f.verifierAddress, f.chainId);
      await f.escrow.connect(f.relayer).submitProof(0, attestation, signature);

      const expectedFee = (amount * BigInt(f.PROTOCOL_FEE_BPS)) / 10_000n;
      const expectedPayout = amount - expectedFee;

      const treasuryBefore = await f.token.balanceOf(f.treasury.address);
      const relayerBefore = await f.token.balanceOf(f.relayer.address);

      await expect(f.escrow.finalizeSettlement(0))
        .to.emit(f.escrow, "OrderSettled")
        .withArgs(0, f.relayer.address, expectedPayout, expectedFee);

      expect(await f.token.balanceOf(f.treasury.address)).to.equal(treasuryBefore + expectedFee);
      expect(await f.token.balanceOf(f.relayer.address)).to.equal(relayerBefore + expectedPayout);
    });

    it("should work for native ETH orders", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const amount = ethers.parseEther("10");
      const { details } = await createETHOrder(f, { amount });
      await f.escrow.connect(f.relayer).claimOrder(0);

      const { attestation, signature } = await createEIP712Attestation(details, f.notaryWallet, f.verifierAddress, f.chainId);
      await f.escrow.connect(f.relayer).submitProof(0, attestation, signature);

      const expectedFee = (amount * BigInt(f.PROTOCOL_FEE_BPS)) / 10_000n;
      const expectedPayout = amount - expectedFee;

      const relayerBefore = await ethers.provider.getBalance(f.relayer.address);
      const treasuryBefore = await ethers.provider.getBalance(f.treasury.address);

      await f.escrow.finalizeSettlement(0);

      expect(await ethers.provider.getBalance(f.treasury.address)).to.equal(
        treasuryBefore + expectedFee
      );
      expect(await ethers.provider.getBalance(f.relayer.address)).to.equal(
        relayerBefore + expectedPayout
      );
    });

    it("should revert if settlement delay has not elapsed", async function () {
      const f = await loadFixture(deployProtocolFixture);
      // Set a non-zero delay
      await f.escrow.setSettlementDelay(ONE_HOUR);

      const { details } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      const { attestation, signature } = await createEIP712Attestation(details, f.notaryWallet, f.verifierAddress, f.chainId);
      await f.escrow.connect(f.relayer).submitProof(0, attestation, signature);

      await expect(f.escrow.finalizeSettlement(0)).to.be.revertedWith(
        "Escrow: settlement delay not elapsed"
      );

      // After delay, should succeed
      await time.increase(ONE_HOUR);
      await f.escrow.finalizeSettlement(0);
    });

    it("should revert if order is not in Proven status", async function () {
      const f = await loadFixture(deployProtocolFixture);
      await createERC20Order(f);

      await expect(f.escrow.finalizeSettlement(0)).to.be.revertedWith("Escrow: not proven");
    });
  });

  // ─── Cancellation ─────────────────────────────────────────────

  describe("Cancellation", function () {
    it("should allow depositor to cancel unclaimed order after claim deadline", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { amount, claimDeadline } = await createERC20Order(f);

      const depositorBefore = await f.token.balanceOf(f.depositor.address);
      await time.increaseTo(claimDeadline);

      await expect(f.escrow.connect(f.depositor).cancelOrder(0))
        .to.emit(f.escrow, "OrderCancelled")
        .withArgs(0, f.depositor.address);

      expect(await f.token.balanceOf(f.depositor.address)).to.equal(depositorBefore + amount);
    });

    it("should allow depositor to cancel claimed order after fulfillment deadline", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { amount } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      const order = await f.escrow.orders(0);
      const depositorBefore = await f.token.balanceOf(f.depositor.address);

      await time.increaseTo(Number(order.fulfillmentDeadline) + 1);

      await f.escrow.connect(f.depositor).cancelOrder(0);

      expect(await f.token.balanceOf(f.depositor.address)).to.equal(depositorBefore + amount);
      expect((await f.escrow.orders(0)).status).to.equal(4); // Cancelled
    });

    it("should return ETH on cancellation", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { amount, claimDeadline } = await createETHOrder(f);

      await time.increaseTo(claimDeadline);

      const balBefore = await ethers.provider.getBalance(f.depositor.address);
      const tx = await f.escrow.connect(f.depositor).cancelOrder(0);
      const receipt = await tx.wait();
      const gasCost = receipt!.gasUsed * receipt!.gasPrice;

      expect(await ethers.provider.getBalance(f.depositor.address)).to.equal(
        balBefore + amount - gasCost
      );
    });

    it("should revert if depositor tries to cancel before claim deadline (Open)", async function () {
      const f = await loadFixture(deployProtocolFixture);
      await createERC20Order(f);

      await expect(
        f.escrow.connect(f.depositor).cancelOrder(0)
      ).to.be.revertedWith("Escrow: deadline not reached");
    });

    it("should revert if depositor tries to cancel before fulfillment deadline (Claimed)", async function () {
      const f = await loadFixture(deployProtocolFixture);
      await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      await expect(
        f.escrow.connect(f.depositor).cancelOrder(0)
      ).to.be.revertedWith("Escrow: fulfillment not expired");
    });

    it("should revert if non-depositor tries to cancel", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { claimDeadline } = await createERC20Order(f);
      await time.increaseTo(claimDeadline);

      await expect(
        f.escrow.connect(f.relayer).cancelOrder(0)
      ).to.be.revertedWith("Escrow: not depositor");
    });

    it("should revert if order is already settled", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { details } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);
      const { attestation, signature } = await createEIP712Attestation(details, f.notaryWallet, f.verifierAddress, f.chainId);
      await f.escrow.connect(f.relayer).submitProof(0, attestation, signature);
      await f.escrow.finalizeSettlement(0);

      await expect(
        f.escrow.connect(f.depositor).cancelOrder(0)
      ).to.be.revertedWith("Escrow: cannot cancel");
    });

    it("should revert if order is already cancelled", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { claimDeadline } = await createERC20Order(f);
      await time.increaseTo(claimDeadline);
      await f.escrow.connect(f.depositor).cancelOrder(0);

      await expect(
        f.escrow.connect(f.depositor).cancelOrder(0)
      ).to.be.revertedWith("Escrow: cannot cancel");
    });
  });

  // ─── Claim Release ────────────────────────────────────────────

  describe("Claim Release", function () {
    it("should allow relayer to release claim, order returns to Open", async function () {
      const f = await loadFixture(deployProtocolFixture);
      await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      await expect(f.escrow.connect(f.relayer).releaseClaim(0))
        .to.emit(f.escrow, "ClaimReleased")
        .withArgs(0, f.relayer.address);

      const order = await f.escrow.orders(0);
      expect(order.status).to.equal(0); // Open
      expect(order.relayer).to.equal(ethers.ZeroAddress);
      expect(order.fulfillmentDeadline).to.equal(0);
    });

    it("should revert if caller is not the relayer", async function () {
      const f = await loadFixture(deployProtocolFixture);
      await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      await expect(
        f.escrow.connect(f.relayer2).releaseClaim(0)
      ).to.be.revertedWith("Escrow: not relayer");
    });

    it("should revert if order is not Claimed", async function () {
      const f = await loadFixture(deployProtocolFixture);
      await createERC20Order(f);

      await expect(
        f.escrow.connect(f.relayer).releaseClaim(0)
      ).to.be.revertedWith("Escrow: not claimed");
    });
  });

  // ─── Replay Protection ────────────────────────────────────────

  describe("Replay Protection", function () {
    it("should reject a second order proven with the same transaction ID", async function () {
      const f = await loadFixture(deployProtocolFixture);

      // Order 0: full lifecycle to Proven
      const { details: d0 } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);
      const { attestation: a0, signature: s0 } = await createEIP712Attestation(d0, f.notaryWallet, f.verifierAddress, f.chainId);
      await f.escrow.connect(f.relayer).submitProof(0, a0, s0);

      // Order 1: different order, same transactionId via same details
      const { details: d1 } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(1);
      const { attestation: a1, signature: s1 } = await createEIP712Attestation(d1, f.notaryWallet, f.verifierAddress, f.chainId);

      await expect(
        f.escrow.connect(f.relayer).submitProof(1, a1, s1)
      ).to.be.revertedWith("Escrow: tx already used");
    });
  });

  // ─── Admin ────────────────────────────────────────────────────

  describe("Admin", function () {
    it("should allow owner to update fee, delay, treasury, verifier, fulfillment bounds", async function () {
      const f = await loadFixture(deployProtocolFixture);

      await f.escrow.setProtocolFeeBps(50);
      expect(await f.escrow.protocolFeeBps()).to.equal(50);

      await f.escrow.setSettlementDelay(3600);
      expect(await f.escrow.settlementDelay()).to.equal(3600);

      await f.escrow.setTreasury(f.relayer2.address);
      expect(await f.escrow.treasury()).to.equal(f.relayer2.address);

      const NewVerifier = await ethers.getContractFactory("SimplePaymentVerifier");
      const newVerifier = await NewVerifier.deploy();
      await f.escrow.setVerifier(await newVerifier.getAddress());
      expect(await f.escrow.verifier()).to.equal(await newVerifier.getAddress());

      await f.escrow.setFulfillmentWindowBounds(600, 7200);
      expect(await f.escrow.minFulfillmentWindow()).to.equal(600);
      expect(await f.escrow.maxFulfillmentWindow()).to.equal(7200);
    });

    it("should revert when non-owner calls admin functions", async function () {
      const f = await loadFixture(deployProtocolFixture);

      await expect(
        f.escrow.connect(f.relayer).setProtocolFeeBps(50)
      ).to.be.revertedWithCustomError(f.escrow, "OwnableUnauthorizedAccount");

      await expect(
        f.escrow.connect(f.relayer).setSettlementDelay(100)
      ).to.be.revertedWithCustomError(f.escrow, "OwnableUnauthorizedAccount");

      await expect(
        f.escrow.connect(f.relayer).setTreasury(f.relayer.address)
      ).to.be.revertedWithCustomError(f.escrow, "OwnableUnauthorizedAccount");
    });

    it("should revert if fee exceeds max (10%)", async function () {
      const f = await loadFixture(deployProtocolFixture);

      await expect(f.escrow.setProtocolFeeBps(1001)).to.be.revertedWith("Escrow: fee exceeds max");
    });
  });

  // ─── End-to-End ───────────────────────────────────────────────

  describe("End-to-End", function () {
    it("full lifecycle: create → claim → prove → settle (ERC-20)", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const amount = ethers.parseEther("500");
      const { details } = await createERC20Order(f, { amount });

      // Claim
      await f.escrow.connect(f.relayer).claimOrder(0);

      // Prove
      const { attestation, signature } = await createEIP712Attestation(details, f.notaryWallet, f.verifierAddress, f.chainId);
      await f.escrow.connect(f.relayer).submitProof(0, attestation, signature);

      // Settle
      const expectedFee = (amount * BigInt(f.PROTOCOL_FEE_BPS)) / 10_000n;
      const expectedPayout = amount - expectedFee;

      await f.escrow.finalizeSettlement(0);

      expect(await f.token.balanceOf(f.relayer.address)).to.equal(expectedPayout);
      expect(await f.token.balanceOf(f.treasury.address)).to.equal(expectedFee);
      expect((await f.escrow.orders(0)).status).to.equal(3); // Settled
    });

    it("full lifecycle: create → claim → prove → settle (ETH)", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const amount = ethers.parseEther("5");
      const { details } = await createETHOrder(f, { amount });

      await f.escrow.connect(f.relayer).claimOrder(0);

      const { attestation, signature } = await createEIP712Attestation(details, f.notaryWallet, f.verifierAddress, f.chainId);
      await f.escrow.connect(f.relayer).submitProof(0, attestation, signature);

      const relayerBefore = await ethers.provider.getBalance(f.relayer.address);
      const treasuryBefore = await ethers.provider.getBalance(f.treasury.address);

      const expectedFee = (amount * BigInt(f.PROTOCOL_FEE_BPS)) / 10_000n;
      const expectedPayout = amount - expectedFee;

      await f.escrow.finalizeSettlement(0);

      expect(await ethers.provider.getBalance(f.relayer.address)).to.equal(
        relayerBefore + expectedPayout
      );
      expect(await ethers.provider.getBalance(f.treasury.address)).to.equal(
        treasuryBefore + expectedFee
      );
    });

    it("create → claim deadline passes → cancel", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { claimDeadline, amount } = await createERC20Order(f);

      const balBefore = await f.token.balanceOf(f.depositor.address);
      await time.increaseTo(claimDeadline);
      await f.escrow.connect(f.depositor).cancelOrder(0);

      expect(await f.token.balanceOf(f.depositor.address)).to.equal(balBefore + amount);
    });

    it("create → claim → fulfillment deadline passes → cancel", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const { amount } = await createERC20Order(f);
      await f.escrow.connect(f.relayer).claimOrder(0);

      const order = await f.escrow.orders(0);
      const balBefore = await f.token.balanceOf(f.depositor.address);

      await time.increaseTo(Number(order.fulfillmentDeadline) + 1);
      await f.escrow.connect(f.depositor).cancelOrder(0);

      expect(await f.token.balanceOf(f.depositor.address)).to.equal(balBefore + amount);
    });

    it("create → claim → relayer releases → another relayer claims → proves → settles", async function () {
      const f = await loadFixture(deployProtocolFixture);
      const amount = ethers.parseEther("200");
      const { details } = await createERC20Order(f, { amount });

      // First relayer claims then releases
      await f.escrow.connect(f.relayer).claimOrder(0);
      await f.escrow.connect(f.relayer).releaseClaim(0);

      // Second relayer picks it up
      await f.escrow.connect(f.relayer2).claimOrder(0);

      // Prove and settle with relayer2
      const { attestation, signature } = await createEIP712Attestation(details, f.notaryWallet, f.verifierAddress, f.chainId);
      await f.escrow.connect(f.relayer2).submitProof(0, attestation, signature);
      await f.escrow.finalizeSettlement(0);

      const expectedFee = (amount * BigInt(f.PROTOCOL_FEE_BPS)) / 10_000n;
      const expectedPayout = amount - expectedFee;

      expect(await f.token.balanceOf(f.relayer2.address)).to.equal(expectedPayout);
      expect((await f.escrow.orders(0)).status).to.equal(3);
    });
  });
});
