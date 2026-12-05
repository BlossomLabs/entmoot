// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {DeployPackages} from "../../script/DeployPackages.s.sol";
import {DeployPackageResolver} from "../../script/DeployPackageResolver.s.sol";
import {PackageRegistryFactory} from "../../src/packages/PackageRegistryFactory.sol";
import {PackageRegistry} from "../../src/packages/PackageRegistry.sol";
import {UnruggablePackageResolver} from "../../src/packages/UnruggablePackageResolver.sol";

contract DeployPackagesTest is Test {
    using stdJson for string;

    string constant OK = "/test/fixtures/packages-test.json";
    string constant PLACEHOLDER = "/test/fixtures/packages-placeholder.json";
    address constant ADMIN = 0x00000000000000000000000000000000000000A1;
    address constant ADDER = 0x00000000000000000000000000000000000000A2;

    function test_deployPackages() public {
        (PackageRegistryFactory f, PackageRegistry dnp, PackageRegistry pub) = new DeployPackages().deploy(OK);
        assertEq(dnp.registryName(), "dnp.dappnode.blossomlabs.eth");
        assertEq(pub.registryName(), "public.dappnode.blossomlabs.eth");
        assertEq(dnp.repoImplementation(), f.repoImplementation());
        assertTrue(dnp.hasRole(dnp.DEFAULT_ADMIN_ROLE(), ADMIN));
        assertTrue(pub.hasRole(pub.ADD_PACKAGE_ROLE(), ADDER));
        assertFalse(dnp.hasRole(dnp.DEFAULT_ADMIN_ROLE(), address(this)));
        assertFalse(dnp.hasRole(dnp.ADD_PACKAGE_ROLE(), address(this)));
        assertEq(dnp.getRoleMemberCount(dnp.DEFAULT_ADMIN_ROLE()), 1);
    }

    function test_deployPackagesRefusesPlaceholder() public {
        DeployPackages d = new DeployPackages();
        vm.expectRevert(bytes("DeployPackages: admin/adder is a placeholder; fill in script/packages.json"));
        d.deploy(PLACEHOLDER);
    }

    function test_repoConfigRefusedForRealPlaceholderFile() public {
        DeployPackages d = new DeployPackages();
        vm.expectRevert(bytes("DeployPackages: admin/adder is a placeholder; fill in script/packages.json"));
        d.deploy("/script/packages.json");
    }

    function test_runWritesDryrunFile() public {
        vm.setEnv("PACKAGES_CONFIG", OK);
        string memory path = string.concat(vm.projectRoot(), "/deployments/arbitrum.packages.dryrun.json");
        new DeployPackages().run();
        string memory j = vm.readFile(path);
        assertTrue(j.readAddress(".factory") != address(0));
        assertTrue(j.readAddress(".dnp") != address(0));
        assertTrue(j.readAddress(".public") != address(0));
        assertNotEq(j.readAddress(".dnp"), j.readAddress(".public"));
        vm.removeFile(path);
    }

    function test_deployResolver() public {
        UnruggablePackageResolver r = new DeployPackageResolver().deploy(OK, "/test/fixtures/verifier-deployment.json");
        assertEq(address(r.verifier()), 0x00000000000000000000000000000000000000B1);
        assertEq(r.registryOf(keccak256("dnp")), 0x00000000000000000000000000000000000d0001);
        assertEq(r.registryOf(keccak256("public")), 0x00000000000000000000000000000000000d0002);
    }

    function test_resolverRefusesPlaceholderRegistries() public {
        DeployPackageResolver d = new DeployPackageResolver();
        vm.expectRevert(bytes("DeployPackageResolver: registry is a placeholder; fill in script/packages.json"));
        d.deploy(PLACEHOLDER, "/test/fixtures/verifier-deployment.json");
    }

    function test_resolverRefusesZeroVerifier() public {
        DeployPackageResolver d = new DeployPackageResolver();
        vm.expectRevert(bytes("DeployPackageResolver: verifier missing in deployments/mainnet.json"));
        d.deploy(OK, "/test/fixtures/verifier-deployment-zero.json");
    }

    function test_resolverPicksArbVerifierIndex() public {
        // op + arb enabled on mainnet: arb is the second enabled L2, so verifiers[1]
        UnruggablePackageResolver r = new DeployPackageResolver()
            .deploy(OK, "/test/fixtures/verifier-deployment-two.json", "/test/fixtures/chains-mainnet-op-arb.json");
        assertEq(address(r.verifier()), 0x00000000000000000000000000000000000000B1);
        // only arb enabled (script/chains.json): verifiers[0]
        r = new DeployPackageResolver().deploy(OK, "/test/fixtures/verifier-deployment-two.json");
        assertEq(address(r.verifier()), 0x00000000000000000000000000000000000000B0);
    }

    function test_resolverRefusesEmptyVerifiers() public {
        DeployPackageResolver d = new DeployPackageResolver();
        vm.expectRevert(bytes("DeployPackageResolver: no verifiers in deployments/mainnet.json"));
        d.deploy(OK, "/test/fixtures/verifier-deployment-empty.json");
    }

    function test_resolverRefusesMissingArbVerifier() public {
        DeployPackageResolver d = new DeployPackageResolver();
        vm.expectRevert(bytes("DeployPackageResolver: no arb verifier in deployments/mainnet.json"));
        d.deploy(OK, "/test/fixtures/verifier-deployment.json", "/test/fixtures/chains-mainnet-op-arb.json");
    }

    function test_resolverRunWritesDryrunFile() public {
        vm.setEnv("PACKAGES_CONFIG", OK);
        vm.setEnv("MAINNET_DEPLOYMENT", "/test/fixtures/verifier-deployment.json");
        string memory path = string.concat(vm.projectRoot(), "/deployments/mainnet.packages.dryrun.json");
        new DeployPackageResolver().run();
        string memory j = vm.readFile(path);
        assertTrue(j.readAddress(".resolver") != address(0));
        assertEq(j.readAddress(".verifier"), 0x00000000000000000000000000000000000000B1);
        vm.removeFile(path);
    }
}
