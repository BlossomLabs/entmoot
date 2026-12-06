// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {IPermissionedRegistry} from "@ensv2/registry/interfaces/IPermissionedRegistry.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {LibLabel} from "@ensv2/utils/LibLabel.sol";
import {DeployL2Names} from "../script/DeployL2Names.s.sol";
import {PackageController} from "../src/l2/PackageController.sol";

contract DeployL2NamesTest is Test {
    using stdJson for string;

    string constant OK = "/test/fixtures/l2names-test.json";
    string constant PLACEHOLDER = "/test/fixtures/l2names-placeholder.json";
    address constant SAFE = 0x00000000000000000000000000000000000000A1;
    address constant BOT = 0x00000000000000000000000000000000000000A2;

    function _deploy() internal returns (DeployL2Names s, DeployL2Names.Deployment memory d) {
        s = new DeployL2Names();
        d = s.deploy(OK, address(s));
    }

    /// R's root roles are renounced once `dnp` and `public` are registered: nobody can add, change or
    /// remove a namespace.
    function test_deployL2Names_rRenounced() public {
        (DeployL2Names s, DeployL2Names.Deployment memory d) = _deploy();
        assertEq(d.root.roleCount(0), 0, "R root roles held by someone");
        assertEq(d.root.roles(0, address(s)), 0, "deployer kept a root role");
        vm.prank(address(s));
        vm.expectRevert();
        d.root.register("evil", address(this), d.root, address(0), 0, type(uint64).max);
    }

    function test_deployL2Names_namespacesUnderR() public {
        (, DeployL2Names.Deployment memory d) = _deploy();
        PackageController[2] memory ctls = [d.dnp, d.pub];
        string[2] memory labels = ["dnp", "public"];
        for (uint256 i; i < 2; ++i) {
            PackageController c = ctls[i];
            assertEq(address(d.root.getSubregistry(labels[i])), address(c.registry()), labels[i]);
            assertEq(d.root.getResolver(labels[i]), address(c.namespaceResolver()), labels[i]);
            uint256 id = LibLabel.id(labels[i]);
            assertEq(uint8(d.root.getStatus(id)), uint8(IPermissionedRegistry.Status.RESERVED), labels[i]);
            assertEq(d.root.getExpiry(id), type(uint64).max, labels[i]);
            assertEq(
                c.baseNode(),
                NameCoder.namehash(NameCoder.encode(string.concat(labels[i], ".dappnode.blossomlabs.eth")), 0)
            );
            assertEq(address(c.factory()), address(d.factory));
            assertTrue(c.isNamespaceAdmin(SAFE));
            assertTrue(c.isNamespaceAdmin(BOT));
            assertEq(c.namespaceAdminCount(), 2);
            assertFalse(c.openAdding());
        }
        assertEq(d.factory.resolverImplementation(), address(d.resolverImplementation));
        assertEq(address(d.factory.labelStore()), address(d.labelStore));
    }

    function test_deployL2Names_refusesPlaceholder() public {
        DeployL2Names s = new DeployL2Names();
        vm.expectRevert(bytes("DeployL2Names: namespace admin is a placeholder; fill in script/l2names.json"));
        s.deploy(PLACEHOLDER, address(s));
    }

    function test_deployL2Names_runRefusesOtherChains() public {
        vm.setEnv("L2NAMES_CONFIG", OK);
        vm.chainId(10);
        DeployL2Names s = new DeployL2Names();
        vm.expectRevert(bytes("DeployL2Names: chain must be Arbitrum One (42161) or a local anvil (31337)"));
        s.run();
    }

    function test_deployL2Names_runWritesDryrunFile() public {
        vm.setEnv("L2NAMES_CONFIG", OK);
        string memory path = string.concat(vm.projectRoot(), "/deployments/arbitrum.l2names.dryrun.json");
        new DeployL2Names().run();
        string memory j = vm.readFile(path);
        for (uint256 i; i < 6; ++i) {
            string memory k = [".factory", ".resolverImplementation", ".labelStore", ".root", ".dnp", ".public"][i];
            assertTrue(j.readAddress(k) != address(0), k);
        }
        assertNotEq(j.readAddress(".dnp"), j.readAddress(".public"));
        vm.removeFile(path);
    }

    /// The namespaces are fixed in the script (`dnp`, `public`); the config carries no unused key for them.
    function test_deployL2Names_configHasOnlyReadKeys() public view {
        string[3] memory files = [OK, PLACEHOLDER, "/script/l2names.json"];
        for (uint256 i; i < files.length; ++i) {
            string memory j = vm.readFile(string.concat(vm.projectRoot(), files[i]));
            assertFalse(j.keyExists(".arb.namespaces"), files[i]);
            assertTrue(j.keyExists(".arb.baseName"), files[i]);
            assertTrue(j.keyExists(".arb.namespaceAdmins"), files[i]);
        }
    }
}
