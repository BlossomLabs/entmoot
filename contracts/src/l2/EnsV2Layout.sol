// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

/// @notice Storage slots of the L2 contracts that L1 storage proofs read: ENSv2 `PermissionedRegistry`
///         (vendored contracts-v2 @ 48b3e2d39513b9dd32ef1850877a29009bc807b9) and `FixedPermissionedResolver`.
///         Values come from `forge inspect ... storageLayout` and are pinned by test/l2/EnsV2Layout.t.sol.
///
/// `PermissionedRegistry`:
///
/// * `_entries[key]` is a two-word `Entry`. `key` is the labelhash with its low 32 bits zeroed
///   (`LibLabel.withVersion(labelhash, 0)`), not the raw labelhash.
/// * A packed field is `(word >> OFFSET_BITS) & ((1 << WIDTH_BITS) - 1)` of word `WORD` of the entry.
/// * `_owners[tokenId]` holds the ERC-1155 owner; `tokenId` is `LibLabel.withVersion(labelhash, tokenVersionId)`.
///
/// `FixedPermissionedResolver` (same layout as upstream `PermissionedResolver`):
///
/// * `_versions[node]` is the current `uint64` record version.
/// * `_records[node][version]` is a `Record`; a member lives at the record's base slot plus its `RECORD_*_OFFSET`.
///   `contenthash` is `bytes`; `texts` (string key), `addresses` (coin type) and `abis` (content type) are mappings.
library EnsV2Layout {
    ////////////////////////////////////////////////////////////////////////
    // PermissionedRegistry
    ////////////////////////////////////////////////////////////////////////

    /// @dev `ERC1155Singleton._owners`: `mapping(uint256 tokenId => address)`.
    uint256 internal constant REGISTRY_OWNERS_SLOT = 0;

    /// @dev `PermissionedRegistry._entries`: `mapping(uint256 storageId => Entry)`.
    uint256 internal constant REGISTRY_ENTRIES_SLOT = 264;

    /// @dev `Entry.eacVersionId` (`uint32`).
    uint256 internal constant ENTRY_EAC_VERSION_ID_WORD = 0;
    uint256 internal constant ENTRY_EAC_VERSION_ID_OFFSET_BITS = 0;
    uint256 internal constant ENTRY_EAC_VERSION_ID_WIDTH_BITS = 32;

    /// @dev `Entry.tokenVersionId` (`uint32`).
    uint256 internal constant ENTRY_TOKEN_VERSION_ID_WORD = 0;
    uint256 internal constant ENTRY_TOKEN_VERSION_ID_OFFSET_BITS = 32;
    uint256 internal constant ENTRY_TOKEN_VERSION_ID_WIDTH_BITS = 32;

    /// @dev `Entry.subregistry` (`IRegistry`).
    uint256 internal constant ENTRY_SUBREGISTRY_WORD = 0;
    uint256 internal constant ENTRY_SUBREGISTRY_OFFSET_BITS = 64;
    uint256 internal constant ENTRY_SUBREGISTRY_WIDTH_BITS = 160;

    /// @dev `Entry.expiry` (`uint64`).
    uint256 internal constant ENTRY_EXPIRY_WORD = 1;
    uint256 internal constant ENTRY_EXPIRY_OFFSET_BITS = 0;
    uint256 internal constant ENTRY_EXPIRY_WIDTH_BITS = 64;

    /// @dev `Entry.resolver` (`address`).
    uint256 internal constant ENTRY_RESOLVER_WORD = 1;
    uint256 internal constant ENTRY_RESOLVER_OFFSET_BITS = 64;
    uint256 internal constant ENTRY_RESOLVER_WIDTH_BITS = 160;

    ////////////////////////////////////////////////////////////////////////
    // FixedPermissionedResolver
    ////////////////////////////////////////////////////////////////////////

    /// @dev `_versions`: `mapping(bytes32 node => uint64 version)`.
    uint256 internal constant RESOLVER_VERSIONS_SLOT = 259;

    /// @dev `_records`: `mapping(bytes32 node => mapping(uint64 version => Record))`.
    uint256 internal constant RESOLVER_RECORDS_SLOT = 260;

    /// @dev `Record.contenthash` (`bytes`).
    uint256 internal constant RECORD_CONTENTHASH_OFFSET = 0;

    /// @dev `Record.addresses`: `mapping(uint256 coinType => bytes)`.
    uint256 internal constant RECORD_ADDRESSES_OFFSET = 4;

    /// @dev `Record.texts`: `mapping(string key => string)`.
    uint256 internal constant RECORD_TEXTS_OFFSET = 5;

    /// @dev `Record.abis`: `mapping(uint256 contentType => bytes)`.
    uint256 internal constant RECORD_ABIS_OFFSET = 7;
}
