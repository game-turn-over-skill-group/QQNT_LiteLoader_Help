#!/usr/bin/env python3
"""
QQNT.dll 静态补丁工具
依赖: pip install pefile capstone
"""
import argparse
import struct
import shutil
import sys
from pathlib import Path
 
try:
    import pefile
    import capstone
except ImportError:
    print("[!] 缺少依赖: pip install pefile capstone")
    sys.exit(1)
 
# ── 常量 ────────────────────────────────────────────────
QQNT_VERSIONS_DIR = Path(r"C:\Program Files\Tencent\QQNT\versions")
 
# 特征码: E3A(mov rcx,r14) → E4F(lea rcx,...) 共 28 字节
PATTERN = b"\x4c\x89\xf1\xe8\xee\xab\xce\xff\xe8\x39\xc4\xff\xff\x84\xc0\x0f\x85\x5f\x01\x00\x00\x48\x8d\x0d\xba\x0f\x00\x00"
MASK    = "xxxx????x????xxxx????xx?????"
# 建议: byte 23 (0x0d, lea 的 ModRM) 可以改成 x 提高精度
# 即 MASK = "xxxx????x????xxxx????xxx????"
 
OFFSET_CALL2 = 8    # call sub_180511280 → jmp
OFFSET_TEST  = 13   # test al, al → nop nop (可选)
OFFSET_JNZ   = 15   # jnz → 读取跳转目标
 
PATTERN_LEN = len(PATTERN)
 
 
def discover_dlls(base: Path = QQNT_VERSIONS_DIR) -> list[tuple[str, Path]]:
    """扫描 versions 目录，返回 [(版本号, dll路径)] 按版本号排序。"""
    if not base.exists():
        return []
    results = []
    for d in sorted(base.iterdir()):
        dll = d / "QQNT.dll"
        if dll.exists():
            results.append((d.name, dll))
    return results
 
 
def search_pattern(data: bytes, pattern: bytes, mask: str) -> list[int]:
    """带通配符的模式搜索。"""
    results = []
    plen = len(pattern)
    for i in range(len(data) - plen + 1):
        match = True
        for j in range(plen):
            if mask[j] == 'x' and data[i + j] != pattern[j]:
                match = False
                break
        if match:
            results.append(i)
    return results
 
 
def disasm_region(data: bytes, va: int, length: int = None) -> None:
    """capstone 反汇编并打印。"""
    if length is None:
        length = len(data)
    md = capstone.Cs(capstone.CS_ARCH_X86, capstone.CS_MODE_64)
    md.detail = True
    for insn in md.disasm(data[:length], va):
        print(f"  0x{insn.address:X}: {insn.bytes.hex():<24s} {insn.mnemonic} {insn.op_str}")
 
 
