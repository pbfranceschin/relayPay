// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/Address.sol";
import "./interfaces/IPaymentVerifier.sol";
import "./NotaryRegistry.sol";

contract RelayPayEscrow is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using Address for address payable;

    // ── Types ──────────────────────────────────────────────────────

    enum OrderStatus { Open, Claimed, Proven, Settled, Cancelled }

    struct Order {
        address depositor;
        address token;
        uint256 amount;
        uint256 fiatAmount;
        bytes32 fiatRecipient;
        bytes32 paymentMethod;
        uint256 claimDeadline;
        uint256 fulfillmentDeadline;
        uint256 fulfillmentWindow;
        address relayer;
        uint256 attestationTimestamp;
        OrderStatus status;
        bytes32 transactionId;
    }

    // ── State ──────────────────────────────────────────────────────

    IPaymentVerifier public verifier;
    NotaryRegistry public notaryRegistry;
    address public treasury;
    uint256 public protocolFeeBps;
    uint256 public settlementDelay;
    uint256 public minFulfillmentWindow;
    uint256 public maxFulfillmentWindow;
    uint256 public nextOrderId;

    mapping(uint256 => Order) public orders;
    mapping(bytes32 => bool) public usedTransactionIds;

    // ── Events ─────────────────────────────────────────────────────

    event OrderCreated(
        uint256 indexed orderId,
        address indexed depositor,
        address token,
        uint256 amount,
        uint256 fiatAmount,
        bytes32 fiatRecipient,
        bytes32 paymentMethod,
        uint256 claimDeadline,
        uint256 fulfillmentWindow
    );
    event OrderClaimed(uint256 indexed orderId, address indexed relayer, uint256 fulfillmentDeadline);
    event OrderProven(uint256 indexed orderId, bytes32 transactionId, uint256 attestationTimestamp);
    event OrderSettled(uint256 indexed orderId, address indexed relayer, uint256 relayerPayout, uint256 protocolFee);
    event OrderCancelled(uint256 indexed orderId, address indexed depositor);
    event ClaimReleased(uint256 indexed orderId, address indexed relayer);

    // ── Constructor ────────────────────────────────────────────────

    constructor(
        address initialOwner,
        IPaymentVerifier _verifier,
        NotaryRegistry _notaryRegistry,
        address _treasury,
        uint256 _protocolFeeBps,
        uint256 _settlementDelay,
        uint256 _minFulfillmentWindow,
        uint256 _maxFulfillmentWindow
    ) Ownable(initialOwner) {
        require(address(_verifier) != address(0), "Escrow: zero verifier");
        require(address(_notaryRegistry) != address(0), "Escrow: zero registry");
        require(_treasury != address(0), "Escrow: zero treasury");
        require(_protocolFeeBps <= 1000, "Escrow: fee exceeds max");
        require(_minFulfillmentWindow <= _maxFulfillmentWindow, "Escrow: invalid window bounds");

        verifier = _verifier;
        notaryRegistry = _notaryRegistry;
        treasury = _treasury;
        protocolFeeBps = _protocolFeeBps;
        settlementDelay = _settlementDelay;
        minFulfillmentWindow = _minFulfillmentWindow;
        maxFulfillmentWindow = _maxFulfillmentWindow;
    }

    // ── Core Functions ─────────────────────────────────────────────

    function createOrder(
        address token,
        uint256 amount,
        uint256 fiatAmount,
        bytes32 fiatRecipient,
        bytes32 paymentMethod,
        uint256 claimDeadline,
        uint256 fulfillmentWindow
    ) external payable nonReentrant returns (uint256 orderId) {
        require(amount > 0, "Escrow: zero amount");
        require(fiatAmount > 0, "Escrow: zero fiat amount");
        require(claimDeadline > block.timestamp, "Escrow: deadline in past");
        require(
            fulfillmentWindow >= minFulfillmentWindow && fulfillmentWindow <= maxFulfillmentWindow,
            "Escrow: window out of bounds"
        );

        if (token == address(0)) {
            require(msg.value == amount, "Escrow: ETH value mismatch");
        } else {
            require(msg.value == 0, "Escrow: ETH sent with token order");
            IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        }

        orderId = nextOrderId++;

        orders[orderId] = Order({
            depositor: msg.sender,
            token: token,
            amount: amount,
            fiatAmount: fiatAmount,
            fiatRecipient: fiatRecipient,
            paymentMethod: paymentMethod,
            claimDeadline: claimDeadline,
            fulfillmentDeadline: 0,
            fulfillmentWindow: fulfillmentWindow,
            relayer: address(0),
            attestationTimestamp: 0,
            status: OrderStatus.Open,
            transactionId: bytes32(0)
        });

        emit OrderCreated(
            orderId, msg.sender, token, amount, fiatAmount,
            fiatRecipient, paymentMethod, claimDeadline, fulfillmentWindow
        );
    }

    function claimOrder(uint256 orderId) external nonReentrant {
        Order storage order = orders[orderId];
        require(order.status == OrderStatus.Open, "Escrow: not open");
        require(block.timestamp < order.claimDeadline, "Escrow: claim deadline passed");

        order.relayer = msg.sender;
        order.fulfillmentDeadline = block.timestamp + order.fulfillmentWindow;
        order.status = OrderStatus.Claimed;

        emit OrderClaimed(orderId, msg.sender, order.fulfillmentDeadline);
    }

    function submitProof(
        uint256 orderId,
        bytes calldata attestation,
        bytes calldata notarySignature
    ) external nonReentrant {
        Order storage order = orders[orderId];
        require(order.status == OrderStatus.Claimed, "Escrow: not claimed");
        require(msg.sender == order.relayer, "Escrow: not relayer");
        require(block.timestamp <= order.fulfillmentDeadline, "Escrow: deadline passed");

        (PaymentDetails memory details, address notary) =
            verifier.verifyAttestation(attestation, notarySignature);

        require(notaryRegistry.isNotary(notary), "Escrow: notary not registered");
        require(details.fiatAmount == order.fiatAmount, "Escrow: fiat amount mismatch");
        require(details.fiatRecipient == order.fiatRecipient, "Escrow: recipient mismatch");
        require(details.paymentMethod == order.paymentMethod, "Escrow: payment method mismatch");
        require(!usedTransactionIds[details.transactionId], "Escrow: tx already used");

        usedTransactionIds[details.transactionId] = true;
        order.transactionId = details.transactionId;
        order.attestationTimestamp = block.timestamp;
        order.status = OrderStatus.Proven;

        emit OrderProven(orderId, details.transactionId, block.timestamp);
    }

    function finalizeSettlement(uint256 orderId) external nonReentrant {
        Order storage order = orders[orderId];
        require(order.status == OrderStatus.Proven, "Escrow: not proven");
        require(
            block.timestamp >= order.attestationTimestamp + settlementDelay,
            "Escrow: settlement delay not elapsed"
        );

        uint256 fee = (order.amount * protocolFeeBps) / 10_000;
        uint256 relayerPayout = order.amount - fee;

        order.status = OrderStatus.Settled;

        if (order.token == address(0)) {
            if (fee > 0) payable(treasury).sendValue(fee);
            payable(order.relayer).sendValue(relayerPayout);
        } else {
            if (fee > 0) IERC20(order.token).safeTransfer(treasury, fee);
            IERC20(order.token).safeTransfer(order.relayer, relayerPayout);
        }

        emit OrderSettled(orderId, order.relayer, relayerPayout, fee);
    }

    function cancelOrder(uint256 orderId) external nonReentrant {
        Order storage order = orders[orderId];
        require(msg.sender == order.depositor, "Escrow: not depositor");

        if (order.status == OrderStatus.Open) {
            require(block.timestamp >= order.claimDeadline, "Escrow: deadline not reached");
        } else if (order.status == OrderStatus.Claimed) {
            require(block.timestamp > order.fulfillmentDeadline, "Escrow: fulfillment not expired");
        } else {
            revert("Escrow: cannot cancel");
        }

        order.status = OrderStatus.Cancelled;

        if (order.token == address(0)) {
            payable(order.depositor).sendValue(order.amount);
        } else {
            IERC20(order.token).safeTransfer(order.depositor, order.amount);
        }

        emit OrderCancelled(orderId, order.depositor);
    }

    function releaseClaim(uint256 orderId) external nonReentrant {
        Order storage order = orders[orderId];
        require(order.status == OrderStatus.Claimed, "Escrow: not claimed");
        require(msg.sender == order.relayer, "Escrow: not relayer");

        order.relayer = address(0);
        order.fulfillmentDeadline = 0;
        order.status = OrderStatus.Open;

        emit ClaimReleased(orderId, msg.sender);
    }

    // ── Admin Functions ────────────────────────────────────────────

    function setProtocolFeeBps(uint256 newFeeBps) external onlyOwner {
        require(newFeeBps <= 1000, "Escrow: fee exceeds max");
        protocolFeeBps = newFeeBps;
    }

    function setSettlementDelay(uint256 newDelay) external onlyOwner {
        settlementDelay = newDelay;
    }

    function setTreasury(address newTreasury) external onlyOwner {
        require(newTreasury != address(0), "Escrow: zero address");
        treasury = newTreasury;
    }

    function setVerifier(IPaymentVerifier newVerifier) external onlyOwner {
        require(address(newVerifier) != address(0), "Escrow: zero address");
        verifier = newVerifier;
    }

    function setFulfillmentWindowBounds(uint256 min, uint256 max) external onlyOwner {
        require(min <= max, "Escrow: invalid bounds");
        minFulfillmentWindow = min;
        maxFulfillmentWindow = max;
    }
}
