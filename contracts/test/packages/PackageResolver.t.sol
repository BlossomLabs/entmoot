// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {IExtendedResolver} from "@ens/contracts/resolvers/profiles/IExtendedResolver.sol";
import {IAddrResolver} from "@ens/contracts/resolvers/profiles/IAddrResolver.sol";
import {IAddressResolver} from "@ens/contracts/resolvers/profiles/IAddressResolver.sol";
import {ITextResolver} from "@ens/contracts/resolvers/profiles/ITextResolver.sol";
import {IContentHashResolver} from "@ens/contracts/resolvers/profiles/IContentHashResolver.sol";
import {IABIResolver} from "@ens/contracts/resolvers/profiles/IABIResolver.sol";
import {IPubkeyResolver} from "@ens/contracts/resolvers/profiles/IPubkeyResolver.sol";
import {IMulticallable} from "@ens/contracts/resolvers/IMulticallable.sol";
import {IERC7996} from "@ens/contracts/utils/IERC7996.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {IGatewayProtocol} from "@unruggable/gateways/IGatewayProtocol.sol";
import {GatewayRequest} from "@unruggable/gateways/GatewayRequest.sol";
import {GatewayFetcher} from "@unruggable/gateways/GatewayFetcher.sol";
import {GatewayFetchTarget, OffchainLookup} from "@unruggable/gateways/GatewayFetchTarget.sol";
import {GatewayVM, ProofSequence} from "@unruggable/gateways/GatewayVM.sol";
import {IVerifierHooks} from "@unruggable/gateways/IVerifierHooks.sol";
import {Kind, Query, UnsupportedResolverProfile, TooManyRecords} from "../../src/ResolverTypes.sol";
import {PackageRegistry} from "../../src/packages/PackageRegistry.sol";
import {PackageRegistryFactory} from "../../src/packages/PackageRegistryFactory.sol";
import {PackageRepo} from "../../src/packages/PackageRepo.sol";
import {VersionInput} from "../../src/packages/PackageTypes.sol";
import {PackageRequests, Namespace, NameKind} from "../../src/packages/PackageRequests.sol";
import {UnruggablePackageResolver, InvalidNamespace} from "../../src/packages/UnruggablePackageResolver.sol";

