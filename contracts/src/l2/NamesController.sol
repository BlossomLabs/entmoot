// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {LibLabel} from "@ensv2/utils/LibLabel.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {PermissionedResolverLib} from "@ensv2/resolver/libraries/PermissionedResolverLib.sol";
import {FixedPermissionedResolver} from "./FixedPermissionedResolver.sol";
import {L2NamesFactory} from "./L2NamesFactory.sol";

/// @notice One per Durin-style tree (an app's `example.eth`). Issues user names (`alice.example.eth`) as
/// ENSv2 tokens, each pointing at the user's own resolver clone, and mediates per-name recovery and
/// emancipation. No owner, no upgrade.
///
/// Roles it takes (no admin bits on any registry, so nobody can be granted root roles there):
///   tree registry root: REGISTRAR (issue, re-register on recovery), UNREGISTER (recovery);
///   apex resolver, base node only (nothing at its root): the record roles and their admin bits (to rotate
///   `apexAdmin`, who holds the record roles on the base node only);
///   each connected user clone root: the record roles and their admin bits.
///
/// A user (token owner) holds, on the token: SET_RESOLVER, SET_SUBREGISTRY and the transfer role; on its
/// clone, while connected: the record roles at the root (any record of any name in that clone), without
/// admin bits, so it can neither delegate nor strip the controller. While connected, app admins may
/// recover the name and write its records through `setRecordsAsApp`. `emancipate` hands the record admin
/// bits to the owner and the controller renounces every role on the clone: the app loses both powers for
/// good. `issue(..., emancipated = true)` creates the clone with the owner as its only role holder.
///
/// Record roles on a clone are held by account, not by token: after a token transfer they stay with the
/// previous holder until anyone calls `syncRecordHolder` (connected) or the new owner emancipates.
///
/// Nested names: an owner creates a registry with `factory.newRegistry` and points its token's
/// subregistry at it; the controller is not involved and has no power over it. Recovery clears the
/// subregistry (the old owner controls it); the new owner can point it back.
///
/// The user may repoint its name to another resolver (SET_RESOLVER); the app's record power covers only
/// the clone, and recovery restores the clone.
///
/// Records are keyed by namehash(label . baseName); the apex resolver holds the base name's own records.
/// Every state-changing entry point is `nonReentrant`: registry.register mints the ERC-1155 token and calls
/// the receiver, which must not be able to re-enter the controller mid-action.
contract NamesController is ReentrancyGuardTransient {
    uint64 internal constant NEVER_EXPIRES = type(uint64).max;
    uint256 internal constant TREE_ROOT_ROLES = RegistryRolesLib.ROLE_REGISTRAR | RegistryRolesLib.ROLE_UNREGISTER;
    uint256 internal constant TOKEN_ROLES = RegistryRolesLib.ROLE_SET_RESOLVER | RegistryRolesLib.ROLE_SET_SUBREGISTRY
        | RegistryRolesLib.ROLE_CAN_TRANSFER_ADMIN;
    uint256 internal constant RECORD_ROLES = PermissionedResolverLib.ROLE_SET_ADDR
        | PermissionedResolverLib.ROLE_SET_TEXT | PermissionedResolverLib.ROLE_SET_CONTENTHASH
        | PermissionedResolverLib.ROLE_SET_PUBKEY | PermissionedResolverLib.ROLE_SET_ABI
        | PermissionedResolverLib.ROLE_SET_INTERFACE | PermissionedResolverLib.ROLE_SET_NAME
        | PermissionedResolverLib.ROLE_CLEAR | PermissionedResolverLib.ROLE_SET_DATA;
    uint256 internal constant RECORD_ADMIN_ROLES = RECORD_ROLES << 128;
    bytes internal constant ANY_NAME = hex"00"; // authorizeNameRoles on the root resource

    struct Name {
        FixedPermissionedResolver resolver;
        bool emancipated;
        address recordHolder; // holds RECORD_ROLES on the clone while connected
    }

    L2NamesFactory public immutable factory;
    PermissionedRegistry public immutable registry;
    FixedPermissionedResolver public immutable apexResolver;
    address public apexAdmin;
    bytes32 public immutable baseNode;
    bytes public baseName;

    mapping(address => bool) public isAppAdmin;
    uint256 public appAdminCount;
    mapping(address => bool) public isRegistrar;

    mapping(bytes32 labelhash => Name) internal _names;

    event NameIssued(string label, address owner, FixedPermissionedResolver resolver, bool emancipated);
    event NameRecovered(string label, address oldOwner, address newOwner);
    event NameEmancipated(string label);
    event RegistrarSet(address registrar, bool enabled);
    event AppAdminSet(address account, bool enabled);
    event ApexAdminSet(address oldAdmin, address newAdmin);

    error NoAppAdmins();
    error LastAppAdmin();
    error InvalidBaseName();
    error NotAppAdmin();
    error NotAppAdminOrRegistrar();
    error NotNameOwner();
    error ZeroAddress();
    error InvalidOwner();
    error NameExists(string label);
    error UnknownName(string label);
    error NotConnected(string label);
    error InvalidSetter(uint256 index);

    modifier onlyAppAdmin() {
        if (!isAppAdmin[msg.sender]) revert NotAppAdmin();
        _;
    }

    /// @param baseName_ DNS-encoded tree name, e.g. `example.eth`.
    /// @param apexAdmin_ May write the base name's own records on the apex resolver directly.
    constructor(L2NamesFactory factory_, bytes memory baseName_, address[] memory appAdmins, address apexAdmin_) {
        if (appAdmins.length == 0) revert NoAppAdmins();
        if (apexAdmin_ == address(0) || apexAdmin_ == address(this)) revert ZeroAddress();
        factory = factory_;
        if (baseName_.length < 2) revert InvalidBaseName(); // "" or the root name
        baseName = baseName_;
        bytes32 node = NameCoder.namehash(baseName_, 0);
        if (node == bytes32(0)) revert InvalidBaseName();
        baseNode = node;
        apexAdmin = apexAdmin_;
        registry = factory_.newRegistry(address(this), TREE_ROOT_ROLES);
        // Root roles only long enough to scope everything to the base node, then renounced.
        FixedPermissionedResolver apex =
            factory_.newResolver(address(this), RECORD_ROLES | RECORD_ADMIN_ROLES, new bytes[](0));
        apex.authorizeNameRoles(baseName_, RECORD_ROLES | RECORD_ADMIN_ROLES, address(this), true);
        apex.authorizeNameRoles(baseName_, RECORD_ROLES, apexAdmin_, true);
        apex.authorizeNameRoles(ANY_NAME, RECORD_ROLES | RECORD_ADMIN_ROLES, address(this), false);
        apexResolver = apex;
        for (uint256 i; i < appAdmins.length; ++i) {
            if (appAdmins[i] == address(0)) revert ZeroAddress();
            _setAppAdmin(appAdmins[i], true);
        }
    }

    // ------------------------------------------------------------------ app

    /// @notice Adds or removes an app admin. The last one can't be removed: add the new admin first.
    function setAppAdmin(address account, bool enabled) external nonReentrant onlyAppAdmin {
        if (account == address(0)) revert ZeroAddress();
        _setAppAdmin(account, enabled);
    }

    function _setAppAdmin(address account, bool enabled) internal {
        if (isAppAdmin[account] == enabled) return;
        if (enabled) {
            ++appAdminCount;
        } else {
            if (appAdminCount == 1) revert LastAppAdmin();
            --appAdminCount;
        }
        isAppAdmin[account] = enabled;
        emit AppAdminSet(account, enabled);
    }

    /// @notice Allows `registrar` (e.g. a Durin compat registry) to issue names, and nothing else.
    function setRegistrar(address registrar, bool enabled) external nonReentrant onlyAppAdmin {
        if (registrar == address(0)) revert ZeroAddress();
        if (isRegistrar[registrar] == enabled) return;
        isRegistrar[registrar] = enabled;
        emit RegistrarSet(registrar, enabled);
    }

    /// @notice Moves the apex record roles (base node only) from the current `apexAdmin` to `account`.
    function setApexAdmin(address account) external nonReentrant onlyAppAdmin {
        if (account == address(0) || account == address(this)) revert ZeroAddress();
        address old = apexAdmin;
        bytes memory base = baseName;
        apexResolver.authorizeNameRoles(base, RECORD_ROLES, old, false);
        apexResolver.authorizeNameRoles(base, RECORD_ROLES, account, true);
        apexAdmin = account;
        emit ApexAdminSet(old, account);
    }

    /// @notice Writes the base name's own records. `setters`: record setters on `baseNode` only.
    function setApexRecords(bytes[] calldata setters) external nonReentrant onlyAppAdmin {
        _checkSetters(baseNode, setters);
        apexResolver.multicall(setters);
    }

    // ------------------------------------------------------------------ names

    /// @notice App admin or registrar. Registers `label` to `owner` with a fresh resolver clone holding
    /// `recordSetters` (record setters on the name's own node only). With `emancipated`, the clone's only
    /// role holder is `owner` and the app never has power over the name.
    function issue(string calldata label, address owner, bytes[] calldata recordSetters, bool emancipated)
        external
        nonReentrant
        returns (FixedPermissionedResolver res)
    {
        if (!isAppAdmin[msg.sender] && !isRegistrar[msg.sender]) revert NotAppAdminOrRegistrar();
        NameCoder.assertLabelSize(label);
        if (owner == address(0) || owner == address(this)) revert InvalidOwner();
        Name storage n = _names[keccak256(bytes(label))];
        if (address(n.resolver) != address(0)) revert NameExists(label);
        _checkSetters(_child(label), recordSetters);

        if (emancipated) {
            res = factory.newResolver(owner, RECORD_ROLES | RECORD_ADMIN_ROLES, recordSetters);
            n.emancipated = true;
        } else {
            res = factory.newResolver(address(this), RECORD_ROLES | RECORD_ADMIN_ROLES, recordSetters);
            res.authorizeNameRoles(ANY_NAME, RECORD_ROLES, owner, true);
            n.recordHolder = owner;
        }
        n.resolver = res;
        emit NameIssued(label, owner, res, emancipated);
        registry.register(label, owner, IRegistry(address(0)), address(res), TOKEN_ROLES, NEVER_EXPIRES);
    }

    /// @notice App admin, only while connected. Re-registers `label` to `newOwner`: fresh token, same
    /// resolver clone (records kept), no subregistry. The previous owner, its operators and its record
    /// roles on the clone lose every power over the name.
    function recoverName(string calldata label, address newOwner) external nonReentrant onlyAppAdmin {
        Name storage n = _connected(label);
        if (newOwner == address(0) || newOwner == address(this)) revert InvalidOwner();
        uint256 id = LibLabel.id(label);
        address oldOwner = registry.getOwner(id);
        emit NameRecovered(label, oldOwner, newOwner);
        registry.unregister(id);
        registry.register(label, newOwner, IRegistry(address(0)), address(n.resolver), TOKEN_ROLES, NEVER_EXPIRES);
        _moveRecordRoles(n, newOwner);
    }

    /// @notice Name owner. The app loses recovery and record power over the name, forever: the owner gets
    /// the record admin bits on its clone and the controller renounces all its roles there.
    function emancipate(string calldata label) external nonReentrant {
        Name storage n = _known(label);
        if (registry.getOwner(LibLabel.id(label)) != msg.sender) revert NotNameOwner();
        if (n.emancipated) revert NotConnected(label);
        n.emancipated = true;
        FixedPermissionedResolver res = n.resolver;
        if (n.recordHolder != msg.sender) {
            res.authorizeNameRoles(ANY_NAME, RECORD_ROLES, n.recordHolder, false);
        }
        res.authorizeNameRoles(ANY_NAME, RECORD_ROLES | RECORD_ADMIN_ROLES, msg.sender, true);
        res.authorizeNameRoles(ANY_NAME, RECORD_ROLES | RECORD_ADMIN_ROLES, address(this), false);
        n.recordHolder = address(0);
        emit NameEmancipated(label);
    }

    /// @notice Anyone, while connected: moves the user record roles on the clone to the current token
    /// owner (after a transfer).
    function syncRecordHolder(string calldata label) external nonReentrant {
        Name storage n = _connected(label);
        address owner = registry.getOwner(LibLabel.id(label));
        if (owner != n.recordHolder) _moveRecordRoles(n, owner);
    }

    /// @notice App admin, only while connected. `setters`: record setters on the name's own node only.
    function setRecordsAsApp(string calldata label, bytes[] calldata setters) external nonReentrant onlyAppAdmin {
        Name storage n = _connected(label);
        _checkSetters(_child(label), setters);
        n.resolver.multicall(setters);
    }

    // ------------------------------------------------------------------ views

    /// @notice Zeroes for an unknown name.
    function nameOf(string calldata label)
        external
        view
        returns (FixedPermissionedResolver resolver, address owner, bool emancipated)
    {
        Name storage n = _names[keccak256(bytes(label))];
        if (address(n.resolver) == address(0)) return (resolver, owner, emancipated);
        return (n.resolver, registry.getOwner(LibLabel.id(label)), n.emancipated);
    }

    // ------------------------------------------------------------------ internal

    function _moveRecordRoles(Name storage n, address to) internal {
        n.resolver.authorizeNameRoles(ANY_NAME, RECORD_ROLES, n.recordHolder, false);
        n.resolver.authorizeNameRoles(ANY_NAME, RECORD_ROLES, to, true);
        n.recordHolder = to;
    }

    function _known(string calldata label) internal view returns (Name storage n) {
        n = _names[keccak256(bytes(label))];
        if (address(n.resolver) == address(0)) revert UnknownName(label);
    }

    function _connected(string calldata label) internal view returns (Name storage n) {
        n = _known(label);
        if (n.emancipated) revert NotConnected(label);
    }

    /// @dev Each setter must be a record setter whose first argument is `node`. Anything else (role
    /// management, nested multicalls, other nodes) is refused, so the controller's admin bits on a clone
    /// can never be used on an app admin's behalf.
    function _checkSetters(bytes32 node, bytes[] calldata setters) internal pure {
        for (uint256 i; i < setters.length; ++i) {
            bytes calldata s = setters[i];
            if (s.length < 36 || !_isRecordSetter(bytes4(s[:4])) || bytes32(s[4:36]) != node) {
                revert InvalidSetter(i);
            }
        }
    }

    function _isRecordSetter(bytes4 sel) internal pure returns (bool) {
        return sel == bytes4(keccak256("setAddr(bytes32,address)"))
            || sel == bytes4(keccak256("setAddr(bytes32,uint256,bytes)"))
            || sel == FixedPermissionedResolver.setText.selector
            || sel == FixedPermissionedResolver.setContenthash.selector
            || sel == FixedPermissionedResolver.setData.selector || sel == FixedPermissionedResolver.setABI.selector
            || sel == FixedPermissionedResolver.setPubkey.selector
            || sel == FixedPermissionedResolver.setInterface.selector
            || sel == FixedPermissionedResolver.setName.selector
            || sel == FixedPermissionedResolver.clearRecords.selector;
    }

    function _child(string calldata label) internal view returns (bytes32) {
        return NameCoder.namehash(baseNode, keccak256(bytes(label)));
    }
}
