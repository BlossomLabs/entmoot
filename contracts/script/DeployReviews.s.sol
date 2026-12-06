// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReviewRegistry} from "../src/reviews/ReviewRegistry.sol";
import {BountyPool} from "../src/reviews/BountyPool.sol";
import {IIdentityRegistry, IReputationRegistry} from "../src/reviews/IERC8004.sol";

/// @notice Deploys `ReviewRegistry` and `BountyPool` on Arbitrum One, both owned by the configured Safe.
///         Config comes from script/reviews.json (override with env REVIEWS_CONFIG, a project-relative path).
///         When the broadcaster IS the configured owner the script sets the severity caps and approves the
///         configured reviewers itself; otherwise it writes a Safe Transaction Builder batch (setCap x3 plus
///         approveReviewer per reviewer) to deployments/ for the Safe to execute.
///         Dry runs write deployments/arbitrum.reviews.dryrun.json (and ...safe.dryrun.json); only a real
///         broadcast writes the non-dryrun files.
///
///   forge script script/DeployReviews.s.sol --rpc-url $RPC_URL_ARB --account <keystore> --broadcast
contract DeployReviews is Script {
    using stdJson for string;

    struct Config {
        address identity;
        address reputation;
        address usdc;
        address owner;
        uint256[] reviewers;
        uint256[3] caps; // indexed by BountyPool.Severity: Medium, High, Critical
    }

    function run() external {
        require(
            block.chainid == 42161 || block.chainid == 31337,
            "DeployReviews: chain must be Arbitrum One (42161) or a local anvil (31337)"
        );
        string memory cfg = vm.envOr("REVIEWS_CONFIG", string("/script/reviews.json"));
        vm.startBroadcast();
        (, address broadcaster,) = vm.readCallers();
        (ReviewRegistry registry, BountyPool pool, bool configured) = deploy(cfg, broadcaster);
        vm.stopBroadcast();

        string memory o = "deployment";
        vm.serializeAddress(o, "reviewRegistry", address(registry));
        vm.writeJson(vm.serializeAddress(o, "bountyPool", address(pool)), _path(""));
        if (!configured) {
            vm.writeFile(_path(".safe"), safeBatch(address(pool), _read(cfg)));
        }
    }

    /// @param caller the account sending the deployment transactions (the broadcaster).
    /// @return registry The deployed ReviewRegistry.
    /// @return pool The deployed BountyPool.
    /// @return configured true if caps and approvals were applied here; false if the Safe must apply them.
    function deploy(string memory configPath, address caller)
        public
        returns (ReviewRegistry registry, BountyPool pool, bool configured)
    {
        Config memory c = _read(configPath);
        require(c.owner != address(0), "DeployReviews: owner is a placeholder; fill in script/reviews.json");
        registry = new ReviewRegistry(IIdentityRegistry(c.identity));
        pool = new BountyPool(c.owner, IERC20(c.usdc), registry, IReputationRegistry(c.reputation));
        configured = caller == c.owner;
        if (configured) {
            pool.setCap(BountyPool.Severity.Critical, c.caps[2]);
            pool.setCap(BountyPool.Severity.High, c.caps[1]);
            pool.setCap(BountyPool.Severity.Medium, c.caps[0]);
            for (uint256 i; i < c.reviewers.length; i++) {
                pool.approveReviewer(c.reviewers[i], true);
            }
        }
    }

    /// @notice Safe Transaction Builder batch (v1.0) for the post-deploy owner calls.
    function safeBatch(address pool, Config memory c) public view returns (string memory) {
        string memory txs = string.concat(
            _setCapTx(pool, 2, c.caps[2]), ",", _setCapTx(pool, 1, c.caps[1]), ",", _setCapTx(pool, 0, c.caps[0])
        );
        for (uint256 i; i < c.reviewers.length; i++) {
            txs = string.concat(txs, ",", _approveTx(pool, c.reviewers[i]));
        }
        return string.concat(
            '{"version":"1.0","chainId":"',
            vm.toString(block.chainid),
            '","createdAt":0,"meta":{"name":"Configure BountyPool","description":"Set severity caps and approve reviewers"},"transactions":[',
            txs,
            "]}"
        );
    }

    function _setCapTx(address pool, uint256 severity, uint256 amount) internal pure returns (string memory) {
        return string.concat(
            '{"to":"',
            vm.toString(pool),
            '","value":"0","data":null,"contractMethod":{"inputs":[{"internalType":"enum BountyPool.Severity","name":"severity","type":"uint8"},{"internalType":"uint256","name":"amount","type":"uint256"}],"name":"setCap","payable":false},"contractInputsValues":{"severity":"',
            vm.toString(severity),
            '","amount":"',
            vm.toString(amount),
            '"}}'
        );
    }

    function _approveTx(address pool, uint256 agentId) internal pure returns (string memory) {
        return string.concat(
            '{"to":"',
            vm.toString(pool),
            '","value":"0","data":null,"contractMethod":{"inputs":[{"internalType":"uint256","name":"agentId","type":"uint256"},{"internalType":"bool","name":"approved","type":"bool"}],"name":"approveReviewer","payable":false},"contractInputsValues":{"agentId":"',
            vm.toString(agentId),
            '","approved":"true"}}'
        );
    }

    function _read(string memory configPath) internal view returns (Config memory c) {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), configPath));
        c.identity = json.readAddress(".arbitrum.identity");
        c.reputation = json.readAddress(".arbitrum.reputation");
        c.usdc = json.readAddress(".arbitrum.usdc");
        c.owner = json.readAddress(".arbitrum.owner");
        c.reviewers = json.readUintArray(".arbitrum.reviewers");
        c.caps[2] = json.readUint(".arbitrum.caps.critical");
        c.caps[1] = json.readUint(".arbitrum.caps.high");
        c.caps[0] = json.readUint(".arbitrum.caps.medium");
    }

    function _path(string memory kind) internal view returns (string memory) {
        bool live = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume);
        return string.concat(vm.projectRoot(), "/deployments/arbitrum.reviews", kind, live ? ".json" : ".dryrun.json");
    }
}