contract PackageResolverTest is Test {
    using GatewayFetcher for GatewayRequest;

    IGatewayVerifier verifier = IGatewayVerifier(makeAddr("verifier"));
    address dnpReg = makeAddr("dnpReg");
    address publicReg = makeAddr("publicReg");
    address repo = makeAddr("repo");
    UnruggablePackageResolver r;

    bytes constant CTX = hex"c0ffee";
    bytes constant CH = hex"e3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f";

    function setUp() public {
        Namespace[] memory ns = new Namespace[](2);
        ns[0] = Namespace("dnp", dnpReg);
        ns[1] = Namespace("public", publicReg);
        r = new UnruggablePackageResolver(verifier, ns);
        string[] memory urls = new string[](1);
        urls[0] = "https://default.gw";
        vm.mockCall(address(verifier), abi.encodeCall(IGatewayVerifier.getLatestContext, ()), abi.encode(CTX));
        vm.mockCall(address(verifier), abi.encodeCall(IGatewayVerifier.gatewayURLs, ()), abi.encode(urls));
    }

    // ------------------------------------------------------------------ helpers

    function _enc(string memory n) internal pure returns (bytes memory) {
        return NameCoder.encode(n);
    }

    function _lh(string memory s) internal pure returns (bytes32) {
        return keccak256(bytes(s));
    }

    struct Lookup {
        address sender;
        string[] urls;
        bytes callData;
        bytes4 callbackFunction;
        GatewayFetchTarget.Session ses;
    }

    function _captureLookup(bytes memory name, bytes memory data) internal view returns (Lookup memory l) {
        try r.resolve(name, data) returns (bytes memory) {
            revert("expected OffchainLookup");
        } catch (bytes memory err) {
            require(bytes4(err) == OffchainLookup.selector, "not OffchainLookup");
            bytes memory args = new bytes(err.length - 4);
            for (uint256 i; i < args.length; ++i) {
                args[i] = err[i + 4];
            }
            bytes memory extra;
            (l.sender, l.urls, l.callData, l.callbackFunction, extra) =
                abi.decode(args, (address, string[], bytes, bytes4, bytes));
            l.ses = abi.decode(extra, (GatewayFetchTarget.Session));
        }
    }

    function _ch() internal pure returns (bytes memory) {
        return abi.encodeCall(IContentHashResolver.contenthash, (bytes32(0)));
    }

    function _text(string memory key) internal pure returns (bytes memory) {
        return abi.encodeCall(ITextResolver.text, (bytes32(0), key));
    }

    function _vals4(bytes memory a, bytes memory b, bytes memory c, bytes memory d)
        internal
        pure
        returns (bytes[] memory v)
    {
        v = new bytes[](4);
        (v[0], v[1], v[2], v[3]) = (a, b, c, d);
    }

    function _vals(bytes memory a, bytes memory b, bytes memory c) internal pure returns (bytes[] memory v) {
        v = new bytes[](3);
        (v[0], v[1], v[2]) = (a, b, c);
    }

    function _repoWord() internal view returns (bytes memory) {
        return abi.encode(repo);
    }

    // ------------------------------------------------------------------ parse

    function _assertParse(string memory name, NameKind kind, address registry, bytes32 packageHash, bytes32 labelHash)
        internal
        view
    {
        (NameKind k, address reg, bytes32 p, bytes32 l) = r.parse(_enc(name));
        assertEq(uint8(k), uint8(kind), name);
        assertEq(reg, registry, name);
        assertEq(p, packageHash, name);
        assertEq(l, labelHash, name);
    }

    function test_parse() public view {
        _assertParse("dnp.dappnode.blossomlabs.eth", NameKind.NAMESPACE, dnpReg, 0, 0);
        _assertParse("prysm.dnp.dappnode.blossomlabs.eth", NameKind.PACKAGE, dnpReg, _lh("prysm"), 0);
        _assertParse("v1-0-0.prysm.dnp.dappnode.blossomlabs.eth", NameKind.VERSION, dnpReg, _lh("prysm"), _lh("v1-0-0"));
        _assertParse("v1-0-0.prysm.dnp.dappnode.eth", NameKind.VERSION, dnpReg, _lh("prysm"), _lh("v1-0-0"));
        _assertParse("latest.prysm.dnp.x.eth", NameKind.VERSION, dnpReg, _lh("prysm"), _lh("latest"));
        _assertParse("a.v1-0-0.prysm.dnp.x.eth", NameKind.NONE, address(0), 0, 0);
        _assertParse("foo.eth", NameKind.NONE, address(0), 0, 0);
        _assertParse("eth", NameKind.NONE, address(0), 0, 0);
        _assertParse("", NameKind.NONE, address(0), 0, 0);
        // right-most namespace label wins: "public" here is a package inside "dnp"
        _assertParse("v1.public.dnp.x.eth", NameKind.VERSION, dnpReg, _lh("public"), _lh("v1"));
        _assertParse("public.x.eth", NameKind.NAMESPACE, publicReg, 0, 0);
    }

    function test_registryOf() public view {
        assertEq(r.registryOf(_lh("dnp")), dnpReg);
        assertEq(r.registryOf(_lh("public")), publicReg);
        assertEq(r.registryOf(_lh("other")), address(0));
        assertEq(address(r.verifier()), address(verifier));
    }

    // ------------------------------------------------------------------ no lookup

    function test_noLookupForNone() public view {
        bytes memory name = _enc("foo.eth");
        assertEq(r.resolve(name, _ch()), abi.encode(bytes("")));
        assertEq(r.resolve(name, _text("description")), abi.encode(""));
        assertEq(r.resolve(name, abi.encodeCall(IAddrResolver.addr, (bytes32(0)))), abi.encode(address(0)));
        assertEq(r.resolve(name, abi.encodeCall(IAddressResolver.addr, (bytes32(0), 60))), abi.encode(bytes("")));
        assertEq(r.resolve(name, abi.encodeCall(IABIResolver.ABI, (bytes32(0), 15))), abi.encode(uint256(0), bytes("")));
        // too-deep names are NONE as well
        assertEq(r.resolve(_enc("a.v1-0-0.prysm.dnp.x.eth"), _ch()), abi.encode(bytes("")));
    }

    function test_noLookupWhenNothingToRead() public view {
        // NAMESPACE contenthash, addr anywhere: empty, no OffchainLookup
        assertEq(r.resolve(_enc("dnp.x.eth"), _ch()), abi.encode(bytes("")));
        assertEq(
            r.resolve(_enc("prysm.dnp.x.eth"), abi.encodeCall(IAddrResolver.addr, (bytes32(0)))), abi.encode(address(0))
        );
        bytes[] memory calls = new bytes[](2);
        calls[0] = abi.encodeCall(IAddressResolver.addr, (bytes32(0), 60));
        calls[1] = abi.encodeCall(IABIResolver.ABI, (bytes32(0), 1));
        bytes[] memory res = abi.decode(
            r.resolve(_enc("prysm.dnp.x.eth"), abi.encodeCall(IMulticallable.multicall, (calls))), (bytes[])
        );
        assertEq(res.length, 2);
        assertEq(res[0], abi.encode(bytes("")));
        assertEq(res[1], abi.encode(uint256(0), bytes("")));
    }

    // ------------------------------------------------------------------ VERSION

    /// @dev Hand-built expected request for contenthash on `v1-0-0.prysm`.
    function _expectedVersionRequest() internal view returns (GatewayRequest memory req) {
        req = GatewayFetcher.newRequest(3);
        req.setTarget(dnpReg);
        req.setSlot(6).push(_lh("prysm")).follow().read(); // repoByLabel[prysm]
        req.dup().setOutput(0);
        req.requireNonzero(1);
        req.target(); // switch to the repo
        req.setSlot(2).push(_lh("v1-0-0")).follow().readBytes().setOutput(1); // _contenthashOf[v]
        req.setSlot(3).push(_lh("v1-0-0")).follow().read(); // _tags[v]
        req.setSlot(2).follow().readBytes().setOutput(2); // _contenthashOf[_tags[v]]
    }

    function test_versionLookup_requestShape() public view {
        Lookup memory l = _captureLookup(_enc("v1-0-0.prysm.dnp.dappnode.blossomlabs.eth"), _ch());
        assertEq(l.sender, address(r));
        assertEq(l.callbackFunction, GatewayFetchTarget.fetchCallback.selector);
        assertEq(l.urls.length, 1);
        assertEq(l.urls[0], "https://default.gw");
        assertEq(l.callData, abi.encodeCall(IGatewayProtocol.proveRequest, (CTX, _expectedVersionRequest())));
        assertEq(address(l.ses.verifier), address(verifier));
        assertEq(l.ses.callback, UnruggablePackageResolver.resolveCallback.selector);

        // library builds the same request
        Query[] memory qs = new Query[](1);
        qs[0] = Query(Kind.CONTENTHASH, 0, "", 0);
        GatewayRequest memory lib = PackageRequests.forPackage(dnpReg, _lh("prysm"), _lh("v1-0-0"), true, qs);
        assertEq(lib.ops, _expectedVersionRequest().ops);

        assertEq(r.resolveCallback(_vals(_repoWord(), CH, ""), 0, l.ses.carry), abi.encode(CH));
    }

    function test_tagFallback() public view {
        Lookup memory l = _captureLookup(_enc("stable.prysm.dnp.dappnode.eth"), _ch());
        assertEq(r.resolveCallback(_vals(_repoWord(), "", CH), 0, l.ses.carry), abi.encode(CH));
        // neither: empty
        assertEq(r.resolveCallback(_vals(_repoWord(), "", ""), 0, l.ses.carry), abi.encode(bytes("")));
    }

    function test_unknownPackage() public view {
        Lookup memory l = _captureLookup(_enc("v1-0-0.nope.dnp.x.eth"), _ch());
        bytes[] memory vs = new bytes[](3);
        vs[0] = abi.encode(address(0));
        assertEq(r.resolveCallback(vs, 1, l.ses.carry), abi.encode(bytes("")));

        bytes[] memory calls = new bytes[](3);
        calls[0] = _ch();
        calls[1] = _text("description");
        calls[2] = abi.encodeCall(IAddrResolver.addr, (bytes32(0)));
        l = _captureLookup(_enc("nope.dnp.x.eth"), abi.encodeCall(IMulticallable.multicall, (calls)));
        bytes[] memory res = abi.decode(r.resolveCallback(vs, 1, l.ses.carry), (bytes[]));
        assertEq(res.length, 3);
        assertEq(res[0], abi.encode(bytes("")));
        assertEq(res[1], abi.encode(""));
        assertEq(res[2], abi.encode(address(0)));
    }

    // ------------------------------------------------------------------ PACKAGE

    function test_packageLatestAndText_multicall() public view {
        bytes[] memory calls = new bytes[](3);
        calls[0] = _ch();
        calls[1] = _text("description");
        calls[2] = abi.encodeCall(IAddrResolver.addr, (bytes32(0)));
        bytes memory data = abi.encodeCall(IMulticallable.multicall, (calls));
        Lookup memory l = _captureLookup(_enc("prysm.dnp.dappnode.blossomlabs.eth"), data);

        GatewayRequest memory req = GatewayFetcher.newRequest(3);
        req.setTarget(dnpReg);
        req.setSlot(6).push(_lh("prysm")).follow().read();
        req.dup().setOutput(0);
        req.requireNonzero(1);
        req.target();
        req.setSlot(3).push(_lh("latest")).follow().read(); // _tags[latest]
        req.setSlot(2).follow().readBytes().setOutput(1); // _contenthashOf[_tags[latest]]
        req.setSlot(4).push(_lh("description")).follow().readBytes().setOutput(2); // _texts[keccak(key)]
        assertEq(l.callData, abi.encodeCall(IGatewayProtocol.proveRequest, (CTX, req)));

        bytes[] memory res =
            abi.decode(r.resolveCallback(_vals(_repoWord(), CH, "Prysm client"), 0, l.ses.carry), (bytes[]));
        assertEq(res.length, 3);
        assertEq(res[0], abi.encode(CH));
        assertEq(res[1], abi.encode("Prysm client"));
        assertEq(res[2], abi.encode(address(0)));
    }

    function test_versionMulticall_mixed() public view {
        // version text = 1 output, contenthash = 2 outputs (after the repo output)
        bytes[] memory calls = new bytes[](2);
        calls[0] = _text("notes");
        calls[1] = _ch();
        Lookup memory l =
            _captureLookup(_enc("v1-0-0.prysm.dnp.x.eth"), abi.encodeCall(IMulticallable.multicall, (calls)));
        GatewayRequest memory req = GatewayFetcher.newRequest(4);
        req.setTarget(dnpReg);
        req.setSlot(6).push(_lh("prysm")).follow().read();
        req.dup().setOutput(0);
        req.requireNonzero(1);
        req.target();
        req.setSlot(6).push(_lh("v1-0-0")).follow().push(_lh("notes")).follow().readBytes().setOutput(1);
        req.setSlot(2).push(_lh("v1-0-0")).follow().readBytes().setOutput(2);
        req.setSlot(3).push(_lh("v1-0-0")).follow().read();
        req.setSlot(2).follow().readBytes().setOutput(3);
        assertEq(l.callData, abi.encodeCall(IGatewayProtocol.proveRequest, (CTX, req)));
        bytes[] memory res = abi.decode(r.resolveCallback(_vals4(_repoWord(), "hi", "", CH), 0, l.ses.carry), (bytes[]));
        assertEq(res[0], abi.encode("hi"));
        assertEq(res[1], abi.encode(CH));
    }

    function test_tagTextRequestShape() public view {
        Lookup memory l = _captureLookup(_enc("latest.prysm.dnp.x.eth"), _text("notes"));
        GatewayRequest memory req = GatewayFetcher.newRequest(2);
        req.setTarget(dnpReg);
        req.setSlot(6).push(_lh("prysm")).follow().read();
        req.dup().setOutput(0);
        req.requireNonzero(1);
        req.target();
        req.setSlot(3).push(_lh("latest")).follow().read();
        req.setSlot(6).follow().push(_lh("notes")).follow().readBytes().setOutput(1);
        assertEq(l.callData, abi.encodeCall(IGatewayProtocol.proveRequest, (CTX, req)));
    }

    // ------------------------------------------------------------------ NAMESPACE

    function test_namespaceText() public view {
        Lookup memory l = _captureLookup(_enc("dnp.dappnode.blossomlabs.eth"), _text("agent-context"));
        GatewayRequest memory req = GatewayFetcher.newRequest(1);
        req.setTarget(dnpReg);
        req.setSlot(7).push(_lh("agent-context")).follow().readBytes().setOutput(0);
        assertEq(l.callData, abi.encodeCall(IGatewayProtocol.proveRequest, (CTX, req)));

        Query[] memory qs = new Query[](1);
        qs[0] = Query(Kind.TEXT, 0, "agent-context", 0);
        assertEq(PackageRequests.forNamespace(dnpReg, qs).ops, req.ops);

        bytes[] memory vs = new bytes[](1);
        vs[0] = "Use dappnode packages";
        assertEq(r.resolveCallback(vs, 0, l.ses.carry), abi.encode("Use dappnode packages"));
    }

    // ------------------------------------------------------------------ limits & errors

    function _texts(uint256 n) internal pure returns (bytes memory) {
        bytes[] memory calls = new bytes[](n);
        for (uint256 i; i < n; ++i) {
            calls[i] = _text("k");
        }
        return abi.encodeCall(IMulticallable.multicall, (calls));
    }

    function _chs(uint256 n) internal pure returns (bytes memory) {
        bytes[] memory calls = new bytes[](n);
        for (uint256 i; i < n; ++i) {
            calls[i] = _ch();
        }
        return abi.encodeCall(IMulticallable.multicall, (calls));
    }

    /// @dev At most 32 outputs per request, the repo output included.
    function test_tooManyRecords() public {
        // PACKAGE: repo + 31 texts = 32 ok; repo + 32 = 33 rejected
        _captureLookup(_enc("prysm.dnp.x.eth"), _texts(31));
        vm.expectRevert(TooManyRecords.selector);
        r.resolve(_enc("prysm.dnp.x.eth"), _texts(32));
        // NAMESPACE: no repo output
        _captureLookup(_enc("dnp.x.eth"), _texts(32));
        vm.expectRevert(TooManyRecords.selector);
        r.resolve(_enc("dnp.x.eth"), _texts(33));
        // VERSION: repo + 2 per contenthash; 15 -> 31 ok, 16 -> 33 rejected
        _captureLookup(_enc("v1.prysm.dnp.x.eth"), _chs(15));
        vm.expectRevert(TooManyRecords.selector);
        r.resolve(_enc("v1.prysm.dnp.x.eth"), _chs(16));
        // NONE never looks anything up, so any count is answered
        r.resolve(_enc("foo.eth"), _texts(40));
    }

    function test_unsupportedSelector() public {
        bytes memory data = abi.encodeCall(IPubkeyResolver.pubkey, (bytes32(0)));
        vm.expectRevert(abi.encodeWithSelector(UnsupportedResolverProfile.selector, IPubkeyResolver.pubkey.selector));
        r.resolve(_enc("prysm.dnp.x.eth"), data);
        // also for NONE names
        vm.expectRevert(abi.encodeWithSelector(UnsupportedResolverProfile.selector, IPubkeyResolver.pubkey.selector));
        r.resolve(_enc("foo.eth"), data);
    }

    function test_constructorRejects() public {
        Namespace[] memory ns = new Namespace[](1);
        ns[0] = Namespace("dnp", dnpReg);
        vm.expectRevert(abi.encodeWithSelector(InvalidNamespace.selector, type(uint256).max));
        new UnruggablePackageResolver(IGatewayVerifier(address(0)), ns);

        ns[0] = Namespace("dnp", address(0));
        vm.expectRevert(abi.encodeWithSelector(InvalidNamespace.selector, 0));
        new UnruggablePackageResolver(verifier, ns);

        ns[0] = Namespace("", dnpReg);
        vm.expectRevert(abi.encodeWithSelector(InvalidNamespace.selector, 0));
        new UnruggablePackageResolver(verifier, ns);

        ns = new Namespace[](2);
        ns[0] = Namespace("dnp", dnpReg);
        ns[1] = Namespace("dnp", publicReg);
        vm.expectRevert(abi.encodeWithSelector(InvalidNamespace.selector, 1));
        new UnruggablePackageResolver(verifier, ns);
    }

    function test_interfaces() public view {
        assertTrue(r.supportsInterface(type(IExtendedResolver).interfaceId));
        assertTrue(r.supportsInterface(type(IERC7996).interfaceId));
        assertTrue(r.supportsInterface(0x01ffc9a7));
        assertFalse(r.supportsInterface(0xffffffff));
        assertFalse(r.supportsInterface(type(ITextResolver).interfaceId));
        assertFalse(r.supportsFeature(bytes4(0x12345678)));
    }
}

