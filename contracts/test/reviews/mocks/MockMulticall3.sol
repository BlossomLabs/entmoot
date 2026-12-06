// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// Just enough of Multicall3 (aggregate3) to exercise the multicall path; etched at its canonical address in tests.
contract MockMulticall3 {
    struct Call3 {
        address target;
        bool allowFailure;
        bytes callData;
    }

    struct Result {
        bool success;
        bytes returnData;
    }

    function aggregate3(Call3[] calldata calls) external payable returns (Result[] memory out) {
        out = new Result[](calls.length);
        for (uint256 i; i < calls.length; i++) {
            (out[i].success, out[i].returnData) = calls[i].target.call(calls[i].callData);
            if (!calls[i].allowFailure && !out[i].success) revert("Multicall3: call failed");
        }
    }
}