def patch_dll(
    dll_path: str | Path,
    output_path: str | Path | None = None,
    backup: bool = True,
    dry_run: bool = False,
    patch2: bool = False,
    verbose: bool = False,
) -> bool:
    """
    补丁内容:
      1. call sub_180511280 → jmp loc_180514FAE (无条件跳转)
      2. (可选) test al, al → nop; nop — jmp 之后为死代码，默认关闭
    """
    dll_path = Path(dll_path)
    if not dll_path.exists():
        print(f"[!] 文件不存在: {dll_path}")
        return False
 
    print(f"[*] 目标: {dll_path}")
 
    # ── 1. 解析 PE ──────────────────────────────────────
    pe = pefile.PE(str(dll_path))
    image_base = pe.OPTIONAL_HEADER.ImageBase
 
    text_section = None
    for sec in pe.sections:
        if b'.text' in sec.Name.rstrip(b'\x00'):
            text_section = sec
            break
    if not text_section:
        print("[!] 未找到 .text 段")
        pe.close()
        return False
 
    sec_rva  = text_section.VirtualAddress
    sec_raw  = text_section.PointerToRawData
    sec_data = text_section.get_data()
 
    # ── 2. 特征码搜索 ───────────────────────────────────
    matches = search_pattern(sec_data, PATTERN, MASK)
    if not matches:
        print("[!] 特征码未匹配，DLL 版本可能不对应")
        pe.close()
        return False
 
    print(f"[*] 找到 {len(matches)} 处匹配:")
    for idx, m in enumerate(matches):
        rva = sec_rva + m
        va  = image_base + rva
        print(f"  [{idx}] 文件偏移=0x{sec_raw + m:X}  RVA=0x{rva:X}  VA=0x{va:X}")
 
    if len(matches) > 1:
        choice = input(f"[?] 选择序号 (0-{len(matches)-1})，回车默认 0: ").strip()
        choice = int(choice) if choice else 0
    else:
        choice = 0
 
    off = matches[choice]
    match_va       = image_base + sec_rva + off
    match_file_off = sec_raw + off
 
    # ── 3. 补丁前反汇编 ─────────────────────────────────
    print(f"\n[*] 补丁前反汇编 (VA 0x{match_va:X}):")
    disasm_region(sec_data[off:off + PATTERN_LEN], match_va)
 
    # ── 4. 从 jnz 提取跳转目标 ─────────────────────────
    jnz_pos   = off + OFFSET_JNZ
    jnz_bytes = sec_data[jnz_pos : jnz_pos + 6]
    if jnz_bytes[0] != 0x0F or jnz_bytes[1] != 0x85:
        print(f"[!] 预期 jnz (0F 85)，实际 {jnz_bytes[:2].hex()}")
        pe.close()
        return False
 
    jnz_rel   = struct.unpack('<i', jnz_bytes[2:6])[0]
    target_va = match_va + OFFSET_JNZ + 6 + jnz_rel
    print(f"\n[*] JNZ 目标: VA 0x{target_va:X}")
 
    # ── 5. 计算补丁 ─────────────────────────────────────
    patches = []  # [(内部偏移, 旧字节, 新字节, 描述)]
 
    # Patch 1: call → jmp (必有)
    call2_va  = match_va + OFFSET_CALL2
    jmp_rel   = target_va - (call2_va + 5)
    patch_jmp = b'\xE9' + struct.pack('<i', jmp_rel)
    old_call  = sec_data[off + OFFSET_CALL2 : off + OFFSET_CALL2 + 5]
    patches.append((OFFSET_CALL2, old_call, patch_jmp, f"call → jmp 0x{target_va:X}"))
    print(f"\n[*] Patch 1 @ VA 0x{call2_va:X}:")
    print(f"    {old_call.hex()} → {patch_jmp.hex()}")
 
    # Patch 2: test → nop (可选，默认关)
    if patch2:
        test_data = sec_data[off + OFFSET_TEST : off + OFFSET_TEST + 2]
        if test_data == b'\x84\xC0':
            patches.append((OFFSET_TEST, test_data, b'\x90\x90', "test al,al → nop;nop"))
            print(f"[*] Patch 2 @ VA 0x{match_va + OFFSET_TEST:X}:")
            print(f"    {test_data.hex()} → 9090")
        else:
            print(f"[!] Patch 2 跳过: 预期 84c0，实际 {test_data.hex()}")
    else:
        print(f"[*] Patch 2 跳过 (jmp 后为死代码，不影响行为)")
 
    pe.close()
 
    # ── 6. 干跑 ─────────────────────────────────────────
    if dry_run:
        print("\n[*] 干跑模式 — 未写入")
        return True
 
    # ── 7. 备份 ─────────────────────────────────────────
    if backup:
        bak = str(dll_path) + '.bak'
        if not Path(bak).exists():
            shutil.copy2(dll_path, bak)
            print(f"\n[*] 备份 → {bak}")
        else:
            print(f"\n[*] 备份已存在 → {bak}")
 
    # ── 8. 写入 ─────────────────────────────────────────
    with open(dll_path, 'rb') as f:
        raw = bytearray(f.read())
 
    for ioff, old, new, desc in patches:
        woff = match_file_off + ioff
        if verbose:
            print(f"    写入 @ 0x{woff:X}: {raw[woff:woff+len(new)].hex()} → {new.hex()}")
        raw[woff:woff + len(new)] = new
 
    out = Path(output_path) if output_path else dll_path
    with open(out, 'wb') as f:
        f.write(raw)
    print(f"\n[*] 补丁完成 → {out}")
 
    # ── 9. 补丁后验证 ───────────────────────────────────
    pe2 = pefile.PE(str(out))
    for sec in pe2.sections:
        if b'.text' in sec.Name.rstrip(b'\x00'):
            patched = sec.get_data()
            break
    print(f"\n[*] 补丁后反汇编:")
    disasm_region(patched[off:off + PATTERN_LEN], match_va)
    pe2.close()
 
    print(f"\n[*] 还原: python {sys.argv[0]} --restore \"{dll_path}\"")
    return True
 
 