/// @dev Proof hooks that answer from this chain's live storage (no real proofs): lets the real
///      GatewayVM run a request against real PackageRegistry/PackageRepo state.
contract LocalStorageHooks is IVerifierHooks, Test {
    function verifyAccountState(bytes32, address target, bytes memory) external view returns (bytes32) {
        return target.code.length == 0 ? bytes32(0) : bytes32(uint256(1));
    }

    function verifyStorageValue(bytes32, address target, uint256 slot, bytes memory) external view returns (bytes32) {
        return vm.load(target, bytes32(slot));
    }
}

/// @dev IGatewayVerifier that evaluates requests with GatewayVM over `LocalStorageHooks`.
contract LocalVerifier {
    IVerifierHooks immutable hooks = new LocalStorageHooks();

    function getLatestContext() external pure returns (bytes memory) {
        return "";
    }

    function gatewayURLs() external pure returns (string[] memory urls) {
        urls = new string[](1);
        urls[0] = "https://local.gw";
    }

    function getStorageValues(bytes memory, GatewayRequest memory req, bytes memory)
        external
        view
        returns (bytes[] memory, uint8)
    {
        bytes[] memory proofs = new bytes[](1);
        return GatewayVM.evalRequest(req, ProofSequence(0, 0, proofs, new bytes(4096), hooks));
    }
}

