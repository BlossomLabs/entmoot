// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {AccessControlEnumerableUpgradeable} from
    "@openzeppelin/contracts-upgradeable/access/extensions/AccessControlEnumerableUpgradeable.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {PackageNames} from "./PackageNames.sol";
import {PackageRepo} from "./PackageRepo.sol";
import {VersionInput, PackageExists, UnknownPackage, NoSetStatusRole} from "./PackageTypes.sol";

error NoAddPackageRole();

/// @notice Registry of DAppNode packages. Each package is an immutable-by-design PackageRepo clone.
/// @dev Slots 0-7 are a hard contract: slot 6 (repoByLabel) and 7 (_texts) are read by storage proof from L1.
///      There is no function to change a package's repo.
contract PackageRegistry is Initializable, AccessControlEnumerableUpgradeable {
    bytes32 public constant ADD_PACKAGE_ROLE = keccak256("ADD_PACKAGE_ROLE");
    bytes32 public constant SET_STATUS_ROLE = keccak256("SET_STATUS_ROLE");
    bytes32 public constant SET_LIST_ROLE = keccak256("SET_LIST_ROLE");

    /// @dev flags: bit 0 visible, bit 1 validated, bit 2 banned.
    struct Package {
        uint64 flags;
        address repo;
        string name;
    }

    string public registryName; // slot 0
    address public repoImplementation; // slot 1
    uint64 internal _nextIdx; // slot 1 (packed beside repoImplementation)
    uint64 public bytesPerListItem; // slot 2
    bool public addPackageAnyAddress; // slot 2
    mapping(uint256 => Package) public packages; // slot 3
    mapping(bytes32 => uint256) public packageIdxByName; // slot 4
    bytes public packageList; // slot 5
    mapping(bytes32 => address) public repoByLabel; // slot 6
    mapping(bytes32 => string) internal _texts; // slot 7

    event AddPackage(uint256 packageIdx, string name, address repo);
    event UpdateStatus(uint256 packageIdx, uint64 flags);
    event TextChanged(string indexed indexedKey, string key, string value);

    constructor() {
        _disableInitializers();
    }

    function initialize(string calldata registryName_, address repoImplementation_, address admin, address adder)
        external
        initializer
    {
        __AccessControlEnumerable_init();
        registryName = registryName_;
        repoImplementation = repoImplementation_;
        _nextIdx = 1;
        bytesPerListItem = 1;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(SET_STATUS_ROLE, admin);
        _grantRole(SET_LIST_ROLE, admin);
        _grantRole(ADD_PACKAGE_ROLE, adder);
    }

    modifier onlyAddPackageRole() {
        if (!(hasRole(ADD_PACKAGE_ROLE, _msgSender()) || addPackageAnyAddress)) revert NoAddPackageRole();
        _;
    }

    function newPackage(string calldata name, address admin, address publisher, uint64 flags)
        external
        onlyAddPackageRole
        returns (PackageRepo)
    {
        return _newPackage(name, admin, publisher, flags, new VersionInput[](0), "");
    }

    function newPackageWithVersions(
        string calldata name,
        address admin,
        address publisher,
        uint64 flags,
        VersionInput[] calldata versions,
        string calldata latest
    ) external onlyAddPackageRole returns (PackageRepo) {
        return _newPackage(name, admin, publisher, flags, versions, latest);
    }

    /// @param _packageList compact list of packageIdx'es, `bytesPerListItem` bytes each.
    /// @param _bytesPerListItem set to 0 to not update.
    function setList(bytes calldata _packageList, uint64 _bytesPerListItem) external onlyRole(SET_LIST_ROLE) {
        packageList = _packageList;
        if (_bytesPerListItem > 0) bytesPerListItem = _bytesPerListItem;
    }

    function setPackageStatus(uint256 packageIdx, uint64 flags) external onlyRole(SET_STATUS_ROLE) {
        packages[packageIdx].flags = flags;
        emit UpdateStatus(packageIdx, flags);
    }

    function setAddPackageAnyAddress(bool value) external onlyRole(getRoleAdmin(ADD_PACKAGE_ROLE)) {
        addPackageAnyAddress = value;
    }

    function setText(string calldata key, string calldata value) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _texts[keccak256(bytes(key))] = value;
        emit TextChanged(key, key, value);
    }

    function text(string calldata key) external view returns (string memory) {
        return _texts[keccak256(bytes(key))];
    }

    function getPackageIdx(string memory name) public view returns (uint256) {
        uint256 idx = packageIdxByName[keccak256(bytes(name))];
        if (idx == 0) revert UnknownPackage(name);
        return idx;
    }

    function getPackage(string memory name) public view returns (Package memory) {
        return packages[getPackageIdx(name)];
    }

    function getPackageCount() public view returns (uint256) {
        return _nextIdx - 1;
    }

    function _newPackage(
        string calldata name,
        address admin,
        address publisher,
        uint64 flags,
        VersionInput[] memory versions,
        string memory latest
    ) internal returns (PackageRepo repo) {
        PackageNames.checkPackageName(name);
        bytes32 label = PackageNames.labelhash(name);
        if (packageIdxByName[label] != 0) revert PackageExists(name);
        // Non-zero flags curate packages; require SET_STATUS_ROLE even if adding is permissionless.
        if (flags > 0 && !hasRole(SET_STATUS_ROLE, _msgSender())) revert NoSetStatusRole();

        repo = PackageRepo(Clones.clone(repoImplementation));
        repo.initialize(admin, publisher, versions, latest);

        uint256 idx = _nextIdx++;
        packages[idx] = Package(flags, address(repo), name);
        packageIdxByName[label] = idx;
        repoByLabel[label] = address(repo);
        emit AddPackage(idx, name, address(repo));
    }
}
