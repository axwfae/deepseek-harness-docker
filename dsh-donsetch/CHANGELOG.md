# 修改说明 / Changelog

## 1.1.4-a（基于上游 v1.1.4）

### 中文

**背景**

上游 1.1.4 修复了自动更新（#9），但 `~/.cache/donsetch/dsh/bin/<version>/` 只增不减：
每发布一个 donsetch 版本就多留一个目录（linux-x64 约 125 MB，含 `donsetch`、`bladebro`、
`libonnxruntime.so`）。本版本在上游 1.1.4 的基础上补上旧版本清理。

**改动**

1. `src/binary.ts` 新增 `pruneOldVersions(keep = 2, protect = [])`：
   - 保留最新的 `keep` 个已安装版本（默认 2：当前版本 + 1 个上一版）以及 `protect` 中的版本；
   - 删除其余目录，并返回被删目录名列表；
   - 只删规范 semver 目录名、且目录内存在可执行 `donsetch` 的目录；
   - 跳过带 `.pending` 的目录（尚未通过握手的安装）；
   - 删除失败（如 Windows 上文件被占用）静默跳过，下次启动重试；
   - 非 semver 目录名、缺可执行文件的目录一律不动。
2. `src/index.ts` 的 `replaceDaemon()` 成功分支调用清理：在旧 daemon 释放（`dispose`）之后、
   新 daemon 就绪时，若 `bin.source === 'release'`，调用 `pruneOldVersions(2, [bin.version])`，
   并在有删除时写日志 `pruned old donsetch binaries: ...`。
3. 版本号由 `1.1.4` 改为 `1.1.4-a`：`package.json`、`package-lock.json`、`src/version.ts`，
   并重新构建 `dist/`。
4. 新增 `test/prune.test.mjs`（3 个用例）：保留策略、`.pending`/非规范目录/缺可执行文件保护、
   幂等与 `keep = 1`。

**验证**

`npm test` 全部通过（构建 + 92 个测试，1 个跳过）。

### English

**Why**

Upstream 1.1.4 fixed auto-updates (#9), but `~/.cache/donsetch/dsh/bin/<version>/` only grows:
every donsetch release leaves another directory behind (about 125 MB on linux-x64, holding
`donsetch`, `bladebro` and `libonnxruntime.so`). This fork adds pruning on top of 1.1.4.

**Changes**

1. `src/binary.ts`: new `pruneOldVersions(keep = 2, protect = [])`:
   - keeps the newest `keep` accepted versions (default 2: current + one previous) plus the
     versions in `protect`;
   - removes the rest and returns the removed directory names;
   - only removes canonical semver directory names that contain an executable `donsetch`;
   - skips directories with a `.pending` marker (installs that have not passed their handshake);
   - ignores deletion failures (for example a binary in use on Windows) and retries next boot;
   - leaves non-semver names and directories without an executable alone.
2. `src/index.ts`: the success path of `replaceDaemon()` calls the pruner after the old daemon
   is disposed and the new one is ready: when `bin.source === 'release'`, call
   `pruneOldVersions(2, [bin.version])` and log `pruned old donsetch binaries: ...` when
   something was removed.
3. Version bumped from `1.1.4` to `1.1.4-a` in `package.json`, `package-lock.json` and
   `src/version.ts`; `dist/` rebuilt.
4. New `test/prune.test.mjs` (3 cases): retention, `.pending` / non-canonical / missing-executable
   protection, idempotence and `keep = 1`.

**Verification**

`npm test` passes (build + 92 tests, 1 skipped).
