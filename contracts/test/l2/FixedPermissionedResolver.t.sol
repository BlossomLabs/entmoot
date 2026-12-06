// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {IProxyAuthorization} from "@ensdomains/verifiable-factory/IProxyAuthorization.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {IContentHashResolver} from "@ens/contracts/resolvers/profiles/IContentHashResolver.sol";
import {IPermissionedResolver} from "@ensv2/resolver/interfaces/IPermissionedResolver.sol";
import {PermissionedResolver} from "@ensv2/resolver/PermissionedResolver.sol";
import {PermissionedResolverLib} from "@ensv2/resolver/libraries/PermissionedResolverLib.sol";
import {EACBaseRolesLib} from "@ensv2/access-control/libraries/EACBaseRolesLib.sol";
import {FixedPermissionedResolver} from "../../src/l2/FixedPermissionedResolver.sol";

contract FixedPermissionedResolverTest is Test {
    string constant UPSTREAM = "lib/contracts-v2/contracts/src/resolver/PermissionedResolver.sol";
    string constant FIXED = "src/l2/FixedPermissionedResolver.sol";
    string constant REMOVED = "test/fixtures/fixed-permissioned-resolver/removed.txt";
    string constant ADDED = "test/fixtures/fixed-permissioned-resolver/added.txt";
    string constant BLOCK_SEPARATOR = "%%\n";

    address admin = makeAddr("admin");
    FixedPermissionedResolver impl;
    FixedPermissionedResolver res;

    function setUp() public {
        impl = new FixedPermissionedResolver(makeAddr("namer"));
        res = FixedPermissionedResolver(Clones.clone(address(impl)));
        res.initialize(admin, EACBaseRolesLib.ALL_ROLES, new bytes[](0));
    }

    // ---------------------------------------------------------------- diff against upstream

    /// @dev Removes every allowlisted block from `src`; each block must occur exactly once.
    function _strip(string memory src, string memory blocksPath) internal view returns (string memory) {
        string[] memory blocks = vm.split(vm.readFile(blocksPath), BLOCK_SEPARATOR);
        for (uint256 i; i < blocks.length; ++i) {
            if (bytes(blocks[i]).length == 0) continue;
            string memory next = vm.replace(src, blocks[i], "");
            assertEq(
                bytes(src).length - bytes(next).length,
                bytes(blocks[i]).length,
                string.concat("allowlisted block must occur exactly once:\n", blocks[i])
            );
            src = next;
        }
        return src;
    }

    function _sameAfterAllowlist(string memory fixedSource) internal view returns (bool) {
        string memory upstreamRest = _strip(vm.readFile(UPSTREAM), REMOVED);
        string memory fixedRest = _strip(fixedSource, ADDED);
        return keccak256(bytes(upstreamRest)) == keccak256(bytes(fixedRest));
    }

    function test_diffAgainstUpstream() public view {
        string memory upstreamRest = _strip(vm.readFile(UPSTREAM), REMOVED);
        string memory fixedRest = _strip(vm.readFile(FIXED), ADDED);
        assertEq(fixedRest, upstreamRest, "only allowlisted lines may differ from upstream");
    }

    /// @dev The diff check must notice a change outside the allowlist.
    function test_diffRejectsOtherChanges() public view {
        string memory fixedSource = vm.readFile(FIXED);
        assertTrue(_sameAfterAllowlist(fixedSource));
        string memory mutated = vm.replace(fixedSource, "return x > 0 && (x - 1) & x == 0;", "return x > 0;");
        assertTrue(keccak256(bytes(mutated)) != keccak256(bytes(fixedSource)), "mutation applied");
        assertFalse(_sameAfterAllowlist(mutated));
    }

    // ---------------------------------------------------------------- no upgrade, no alias

    function test_noUpgrade() public {
        assertFalse(res.supportsInterface(type(UUPSUpgradeable).interfaceId));
        assertFalse(res.supportsInterface(type(IProxyAuthorization).interfaceId));

        (bool ok,) = address(res).call(
            abi.encodeCall(UUPSUpgradeable.upgradeToAndCall, (address(impl), ""))
        );
        assertFalse(ok, "upgradeToAndCall must not exist");
        (ok,) = address(res).call(abi.encodeWithSignature("proxiableUUID()"));
        assertFalse(ok, "proxiableUUID must not exist");
        (ok,) = address(res).call(abi.encodeCall(IProxyAuthorization.canUpgradeFrom, (address(impl))));
        assertFalse(ok, "canUpgradeFrom must not exist");
        assertFalse(_dispatches(address(impl), UUPSUpgradeable.upgradeToAndCall.selector), "upgradeToAndCall in dispatcher");
        assertFalse(_dispatches(address(impl), UUPSUpgradeable.proxiableUUID.selector), "proxiableUUID in dispatcher");
        assertFalse(_dispatches(address(impl), IProxyAuthorization.canUpgradeFrom.selector), "canUpgradeFrom in dispatcher");
    }

    /// @dev Whether the implementation's runtime code contains `PUSH4 selector`, as the dispatcher does
    ///      for every external function. A fallback could otherwise make a call to a missing selector succeed.
    function _dispatches(address target, bytes4 selector) internal view returns (bool) {
        bytes memory code = target.code;
        for (uint256 i; i + 4 < code.length; ++i) {
            if (
                code[i] == 0x63 && code[i + 1] == selector[0] && code[i + 2] == selector[1]
                    && code[i + 3] == selector[2] && code[i + 4] == selector[3]
            ) return true;
        }
        return false;
    }

    function test_dispatchScanFindsPresentSelectors() public {
        PermissionedResolver upstream = new PermissionedResolver(makeAddr("namer"));
        assertTrue(_dispatches(address(upstream), UUPSUpgradeable.upgradeToAndCall.selector));
        assertTrue(_dispatches(address(upstream), IPermissionedResolver.setAlias.selector));
        assertTrue(_dispatches(address(impl), FixedPermissionedResolver.setContenthash.selector));
        assertTrue(_dispatches(address(impl), FixedPermissionedResolver.getAlias.selector));
        assertTrue(_dispatches(address(impl), FixedPermissionedResolver.initialize.selector));
    }

    function test_noSetAlias() public {
        bytes memory from = NameCoder.encode("a.eth");
        bytes memory to = NameCoder.encode("b.eth");
        vm.prank(admin); // holds every root role, including ROLE_SET_ALIAS
        (bool ok,) = address(res).call(abi.encodeCall(IPermissionedResolver.setAlias, (from, to)));
        assertFalse(ok, "setAlias must not exist");
        assertEq(res.getAlias(from), "");
        assertFalse(_dispatches(address(impl), IPermissionedResolver.setAlias.selector), "setAlias in dispatcher");
    }

    // ---------------------------------------------------------------- unchanged behaviour

    function test_implementationCannotBeInitialized() public {
        vm.expectRevert();
        impl.initialize(admin, EACBaseRolesLib.ALL_ROLES, new bytes[](0));
    }

    function test_cloneCannotBeReinitialized() public {
        vm.expectRevert();
        res.initialize(address(this), EACBaseRolesLib.ALL_ROLES, new bytes[](0));
    }

    function test_initializeRunsSettersAndResolves() public {
        bytes32 node = NameCoder.namehash(NameCoder.encode("app.eth"), 0);
        bytes memory hash = hex"e30101701220aabbccdd";
        bytes[] memory setters = new bytes[](1);
        setters[0] = abi.encodeCall(FixedPermissionedResolver.setContenthash, (node, hash));
        FixedPermissionedResolver r = FixedPermissionedResolver(Clones.clone(address(impl)));
        r.initialize(admin, PermissionedResolverLib.ROLE_SET_CONTENTHASH, setters);

        assertEq(r.contenthash(node), hash);
        bytes memory answer =
            r.resolve(NameCoder.encode("app.eth"), abi.encodeCall(IContentHashResolver.contenthash, (node)));
        assertEq(abi.decode(answer, (bytes)), hash);
        assertTrue(r.hasRootRoles(PermissionedResolverLib.ROLE_SET_CONTENTHASH, admin));
    }

    function test_settersStillRequireRoles() public {
        bytes32 node = NameCoder.namehash(NameCoder.encode("app.eth"), 0);
        vm.expectRevert();
        vm.prank(makeAddr("stranger"));
        res.setContenthash(node, hex"01");

        vm.prank(admin);
        res.setContenthash(node, hex"01");
        assertEq(res.contenthash(node), hex"01");
    }
}
