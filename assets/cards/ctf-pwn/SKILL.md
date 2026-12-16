---
name: ctf-pwn
description: Pwn CTF 打法：checksec/保护、IDA/Ghidra 逆向定位漏洞、栈溢出/ROP/ret2libc、格式化字符串、堆利用（UAF/tcache/fastbin）、沙箱绕过与远程交互拿 shell。
---

# ctf-pwn：先看保护，再定利用

## 入口分诊
1. `file ./chall`；`checksec --file=./chall`（或 `pwn checksec`）记录：Arch、RELRO、Canary、NX、PIE、FORTIFY。
2. 找漏洞：`ghidra`/`ida` 反编译 `main` 及关键函数；看输入函数（`gets/read/scanf/fgets`）、长度计算、数组下标、`printf(user)`、释放后使用、越界写。
3. 确认 libc：附件有 `libc.so.6` 就用对应 libc；没有就先泄漏地址再查 libc 数据库（libc.rip/one_gadget）。
4. 本地用 `pwntools` 写 `scripts/exploit.py`，先本地打通再打远程；远程地址/端口来自题面，交互超时保守。

## 高频路线
1. **栈溢出**：测偏移（`cyclic`/`pattern`）、看能否覆盖返回地址（无 Canary/PIE 直接用 `ROPgadget` 找 `pop rdi; ret`）；`win` 后门函数、`ret2libc`（泄漏 `puts@got` → 算 libc base → `system("/bin/sh")`）、`ret2csu`、`stack pivot`、`syscall` ROP。
2. **Canary**：泄漏（`printf`/`puts` 越界或 fork 猜字节）、`__stack_chk_fail` GOT 覆盖（无 Full RELRO）、线程/子进程场景逐字节爆破。
3. **格式化字符串**：定位参数偏移（`AAAA.%p.%p...`），任意读（`%s`）泄漏地址/栈内容，任意写（`%n/%hn`）改 GOT/返回地址/退出处理函数；注意写字节数与位置。
4. **堆**：先列分配/释放/编辑/打印功能；常见：double free、UAF、tcache poisoning（glibc 2.31+ 需 safe-linking 地址泄漏）、fastbin dup、unsorted bin leak libc、`__free_hook/__malloc_hook`（旧 glibc）或 `exit_funcs`（2.34+）；`one_gadget` 条件约束要核对。
5. **沙箱/Seccomp**：`seccomp-tools dump ./chall` 看允许的 syscall；只有 `open/read/write` 时走 ORW ROP；需要 syscall 时找 `syscall; ret` gadget 并设寄存器。
6. **其他**：栈/堆上的 shellcode（NX off）、`ret2dlresolve`（无 libc 泄漏）、整数溢出导致长度错配、竞态（多线程/信号）。
7. **拿 flag**：远程拿 `shell` 后找 `/flag`、`/home/ctf/flag`、环境变量或题目指定位置；命令输出写证据后 `ctf_flag_record`。

## 输出与证据
- `exploit.py` 落 `scripts/`、交互日志/关键地址落 `artifacts/`；`notes.md` 记偏移、libc 版本、已试 gadget/失败原因。
- 只在题面给出的远程地址/端口操作；若目标宕机，记录现象、停手等待恢复或告知用户，不反复轰炸。