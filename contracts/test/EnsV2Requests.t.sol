// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {IContractNamer} from "@ensv2/reverse-registrar/interfaces/IContractNamer.sol";
import {LabelStore} from "@ensv2/utils/LabelStore.sol";
import {LibLabel} from "@ensv2/utils/LibLabel.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {PermissionedResolverLib} from "@ensv2/resolver/libraries/PermissionedResolverLib.sol";
import {LibRegistry} from "@ensv2/universalResolver/libraries/LibRegistry.sol";
import {GatewayRequest} from "@unruggable/gateways/GatewayRequest.sol";
import {GatewayVM, ProofSequence} from "@unruggable/gateways/GatewayVM.sol";
import {IVerifierHooks} from "@unruggable/gateways/IVerifierHooks.sol";
import {Kind, Query} from "../src/ResolverTypes.sol";
import {
    EnsV2Requests,
    TooDeep,
    InvalidLabels,
    InvalidOutputs,
    L1TimeMismatch,
    UnsupportedContentType
} from "../src/EnsV2Requests.sol";
import {EnsV2Layout} from "../src/l2/EnsV2Layout.sol";
import {FixedPermissionedResolver} from "../src/l2/FixedPermissionedResolver.sol";
import {L2NamesFactory} from "../src/l2/L2NamesFactory.sol";
import {PackageController, VersionInput} from "../src/l2/PackageController.sol";
import {NamesController} from "../src/l2/NamesController.sol";

/// @dev Proof hooks answering from this chain's live storage (no real proofs), so the real GatewayVM
///      runs a request against real ENSv2 registries and resolvers.
contract EnsV2LocalHooks is IVerifierHooks, Test {
    function verifyAccountState(bytes32, address target, bytes memory) external view returns (bytes32) {
        return target.code.length == 0 ? bytes32(0) : bytes32(uint256(1));
    }

    function verifyStorageValue(bytes32, address target, uint256 slot, bytes memory) external view returns (bytes32) {
        return vm.load(target, bytes32(slot));
    }
}