/// @notice End to end on real contracts: resolve -> OffchainLookup -> fetchCallback evaluates the
///         request with the real GatewayVM over live storage -> resolveCallback.
contract PackageResolverLocalTest is Test {
    UnruggablePackageResolver r;
    PackageRegistry reg;
    PackageRepo prysm;
    address admin = address(0xA11CE);
    address adder = address(0xADD);
    address pub = address(0xB0B);
    address dev = address(0xDEF);

    bytes constant CH0 = hex"e30101701220000000000000000000000000000000000000000000000000000000000000000a";
    bytes constant CH1 = hex"e30101701220000000000000000000000000000000000000000000000000000000000000000b";

    function setUp() public {
        reg = new PackageRegistryFactory().deployRegistry("dnp.dappnode.blossomlabs.eth", admin, adder);
        VersionInput[] memory vs = new VersionInput[](2);
        vs[0] = VersionInput("1.0.0", CH0);
        vs[1] = VersionInput("1.1.0", CH1);
        vm.prank(adder);
        prysm = reg.newPackageWithVersions("prysm", dev, pub, 0, vs, "1.1.0");
        vm.prank(pub);
        prysm.setTag("stable", "1.0.0");
        vm.prank(dev);
        prysm.setText("description", "Prysm consensus client");
        vm.startPrank(pub);
        prysm.setVersionText("1.0.0", "notes", "hi");
        prysm.setVersionText("1.0.0", "security", "audited");
        vm.stopPrank();
        vm.prank(admin);
        reg.setText("agent-context", "Use dappnode packages");

        Namespace[] memory ns = new Namespace[](1);
        ns[0] = Namespace("dnp", address(reg));
        r = new UnruggablePackageResolver(IGatewayVerifier(address(new LocalVerifier())), ns);
    }

    function _resolve(string memory name, bytes memory data) internal view returns (bytes memory) {
        try r.resolve(NameCoder.encode(name), data) returns (bytes memory res) {
            return res;
        } catch (bytes memory err) {
            require(bytes4(err) == OffchainLookup.selector, "not OffchainLookup");
            bytes memory args = new bytes(err.length - 4);
            for (uint256 i; i < args.length; ++i) {
                args[i] = err[i + 4];
            }
            (,,,, bytes memory extra) = abi.decode(args, (address, string[], bytes, bytes4, bytes));
            (bool ok, bytes memory ret) =
                address(r).staticcall(abi.encodeCall(GatewayFetchTarget.fetchCallback, ("", extra)));
            require(ok, "fetchCallback reverted");
            return abi.decode(ret, (bytes));
        }
    }

    function _ch() internal pure returns (bytes memory) {
        return abi.encodeCall(IContentHashResolver.contenthash, (bytes32(0)));
    }

    function _text(string memory key) internal pure returns (bytes memory) {
        return abi.encodeCall(ITextResolver.text, (bytes32(0), key));
    }

    function test_e2e_versionAndTags() public view {
        string memory p = ".prysm.dnp.dappnode.blossomlabs.eth";
        assertEq(_resolve(string.concat("v1-0-0", p), _ch()), abi.encode(CH0));
        assertEq(_resolve(string.concat("v1-1-0", p), _ch()), abi.encode(CH1));
        assertEq(_resolve(string.concat("latest", p), _ch()), abi.encode(CH1));
        assertEq(_resolve(string.concat("stable", p), _ch()), abi.encode(CH0));
        assertEq(_resolve(string.concat("v9-9-9", p), _ch()), abi.encode(bytes("")));
        assertEq(_resolve(string.concat("nightly", p), _ch()), abi.encode(bytes("")));
    }

    function test_e2e_packageAndNamespace() public view {
        bytes[] memory calls = new bytes[](3);
        calls[0] = _ch();
        calls[1] = _text("description");
        calls[2] = _text("missing");
        bytes[] memory res = abi.decode(
            _resolve("prysm.dnp.dappnode.blossomlabs.eth", abi.encodeCall(IMulticallable.multicall, (calls))), (bytes[])
        );
        assertEq(res[0], abi.encode(CH1));
        assertEq(res[1], abi.encode("Prysm consensus client"));
        assertEq(res[2], abi.encode(""));
        assertEq(_resolve("dnp.dappnode.blossomlabs.eth", _text("agent-context")), abi.encode("Use dappnode packages"));
        assertEq(_resolve("dnp.dappnode.blossomlabs.eth", _text("missing")), abi.encode(""));
    }

    function test_e2e_unknownPackage() public view {
        assertEq(_resolve("v1-0-0.geth.dnp.dappnode.blossomlabs.eth", _ch()), abi.encode(bytes("")));
        assertEq(_resolve("geth.dnp.dappnode.blossomlabs.eth", _text("description")), abi.encode(""));
    }

    function test_text_version() public view {
        string memory p = ".prysm.dnp.dappnode.blossomlabs.eth";
        assertEq(_resolve(string.concat("v1-0-0", p), _text("notes")), abi.encode("hi"));
        assertEq(_resolve(string.concat("v1-0-0", p), _text("security")), abi.encode("audited"));
        assertEq(_resolve(string.concat("v1-1-0", p), _text("notes")), abi.encode(""));
    }

    function test_text_tag() public {
        string memory p = ".prysm.dnp.dappnode.blossomlabs.eth";
        assertEq(_resolve(string.concat("stable", p), _text("notes")), abi.encode("hi"));
        assertEq(_resolve(string.concat("latest", p), _text("notes")), abi.encode(""));
        vm.prank(pub);
        prysm.setTag("latest", "1.0.0");
        assertEq(_resolve(string.concat("latest", p), _text("notes")), abi.encode("hi"));
    }

    function test_text_unknownLabel() public view {
        string memory p = ".prysm.dnp.dappnode.blossomlabs.eth";
        assertEq(_resolve(string.concat("v9-9-9", p), _text("notes")), abi.encode(""));
        assertEq(_resolve(string.concat("nope", p), _text("notes")), abi.encode(""));
        assertEq(_resolve("v1-0-0.geth.dnp.dappnode.blossomlabs.eth", _text("notes")), abi.encode(""));
    }

    function test_text_version_multicall() public view {
        bytes[] memory calls = new bytes[](3);
        calls[0] = _ch();
        calls[1] = _text("notes");
        calls[2] = _text("security");
        bytes[] memory res = abi.decode(
            _resolve("v1-0-0.prysm.dnp.dappnode.blossomlabs.eth", abi.encodeCall(IMulticallable.multicall, (calls))),
            (bytes[])
        );
        assertEq(res[0], abi.encode(CH0));
        assertEq(res[1], abi.encode("hi"));
        assertEq(res[2], abi.encode("audited"));
    }
}
