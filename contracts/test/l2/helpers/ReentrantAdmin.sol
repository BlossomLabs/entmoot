// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Test double: an admin that is a contract and, when it receives an ERC-1155 token, re-enters
/// `target` with a prepared call (the review's proof of concept for controller re-entrancy).
contract ReentrantAdmin {
    address internal _target;
    bytes internal _reentry;
    bool internal _armed;

    function arm(address target, bytes calldata reentry) external {
        _target = target;
        _reentry = reentry;
        _armed = true;
    }

    function exec(address target, bytes calldata data) external {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) _bubble(ret);
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external returns (bytes4) {
        if (_armed) {
            _armed = false;
            (bool ok, bytes memory ret) = _target.call(_reentry);
            if (!ok) _bubble(ret);
        }
        return this.onERC1155Received.selector;
    }

    function _bubble(bytes memory ret) internal pure {
        assembly {
            revert(add(ret, 32), mload(ret))
        }
    }
}
