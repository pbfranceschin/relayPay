// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";

contract NotaryRegistry is Ownable {
    mapping(address => bool) private _notaries;
    address[] private _notaryList;

    event NotaryAdded(address indexed notary);
    event NotaryRemoved(address indexed notary);

    constructor(address initialOwner) Ownable(initialOwner) {}

    function addNotary(address notary) external onlyOwner {
        require(notary != address(0), "NotaryRegistry: zero address");
        require(!_notaries[notary], "NotaryRegistry: already registered");
        _notaries[notary] = true;
        _notaryList.push(notary);
        emit NotaryAdded(notary);
    }

    function removeNotary(address notary) external onlyOwner {
        require(_notaries[notary], "NotaryRegistry: not registered");
        _notaries[notary] = false;

        // Swap-and-pop to remove from the list
        uint256 len = _notaryList.length;
        for (uint256 i = 0; i < len; i++) {
            if (_notaryList[i] == notary) {
                _notaryList[i] = _notaryList[len - 1];
                _notaryList.pop();
                break;
            }
        }
        emit NotaryRemoved(notary);
    }

    function isNotary(address notary) external view returns (bool) {
        return _notaries[notary];
    }

    function getNotaries() external view returns (address[] memory) {
        return _notaryList;
    }
}
