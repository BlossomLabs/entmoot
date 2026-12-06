// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {GatewayRequest} from "@unruggable/gateways/GatewayRequest.sol";
import {GatewayFetcher} from "@unruggable/gateways/GatewayFetcher.sol";
import {Kind, Query} from "../ResolverTypes.sol";

/// @notice A namespace label (e.g. "dnp") and the Arbitrum `PackageRegistry` serving it.
struct Namespace {
    string label;
    address registry;
}

/// @notice What a name points at: `<namespace>`, `<package>.<namespace>`,
///         `<version-or-tag>.<package>.<namespace>`, or nothing.
enum NameKind {
    NONE,
    NAMESPACE,
    PACKAGE,
    VERSION
}

/// @notice GatewayRequest builders that read `PackageRegistry` / `PackageRepo` by storage slot.
/// @dev Mapping slot rule used by GatewayVM `follow`: slot' = keccak(key ++ slot), with the key
///      popped from the top of the stack. All keys here are bytes32 (32-byte words); a `read`
///      result is a 32-byte word, so it can be `follow`ed directly as the next key.
library PackageRequests {
    using GatewayFetcher for GatewayRequest;

    // PackageRegistry (slots pinned by test/packages/PackageRegistry.t.sol)
    uint256 internal constant REGISTRY_SLOT_REPO_BY_LABEL = 6; // mapping(bytes32 => address)
    uint256 internal constant REGISTRY_SLOT_TEXTS = 7; // mapping(bytes32 => string)
    // PackageRepo (slots pinned by test/packages/PackageRepo.t.sol)
    uint256 internal constant REPO_SLOT_CONTENTHASH = 2; // mapping(bytes32 versionLabelhash => bytes)
    uint256 internal constant REPO_SLOT_TAGS = 3; // mapping(bytes32 tagLabelhash => bytes32 versionLabelhash)
    uint256 internal constant REPO_SLOT_TEXTS = 4; // mapping(bytes32 => string)
    uint256 internal constant REPO_SLOT_VERSION_TEXTS = 6; // mapping(bytes32 versionLabelhash => mapping(bytes32 keyHash => string))

    /// @dev keccak256("latest"): the default tag a package name's contenthash follows.
    bytes32 internal constant LATEST = keccak256("latest");

    /// @notice Exit code when the package is not registered (`repoByLabel[packageHash] == 0`).
    uint8 internal constant EXIT_UNKNOWN_PACKAGE = 1;

    /// @notice Number of request outputs `q` occupies for a name of `kind` (0 = answered empty
    ///         without reading anything).
    function outputCount(NameKind kind, Query memory q) internal pure returns (uint256) {
        if (kind == NameKind.NAMESPACE) return q.kind == Kind.TEXT ? 1 : 0;
        if (kind == NameKind.PACKAGE) return q.kind == Kind.TEXT || q.kind == Kind.CONTENTHASH ? 1 : 0;
        if (kind == NameKind.VERSION) return q.kind == Kind.CONTENTHASH ? 2 : q.kind == Kind.TEXT ? 1 : 0;
        return 0;
    }

    /// @notice Total outputs of the request for `qs` on a name of `kind` (incl. the repo output).
    function totalOutputs(NameKind kind, Query[] memory qs) internal pure returns (uint256 n) {
        for (uint256 i; i < qs.length; ++i) {
            n += outputCount(kind, qs[i]);
        }
        if (kind == NameKind.PACKAGE || kind == NameKind.VERSION) ++n;
    }

    /// @notice Namespace texts: outputs 0..k-1 = `_texts[keccak256(key)]` of the registry for
    ///         each TEXT query, in order. Other queries are skipped.
    /// @dev Caller bounds the output count (must fit in uint8).
    function forNamespace(address registry, Query[] memory qs) internal pure returns (GatewayRequest memory req) {
        req = GatewayFetcher.newRequest(uint8(totalOutputs(NameKind.NAMESPACE, qs)));
        req.setTarget(registry);
        uint8 out;
        for (uint256 i; i < qs.length; ++i) {
            if (qs[i].kind == Kind.TEXT) {
                _text(req, REGISTRY_SLOT_TEXTS, qs[i].key).setOutput(out++);
            }
        }
    }

    /// @notice Output 0 = `repoByLabel[packageHash]` (32-byte word) from the registry; exits with
    ///         `EXIT_UNKNOWN_PACKAGE` if it is zero; otherwise switches to the repo and appends, per
    ///         query in order:
    ///         - VERSION contenthash: `_contenthashOf[labelHash]`, `_contenthashOf[_tags[labelHash]]`;
    ///         - VERSION text(key): `_versionTexts[labelHash][keccak256(key)]` for a version label, or
    ///           `_versionTexts[_tags[labelHash]][keccak256(key)]` for a tag label;
    ///         - PACKAGE contenthash: `_contenthashOf[_tags[labelhash("latest")]]`;
    ///         - PACKAGE text(key): `_texts[keccak256(key)]`;
    ///         other queries occupy no output.
    /// @param labelHash Version-or-tag labelhash for a VERSION name; `bytes32(0)` for the package
    ///        name itself (PACKAGE).
    /// @param isVersionLabel Whether the VERSION label is a version label (`v` + digit) rather than a
    ///        tag; decides how VERSION text is read. Ignored for PACKAGE.
    /// @dev Caller bounds the output count (must fit in uint8).
    function forPackage(
        address registry,
        bytes32 packageHash,
        bytes32 labelHash,
        bool isVersionLabel,
        Query[] memory qs
    ) internal pure returns (GatewayRequest memory req) {
        NameKind kind = labelHash == bytes32(0) ? NameKind.PACKAGE : NameKind.VERSION;
        req = GatewayFetcher.newRequest(uint8(totalOutputs(kind, qs)));
        req.setTarget(registry);
        req.setSlot(REGISTRY_SLOT_REPO_BY_LABEL).push(packageHash).follow().read();
        req.dup().setOutput(0);
        req.requireNonzero(EXIT_UNKNOWN_PACKAGE);
        req.target(); // pops the repo word; slot resets to 0
        uint8 out = 1;
        for (uint256 i; i < qs.length; ++i) {
            Query memory q = qs[i];
            if (q.kind == Kind.CONTENTHASH) {
                if (kind == NameKind.VERSION) {
                    _contenthash(req, labelHash).setOutput(out++);
                    _taggedContenthash(req, labelHash).setOutput(out++);
                } else {
                    _taggedContenthash(req, LATEST).setOutput(out++);
                }
            } else if (q.kind == Kind.TEXT) {
                if (kind == NameKind.PACKAGE) {
                    _text(req, REPO_SLOT_TEXTS, q.key).setOutput(out++);
                } else if (isVersionLabel) {
                    _versionText(req, labelHash, q.key).setOutput(out++);
                } else {
                    _taggedVersionText(req, labelHash, q.key).setOutput(out++);
                }
            }
        }
    }

    /// @dev Pushes `_contenthashOf[versionHash]`.
    function _contenthash(GatewayRequest memory req, bytes32 versionHash) private pure returns (GatewayRequest memory) {
        return req.setSlot(REPO_SLOT_CONTENTHASH).push(versionHash).follow().readBytes();
    }

    /// @dev Pushes `_contenthashOf[_tags[tagHash]]` (the tag word read is consumed by `follow`).
    function _taggedContenthash(GatewayRequest memory req, bytes32 tagHash)
        private
        pure
        returns (GatewayRequest memory)
    {
        req.setSlot(REPO_SLOT_TAGS).push(tagHash).follow().read();
        return req.setSlot(REPO_SLOT_CONTENTHASH).follow().readBytes();
    }

    /// @dev Pushes `_versionTexts[versionHash][keccak256(key)]`.
    function _versionText(GatewayRequest memory req, bytes32 versionHash, string memory key)
        private
        pure
        returns (GatewayRequest memory)
    {
        return req.setSlot(REPO_SLOT_VERSION_TEXTS).push(versionHash).follow().push(keccak256(bytes(key))).follow()
            .readBytes();
    }

    /// @dev Pushes `_versionTexts[_tags[tagHash]][keccak256(key)]` (the tag word is consumed by `follow`).
    function _taggedVersionText(GatewayRequest memory req, bytes32 tagHash, string memory key)
        private
        pure
        returns (GatewayRequest memory)
    {
        req.setSlot(REPO_SLOT_TAGS).push(tagHash).follow().read();
        return req.setSlot(REPO_SLOT_VERSION_TEXTS).follow().push(keccak256(bytes(key))).follow().readBytes();
    }

    /// @dev Pushes `_texts[keccak256(key)]` of the mapping at `mapSlot`.
    function _text(GatewayRequest memory req, uint256 mapSlot, string memory key)
        private
        pure
        returns (GatewayRequest memory)
    {
        return req.setSlot(mapSlot).push(keccak256(bytes(key))).follow().readBytes();
    }
}
