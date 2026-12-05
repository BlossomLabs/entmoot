// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Vm} from "forge-std/Vm.sol";
import {stdJson} from "forge-std/StdJson.sol";

/// @notice Reads script/chains.json. An L2 is deployed only if `enabled`; the i-th enabled L2 of an L1
///         is the resolver's chainKey i.
library ChainsConfig {
    using stdJson for string;

    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// @dev JSON paths of the enabled L2 entries of `l1`, in file order (= chainKey order).
    function enabledL2s(string memory json, string memory l1) internal view returns (string[] memory out) {
        uint256 count;
        while (json.keyExists(_path(l1, count))) ++count;
        bool[] memory enabled = new bool[](count);
        uint256 n;
        for (uint256 i; i < count; ++i) {
            enabled[i] = json.readBool(string.concat(_path(l1, i), ".enabled"));
            if (enabled[i]) ++n;
        }
        require(n != 0, "ChainsConfig: no enabled L2");
        out = new string[](n);
        n = 0;
        for (uint256 i; i < count; ++i) {
            if (enabled[i]) out[n++] = _path(l1, i);
        }
    }

    function _path(string memory l1, uint256 i) private pure returns (string memory) {
        return string.concat("$.", l1, ".l2[", vm.toString(i), "]");
    }
}
