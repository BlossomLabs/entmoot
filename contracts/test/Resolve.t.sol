// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IExtendedResolver} from "@ens/contracts/resolvers/profiles/IExtendedResolver.sol";
import {IAddrResolver} from "@ens/contracts/resolvers/profiles/IAddrResolver.sol";
import {IAddressResolver} from "@ens/contracts/resolvers/profiles/IAddressResolver.sol";
import {ITextResolver} from "@ens/contracts/resolvers/profiles/ITextResolver.sol";
import {IContentHashResolver} from "@ens/contracts/resolvers/profiles/IContentHashResolver.sol";
import {IABIResolver} from "@ens/contracts/resolvers/profiles/IABIResolver.sol";
import {IInterfaceResolver} from "@ens/contracts/resolvers/profiles/IInterfaceResolver.sol";
import {IMulticallable} from "@ens/contracts/resolvers/IMulticallable.sol";
import {IERC7996} from "@ens/contracts/utils/IERC7996.sol";
import {ResolverFeatures} from "@ens/contracts/resolvers/ResolverFeatures.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {IGatewayProtocol} from "@unruggable/gateways/IGatewayProtocol.sol";
import {GatewayRequest} from "@unruggable/gateways/GatewayRequest.sol";
import {GatewayFetchTarget} from "@unruggable/gateways/GatewayFetchTarget.sol";
import {UnruggableEnsResolver} from "../src/UnruggableEnsResolver.sol";
import {EnsV2Requests, UnsupportedContentType, L1TimeMismatch, TooDeep} from "../src/EnsV2Requests.sol";
import {
    Kind,
    Query,
    UnsupportedResolverProfile,
    TooManyRecords,
    LookupTimeOutOfRange,
    RecordKind,
    RecordRef,
    OverrideWrite
} from "../src/ResolverTypes.sol";
import {EnsResolverFixture} from "./helpers/EnsResolverFixture.sol";

