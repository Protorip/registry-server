---
"@protorip/registry-server": patch
---

Fix `buf registry whoami` with Buf 1.74 and later by supporting the stable current-user RPC. Older Buf clients and `buf registry login` continue to use the alpha RPC. The Docker build now uses Buf 1.75.0 for Protobuf code generation.