def restore_dll(dll_path: str | Path) -> bool:
    bak = str(dll_path) + '.bak'
    if not Path(bak).exists():
        print(f"[!] 备份不存在: {bak}")
        return False
    shutil.copy2(bak, dll_path)
    print(f"[*] 已还原: {bak} → {dll_path}")
    return True
 
 
def main():
    parser = argparse.ArgumentParser(
        description="QQNT.dll 静态补丁工具",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
示例:
  python patch_qqnt.py                    # 自动发现并补丁
  python patch_qqnt.py -l                 # 列出所有版本
  python patch_qqnt.py -n                 # 干跑预览
  python patch_qqnt.py -o patched.dll     # 输出到指定文件
  python patch_qqnt.py --no-backup        # 不备份
  python patch_qqnt.py --patch2           # 同时执行 Patch 2
  python patch_qqnt.py --restore          # 从备份还原
  python patch_qqnt.py "D:\\QQNT.dll"     # 指定路径
  python patch_qqnt.py -v                 # 详细输出
"""
    )
    parser.add_argument('dll', nargs='?', default=None,
                        help='QQNT.dll 路径 (省略则自动发现)')
    parser.add_argument('-l', '--list', action='store_true',
                        help='列出所有发现的 QQNT 版本')
    parser.add_argument('-o', '--output', default=None,
                        help='输出到指定文件 (默认原地修改)')
    parser.add_argument('--no-backup', action='store_true',
                        help='不创建 .bak 备份')
    parser.add_argument('-n', '--dry-run', action='store_true',
                        help='干跑模式，只预览不写入')
    parser.add_argument('--patch2', action='store_true',
                        help='同时执行 Patch 2 (test→nop，通常不需要)')
    parser.add_argument('--restore', action='store_true',
                        help='从 .bak 还原')
    parser.add_argument('-v', '--verbose', action='store_true',
                        help='详细输出')
    args = parser.parse_args()
 
    # 列出版本
    if args.list:
        dlls = discover_dlls()
        if not dlls:
            print(f"[!] 未在 {QQNT_VERSIONS_DIR} 发现任何版本")
            sys.exit(1)
        print(f"[*] 发现 {len(dlls)} 个版本:")
        for ver, path in dlls:
            print(f"  {ver:>20s}  {path}")
        return
 
    # 确定 DLL 路径
    if args.dll:
        dll_path = Path(args.dll)
    else:
        dlls = discover_dlls()
        if not dlls:
            print(f"[!] 未在 {QQNT_VERSIONS_DIR} 发现任何版本")
            print(f"    手动指定: python {sys.argv[0]} \"路径\\QQNT.dll\"")
            sys.exit(1)
        if len(dlls) == 1:
            dll_path = dlls[0][1]
            print(f"[*] 唯一版本: {dlls[0][0]}")
        else:
            print(f"[*] 发现 {len(dlls)} 个版本:")
            for i, (ver, path) in enumerate(dlls):
                print(f"  [{i}] {ver}  {path}")
            choice = input(f"[?] 选择序号 (0-{len(dlls)-1})，回车默认最新: ").strip()
            choice = int(choice) if choice else len(dlls) - 1
            dll_path = dlls[choice][1]
 
    # 还原
    if args.restore:
        restore_dll(dll_path)
        return
 
    # 补丁
    ok = patch_dll(
        dll_path,
        output_path=args.output,
        backup=not args.no_backup,
        dry_run=args.dry_run,
        patch2=args.patch2,
        verbose=args.verbose,
    )
    sys.exit(0 if ok else 1)
 
 
if __name__ == '__main__':
    main()