contract ResolveTest is EnsResolverFixture {
    function setUp() public {
        setUpResolver();
    }

    function _textCall(string memory key) internal pure returns (bytes memory) {
        return abi.encodeCall(ITextResolver.text, (bytes32(0), key));
    }

    function _oneText(string memory key) internal pure returns (Query[] memory qs) {
        qs = new Query[](1);
        qs[0] = Query(Kind.TEXT, 0, key, 0);
    }

    function test_resolveRevertsOffchainLookup() public {
        _config("example.eth", true);
        Lookup memory l = _captureLookup(_enc(BOB), _textCall("url"));
        assertEq(l.sender, address(r));
        assertEq(l.callbackFunction, GatewayFetchTarget.fetchCallback.selector);
        assertEq(l.urls.length, 1);
        assertEq(l.urls[0], "https://default.gw");

        // request = forRecords(tree root, labels below the config, L2 node, [TEXT "url"], L1 now)
        GatewayRequest memory req = EnsV2Requests.forRecords(
            _tree(), hex"03626f62", _node(BOB), _oneText("url"), uint64(block.timestamp)
        );
        assertEq(l.callData, abi.encodeCall(IGatewayProtocol.proveRequest, (CTX, req)));
        GatewayFetchTarget.Session memory ses = abi.decode(l.extraData, (GatewayFetchTarget.Session));
        assertEq(address(ses.verifier), address(verifier));
        assertEq(ses.callback, UnruggableEnsResolver.resolveCallback.selector);
        // carry = abi.encode(data, overridden[1], l1Now)
        assertEq(ses.carry, abi.encode(_textCall("url"), new bytes[](1), uint64(block.timestamp)));
    }

    function test_resolvesEveryProfileEndToEnd() public {
        _config("example.eth", true);
        bytes memory n = _enc(BOB);
        assertEq(abi.decode(_resolve(n, _textCall("url")), (string)), "https://bob");
        assertEq(abi.decode(_resolve(n, abi.encodeCall(IAddrResolver.addr, (bytes32(0)))), (address)), bob);
        assertEq(
            abi.decode(_resolve(n, abi.encodeCall(IAddressResolver.addr, (bytes32(0), 0))), (bytes)),
            hex"76a914deadbeef"
        );
        // EVM coin with nothing set falls back to the default EVM address (here: none set either)
        assertEq(
            abi.decode(_resolve(n, abi.encodeCall(IAddressResolver.addr, (bytes32(0), (1 << 31) | 10))), (bytes)), ""
        );
        assertEq(abi.decode(_resolve(n, abi.encodeCall(IContentHashResolver.contenthash, (bytes32(0)))), (bytes)), CH);
        (uint256 ct, bytes memory abiData) =
            abi.decode(_resolve(n, abi.encodeCall(IABIResolver.ABI, (bytes32(0), 13))), (uint256, bytes));
        assertEq(ct, 4);
        assertEq(abiData, hex"aa");
        assertEq(_resolve(n, abi.encodeCall(IABIResolver.ABI, (bytes32(0), 3))), abi.encode(uint256(0), bytes("")));
        assertEq(abi.decode(_resolve(n, _textCall("none")), (string)), "");

        // multicall in call order
        bytes[] memory calls = new bytes[](2);
        calls[0] = _textCall("url");
        calls[1] = abi.encodeCall(IAddrResolver.addr, (bytes32(0)));
        bytes[] memory out = abi.decode(_resolve(n, abi.encodeCall(IMulticallable.multicall, (calls))), (bytes[]));
        assertEq(out.length, 2);
        assertEq(abi.decode(out[0], (string)), "https://bob");
        assertEq(abi.decode(out[1], (address)), bob);
    }

    function test_missingAndDeeperNamesResolveEmpty() public {
        _config("example.eth", true);
        assertEq(abi.decode(_resolve(_enc("nope.example.eth"), _textCall("url")), (string)), "");
        assertEq(
            abi.decode(_resolve(_enc("x.bob.example.eth"), abi.encodeCall(IAddrResolver.addr, (bytes32(0)))), (address)),
            address(0)
        );
    }

    // ------------------------------------------------------------------ apex

    function test_apexRecordsFromApexResolver() public {
        _config("example.eth", true);
        bytes memory n = _enc("example.eth");
        Lookup memory l = _captureLookup(n, _textCall("k"));
        GatewayRequest memory req =
            EnsV2Requests.forResolverRecords(_apex(), _node("example.eth"), _oneText("k"), uint64(block.timestamp));
        assertEq(l.callData, abi.encodeCall(IGatewayProtocol.proveRequest, (CTX, req)));
        assertEq(abi.decode(_answer(l), (string)), "apex");
        // bob's records are not the apex's
        assertEq(abi.decode(_resolve(n, _textCall("url")), (string)), "");
    }

    function test_noApexResolverMeansNoApexRecords() public {
        vm.prank(alice);
        r.setConfig(_enc("example.eth"), 0, _tree(), address(0), _enc("example.eth"), true, IGatewayVerifier(address(0)));
        // answered without a lookup
        assertEq(abi.decode(r.resolve(_enc("example.eth"), _textCall("k")), (string)), "");
        assertEq(r.resolve(_enc("example.eth"), abi.encodeCall(IAddrResolver.addr, (bytes32(0)))), abi.encode(address(0)));
        // names below still resolve through the tree
        assertEq(abi.decode(_resolve(_enc(BOB), _textCall("url")), (string)), "https://bob");
    }

    // ------------------------------------------------------------------ L2 base name

    /// @dev The same tree served under two L1 names; a base name the tree isn't keyed under finds nothing.
    function test_l2BaseName_rewrite() public {
        registerEth("other", alice);
        _config("example.eth", true);
        _config("other.eth", true);
        assertEq(abi.decode(_resolve(_enc("bob.other.eth"), _textCall("url")), (string)), "https://bob");
        assertEq(abi.decode(_resolve(_enc("other.eth"), _textCall("k")), (string)), "apex");
        assertEq(abi.decode(_resolve(_enc(BOB), _textCall("url")), (string)), "https://bob");

        // the L2 node is namehash(labels below the config . l2BaseName)
        Lookup memory l = _captureLookup(_enc("bob.other.eth"), _textCall("url"));
        GatewayRequest memory req =
            EnsV2Requests.forRecords(_tree(), hex"03626f62", _node(BOB), _oneText("url"), uint64(block.timestamp));
        assertEq(l.callData, abi.encodeCall(IGatewayProtocol.proveRequest, (CTX, req)));

        vm.prank(alice);
        r.setConfig(_enc("other.eth"), 0, _tree(), _apex(), _enc("elsewhere.eth"), true, IGatewayVerifier(address(0)));
        assertEq(abi.decode(_resolve(_enc("bob.other.eth"), _textCall("url")), (string)), "");
        assertEq(abi.decode(_resolve(_enc("other.eth"), _textCall("k")), (string)), "");
    }

    // ------------------------------------------------------------------ lookup time (l1Now) bound

    function test_callbackAcceptsWithinWindow() public {
        _config("example.eth", true);
        Lookup memory l = _captureLookup(_enc(BOB), _textCall("url"));
        vm.warp(block.timestamp + r.MAX_LOOKUP_AGE());
        assertEq(abi.decode(_answer(l), (string)), "https://bob");
    }

    function test_callbackRejectsStaleLookup() public {
        _config("example.eth", true);
        uint64 t = uint64(block.timestamp);
        Lookup memory l = _captureLookup(_enc(BOB), _textCall("url"));
        vm.warp(block.timestamp + r.MAX_LOOKUP_AGE() + 1);
        vm.expectRevert(abi.encodeWithSelector(LookupTimeOutOfRange.selector, t));
        this.answer(l);
    }

    /// @dev An l1Now ahead of the answering node's clock is tolerated up to MAX_CLOCK_SKEW.
    function test_callbackFutureLookup_skewBound() public {
        _config("example.eth", true);
        vm.warp(block.timestamp + 1 days);
        uint64 t = uint64(block.timestamp);
        Lookup memory l = _captureLookup(_enc(BOB), _textCall("url"));
        vm.warp(t - r.MAX_CLOCK_SKEW());
        assertEq(r.MAX_CLOCK_SKEW(), 60);
        assertEq(abi.decode(_answer(l), (string)), "https://bob");
        vm.warp(t - r.MAX_CLOCK_SKEW() - 1);
        vm.expectRevert(abi.encodeWithSelector(LookupTimeOutOfRange.selector, t));
        this.answer(l);
    }

    /// @dev Outputs proven for one time can't be decoded as another (the request echoes its l1Now).
    function test_callbackRejectsCarriedTimeMismatch() public {
        _config("example.eth", true);
        uint64 t = uint64(block.timestamp);
        Lookup memory l = _captureLookup(_enc(BOB), _textCall("url"));
        GatewayFetchTarget.Session memory ses = abi.decode(l.extraData, (GatewayFetchTarget.Session));
        (bytes[] memory values,) = verifier.getStorageValues(CTX, ses.req, "");
        bytes memory carry = abi.encode(_textCall("url"), new bytes[](1), t - 1);
        vm.expectRevert(abi.encodeWithSelector(L1TimeMismatch.selector, t, t - 1));
        r.resolveCallback(values, 0, carry);
    }

    // ------------------------------------------------------------------ depth cap

    /// @dev More than EnsV2Requests.MAX_DEPTH (8) labels below a wildcard config: the request can't be built.
    function test_tooDeepBelowWildcardConfig_reverts() public {
        _config("example.eth", true);
        bytes memory deep = _enc("a.b.c.d.e.f.g.h.i.example.eth");
        vm.expectRevert(abi.encodeWithSelector(TooDeep.selector, 9));
        r.resolve(deep, _textCall("url"));
        vm.expectRevert(abi.encodeWithSelector(TooDeep.selector, 9));
        r.holderRequest(deep);
        // 8 labels are fine
        assertEq(abi.decode(_resolve(_enc("b.c.d.e.f.g.h.i.example.eth"), _textCall("url")), (string)), "");
    }

    // ------------------------------------------------------------------ apex + overrides

    /// @dev The configured name's multicall: overridden answers kept in place, the rest read from the
    ///      apex resolver.
    function test_apexPartlyOverriddenMulticall() public {
        _config("example.eth", true);
        OverrideWrite[] memory ws = new OverrideWrite[](1);
        ws[0] = OverrideWrite(RecordRef(RecordKind.TEXT, 0, "url"), bytes("https://rescue"));
        vm.prank(alice);
        r.setOverrides(_enc("example.eth"), ws, uint64(block.timestamp + 1 days));

        bytes[] memory calls = new bytes[](3);
        calls[0] = _textCall("k");
        calls[1] = _textCall("url");
        calls[2] = abi.encodeCall(IAddrResolver.addr, (bytes32(0)));
        Lookup memory l = _captureLookup(_enc("example.eth"), abi.encodeCall(IMulticallable.multicall, (calls)));
        Query[] memory pending = new Query[](2);
        pending[0] = Query(Kind.TEXT, 0, "k", 0);
        pending[1] = Query(Kind.ADDR, 0, "", 0);
        GatewayRequest memory req =
            EnsV2Requests.forResolverRecords(_apex(), _node("example.eth"), pending, uint64(block.timestamp));
        assertEq(l.callData, abi.encodeCall(IGatewayProtocol.proveRequest, (CTX, req)));
        bytes[] memory out = abi.decode(_answer(l), (bytes[]));
        assertEq(out.length, 3);
        assertEq(abi.decode(out[0], (string)), "apex");
        assertEq(abi.decode(out[1], (string)), "https://rescue");
        assertEq(abi.decode(out[2], (address)), address(0));
    }

    function answer(Lookup memory l) external view returns (bytes memory) {
        return _answer(l);
    }

    // ------------------------------------------------------------------ carried over unchanged

    function test_uncoveredReturnsEmpty() public {
        _config("pay.example.eth", false);
        bytes memory res = r.resolve(_enc("a.pay.example.eth"), _textCall("url"));
        assertEq(res, abi.encode(""));
        res = r.resolve(_enc("other.eth"), abi.encodeCall(IAddrResolver.addr, (bytes32(0))));
        assertEq(res, abi.encode(address(0)));
        res = r.resolve(_enc("other.eth"), abi.encodeCall(IAddressResolver.addr, (bytes32(0), 0)));
        assertEq(res, abi.encode(bytes("")));
        res = r.resolve(_enc("other.eth"), abi.encodeCall(IContentHashResolver.contenthash, (bytes32(0))));
        assertEq(res, abi.encode(bytes("")));
        res = r.resolve(_enc("other.eth"), abi.encodeCall(IABIResolver.ABI, (bytes32(0), 15)));
        assertEq(res, abi.encode(uint256(0), bytes("")));

        bytes[] memory calls = new bytes[](2);
        calls[0] = _textCall("url");
        calls[1] = abi.encodeCall(IAddrResolver.addr, (bytes32(0)));
        res = r.resolve(_enc("other.eth"), abi.encodeCall(IMulticallable.multicall, (calls)));
        bytes[] memory out = abi.decode(res, (bytes[]));
        assertEq(out.length, 2);
        assertEq(out[0], abi.encode(""));
        assertEq(out[1], abi.encode(address(0)));
    }

    function test_unsupportedProfileReverts() public {
        _config("example.eth", true);
        bytes memory data = abi.encodeCall(IInterfaceResolver.interfaceImplementer, (bytes32(0), bytes4(0)));
        vm.expectRevert(
            abi.encodeWithSelector(UnsupportedResolverProfile.selector, IInterfaceResolver.interfaceImplementer.selector)
        );
        r.resolve(_enc(BOB), data);

        // also inside multicall, and for uncovered names
        bytes[] memory calls = new bytes[](1);
        calls[0] = data;
        vm.expectRevert(
            abi.encodeWithSelector(UnsupportedResolverProfile.selector, IInterfaceResolver.interfaceImplementer.selector)
        );
        r.resolve(_enc("other.eth"), abi.encodeCall(IMulticallable.multicall, (calls)));
    }

    function test_abiContentTypeAbove8Reverts() public {
        _config("example.eth", true);
        bytes memory data = abi.encodeCall(IABIResolver.ABI, (bytes32(0), 17));
        vm.expectRevert(abi.encodeWithSelector(UnsupportedContentType.selector, 17));
        r.resolve(_enc(BOB), data);
        // the configured name itself, with or without an apex resolver
        vm.expectRevert(abi.encodeWithSelector(UnsupportedContentType.selector, 17));
        r.resolve(_enc("example.eth"), data);
        vm.prank(alice);
        r.setConfig(_enc("example.eth"), 0, _tree(), address(0), _enc("example.eth"), true, IGatewayVerifier(address(0)));
        vm.expectRevert(abi.encodeWithSelector(UnsupportedContentType.selector, 17));
        r.resolve(_enc("example.eth"), data);
    }

    function test_perNameGatewayUrlsUsed() public {
        _config("example.eth", true);
        string[] memory urls = new string[](2);
        urls[0] = "https://a.gw";
        urls[1] = "https://b.gw";
        vm.prank(alice);
        r.setGatewayURLs(_enc("example.eth"), urls);
        Lookup memory l = _captureLookup(_enc(BOB), _textCall("url"));
        assertEq(l.urls.length, 2);
        assertEq(l.urls[0], urls[0]);
        assertEq(l.urls[1], urls[1]);
    }

    function test_tooManyRecordsReverts() public {
        _config("example.eth", true);
        bytes[] memory calls = new bytes[](33);
        for (uint256 i; i < calls.length; ++i) {
            calls[i] = _textCall("k");
        }
        vm.expectRevert(TooManyRecords.selector);
        r.resolve(_enc(BOB), abi.encodeCall(IMulticallable.multicall, (calls)));
        // addr(bytes32) takes two outputs (coin 60 + default EVM address): 17 of them exceed 32
        calls = new bytes[](17);
        for (uint256 i; i < calls.length; ++i) {
            calls[i] = abi.encodeCall(IAddrResolver.addr, (bytes32(0)));
        }
        vm.expectRevert(TooManyRecords.selector);
        r.resolve(_enc(BOB), abi.encodeCall(IMulticallable.multicall, (calls)));
        // 32 texts are fine
        calls = new bytes[](32);
        for (uint256 i; i < calls.length; ++i) {
            calls[i] = _textCall("url");
        }
        bytes[] memory out =
            abi.decode(_resolve(_enc(BOB), abi.encodeCall(IMulticallable.multicall, (calls))), (bytes[]));
        assertEq(abi.decode(out[31], (string)), "https://bob");
    }

    function test_supportsInterface() public view {
        assertTrue(r.supportsInterface(type(IExtendedResolver).interfaceId));
        assertTrue(r.supportsInterface(0x01ffc9a7));
        assertTrue(r.supportsInterface(type(IERC7996).interfaceId));
        assertFalse(r.supportsInterface(0xffffffff));
    }

    /// @dev ERC-7996 advertised with no features: URv2 calls single profiles directly and splits
    ///      multicalls into single calls.
    function test_supportsNoFeatures() public view {
        assertFalse(IERC7996(address(r)).supportsFeature(ResolverFeatures.RESOLVE_MULTICALL));
        assertFalse(IERC7996(address(r)).supportsFeature(ResolverFeatures.SINGULAR));
        assertFalse(IERC7996(address(r)).supportsFeature(bytes4(0)));
        assertFalse(IERC7996(address(r)).supportsFeature(0xffffffff));
    }

    /// @dev After example.eth changes hands, pay.example.eth follows the new owner's wildcard
    ///      config, not the old owner's exact config.
    function test_resolutionFollowsNewOwnerAfterSale() public {
        address dave = makeAddr("dave");
        address daveTree = makeAddr("daveTree");
        bytes memory data = _textCall("url");
        // alice serves pay.example.eth from the fixture tree, but with base name example.eth: as the
        // configured name it reads the apex resolver's records for example.eth (the L2 node is the base
        // name's), which is all this test needs to tell her config from dave's below.
        _config("pay.example.eth", false);
        Lookup memory l = _captureLookup(_enc("pay.example.eth"), data);
        assertEq(
            l.callData,
            abi.encodeCall(
                IGatewayProtocol.proveRequest,
                (CTX, EnsV2Requests.forResolverRecords(_apex(), _node("example.eth"), _oneText("url"), uint64(block.timestamp)))
            )
        );

        expire(ethRegistry, "example");
        registerEth("example", dave);
        // alice's config is dead: uncovered until dave configures
        assertEq(r.resolve(_enc("pay.example.eth"), data), abi.encode(""));

        vm.prank(dave);
        r.setConfig(_enc("example.eth"), 0, daveTree, address(0), _enc("example.eth"), true, IGatewayVerifier(address(0)));
        l = _captureLookup(_enc("pay.example.eth"), data);
        assertEq(
            l.callData,
            abi.encodeCall(
                IGatewayProtocol.proveRequest,
                (CTX, EnsV2Requests.forRecords(daveTree, hex"03706179", _node("pay.example.eth"), _oneText("url"), uint64(block.timestamp)))
            )
        );
        assertEq(_carry(l), abi.encode(data, new bytes[](1), uint64(block.timestamp)));
    }
}
