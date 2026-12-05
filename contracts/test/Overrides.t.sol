// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {IAddrResolver} from "@ens/contracts/resolvers/profiles/IAddrResolver.sol";
import {ITextResolver} from "@ens/contracts/resolvers/profiles/ITextResolver.sol";
import {IContentHashResolver} from "@ens/contracts/resolvers/profiles/IContentHashResolver.sol";
import {IMulticallable} from "@ens/contracts/resolvers/IMulticallable.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {IGatewayProtocol} from "@unruggable/gateways/IGatewayProtocol.sol";
import {GatewayRequest} from "@unruggable/gateways/GatewayRequest.sol";
import {GatewayFetchTarget, OffchainLookup} from "@unruggable/gateways/GatewayFetchTarget.sol";
import {UnruggableDurinResolver} from "../src/UnruggableDurinResolver.sol";
import {DurinRequests} from "../src/DurinRequests.sol";
import {
    Chain as ResolverChain,
    Kind,
    Query,
    RecordKind,
    RecordRef,
    Origin,
    OverrideWrite,
    Override,
    Unauthorized,
    InvalidExpiry,
    OverrideLocked,
    NotHolder,
    NotCovered,
    InvalidRecordRef,
    InvalidOverrideValue,
    BaseNodeMismatch,
    OverrideSet,
    OverrideCleared
} from "../src/ResolverTypes.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {ENSv2Fixture} from "./helpers/ENSv2Fixture.sol";

