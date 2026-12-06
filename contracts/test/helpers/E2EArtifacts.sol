// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// Compiles contracts that only the TypeScript suites (test/e2e, test/mainnet) deploy, so their artifacts
// land in out/.
import {UniversalResolverV2} from "@ensv2/universalResolver/UniversalResolverV2.sol";
import {GatewayProvider} from "@ens/contracts/ccipRead/GatewayProvider.sol";
import {LabelStore} from "@ensv2/utils/LabelStore.sol";
import {SelfVerifier} from "@unruggable/gateways/SelfVerifier.sol";
import {EthVerifierHooks} from "@unruggable/gateways/eth/EthVerifierHooks.sol";
import {UncheckedVerifier} from "@unruggable/gateways/unchecked/UncheckedVerifier.sol";
import {UncheckedVerifierHooks} from "@unruggable/gateways/unchecked/UncheckedVerifierHooks.sol";
