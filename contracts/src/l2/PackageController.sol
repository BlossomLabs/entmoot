// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {LibLabel} from "@ensv2/utils/LibLabel.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {IPermissionedRegistry} from "@ensv2/registry/interfaces/IPermissionedRegistry.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {PermissionedResolverLib} from "@ensv2/resolver/libraries/PermissionedResolverLib.sol";
import {FixedPermissionedResolver} from "./FixedPermissionedResolver.sol";
import {L2NamesFactory} from "./L2NamesFactory.sol";
import {PackageLabels} from "./PackageLabels.sol";

struct VersionInput {
    string version;
    bytes contenthash;
}

/// @notice One per namespace registry (`dnp`, `public`). Alone holds the roles that can change what a
/// package or version resolves to, so a published version's contenthash can never change; mediates
/// per-package recovery (unregister + re-register to a new admin, same versions registry and resolver)
/// and emancipation. No owner, no upgrade.
///
/// Roles it takes, and nothing more (no admin bits anywhere, so no role can ever be granted to anyone):
///   namespace registry root: REGISTRAR (create, re-register on recovery), UNREGISTER (recovery);
///   each versions registry root: REGISTRAR (versions and tags, registered reserved: no token, no roles);
///   each package resolver and the namespace resolver root: SET_CONTENTHASH, SET_TEXT.
/// A package token carries only ROLE_CAN_TRANSFER_ADMIN, so its owner (the package admin) can move it but
/// can't repoint, unregister or re-resolve the package. (That admin bit also lets the owner grant the base
/// bit 1<<28 on its own token resource; the registry never checks it, so it is inert, and it dies with the
/// resource on recovery.)
///
/// Records are keyed by namehash(label(s) . baseName).
///
/// Every state-changing entry point is `nonReentrant`: registry.register mints the ERC-1155 token and calls
/// the receiver, which must not be able to re-enter the controller mid-action.
contract PackageController is ReentrancyGuardTransient {
    uint64 internal constant NEVER_EXPIRES = type(uint64).max;
    uint256 internal constant NAMESPACE_ROOT_ROLES = RegistryRolesLib.ROLE_REGISTRAR | RegistryRolesLib.ROLE_UNREGISTER;
    uint256 internal constant VERSIONS_ROOT_ROLES = RegistryRolesLib.ROLE_REGISTRAR;
    uint256 internal constant RESOLVER_ROLES =
        PermissionedResolverLib.ROLE_SET_CONTENTHASH | PermissionedResolverLib.ROLE_SET_TEXT;
    uint256 internal constant PACKAGE_TOKEN_ROLES = RegistryRolesLib.ROLE_CAN_TRANSFER_ADMIN;

    struct Package {
        PermissionedRegistry versions;
        FixedPermissionedResolver resolver;
        bool recoverable;
        uint64 epoch; // bumped on recovery; publishers are scoped to it
        string[] versionList;
    }

    L2NamesFactory public immutable factory;
    PermissionedRegistry public immutable registry;
    FixedPermissionedResolver public immutable namespaceResolver;
    bytes32 public immutable baseNode;
    bytes public baseName;

    bool public openAdding;
    mapping(address => bool) public isNamespaceAdmin;
    uint256 public namespaceAdminCount;

    mapping(bytes32 labelhash => Package) internal _packages;
    mapping(bytes32 labelhash => mapping(uint64 epoch => mapping(address => bool))) internal _publishers;

    event PackageCreated(string name, address admin, PermissionedRegistry versions, FixedPermissionedResolver resolver);
    event VersionPublished(string pkg, uint256 index, string version, bytes contenthash, address publisher);
    event TagSet(string pkg, string tag, string version, address publisher);
    event PublisherSet(string pkg, address publisher, bool enabled);
    event PackageRecovered(string pkg, address oldAdmin, address newAdmin);
    event PackageEmancipated(string pkg);
    event NamespaceAdminSet(address account, bool enabled);
    event OpenAddingSet(bool open);

    error NoNamespaceAdmins();
    error LastNamespaceAdmin();
    error InvalidBaseName();
    error ReservedTextKey(string key);
    error NotNamespaceAdmin();
    error NotPackageAdmin();
    error NotAdminOrPublisher();
    error ZeroAddress();
    error PackageExists(string name);
    error UnknownPackage(string name);
    error VersionExists(string label);
    error UnknownVersion(string version);
    error UnknownTag(string tag);
    error NotRecoverable(string name);

    modifier onlyNamespaceAdmin() {
        if (!isNamespaceAdmin[msg.sender]) revert NotNamespaceAdmin();
        _;
    }

    /// @param baseName_ DNS-encoded namespace name, e.g. `dnp.dappnode.blossomlabs.eth`.
    constructor(L2NamesFactory factory_, bytes memory baseName_, address[] memory namespaceAdmins) {
        if (namespaceAdmins.length == 0) revert NoNamespaceAdmins();
        factory = factory_;
        if (baseName_.length < 2) revert InvalidBaseName(); // "" or the root name
        baseName = baseName_;
        bytes32 node = NameCoder.namehash(baseName_, 0);
        if (node == bytes32(0)) revert InvalidBaseName();
        baseNode = node;
        registry = factory_.newRegistry(address(this), NAMESPACE_ROOT_ROLES);
        namespaceResolver = factory_.newResolver(address(this), RESOLVER_ROLES, new bytes[](0));
        for (uint256 i; i < namespaceAdmins.length; ++i) {
            if (namespaceAdmins[i] == address(0)) revert ZeroAddress();
            _setNamespaceAdmin(namespaceAdmins[i], true);
        }
    }

    // ------------------------------------------------------------------ namespace

    /// @notice Adds or removes a namespace admin. The last one can't be removed: hand over by adding the
    /// new admin first, then removing the old one.
    function setNamespaceAdmin(address account, bool enabled) external nonReentrant onlyNamespaceAdmin {
        if (account == address(0)) revert ZeroAddress();
        _setNamespaceAdmin(account, enabled);
    }

    function _setNamespaceAdmin(address account, bool enabled) internal {
        if (isNamespaceAdmin[account] != enabled) {
            if (enabled) {
                ++namespaceAdminCount;
            } else {
                if (namespaceAdminCount == 1) revert LastNamespaceAdmin();
                --namespaceAdminCount;
            }
            isNamespaceAdmin[account] = enabled;
        }
        emit NamespaceAdminSet(account, enabled);
    }

    function setOpenAdding(bool open) external nonReentrant onlyNamespaceAdmin {
        openAdding = open;
        emit OpenAddingSet(open);
    }

    function setNamespaceText(string calldata key, string calldata value) external nonReentrant onlyNamespaceAdmin {
        namespaceResolver.setText(baseNode, key, value);
    }

    // ------------------------------------------------------------------ packages

    /// @notice Registers `name` to `admin` with a fresh versions registry and resolver. The token carries
    /// only the transfer role, so nobody can repoint the package's versions.
    function createPackage(string calldata name, address admin, address[] calldata publishers) external nonReentrant {
        if (!openAdding && !isNamespaceAdmin[msg.sender]) revert NotNamespaceAdmin();
        PackageLabels.checkPackageName(name);
        if (admin == address(0)) revert ZeroAddress();
        bytes32 h = keccak256(bytes(name));
        Package storage p = _packages[h];
        if (address(p.versions) != address(0)) revert PackageExists(name);

        PermissionedRegistry versions = factory.newRegistry(address(this), VERSIONS_ROOT_ROLES);
        FixedPermissionedResolver res = factory.newResolver(address(this), RESOLVER_ROLES, new bytes[](0));
        p.versions = versions;
        p.resolver = res;
        p.recoverable = true;
        for (uint256 i; i < publishers.length; ++i) {
            _setPublisher(name, h, p.epoch, publishers[i], true);
        }
        emit PackageCreated(name, admin, versions, res);
        registry.register(name, admin, IRegistry(address(versions)), address(res), PACKAGE_TOKEN_ROLES, NEVER_EXPIRES);
    }

    function addPublisher(string calldata pkg, address publisher) external nonReentrant {
        (bytes32 h, Package storage p) = _package(pkg);
        _onlyAdmin(pkg);
        _setPublisher(pkg, h, p.epoch, publisher, true);
    }

    function removePublisher(string calldata pkg, address publisher) external nonReentrant {
        (bytes32 h, Package storage p) = _package(pkg);
        _onlyAdmin(pkg);
        _setPublisher(pkg, h, p.epoch, publisher, false);
    }

    /// @notice Namespace admin, only while the package is recoverable. Re-registers the package to
    /// `newAdmin` with the same versions registry and resolver (published versions untouched) and clears
    /// its publishers.
    function recoverPackage(string calldata pkg, address newAdmin) external nonReentrant onlyNamespaceAdmin {
        (, Package storage p) = _package(pkg);
        if (!p.recoverable) revert NotRecoverable(pkg);
        if (newAdmin == address(0)) revert ZeroAddress();
        uint256 id = LibLabel.id(pkg);
        address oldAdmin = registry.getOwner(id);
        ++p.epoch;
        emit PackageRecovered(pkg, oldAdmin, newAdmin);
        registry.unregister(id);
        registry.register(
            pkg, newAdmin, IRegistry(address(p.versions)), address(p.resolver), PACKAGE_TOKEN_ROLES, NEVER_EXPIRES
        );
    }

    /// @notice Package admin. Makes the package unrecoverable, forever.
    function emancipate(string calldata pkg) external nonReentrant {
        (, Package storage p) = _package(pkg);
        _onlyAdmin(pkg);
        p.recoverable = false;
        emit PackageEmancipated(pkg);
    }

    // ------------------------------------------------------------------ versions, tags, texts

    function publish(string calldata pkg, string calldata version, bytes calldata contenthash) external nonReentrant {
        (bytes32 h, Package storage p) = _package(pkg);
        _onlyAdminOrPublisher(pkg, h, p);
        _publish(pkg, p, version, contenthash);
    }

    function publishBatch(string calldata pkg, VersionInput[] calldata versions) external nonReentrant {
        (bytes32 h, Package storage p) = _package(pkg);
        _onlyAdminOrPublisher(pkg, h, p);
        for (uint256 i; i < versions.length; ++i) {
            _publish(pkg, p, versions[i].version, versions[i].contenthash);
        }
    }

    /// @notice Points `tag` at a published version: copies its contenthash and records a `version` text.
    /// `latest` also sets the package name's own contenthash.
    function setTag(string calldata pkg, string calldata tag, string calldata version) external nonReentrant {
        (bytes32 h, Package storage p) = _package(pkg);
        _onlyAdminOrPublisher(pkg, h, p);
        PackageLabels.checkTag(tag);
        bytes32 pkgNode = _child(baseNode, pkg);
        bytes memory ch = p.resolver.contenthash(_child(pkgNode, PackageLabels.versionLabel(version)));
        if (ch.length == 0) revert UnknownVersion(version);
        if (p.versions.getStatus(LibLabel.id(tag)) == IPermissionedRegistry.Status.AVAILABLE) {
            p.versions.register(tag, address(0), IRegistry(address(0)), address(p.resolver), 0, NEVER_EXPIRES);
        }
        bytes32 tagNode = _child(pkgNode, tag);
        p.resolver.setContenthash(tagNode, ch);
        p.resolver.setText(tagNode, "version", version);
        if (keccak256(bytes(tag)) == keccak256("latest")) p.resolver.setContenthash(pkgNode, ch);
        emit TagSet(pkg, tag, version, msg.sender);
    }

    function setText(string calldata pkg, string calldata key, string calldata value) external nonReentrant {
        (bytes32 h, Package storage p) = _package(pkg);
        _onlyAdminOrPublisher(pkg, h, p);
        p.resolver.setText(_child(baseNode, pkg), key, value);
    }

    /// @notice Version texts stay editable (e.g. `security` notices); a version's contenthash never.
    function setVersionText(string calldata pkg, string calldata version, string calldata key, string calldata value)
        external
        nonReentrant
    {
        (bytes32 h, Package storage p) = _package(pkg);
        _onlyAdminOrPublisher(pkg, h, p);
        string memory label = PackageLabels.versionLabel(version);
        if (p.versions.getStatus(LibLabel.id(label)) == IPermissionedRegistry.Status.AVAILABLE) {
            revert UnknownVersion(version);
        }
        p.resolver.setText(_child(_child(baseNode, pkg), label), key, value);
    }

    /// @notice Any key but `version`, which `setTag` maintains.
    function setTagText(string calldata pkg, string calldata tag, string calldata key, string calldata value)
        external
        nonReentrant
    {
        (bytes32 h, Package storage p) = _package(pkg);
        _onlyAdminOrPublisher(pkg, h, p);
        PackageLabels.checkTag(tag);
        if (p.versions.getStatus(LibLabel.id(tag)) == IPermissionedRegistry.Status.AVAILABLE) revert UnknownTag(tag);
        if (keccak256(bytes(key)) == keccak256("version")) revert ReservedTextKey(key); // maintained by setTag
        p.resolver.setText(_child(_child(baseNode, pkg), tag), key, value);
    }

    // ------------------------------------------------------------------ views

    /// @notice Zeroes for an unknown package.
    function packageOf(string calldata pkg)
        external
        view
        returns (PermissionedRegistry versions, FixedPermissionedResolver res, address admin, bool recoverable)
    {
        Package storage p = _packages[keccak256(bytes(pkg))];
        if (address(p.versions) == address(0)) return (versions, res, admin, recoverable);
        return (p.versions, p.resolver, registry.getOwner(LibLabel.id(pkg)), p.recoverable);
    }

    function isPublisher(string calldata pkg, address account) public view returns (bool) {
        bytes32 h = keccak256(bytes(pkg));
        return _publishers[h][_packages[h].epoch][account];
    }

    function versionCount(string calldata pkg) external view returns (uint256) {
        return _packages[keccak256(bytes(pkg))].versionList.length;
    }

    function versionAt(string calldata pkg, uint256 index)
        external
        view
        returns (string memory version, bytes memory contenthash)
    {
        Package storage p = _packages[keccak256(bytes(pkg))];
        version = p.versionList[index];
        contenthash = p.resolver.contenthash(_child(_child(baseNode, pkg), PackageLabels.versionLabel(version)));
    }

    // ------------------------------------------------------------------ internal

    function _publish(string calldata pkg, Package storage p, string calldata version, bytes calldata contenthash)
        internal
    {
        string memory label = PackageLabels.versionLabel(version);
        PackageLabels.checkContenthash(contenthash);
        if (p.versions.getStatus(LibLabel.id(label)) != IPermissionedRegistry.Status.AVAILABLE) {
            revert VersionExists(label);
        }
        p.versions.register(label, address(0), IRegistry(address(0)), address(p.resolver), 0, NEVER_EXPIRES);
        p.resolver.setContenthash(_child(_child(baseNode, pkg), label), contenthash);
        p.versionList.push(version);
        emit VersionPublished(pkg, p.versionList.length - 1, version, contenthash, msg.sender);
    }

    function _setPublisher(string calldata pkg, bytes32 h, uint64 epoch, address publisher, bool enabled) internal {
        if (publisher == address(0)) revert ZeroAddress();
        _publishers[h][epoch][publisher] = enabled;
        emit PublisherSet(pkg, publisher, enabled);
    }

    function _package(string calldata pkg) internal view returns (bytes32 h, Package storage p) {
        h = keccak256(bytes(pkg));
        p = _packages[h];
        if (address(p.versions) == address(0)) revert UnknownPackage(pkg);
    }

    function _onlyAdmin(string calldata pkg) internal view {
        if (registry.getOwner(LibLabel.id(pkg)) != msg.sender) revert NotPackageAdmin();
    }

    function _onlyAdminOrPublisher(string calldata pkg, bytes32 h, Package storage p) internal view {
        if (_publishers[h][p.epoch][msg.sender]) return;
        if (registry.getOwner(LibLabel.id(pkg)) != msg.sender) revert NotAdminOrPublisher();
    }

    function _child(bytes32 parent, string memory label) internal pure returns (bytes32) {
        return NameCoder.namehash(parent, keccak256(bytes(label)));
    }
}