contract OverridesTest is ENSv2Fixture {
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address l2Reg = makeAddr("l2Reg");
    IGatewayVerifier verifier = IGatewayVerifier(makeAddr("verifier"));
    UnruggableDurinResolver r;

    bytes constant LATEST_CTX = hex"c0ffee";
    bytes constant PROOF = hex"beef";
    string constant BOB = "bob.example.eth";

    function setUp() public {
        setUpENSv2();
        registerEth("example", alice);
        ResolverChain[] memory cs = new ResolverChain[](1);
        cs[0] = ResolverChain(10, verifier);
        r = new UnruggableDurinResolver(root, cs);
        vm.etch(address(verifier), hex"00");
        string[] memory urls = new string[](1);
        urls[0] = "https://default.gw";
        vm.mockCall(address(verifier), abi.encodeCall(IGatewayVerifier.getLatestContext, ()), abi.encode(LATEST_CTX));
        vm.mockCall(address(verifier), abi.encodeCall(IGatewayVerifier.gatewayURLs, ()), abi.encode(urls));
        vm.prank(alice);
        r.setConfig(_enc("example.eth"), 0, l2Reg, true, IGatewayVerifier(address(0)));
    }

    // ------------------------------------------------------------------ helpers

    function _enc(string memory n) internal pure returns (bytes memory) {
        return NameCoder.encode(n);
    }

    function _node(string memory n) internal pure returns (bytes32) {
        return NameCoder.namehash(NameCoder.encode(n), 0);
    }

    function _text(string memory key) internal pure returns (RecordRef memory) {
        return RecordRef(RecordKind.TEXT, 0, key);
    }

    function _addr(uint256 coin) internal pure returns (RecordRef memory) {
        return RecordRef(RecordKind.ADDR, coin, "");
    }

    function _one(RecordRef memory ref, bytes memory value) internal pure returns (OverrideWrite[] memory ws) {
        ws = new OverrideWrite[](1);
        ws[0] = OverrideWrite(ref, value);
    }

    function _refs(RecordRef memory ref) internal pure returns (RecordRef[] memory rs) {
        rs = new RecordRef[](1);
        rs[0] = ref;
    }

    function _exp() internal view returns (uint64) {
        return uint64(block.timestamp + 1 days);
    }

    function _aliceSets(RecordRef memory ref, bytes memory value) internal {
        vm.prank(alice);
        r.setOverrides(_enc(BOB), _one(ref, value), _exp());
    }

    /// @dev Mocks a holder proof result: [baseNode, owner word].
    function _mockOwner(bytes32 baseNode, address owner) internal {
        bytes[] memory values = new bytes[](2);
        values[0] = abi.encode(baseNode);
        values[1] = abi.encode(owner);
        vm.mockCall(
            address(verifier),
            abi.encodeWithSelector(IGatewayVerifier.getStorageValues.selector),
            abi.encode(values, uint8(0))
        );
    }

    function _bobSets(RecordRef memory ref, bytes memory value) internal {
        _mockOwner(_node("example.eth"), bob);
        vm.prank(bob);
        r.setOverridesAsHolder(_enc(BOB), _one(ref, value), _exp(), PROOF);
    }

    function _expectLookup(bytes memory name, bytes memory data) internal returns (bytes memory carry, bytes memory callData) {
        try r.resolve(name, data) returns (bytes memory) {
            revert("expected OffchainLookup");
        } catch (bytes memory err) {
            assertEq(bytes4(err), OffchainLookup.selector);
            bytes memory args = new bytes(err.length - 4);
            for (uint256 i; i < args.length; ++i) {
                args[i] = err[i + 4];
            }
            bytes memory extra;
            (,, callData,, extra) = abi.decode(args, (address, string[], bytes, bytes4, bytes));
            carry = abi.decode(extra, (GatewayFetchTarget.Session)).carry;
        }
    }

    // ------------------------------------------------------------------ tests

    function test_ownerSetsOverrideAndResolveSkipsLookup() public {
        vm.expectEmit(address(r));
        emit OverrideSet(
            _node(BOB), r.recordKey(_text("url")), _text("url"), bytes("https://rescue"), _exp(), Origin.ENSV2, alice
        );
        _aliceSets(_text("url"), bytes("https://rescue"));
        bytes memory res = r.resolve(_enc(BOB), abi.encodeCall(ITextResolver.text, (bytes32(0), "url")));
        assertEq(abi.decode(res, (string)), "https://rescue");

        Override memory o = r.getOverride(_node(BOB), _text("url"));
        assertEq(o.value, bytes("https://rescue"));
        assertEq(o.expiresAt, _exp());
        assertEq(uint8(o.origin), uint8(Origin.ENSV2));
        assertEq(o.setBy, alice);
    }

    function test_emptyOverrideWins() public {
        _aliceSets(_addr(60), "");
        bytes memory res = r.resolve(_enc(BOB), abi.encodeCall(IAddrResolver.addr, (bytes32(0))));
        assertEq(abi.decode(res, (address)), address(0));
    }

    function test_addrOverrideConvertsToAddress() public {
        _aliceSets(_addr(60), abi.encodePacked(carol));
        bytes memory res = r.resolve(_enc(BOB), abi.encodeCall(IAddrResolver.addr, (bytes32(0))));
        assertEq(abi.decode(res, (address)), carol);
    }

    function test_expiredOverrideFallsBackToL2() public {
        _aliceSets(_text("url"), bytes("https://rescue"));
        vm.warp(_exp());
        _expectLookup(_enc(BOB), abi.encodeCall(ITextResolver.text, (bytes32(0), "url")));
    }

    function test_invalidExpiryReverts() public {
        uint64 nowTs = uint64(block.timestamp);
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(InvalidExpiry.selector, nowTs));
        r.setOverrides(_enc(BOB), _one(_text("url"), "x"), nowTs);
        uint64 tooLate = nowTs + 7 days + 1;
        vm.expectRevert(abi.encodeWithSelector(InvalidExpiry.selector, tooLate));
        r.setOverrides(_enc(BOB), _one(_text("url"), "x"), tooLate);
        // the bound itself is fine
        r.setOverrides(_enc(BOB), _one(_text("url"), "x"), nowTs + 7 days);
        vm.stopPrank();
        // holder path is bounded the same way
        _mockOwner(_node("example.eth"), bob);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(InvalidExpiry.selector, tooLate));
        r.setOverridesAsHolder(_enc(BOB), _one(_text("k"), "x"), tooLate, PROOF);
    }

    function test_renewalExtends() public {
        _aliceSets(_text("url"), bytes("v1"));
        vm.warp(block.timestamp + 6 days);
        uint64 second = uint64(block.timestamp + 7 days);
        vm.prank(alice);
        r.setOverrides(_enc(BOB), _one(_text("url"), bytes("v2")), second);
        Override memory o = r.getOverride(_node(BOB), _text("url"));
        assertEq(o.expiresAt, second);
        assertEq(o.value, bytes("v2"));
    }

    function test_strangerCannotOverride() public {
        bytes memory n = _enc(BOB);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector, n));
        r.setOverrides(n, _one(_text("url"), "x"), _exp());
        // the L2 holder has no ENSv2 rights either
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Unauthorized.selector, n));
        r.clearOverrides(n, _refs(_text("url")));
    }

    function test_holderPathOwnerMatches() public {
        _bobSets(_text("url"), bytes("bob-set"));
        Override memory o = r.getOverride(_node(BOB), _text("url"));
        assertEq(uint8(o.origin), uint8(Origin.HOLDER));
        assertEq(o.setBy, bob);
        assertEq(o.value, bytes("bob-set"));

        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(NotHolder.selector, bob));
        r.setOverridesAsHolder(_enc(BOB), _one(_text("url"), "x"), _exp(), PROOF);

        // holder clears their own override
        vm.expectEmit(address(r));
        emit OverrideCleared(_node(BOB), r.recordKey(_text("url")), Origin.HOLDER, bob);
        vm.prank(bob);
        r.clearOverridesAsHolder(_enc(BOB), _refs(_text("url")), PROOF);
        assertEq(uint8(r.getOverride(_node(BOB), _text("url")).origin), uint8(Origin.NONE));
    }

    function test_holderPathRejectsBadBaseNode() public {
        bytes32 bad = _node("other.eth");
        _mockOwner(bad, bob);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(BaseNodeMismatch.selector, bad));
        r.setOverridesAsHolder(_enc(BOB), _one(_text("url"), "x"), _exp(), PROOF);
    }

    function test_holderPathUsesLatestContext() public {
        _mockOwner(_node("example.eth"), bob);
        GatewayRequest memory req = DurinRequests.forOwner(l2Reg, _node(BOB));
        vm.expectCall(
            address(verifier), abi.encodeCall(IGatewayVerifier.getStorageValues, (LATEST_CTX, req, PROOF))
        );
        vm.prank(bob);
        r.setOverridesAsHolder(_enc(BOB), _one(_text("url"), "x"), _exp(), PROOF);

        (IGatewayVerifier v, GatewayRequest memory hreq, string[] memory urls) = r.holderRequest(_enc(BOB));
        assertEq(address(v), address(verifier));
        assertEq(abi.encode(hreq), abi.encode(req));
        assertEq(urls.length, 1);
        assertEq(urls[0], "https://default.gw");
    }

    function test_holderCannotOverwriteEnsv2Override() public {
        _aliceSets(_text("url"), bytes("alice"));
        _mockOwner(_node("example.eth"), bob);
        bytes32 key = r.recordKey(_text("url"));
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(OverrideLocked.selector, key));
        r.setOverridesAsHolder(_enc(BOB), _one(_text("url"), "bob"), _exp(), PROOF);

        // once expired, the holder may write it
        vm.warp(_exp());
        vm.prank(bob);
        r.setOverridesAsHolder(_enc(BOB), _one(_text("url"), "bob"), _exp(), PROOF);
        assertEq(uint8(r.getOverride(_node(BOB), _text("url")).origin), uint8(Origin.HOLDER));
    }

    function test_holderCannotClearEnsv2Override() public {
        _aliceSets(_text("url"), bytes("alice"));
        _mockOwner(_node("example.eth"), bob);
        bytes32 key = r.recordKey(_text("url"));
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(OverrideLocked.selector, key));
        r.clearOverridesAsHolder(_enc(BOB), _refs(_text("url")), PROOF);
        assertEq(r.getOverride(_node(BOB), _text("url")).value, bytes("alice"));
    }

    function test_ensv2OverwritesHolderOverride() public {
        _bobSets(_text("url"), bytes("bob"));
        _aliceSets(_text("url"), bytes("alice"));
        Override memory o = r.getOverride(_node(BOB), _text("url"));
        assertEq(uint8(o.origin), uint8(Origin.ENSV2));
        assertEq(o.setBy, alice);
        assertEq(o.value, bytes("alice"));

        // and ENSv2 can clear either origin
        _aliceSets(_text("url"), bytes("alice"));
        vm.expectEmit(address(r));
        emit OverrideCleared(_node(BOB), r.recordKey(_text("url")), Origin.ENSV2, alice);
        vm.prank(alice);
        r.clearOverrides(_enc(BOB), _refs(_text("url")));
        assertEq(uint8(r.getOverride(_node(BOB), _text("url")).origin), uint8(Origin.NONE));
    }

    function test_uncoveredNameRejected() public {
        // non-wildcard config on pay.example.eth: a.pay.example.eth is not covered
        vm.startPrank(alice);
        r.setConfig(_enc("pay.example.eth"), 0, l2Reg, false, IGatewayVerifier(address(0)));
        bytes memory n = _enc("a.pay.example.eth");
        vm.expectRevert(abi.encodeWithSelector(NotCovered.selector, n));
        r.setOverrides(n, _one(_text("url"), "x"), _exp());
        vm.expectRevert(abi.encodeWithSelector(NotCovered.selector, n));
        r.clearOverrides(n, _refs(_text("url")));
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(NotCovered.selector, n));
        r.setOverridesAsHolder(n, _one(_text("url"), "x"), _exp(), PROOF);
        vm.expectRevert(abi.encodeWithSelector(NotCovered.selector, n));
        r.holderRequest(n);
    }

    function test_invalidRecordRef() public {
        vm.startPrank(alice);
        vm.expectRevert(InvalidRecordRef.selector);
        r.setOverrides(_enc(BOB), _one(RecordRef(RecordKind.TEXT, 1, "url"), "x"), _exp());
        vm.expectRevert(InvalidRecordRef.selector);
        r.setOverrides(_enc(BOB), _one(RecordRef(RecordKind.ADDR, 60, "k"), "x"), _exp());
        vm.expectRevert(InvalidRecordRef.selector);
        r.setOverrides(_enc(BOB), _one(RecordRef(RecordKind.CONTENTHASH, 1, ""), "x"), _exp());
        vm.expectRevert(InvalidRecordRef.selector);
        r.setOverrides(_enc(BOB), _one(RecordRef(RecordKind.CONTENTHASH, 0, "k"), "x"), _exp());
        vm.stopPrank();
    }

    function test_multicallMixedOrder() public {
        _aliceSets(_text("a"), bytes("A!"));
        bytes[] memory calls = new bytes[](3);
        calls[0] = abi.encodeCall(ITextResolver.text, (bytes32(0), "a"));
        calls[1] = abi.encodeCall(ITextResolver.text, (bytes32(0), "b"));
        calls[2] = abi.encodeCall(IContentHashResolver.contenthash, (bytes32(0)));
        bytes memory data = abi.encodeCall(IMulticallable.multicall, (calls));
        (bytes memory carry, bytes memory callData) = _expectLookup(_enc(BOB), data);

        // only b and contenthash are requested from L2
        Query[] memory qs = new Query[](2);
        qs[0] = Query(Kind.TEXT, 0, "b", 0);
        qs[1] = Query(Kind.CONTENTHASH, 0, "", 0);
        GatewayRequest memory req = DurinRequests.forRecords(l2Reg, _node(BOB), qs);
        assertEq(callData, abi.encodeCall(IGatewayProtocol.proveRequest, (LATEST_CTX, req)));

        bytes[] memory values = new bytes[](3);
        values[0] = abi.encode(_node("example.eth"));
        values[1] = bytes("B");
        values[2] = hex"e30101";
        bytes[] memory out = abi.decode(r.resolveCallback(values, 0, carry), (bytes[]));
        assertEq(out.length, 3);
        assertEq(abi.decode(out[0], (string)), "A!");
        assertEq(abi.decode(out[1], (string)), "B");
        assertEq(abi.decode(out[2], (bytes)), hex"e30101");
    }

    function test_allOverriddenMulticallSkipsLookup() public {
        _aliceSets(_text("a"), bytes("A!"));
        _aliceSets(_addr(60), abi.encodePacked(carol));
        bytes[] memory calls = new bytes[](2);
        calls[0] = abi.encodeCall(ITextResolver.text, (bytes32(0), "a"));
        calls[1] = abi.encodeCall(IAddrResolver.addr, (bytes32(0)));
        bytes[] memory out =
            abi.decode(r.resolve(_enc(BOB), abi.encodeCall(IMulticallable.multicall, (calls))), (bytes[]));
        assertEq(abi.decode(out[0], (string)), "A!");
        assertEq(abi.decode(out[1], (address)), carol);
    }

    function test_overrideInactiveAfterRegistrySwitch() public {
        _aliceSets(_text("url"), bytes("https://rescue"));
        assertEq(r.getOverride(_node(BOB), _text("url")).configGeneration, r.configGeneration(_node("example.eth")));
        vm.prank(alice);
        r.setConfig(_enc("example.eth"), 0, makeAddr("otherReg"), true, IGatewayVerifier(address(0)));
        _expectLookup(_enc(BOB), abi.encodeCall(ITextResolver.text, (bytes32(0), "url")));
    }

    function test_overrideNotRevivedAfterClearAndReset() public {
        _aliceSets(_text("url"), bytes("https://rescue"));
        vm.startPrank(alice);
        r.clearConfig(_enc("example.eth"));
        r.setConfig(_enc("example.eth"), 0, l2Reg, true, IGatewayVerifier(address(0)));
        vm.stopPrank();
        _expectLookup(_enc(BOB), abi.encodeCall(ITextResolver.text, (bytes32(0), "url")));
    }

    function test_overrideNotRevivedByCloserConfig() public {
        // override written under example.eth's config must not become active under a new,
        // closer config node (bob.example.eth) that happens to be on its first generation too
        _aliceSets(_text("url"), bytes("https://rescue"));
        vm.prank(alice);
        r.setConfig(_enc(BOB), 0, l2Reg, false, IGatewayVerifier(address(0)));
        _expectLookup(_enc(BOB), abi.encodeCall(ITextResolver.text, (bytes32(0), "url")));
    }

    function test_staleEnsv2OverrideDoesNotLockHolder() public {
        _aliceSets(_text("url"), bytes("alice"));
        vm.prank(alice);
        r.setConfig(_enc("example.eth"), 0, l2Reg, true, IGatewayVerifier(address(0)));
        _bobSets(_text("url"), bytes("bob"));
        Override memory o = r.getOverride(_node(BOB), _text("url"));
        assertEq(uint8(o.origin), uint8(Origin.HOLDER));
        bytes memory res = r.resolve(_enc(BOB), abi.encodeCall(ITextResolver.text, (bytes32(0), "url")));
        assertEq(abi.decode(res, (string)), "bob");
    }

    function test_invalidEthAddressLengthRejected() public {
        vm.startPrank(alice);
        vm.expectRevert(InvalidOverrideValue.selector);
        r.setOverrides(_enc(BOB), _one(_addr(60), hex"aabb"), _exp());
        vm.expectRevert(InvalidOverrideValue.selector);
        r.setOverrides(_enc(BOB), _one(_addr(60), abi.encode(carol)), _exp()); // 32 bytes
        // 0 and 20 bytes are fine; other coins accept any length
        r.setOverrides(_enc(BOB), _one(_addr(60), ""), _exp());
        r.setOverrides(_enc(BOB), _one(_addr(60), abi.encodePacked(carol)), _exp());
        r.setOverrides(_enc(BOB), _one(_addr(0), hex"76a914"), _exp());
        vm.stopPrank();
        _mockOwner(_node("example.eth"), bob);
        vm.prank(bob);
        vm.expectRevert(InvalidOverrideValue.selector);
        r.setOverridesAsHolder(_enc(BOB), _one(_addr(60), hex"aabb"), _exp(), PROOF);
    }

    // ------------------------------------------------------------------ setter re-check / revival

    function _grantOp(address op) internal {
        vm.prank(alice);
        ethRegistry.grantRoles(uint256(keccak256("example")), RegistryRolesLib.ROLE_SET_RESOLVER, op);
    }

    function _revokeOp(address op) internal {
        vm.prank(alice);
        ethRegistry.revokeRoles(uint256(keccak256("example")), RegistryRolesLib.ROLE_SET_RESOLVER, op);
    }

    function test_ensv2OverrideDeadAfterSetterLosesRights() public {
        address op = makeAddr("op");
        _grantOp(op);
        vm.prank(op);
        r.setOverrides(_enc(BOB), _one(_text("url"), bytes("op-set")), _exp());
        bytes memory data = abi.encodeCall(ITextResolver.text, (bytes32(0), "url"));
        assertEq(abi.decode(r.resolve(_enc(BOB), data), (string)), "op-set");

        _revokeOp(op);
        // alice's config still covers; op's override no longer applies
        _expectLookup(_enc(BOB), data);
        // and it no longer locks the holder
        _bobSets(_text("url"), bytes("bob"));
        assertEq(uint8(r.getOverride(_node(BOB), _text("url")).origin), uint8(Origin.HOLDER));
    }

    function test_overrideNotRevivedAfterCloserConfigSetThenCleared() public {
        _aliceSets(_text("url"), bytes("https://rescue"));
        vm.startPrank(alice);
        r.setConfig(_enc(BOB), 0, l2Reg, false, IGatewayVerifier(address(0)));
        r.clearConfig(_enc(BOB));
        vm.stopPrank();
        // example.eth's config (unchanged) covers again, but the override must stay retired
        _expectLookup(_enc(BOB), abi.encodeCall(ITextResolver.text, (bytes32(0), "url")));
        (, bool active) = r.activeOverride(_enc(BOB), _text("url"));
        assertFalse(active);
    }

    function test_overrideNotRevivedWhenCloserConfigDies() public {
        // a holder override written under op's pay.example.eth config must not become active
        // under alice's example.eth config once op's config stops being effective
        address op = makeAddr("op");
        _grantOp(op);
        vm.prank(op);
        r.setConfig(_enc("pay.example.eth"), 0, makeAddr("opReg"), true, IGatewayVerifier(address(0)));
        string memory name = "x.pay.example.eth";
        _mockOwner(_node("example.eth"), bob);
        vm.prank(bob);
        r.setOverridesAsHolder(_enc(name), _one(_text("url"), bytes("bob")), _exp(), PROOF);
        (, bool active) = r.activeOverride(_enc(name), _text("url"));
        assertTrue(active);

        _revokeOp(op);
        (bytes32 cn, , , ) = r.findConfig(_enc(name));
        assertEq(cn, _node("example.eth"));
        (, active) = r.activeOverride(_enc(name), _text("url"));
        assertFalse(active);
        _expectLookup(_enc(name), abi.encodeCall(ITextResolver.text, (bytes32(0), "url")));
    }

    function test_overrideWrittenAfterCloserConfigClearedIsActive() public {
        // a closer node's generation bumped BEFORE the write does not retire the override
        vm.startPrank(alice);
        r.setConfig(_enc(BOB), 0, l2Reg, false, IGatewayVerifier(address(0)));
        r.clearConfig(_enc(BOB));
        vm.stopPrank();
        _aliceSets(_text("url"), bytes("https://rescue"));
        bytes memory res = r.resolve(_enc(BOB), abi.encodeCall(ITextResolver.text, (bytes32(0), "url")));
        assertEq(abi.decode(res, (string)), "https://rescue");
    }

    // ------------------------------------------------------------------ activeOverride

    function test_activeOverrideActive() public {
        _aliceSets(_text("url"), bytes("https://rescue"));
        (Override memory o, bool active) = r.activeOverride(_enc(BOB), _text("url"));
        assertTrue(active);
        assertEq(o.value, bytes("https://rescue"));
        assertEq(o.setBy, alice);
    }

    function test_activeOverrideExpired() public {
        _aliceSets(_text("url"), bytes("https://rescue"));
        vm.warp(_exp());
        (Override memory o, bool active) = r.activeOverride(_enc(BOB), _text("url"));
        assertFalse(active);
        assertEq(o.value, bytes("https://rescue"));
    }

    function test_activeOverrideGenerationRetired() public {
        _aliceSets(_text("url"), bytes("https://rescue"));
        vm.prank(alice);
        r.setConfig(_enc("example.eth"), 0, makeAddr("otherReg"), true, IGatewayVerifier(address(0)));
        (, bool active) = r.activeOverride(_enc(BOB), _text("url"));
        assertFalse(active);
    }

    function test_activeOverrideSetterLost() public {
        address op = makeAddr("op");
        _grantOp(op);
        vm.prank(op);
        r.setOverrides(_enc(BOB), _one(_text("url"), bytes("op-set")), _exp());
        (, bool active) = r.activeOverride(_enc(BOB), _text("url"));
        assertTrue(active);
        _revokeOp(op);
        (, active) = r.activeOverride(_enc(BOB), _text("url"));
        assertFalse(active);
    }

    function test_activeOverrideNoneOrUncovered() public view {
        (Override memory o, bool active) = r.activeOverride(_enc(BOB), _text("url"));
        assertFalse(active);
        assertEq(uint8(o.origin), uint8(Origin.NONE));
        (, active) = r.activeOverride(_enc("x.other.eth"), _text("url"));
        assertFalse(active);
    }

    // ------------------------------------------------------------------ holder clear on stale ENSv2

    function test_holderClearLeavesExpiredEnsv2Override() public {
        _aliceSets(_text("url"), bytes("alice"));
        vm.warp(_exp());
        _mockOwner(_node("example.eth"), bob);
        vm.prank(bob);
        r.clearOverridesAsHolder(_enc(BOB), _refs(_text("url")), PROOF);
        Override memory o = r.getOverride(_node(BOB), _text("url"));
        assertEq(uint8(o.origin), uint8(Origin.ENSV2));
        assertEq(o.value, bytes("alice"));
    }

    function test_holderClearLeavesRetiredEnsv2Override() public {
        _aliceSets(_text("url"), bytes("alice"));
        vm.prank(alice);
        r.setConfig(_enc("example.eth"), 0, l2Reg, true, IGatewayVerifier(address(0)));
        _mockOwner(_node("example.eth"), bob);
        vm.prank(bob);
        r.clearOverridesAsHolder(_enc(BOB), _refs(_text("url")), PROOF);
        Override memory o = r.getOverride(_node(BOB), _text("url"));
        assertEq(uint8(o.origin), uint8(Origin.ENSV2));
        assertEq(o.value, bytes("alice"));
    }
}
