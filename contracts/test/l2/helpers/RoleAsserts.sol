// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IEnhancedAccessControl} from "@ensv2/access-control/interfaces/IEnhancedAccessControl.sol";

/// @notice Test helper asserting that no account outside an allowed set holds a root role.
///
/// Approach: EAC emits `EACRolesChanged(resource, account, old, new)` on every grant, revoke and transfer,
/// whatever the path. `startRoleRecording()` begins `vm.recordLogs()`; each assertion drains the recorded
/// logs into a per-registry candidate set (accounts that ever had a root-resource change), then
///   1. fails if any candidate currently holds a root role and is not in `allowed`, and
///   2. fails unless `roleCount(ROOT_RESOURCE)` equals the sum of the candidates' root role bitmaps.
/// EAC adds the bitmap of each newly granted role to the per-role assignee count, so (2) is exact: a holder
/// the events did not reveal (e.g. granted before recording started) makes the sums differ.
///
/// Caveat: `vm.getRecordedLogs()` consumes logs, so do not mix this helper with other tests' own
/// `getRecordedLogs()` calls, and call `startRoleRecording()` before deploying the registries under test.
abstract contract RoleAsserts is Test {
    bytes32 private constant ROLES_CHANGED =
        keccak256("EACRolesChanged(uint256,address,uint256,uint256)");

    bool private _recording;
    mapping(address reg => address[]) private _candidates;
    mapping(address reg => mapping(address => bool)) private _seen;

    function startRoleRecording() internal {
        vm.recordLogs();
        _recording = true;
    }

    function _drainLogs() private {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if (l.topics.length != 3 || l.topics[0] != ROLES_CHANGED) continue;
            if (uint256(l.topics[1]) != 0) continue; // ROOT_RESOURCE only
            address account = address(uint160(uint256(l.topics[2])));
            if (!_seen[l.emitter][account]) {
                _seen[l.emitter][account] = true;
                _candidates[l.emitter].push(account);
            }
        }
    }

    function assertNoForeignRootRoles(IEnhancedAccessControl reg, address[] memory allowed) internal {
        require(_recording, "RoleAsserts: call startRoleRecording() before deploying");
        _drainLogs();
        address[] storage cands = _candidates[address(reg)];
        uint256 sum;
        for (uint256 i; i < cands.length; ++i) {
            uint256 r = reg.roles(reg.ROOT_RESOURCE(), cands[i]);
            sum += r;
            if (r == 0) continue;
            bool ok;
            for (uint256 j; j < allowed.length; ++j) {
                if (allowed[j] == cands[i]) {
                    ok = true;
                    break;
                }
            }
            assertTrue(ok, string.concat("foreign root role holder: ", vm.toString(cands[i])));
        }
        assertEq(reg.roleCount(reg.ROOT_RESOURCE()), sum, "root role holder not revealed by events");
    }
}
