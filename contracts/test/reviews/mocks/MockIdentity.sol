// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// Minimal ERC-8004 identity registry stand-in. Mirrors the real one: an unknown agentId reverts.
contract MockIdentity {
    error ERC721NonexistentToken(uint256 tokenId);

    mapping(uint256 => address) internal _owners;
    mapping(uint256 => string) public tokenURI;
    mapping(uint256 => mapping(address => bool)) public operators;

    function setAgent(uint256 agentId, address owner) external {
        _owners[agentId] = owner;
    }

    function setAgentURI(uint256 agentId, string calldata uri) external {
        tokenURI[agentId] = uri;
    }

    function setOperator(uint256 agentId, address operator, bool ok) external {
        operators[agentId][operator] = ok;
    }

    function ownerOf(uint256 agentId) public view returns (address o) {
        o = _owners[agentId];
        if (o == address(0)) revert ERC721NonexistentToken(agentId);
    }

    function isAuthorizedOrOwner(address spender, uint256 agentId) external view returns (bool) {
        return ownerOf(agentId) == spender || operators[agentId][spender];
    }
}
