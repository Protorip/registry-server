---
"@protorip/registry-server": patch
---

Fixed `buf registry whoami` with Buf 1.74 and later by adding support for the stable current-user RPC. Kept the alpha RPC available for older Buf clients and `buf registry login`. Updated the Docker build to use Buf 1.75.0 for Protobuf code generation.