/// @notice `EnsV2Requests` evaluated by the real GatewayVM over a tree built from the Task 1–4 contracts,
///         checked against ENSv2's own walk (`LibRegistry`) and direct resolver calls on the same chain.
///
/// Tree (labels relative to the configured name; L2 records keyed under `BASE`):
///   dnp   reserved in root -> PackageController registry, namespace resolver
///         prysm (v1-0-0, v1-1-0, tag latest), geth (no versions)
///   app   reserved in root -> NamesController registry, apex resolver
///         alice (connected), bob (emancipated)
///   inh   reserved in root -> s1, resolver x
///         a (s1, no resolver) -> s2;  b (s2, no resolver) -> s3;  c (s3) resolver z
///         old (s1, resolver y, unregistered: x serves it, as in ENSv2)
///         ex1 (s1, resolver y, expires T0 + 1500) -> sx;  q (sx, resolver z, expires T0 + 500)
///   gone  root, resolver x, subregistry sg (sg: a -> resolver z), then unregistered
///   exp   root, resolver x, subregistry se (se: y, no resolver), expires at T0 + 1000
contract EnsV2RequestsTest is Test {
    string constant BASE = "test.eth";
    bytes constant CH1 = hex"e3010170122029f2d17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f";
    bytes constant CH2 = hex"e30101701220aaaad17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f";
    bytes constant CH3 = hex"e40101fa011b200000000000000000000000000000000000000000000000000000000000000003";
    uint64 constant MAX = type(uint64).max;
    uint256 constant COIN_DEFAULT = 1 << 31;
    uint256 constant COIN_OP = (1 << 31) | 10;
    uint256 constant ROOT_ROLES = RegistryRolesLib.ROLE_REGISTRAR | RegistryRolesLib.ROLE_UNREGISTER
        | RegistryRolesLib.ROLE_RENEW | RegistryRolesLib.ROLE_SET_RESOLVER | RegistryRolesLib.ROLE_SET_SUBREGISTRY
        | RegistryRolesLib.ROLE_REGISTER_RESERVED;
    uint256 constant RECORD_ROLES = PermissionedResolverLib.ROLE_SET_ADDR | PermissionedResolverLib.ROLE_SET_TEXT
        | PermissionedResolverLib.ROLE_SET_CONTENTHASH | PermissionedResolverLib.ROLE_SET_ABI
        | PermissionedResolverLib.ROLE_CLEAR;

    EnsV2LocalHooks hooks;
    L2NamesFactory factory;
    PermissionedRegistry root;
    PackageController pc;
    NamesController nc;
    PermissionedRegistry s1;
    PermissionedRegistry s2;
    PermissionedRegistry s3;
    PermissionedRegistry sg;
    PermissionedRegistry se;
    PermissionedRegistry sx;
    FixedPermissionedResolver x;
    FixedPermissionedResolver y;
    FixedPermissionedResolver z;
    uint64 expAt;
    uint64 t0;

    address nsAdmin = makeAddr("nsAdmin");
    address pkgAdmin = makeAddr("pkgAdmin");
    address appAdmin = makeAddr("appAdmin");
    address apexAdmin = makeAddr("apexAdmin");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");

    function setUp() public {
        hooks = new EnsV2LocalHooks();
        LabelStore labelStore = new LabelStore(IContractNamer(makeAddr("namer")));
        factory = new L2NamesFactory(labelStore, address(new FixedPermissionedResolver(makeAddr("namer"))));
        root = factory.newRegistry(address(this), ROOT_ROLES);
        x = factory.newResolver(address(this), RECORD_ROLES, new bytes[](0));
        y = factory.newResolver(address(this), RECORD_ROLES, new bytes[](0));
        z = factory.newResolver(address(this), RECORD_ROLES, new bytes[](0));

        // dnp: PackageController tree
        pc = new PackageController(factory, NameCoder.encode(string.concat("dnp.", BASE)), _arr(nsAdmin));
        root.register("dnp", address(0), IRegistry(address(pc.registry())), address(pc.namespaceResolver()), 0, MAX);
        vm.startPrank(nsAdmin);
        pc.setNamespaceText("k", "dnp-k");
        pc.createPackage("prysm", pkgAdmin, new address[](0));
        pc.createPackage("geth", pkgAdmin, new address[](0));
        vm.stopPrank();
        VersionInput[] memory vs = new VersionInput[](2);
        vs[0] = VersionInput("1.0.0", CH1);
        vs[1] = VersionInput("1.1.0", CH2);
        vm.startPrank(pkgAdmin);
        pc.publishBatch("prysm", vs);
        pc.setTag("prysm", "latest", "1.1.0");
        pc.setText("prysm", "k", "prysm-k");
        vm.stopPrank();

        // app: NamesController tree
        nc = new NamesController(factory, NameCoder.encode(string.concat("app.", BASE)), _arr(appAdmin), apexAdmin);
        root.register("app", address(0), IRegistry(address(nc.registry())), address(nc.apexResolver()), 0, MAX);
        bytes32 aliceNode = _node("alice.app");
        bytes[] memory setters = new bytes[](7);
        setters[0] = abi.encodeWithSignature("setAddr(bytes32,address)", aliceNode, alice);
        setters[1] =
            abi.encodeWithSignature("setAddr(bytes32,uint256,bytes)", aliceNode, COIN_DEFAULT, abi.encodePacked(carol));
        setters[2] = abi.encodeWithSignature("setAddr(bytes32,uint256,bytes)", aliceNode, uint256(0), hex"0014deadbeef");
        setters[3] = abi.encodeCall(FixedPermissionedResolver.setText, (aliceNode, "k", "alice-k"));
        setters[4] = abi.encodeCall(FixedPermissionedResolver.setContenthash, (aliceNode, CH3));
        setters[5] = abi.encodeCall(FixedPermissionedResolver.setABI, (aliceNode, 4, hex"aabbcc"));
        setters[6] = abi.encodeCall(FixedPermissionedResolver.setABI, (aliceNode, 8, hex"dd"));
        vm.startPrank(appAdmin);
        nc.issue("alice", alice, setters, false);
        bytes[] memory bobSetters = new bytes[](1);
        bobSetters[0] = abi.encodeCall(FixedPermissionedResolver.setText, (_node("bob.app"), "k", "bob-k"));
        nc.issue("bob", bob, bobSetters, true);
        bytes[] memory apexSetters = new bytes[](1);
        apexSetters[0] = abi.encodeCall(FixedPermissionedResolver.setText, (_node("app"), "k", "apex-k"));
        nc.setApexRecords(apexSetters);
        vm.stopPrank();

        // inh: inherited resolver x down a 4-level chain ending in its own resolver z
        s1 = factory.newRegistry(address(this), ROOT_ROLES);
        s2 = factory.newRegistry(address(this), ROOT_ROLES);
        s3 = factory.newRegistry(address(this), ROOT_ROLES);
        root.register("inh", address(0), IRegistry(address(s1)), address(x), 0, MAX);
        s1.register("a", address(0), IRegistry(address(s2)), address(0), 0, MAX);
        s2.register("b", address(0), IRegistry(address(s3)), address(0), 0, MAX);
        s3.register("c", address(0), IRegistry(address(0)), address(z), 0, MAX);
        x.setText(_node("inh"), "k", "inh-k");
        x.setText(_node("a.inh"), "k", "inherited");
        x.setAddr(_node("a.inh"), carol);
        x.setText(_node("c.b.a.inh"), "k", "shadowed"); // c has its own resolver: never served
        z.setText(_node("c.b.a.inh"), "k", "deep");
        z.setContenthash(_node("c.b.a.inh"), CH1);
        // old: unregistered entry below a resolver-bearing ancestor (x serves it, as in ENSv2)
        s1.register("old", address(0), IRegistry(address(0)), address(y), 0, MAX);
        y.setText(_node("old.inh"), "k", "old-y");
        x.setText(_node("old.inh"), "k", "old-x");
        s1.unregister(LibLabel.id("old"));

        // ex1/q: expiring entries below a resolver-bearing ancestor, the deeper one expiring first
        t0 = uint64(block.timestamp);
        sx = factory.newRegistry(address(this), ROOT_ROLES);
        s1.register("ex1", address(0), IRegistry(address(sx)), address(y), 0, t0 + 1500);
        sx.register("q", address(0), IRegistry(address(0)), address(z), 0, t0 + 500);
        x.setText(_node("ex1.inh"), "k", "ex1-x");
        y.setText(_node("ex1.inh"), "k", "ex1-y");
        x.setText(_node("q.ex1.inh"), "k", "q-x");
        y.setText(_node("q.ex1.inh"), "k", "q-y");
        z.setText(_node("q.ex1.inh"), "k", "q-z");

        // gone: registered then unregistered (resolver and subregistry stay in storage)
        sg = factory.newRegistry(address(this), ROOT_ROLES);
        root.register("gone", address(0), IRegistry(address(sg)), address(x), 0, MAX);
        sg.register("a", address(0), IRegistry(address(0)), address(z), 0, MAX);
        x.setText(_node("gone"), "k", "gone-k");
        z.setText(_node("a.gone"), "k", "gone-a");
        root.unregister(LibLabel.id("gone"));

        // exp: finite expiry
        se = factory.newRegistry(address(this), ROOT_ROLES);
        expAt = uint64(block.timestamp + 1000);
        root.register("exp", address(0), IRegistry(address(se)), address(x), 0, expAt);
        se.register("y", address(0), IRegistry(address(0)), address(0), 0, MAX);
        x.setText(_node("exp"), "k", "exp-k");
        x.setText(_node("y.exp"), "k", "exp-y");
    }

    // ------------------------------------------------------------------ helpers

    function _arr(address a) internal pure returns (address[] memory r) {
        r = new address[](1);
        r[0] = a;
    }

    function _node(string memory rel) internal pure returns (bytes32) {
        return NameCoder.namehash(NameCoder.encode(string.concat(rel, ".", BASE)), 0);
    }

    function _eval(GatewayRequest memory req) internal view returns (bytes[] memory values) {
        uint8 exitCode;
        (values, exitCode) = GatewayVM.evalRequest(req, ProofSequence(0, 0, new bytes[](1), new bytes(4096), hooks));
        assertEq(exitCode, 0, "exit code");
    }

    function _q(Kind k) internal pure returns (Query memory) {
        return Query(k, 0, "", 0);
    }

    function _text(string memory key) internal pure returns (Query memory) {
        return Query(Kind.TEXT, 0, key, 0);
    }

    function _one(Query memory q) internal pure returns (Query[] memory qs) {
        qs = new Query[](1);
        qs[0] = q;
    }

    function _all() internal pure returns (Query[] memory qs) {
        qs = new Query[](8);
        qs[0] = _q(Kind.ADDR);
        qs[1] = Query(Kind.ADDR_COIN, COIN_OP, "", 0); // EVM coin: default-address fallback
        qs[2] = Query(Kind.ADDR_COIN, 0, "", 0); // non-EVM: no fallback
        qs[3] = Query(Kind.ADDR_COIN, COIN_DEFAULT, "", 0);
        qs[4] = _text("k");
        qs[5] = _q(Kind.CONTENTHASH);
        qs[6] = Query(Kind.ABI, 0, "", 13);
        qs[7] = Query(Kind.ABI, 0, "", 3);
    }

    function _records(string memory rel, Query[] memory qs, uint64 l1Now) internal view returns (bytes[] memory) {
        return _recordsRaw(NameCoder.encode(rel), _node(rel), qs, l1Now);
    }

    function _recordsRaw(bytes memory labels, bytes32 node, Query[] memory qs, uint64 l1Now)
        internal
        view
        returns (bytes[] memory)
    {
        GatewayRequest memory req = EnsV2Requests.forRecords(address(root), labels, node, qs, l1Now);
        return EnsV2Requests.decodeRecords(_eval(req), qs, l1Now);
    }

    function _records(string memory rel, Query[] memory qs) internal view returns (bytes[] memory) {
        return _records(rel, qs, uint64(block.timestamp));
    }

    function _textOf(string memory rel) internal view returns (string memory) {
        return string(_records(rel, _one(_text("k")))[0]);
    }

    function _holder(string memory rel, uint64 l1Now) internal view returns (address) {
        GatewayRequest memory req = EnsV2Requests.forHolder(address(root), NameCoder.encode(rel), l1Now);
        return EnsV2Requests.decodeHolder(_eval(req), l1Now);
    }

    function _holder(string memory rel) internal view returns (address) {
        return _holder(rel, uint64(block.timestamp));
    }

    /// @dev ENSv2's answer on this chain: LibRegistry's walk, then the resolver called directly.
    function _reference(string memory rel, Query[] memory qs) internal view returns (bytes[] memory) {
        return _referenceRaw(NameCoder.encode(rel), _node(rel), qs);
    }

    /// @dev `name` is DNS-encoded with its terminator; `node` the L2 namehash the records are keyed under.
    function _referenceRaw(bytes memory name, bytes32 node, Query[] memory qs)
        internal
        view
        returns (bytes[] memory out)
    {
        (, address res,,) = LibRegistry.findResolver(IRegistry(address(root)), name, 0);
        out = new bytes[](qs.length);
        for (uint256 i; i < qs.length; ++i) {
            Query memory q = qs[i];
            if (res == address(0)) {
                out[i] = q.kind == Kind.ABI ? abi.encode(uint256(0), bytes("")) : bytes("");
                continue;
            }
            FixedPermissionedResolver r = FixedPermissionedResolver(res);
            if (q.kind == Kind.ADDR) {
                out[i] = r.addr(node, 60);
            } else if (q.kind == Kind.ADDR_COIN) {
                out[i] = r.addr(node, q.coinType);
            } else if (q.kind == Kind.TEXT) {
                out[i] = bytes(r.text(node, q.key));
            } else if (q.kind == Kind.CONTENTHASH) {
                out[i] = r.contenthash(node);
            } else {
                (uint256 ct, bytes memory v) = r.ABI(node, q.contentType);
                out[i] = abi.encode(ct, v);
            }
        }
    }

    function _assertSame(bytes[] memory a, bytes[] memory b, string memory what) internal pure {
        assertEq(a.length, b.length, what);
        for (uint256 i; i < a.length; ++i) {
            assertEq(a[i], b[i], what);
        }
    }

    // ------------------------------------------------------------------ records

    function test_ownResolver_reservedVersionLongContenthash() public view {
        // versions are RESERVED entries (owner 0, no token): their resolver is still followed
        bytes[] memory r = _records("v1-0-0.prysm.dnp", _one(_q(Kind.CONTENTHASH)));
        assertEq(r[0], CH1);
        assertEq(CH1.length, 38); // long `bytes` (> 31): multi-slot storage encoding
        assertEq(_records("v1-1-0.prysm.dnp", _one(_q(Kind.CONTENTHASH)))[0], CH2);
        assertEq(_records("latest.prysm.dnp", _one(_q(Kind.CONTENTHASH)))[0], CH2);
        assertEq(_textOf("latest.prysm.dnp"), "");
        assertEq(string(_records("latest.prysm.dnp", _one(_text("version")))[0]), "1.1.0");
        assertEq(_records("prysm.dnp", _one(_q(Kind.CONTENTHASH)))[0], CH2);
        assertEq(_textOf("prysm.dnp"), "prysm-k");
        assertEq(_textOf("dnp"), "dnp-k");
        assertEq(_textOf("app"), "apex-k");
        assertEq(_textOf("alice.app"), "alice-k");
        assertEq(_textOf("bob.app"), "bob-k");
    }

    function test_inheritedResolver() public view {
        // a.inh has no resolver of its own: inh's resolver x serves it
        assertEq(_textOf("a.inh"), "inherited");
        assertEq(_records("a.inh", _one(_q(Kind.ADDR)))[0], abi.encodePacked(carol));
        assertEq(_textOf("inh"), "inh-k");
        // b.a.inh: inherited x, which has no record for it
        assertEq(_textOf("b.a.inh"), "");
    }

    function test_deepSubregistries() public view {
        // four registries deep; c's own resolver z shadows the inherited x
        assertEq(_textOf("c.b.a.inh"), "deep");
        assertEq(_records("c.b.a.inh", _one(_q(Kind.CONTENTHASH)))[0], CH1);
        // below c (no subregistry): z is inherited
        assertEq(_textOf("d.c.b.a.inh"), "");
    }

    function test_missingLabel_empty() public view {
        assertEq(_textOf("nope"), "");
        assertEq(_textOf("nope.inh"), "");
        assertEq(_textOf("nope.prysm.dnp"), "");
        assertEq(_records("nope.dnp", _one(_q(Kind.CONTENTHASH)))[0], "");
        assertEq(_textOf("nope.nope.nope"), "");
        _assertSame(_records("nope.app", _all()), _reference("nope.app", _all()), "nope.app");
    }

    function test_unregistered_empty() public view {
        // resolver and subregistry stay in storage after unregister; the expiry makes them absent
        address stored = address(uint160(uint256(_entryWord(root, "gone", 1)) >> 64));
        assertEq(stored, address(x));
        assertEq(_textOf("gone"), "");
        assertEq(_textOf("a.gone"), "");
        assertEq(root.getResolver("gone"), address(0));
    }

    function test_reregistered_newRecords() public {
        root.register("gone", address(0), IRegistry(address(0)), address(y), 0, MAX);
        y.setText(_node("gone"), "k", "gone-new");
        assertEq(_textOf("gone"), "gone-new");
        // the old subregistry is gone with the re-registration
        assertEq(_textOf("a.gone"), "");
        _assertSame(_records("a.gone", _all()), _reference("a.gone", _all()), "a.gone");
    }

    function test_expiry_usesL1Time() public view {
        assertEq(string(_records("exp", _one(_text("k")), expAt - 1)[0]), "exp-k");
        assertEq(string(_records("y.exp", _one(_text("k")), expAt - 1)[0]), "exp-y");
        assertEq(_records("exp", _one(_text("k")), expAt)[0], "");
        assertEq(_records("y.exp", _one(_text("k")), expAt + 1)[0], "");
        // ABI result is (0, "") when absent
        assertEq(_records("exp", _one(Query(Kind.ABI, 0, "", 15)), expAt)[0], abi.encode(uint256(0), bytes("")));
    }

    function test_expiry_matchesEnsV2AfterWarp() public {
        vm.warp(expAt);
        _assertSame(_records("exp", _all()), _reference("exp", _all()), "exp");
        _assertSame(_records("y.exp", _all()), _reference("y.exp", _all()), "y.exp");
    }

    /// @dev An unregistered entry below a resolver-bearing ancestor: the walk stops there, so the
    ///      ancestor's resolver serves the name, exactly as in ENSv2 (never the stale entry's records).
    function test_unregisteredBelowResolvedAncestor_fallsBackLikeEnsV2() public view {
        assertEq(_textOf("old.inh"), "old-x");
        _assertSame(_records("old.inh", _all()), _reference("old.inh", _all()), "old.inh");
    }

    /// @dev Expiring entries at depth 2 and 3: each expiry moves the answer to the next resolver up.
    function test_expiringDeepEntries_fallBackLikeEnsV2() public {
        assertEq(_textOf("q.ex1.inh"), "q-z");
        assertEq(_textOf("ex1.inh"), "ex1-y");
        // q expired (L1 time only; L2 state unchanged): y, inherited from ex1
        assertEq(string(_records("q.ex1.inh", _one(_text("k")), t0 + 500)[0]), "q-y");
        assertEq(string(_records("q.ex1.inh", _one(_text("k")), t0 + 499)[0]), "q-z");
        // ex1 expired too: x, inherited from inh
        assertEq(string(_records("q.ex1.inh", _one(_text("k")), t0 + 1500)[0]), "q-x");
        assertEq(string(_records("ex1.inh", _one(_text("k")), t0 + 1500)[0]), "ex1-x");
        uint64[3] memory ts = [t0 + 500, t0 + 1499, t0 + 1500];
        for (uint256 i; i < ts.length; ++i) {
            vm.warp(ts[i]);
            _assertSame(_records("q.ex1.inh", _all()), _reference("q.ex1.inh", _all()), "q.ex1.inh");
            _assertSame(_records("ex1.inh", _all()), _reference("ex1.inh", _all()), "ex1.inh");
        }
    }

    function test_multicall_allProfiles() public view {
        bytes[] memory r = _records("alice.app", _all());
        assertEq(r[0], abi.encodePacked(alice));
        assertEq(r[1], abi.encodePacked(carol)); // OP coin unset: default EVM address
        assertEq(r[2], hex"0014deadbeef");
        assertEq(r[3], abi.encodePacked(carol));
        assertEq(string(r[4]), "alice-k");
        assertEq(r[5], CH3);
        assertEq(r[6], abi.encode(uint256(4), hex"aabbcc")); // 1|4|8: first non-empty is 4
        assertEq(r[7], abi.encode(uint256(0), bytes(""))); // 1|2: none set
        _assertSame(r, _reference("alice.app", _all()), "alice");
    }

    function test_labelsWithOrWithoutTerminator() public view {
        bytes memory full = NameCoder.encode("c.b.a.inh");
        bytes memory bare = new bytes(full.length - 1);
        for (uint256 i; i < bare.length; ++i) {
            bare[i] = full[i];
        }
        Query[] memory qs = _one(_text("k"));
        uint64 now_ = uint64(block.timestamp);
        GatewayRequest memory a = EnsV2Requests.forRecords(address(root), full, _node("c.b.a.inh"), qs, now_);
        GatewayRequest memory b = EnsV2Requests.forRecords(address(root), bare, _node("c.b.a.inh"), qs, now_);
        assertEq(a.ops, b.ops);
        assertEq(string(EnsV2Requests.decodeRecords(_eval(b), qs, uint64(block.timestamp))[0]), "deep");
    }

    function test_invalidLabels_revert() public {
        vm.expectRevert(InvalidLabels.selector);
        this.records(hex"04616263", bytes32(0)); // label shorter than its length
        vm.expectRevert(InvalidLabels.selector);
        this.records(hex"0161000162", bytes32(0)); // empty label in the middle
        vm.expectRevert(InvalidLabels.selector);
        this.records(hex"ff", bytes32(0)); // length byte with nothing after it
    }

    /// @dev ABI content types above 8 are refused rather than silently read as absent.
    function test_abiContentTypeAbove8_reverts() public {
        uint256[3] memory bad = [uint256(16), 0x11, 1 << 255];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(UnsupportedContentType.selector, bad[i]));
            this.recordsQ(NameCoder.encode("alice.app"), _one(Query(Kind.ABI, 0, "", bad[i])));
        }
        this.recordsQ(NameCoder.encode("alice.app"), _one(Query(Kind.ABI, 0, "", 15)));
    }

    function recordsQ(bytes calldata labels, Query[] calldata qs) external view returns (GatewayRequest memory) {
        return EnsV2Requests.forRecords(address(root), labels, bytes32(0), qs, uint64(block.timestamp));
    }

    /// @dev Labels are hashed as raw bytes, like ENSv2's `LibLabel.id(label)`: non-ASCII UTF-8, an
    ///      embedded '.', and a 66-byte label that looks like an encoded labelhash.
    function test_specialLabels_matchEnsV2() public {
        bytes[4] memory labels = [
            bytes("caf\xc3\xa9"),
            bytes("\xf0\x9f\xa6\x84"),
            bytes("a.b"),
            bytes("[0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef]")
        ];
        assertEq(labels[3].length, 66);
        bytes32 baseNode = NameCoder.namehash(NameCoder.encode(BASE), 0);
        for (uint256 i; i < labels.length; ++i) {
            root.register(string(labels[i]), address(0), IRegistry(address(0)), address(x), 0, MAX);
            bytes32 node = NameCoder.namehash(baseNode, keccak256(labels[i]));
            string memory v = string.concat("special-", vm.toString(i));
            x.setText(node, "k", v);
            bytes memory name = abi.encodePacked(uint8(labels[i].length), labels[i]);
            Query[] memory qs = _one(_text("k"));
            assertEq(string(_recordsRaw(name, node, qs, uint64(block.timestamp))[0]), v);
            _assertSame(
                _recordsRaw(name, node, _all(), uint64(block.timestamp)),
                _referenceRaw(abi.encodePacked(name, uint8(0)), node, _all()),
                v
            );
        }
    }

    /// @dev A text value longer than 31 bytes (multi-slot `string` storage).
    function test_longTextValue() public {
        string memory long = "https://example.org/a/very/long/url/that/spans/two/storage/slots";
        assertGt(bytes(long).length, 31);
        x.setText(_node("a.inh"), "url", long);
        assertEq(string(_records("a.inh", _one(_text("url")))[0]), long);
    }

    function records(bytes calldata labels, bytes32 node) external view returns (GatewayRequest memory) {
        return EnsV2Requests.forRecords(address(root), labels, node, _one(_text("k")), uint64(block.timestamp));
    }

    function holderReq(bytes calldata labels) external view returns (GatewayRequest memory) {
        return EnsV2Requests.forHolder(address(root), labels, uint64(block.timestamp));
    }

    function test_depth9_tooDeep() public {
        bytes memory eight = NameCoder.encode("a.b.c.d.e.f.g.h");
        bytes memory nine = NameCoder.encode("i.a.b.c.d.e.f.g.h");
        this.records(eight, bytes32(0));
        this.holderReq(eight);
        vm.expectRevert(abi.encodeWithSelector(TooDeep.selector, 9));
        this.records(nine, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(TooDeep.selector, 9));
        this.holderReq(nine);
    }

    function test_depth8_resolvesThroughEightRegistries() public {
        // eight nested registries under root, resolver only on the deepest
        PermissionedRegistry parent = root;
        string[8] memory ls = ["l1", "l2", "l3", "l4", "l5", "l6", "l7", "l8"];
        string memory rel = "";
        for (uint256 i; i < 8; ++i) {
            PermissionedRegistry child =
                i < 7 ? factory.newRegistry(address(this), ROOT_ROLES) : PermissionedRegistry(address(0));
            parent.register(ls[i], address(0), IRegistry(address(child)), i == 7 ? address(z) : address(0), 0, MAX);
            rel = i == 0 ? ls[i] : string.concat(ls[i], ".", rel);
            parent = child;
        }
        z.setText(_node(rel), "k", "eight");
        assertEq(_textOf(rel), "eight");
    }

    function test_decodeRecords_rejectsMalformedOutputs() public {
        Query[] memory qs = _one(_text("k"));
        // fewer values than the queries' outputs
        vm.expectRevert(InvalidOutputs.selector);
        this.decode(new bytes[](0), qs);
        // only the record output, no L1-time output
        vm.expectRevert(InvalidOutputs.selector);
        this.decode(new bytes[](1), qs);
        // more than MAX_DEPTH level outputs
        vm.expectRevert(InvalidOutputs.selector);
        this.decode(new bytes[](11), qs);
        // a level output that is not two words
        bytes[] memory vs = new bytes[](3);
        vs[0] = hex"00";
        vs[1] = abi.encode(block.timestamp);
        vm.expectRevert(InvalidOutputs.selector);
        this.decode(vs, qs);
        // L1-time output that is not a word
        vs[0] = "";
        vs[1] = hex"01";
        vm.expectRevert(InvalidOutputs.selector);
        this.decode(vs, qs);
    }

    /// @dev The decoder must be given the L1 time the request was built with.
    function test_decode_rejectsOtherL1Time() public {
        uint64 t = uint64(block.timestamp);
        Query[] memory qs = _one(_text("k"));
        bytes[] memory vs =
            _eval(EnsV2Requests.forRecords(address(root), NameCoder.encode("a.inh"), _node("a.inh"), qs, t));
        assertEq(string(EnsV2Requests.decodeRecords(vs, qs, t)[0]), "inherited");
        vm.expectRevert(abi.encodeWithSelector(L1TimeMismatch.selector, t, t + 1));
        this.decode(vs, qs, t + 1);
        vs = _eval(EnsV2Requests.forHolder(address(root), NameCoder.encode("alice.app"), t));
        assertEq(EnsV2Requests.decodeHolder(vs, t), alice);
        vm.expectRevert(abi.encodeWithSelector(L1TimeMismatch.selector, t, t - 1));
        this.decodeH(vs, t - 1);
    }

    function decode(bytes[] calldata values, Query[] calldata qs, uint64 l1Now) external pure returns (bytes[] memory) {
        return EnsV2Requests.decodeRecords(values, qs, l1Now);
    }

    function decodeH(bytes[] calldata values, uint64 l1Now) external pure returns (address) {
        return EnsV2Requests.decodeHolder(values, l1Now);
    }

    function decode(bytes[] calldata values, Query[] calldata qs) external view returns (bytes[] memory) {
        return EnsV2Requests.decodeRecords(values, qs, uint64(block.timestamp));
    }

    // ------------------------------------------------------------------ fixed resolver

    /// @dev Records of a given resolver + node (no walk): same outputs and decoder as a zero-label walk.
    function test_forResolverRecords_matchesResolver() public view {
        Query[] memory qs = _all();
        uint64 t = uint64(block.timestamp);
        address apex = address(nc.apexResolver());
        bytes32 node = _node("app");
        bytes[] memory got = EnsV2Requests.decodeRecords(_eval(EnsV2Requests.forResolverRecords(apex, node, qs, t)), qs, t);
        _assertSame(got, _reference("app", qs), "apex");
        assertEq(string(EnsV2Requests.decodeRecords(
            _eval(EnsV2Requests.forResolverRecords(apex, node, _one(_text("k")), t)), _one(_text("k")), t
        )[0]), "apex-k");
        // alice's records read from her resolver directly
        (FixedPermissionedResolver aliceRes,,) = nc.nameOf("alice");
        got = EnsV2Requests.decodeRecords(
            _eval(EnsV2Requests.forResolverRecords(address(aliceRes), _node("alice.app"), qs, t)), qs, t
        );
        _assertSame(got, _reference("alice.app", qs), "alice");
        // the zero resolver reads nothing
        got = EnsV2Requests.decodeRecords(_eval(EnsV2Requests.forResolverRecords(address(0), node, qs, t)), qs, t);
        for (uint256 i; i < qs.length; ++i) {
            assertEq(got[i], qs[i].kind == Kind.ABI ? abi.encode(uint256(0), bytes("")) : bytes(""));
        }
    }

    function test_forResolverRecords_abiAbove8Reverts() public {
        Query[] memory qs = _one(Query(Kind.ABI, 0, "", 16));
        vm.expectRevert(abi.encodeWithSelector(UnsupportedContentType.selector, 16));
        this.buildFixed(qs);
    }

    function buildFixed(Query[] memory qs) external view returns (GatewayRequest memory) {
        return EnsV2Requests.forResolverRecords(address(x), _node("inh"), qs, uint64(block.timestamp));
    }

    // ------------------------------------------------------------------ holder

    function test_holder() public view {
        assertEq(_holder("alice.app"), alice);
        assertEq(_holder("bob.app"), bob);
        assertEq(_holder("prysm.dnp"), pkgAdmin);
        assertEq(_holder("v1-0-0.prysm.dnp"), address(0)); // reserved: no token
        assertEq(_holder("dnp"), address(0)); // reserved
        assertEq(_holder("nope.app"), address(0));
        assertEq(_holder("x.alice.app"), address(0)); // no subregistry
        assertEq(_holder("gone"), address(0));
        assertEq(_holder(""), address(0));
    }

    function test_holder_afterRecovery_tokenVersionBump() public {
        PermissionedRegistry reg = nc.registry();
        uint256 oldToken = reg.getTokenId(LibLabel.id("alice"));
        vm.prank(appAdmin);
        nc.recoverName("alice", carol);
        uint256 newToken = reg.getTokenId(LibLabel.id("alice"));
        assertTrue(newToken != oldToken);
        assertEq(uint32(newToken), uint32(oldToken) + 1);
        assertEq(_holder("alice.app"), carol);
        assertEq(reg.getOwner(LibLabel.id("alice")), carol);
    }

    function test_holder_expiry() public {
        root.register("held", carol, IRegistry(address(0)), address(0), RegistryRolesLib.ROLE_SET_RESOLVER, expAt);
        assertEq(_holder("held", expAt - 1), carol);
        assertEq(_holder("held", expAt), address(0));
        // an expired ancestor hides the name too
        PermissionedRegistry sub = factory.newRegistry(address(this), ROOT_ROLES);
        root.register("exp2", address(0), IRegistry(address(sub)), address(0), 0, expAt);
        sub.register("kid", carol, IRegistry(address(0)), address(0), RegistryRolesLib.ROLE_SET_RESOLVER, MAX);
        assertEq(_holder("kid.exp2", expAt - 1), carol);
        assertEq(_holder("kid.exp2", expAt), address(0));
    }

    function test_decodeHolder_rejectsMalformedOutputs() public {
        vm.expectRevert(InvalidOutputs.selector);
        this.decodeH(new bytes[](0));
        vm.expectRevert(InvalidOutputs.selector);
        this.decodeH(new bytes[](1));
        vm.expectRevert(InvalidOutputs.selector);
        this.decodeH(new bytes[](11));
        // owner output that is not a word
        bytes[] memory vs = new bytes[](3);
        vs[0] = abi.encode(uint256(0), uint256(MAX));
        vs[1] = abi.encode(block.timestamp);
        vs[2] = hex"01";
        vm.expectRevert(InvalidOutputs.selector);
        this.decodeH(vs);
    }

    function decodeH(bytes[] calldata values) external view returns (address) {
        return EnsV2Requests.decodeHolder(values, uint64(block.timestamp));
    }

    // ------------------------------------------------------------------ slots

    /// @dev The request's entry key is the labelhash with its low 32 bits zeroed (not LibLabel.id).
    function test_entryKeyIsVersionlessLabelhash() public view {
        uint256 id = LibLabel.id("prysm");
        assertTrue(uint32(id) != 0); // so a raw-labelhash key would read an empty entry
        bytes32 w1 = _entryWord(pc.registry(), "prysm", 1);
        assertEq(uint64(uint256(w1)), MAX);
    }

    function _entryWord(PermissionedRegistry reg, string memory label, uint256 word) internal view returns (bytes32) {
        uint256 key = LibLabel.withVersion(LibLabel.id(label), 0);
        uint256 base = uint256(keccak256(abi.encode(key, EnsV2Layout.REGISTRY_ENTRIES_SLOT)));
        return vm.load(address(reg), bytes32(base + word));
    }

    // ------------------------------------------------------------------ equivalence

    /// @dev Every fixture name (and a missing child of each), before and after each expiry.
    function test_equivalence_fixtureNames() public {
        string[23] memory names = [
            "old.inh",
            "ex1.inh",
            "q.ex1.inh",
            "dnp",
            "prysm.dnp",
            "geth.dnp",
            "v1-0-0.prysm.dnp",
            "v1-1-0.prysm.dnp",
            "latest.prysm.dnp",
            "app",
            "alice.app",
            "bob.app",
            "inh",
            "a.inh",
            "b.a.inh",
            "c.b.a.inh",
            "d.c.b.a.inh",
            "gone",
            "a.gone",
            "exp",
            "y.exp",
            "nope",
            "nope.v1-0-0.prysm.dnp"
        ];
        Query[] memory qs = _all();
        uint64[4] memory ts = [t0, t0 + 500, expAt, t0 + 1500];
        for (uint256 t; t < ts.length; ++t) {
            vm.warp(ts[t]);
            for (uint256 i; i < names.length; ++i) {
                string memory rel = names[i];
                _assertSame(_records(rel, qs), _reference(rel, qs), rel);
                assertEq(_holder(rel), LibRegistry.findOwner(IRegistry(address(root)), NameCoder.encode(rel), 0), rel);
                string memory kid = string.concat("zz.", rel);
                _assertSame(_records(kid, qs), _reference(kid, qs), kid);
            }
        }
    }

    function _pick(string[] memory pool, uint256 seed) internal pure returns (string memory) {
        return pool[seed % pool.length];
    }

    /// @dev Random paths over the fixture tree (reserved, registered, inherited, deep, missing,
    ///      unregistered and expiring entries) at random times: the decoded proof equals ENSv2's own walk
    ///      plus a direct resolver call on the same chain, for records and holder.
    function test_equivalence_fuzz(uint256 seed, uint16 warp) public {
        vm.warp(block.timestamp + bound(warp, 0, 2000));
        string[][5] memory pools;
        pools[0] = new string[](6);
        (pools[0][0], pools[0][1], pools[0][2], pools[0][3], pools[0][4], pools[0][5]) =
        ("dnp", "app", "inh", "gone", "exp", "nope");
        pools[1] = new string[](9);
        (pools[1][0], pools[1][1], pools[1][2], pools[1][3], pools[1][4], pools[1][5], pools[1][6]) =
        ("prysm", "geth", "alice", "bob", "a", "y", "nope");
        (pools[1][7], pools[1][8]) = ("old", "ex1");
        pools[2] = new string[](7);
        (pools[2][0], pools[2][1], pools[2][2], pools[2][3], pools[2][4], pools[2][5], pools[2][6]) =
        ("v1-0-0", "v1-1-0", "latest", "b", "nope", "stable", "q");
        pools[3] = new string[](3);
        (pools[3][0], pools[3][1], pools[3][2]) = ("c", "nope", "x");
        pools[4] = new string[](2);
        (pools[4][0], pools[4][1]) = ("d", "nope");

        uint256 depth = 1 + seed % 5;
        string memory rel = _pick(pools[0], seed >> 8);
        for (uint256 i = 1; i < depth; ++i) {
            rel = string.concat(_pick(pools[i], seed >> (8 * (i + 1))), ".", rel);
        }
        Query[] memory qs = _all();
        _assertSame(_records(rel, qs), _reference(rel, qs), rel);
        assertEq(_holder(rel), LibRegistry.findOwner(IRegistry(address(root)), NameCoder.encode(rel), 0), rel);
    }
}
