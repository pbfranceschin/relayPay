import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { NotaryRegistry } from "../typechain-types";

describe("NotaryRegistry", function () {
  async function deployRegistryFixture() {
    const [owner, notary1, notary2, nonOwner] = await ethers.getSigners();

    const NotaryRegistry = await ethers.getContractFactory("NotaryRegistry");
    const registry = await NotaryRegistry.deploy(owner.address);

    return { registry, owner, notary1, notary2, nonOwner };
  }

  describe("addNotary", function () {
    it("should allow owner to add a notary", async function () {
      const { registry, notary1 } = await loadFixture(deployRegistryFixture);

      await expect(registry.addNotary(notary1.address))
        .to.emit(registry, "NotaryAdded")
        .withArgs(notary1.address);

      expect(await registry.isNotary(notary1.address)).to.be.true;
    });

    it("should revert when non-owner tries to add", async function () {
      const { registry, notary1, nonOwner } = await loadFixture(deployRegistryFixture);

      await expect(
        registry.connect(nonOwner).addNotary(notary1.address)
      ).to.be.revertedWithCustomError(registry, "OwnableUnauthorizedAccount");
    });

    it("should revert when adding address(0)", async function () {
      const { registry } = await loadFixture(deployRegistryFixture);

      await expect(
        registry.addNotary(ethers.ZeroAddress)
      ).to.be.revertedWith("NotaryRegistry: zero address");
    });

    it("should revert when adding a duplicate notary", async function () {
      const { registry, notary1 } = await loadFixture(deployRegistryFixture);

      await registry.addNotary(notary1.address);

      await expect(
        registry.addNotary(notary1.address)
      ).to.be.revertedWith("NotaryRegistry: already registered");
    });
  });

  describe("removeNotary", function () {
    it("should allow owner to remove a notary", async function () {
      const { registry, notary1 } = await loadFixture(deployRegistryFixture);

      await registry.addNotary(notary1.address);

      await expect(registry.removeNotary(notary1.address))
        .to.emit(registry, "NotaryRemoved")
        .withArgs(notary1.address);

      expect(await registry.isNotary(notary1.address)).to.be.false;
    });

    it("should revert when non-owner tries to remove", async function () {
      const { registry, notary1, nonOwner } = await loadFixture(deployRegistryFixture);

      await registry.addNotary(notary1.address);

      await expect(
        registry.connect(nonOwner).removeNotary(notary1.address)
      ).to.be.revertedWithCustomError(registry, "OwnableUnauthorizedAccount");
    });

    it("should revert when removing a non-registered notary", async function () {
      const { registry, notary1 } = await loadFixture(deployRegistryFixture);

      await expect(
        registry.removeNotary(notary1.address)
      ).to.be.revertedWith("NotaryRegistry: not registered");
    });
  });

  describe("isNotary", function () {
    it("should return correct values", async function () {
      const { registry, notary1, notary2 } = await loadFixture(deployRegistryFixture);

      expect(await registry.isNotary(notary1.address)).to.be.false;

      await registry.addNotary(notary1.address);
      expect(await registry.isNotary(notary1.address)).to.be.true;
      expect(await registry.isNotary(notary2.address)).to.be.false;
    });
  });

  describe("getNotaries", function () {
    it("should return the full list of notaries", async function () {
      const { registry, notary1, notary2 } = await loadFixture(deployRegistryFixture);

      await registry.addNotary(notary1.address);
      await registry.addNotary(notary2.address);

      const notaries = await registry.getNotaries();
      expect(notaries).to.have.lengthOf(2);
      expect(notaries).to.include(notary1.address);
      expect(notaries).to.include(notary2.address);
    });

    it("should reflect removals correctly", async function () {
      const { registry, notary1, notary2 } = await loadFixture(deployRegistryFixture);

      await registry.addNotary(notary1.address);
      await registry.addNotary(notary2.address);
      await registry.removeNotary(notary1.address);

      const notaries = await registry.getNotaries();
      expect(notaries).to.have.lengthOf(1);
      expect(notaries).to.include(notary2.address);
      expect(notaries).to.not.include(notary1.address);
    });
  });

  describe("transferOwnership", function () {
    it("should allow owner to transfer ownership", async function () {
      const { registry, owner, nonOwner, notary1 } = await loadFixture(deployRegistryFixture);

      await registry.transferOwnership(nonOwner.address);
      expect(await registry.owner()).to.equal(nonOwner.address);

      // New owner can add notary
      await registry.connect(nonOwner).addNotary(notary1.address);
      expect(await registry.isNotary(notary1.address)).to.be.true;

      // Old owner can no longer add
      await expect(
        registry.connect(owner).addNotary(nonOwner.address)
      ).to.be.revertedWithCustomError(registry, "OwnableUnauthorizedAccount");
    });
  });
});
