---
name: ctf-crypto
description: Crypto CTF 打法：RSA/ECC/离散对数、AES/DES/分组模式、流密码与 PRNG、哈希长度扩展、编码与古典密码，以及参数检查与数学攻击路线。
---

# ctf-crypto：先看参数，再选攻击

## 入口分诊
- 附件类型：`.py`（看加密流程）、`pem/pubkey`（提取 n/e/曲线参数）、`.enc/.bin`（密文格式）、`output.txt`（给了哪些量）。
- 先把已知量列出来：n/e/d、c、p/q 提示、hint 公式、MAC、时间戳/种子；确认目标：求明文 / 求密钥 / 伪造签名。
- 写脚本前先手算/小脚本验证参数关系（`gcd(e, phi)`、`n` 是否可分解、是否同一模数、是否小指数）。

## 高频路线
1. **RSA**：小 e 低加密指数（开方 / `iroot` 加 k·n）、共模（同 n 不同 e 的扩展欧几里得）、小 d（Wiener/Boneh-Durfee）、n 分解（Fermat/`yafu`/factorDB/`p-1` 光滑/共享素数）、已知高位比特（Coppersmith/HNP）、广播攻击（CRT）、选择密文/盲签、`e|phi` 的非互素解密。
2. **分组密码**：分组模式识别（ECB 重复块、CBC padding oracle、CBC bit-flipping、CTR 重用 nonce、OFB/CFB 翻转）；块大小判定；padding byte 预测；密钥/IV 复用与固定 IV；MAC 伪造（CBC-MAC 截断、HMAC 长度扩展不适用但哈希可）。
3. **流密码与 PRNG**：RC4/LFSR 线性关系、MT19937 状态恢复（624 个输出/`randcrack`）、LCG 参数恢复（多组输出解线性方程）、时间戳种子（少量爆破）；异或复用（`crib-dragging`）。
4. **离散对数/ECC**：小阶（Pohlig-Hellman）、MOV/Smart 攻击先查阶是否光滑；ECC 曲线参数异常（无效曲线/奇异曲线/小群）、nonce 重用（ECDSA 两次签名同 k）、nonce 偏置（格）。
5. **哈希/签名**：MD5 碰撞已知前缀、SHA1 长度扩展（`hashpump`/手写）、哈希长度扩展伪造签名；RSA 签名 e=3 无填充可伪造。
6. **编码/古典**：base 系列多层编码、hex/rot/栅栏/凯撒/Vigenère/仿射/培根/摩斯/曼彻斯特；先自动识别再手动解。
7. **flag 校验**：解出明文后对照题面格式，必要时本地重加密验证与密文一致；证据写清脚本路径与关键输出后调 `ctf_flag_record` 登记。

## 输出与证据
- 求解脚本落 `scripts/solve.py`，中间量/输出落 `artifacts/`；`notes.md` 记录每个尝试与失败原因。
- 不猜 flag、不用暴力无上限爆破（先估算空间）；只对题目给定数据操作。