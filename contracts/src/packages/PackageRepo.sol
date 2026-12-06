// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {
    AccessControlEnumerableUpgradeable
} from "@openzeppelin/contracts-upgradeable/access/extensions/AccessControlEnumerableUpgradeable.sol";
import {PackageNames} from "./PackageNames.sol";
import {VersionInput, VersionExists, UnknownVersion} from "./PackageTypes.sol";

/// @notice Append-only version registry for one DAppNode package (EIP-1167 clone target).
/// @dev Slots 0-6 are read by storage proof from L1; do not reorder.
contract PackageRepo is Initializable, AccessControlEnumerableUpgradeable {
    bytes32 public constant CREATE_VERSION_ROLE = keccak256("CREATE_VERSION_ROLE");

    bytes32[] internal _labels; // slot 0
    mapping(bytes32 => string) internal _versionOf; // slot 1
    mapping(bytes32 => bytes) internal _contenthashOf; // slot 2
    mapping(bytes32 => bytes32) internal _tags; // slot 3
    mapping(bytes32 => string) internal _texts; // slot 4
    address public registry; // slot 5
    mapping(bytes32 versionLabelhash => mapping(bytes32 keyHash => string)) internal _versionTexts; // slot 6

    event NewVersion(uint256 indexed index, string version, bytes contenthash);
    event TagSet(string tag, string version);
    event TextChanged(string indexed indexedKey, string key, string value);
    event VersionTextChanged(string indexed indexedVersion, string version, string key, string value);

    modifier onlyAdminOrPublisher() {
        if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender)) _checkRole(CREATE_VERSION_ROLE);
        _;
    }

    constructor() {
        _disableInitializers();
    }

    function initialize(address admin, address publisher, VersionInput[] calldata versions, string calldata latest)
        external
        initializer
    {
        __AccessControlEnumerable_init();
        if (admin != address(0)) _grantRole(DEFAULT_ADMIN_ROLE, admin);
        if (publisher != address(0)) _grantRole(CREATE_VERSION_ROLE, publisher);
        registry = msg.sender;
        _publishAll(versions);
        if (bytes(latest).length != 0) _setTag("latest", latest);
    }

    function newVersion(string calldata version, bytes calldata contenthash) external onlyRole(CREATE_VERSION_ROLE) {
        _publish(version, contenthash);
    }

    function newVersions(VersionInput[] calldata versions) external onlyRole(CREATE_VERSION_ROLE) {
        _publishAll(versions);
    }

    function setTag(string calldata tag, string calldata version) external onlyRole(CREATE_VERSION_ROLE) {
        _setTag(tag, version);
    }

    function setText(string calldata key, string calldata value) external onlyAdminOrPublisher {
        _texts[keccak256(bytes(key))] = value;
        emit TextChanged(key, key, value);
    }

    /// @notice Sets (or, with an empty value, unsets) a text record of a published version.
    function setVersionText(string calldata version, string calldata key, string calldata value)
        external
        onlyAdminOrPublisher
    {
        bytes32 h = PackageNames.labelhash(PackageNames.versionLabel(version));
        if (_contenthashOf[h].length == 0) revert UnknownVersion(version);
        _versionTexts[h][keccak256(bytes(key))] = value;
        emit VersionTextChanged(version, version, key, value);
    }

    function getVersionsCount() external view returns (uint256) {
        return _labels.length;
    }

    function getVersion(uint256 index) external view returns (string memory version, bytes memory contenthash) {
        bytes32 h = _labels[index];
        return (_versionOf[h], _contenthashOf[h]);
    }

    function getByVersion(string calldata version) external view returns (bytes memory) {
        return _contenthashOf[PackageNames.labelhash(PackageNames.versionLabel(version))];
    }

    function getTag(string calldata tag) external view returns (string memory version, bytes memory contenthash) {
        bytes32 h = _tags[PackageNames.labelhash(tag)];
        return (_versionOf[h], _contenthashOf[h]);
    }

    function text(string calldata key) external view returns (string memory) {
        return _texts[keccak256(bytes(key))];
    }

    function versionText(string calldata version, string calldata key) external view returns (string memory) {
        return _versionTexts[PackageNames.labelhash(PackageNames.versionLabel(version))][keccak256(bytes(key))];
    }

    function _publishAll(VersionInput[] calldata versions) internal {
        for (uint256 i; i < versions.length; i++) {
            _publish(versions[i].version, versions[i].contenthash);
        }
    }

    function _publish(string calldata version, bytes calldata contenthash) internal {
        string memory label = PackageNames.versionLabel(version);
        bytes32 h = PackageNames.labelhash(label);
        if (_contenthashOf[h].length != 0) revert VersionExists(label);
        PackageNames.checkContenthash(contenthash);
        _versionOf[h] = version;
        _contenthashOf[h] = contenthash;
        _labels.push(h);
        emit NewVersion(_labels.length - 1, version, contenthash);
    }

    function _setTag(string memory tag, string memory version) internal {
        PackageNames.checkTag(tag);
        bytes32 h = PackageNames.labelhash(PackageNames.versionLabel(version));
        if (_contenthashOf[h].length == 0) revert UnknownVersion(version);
        _tags[PackageNames.labelhash(tag)] = h;
        emit TagSet(tag, version);
    }
}
