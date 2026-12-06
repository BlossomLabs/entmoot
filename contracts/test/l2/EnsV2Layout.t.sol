// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {NameCoder} from "@ens/contracts/utils/NameCoder.sol";
import {PermissionedRegistry} from "@ensv2/registry/PermissionedRegistry.sol";
import {IRegistry} from "@ensv2/registry/interfaces/IRegistry.sol";
import {RegistryRolesLib} from "@ensv2/registry/libraries/RegistryRolesLib.sol";
import {EACBaseRolesLib} from "@ensv2/access-control/libraries/EACBaseRolesLib.sol";
import {LabelStore} from "@ensv2/utils/LabelStore.sol";
import {LibLabel} from "@ensv2/utils/LibLabel.sol";
import {IContractNamer} from "@ensv2/reverse-registrar/interfaces/IContractNamer.sol";
import {PermissionedResolver} from "@ensv2/resolver/PermissionedResolver.sol";
import {PermissionedResolverLib} from "@ensv2/resolver/libraries/PermissionedResolverLib.sol";
import {FixedPermissionedResolver} from "../../src/l2/FixedPermissionedResolver.sol";
import {EnsV2Layout as L} from "../../src/l2/EnsV2Layout.sol";

contract EnsV2LayoutTest is Test {
    string constant LABEL = "prysm";
    uint64 constant MAX_EXPIRY = type(uint64).max;

    address owner = makeAddr("owner");
    address subregistry = makeAddr("subregistry");
    address resolverAddr = makeAddr("resolver");

    PermissionedRegistry reg;
    uint256 labelId;
    uint256 tokenId;

    FixedPermissionedResolver res;
    bytes32 node;
    uint64 constant VERSION = 2;
    bytes constant CONTENTHASH = hex"e301017012201111111111111111111111111111111111111111";
    string constant TEXT_KEY = "avatar";
    string constant TEXT_VALUE = "ipfs://bafy";
    uint256 constant COIN_TYPE = 60;
    address constant ADDR = address(0xA11CE);
    uint256 constant ABI_TYPE = 1;
    bytes constant ABI_VALUE = hex"7b7d";
    // CIDv1 dag-pb sha2-256 contenthash: 6-byte prefix + 32-byte digest
    bytes constant LONG_CONTENTHASH =
        hex"e3010170122022222222222222222222222222222222222222222222222222222222222222ff";
    string constant LONG_TEXT_KEY = "description";
    string constant LONG_TEXT_VALUE = "a text value that is longer than thirty-two bytes, spanning three slots of storage";

    function setUp() public {
        // registry: register, unregister, re-register (eac 1, token 1), then regenerate the token twice (token 3)
        reg = new PermissionedRegistry(new LabelStore(IContractNamer(address(0))), address(this), EACBaseRolesLib.ALL_ROLES);
        uint256 ownerRoles = RegistryRolesLib.ROLE_SET_RESOLVER | RegistryRolesLib.ROLE_SET_RESOLVER_ADMIN;
        labelId = LibLabel.id(LABEL);
        reg.register(LABEL, owner, IRegistry(subregistry), resolverAddr, ownerRoles, MAX_EXPIRY);
        reg.unregister(labelId);
        reg.register(LABEL, owner, IRegistry(subregistry), resolverAddr, ownerRoles, MAX_EXPIRY);
        uint256 resource = reg.getResource(labelId);
        vm.startPrank(owner);
        reg.grantRoles(resource, RegistryRolesLib.ROLE_SET_RESOLVER, makeAddr("a"));
        reg.grantRoles(resource, RegistryRolesLib.ROLE_SET_RESOLVER, makeAddr("b"));
        vm.stopPrank();
        tokenId = reg.getTokenId(labelId);
        assertEq(tokenId, LibLabel.withVersion(labelId, 3), "token version 3");
        assertEq(resource, LibLabel.withVersion(labelId, 1), "eac version 1");

        // resolver clone: version bumped twice, then records written under that version
        res = _fixedResolver();
        node = NameCoder.namehash(NameCoder.encode("prysm.dnp.dappnode.eth"), 0);
        _writeRecords(address(res));
    }

    function _fixedResolver() internal returns (FixedPermissionedResolver r) {
        r = FixedPermissionedResolver(Clones.clone(address(new FixedPermissionedResolver(makeAddr("namer")))));
        r.initialize(address(this), EACBaseRolesLib.ALL_ROLES, new bytes[](0));
    }

    function _writeRecords(address r) internal {
        FixedPermissionedResolver(r).clearRecords(node);
        FixedPermissionedResolver(r).clearRecords(node);
        FixedPermissionedResolver(r).setContenthash(node, CONTENTHASH);
        FixedPermissionedResolver(r).setText(node, TEXT_KEY, TEXT_VALUE);
        FixedPermissionedResolver(r).setAddr(node, COIN_TYPE, abi.encodePacked(ADDR));
        FixedPermissionedResolver(r).setABI(node, ABI_TYPE, ABI_VALUE);
    }

    // ---------------------------------------------------------------- helpers

    function _mapSlot(uint256 key, uint256 slot) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(key, slot)));
    }

    function _entryWord(uint256 word) internal view returns (uint256) {
        uint256 base = _mapSlot(LibLabel.withVersion(labelId, 0), L.REGISTRY_ENTRIES_SLOT);
        return uint256(vm.load(address(reg), bytes32(base + word)));
    }

    function _field(uint256 word, uint256 offsetBits, uint256 widthBits) internal view returns (uint256) {
        return (_entryWord(word) >> offsetBits) & ((1 << widthBits) - 1);
    }

    function _recordBase() internal view returns (uint256) {
        return _mapSlot(VERSION, _mapSlot(uint256(node), L.RESOLVER_RECORDS_SLOT));
    }

    /// @dev Reads a short (< 32 bytes) `bytes`/`string` stored inline at `slot`.
    function _shortBytes(address r, uint256 slot) internal view returns (bytes memory out) {
        uint256 w = uint256(vm.load(r, bytes32(slot)));
        assertEq(w & 1, 0, "short encoding");
        uint256 len = (w & 0xff) / 2;
        out = new bytes(len);
        for (uint256 i; i < len; ++i) {
            out[i] = bytes32(w)[i];
        }
    }

    /// @dev Reads a long (>= 32 bytes) `bytes`/`string` whose length word is at `slot` and data at `keccak256(slot)`.
    function _longBytes(address r, uint256 slot) internal view returns (bytes memory out) {
        uint256 w = uint256(vm.load(r, bytes32(slot)));
        assertEq(w & 1, 1, "long encoding");
        uint256 len = (w - 1) / 2;
        assertGe(len, 32);
        out = new bytes(len);
        uint256 data = uint256(keccak256(abi.encode(slot)));
        for (uint256 i; i < len; ++i) {
            out[i] = vm.load(r, bytes32(data + i / 32))[i % 32];
        }
    }

    function _mask(uint256 offsetBits, uint256 widthBits) internal pure returns (uint256) {
        assertLe(offsetBits + widthBits, 256, "field within the word");
        return ((uint256(1) << widthBits) - 1) << offsetBits;
    }

    // ---------------------------------------------------------------- PermissionedRegistry

    /// @dev Every bit of both entry words set (padding included): each field must read as its own
    ///      type's maximum, both from the layout constants and from the registry's getters.
    function test_layout_entryWidthsMatchRegistryGetters() public {
        uint256 base = _mapSlot(LibLabel.withVersion(labelId, 0), L.REGISTRY_ENTRIES_SLOT);
        vm.store(address(reg), bytes32(base), bytes32(type(uint256).max));
        vm.store(address(reg), bytes32(base + 1), bytes32(type(uint256).max));

        uint256 eac = _field(L.ENTRY_EAC_VERSION_ID_WORD, L.ENTRY_EAC_VERSION_ID_OFFSET_BITS, L.ENTRY_EAC_VERSION_ID_WIDTH_BITS);
        uint256 tok =
            _field(L.ENTRY_TOKEN_VERSION_ID_WORD, L.ENTRY_TOKEN_VERSION_ID_OFFSET_BITS, L.ENTRY_TOKEN_VERSION_ID_WIDTH_BITS);
        uint256 sub = _field(L.ENTRY_SUBREGISTRY_WORD, L.ENTRY_SUBREGISTRY_OFFSET_BITS, L.ENTRY_SUBREGISTRY_WIDTH_BITS);
        uint256 exp = _field(L.ENTRY_EXPIRY_WORD, L.ENTRY_EXPIRY_OFFSET_BITS, L.ENTRY_EXPIRY_WIDTH_BITS);
        uint256 rsv = _field(L.ENTRY_RESOLVER_WORD, L.ENTRY_RESOLVER_OFFSET_BITS, L.ENTRY_RESOLVER_WIDTH_BITS);

        assertEq(eac, type(uint32).max, "eacVersionId width");
        assertEq(tok, type(uint32).max, "tokenVersionId width");
        assertEq(sub, type(uint160).max, "subregistry width");
        assertEq(exp, type(uint64).max, "expiry width");
        assertEq(rsv, type(uint160).max, "resolver width");

        // the registry decodes the same values (expiry is max, so nothing is expired)
        assertEq(reg.getResource(labelId), LibLabel.withVersion(labelId, uint32(eac)));
        assertEq(reg.getTokenId(labelId), LibLabel.withVersion(labelId, uint32(tok)));
        assertEq(address(reg.getSubregistry(LABEL)), address(uint160(sub)));
        assertEq(reg.getExpiry(labelId), uint64(exp));
        assertEq(reg.getResolver(LABEL), address(uint160(rsv)));
    }

    /// @dev Fields sharing a word never overlap and each lies inside its 256-bit word.
    function test_layout_entryMasksDisjoint() public pure {
        assertEq(L.ENTRY_EAC_VERSION_ID_WORD, 0);
        assertEq(L.ENTRY_TOKEN_VERSION_ID_WORD, 0);
        assertEq(L.ENTRY_SUBREGISTRY_WORD, 0);
        assertEq(L.ENTRY_EXPIRY_WORD, 1);
        assertEq(L.ENTRY_RESOLVER_WORD, 1);
        uint256 a = _mask(L.ENTRY_EAC_VERSION_ID_OFFSET_BITS, L.ENTRY_EAC_VERSION_ID_WIDTH_BITS);
        uint256 b = _mask(L.ENTRY_TOKEN_VERSION_ID_OFFSET_BITS, L.ENTRY_TOKEN_VERSION_ID_WIDTH_BITS);
        uint256 c = _mask(L.ENTRY_SUBREGISTRY_OFFSET_BITS, L.ENTRY_SUBREGISTRY_WIDTH_BITS);
        assertEq(a & b, 0);
        assertEq(a & c, 0);
        assertEq(b & c, 0);
        uint256 d = _mask(L.ENTRY_EXPIRY_OFFSET_BITS, L.ENTRY_EXPIRY_WIDTH_BITS);
        uint256 e = _mask(L.ENTRY_RESOLVER_OFFSET_BITS, L.ENTRY_RESOLVER_WIDTH_BITS);
        assertEq(d & e, 0);
    }

    function test_layout_entryEacVersionId() public view {
        assertEq(_field(L.ENTRY_EAC_VERSION_ID_WORD, L.ENTRY_EAC_VERSION_ID_OFFSET_BITS, L.ENTRY_EAC_VERSION_ID_WIDTH_BITS), 1);
    }

    function test_layout_entryTokenVersionId() public view {
        assertEq(
            _field(L.ENTRY_TOKEN_VERSION_ID_WORD, L.ENTRY_TOKEN_VERSION_ID_OFFSET_BITS, L.ENTRY_TOKEN_VERSION_ID_WIDTH_BITS),
            3
        );
    }

    function test_layout_entrySubregistry() public view {
        assertEq(
            _field(L.ENTRY_SUBREGISTRY_WORD, L.ENTRY_SUBREGISTRY_OFFSET_BITS, L.ENTRY_SUBREGISTRY_WIDTH_BITS),
            uint160(subregistry)
        );
        assertEq(address(reg.getSubregistry(LABEL)), subregistry);
    }

    function test_layout_entryExpiry() public view {
        assertEq(_field(L.ENTRY_EXPIRY_WORD, L.ENTRY_EXPIRY_OFFSET_BITS, L.ENTRY_EXPIRY_WIDTH_BITS), MAX_EXPIRY);
    }

    function test_layout_entryResolver() public view {
        assertEq(
            _field(L.ENTRY_RESOLVER_WORD, L.ENTRY_RESOLVER_OFFSET_BITS, L.ENTRY_RESOLVER_WIDTH_BITS), uint160(resolverAddr)
        );
        assertEq(reg.getResolver(LABEL), resolverAddr);
    }

    /// @dev The packed fields fill exactly the two words and nothing else is stored there.
    function test_layout_entryWordsFullyDescribed() public view {
        uint256 w0 = (uint256(1) << L.ENTRY_EAC_VERSION_ID_OFFSET_BITS)
            | (uint256(3) << L.ENTRY_TOKEN_VERSION_ID_OFFSET_BITS)
            | (uint256(uint160(subregistry)) << L.ENTRY_SUBREGISTRY_OFFSET_BITS);
        uint256 w1 = (uint256(MAX_EXPIRY) << L.ENTRY_EXPIRY_OFFSET_BITS)
            | (uint256(uint160(resolverAddr)) << L.ENTRY_RESOLVER_OFFSET_BITS);
        assertEq(_entryWord(0), w0);
        assertEq(_entryWord(1), w1);
        assertEq(_entryWord(2), 0);
    }

    /// @dev Entries are keyed by the labelhash with its low 32 bits zeroed, not by the raw labelhash.
    function test_layout_entryKeyIsVersionless() public view {
        assertTrue(uint32(labelId) != 0, "label must have non-zero low bits for this test");
        uint256 rawBase = _mapSlot(labelId, L.REGISTRY_ENTRIES_SLOT);
        assertEq(vm.load(address(reg), bytes32(rawBase)), bytes32(0));
        assertEq(vm.load(address(reg), bytes32(rawBase + 1)), bytes32(0));
    }

    function test_layout_owners() public view {
        bytes32 v = vm.load(address(reg), bytes32(_mapSlot(tokenId, L.REGISTRY_OWNERS_SLOT)));
        assertEq(address(uint160(uint256(v))), owner);
        assertEq(reg.ownerOf(tokenId), owner);
    }

    // ---------------------------------------------------------------- FixedPermissionedResolver

    function test_layout_resolverVersions() public view {
        bytes32 v = vm.load(address(res), bytes32(_mapSlot(uint256(node), L.RESOLVER_VERSIONS_SLOT)));
        assertEq(uint256(v), VERSION);
        assertEq(res.recordVersions(node), VERSION);
    }

    function test_layout_recordContenthash() public view {
        assertEq(_shortBytes(address(res), _recordBase() + L.RECORD_CONTENTHASH_OFFSET), CONTENTHASH);
    }

    function test_layout_recordTexts() public view {
        uint256 slot = uint256(keccak256(abi.encodePacked(TEXT_KEY, _recordBase() + L.RECORD_TEXTS_OFFSET)));
        assertEq(string(_shortBytes(address(res), slot)), TEXT_VALUE);
    }

    function test_layout_recordAddresses() public view {
        uint256 slot = _mapSlot(COIN_TYPE, _recordBase() + L.RECORD_ADDRESSES_OFFSET);
        assertEq(_shortBytes(address(res), slot), abi.encodePacked(ADDR));
    }

    function test_layout_recordAbis() public view {
        uint256 slot = _mapSlot(ABI_TYPE, _recordBase() + L.RECORD_ABIS_OFFSET);
        assertEq(_shortBytes(address(res), slot), ABI_VALUE);
    }

    /// @dev Long (>= 32 bytes) values use the out-of-line encoding: length word at the member slot,
    ///      data from `keccak256(slot)`.
    function test_layout_recordLongContenthashAndText() public {
        res.setContenthash(node, LONG_CONTENTHASH);
        res.setText(node, LONG_TEXT_KEY, LONG_TEXT_VALUE);
        assertEq(LONG_CONTENTHASH.length, 38);

        assertEq(_longBytes(address(res), _recordBase() + L.RECORD_CONTENTHASH_OFFSET), LONG_CONTENTHASH);
        uint256 textSlot =
            uint256(keccak256(abi.encodePacked(LONG_TEXT_KEY, _recordBase() + L.RECORD_TEXTS_OFFSET)));
        assertEq(string(_longBytes(address(res), textSlot)), LONG_TEXT_VALUE);
    }

    /// @dev Identical calls through upstream `PermissionedResolver` (behind its UUPS proxy) and through a
    ///      `FixedPermissionedResolver` clone write exactly the same slots, in the same order, with the
    ///      same values: initialization, every role-authorisation path, and every `Record` member.
    function test_layout_everyWrittenSlotMatchesUpstream() public {
        address up = address(new ERC1967Proxy(address(new PermissionedResolver(makeAddr("namer"))), ""));
        address fx = Clones.clone(address(new FixedPermissionedResolver(makeAddr("namer"))));

        bytes32[] memory upWrites = _recordAllWrites(up);
        bytes32[] memory fxWrites = _recordAllWrites(fx);

        assertGt(upWrites.length, 20, "writes recorded");
        assertEq(fxWrites.length, upWrites.length, "same number of writes");
        for (uint256 i; i < upWrites.length; ++i) {
            assertEq(fxWrites[i], upWrites[i], "same slot");
            assertEq(vm.load(fx, fxWrites[i]), vm.load(up, upWrites[i]), "same value");
        }
    }

    function _recordAllWrites(address r) internal returns (bytes32[] memory writes) {
        FixedPermissionedResolver x = FixedPermissionedResolver(r);
        bytes memory dnsName = NameCoder.encode("prysm.dnp.dappnode.eth");
        address grantee = makeAddr("grantee");
        vm.record();
        x.initialize(address(this), EACBaseRolesLib.ALL_ROLES, new bytes[](0));
        x.authorizeNameRoles(dnsName, PermissionedResolverLib.ROLE_SET_NAME, grantee, true);
        x.authorizeTextRoles(dnsName, TEXT_KEY, grantee, true);
        x.authorizeDataRoles(dnsName, "k", grantee, true);
        x.authorizeAddrRoles(dnsName, COIN_TYPE, grantee, true);
        x.authorizeAddrRoles(dnsName, COIN_TYPE, grantee, false);
        x.clearRecords(node);
        x.setContenthash(node, LONG_CONTENTHASH);
        x.setPubkey(node, bytes32(uint256(1)), bytes32(uint256(2)));
        x.setName(node, LONG_TEXT_VALUE);
        x.setAddr(node, COIN_TYPE, abi.encodePacked(ADDR));
        x.setText(node, TEXT_KEY, TEXT_VALUE);
        x.setText(node, LONG_TEXT_KEY, LONG_TEXT_VALUE);
        x.setData(node, "k", hex"0102");
        x.setABI(node, ABI_TYPE, ABI_VALUE);
        x.setInterface(node, bytes4(0x01ffc9a7), grantee);
        (, writes) = vm.accesses(r);
    }

    /// @dev Upstream `PermissionedResolver` (behind its UUPS proxy) stores the same values at the same slots.
    function test_layout_matchesUpstreamResolver() public {
        PermissionedResolver upImpl = new PermissionedResolver(makeAddr("namer"));
        address up = address(
            new ERC1967Proxy(
                address(upImpl),
                abi.encodeCall(PermissionedResolver.initialize, (address(this), EACBaseRolesLib.ALL_ROLES, new bytes[](0)))
            )
        );
        _writeRecords(up);

        uint256 base = _recordBase();
        uint256[5] memory slots = [
            _mapSlot(uint256(node), L.RESOLVER_VERSIONS_SLOT),
            base + L.RECORD_CONTENTHASH_OFFSET,
            uint256(keccak256(abi.encodePacked(TEXT_KEY, base + L.RECORD_TEXTS_OFFSET))),
            _mapSlot(COIN_TYPE, base + L.RECORD_ADDRESSES_OFFSET),
            _mapSlot(ABI_TYPE, base + L.RECORD_ABIS_OFFSET)
        ];
        for (uint256 i; i < slots.length; ++i) {
            bytes32 v = vm.load(up, bytes32(slots[i]));
            assertTrue(v != bytes32(0), "upstream slot written");
            assertEq(vm.load(address(res), bytes32(slots[i])), v);
        }
    }
}
