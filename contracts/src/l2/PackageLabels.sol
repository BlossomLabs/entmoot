// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

error InvalidVersion(string version);
error InvalidTag(string tag);
error InvalidPackageName(string name);
error InvalidContenthash();

/// @notice Naming and contenthash rules for DAppNode packages (ported unchanged from src/packages/PackageNames.sol).
library PackageLabels {
    uint256 internal constant MAX_VERSION_LENGTH = 60;
    uint256 internal constant MAX_TAG_LENGTH = 32;
    uint256 internal constant MAX_NAME_LENGTH = 63;
    uint256 internal constant MIN_CONTENTHASH_LENGTH = 6;
    uint256 internal constant MAX_CONTENTHASH_LENGTH = 128;

    /// @dev Validates `[0-9a-z.-]{1,60}` starting with a digit; returns "v" + version with '.' -> '-'.
    ///      Rejects versions whose label has "--" at index 2-3 (ENSIP-15), e.g. "1.-a" -> "v1--a".
    function versionLabel(string memory version) internal pure returns (string memory) {
        bytes memory b = bytes(version);
        uint256 len = b.length;
        if (len == 0 || len > MAX_VERSION_LENGTH || !_isDigit(b[0])) revert InvalidVersion(version);
        bytes memory out = new bytes(len + 1);
        out[0] = "v";
        for (uint256 i; i < len; i++) {
            bytes1 c = b[i];
            if (c == ".") {
                out[i + 1] = "-";
            } else if (_isDigit(c) || _isLower(c) || c == "-") {
                out[i + 1] = c;
            } else {
                revert InvalidVersion(version);
            }
        }
        if (_hyphensAt2And3(out)) revert InvalidVersion(version);
        return string(out);
    }

    /// @dev `[a-z0-9-]{1,32}`, must not be "v" followed by a digit (reserved for version labels), no
    ///      "--" at index 2-3 (ENSIP-15).
    function checkTag(string memory tag) internal pure {
        bytes memory b = bytes(tag);
        if (b.length == 0 || b.length > MAX_TAG_LENGTH || !_allSlug(b) || _hyphensAt2And3(b)) revert InvalidTag(tag);
        if (b.length > 1 && b[0] == "v" && _isDigit(b[1])) revert InvalidTag(tag);
    }

    /// @dev `[a-z0-9-]{1,63}`, no "--" at index 2-3 (ENSIP-15).
    function checkPackageName(string memory name) internal pure {
        bytes memory b = bytes(name);
        if (b.length == 0 || b.length > MAX_NAME_LENGTH || !_allSlug(b) || _hyphensAt2And3(b)) {
            revert InvalidPackageName(name);
        }
    }

    /// @dev Raw ENSIP-7 bytes: 0xe301 (IPFS) or 0xe401 (Swarm) prefix, length 6-128.
    function checkContenthash(bytes memory ch) internal pure {
        if (ch.length < MIN_CONTENTHASH_LENGTH || ch.length > MAX_CONTENTHASH_LENGTH) revert InvalidContenthash();
        if (ch[1] != 0x01 || (ch[0] != 0xe3 && ch[0] != 0xe4)) revert InvalidContenthash();
    }

    function labelhash(string memory label) internal pure returns (bytes32) {
        return keccak256(bytes(label));
    }

    function _allSlug(bytes memory b) private pure returns (bool) {
        for (uint256 i; i < b.length; i++) {
            bytes1 c = b[i];
            if (!(_isDigit(c) || _isLower(c) || c == "-")) return false;
        }
        return true;
    }

    /// @dev ENSIP-15 rejects labels with '-' at both index 2 and 3 (e.g. "xn--").
    function _hyphensAt2And3(bytes memory b) private pure returns (bool) {
        return b.length > 3 && b[2] == "-" && b[3] == "-";
    }

    function _isDigit(bytes1 c) private pure returns (bool) {
        return c >= "0" && c <= "9";
    }

    function _isLower(bytes1 c) private pure returns (bool) {
        return c >= "a" && c <= "z";
    }
}
