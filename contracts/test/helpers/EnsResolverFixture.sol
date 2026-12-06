// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {IContractNamer} from "@ensv2/reverse-registrar/interfaces/IContractNamer.sol";
import {LabelStore} from "@ensv2/utils/LabelStore.sol";
import {IGatewayVerifier} from "@unruggable/gateways/IGatewayVerifier.sol";
import {GatewayRequest} from "@unruggable/gateways/GatewayRequest.sol";
import {GatewayVM, ProofSequence} from "@unruggable/gateways/GatewayVM.sol";
import {IVerifierHooks} from "@unruggable/gateways/IVerifierHooks.sol";
import {GatewayFetchTarget, OffchainLookup} from "@unruggable/gateways/GatewayFetchTarget.sol";
import {UnruggableEnsResolver} from "../../src/UnruggableEnsResolver.sol";
import {Chain as ResolverChain} from "../../src/ResolverTypes.sol";
import {FixedPermissionedResolver} from "../../src/l2/FixedPermissionedResolver.sol";
import {L2NamesFactory} from "../../src/l2/L2NamesFactory.sol";
import {NamesController} from "../../src/l2/NamesController.sol";
import {EnsV2LocalHooks} from "../EnsV2Requests.t.sol";
import {ENSv2Fixture} from "./ENSv2Fixture.sol";

/// @dev A verifier that answers with the real GatewayVM over this chain's live storage (no proofs), so
///      a lookup runs end to end: resolve -> OffchainLookup -> fetchCallback -> resolveCallback.
contract LocalVerifier is IGatewayVerifier {
    bytes public context;
    string[] internal _urls;
    IVerifierHooks internal immutable _hooks;

    constructor(bytes memory context_, string[] memory urls_) {
        context = context_;
        _urls = urls_;
        _hooks = new EnsV2LocalHooks();
    }

    function getLatestContext() external view returns (bytes memory) {
        return context;
    }

    function gatewayURLs() external view returns (string[] memory) {
        return _urls;
    }

    function getStorageValues(bytes memory ctx, GatewayRequest memory req, bytes memory)
        external
        view
        returns (bytes[] memory, uint8)
    {
        require(keccak256(ctx) == keccak256(context), "LocalVerifier: context");
        return GatewayVM.evalRequest(req, ProofSequence(0, 0, new bytes[](1), new bytes(4096), _hooks));
    }
}

/// @dev L1: ENSv2 tree with alice owning example.eth. L2 (same chain): a NamesController tree whose L2
///      base name is example.eth: bob holds `bob` (records below), apex text `k` = "apex".
abstract contract EnsResolverFixture is ENSv2Fixture {
    bytes constant CTX = hex"c0ffee";
    bytes constant CH = hex"e30101701220aaaad17be6139079dc48696d1f582a8530eb9805b561eda517e22a892c7e3f1f";
    string constant BOB = "bob.example.eth";

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address appAdmin = makeAddr("appAdmin");
    address apexAdmin = makeAddr("apexAdmin");

    L2NamesFactory factory;
    NamesController nc;
    LocalVerifier verifier;
    UnruggableEnsResolver r;
    address _treeAddr;
    address _apexAddr;

    function setUpResolver() internal {
        setUpENSv2();
        registerEth("example", alice);

        factory = new L2NamesFactory(
            new LabelStore(IContractNamer(makeAddr("namer"))),
            address(new FixedPermissionedResolver(makeAddr("namer")))
        );
        address[] memory admins = new address[](1);
        admins[0] = appAdmin;
        nc = new NamesController(factory, _enc("example.eth"), admins, apexAdmin);
        (_treeAddr, _apexAddr) = (address(nc.registry()), address(nc.apexResolver()));
        bytes32 bobNode = _node(BOB);
        bytes[] memory setters = new bytes[](5);
        setters[0] = abi.encodeCall(FixedPermissionedResolver.setText, (bobNode, "url", "https://bob"));
        setters[1] = abi.encodeWithSignature("setAddr(bytes32,address)", bobNode, bob);
        setters[2] = abi.encodeWithSignature("setAddr(bytes32,uint256,bytes)", bobNode, uint256(0), hex"76a914deadbeef");
        setters[3] = abi.encodeCall(FixedPermissionedResolver.setContenthash, (bobNode, CH));
        setters[4] = abi.encodeCall(FixedPermissionedResolver.setABI, (bobNode, 4, hex"aa"));
        bytes[] memory apex = new bytes[](1);
        apex[0] = abi.encodeCall(FixedPermissionedResolver.setText, (_node("example.eth"), "k", "apex"));
        vm.startPrank(appAdmin);
        nc.issue("bob", bob, setters, false);
        nc.setApexRecords(apex);
        vm.stopPrank();

        string[] memory urls = new string[](1);
        urls[0] = "https://default.gw";
        verifier = new LocalVerifier(CTX, urls);
        ResolverChain[] memory cs = new ResolverChain[](1);
        cs[0] = ResolverChain(42161, verifier);
        r = new UnruggableEnsResolver(root, cs);
    }

    function _enc(string memory n) internal pure returns (bytes memory) {
        return NameCoder.encode(n);
    }

    function _node(string memory n) internal pure returns (bytes32) {
        return NameCoder.namehash(NameCoder.encode(n), 0);
    }

    /// @dev Cached (no external call), so they can be used right after `vm.prank`.
    function _tree() internal view returns (address) {
        return _treeAddr;
    }

    function _apex() internal view returns (address) {
        return _apexAddr;
    }

    /// @dev `as_` configures `n` to serve the example.eth tree (base name example.eth), default verifier.
    function _configAs(address as_, string memory n, bool wildcard) internal {
        vm.prank(as_);
        r.setConfig(_enc(n), 0, _tree(), _apex(), _enc("example.eth"), wildcard, IGatewayVerifier(address(0)));
    }

    function _config(string memory n, bool wildcard) internal {
        _configAs(alice, n, wildcard);
    }

    struct Lookup {
        address sender;
        string[] urls;
        bytes callData;
        bytes4 callbackFunction;
        bytes extraData;
    }

    function _captureLookup(bytes memory name, bytes memory data) internal view returns (Lookup memory l) {
        try r.resolve(name, data) returns (bytes memory) {
            revert("expected OffchainLookup");
        } catch (bytes memory err) {
            if (bytes4(err) != OffchainLookup.selector) {
                assembly {
                    revert(add(err, 32), mload(err))
                }
            }
            bytes memory args = new bytes(err.length - 4);
            for (uint256 i; i < args.length; ++i) {
                args[i] = err[i + 4];
            }
            (l.sender, l.urls, l.callData, l.callbackFunction, l.extraData) =
                abi.decode(args, (address, string[], bytes, bytes4, bytes));
        }
    }

    function _carry(Lookup memory l) internal pure returns (bytes memory) {
        return abi.decode(l.extraData, (GatewayFetchTarget.Session)).carry;
    }

    /// @dev What a CCIP-Read client gets: the lookup answered by the local verifier.
    function _resolve(bytes memory name, bytes memory data) internal view returns (bytes memory) {
        Lookup memory l = _captureLookup(name, data);
        return _answer(l);
    }

    function _answer(Lookup memory l) internal view returns (bytes memory) {
        (bool ok, bytes memory ret) = address(r).staticcall(
            abi.encodeCall(GatewayFetchTarget.fetchCallback, (bytes(""), l.extraData))
        );
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return abi.decode(ret, (bytes));
    }
}
