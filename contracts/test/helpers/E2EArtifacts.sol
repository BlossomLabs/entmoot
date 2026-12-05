// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// Compiles contracts that only the e2e suite (test/e2e) deploys, so their artifacts land in out/.
import {UniversalResolverV2} from "@ensv2/universalResolver/UniversalResolverV2.sol";
import {GatewayProvider} from "@ens/contracts/ccipRead/GatewayProvider.sol";
