// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

struct VersionInput {
    string version;
    bytes contenthash;
}

error VersionExists(string label);
error UnknownVersion(string version);
error PackageExists(string name);
error NoSetStatusRole();
error UnknownPackage(string name);
