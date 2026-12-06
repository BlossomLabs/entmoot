// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {ITextResolver} from "@ens/contracts/resolvers/profiles/ITextResolver.sol";
import {PackageController} from "../src/l2/PackageController.sol";
import {RecordKind, RecordRef, Origin, OverrideWrite, NotHolder} from "../src/ResolverTypes.sol";
import {EnsResolverFixture} from "./helpers/EnsResolverFixture.sol";

/// @notice Holder path after an L2 recovery (unregister + re-register, new token version): the old holder
///         is rejected, the new one accepted, for both controller kinds.
contract HolderAfterRecoveryTest is EnsResolverFixture {
    bytes constant PROOF = hex"beef";
    address nsAdmin = makeAddr("nsAdmin");
    address pkgAdmin = makeAddr("pkgAdmin");
    PackageController pc;

    function setUp() public {
        setUpResolver();
        _config("example.eth", true);

        // packages: dnp.example.eth on L1 serves a PackageController tree keyed under dnp.example.eth
        address[] memory admins = new address[](1);
        admins[0] = nsAdmin;
        pc = new PackageController(factory, _enc("dnp.example.eth"), admins);
        vm.prank(nsAdmin);
        pc.createPackage("prysm", pkgAdmin, new address[](0));
        (address pkgTree, address pkgApex) = (address(pc.registry()), address(pc.namespaceResolver()));
        vm.prank(alice);
        r.setConfig(
            _enc("dnp.example.eth"),
            0,
            pkgTree,
            pkgApex,
            _enc("dnp.example.eth"),
            true,
            IGatewayVerifier(address(0))
        );
    }

    function _writes(bytes memory value) internal pure returns (OverrideWrite[] memory ws) {
        ws = new OverrideWrite[](1);
        ws[0] = OverrideWrite(RecordRef(RecordKind.TEXT, 0, "url"), value);
    }

    function _refs() internal pure returns (RecordRef[] memory rs) {
        rs = new RecordRef[](1);
        rs[0] = RecordRef(RecordKind.TEXT, 0, "url");
    }

    function _exp() internal view returns (uint64) {
        return uint64(block.timestamp + 1 days);
    }

    function _url(string memory n) internal view returns (string memory) {
        return abi.decode(r.resolve(_enc(n), abi.encodeCall(ITextResolver.text, (bytes32(0), "url"))), (string));
    }

    function test_namesController_oldHolderRejected_newAccepted() public {
        vm.prank(bob);
        r.setOverridesAsHolder(_enc(BOB), _writes("bob"), _exp(), PROOF);
        assertEq(_url(BOB), "bob");

        vm.prank(appAdmin);
        nc.recoverName("bob", carol);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(NotHolder.selector, carol));
        r.setOverridesAsHolder(_enc(BOB), _writes("bob-again"), _exp(), PROOF);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(NotHolder.selector, carol));
        r.clearOverridesAsHolder(_enc(BOB), _refs(), PROOF);

        // the new holder can replace (or clear) what the old holder left behind
        vm.prank(carol);
        r.setOverridesAsHolder(_enc(BOB), _writes("carol"), _exp(), PROOF);
        assertEq(_url(BOB), "carol");
        assertEq(r.getOverride(_node(BOB), _refs()[0]).setBy, carol);
        vm.prank(carol);
        r.clearOverridesAsHolder(_enc(BOB), _refs(), PROOF);
        assertEq(uint8(r.getOverride(_node(BOB), _refs()[0]).origin), uint8(Origin.NONE));
    }

    function test_packageController_oldAdminRejected_newAccepted() public {
        string memory name = "prysm.dnp.example.eth";
        vm.prank(pkgAdmin);
        r.setOverridesAsHolder(_enc(name), _writes("old"), _exp(), PROOF);

        vm.prank(nsAdmin);
        pc.recoverPackage("prysm", carol);

        vm.prank(pkgAdmin);
        vm.expectRevert(abi.encodeWithSelector(NotHolder.selector, carol));
        r.setOverridesAsHolder(_enc(name), _writes("old-again"), _exp(), PROOF);

        vm.prank(carol);
        r.setOverridesAsHolder(_enc(name), _writes("new"), _exp(), PROOF);
        assertEq(_url(name), "new");
    }
}
