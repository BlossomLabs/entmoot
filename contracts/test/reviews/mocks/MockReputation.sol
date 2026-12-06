// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// ERC-8004 reputation registry stand-in that records every giveFeedback call.
contract MockReputation {
    struct Call {
        address client;
        uint256 agentId;
        int128 value;
        uint8 valueDecimals;
        string tag1;
        string tag2;
        string endpoint;
        string feedbackURI;
        bytes32 feedbackHash;
    }

    Call[] internal _calls;
    mapping(uint256 agentId => bool) public failFor;

    /// Make giveFeedback revert for agentId, like the real registry's "Self-feedback not allowed".
    function setFailFor(uint256 agentId, bool fail) external {
        failFor[agentId] = fail;
    }

    function giveFeedback(
        uint256 agentId,
        int128 value,
        uint8 valueDecimals,
        string calldata tag1,
        string calldata tag2,
        string calldata endpoint,
        string calldata feedbackURI,
        bytes32 feedbackHash
    ) external {
        require(!failFor[agentId], "Self-feedback not allowed");
        _calls.push(Call(msg.sender, agentId, value, valueDecimals, tag1, tag2, endpoint, feedbackURI, feedbackHash));
    }

    function callCount() external view returns (uint256) {
        return _calls.length;
    }

    function calls(uint256 i) external view returns (Call memory) {
        return _calls[i];
    }

    /// Average of matching feedback values (tag2 "" matches any), like the real registry's summary.
    function getSummary(uint256 agentId, address[] calldata clients, string calldata tag1, string calldata tag2)
        external
        view
        returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)
    {
        require(clients.length != 0, "clientAddresses required");
        int256 sum;
        for (uint256 i; i < _calls.length; i++) {
            Call storage c = _calls[i];
            if (c.agentId != agentId || keccak256(bytes(c.tag1)) != keccak256(bytes(tag1))) continue;
            if (bytes(tag2).length != 0 && keccak256(bytes(c.tag2)) != keccak256(bytes(tag2))) continue;
            bool listed;
            for (uint256 j; j < clients.length; j++) {
                if (clients[j] == c.client) listed = true;
            }
            if (!listed) continue;
            sum += c.value;
            count++;
        }
        if (count != 0) summaryValue = int128(sum / int256(uint256(count)));
    }
}
