// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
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
import {GatewayFetchTarget, OffchainLookup} from "@unruggable/gateways/GatewayFetchTarget.sol";
import {UnruggableDurinResolver} from "../src/UnruggableDurinResolver.sol";
import {
    Chain as ResolverChain,
    Kind,
    Query,
    UnsupportedResolverProfile,
    BaseNodeMismatch,
    TooManyRecords
} from "../src/ResolverTypes.sol";
import {ENSv2Fixture} from "./helpers/ENSv2Fixture.sol";
import {L2Registry} from "@durin/L2Registry.sol";
import {L2RegistryFactory} from "@durin/L2RegistryFactory.sol";
import {DurinRequests} from "../src/DurinRequests.sol";
import {IGatewayProtocol} from "@unruggable/gateways/IGatewayProtocol.sol";
import {GatewayRequest} from "@unruggable/gateways/GatewayRequest.sol";

contract ResolveTest is ENSv2Fixture {
    address alice = makeAddr("alice");
    address l2Reg = makeAddr("l2Reg");
    IGatewayVerifier verifier = IGatewayVerifier(makeAddr("verifier"));
    UnruggableDurinResolver r;

    bytes constant CTX = hex"c0ffee";

    function setUp() public {
        setUpENSv2();
        registerEth("example", alice);
        ResolverChain[] memory cs = new ResolverChain[](1);
        cs[0] = ResolverChain(10, verifier);
        r = new UnruggableDurinResolver(root, cs);
        string[] memory urls = new string[](1);
        urls[0] = "https://default.gw";
        vm.mockCall(address(verifier), abi.encodeCall(IGatewayVerifier.getLatestContext, ()), abi.encode(CTX));
        vm.mockCall(address(verifier), abi.encodeCall(IGatewayVerifier.gatewayURLs, ()), abi.encode(urls));
    }

    function _enc(string memory n) internal pure returns (bytes memory) {
        return NameCoder.encode(n);
    }

    function _node(string memory n) internal pure returns (bytes32) {
        return NameCoder.namehash(NameCoder.encode(n), 0);
    }

    function _config(string memory n, bool wildcard) internal {
        vm.prank(alice);
        r.setConfig(_enc(n), 0, l2Reg, wildcard, IGatewayVerifier(address(0)));
    }

    struct Lookup {
        address sender;
        string[] urls;
        bytes callData;
        bytes4 callbackFunction;
        bytes extraData;
    }

    function _captureLookup(bytes memory name, bytes memory data) internal returns (Lookup memory l) {
        try r.resolve(name, data) returns (bytes memory) {
            revert("expected OffchainLookup");
        } catch (bytes memory err) {
            assertEq(bytes4(err), OffchainLookup.selector);
            bytes memory args = new bytes(err.length - 4);
            for (uint256 i; i < args.length; ++i) {
                args[i] = err[i + 4];
            }
            (l.sender, l.urls, l.callData, l.callbackFunction, l.extraData) =
                abi.decode(args, (address, string[], bytes, bytes4, bytes));
        }
    }

    function _carry(string memory n, uint256 off, bytes memory data, uint256 records)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encode(_enc(n), off, data, new bytes[](records));
    }

    function _values(bytes32 baseNode, bytes memory v) internal pure returns (bytes[] memory vs) {
        vs = new bytes[](2);
        vs[0] = abi.encode(baseNode);
        vs[1] = v;
    }

    function test_resolveRevertsOffchainLookup() public {
        _config("example.eth", true);
        Lookup memory l =
            _captureLookup(_enc("bob.example.eth"), abi.encodeCall(ITextResolver.text, (bytes32(0), "url")));
        assertEq(l.sender, address(r));
        assertEq(l.callbackFunction, GatewayFetchTarget.fetchCallback.selector);
        assertEq(l.urls.length, 1);
        assertEq(l.urls[0], "https://default.gw");

        // request = forRecords(l2Reg, namehash(name), [TEXT "url"]) against the latest context
        Query[] memory qs = new Query[](1);
        qs[0] = Query(Kind.TEXT, 0, "url", 0);
        GatewayRequest memory req = DurinRequests.forRecords(l2Reg, _node("bob.example.eth"), qs);
        assertEq(l.callData, abi.encodeCall(IGatewayProtocol.proveRequest, (CTX, req)));
        // carry = abi.encode(name, configOffset, data, overridden[1])
        GatewayFetchTarget.Session memory ses = abi.decode(l.extraData, (GatewayFetchTarget.Session));
        assertEq(address(ses.verifier), address(verifier));
        assertEq(ses.callback, UnruggableDurinResolver.resolveCallback.selector);
        assertEq(
            ses.carry,
            _carry("bob.example.eth", 4, abi.encodeCall(ITextResolver.text, (bytes32(0), "url")), 1)
        );
    }

    function test_uncoveredReturnsEmpty() public {
        _config("pay.example.eth", false);
        bytes memory res = r.resolve(_enc("a.pay.example.eth"), abi.encodeCall(ITextResolver.text, (bytes32(0), "url")));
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
        calls[0] = abi.encodeCall(ITextResolver.text, (bytes32(0), "url"));
        calls[1] = abi.encodeCall(IAddrResolver.addr, (bytes32(0)));
        res = r.resolve(_enc("other.eth"), abi.encodeCall(IMulticallable.multicall, (calls)));
        bytes[] memory out = abi.decode(res, (bytes[]));
        assertEq(out.length, 2);
        assertEq(out[0], abi.encode(""));
        assertEq(out[1], abi.encode(address(0)));
    }

    function test_callbackEncodesProfiles() public {
        _config("example.eth", true);
        bytes32 base = _node("example.eth");
        string memory n = "bob.example.eth";
        address bob = makeAddr("bob");

        // addr(bytes32): 20 bytes -> address
        bytes memory data = abi.encodeCall(IAddrResolver.addr, (bytes32(0)));
        bytes memory res = r.resolveCallback(_values(base, abi.encodePacked(bob)), 0, _carry(n, 4, data, 1));
        assertEq(abi.decode(res, (address)), bob);

        // addr(bytes32) empty -> address(0)
        res = r.resolveCallback(_values(base, ""), 0, _carry(n, 4, data, 1));
        assertEq(abi.decode(res, (address)), address(0));

        // addr(bytes32,uint256): raw bytes
        data = abi.encodeCall(IAddressResolver.addr, (bytes32(0), 0));
        res = r.resolveCallback(_values(base, hex"76a914deadbeef"), 0, _carry(n, 4, data, 1));
        assertEq(abi.decode(res, (bytes)), hex"76a914deadbeef");

        // text
        data = abi.encodeCall(ITextResolver.text, (bytes32(0), "url"));
        res = r.resolveCallback(_values(base, bytes("https://bob")), 0, _carry(n, 4, data, 1));
        assertEq(abi.decode(res, (string)), "https://bob");

        // contenthash
        data = abi.encodeCall(IContentHashResolver.contenthash, (bytes32(0)));
        res = r.resolveCallback(_values(base, hex"e301017012"), 0, _carry(n, 4, data, 1));
        assertEq(abi.decode(res, (bytes)), hex"e301017012");

        // ABI(node, 1|4|8): outputs for types 1,4,8; first non-empty is 4
        data = abi.encodeCall(IABIResolver.ABI, (bytes32(0), 13));
        bytes[] memory vs = new bytes[](4);
        vs[0] = abi.encode(base);
        vs[1] = "";
        vs[2] = hex"aa";
        vs[3] = hex"bb";
        res = r.resolveCallback(vs, 0, _carry(n, 4, data, 1));
        (uint256 ct, bytes memory abiData) = abi.decode(res, (uint256, bytes));
        assertEq(ct, 4);
        assertEq(abiData, hex"aa");

        // ABI all empty -> (0, "")
        vs[2] = "";
        vs[3] = "";
        res = r.resolveCallback(vs, 0, _carry(n, 4, data, 1));
        assertEq(res, abi.encode(uint256(0), bytes("")));

        // multicall: text + addr in call order
        bytes[] memory calls = new bytes[](2);
        calls[0] = abi.encodeCall(ITextResolver.text, (bytes32(0), "url"));
        calls[1] = abi.encodeCall(IAddrResolver.addr, (bytes32(0)));
        data = abi.encodeCall(IMulticallable.multicall, (calls));
        vs = new bytes[](3);
        vs[0] = abi.encode(base);
        vs[1] = bytes("https://bob");
        vs[2] = abi.encodePacked(bob);
        res = r.resolveCallback(vs, 0, _carry(n, 4, data, 2));
        bytes[] memory out = abi.decode(res, (bytes[]));
        assertEq(out.length, 2);
        assertEq(abi.decode(out[0], (string)), "https://bob");
        assertEq(abi.decode(out[1], (address)), bob);
    }

    function test_callbackAcceptsAncestorBaseNode() public {
        _config("pay.example.eth", true);
        bytes memory data = abi.encodeCall(ITextResolver.text, (bytes32(0), "url"));
        // a.pay.example.eth: config at offset 2; registry baseNode is example.eth (ancestor of config)
        bytes memory res = r.resolveCallback(
            _values(_node("example.eth"), bytes("x")), 0, _carry("a.pay.example.eth", 2, data, 1)
        );
        assertEq(abi.decode(res, (string)), "x");
        // baseNode == config name itself is fine too
        res = r.resolveCallback(
            _values(_node("pay.example.eth"), bytes("y")), 0, _carry("a.pay.example.eth", 2, data, 1)
        );
        assertEq(abi.decode(res, (string)), "y");
    }

    function test_callbackRejectsUnrelatedBaseNode() public {
        _config("example.eth", true);
        bytes memory data = abi.encodeCall(ITextResolver.text, (bytes32(0), "url"));
        bytes32 bad = _node("other.eth");
        vm.expectRevert(abi.encodeWithSelector(BaseNodeMismatch.selector, bad));
        r.resolveCallback(_values(bad, bytes("x")), 0, _carry("bob.example.eth", 4, data, 1));

        // a descendant of the config name (below configOffset) is not accepted
        bad = _node("bob.example.eth");
        vm.expectRevert(abi.encodeWithSelector(BaseNodeMismatch.selector, bad));
        r.resolveCallback(_values(bad, bytes("x")), 0, _carry("bob.example.eth", 4, data, 1));

        // root node is never accepted
        vm.expectRevert(abi.encodeWithSelector(BaseNodeMismatch.selector, bytes32(0)));
        r.resolveCallback(_values(bytes32(0), bytes("x")), 0, _carry("bob.example.eth", 4, data, 1));
    }

    function test_unsupportedProfileReverts() public {
        _config("example.eth", true);
        bytes memory data = abi.encodeCall(IInterfaceResolver.interfaceImplementer, (bytes32(0), bytes4(0)));
        vm.expectRevert(
            abi.encodeWithSelector(UnsupportedResolverProfile.selector, IInterfaceResolver.interfaceImplementer.selector)
        );
        r.resolve(_enc("bob.example.eth"), data);

        // also inside multicall, and for uncovered names
        bytes[] memory calls = new bytes[](1);
        calls[0] = data;
        vm.expectRevert(
            abi.encodeWithSelector(UnsupportedResolverProfile.selector, IInterfaceResolver.interfaceImplementer.selector)
        );
        r.resolve(_enc("other.eth"), abi.encodeCall(IMulticallable.multicall, (calls)));
    }

    function test_perNameGatewayUrlsUsed() public {
        _config("example.eth", true);
        string[] memory urls = new string[](2);
        urls[0] = "https://a.gw";
        urls[1] = "https://b.gw";
        vm.prank(alice);
        r.setGatewayURLs(_enc("example.eth"), urls);
        Lookup memory l =
            _captureLookup(_enc("bob.example.eth"), abi.encodeCall(ITextResolver.text, (bytes32(0), "url")));
        assertEq(l.urls.length, 2);
        assertEq(l.urls[0], urls[0]);
        assertEq(l.urls[1], urls[1]);
    }

    function test_tooManyRecordsReverts() public {
        _config("example.eth", true);
        bytes[] memory calls = new bytes[](33);
        for (uint256 i; i < calls.length; ++i) {
            calls[i] = abi.encodeCall(ITextResolver.text, (bytes32(0), "k"));
        }
        vm.expectRevert(TooManyRecords.selector);
        r.resolve(_enc("bob.example.eth"), abi.encodeCall(IMulticallable.multicall, (calls)));
    }

    function test_supportsInterface() public view {
        assertTrue(r.supportsInterface(type(IExtendedResolver).interfaceId));
        assertTrue(r.supportsInterface(0x01ffc9a7));
        assertTrue(r.supportsInterface(type(IERC7996).interfaceId));
        assertFalse(r.supportsInterface(0xffffffff));
    }

    /// @dev GatewayVM FOLLOW: slot' = keccak(key ++ slot).
    function _follow(uint256 slot, bytes memory key) internal pure returns (uint256) {
        return uint256(keccak256(abi.encodePacked(key, slot)));
    }

    /// @dev Storage word of a short (< 32 bytes) `bytes`/`string`: data left-aligned | len * 2.
    function _short(bytes memory v) internal pure returns (bytes32 w) {
        assembly {
            w := mload(add(v, 32))
        }
        w = (w & ~bytes32(uint256(0xff))) | bytes32(v.length * 2);
    }

    /// @dev Pins the slot constants and key encodings the request program relies on against a real
    ///      Durin L2Registry (program execution itself is proven end-to-end in Task 6).
    function test_durinSlotLayout() public {
        address admin = makeAddr("admin");
        address bob = makeAddr("bob");
        L2RegistryFactory factory = new L2RegistryFactory(address(new L2Registry()));
        vm.startPrank(admin);
        L2Registry reg = L2Registry(factory.deployRegistry("example.eth"));
        bytes32 node = reg.createSubnode(reg.baseNode(), "bob", admin, new bytes[](0));
        reg.clearRecords(node); // version 1, so a wrong version key would read empty
        reg.setText(node, "url", "https://bob");
        reg.setAddr(node, bob);
        reg.setAddr(node, 2147483658, hex"cafe");
        reg.setContenthash(node, hex"e30101");
        reg.setABI(node, 4, hex"aabb");
        reg.transferFrom(admin, bob, uint256(node));
        vm.stopPrank();

        assertEq(vm.load(address(reg), bytes32(DurinRequests.SLOT_BASE_NODE)), _node("example.eth"));
        bytes memory v =
            abi.encode(vm.load(address(reg), bytes32(_follow(DurinRequests.SLOT_RECORD_VERSIONS, abi.encode(node)))));
        assertEq(abi.decode(v, (uint256)), 1);

        uint256 s = _follow(_follow(_follow(DurinRequests.SLOT_TEXTS, v), abi.encode(node)), bytes("url"));
        assertEq(vm.load(address(reg), bytes32(s)), _short(bytes("https://bob")));
        s = _follow(_follow(_follow(DurinRequests.SLOT_ADDRESSES, v), abi.encode(node)), abi.encode(uint256(60)));
        assertEq(vm.load(address(reg), bytes32(s)), _short(abi.encodePacked(bob)));
        s = _follow(_follow(_follow(DurinRequests.SLOT_ADDRESSES, v), abi.encode(node)), abi.encode(uint256(2147483658)));
        assertEq(vm.load(address(reg), bytes32(s)), _short(hex"cafe"));
        s = _follow(_follow(DurinRequests.SLOT_HASHES, v), abi.encode(node));
        assertEq(vm.load(address(reg), bytes32(s)), _short(hex"e30101"));
        s = _follow(_follow(_follow(DurinRequests.SLOT_ABIS, v), abi.encode(node)), abi.encode(uint256(4)));
        assertEq(vm.load(address(reg), bytes32(s)), _short(hex"aabb"));
        s = _follow(DurinRequests.SLOT_OWNERS, abi.encode(node));
        assertEq(vm.load(address(reg), bytes32(s)), bytes32(uint256(uint160(bob))));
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
        address daveReg = makeAddr("daveReg");
        bytes memory data = abi.encodeCall(ITextResolver.text, (bytes32(0), "url"));
        _config("pay.example.eth", false);
        Lookup memory l = _captureLookup(_enc("pay.example.eth"), data);
        Query[] memory qs = new Query[](1);
        qs[0] = Query(Kind.TEXT, 0, "url", 0);
        assertEq(
            l.callData,
            abi.encodeCall(
                IGatewayProtocol.proveRequest, (CTX, DurinRequests.forRecords(l2Reg, _node("pay.example.eth"), qs))
            )
        );

        expire(ethRegistry, "example");
        registerEth("example", dave);
        // alice's config is dead: uncovered until dave configures
        assertEq(r.resolve(_enc("pay.example.eth"), data), abi.encode(""));

        vm.prank(dave);
        r.setConfig(_enc("example.eth"), 0, daveReg, true, IGatewayVerifier(address(0)));
        l = _captureLookup(_enc("pay.example.eth"), data);
        assertEq(
            l.callData,
            abi.encodeCall(
                IGatewayProtocol.proveRequest, (CTX, DurinRequests.forRecords(daveReg, _node("pay.example.eth"), qs))
            )
        );
        GatewayFetchTarget.Session memory ses = abi.decode(l.extraData, (GatewayFetchTarget.Session));
        assertEq(ses.carry, _carry("pay.example.eth", 4, data, 1));
    }
}
